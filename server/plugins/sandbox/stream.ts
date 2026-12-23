import WebSocket from 'ws'
import type { ClientRequestArgs } from 'node:http'

/** Text frames become JSON strings, one per line. Pause the socket between pulls.
 * A single TCP read can still contain many frames, so bound the queue too. */
export function socketStream(url:URL,options:ClientRequestArgs,signal:AbortSignal):Promise<Response> {
  return new Promise((resolve,reject)=>{
    const socket=new WebSocket(url,{...options,followRedirects:false,perMessageDeflate:false,
      maxPayload:256*1024,handshakeTimeout:4000})
    let ended=false
    const abort=()=>fail(signal.reason)
    function finish() {
      ended=true
      signal.removeEventListener('abort',abort)
    }
    function fail(error:unknown) {
      if (ended) return
      finish()
      socket.terminate()
      controller.error(error)
      reject(error)
    }
    let controller:ReadableStreamDefaultController<Uint8Array>
    const body=new ReadableStream<Uint8Array>({
      start(c){controller=c},
      pull(){if (!ended && socket.readyState===WebSocket.OPEN) socket.resume()},
      cancel(){finish();socket.terminate()},
    },new ByteLengthQueuingStrategy({highWaterMark:64*1024}))
    socket.on('error',fail)
    socket.once('open',()=>resolve(new Response(body,{headers:{'content-type':'application/x-ndjson'}})))
    socket.on('message',(data,binary)=>{
      if (ended) return
      if (binary || (controller.desiredSize ?? 0)<0) return fail(Error('Invalid or excessive socket data'))
      controller.enqueue(Buffer.from(JSON.stringify(data.toString())+'\n'))
      if ((controller.desiredSize ?? 0)<=0) socket.pause()
    })
    socket.once('close',code=>{
      if (ended) return
      if (code!==1000) return fail(Error('Socket interrupted'))
      finish()
      controller.close()
    })
    signal.addEventListener('abort',abort,{once:true})
  })
}

let streams=0
/** Hold the permission binding until EOF, cancellation, timeout or revocation.
 * The worker has already exited. Never forward cookies or active content types. */
export async function forwardStream(open:(signal:AbortSignal)=>Promise<Response>,active:AbortSignal,release:()=>void,openTimeout=10_000,hostResponse=false) {
  if (streams>=32) throw Error('Stream capacity reached')
  streams++
  const stop=new AbortController()
  const signal=AbortSignal.any([active,stop.signal,AbortSignal.timeout(30*60_000)])
  let done=false
  let reader:ReadableStreamDefaultReader<Uint8Array>|undefined
  let controller:ReadableStreamDefaultController<Uint8Array>|undefined
  function finish() {
    if (done) return
    done=true
    signal.removeEventListener('abort',abort)
    stop.abort()
    void reader?.cancel().catch(()=>{})
    streams--
    release()
  }
  function abort() {
    controller?.error(Error('Stream interrupted'))
    finish()
  }
  try {
    signal.throwIfAborted()
    const timer=setTimeout(()=>stop.abort(),openTimeout)
    const upstream=await open(signal).finally(()=>clearTimeout(timer))
    signal.throwIfAborted()
    if ((!hostResponse && !upstream.ok) || !upstream.body) {
      finish()
      return new Response(null,{status:upstream.status,headers:hostResponse?upstream.headers:undefined})
    }
    const type=upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    const contentType=type==='text/event-stream'||type==='application/x-ndjson'?type:'application/octet-stream'
    const source=reader=upstream.body.getReader()
    const body=new ReadableStream<Uint8Array>({
      start(c){controller=c; signal.addEventListener('abort',abort,{once:true})},
      async pull(c){
        try {
          const chunk=await source.read()
          if (done) return
          if (chunk.done) { c.close(); finish() }
          else c.enqueue(chunk.value)
        } catch { abort() }
      },
      cancel:finish,
    },{highWaterMark:0})
    return new Response(body,{status:upstream.status,headers:hostResponse?upstream.headers:{
      'content-type':contentType,'cache-control':'no-store','x-content-type-options':'nosniff',
    }})
  } catch (error) {
    finish()
    throw error
  }
}
