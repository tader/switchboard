import { Writable } from 'node:stream'
import type { ClientRequest } from 'node:http'
import { badRequest, HttpError } from '../../http.ts'

export interface Upload {
  stream:ReadableStream<Uint8Array>
  length:number
}

// Only the direct proxy can supply a live request body. Never decode this from JSON.
export function proxyUpload(request:Request):Upload {
  const size=request.headers.get('content-length')
  if (!['POST','PUT','PATCH'].includes(request.method) || !request.body ||
      !size || !/^[1-9][0-9]{0,8}$/.test(size) || Number(size)>256*1024*1024) {
    throw badRequest('Streaming uploads require POST, PUT or PATCH with a Content-Length of 1 byte to 256 MiB')
  }
  return {stream:request.body,length:Number(size)}
}

export async function sendUpload(upload:Upload,request:ClientRequest,signal:AbortSignal) {
  let remaining=upload.length
  const checked=new TransformStream<Uint8Array,Uint8Array>({
    transform(chunk,controller) {
      remaining-=chunk.byteLength
      if (remaining<0) throw Error('Upload exceeds declared length')
      controller.enqueue(chunk)
    },
    flush(){if (remaining) throw Error('Incomplete upload')},
  })
  await upload.stream.pipeThrough(checked,{signal}).pipeTo(Writable.toWeb(request),{signal})
}

// Apply the buffered transport limit before allocating an entire client body,
// including on chunked requests with no declared size.
export async function bufferedBody(request:Request,largeGatewayWrite=false) {
  const limit=largeGatewayWrite?6*1024*1024:256*1024
  const reader=request.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks:Uint8Array[]=[]
  let total=0
  try {
    for (;;) {
      const {value,done}=await reader.read()
      if (done) return Buffer.concat(chunks,total)
      total+=value.byteLength
      if (total>limit) {
        void reader.cancel().catch(()=>{})
        throw new HttpError(413,'Isolated requests over 256 KiB require a streaming upload')
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
}
