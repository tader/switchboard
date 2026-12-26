import {z} from 'zod'
import type {Connection,ServiceDefinition,AuthMethod} from '../api.ts'
import type {Grant} from './permissions.ts'
import {hostService} from './host-api.ts'
import {approvedRequest} from './network.ts'
import {badRequest,forbidden} from '../../http.ts'
import {sha256} from '../../crypto.ts'

type Rule=Extract<Grant,{type:'network.http'}>['rules'][number]
const path=z.string().max(512).regex(/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/)
  .refine(p=>!p.split('/').some(s=>s==='.' || s==='..'))
export const apiProfile=z.strictObject({
  kind:z.enum(['oauth','service-account']),
  origin:z.string().max(256).refine(raw=>raw.startsWith('https://') && URL.parse(raw)?.origin===raw),
  path,
  methods:z.array(z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE'])).min(1).max(6),
  scopes:z.array(z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/)).min(1).max(32),
  reference:z.strictObject({
    url:z.string().max(1024).refine(raw=>{
      const url=URL.parse(raw)
      return url?.protocol==='https:' && url.origin+url.pathname===raw && path.safeParse(url.pathname).success
    }),
    format:z.enum(['json','yaml','redoc']),
  }).optional(),
})

export function approvedProfiles(rule:Rule,value:unknown) {
  try {
    const api=rule.hostApi!,options=api.profiles!,auth=api.signIn!
    const entries=z.array(apiProfile).max(32).parse(value==null || value===''?[]:
      JSON.parse(z.string().max(32768).parse(value)))
    const unique=new Set<string>()
    for(const entry of entries){
      const url=new URL(entry.origin)
      const blocked=[new URL(auth.tokenUrl).origin,new URL(auth.authorizeUrl).origin,api.identityOrigin]
      if(url.port || !url.hostname.endsWith('.'+options.domain) || blocked.includes(entry.origin) ||
        !entry.methods.every(m=>rule.methods.includes(m)) ||
        (entry.kind==='service-account' && !options.serviceAccounts) ||
        new Set(entry.methods).size!==entry.methods.length || new Set(entry.scopes).size!==entry.scopes.length ||
        (entry.kind==='oauth' && entry.scopes.some(s=>auth.scopes.includes(s)))) throw Error()
      const key=JSON.stringify([entry.kind,entry.origin,entry.path,entry.methods.slice().sort(),entry.scopes.slice().sort()])
      if(unique.has(key))throw Error()
      unique.add(key)
    }
    return entries
  } catch {throw badRequest('Invalid approved API profiles')}
}

export async function apiProfileService(id:string,name:string,rule:Rule,source:string,lifetime:AbortSignal,
  clientId?:string,secret?:string,settings?:string,send=approvedRequest) {
  const api=rule.hostApi!,auth=api.signIn!
  const handlers=new Map<string,Awaited<ReturnType<typeof hostService>>>()
  const methods:AuthMethod[]=[]
  const profiles=new Map<AuthMethod,z.infer<typeof apiProfile>>()
  const previews:NonNullable<ServiceDefinition['outputPreviews']>=[]
  for(const entry of approvedProfiles(rule,settings)){
    const [scope,...additional]=entry.scopes
    const serviceAccount=entry.kind==='service-account'
    const readOnly=entry.methods.every(m=>m==='GET'||m==='HEAD')?true:undefined
    const concrete:Rule={...rule,origin:entry.origin,path:entry.path,methods:entry.methods,hostApi:{
      absolutePaths:true,reference:entry.reference,
      ...(serviceAccount?{serviceAccount:{tokenUrl:auth.tokenUrl,access:[{scope:entry.scopes.join(' '),readOnly}]}}:
        {identityPath:api.identityPath,identityOrigin:api.identityOrigin,signIn:{...auth,access:[{scope,additional,readOnly}]}}),
    }}
    const binding=sha256(JSON.stringify([source,rule,entry]))
    const handler=await hostService(id,name,concrete,binding,lifetime,clientId,secret,send)
    for(const method of handler.service.authMethods){
      if(method.hidden)continue
      const type=serviceAccount?'Service account':method.id.startsWith('personal-')?'Personal OAuth':'OAuth'
      method.name=type+' · '+entry.origin+entry.path+' · '+entry.methods.join(', ')+' · '+entry.scopes.join(' ')
      methods.push(method)
      profiles.set(method,entry)
      handlers.set(method.id,handler)
      const preview=api.preview
      if(preview && !serviceAccount && entry.origin===rule.origin && entry.methods.includes('GET') &&
        (entry.path==='/' || preview.path===entry.path || preview.path.startsWith(entry.path+'/')))
        previews.push({origin:entry.origin,method:'GET',path:preview.path,authMethods:[method.id],
          fields:{[preview.field]:{maxBytes:preview.limit}}})
    }
  }
  const deny=():never=>{throw forbidden('Select an approved API profile')}
  if(!methods.length)methods.push({id:'unconfigured',name:'API profile',unavailable:'Ask an administrator to configure API profiles.',
    connect:deny,authorize:deny})
  const select=(conn:Connection)=>handlers.get(conn.methodId)?.service??deny()
  const service:ServiceDefinition={id,name,authMethods:methods,
    baseUrl:conn=>select(conn).baseUrl as string,
    allowedHosts:conn=>select(conn).allowedHosts as string[],
    outputPreviews:previews,
    openapi:conn=>{
      const reference=select(conn).openapi
      return typeof reference==='function'?reference(conn):reference
    }}
  type Scope=NonNullable<Parameters<Awaited<ReturnType<typeof hostService>>['dispatch']>[3]> & {methodId?:string}
  async function dispatch(url:URL,method:string,signal?:AbortSignal,scope?:Scope) {
    const handler=scope?.methodId && handlers.get(scope.methodId)
    if(!handler)return deny()
    return handler.dispatch(url,method,signal,scope)
  }
  return {service,dispatch,profiles}
}
