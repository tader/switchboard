import {z} from 'zod'
import type {Connection,ServiceDefinition,WebSocketChannel,WebSocketSession} from '../api.ts'
import type {Profile} from './profile-schema.ts'
import {runIsolated,type SandboxRequest} from './run.ts'
import {WS_LIMITS} from '../../websocket-schema.ts'
import {relays} from './relay.ts'

// Only accept bounded data schemas. Never compile patterns, references or extensions.
const key=z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,80}$/).refine(k=>k!=='constructor' && k!=='prototype')
const scalar=z.enum(['string','number','integer','boolean','array','object','null'])
function shape(depth:number):z.ZodType<Record<string,unknown>> {
  const child=depth?shape(depth-1):z.never()
  return z.strictObject({
    type:z.union([scalar,z.array(scalar).max(4)]),
    properties:z.record(key,child).optional(),required:z.array(key).max(64).optional(),
    additionalProperties:z.boolean().optional(),items:child.optional(),
    enum:z.array(z.string().max(128)).max(64).optional(),description:z.string().max(1024).optional(),
  })
}
const schema=shape(6)
const operations=z.array(z.strictObject({
  id:z.string(),title:z.string().max(256),description:z.string().max(2048).optional(),
  mode:z.enum(['command','subscription']),dedicatedSession:z.boolean().optional(),taskEligible:z.boolean().optional(),
  inputSchema:schema,outputSchema:schema.optional(),eventSchema:schema.optional(),
  rest:z.strictObject({method:z.enum(['GET','POST','PUT']),path:z.string()}).optional(),
  readOnlyHint:z.boolean().optional(),idempotentHint:z.boolean().optional(),
})).max(128)

type Worker=Pick<SandboxRequest,'source'|'bundle'>
const rejected=()=>Error('WebSocket operation rejected')
function createSession(worker:Worker,channel:WebSocketChannel,signal:AbortSignal):WebSocketSession {
  const life=new AbortController()
  const active=AbortSignal.any([signal,life.signal])
  const calls=new Map<number,{finish:(error?:Error,value?:unknown)=>void;emit?:(value:unknown)=>void}>()
  let counter=0
  let send:((value:object)=>void)|undefined
  const stop=()=>{
    life.abort()
    for(const entry of calls.values()) entry.finish(rejected())
    calls.clear()
  }
  const queue:object[]=[]
  function post(message:object) {
    if(active.aborted) return
    try {
      if(send) send(message)
      else if(queue.length<32) queue.push(message)
      else stop()
    } catch {stop()}
  }
  const socket:NonNullable<SandboxRequest['socket']>=async(msg,write)=>{
    active.throwIfAborted()
    if(!send) {
      if(msg?.type!=='ready') throw rejected()
      send=write
      queue.splice(0).forEach(post)
      void (async()=>{
        while(!active.aborted) {
          const value=await channel.receive(active)
          const text=typeof value==='string'?value:new TextDecoder('utf-8',{fatal:true}).decode(value)
          post({type:'frame',value:text})
        }
      })().catch(stop)
      return
    }
    if(msg?.type==='frame' && typeof msg.value==='string' && Buffer.byteLength(msg.value)<=WS_LIMITS.message) {
      await channel.send(msg.value)
      return
    }
    if(!Number.isSafeInteger(msg?.id)) throw rejected()
    const call=calls.get(msg.id)
    if(!call) return
    if(msg.type==='event' && call.emit) call.emit(msg.value)
    else if(msg.type==='error') call.finish(rejected())
    else if(msg.type==='complete') call.finish(undefined,msg.value)
    else throw rejected()
  }
  void runIsolated({...worker,socket,signal:active,timeoutMs:86400000}).then(stop,stop)
  function request(operationId:string,args:object,signal:AbortSignal,emit?:(value:unknown)=>void) {
    const id=++counter
    function cancel() {
      const current=calls.get(id)
      if(!current) return
      // A dedicated command can acknowledge cancellation after cleaning up.
      // The transport enforces its own hard stop if the worker fails to reply.
      if(emit) current.finish(rejected())
      signal.removeEventListener('abort',cancel)
      post({type:'cancel',id})
    }
    const result=new Promise<unknown>((resolve,reject)=>{
      active.throwIfAborted()
      signal.throwIfAborted()
      if(calls.size>=256) throw rejected()
      const finish=(error?:Error,value?:unknown)=>{
        if(error || !emit) {
          signal.removeEventListener('abort',cancel)
          calls.delete(id)
        }
        if(error) reject(error)
        else resolve(value)
      }
      calls.set(id,{finish,emit})
      signal.addEventListener('abort',cancel,{once:true})
      post({type:emit?'subscribe':'call',operationId,args,id})
    })
    return {result,cancel}
  }
  return {
    call:(id,args,signal)=>request(id,args,signal).result,
    async subscribe(id,args,emit,signal){
      const pending=request(id,args,signal,emit)
      await pending.result
      return {stop:pending.cancel}
    },
    dispose:stop,
  }
}

export function bindProfileSocket(service:ServiceDefinition,lifetime:AbortSignal,worker:Worker,
  profile:NonNullable<Profile['socket']>,target:(conn:Connection)=>{root:string;local:boolean},metadata:unknown) {
  function rule(conn:Connection) {
    lifetime.throwIfAborted()
    const {root,local}=target(conn)
    const url=new URL(root+profile.path)
    url.protocol=url.protocol==='https:'?'wss:':'ws:'
    return {origin:url.origin,path:url.pathname,methods:['GET' as const],query:[],duplex:true as const,local}
  }
  service.websocket={
    operations:operations.parse(metadata),proxy:!!profile.proxy,
    endpoint:conn=>{const r=rule(conn);return r.origin+r.path},
    createSession:({channel,signal})=>createSession(worker,channel,signal),
  }
  for(const method of service.authMethods) {
    method.authenticateWebSocket=async (channel,conn,{signal})=>{
      const frame=async()=>{
        const value=await channel.receive(signal)
        const text=typeof value==='string'?value:new TextDecoder('utf-8',{fatal:true}).decode(value)
        return JSON.parse(text)?.[profile.field]
      }
      if(await frame()!==profile.greeting) throw rejected()
      lifetime.throwIfAborted()
      signal.throwIfAborted()
      if(conn.methodId!==method.id) throw rejected()
      rule(conn)
      const token=conn.credentials.accessToken??conn.credentials.token
      if(typeof token!=='string' || !token) throw rejected()
      await channel.send(JSON.stringify({[profile.field]:profile.reply,[profile.token]:token}))
      const result=await frame()
      if(result===profile.rejected) throw Object.assign(rejected(),{code:'WEBSOCKET_AUTH_REJECTED'})
      if(result!==profile.accepted) throw rejected()
    }
  }
  relays.set(service,{lifetime,rule,operations:true})
}
