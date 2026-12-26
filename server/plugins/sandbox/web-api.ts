import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange} from '../../connection-events.ts'
import type {Connection,ServiceDefinition,PluginInstance} from '../api.ts'
import {approvedRequest} from './network.ts'
import {forwardStream} from './stream.ts'
import type {Upload} from './upload.ts'
import type {isolatedPackage} from './approval.ts'
import {webPolicy,deny,type Policy,type Choices} from './web-api-policy.ts'
import {webConsumer} from './web-consumer.ts'
import {oauthMethods,oauthConfig,type Application} from './web-oauth.ts'

type Package=ReturnType<typeof isolatedPackage>
type Parent={identity:string;policy:Policy;app:Application;references:Map<string,object>;lifetime:AbortSignal}
const applications=new WeakMap<ServiceDefinition,Parent>()

// A service can use an application from its repository only when both sides
// explicitly agree on the service, account, issuer, paths and authorization flow.
export function compatibleApplication(parent:Parent,identity:string,policy:Policy) {
  const [id,repo]=JSON.parse(identity),[owner,source]=JSON.parse(parent.identity)
  const {rule,api}=parent.policy
  if(parent.lifetime.aborted || api.app?.owner!==owner || !api.app?.products.includes(id) ||
    !repo || repo!==source || id!==policy.api.service || rule.origin!==policy.rule.origin || rule.path!==policy.rule.path ||
    api.identityPath!==policy.api.identityPath || JSON.stringify(api.account)!==JSON.stringify(policy.api.account) ||
    JSON.stringify(api.app)!==JSON.stringify(policy.api.app)) deny()
}

export async function webApiService(id:string,name:string,pkg:Package,lifetime:AbortSignal,app:Application={},
  dependency?:(id:string)=>PluginInstance|undefined,send=approvedRequest,
  obtain?:typeof import('../../credential-providers.ts').obtainCredentials) {
  const policy=webPolicy(pkg)
  const {rule,api,method,linked,check,select}=policy
  const owner=api.app?.owner
  let references=pkg.references
  if(owner && owner!==id) {
    if(pkg.dependencies.length!==1 || pkg.dependencies[0]!==owner) return deny()
    const base=dependency?.(owner)?.services?.[0]
    const parent=base && applications.get(base)
    if(!parent) return deny()
    compatibleApplication(parent,pkg.identity,policy)
    lifetime=AbortSignal.any([lifetime,parent.lifetime])
    app=parent.app
    references=parent.references
  } else if(pkg.dependencies.length) deny()
  const authMethods=[webConsumer(policy,lifetime,send,obtain),...await oauthMethods(policy,app,lifetime,send)]
  function bound(conn:Connection) {
    try {
      if(conn.serviceId!==api.service || lifetime.aborted) return false
      if(conn.methodId===linked) return !!conn.config.authenticationSource && !!select(conn.config)
      const kind=conn.methodId===method('device')?'device':conn.methodId===method('oauth')?'oauth':''
      return !!kind && !!api.app && conn.config.binding===oauthConfig(policy,app,kind,conn.config).binding
    } catch {return false}
  }
  const base=(conn:Connection)=>select(conn.config).origin+select(conn.config).path
  const preview=api.preview
  const service:ServiceDefinition={
    id:api.service,name,icon:'icon.svg',baseUrl:base,allowedHosts:conn=>[new URL(base(conn)).host],authMethods,
    outputPreviews:preview?[{origin:rule.origin,method:'GET',path:preview.path,
      fields:{[preview.field]:{maxBytes:preview.maxBytes}},authMethods:authMethods.map(m=>m.id)}]:undefined,
    openapi:api.reference?conn=>{
      if(!bound(conn)) return
      const variant=select(conn.config).origin===rule.origin?api.reference!:api.reference+'-'+api.fallback!.backend
      const doc=references.get(variant)
      if(doc) return {...doc,servers:[{url:base(conn)}]}
    }:undefined,
  }
  if(id===owner) applications.set(service,{identity:pkg.identity,policy,app,references,lifetime})
  async function dispatch(url:URL,verb:string,signal?:AbortSignal,scope?:{headers?:Headers;connection:string;values?:Choices;body?:string|Uint8Array|null;upload?:Upload}) {
    const authorization=scope?.headers?.get('authorization')
    if(!scope?.values || !authorization) return deny()
    check(scope.values,url,verb,!!scope.values.authenticationSource)
    const headers:Record<string,string>={authorization,'accept-encoding':'identity'}
    for(const [k,v] of scope.headers??[]) if(['accept','content-type','if-match','if-none-match','range','cache-control',
      'prefer','client-request-id'].includes(k) || api.headers?.includes(k)) headers[k]=v
    const changed=new AbortController()
    const off=onConnectionChange(key=>{if(!key||key===scope.connection||key===scope.values?.authenticationSource)changed.abort()})
    const offAccess=onAccessChange(()=>changed.abort())
    const release=()=>{off();offAccess()}
    const active=AbortSignal.any([lifetime,changed.signal,...(signal?[signal]:[])])
    try {
      return await forwardStream(s=>send([{type:'network.connect'}],url.href,s,verb,scope.body,undefined,undefined,
        !!scope.upload,scope.upload,undefined,headers,true),active,release,120000,true)
    } catch(error) {release();throw error}
  }
  function resolve(conn:Connection) {
    if(!bound(conn) || api.custom) return
    const c=conn.config,access=c.access
    const {origin}=select(c)
    const requested=policy.chosen(c)
    const scope=(origin===rule.origin?conn.credentials:conn.credentials.resources?.[api.fallback!.backend])?.scope
    if(typeof scope!=='string') return
    const granted=scope.split(/\s+/).map(s=>s.startsWith('https://')?s:origin+'/'+s)
    if(!policy.covers(granted,requested.map(s=>origin+'/'+s))) return
    return {origin,access,backend:c.backend??api.backend,scopes:requested}
  }
  return {service,bound,dispatch,resolve}
}
