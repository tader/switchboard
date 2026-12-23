import { createHash } from 'node:crypto'
import type { Connection, ServiceDefinition } from '../api.ts'
import type { Grant } from './permissions.ts'
import { forbidden } from '../../http.ts'
import { sessionHeader } from './browser.ts'

type Rule=Extract<Grant,{type:'network.http'}>['rules'][number]
type Source={conn:Connection;service:ServiceDefinition;row:{status:string}}
type Load=(owner:string,ref:string)=>Source

// Store an immutable reference in connection config, never a copy of the cookie.
const consumers=new WeakMap<ServiceDefinition,Rule>()
const providers=new WeakMap<ServiceDefinition,{
  lifetime:AbortSignal
  source:string
  grants:(config:Record<string,unknown>)=>Grant[]
}>()

export function shareField(rule:Rule) {
  return 'share_'+createHash('sha256').update(JSON.stringify(rule)).digest('hex')
}

export function registerSessionLinks(service:ServiceDefinition,rules:Rule[],source:string,lifetime:AbortSignal,
  grants:(config:Record<string,unknown>)=>Grant[]) {
  const receive=rules.find(rule=>rule.sessionFrom)
  if (receive) consumers.set(service,receive)
  if (rules.some(rule=>rule.shareWith)) providers.set(service,{source,lifetime,grants})
}

function resolve(owner:string,ref:string,consumer:string,rule:Rule,load:Load) {
  if (!ref) throw forbidden('Choose a browser connection')
  const {conn,service,row}=load(owner,ref)
  const provider=providers.get(service)
  if (!provider || provider.lifetime.aborted || row.status!=='ok' || !conn.bindingRevision ||
      service.id!==rule.sessionFrom || conn.serviceId!==service.id || conn.config.sourceBinding!==provider.source ||
      conn.config.origin!==rule.origin) throw forbidden('Incompatible browser connection')
  const grants=provider.grants(conn.config)
  const share=grants.flatMap(g=>g.type==='network.http'?g.rules:[]).find(candidate=>
    candidate.shareWith===consumer && candidate.origin===rule.origin && candidate.path===rule.path &&
    candidate.local===rule.local && conn.config[shareField(candidate)]===true)
  if (!share) throw forbidden('The browser connection does not allow this service')
  const cookie=sessionHeader(grants,conn.credentials.session,rule.origin+rule.path,'GET')
  if (!cookie) throw forbidden('The browser session is unavailable')
  return {id:conn.id,revision:conn.bindingRevision,cookie,lifetime:provider.lifetime}
}

export function bindSessionLink(owner:string,service:ServiceDefinition,config:Record<string,any>,load:Load) {
  const rule=consumers.get(service)
  if (!rule) return
  const source=resolve(owner,config.browserConnection,service.id,rule,load)
  config.browserConnection=source.id
  config.browserRevision=source.revision
  config.browserRule=shareField(rule)
}

export function linkedSession(owner:string,service:ServiceDefinition,connection:Connection,load:Load) {
  const rule=consumers.get(service)
  if (!rule) return
  const config=connection.config
  if (config.browserRule!==shareField(rule)) throw forbidden('Reconnect after session permissions changed')
  const source=resolve(owner,config.browserConnection,service.id,rule,load)
  if (source.id!==config.browserConnection || source.revision!==config.browserRevision)
    throw forbidden('Reconnect after the browser connection changed')
  // Recheck after the worker and DNS lookup. A rotation must not send an
  // earlier credential or put an unmasked replacement into this request.
  return {...source, beforeSend:async()=>{
    source.lifetime.throwIfAborted()
    const current=resolve(owner,source.id,service.id,rule,load)
    if (current.id!==source.id || current.revision!==source.revision ||
        current.lifetime!==source.lifetime || current.cookie!==source.cookie)
      throw forbidden('Browser session changed during the request')
  }}
}
