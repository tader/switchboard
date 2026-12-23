import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import type {Connection,ContractWatchContext,ServiceDefinition} from '../api.ts'
import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange} from '../../connection-events.ts'
import {sessionHeader} from './browser.ts'
import {approvedRequest} from './network.ts'
import {forHandler,type Grant} from './permissions.ts'
import {forwardStream} from './stream.ts'

type Rule=Extract<Grant,{type:'network.http'}>['rules'][number]
export function watchField(rule:Rule) {
  return 'watch_'+createHash('sha256').update(JSON.stringify([rule.origin,rule.path,rule.local,rule.bearer,rule.methods,rule.query])).digest('hex')
}

// Discovery and dispatch must agree on whether this connection opted in.
export const liveReceivers=new WeakMap<ServiceDefinition,(conn:Connection)=>boolean>()
export function approvedWatch(conn:Connection,source:string,grants:Grant[]) {
  const rule=grants.flatMap(g=>g.type==='network.http'?g.rules:[]).find(r=>r.handler==='watch')
  if (rule && conn.config.sourceBinding===source && conn.config.origin===rule.origin &&
      conn.config[watchField(rule)]===true) return rule
}

const limit=64*1024

// Split on the wire before decoding. A UTF-8 character or CRLF may span reads.
export async function* messages(body:ReadableStream<Uint8Array>,type:string,socket:boolean) {
  const sse=type==='text/event-stream'
  if (!sse && type!=='application/x-ndjson') {
    await body.cancel()
    throw Error('Unsupported event stream')
  }
  const line=Buffer.alloc(limit)
  const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
  let bytes=0,total=0,size=0,cr=false,first=true
  let data:string[]=[]
  for await (const chunk of body) {
    total+=chunk.length
    if (total>32*1024*1024) throw Error('Event stream limit reached')
    for (const byte of chunk) {
      if (cr && byte===10) {cr=false;continue}
      cr=byte===13
      if (!cr && byte!==10) {
        if (bytes===limit) throw Error('Event line too large')
        line[bytes++]=byte
        continue
      }
      const length=bytes
      let text=decoder.decode(line.subarray(0,bytes))
      bytes=0
      if (first) text=text.replace(/^\uFEFF/,'')
      first=false
      if (!sse) {
        if (!text.trim()) continue
        const parsed=JSON.parse(text)
        if (socket && typeof parsed!=='string') throw Error('Invalid socket frame')
        yield socket?parsed as string:text
      } else if (!text) {
        if (data.length) yield data.join('\n')
        data=[]
        size=0
      } else if (text==='data' || text.startsWith('data:')) {
        size+=length+1
        if (size>limit) throw Error('Event too large')
        data.push(text.slice(5).replace(/^ /,''))
      }
    }
  }
}

export async function receiveChanges(ctx:ContractWatchContext,source:string,lifetime:AbortSignal,grants:Grant[],
  processMessage:(message:string,signal:AbortSignal)=>Promise<void>) {
  const {connection:conn}=ctx
  const allowed=forHandler(grants,'watch')
  const rule=approvedWatch(conn,source,allowed)
  if (!ctx.checkAccess || !rule)
    throw Object.assign(Error('Live updates disabled'),{code:'watch_not_supported'})
  const stop=new AbortController()
  const changed=onConnectionChange(id=>{if (!id || id===conn.id) stop.abort()})
  const access=onAccessChange(()=>stop.abort())
  const active=AbortSignal.any([ctx.signal,lifetime,stop.signal])
  const target=rule.origin+rule.path
  const check=async()=>{
    active.throwIfAborted()
    await ctx.checkAccess!()
    active.throwIfAborted()
  }
  try {
    await check()
    const response=await forwardStream(signal=>approvedRequest(allowed,target,signal,'GET',undefined,
      sessionHeader(allowed,conn.credentials?.session,target,'GET'),conn.config,true,undefined,check),active,()=>{})
    if (!response.ok || !response.body) throw Error('Event source unavailable')
    for await (const message of messages(response.body,response.headers.get('content-type')??'',rule.origin.startsWith('ws'))) {
      await check()
      await processMessage(message,active)
      // Bound process launches and let upstream backpressure take effect.
      await delay(250,undefined,{signal:active})
    }
  } finally {stop.abort();changed();access()}
}
