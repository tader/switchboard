import { createHash } from 'node:crypto'
import { sendUpload, type Upload } from './upload.ts'
import { socketStream } from './stream.ts'
import WebSocket from 'ws'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import { privateAddress } from '../../public-network.ts'
import { forbidden } from '../../http.ts'
import { matchesHttp, type Grant } from './permissions.ts'

function zone(address:string) {
  // Refuse ambiguous, infrastructure and transition ranges even with a local grant.
  if (isIP(address) === 6) {
    if (address.includes('%')) return 'blocked'
    const ip = new URL('http://[' + address + ']').hostname.slice(1,-1)
    if (ip === 'fd00:ec2::254') return 'blocked'
    if (ip === '::1' || /^f[cd]/.test(ip)) return 'local'
    if (!/^[23]/.test(ip) || /^(2002:|2001:(?:0*:|db8:))/.test(ip)) return 'blocked'
    return 'public'
  }
  if (['100.100.100.200','168.63.129.16'].includes(address)) return 'blocked'
  if (!isIP(address) || /^(0\.|169\.254\.|192\.0\.0\.|198\.1[89]\.)/.test(address) ||
      Number(address.split('.')[0]) >= 224) return 'blocked'
  return privateAddress(address) ? 'local' : 'public'
}

type Rule=Extract<Grant,{type:'network.http'}>['rules'][number]
export function bearerKey(rule:Rule) {
  return 'bearer_'+createHash('sha256').update(JSON.stringify(rule)).digest('hex')
}

// The credential is bound to the exact rule the owner saw at connection time.
export function bearerHeaders(grants:Grant[],raw:string,method:string,local:boolean,values?:Record<string,unknown>) {
  const keys=new Set(grants.flatMap(g=>g.type==='network.http' ? g.rules.filter(rule=>(rule.bearer || rule.oauth) &&
    matchesHttp([{type:'network.http',rules:[rule]}],raw,method,local)).map(bearerKey) : []))
  if (!keys.size) return {}
  const token=values?.[[...keys][0]]
  if (keys.size!==1 || typeof token!=='string' || !/^[a-zA-Z0-9._~+/-]+=*$/.test(token)) throw forbidden('Reconnect with a valid token for this endpoint')
  return {authorization:'Bearer '+token}
}

async function checkedAddresses(grants:Grant[],raw:string,method:string,signal:AbortSignal) {
  const url=new URL(raw)
  const local = grants.some(g=>g.type==='network.local') || matchesHttp(grants,raw,method,true)
  const external = grants.some(g=>g.type==='network.connect') || matchesHttp(grants,raw,method,false)
  if (!local && !external) throw forbidden('Destination denied')
  const host = url.hostname.replace(/^\[|\]$/g,'')
  const addresses = isIP(host) ? [host] : (await lookup(host,{all:true})).map(x => x.address)
  if (!addresses.length || !addresses.every(ip => {
    const kind = zone(ip)
    return (kind === 'local' && local) || (kind === 'public' && external)
  })) throw forbidden('Destination denied')
  signal.throwIfAborted()
  return addresses
}

function pinnedLookup(address:string):NonNullable<http.ClientRequestArgs['lookup']> {
  return (_name,options,callback)=>{
    const family=isIP(address)
    if (options.all) callback(null,[{address,family}])
    else callback(null,address,family)
  }
}

export async function publicSocketLookup(url:URL,signal:AbortSignal) {
  const addresses=await checkedAddresses([{type:'network.connect'}],'https://'+url.host+'/','GET',signal)
  return pinnedLookup(addresses[0])
}

export async function relayLookup(rule:Rule,signal:AbortSignal) {
  if (!rule.duplex || !rule.origin.startsWith('ws') || rule.query.length) throw forbidden('Relay denied')
  const addresses=await checkedAddresses([{type:'network.http',rules:[rule]}],rule.origin+rule.path,'GET',signal)
  return pinnedLookup(addresses[0])
}

export async function approvedRequest(grants:Grant[], raw:string, signal:AbortSignal, method:string, payload?:Uint8Array|string|URLSearchParams|null, cookie?:string, values?:Record<string,unknown>,stream=false,upload?:Upload,beforeSend?:()=>Promise<void>, workerHeaders?:Record<string,string>, hostResponse=false, receiveCookies=false):Promise<Response> {
  signal.throwIfAborted()
  const url = new URL(raw)
  // Form bodies are encoded by the host.
  const form=payload instanceof URLSearchParams
  const body=form?payload.toString():payload
  const localHttp=hostResponse && grants.length===1 && grants[0].type==='network.local' && url.protocol==='http:'
  if (hostResponse && !localHttp && url.protocol!=='https:') throw forbidden('HTTPS required')
  if (form && (method!=='POST' || (!localHttp && url.protocol!=='https:') || beforeSend || upload || cookie || values)) throw forbidden('Invalid token exchange')
  if (upload && (!stream || !['POST','PUT','PATCH'].includes(method) || upload.stream.locked ||
      !Number.isSafeInteger(upload.length) || upload.length<1 || upload.length>256*1024*1024)) throw forbidden('Invalid upload')
  if (stream && ((!upload && method!=='GET') || body!=null)) throw forbidden('Invalid streaming request')
  const websocket = ['ws:', 'wss:'].includes(url.protocol)
  if (url.href !== raw || url.username || url.password || raw.includes('#') ||
      !(websocket || ['https:', 'http:'].includes(url.protocol)) ||
      !['GET','HEAD','POST','PUT','PATCH','DELETE'].includes(method) ||
      (websocket && method !== 'GET') || (body && Buffer.byteLength(body)>256*1024)) throw forbidden('Destination denied')
  const host = url.hostname.replace(/^\[|\]$/g,'')
  const addresses=await checkedAddresses(grants,raw,method,signal)
  if (beforeSend) {
    await beforeSend()
    signal.throwIfAborted()
  }
  // Connect directly to the checked address, retaining the approved Host and TLS name.
  if (websocket) {
    const lookupPinned=pinnedLookup(addresses[0])
    if (stream) return socketStream(url,{lookup:lookupPinned},signal)
    // One bounded incoming message. Keep the approved Host and TLS name on the pinned connection.
    return new Promise((resolve,reject) => {
      const socket = new WebSocket(url, {
        followRedirects:false, perMessageDeflate:false, maxPayload:256*1024, handshakeTimeout:4000,
        lookup:lookupPinned,
      })
      const stop = () => socket.terminate()
      signal.addEventListener('abort',stop,{once:true})
      socket.on('error',reject)
      socket.once('close',()=>{signal.removeEventListener('abort',stop);reject(new Error('Socket closed'))})
      socket.once('message',(data,binary)=>{
        if (binary) reject(new Error('Expected text'))
        else resolve(new Response(data.toString()))
        stop()
      })
    })
  }
  const transport = url.protocol === 'https:' ? https : http
  return new Promise((resolve,reject) => {
    const request = transport.request({
      method,
      hostname:addresses[0], port:url.port || undefined, agent:false, signal,
      servername:isIP(host) ? undefined : host, headers:{...workerHeaders,host:url.host,
        ...(form ? {'content-type':'application/x-www-form-urlencoded',accept:'application/json'} : {}),
        ...(beforeSend && body!=null && !workerHeaders?.['content-type'] ? {'content-type':'application/json'} : {}),
        ...(upload ? {'content-length':String(upload.length),'content-type':'application/octet-stream'} : {}),
        ...bearerHeaders(grants,raw,method,zone(addresses[0])==='local',values),...(cookie && matchesHttp(grants,raw,method,zone(addresses[0])==='local') ? {cookie} : {})},
      path:url.pathname+url.search,
    },response => {
      if (upload && !request.writableFinished) {
        response.destroy()
        request.destroy()
        reject(Error('Destination replied before the upload finished'))
        return
      }
      if (hostResponse && response.statusCode && response.statusCode>=200) {
        const headers=new Headers()
        for (const name of ['content-type','location','link','etag','retry-after','last-modified','content-range',
          'x-ratelimit-limit','x-ratelimit-remaining','x-ratelimit-reset','x-ratelimit-resource','x-next-page']) {
          const value=response.headers[name]
          if (typeof value==='string') headers.set(name,value)
        }
        if (receiveCookies) for (const value of response.headers['set-cookie']??[]) headers.append('set-cookie',value)
        const empty=method==='HEAD' || [204,205,304].includes(response.statusCode)
        if (empty) response.resume()
        resolve(new Response(empty?null:Readable.toWeb(response) as ReadableStream<Uint8Array>,{status:response.statusCode,headers}))
      } else if (form && response.statusCode===400) {
        resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>,{status:400}))
      } else if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy()
        resolve(new Response(null,{status:502}))
      } else if ([204,205].includes(response.statusCode) || method === 'HEAD') {
        response.resume()
        resolve(new Response(null,{status:response.statusCode}))
      } else resolve(new Response(Readable.toWeb(response,{strategy:{highWaterMark:65536,size:chunk=>chunk.byteLength}}) as ReadableStream<Uint8Array>,{status:response.statusCode,
        headers:stream?{'content-type':response.headers['content-type'] ?? ''}:undefined}))
    })
    request.on('error',reject)
    if (upload) {
      sendUpload(upload,request,signal).catch(error=>{request.destroy();reject(error)})
    } else request.end(body ?? undefined)
  })
}
