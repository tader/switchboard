import { createHash } from 'node:crypto'
import { forbidden } from '../../http.ts'
import type { Connection, ServiceDefinition } from '../api.ts'
import type { Grant } from './permissions.ts'

type Rule=Extract<Grant,{type:'network.http'}>['rules'][number]
export function relayField(rule:Rule) {
  return 'relay_'+createHash('sha256').update(JSON.stringify(rule)).digest('hex')
}

// Only the host registers this binding. No worker-supplied headers, frames or URLs.
export const relays=new WeakMap<ServiceDefinition,{
  operations?:true
  lifetime:AbortSignal
  rule:(connection:Connection)=>Rule
}>()

export function bindRelay(service:ServiceDefinition,lifetime:AbortSignal,source:string,
  active:(values:Record<string,unknown>)=>Grant[]) {
  function rule(conn:Connection) {
    lifetime.throwIfAborted()
    const matches=active(conn.config).flatMap(g=>g.type==='network.http'?g.rules:[]).filter(r=>
      r.duplex && r.origin===conn.config.origin && conn.config[relayField(r)]===true)
    if (conn.config.sourceBinding!==source || matches.length!==1) throw forbidden('Choose one approved WebSocket relay')
    return matches[0]
  }
  service.websocket={
    endpoint:conn=>{const r=rule(conn);return r.origin+r.path},
    proxy:true,operations:[],
    createSession(){throw forbidden('Only raw WebSocket relay is available')},
  }
  relays.set(service,{lifetime,rule})
}
