import {z} from 'zod'
import type {Choices,Policy} from './web-api-policy.ts'
import {matchSegments,transferDenied as deny} from './transfer-policy.ts'
import {approvedRequest} from './network.ts'
import {runIsolated} from './run.ts'
import type {Upload} from './upload.ts'

const limit=25*1024*1024
const chunk=96*1024
const operation=z.strictObject({url:z.string().max(16384),method:z.enum(['GET','PUT']),
  version:z.string().regex(/^[\x20-\x7e]{1,1000}$/).optional()})
const part=z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(chunk*4/3)
const packet=z.strictObject({status:z.number().int().min(200).max(599),value:z.unknown().optional()})
export const internal='https://isolated.invalid'
async function bounded(response:Response,signal:AbortSignal,max=limit) {
  const buffers:Buffer[]=[]
  let total=0
  for await(const data of response.body??[]) {
    signal.throwIfAborted()
    total+=data.length
    if(total>max) return deny()
    buffers.push(Buffer.from(data))
  }
  return Buffer.concat(buffers,total)
}
async function request(send:typeof approvedRequest,url:string,signal:AbortSignal,authorization?:string,bytes?:Buffer,version?:string) {
  signal.throwIfAborted()
  const upload:Upload|undefined=bytes?{length:bytes.length,stream:new Response(new Uint8Array(bytes)).body!}:undefined
  const headers:Record<string,string>={'accept-encoding':'identity'}
  if(authorization) headers.authorization=authorization
  if(upload) {
    headers['content-type']='application/octet-stream'
    if(version) headers['if-match']=version
  }
  return send([{type:'network.connect'}],url,signal,upload?'PUT':'GET',undefined,undefined,undefined,
    !!upload,upload,undefined,headers,true)
}
async function download(send:typeof approvedRequest,response:Response,domains:string[],signal:AbortSignal) {
  let hops=0
  while([301,302,303,307,308].includes(response.status)) {
    const target=URL.parse(response.headers.get('location')??'')
    await response.body?.cancel()
    if(++hops>3 || !target || target.protocol!=='https:' || target.username || target.password || target.port ||
      !domains.some(d=>target.hostname===d||target.hostname.endsWith('.'+d))) return deny()
    // Follow signed transfer links only. Never copy credentials or return a signed URL.
    response=await request(send,target.href,signal)
  }
  return response
}

export function translated(policy:Policy,url:URL,verb:string) {
  const d=policy.api.download
  if(!d || verb!=='GET'||url.origin!==internal||url.search||url.hash||url.username||url.password) return deny()
  const bindings=matchSegments(d.request,url.pathname)
  if(!bindings) return deny()
  return new URL(policy.primary+'/'+d.target.map(p=>typeof p==='string'?p:encodeURIComponent(bindings.shift()!.value)).join('/'))
}

export async function directDownload(policy:Policy,url:URL,verb:string,values:Choices,bearer:string,signal:AbortSignal,send:typeof approvedRequest) {
  const upstream=translated(policy,url,verb)
  policy.check(values,upstream,verb,!!values.authenticationSource)
  const response=await download(send,await request(send,upstream.href,signal,bearer),policy.api.download!.redirects,signal)
  if(!response.ok) {await response.body?.cancel(); return new Response(null,{status:response.status})}
  const bytes=await bounded(response,signal)
  signal.throwIfAborted()
  return new Response(new Uint8Array(bytes),{headers:{'content-type':'application/octet-stream','cache-control':'no-store'}})
}
export function localCheck(policy:Policy,url:URL,verb:string,values:Choices) {
  if(!policy.api.mapper || url.origin!==internal || url.username || url.password || url.hash ||
    !(verb==='GET' || verb==='POST' && policy.api.mapper.write.includes(values.access))) deny()
  policy.chosen(values)
}

export async function mappedTransfer(policy:Policy,worker:Pick<Parameters<typeof runIsolated>[0],'source'|'bundle'>,
  url:URL,verb:string,values:Choices,body:Uint8Array|string|null|undefined,bearer:string,
  signal:AbortSignal,send:typeof approvedRequest) {
  localCheck(policy,url,verb,values)
  const mapper=policy.api.mapper!
  let ownerId:string|undefined
  let response=Buffer.alloc(0),offset=0
  const inputs:Buffer[]=[],output:Buffer[]=[]
  let replyBytes=0
  let received=0,written=false,requests=0,returned=0
  const args={action:'map',service:policy.api.service,access:values.access,url:url.href,method:verb,
    body:body?Buffer.from(body).toString():undefined}
  async function checkOwner(value:string,active:AbortSignal) {
    const owner=mapper.owner
    if(!owner) return deny()
    if(owner.except.includes(values.access)) return
    if(ownerId===undefined) {
      const endpoint=policy.primary+'/'+owner.path.join('/')+'?'+new URLSearchParams(owner.query)
      const result=await request(send,endpoint,active,bearer)
      if(!result.ok) {await result.body?.cancel();return deny()}
      const record=JSON.parse((await bounded(result,active,65536)).toString())
      if(typeof record?.[owner.field]!=='string') return deny()
      ownerId=record[owner.field]
    }
    if(value!==ownerId) deny()
  }
  function take() {
    const data=response.subarray(offset,offset+chunk)
    offset+=data.length
    return {data:data.toString('base64'),more:offset<response.length}
  }
  const result=packet.parse(await runIsolated({...worker,args,signal,transferChunks:true,timeoutMs:120000,
    async helper(id,op,value,active) {
      active.throwIfAborted()
      if(id!=='transfer') return deny()
      if(op==='reply') {
        const data=Buffer.from(part.parse(value),'base64')
        replyBytes+=data.length
        if(replyBytes>8*1024*1024) return deny()
        output.push(data)
        return null
      }
      if(op==='append') {
        const data=Buffer.from(part.parse(value),'base64')
        received+=data.length
        if(verb!=='POST' || written || received>limit) return deny()
        inputs.push(data)
        return null
      }
      if(op==='next') {
        if(offset>=response.length) return deny()
        return take()
      }
      if(op!=='request'||++requests>512 || written) return deny()
      const {url:raw,method,version}=operation.parse(value)
      const target=new URL(raw)
      const pairs=[...target.searchParams]
      if(target.href!==raw||!raw.startsWith(policy.primary+'/')||target.origin!==policy.rule.origin||
          target.username||target.password||target.hash||new Set(pairs.map(([k])=>k)).size!==pairs.length) return deny()
      const path=target.pathname.slice(policy.rule.path.length)
      const route=mapper.routes.find(r=>
        ((r.action==='create'||r.action==='replace')?'PUT':'GET')===method &&
        matchSegments(r.path,path) && pairs.every(([k])=>r.query?.includes(k)||Object.hasOwn(r.fixed??{},k)) &&
        Object.entries(r.fixed??{}).every(([k,v])=>target.searchParams.get(k)===v))
      if(!route) return deny()
      for(const binding of matchSegments(route.path,path)!) if(binding.owner) await checkOwner(binding.value,active)
      if(method==='PUT') {
        if(!received || verb!=='POST' || !mapper.write.includes(values.access) ||
          route.action==='replace' && (!version || !/^"[^"*]+"$/.test(version))) return deny()
        written=true
      }
      let reply=await request(send,raw,active,bearer,written?Buffer.concat(inputs):undefined,version)
      if(route.action==='download') reply=await download(send,reply,mapper.redirects??[],active)
      if(!reply.ok) {
        await reply.body?.cancel()
        if(reply.status<400) return deny()
        response=Buffer.alloc(0)
      } else {
        const bytes=await bounded(reply,active,route.action==='download'?limit:8*1024*1024)
        returned+=bytes.length
        if(returned>64*1024*1024 || bearer.length>15 && bytes.includes(bearer.slice(7))) return deny()
        response=bytes
      }
      offset=0
      return {status:reply.status,...take()}
    },
  }))
  signal.throwIfAborted()
  if(result.status!==200 && result.status<400) return deny()
  return Response.json(output.length?JSON.parse(Buffer.concat(output).toString()):result.value??null,{status:result.status,headers:{'cache-control':'no-store'}})
}
