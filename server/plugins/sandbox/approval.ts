import { modulePath } from './run.ts'
import { config } from '../../config.ts'
import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync, rmSync, readdirSync, lstatSync, readFileSync } from 'node:fs'
import { relative, join } from 'node:path'
import { z } from 'zod'
import { now, one, db } from '../../db.ts'
import { badRequest } from '../../http.ts'
import { tenantOrigins, tenantPages, validTenants, executable, permissionSchema, reviewUpdate, selectedGrants, type Approval } from './permissions.ts'
import type { PluginManifest } from '../api.ts'

type Source = { repo:string; path:string }
export type Decision = Approval & { tenants?:string[]; dependencies?:string[]; unrestricted?:true; digest:string; actor:string; at:number }

// The local marker is excluded from backups. A restored database alone must
// never revive a revoked decision or grant privileges on another machine.
function marker(id:string) {
  return join(config.dataDir,'isolated-private','approval-'+createHash('sha256').update(id).digest('hex'))
}
const fingerprint = (value:string) => createHash('sha256').update(value).digest('hex')

export function reviewRevision(id:string, identity:string, digest:string) {
  return fingerprint(JSON.stringify([id,identity,digest,readDecision(id)]))
}

export function readDecision(id:string): Decision | undefined {
  const row = one('SELECT decision FROM plugin_approvals WHERE plugin_id = ?', id)
  if (!row) return
  try {
    if (readFileSync(marker(id),'utf8') === fingerprint(row.decision)) return JSON.parse(row.decision)
  } catch { return undefined }
}

export function saveDecision(id:string, decision?:Decision, database=db) {
  const dir = join(config.dataDir,'isolated-private')
  mkdirSync(dir,{recursive:true,mode:0o700})
  if (!lstatSync(dir).isDirectory()) throw Error('Invalid private directory')
  if (!decision) {
    rmSync(marker(id),{force:true})
    database.prepare('DELETE FROM plugin_approvals WHERE plugin_id = ?').run(id)
    return
  }
  const value = JSON.stringify(decision)
  const tmp = marker(id)+'-'+randomUUID()
  try {
    writeFileSync(tmp,fingerprint(value),{flag:'wx',mode:0o600,flush:true})
    renameSync(tmp,marker(id))
    database.prepare('INSERT OR REPLACE INTO plugin_approvals(plugin_id,decision) VALUES (?,?)').run(id,value)
  } finally { rmSync(tmp,{force:true}) }
}

// Project bounded operation metadata. Never follow references or accept
// servers, credentials, callbacks or arbitrary recursive schemas.
const parameter=z.object({
  name:z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), in:z.enum(['path','query']),
  required:z.boolean().optional(), description:z.string().max(2048).optional(),
  schema:z.object({
    type:z.enum(['integer','string','number','boolean']),format:z.string().max(64).optional(),
    enum:z.array(z.union([z.string().max(128),z.number()])).max(64).optional(),
    minimum:z.number().optional(), maximum:z.number().optional(),
    default:z.union([z.string().max(256),z.number(),z.boolean()]).optional(),
  }),
})
const propertyName=z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/)
  .refine(name=>name!=='constructor' && name!=='prototype')
const scalar=parameter.shape.schema.extend({nullable:z.boolean().optional()})
const objectShape=z.object({
  type:z.literal('object'),properties:z.record(propertyName,scalar),
  required:z.array(propertyName).max(64).optional(),additionalProperties:z.literal(false).optional(),
})
// An object-valued field is opaque. Keep the label for the caller but never
// walk a nested schema or resolve references supplied by the plugin.
const opaqueObject=z.object({type:z.literal('object'),description:z.string().max(2048).optional()})
const simpleBody=objectShape.extend({
  properties:z.record(propertyName,z.union([scalar,opaqueObject,z.object({
    type:z.literal('array'),maxItems:z.number().int().min(1).max(1000).optional(),
    items:z.union([scalar,objectShape]),
  })])),
})
// Allow bounded nested object and array bodies. Do not follow references.
function bodySchema(depth:number):z.ZodType {
  if (!depth) return scalar
  const child=bodySchema(depth-1)
  return z.union([scalar,z.object({oneOf:z.array(z.union([scalar,z.object({type:z.literal('array'),items:scalar})])).min(1).max(4)}),z.object({
    type:z.literal('object'),properties:z.record(propertyName,child).optional(),
    required:z.array(propertyName).max(64).optional(),additionalProperties:z.boolean().optional(),
    nullable:z.boolean().optional(),
  }),z.object({
    type:z.literal('array'),maxItems:z.number().int().min(1).max(1000).optional(),
    items:child,nullable:z.boolean().optional(),default:z.array(z.never()).max(0).optional().catch(undefined),
  })])
}
const bodyShape=bodySchema(8)
const exampleValue=z.union([z.string().max(512),z.number(),z.boolean(),z.null()])
const example=z.record(propertyName,z.union([exampleValue,z.record(propertyName,exampleValue)]))
  .refine(value=>JSON.stringify(value).length<=8192)
const operation=z.object({
  operationId:z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,95}$/),
  summary:z.string().max(512).optional(),description:z.string().max(4096).optional(),
  parameters:z.array(parameter).max(64).optional(),
})
function referenceWith<T extends z.ZodType>(body:T,dotted=false,dottedOperation=false) {
  const item=dottedOperation?operation.extend({operationId:z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,95}$/)}):operation
  const mutation=item.extend({
    requestBody:z.object({
      required:z.boolean().optional(),
      content:z.object({'application/json':z.object({schema:body,example:example.nullable().optional().catch(undefined)})}),
    }).optional(),
  })
  return z.object({
    openapi:z.string().regex(/^3[.]\d+[.]\d+$/),
    info:z.object({title:z.string().max(256),version:z.string().max(64)}),
    paths:z.record(z.string().max(512).regex(dotted?/^\/[A-Za-z0-9_{}.\/-]*$/:/^\/[A-Za-z0-9_{}\/-]*$/),z.strictObject({
      get:item.optional(),post:mutation.optional(),put:mutation.optional(),patch:mutation.optional(),delete:mutation.optional(),
    }).refine(path=>Object.keys(path).length>0)),
  })
}
export const isolatedReference=referenceWith(simpleBody)
const adapterReference=referenceWith(bodyShape)
const gatewayVariant=z.union([bodyShape,z.object({
  type:z.literal('array'),maxItems:z.number().int().min(1).max(64),items:z.object({oneOf:z.array(bodyShape).min(1).max(4)}),
})])
const gatewayReference=referenceWith(z.object({
  type:z.literal('object'),properties:z.record(propertyName,z.union([bodyShape,z.object({oneOf:z.array(gatewayVariant).min(1).max(4)})])),
  required:z.array(propertyName).max(64).optional(),additionalProperties:z.literal(false).optional(),
}),true,true)
// Only an operation description or query parameter additions can be supplied.
export const profileOverlay=z.strictObject({
  add:referenceWith(bodyShape,true).optional(),
  append:z.array(z.strictObject({path:z.string().startsWith('/').max(512),parameters:z.array(parameter).max(16)})).max(2048).optional(),
})

// Keep reviewed bytes in memory so execution never reopens installed code.
function dependencyIds(manifest:PluginManifest) {
  return [...new Set([...(manifest.dependencies??[]),...(manifest.contractDependencies??[]).map(edge=>edge.packageId)])]
}

export function isolatedPackage(dir:string, manifest:PluginManifest, source?:Source, prior=readDecision) {
  const name = manifest.main ?? ['index.ts','index.js','index.mjs'].find(n => lstatSync(join(dir,n), {throwIfNoEntry:false})?.isFile())
  if (!name || !modulePath(name) || name.endsWith('.json') || name.includes('/')) throw badRequest('Invalid plugin entry file')
  const extras=z.array(z.string().refine(modulePath)).max(128).default([]).parse(manifest.modules)
  const names=[name,...extras]
  if (new Set(names.map(n=>n.toLowerCase())).size!==names.length) throw badRequest('Duplicate plugin module')
  function read(file:string,limit=700_000) {
    let parent=dir
    for (const part of file.split('/').slice(0,-1)) {
      parent=join(parent,part)
      if (!lstatSync(parent).isDirectory()) throw badRequest('Invalid plugin module directory')
    }
    const path = join(dir,file)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw badRequest('Unsupported plugin file')
    return readFileSync(path)
  }
  const bytes = read('plugin.json')
  if (JSON.stringify(JSON.parse(bytes.toString())) !== JSON.stringify(manifest)) throw badRequest('Plugin manifest changed')
  const code = read(name)
  const hash = createHash('sha256').update(String(bytes.length)).update(':').update(bytes)
  const files=new Map([[name,code]])
  if (extras.length) {
    let size=code.length
    for (const file of extras) {
      const data=read(file)
      size+=data.length
      if (size>4*1024*1024) throw badRequest('Plugin bundle too large')
      files.set(file,data)
    }
    for (const [file,data] of files) hash.update(JSON.stringify([file,data.length])).update(data)
  } else hash.update(code)
  let apiReference
  if (manifest.apiReference!==undefined) {
    const file=z.literal('openapi.json').parse(manifest.apiReference)
    const data=read(file)
    hash.update(JSON.stringify([file,data.length])).update(data)
    const schema=manifest.permissions?.required?.some(g=>(g.type==='network.http' && g.rules.some(r=>r.adapter || r.profile)) || (g.type==='program' && (g.bridge||g.authority)))
      ? manifest.permissions.required.some(g=>g.type==='program' && g.bridge?.gateway)?gatewayReference:adapterReference:isolatedReference
    const parsed=JSON.parse(data.toString())
    if (manifest.permissions?.required?.some(g=>g.type==='network.http' && g.rules.some(r=>r.profile))) {
      // Allow only bounded, single-hop local schema references in request bodies.
      let budget=700_000
      for (const item of Object.values<any>(parsed.paths??{})) for (const op of Object.values<any>(item??{})) {
        const media=op?.requestBody?.content?.['application/json']
        const ref=media?.schema?.$ref
        if(typeof ref==='string' && /^#\/components\/schemas\/[a-zA-Z0-9_-]+$/.test(ref)) {
          const candidate=parsed.components?.schemas?.[ref.split('/')[3]]
          if (!candidate || (budget-=Buffer.byteLength(JSON.stringify(candidate)))<0) throw badRequest('Invalid request schema')
          const schema=structuredClone(candidate)
          for (const property of Object.values<any>(schema.properties??{})) {
            if(Array.isArray(property?.type) && property.type.length===2 && property.type.includes('null')) {
              property.type=property.type.find((t:string)=>t!=='null')
              property.nullable=true
            }
          }
          media.schema=schema
        }
      }
    }
    apiReference=schema.parse(parsed)
  }
  const references=new Map<string,object>()
  const webGrant=manifest.permissions?.required?.[0]
  if(webGrant?.type==='network.http' && webGrant.rules[0]?.webApi) {
    const parsed=permissionSchema.parse(manifest.permissions).required[0]
    if(parsed.type!=='network.http') throw badRequest('Invalid API reference')
    const web=parsed.rules[0].webApi!
    let budget=5*1024*1024
    for(const id of [...(web.reference && !manifest.dependencies?.length?[web.reference]:[]),...web.alternatives??[]]) {
      const file='openapi/'+id+'.json'
      const bytes=read(file,Math.min(budget,2*1024*1024))
      budget-=bytes.length
      hash.update(JSON.stringify([file,bytes.length])).update(bytes)
      const doc=JSON.parse(bytes.toString())
      if(!doc?.paths || typeof doc.paths!=='object' || Object.keys(doc.paths).length>4096 ||
        !Object.keys(doc.paths).every(p=>p.startsWith('/') && !p.includes('//') && p.length<=1024))
        throw badRequest('Invalid API reference')
      references.set(id,{openapi:doc.openapi,info:doc.info,paths:doc.paths})
    }
  }
  const digest=hash.digest('hex')
  const bundle=extras.length ? {entry:name,files} : undefined
  const identity = JSON.stringify([manifest.id,source?.repo.toLowerCase(),source?.path])
  const declaration = permissionSchema.parse('permissions' in manifest ? manifest.permissions : undefined)
  const previous = prior(manifest.id)
  const review = reviewUpdate(previous?.unrestricted ? undefined : previous,identity,declaration)
  const priorSites=previous?.source===identity && declaration.tenant ? previous.tenants : undefined
  // Keep compatible method IDs for connections created under exact-page approval.
  const tenants=declaration.connectionSite ? (priorSites??[]).filter(entry=>validTenants(declaration,[entry])) : priorSites
  if (!!declaration.tenant!==!!previous?.tenants || !validTenants(declaration,tenants))
    review.requiresReview=true
  const dependencies=dependencyIds(manifest)
  if (dependencies.some(id=>!previous?.dependencies?.includes(id))) review.requiresReview=true
  return {digest, identity, tenants, dependencies, references, apiReference, bundle, code:code.toString(), declaration, previous, review}
}

export const approvals = z.array(z.strictObject({id:z.string(), tenants:z.union([tenantOrigins,tenantPages,z.tuple([])]).optional(), unrestricted:z.literal(true).optional(), features:z.array(z.string()).max(64)})).max(256)
  .refine(rows => new Set(rows.map(row => row.id)).size === rows.length)

export function approve(pkg:ReturnType<typeof isolatedPackage>, actor:string, features?:string[], origins?:string[]):Decision {
  if (!features && pkg.review.requiresReview) throw badRequest('This plugin requires isolated execution and permission approval.')
  const tenants=origins ?? pkg.tenants
  if (!validTenants(pkg.declaration,tenants))
    throw badRequest('Choose exact HTTPS server origins for this plugin')
  const enabled = features ?? pkg.review.candidate.features
  if (enabled.some(f => !pkg.declaration.optional.some(o => o.feature === f))) throw badRequest('Unknown optional feature')
  const grants = selectedGrants(pkg.declaration,enabled)
  if (grants.some(g=>g.type==='network.http' && g.rules.some(r=>r.handler==='request' && r.shareWith)) &&
      !grants.some(g=>g.type==='browser' && g.mode==='interactive' || g.type==='network.http' && g.formLogin))
    throw badRequest('Choose a sign-in method for this service')
  if (!grants.every(executable)) throw badRequest('This runtime does not support a selected permission')
  return {source:pkg.identity, connectionSite:pkg.declaration.connectionSite, tenants, dependencies:pkg.dependencies, digest:pkg.digest, grants, features:enabled, actor, at:now()}
}

// Hash every file that will be copied into the unrestricted module directory.
export function legacyPackage(dir:string, manifest:PluginManifest, source?:Source, prior=readDecision) {
  const identity = JSON.stringify([manifest.id,source?.repo.toLowerCase(),source?.path])
  const hash = createHash('sha256')
  function visit(root:string) {
    for (const name of readdirSync(root).sort()) {
      if (name === '.git') continue
      const path = join(root,name)
      const stat = lstatSync(path)
      hash.update(JSON.stringify([relative(dir,path),stat.isDirectory()]))
      if (stat.isDirectory()) visit(path)
      else {
        if (!stat.isFile() || stat.nlink !== 1) throw badRequest('Unsupported plugin file')
        hash.update(createHash('sha256').update(readFileSync(path)).digest())
      }
    }
  }
  visit(dir)
  if (JSON.stringify(JSON.parse(readFileSync(join(dir,'plugin.json'),'utf8'))) !== JSON.stringify(manifest)) throw badRequest('Plugin manifest changed')
  const digest = hash.digest('hex')
  const previous = prior(manifest.id)
  const dependencies=dependencyIds(manifest)
  const approved = !!previous?.unrestricted && previous.source === identity && dependencies.every(id=>previous.dependencies?.includes(id))
  return { identity, digest, dependencies, approved, current: approved && previous.digest === digest }
}

export function unrestrictedDecision(pkg:ReturnType<typeof legacyPackage>,actor:string):Decision {
  return {source:pkg.identity,dependencies:pkg.dependencies,digest:pkg.digest,actor,at:now(),features:[],grants:[],unrestricted:true}
}
