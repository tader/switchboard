import { createHash } from 'node:crypto'
import type { Connection, ServiceDefinition } from '../api.ts'
import { tenantTemplate, type Grant } from './permissions.ts'
import { forbidden } from '../../http.ts'
import { sessionAccountId, sessionHeader } from './browser.ts'

type Rule=Extract<Grant,{type:'network.http'}>['rules'][number]
type Source={conn:Connection;service:ServiceDefinition;row:{status:string}}
type Renew=(conn:Connection,allowed:Grant[],rule:Rule,signal:AbortSignal)=>Promise<unknown>
type Load=(owner:string,ref:string)=>Source

// Store an immutable reference in connection config, never a copy of the cookie.
const servers=new WeakMap<ServiceDefinition,Map<string,string>>()
const consumerSources=new WeakMap<ServiceDefinition,{source:string;lifetime:AbortSignal}>()
const consumers=new WeakMap<ServiceDefinition,(config:Record<string,unknown>)=>Rule[]>()
const providers=new WeakMap<ServiceDefinition,{
  lifetime:AbortSignal
  source:string
  renew?:Renew
  grants:(config:Record<string,unknown>)=>Grant[]
}>()

export function shareField(rule:Rule) {
  return 'share_'+createHash('sha256').update(JSON.stringify(rule)).digest('hex')
}

export function registerSessionLinks(service:ServiceDefinition,rules:Rule[],source:string,lifetime:AbortSignal,
  grants:(config:Record<string,unknown>)=>Grant[],renew?:Renew,methodServers?:Map<string,string>) {
  if (methodServers?.size) servers.set(service,methodServers)
  for (const method of service.authMethods??[]) {
    const origin=methodServers?.get(method.id)
    if(!origin) continue
    const source=rules.find(r=>r.peerSession && r.sessionFrom)?.sessionFrom
    if(source){
      const field=method.fields?.find(f=>f.key==='browserConnection')
      if(!field) throw forbidden('Missing authentication source field')
      field.type='credential-source'
      field.credentialFormat=peerFormat(source,origin)
    }
    if(rules.some(r=>r.peerSession && r.shareWith)){
      method.credentialProvider={format:peerFormat(service.id,origin),async provide(){
        throw forbidden('This connection supports scoped requests only')
      }}
    }
  }
  const receive=rules.find(rule=>rule.sessionFrom)
  if (receive) consumerSources.set(service,{source,lifetime})
  if (receive) consumers.set(service,config=>grants(config).flatMap(g=>
    g.type==='network.http'?g.rules.filter(r=>r.sessionFrom):[]))
  if (rules.some(rule=>rule.shareWith)) providers.set(service,{source,lifetime,grants,renew})
}

export function binding(rules:Rule[]) {
  if (!rules.length) throw forbidden('No linked routes approved')
  if (rules.length===1 && !rules[0].handler) return shareField(rules[0])
  return 'share_'+createHash('sha256').update(JSON.stringify(rules)).digest('hex')
}

export function sameRoute(a:Rule,b:Rule) {
  const shape=({sessionFrom,shareWith,...rule}:Rule)=>JSON.stringify(rule)
  return shape(a)===shape(b)
}

function approved(owner:string,ref:string,consumer:string,rules:Rule[],load:Load) {
  const [rule]=rules
  if (!rule) throw forbidden('No linked routes approved')
  if (!ref) throw forbidden('Choose a browser connection')
  const {conn,service,row}=load(owner,ref)
  const provider=providers.get(service)
  if (!provider || provider.lifetime.aborted || row.status!=='ok' || !conn.bindingRevision ||
      service.id!==rule.sessionFrom || conn.serviceId!==service.id || conn.config.sourceBinding!==provider.source ||
      conn.config.origin!==rule.origin) throw forbidden('Incompatible browser connection')
  const grants=provider.grants(conn.config)
  const shares=grants.flatMap(g=>g.type==='network.http'?g.rules:[])
  if (!rules.every(route=>shares.some(candidate=>candidate.shareWith===consumer &&
      sameRoute(candidate,route) && conn.config[shareField(candidate)]===true)))
    throw forbidden('The browser connection does not allow this service')
  return {conn,provider,grants,rule}
}

export async function renewLinkedSession(owner:string,service:ServiceDefinition,connection:Connection,load:Load,
  method:string,signal:AbortSignal,save:(id:string,credentials:unknown)=>void,scoped?:Rule[]) {
  const config=connection.config
  const rules=scoped??consumers.get(service)?.(config)
  if (!rules || config.browserRule!==binding(rules)) return
  const route=rules.find(rule=>rule.incoming?.some(m=>m===method))
  if (!route) return
  const read=()=>approved(owner,config.browserConnection,service.id,rules,load)
  const {conn,provider,grants}=read()
  const old=conn.credentials.session
  if (!provider.renew || conn.id!==config.browserConnection || conn.bindingRevision!==config.browserRevision ||
      !old?.subject || (old.expires!==undefined && old.expires>Date.now()+30_000) ||
      conn.account?.id!==sessionAccountId(route.origin,old.subject)) return
  signal.throwIfAborted()
  const session=await provider.renew(conn,grants,route,signal)
  if (!session) return
  signal.throwIfAborted()
  const current=read()
  if (provider!==current.provider || current.conn.id!==conn.id || current.conn.bindingRevision!==conn.bindingRevision ||
      current.conn.account?.id!==conn.account.id || JSON.stringify(current.conn.credentials.session)!==JSON.stringify(old))
    throw forbidden('Session changed during renewal')
  save(conn.id,{...conn.credentials,session})
}

function resolve(owner:string,ref:string,consumer:string,rules:Rule[],load:Load) {
  const {conn,provider,grants,rule}=approved(owner,ref,consumer,rules,load)
  const cookie=sessionHeader(grants,conn.credentials.session,rule.origin+rule.path,rule.methods[0])
  if (!cookie) throw forbidden('The browser session is unavailable')
  const worker=rule.handler==='request'?{origin:rule.origin,routes:rules,
    account:conn.account?.id?{id:conn.credentials.session.subject??conn.account.id,name:conn.account.label}:undefined}:undefined
  return {id:conn.id,revision:conn.bindingRevision,cookie,lifetime:provider.lifetime,worker}
}

export function peerFormat(provider:string,origin:string){
  return 'routes/'+createHash('sha256').update(JSON.stringify([provider,origin])).digest('hex')
}
export function sessionBinding(service:ServiceDefinition,methodId:string) {
  const consumer=consumerSources.get(service)
  const link=consumer ?? providers.get(service)
  if (link && !link.lifetime.aborted && servers.get(service)?.has(methodId))
    return {source:link.source,consumer:!!consumer}
}

// Use host-issued identities, never a plugin's archived credential layout.
export function checkSessionSwitch(owner:string,service:ServiceDefinition,previous:Connection,methodId:string,
  config:Record<string,any>,load:Load,restoring:boolean) {
  const sites=servers.get(service)
  if(!sites) return
  const site=sites.get(methodId)
  const target=site===tenantTemplate ? URL.parse(String(config.origin))?.origin : site
  const identity=previous.account?.id
  const linked=restoring && sessionBinding(service,methodId)?.consumer
  if(!target || (!linked && target!==previous.config.origin))
    throw forbidden('Keep the original browser connection site when changing sign-in methods')
  if(!restoring) return
  if(!identity || !identity.startsWith(sessionAccountId(target,'')))
    throw forbidden('Keep the original browser connection site when changing sign-in methods')
  if(!linked) return
  if(config.browserPeer) throw forbidden('Choose a local connection for the original account')
  const session=linkedSession(owner,service,{...previous,config},load)
  const parent=session && load(owner,session.id).conn
  const subject=parent?.credentials.session?.subject
  if(!subject || parent?.account?.id!==identity || sessionAccountId(target,subject)!==identity)
    throw forbidden('Choose a connection for the original account')
  return parent.account
}
export function dynamicSiteMethod(service:ServiceDefinition,id:string) {
  return servers.get(service)?.get(id)===tenantTemplate
}
export function consumerRules(service:ServiceDefinition,config:Record<string,any>,methodId?:string){
  if(methodId && servers.has(service) && !dynamicSiteMethod(service,methodId)) config.origin=servers.get(service)!.get(methodId)
  return consumers.get(service)?.(config)
}
export function routeKey({sessionFrom,shareWith,...rule}:Rule) {
  return createHash('sha256').update(JSON.stringify(rule)).digest('hex')
}
export function peerRoutes(service:ServiceDefinition,conn:Connection,consumer:string,keys:string[]){
  const p=providers.get(service)
  if(!p||p.lifetime.aborted||conn.config.sourceBinding!==p.source) throw forbidden('Session source unavailable')
  const offers=p.grants(conn.config).flatMap(g=>g.type==='network.http'?g.rules:[])
  return keys.map(key=>{
    const candidates=offers.filter(r=>r.peerSession && r.shareWith===consumer && r.origin===conn.config.origin &&
      routeKey(r)===key && conn.config[shareField(r)]===true)
    if(candidates.length!==1) throw forbidden('Unapproved shared route')
    const {shareWith,...rule}=candidates[0]
    return {...rule,sessionFrom:service.id}
  })
}
export function bindSessionLink(owner:string,service:ServiceDefinition,config:Record<string,any>,load:Load,methodId?:string) {
  if(methodId && consumers.has(service) && dynamicSiteMethod(service,methodId))
    config.origin=load(owner,config.browserConnection).conn.config.origin
  const rules=consumerRules(service,config,methodId)
  if (!rules) return
  const source=resolve(owner,config.browserConnection,service.id,rules,load)
  config.browserConnection=source.id
  config.browserRevision=source.revision
  config.browserRule=binding(rules)
}

export function linkedSession(owner:string,service:ServiceDefinition,connection:Connection,load:Load,scoped?:Rule[]): (ReturnType<typeof resolve> & {close?:()=>void;forward?:(message:unknown,signal:AbortSignal)=>Promise<Response>;beforeSend:()=>Promise<void>})|undefined {
  const config=connection.config
  const rules=scoped??consumers.get(service)?.(config)
  if (!rules) return
  if (config.browserRule!==binding(rules)) throw forbidden('Reconnect after session permissions changed')
  const source=resolve(owner,config.browserConnection,service.id,rules,load)
  if (source.id!==config.browserConnection || source.revision!==config.browserRevision)
    throw forbidden('Reconnect after the browser connection changed')
  // Recheck after the worker and DNS lookup. A rotation must not send an
  // earlier credential or put an unmasked replacement into this request.
  return {...source,beforeSend:async()=>{
    source.lifetime.throwIfAborted()
    const current=resolve(owner,source.id,service.id,rules,load)
    if (current.id!==source.id || current.revision!==source.revision ||
        current.lifetime!==source.lifetime || current.cookie!==source.cookie)
      throw forbidden('Browser session changed during the request')
  }}
}
