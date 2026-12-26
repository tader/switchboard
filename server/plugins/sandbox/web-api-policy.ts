import {relayPolicy} from './relay-policy.ts'
import {transferPolicy,downloadPolicy} from './transfer-policy.ts'
import {apiContractsSchema} from './api-contract-policy.ts'
import {z} from 'zod'
import {webAccountSchema} from './web-account-schema.ts'
import {sha256} from '../../crypto.ts'
import {forbidden} from '../../http.ts'
import type {isolatedPackage} from './approval.ts'

const key=z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
const field=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)
const path=z.string().max(512).regex(/^\/[a-zA-Z0-9._~-]+(?:\/[a-zA-Z0-9._~-]+)*$/)
  .refine(raw=>!raw.split('/').some(s=>s==='.'||s==='..'))
const origin=z.string().max(512).refine(raw=>raw.startsWith('https://') && URL.parse(raw)?.origin===raw)
const scope=z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/).refine(k=>!['prototype','constructor','__proto__'].includes(k))
const scopes=z.array(scope).max(64)
const route=z.strictObject({
  exact:z.literal(true).optional(),prefixes:z.array(path).min(1).max(32),access:z.array(key).max(8).optional(),
  read:scopes,write:scopes,send:scopes.optional(),
  sendPaths:z.array(z.string().regex(/^\/[a-zA-Z0-9._~-]+(?:\/(?:[a-zA-Z0-9._~-]+|\{id\}))*$/)).min(1).max(32).optional(),
})
const routes=z.array(route).min(1).max(64)
const application=z.strictObject({
  owner:key,authorizePath:path,devicePath:path,verification:z.array(origin).min(1).max(8),
  tenant:z.string().regex(/^[A-Za-z0-9-]{1,128}$/),scopes,products:z.array(key).max(32),
})
export const webApiSchema=z.strictObject({
  contracts:apiContractsSchema.optional(),
  relay:relayPolicy.optional(),mapper:transferPolicy.optional(),download:downloadPolicy.optional(),
  service:key,backend:key,account:webAccountSchema,identityPath:path,
  app:application.optional(),identityScope:scope,
  access:z.array(z.strictObject({value:key,label:z.string().min(1).max(256),scopes:scopes.min(1)})).max(12),
  custom:z.strictObject({oauth:scopes.min(1),linked:scopes.min(1)}).optional(),
  implications:z.record(scope,scopes),
  preview:z.strictObject({path,field,maxBytes:z.number().int().min(1).max(256)}).optional(),
  routes,
  fallback:z.strictObject({backend:key,origin,path,scopes:z.array(z.string().regex(/^[A-Za-z0-9._:/-]{1,256}$/)).min(1).max(32),routes}).optional(),
  headers:z.array(z.string().regex(/^[a-z][a-z-]{2,63}$/).refine(h=>
    !/(?:host|content|origin|referer|cookie|method|forward|length|auth|proxy|connection|transfer|upgrade|expect|trailer|signature|switchboard|hub|^te$|^via$)/.test(h))).max(8).optional(),
  reference:key.optional(),alternatives:z.array(key).max(32).optional(),
 }).refine(v=>!v.relay || (!v.mapper && !v.app && !v.custom && !v.download && !v.fallback &&
   v.account.clients.some(c=>c.id===v.relay!.client) && v.access.some(a=>a.value===v.relay!.write) &&
   !v.relay.exchange.path.includes('{') && v.relay.exchange.origin!==v.account.issuer &&
   [v.relay.exchange,...v.relay.routes].every(r=>!r.audience || r.origin!==v.account.issuer &&
     v.account.audiences?.some(a=>a.backend===r.audience))))
 .refine(v=>(!v.mapper || !v.contracts && !v.download && !v.custom && !v.fallback && !!v.app &&
  [...v.mapper.write,...v.mapper.owner?.except??[]].every(key=>v.access.some(a=>a.value===key)) &&
  v.mapper.routes.every(r=>!r.path.some(k=>typeof k==='object' && k.owner) || !!v.mapper?.owner)) &&
  (!v.download || !v.custom && !v.contracts && !v.fallback && v.download.service!==v.service))
  .refine(v=>!!v.custom===!v.access.length && new Set(v.access.map(a=>a.value)).size===v.access.length &&
  (!v.fallback || v.fallback.backend!==v.backend && v.account.audiences?.some(a=>
    a.backend===v.fallback!.backend && a.origin===v.fallback!.origin && JSON.stringify(a.scopes)===JSON.stringify(v.fallback!.scopes))) && (!v.app || v.app.authorizePath!==v.app.devicePath &&
    v.app.authorizePath!==v.account.tokenPath && v.app.devicePath!==v.account.tokenPath))
export type WebApi=z.infer<typeof webApiSchema>
export type Choices=Record<string,any>
type Package=ReturnType<typeof isolatedPackage>
export function deny():never {throw forbidden('Outside the approved API or account permissions')}
const words=(s:string)=>s.split(/[\s,]+/).filter(Boolean)
const qualify=(s:string,origin:string)=>s.startsWith('https://')?s:origin+'/'+s
function sendPath(path:string,pattern:string) {
  const segments=path.toLowerCase().split('/')
  const parts=pattern.toLowerCase().split('/')
  return parts.length===segments.length && parts.every((p,i)=>p==='{id}'?!!segments[i]:p===segments[i])
}

export function webPolicy(pkg:Package) {
  const grant=pkg.declaration.required[0]
  if(grant.type!=='network.http'||!grant.rules[0]?.webApi) return deny()
  const rule=grant.rules[0],api=rule.webApi!,{fallback}=api
  const source={...rule,path:api.identityPath,webAccount:api.account}
  const method=(kind:string)=>kind+'-'+sha256(JSON.stringify([pkg.identity,rule,kind])).slice(0,40)
  const linked=method('authentication-source')
  const primary=rule.origin+rule.path
  function select(c:Choices) {
    if(!c.backend||c.backend===api.backend) return {origin:rule.origin,path:rule.path,routes:api.routes}
    if(!fallback||c.backend!==fallback.backend) return deny()
    return fallback
  }
  function chosen(c:Choices) {
    if(api.custom) return scopes.min(1).parse(words(String(c.scopes??'')))
    const opt=api.access.find(a=>a.value===c.access)
    if(!opt) return deny()
    return opt.scopes
  }
  const required=(c:Choices)=>[qualify(api.identityScope,rule.origin),...chosen(c).map(s=>qualify(s,select(c).origin))]
  const granted=(bundle:Choices)=>[...words(bundle.scope).map(s=>qualify(s,rule.origin)),
    ...fallback?words(bundle.resources?.[fallback.backend]?.scope??'').map(s=>qualify(s,fallback.origin)):[]]
  function covers(have:string[],want:string[]) {
    return want.every(s=>have.some(g=>{
      if(g===s) return true
      const end=g.lastIndexOf('/')+1
      return Object.hasOwn(api.implications,g.slice(end)) && api.implications[g.slice(end)].some(k=>g.slice(0,end)+k===s)
    }))
  }
  function check(c:Choices,url:URL,verb:string,web:boolean) {
    const target=select(c)
    if(url.origin!==target.origin || url.username || url.password || url.href.includes('#') ||
      !rule.methods.some(m=>m===verb) || /%(?:25|2e|2f|5c)/i.test(url.pathname) || url.pathname.includes('//') ||
      [...url.searchParams.keys()].some(k=>/^(?:\$httpmethod|_method)$/i.test(k)) ||
      !(url.pathname===target.path || url.pathname.startsWith(target.path+'/'))) deny()
    // A personally consented OAuth token only reaches the selected API. A
    // broader browser account also needs an explicit per-resource match.
    const selected=chosen(c)
    if(api.custom && web) selected.push(api.identityScope)
    if(!web && api.custom) return
    let path:string
    try {path=decodeURIComponent(url.pathname.slice(target.path.length)).toLowerCase()} catch {return deny()}
    if(/(?:^|\/)\$(?:batch|ref)(?:\/|$)/.test(path)) deny()
    const read=verb==='GET'||verb==='HEAD'
    if(!target.routes.some(r=>{
      if(r.access&&!r.access.includes(c.access)) return false
      if(!r.prefixes.some(p=>path===p.toLowerCase() || !r.exact && (path.startsWith(p.toLowerCase()+'/') || path.startsWith(p.toLowerCase()+':/')))) return false
      const transmitting=r.sendPaths?.some(p=>sendPath(path,p))
      const expected=read?r.read:transmitting&&verb==='POST'?r.send??[]:r.write
      return expected.some(s=>selected.includes(s))
    })) deny()
  }
  return {rule,api,method,primary,linked,source,select,chosen,required,granted,covers,check}
}
export type Policy=ReturnType<typeof webPolicy>
