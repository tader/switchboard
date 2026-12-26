import {relayAdapter} from './web-relay.ts'
import {directDownload,internal,localCheck,mappedTransfer,translated} from './transfer.ts'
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
export const mappedServices=new WeakSet<ServiceDefinition>()
type Parent={worker?:Pick<Package,'code'|'bundle'>;identity:string;policy:Policy;app:Application;references:Map<string,object>;lifetime:AbortSignal}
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
  let references=pkg.references,worker:Pick<Package,'code'|'bundle'>=pkg
  if(owner && owner!==id) {
    if(pkg.dependencies.length!==1 || pkg.dependencies[0]!==owner) return deny()
    const base=dependency?.(owner)?.services?.[0]
    const parent=base && applications.get(base)
    if(!parent) return deny()
    compatibleApplication(parent,pkg.identity,policy)
    lifetime=AbortSignal.any([lifetime,parent.lifetime])
    app=parent.app
    references=parent.references
    if(api.mapper) {
      if(!parent.worker?.bundle) return deny()
      worker=parent.worker
    }
  } else if(pkg.dependencies.length) deny()
  const consumer=webConsumer(policy,lifetime,send,obtain)
  const relay=api.relay?relayAdapter(policy,pkg,consumer,send,lifetime):undefined
  const authMethods=relay?[relay.auth]:api.mapper?[{...consumer,reusable:undefined,token:undefined,authorize:async(req:import('../api.ts').OutgoingRequest,conn:Connection,opts:{signal?:AbortSignal;force?:boolean})=>{
    localCheck(policy,req.url,req.method,conn.config)
    const result=await consumer.token!(conn,opts)
    req.headers.set('authorization','Bearer '+result.accessToken)
    if(result.credentials) return {credentials:result.credentials}
  }}]:[consumer,...await oauthMethods(policy,app,lifetime,send)]
  function bound(conn:Connection) {
    try {
      if(conn.serviceId!==api.service || lifetime.aborted) return false
      if(conn.methodId===linked) return !!conn.config.authenticationSource && !!select(conn.config)
      const kind=conn.methodId===method('device')?'device':conn.methodId===method('oauth')?'oauth':''
      return !!kind && !!api.app && conn.config.binding===oauthConfig(policy,app,kind,conn.config).binding
    } catch {return false}
  }
  const base=(conn:Connection)=>api.mapper||relay?internal:select(conn.config).origin+select(conn.config).path
  const preview=api.preview
  const service:ServiceDefinition={
    id:api.service,name,icon:'icon.svg',baseUrl:base,allowedHosts:conn=>[new URL(base(conn)).host],authMethods,
    outputPreviews:preview?[{origin:api.mapper||relay?internal:rule.origin,method:'GET',path:preview.path,
      fields:{[preview.field]:{maxBytes:preview.maxBytes}},authMethods:authMethods.map(m=>m.id)}]:undefined,
    openapi:api.reference?conn=>{
      if(!bound(conn)) return
      const variant=select(conn.config).origin===rule.origin?api.reference!:api.reference+'-'+api.fallback!.backend
      const doc=references.get(variant)
      if(doc) return {...doc,servers:[{url:base(conn)}]}
    }:undefined,
  }
  if(api.mapper) mappedServices.add(service)
  if(id===owner) applications.set(service,{worker,identity:pkg.identity,policy,app,references,lifetime})
  function watch(scope:{connection:string;values?:Choices},signal?:AbortSignal) {
    const changed=new AbortController()
    const off=onConnectionChange(key=>{if(!key||key===scope.connection||key===scope.values?.authenticationSource)changed.abort()})
    const offAccess=onAccessChange(()=>changed.abort())
    return {release:()=>{off();offAccess()},active:AbortSignal.any([lifetime,changed.signal,...(signal?[signal]:[])])}
  }
  async function dispatch(url:URL,verb:string,signal?:AbortSignal,scope?:{headers?:Headers;user?:string;connection:string;values?:Choices;body?:string|Uint8Array|null;upload?:Upload}) {
    if(relay) {
      if(!scope?.values || scope.upload) return deny()
      const {release,active}=watch(scope,signal)
      try {return await relay.dispatch(url,verb,scope,AbortSignal.any([active,AbortSignal.timeout(140000)]))}
      finally {release()}
    }
    const authorization=scope?.headers?.get('authorization')
    if(!scope?.values || !authorization) return deny()
    if(!api.mapper) check(scope.values,url,verb,!!scope.values.authenticationSource)
    const headers:Record<string,string>={authorization,'accept-encoding':'identity'}
    for(const [k,v] of scope.headers??[]) if(['accept','content-type','if-match','if-none-match','range','cache-control',
      'prefer','client-request-id'].includes(k) || api.headers?.includes(k)) headers[k]=v
    const {release,active}=watch(scope,signal)
    try {
      if(api.mapper) {
        if(scope.upload || scope.body && Buffer.byteLength(scope.body)>2*1024*1024) return deny()
        try {
          return await mappedTransfer(policy,{source:worker.code,bundle:worker.bundle},url,verb,scope.values,scope.body,authorization,active,send)
        } finally {release()}
      }
      return await forwardStream(s=>send([{type:'network.connect'}],url.href,s,verb,scope.body,undefined,undefined,
        !!scope.upload,scope.upload,undefined,headers,true),active,release,120000,true)
    } catch(error) {release();throw error}
  }
  function resolve(conn:Connection) {
    if(!bound(conn) || api.custom) return
    const c=conn.config,access=c.access
    const {origin}=select(c)
    const requested=policy.chosen(c)
    const scope=(relay?relay.sessionFor(conn):origin===rule.origin?conn.credentials:conn.credentials.resources?.[api.fallback!.backend])?.scope
    if(typeof scope!=='string') return
    const granted=scope.split(/\s+/).map(s=>s.startsWith('https://')?s:origin+'/'+s)
    if(!policy.covers(granted,requested.map(s=>origin+'/'+s))) return
    return {subject:relay?{...relay.sessionFor(conn).identity,name:conn.account?.label}:undefined,origin:relay?internal:origin,access,backend:c.backend??api.backend,scopes:requested}
  }
  function download() {
    const d=api.download
    if(!d) return
    const methods=authMethods.map(m=>({...m,reusable:undefined,token:undefined,
      authorize:(req:import('../api.ts').OutgoingRequest,conn:Connection,opts:{signal?:AbortSignal;force?:boolean})=>
        m.authorize({...req,url:translated(policy,req.url,req.method)},conn,opts)}))
    const doc=references.get(d.reference)
    const service:ServiceDefinition={id:d.service,name:d.label,icon:'icon.svg',baseUrl:internal,
      allowedHosts:[new URL(internal).host],authMethods:methods,openapi:doc?{...doc,servers:[{url:internal}]}:undefined}
    return {service,bound:(conn:Connection)=>conn.serviceId===d.service && bound({...conn,serviceId:api.service}),
      async dispatch(url:URL,verb:string,signal?:AbortSignal,scope?:Parameters<typeof dispatch>[3]) {
        const bearer=scope?.headers?.get('authorization')
        if(!bearer || !scope?.values || scope.upload || scope.body) return deny()
        const {release,active}=watch(scope,signal)
        try {
          return await directDownload(policy,url,verb,scope.values,bearer,AbortSignal.any([active,AbortSignal.timeout(60000)]),send)
        } finally {release()}
      }}
  }
  return {service,bound,dispatch,resolve,download:download()}
}
