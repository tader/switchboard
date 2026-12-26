import {randomUUID} from 'node:crypto'
import {WebSocket} from 'ws'
import type {Authority} from './authority-schema.ts'
import type {ProgramRPC} from './device-program.ts'
import {approvedRequest,publicSocketLookup} from './network.ts'
import {limitedText} from '../../public-network.ts'
import {forbidden} from '../../http.ts'

const denied=()=>forbidden('Session destination or operation unavailable')
const form='application/x-www-form-urlencoded'
const bearer=(value:string)=>{
  if(typeof value!=='string'|| !/^[a-zA-Z0-9._~+/-]{1,16384}=*$/.test(value)) throw denied()
  return 'Bearer '+value
}
export function sessionHeaders(a:Authority,c:any) {
  const headers:Record<string,string>={authorization:bearer(c.accessToken)}
  if(c.kind==='web'){
    if(typeof c.cookie!=='string'|| !/^[a-zA-Z0-9._~%+/-]{1,16384}=*$/.test(c.cookie) ||
      typeof c.userAgent!=='string'|| !/^[ -~]{0,1024}$/.test(c.userAgent)) throw denied()
    headers.cookie=a.cookie+'='+c.cookie
    if(c.userAgent) headers['user-agent']=c.userAgent
  }
  return headers
}

async function post(a:Authority,path:string,body:string,headers:Record<string,string>,signal:AbortSignal){
  const res=await approvedRequest([{type:'network.connect'}],a.origin+path,AbortSignal.any([signal,AbortSignal.timeout(30000)]),
    'POST',body,undefined,undefined,false,undefined,undefined,headers,true)
  if(res.status>=300 && res.status<400){await res.body?.cancel();throw denied()}
  const text=await limitedText(res,4*1024*1024)
  return {status:res.status,retry:res.headers.get('retry-after'),text}
}

export async function identity(a:Authority,c:any,signal:AbortSignal){
  const res=await post(a,a.identity,'',{...sessionHeaders(a,c),'content-type':form},signal)
  if(res.status!==200) throw denied()
  const data=JSON.parse(res.text)
  const teamId=data[a.tenantField],userId=data[a.userField]
  if(data.ok!==true || data[a.botField] || ![teamId,userId].every(v=>typeof v==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v)) ||
    (c.teamId && c.teamId!==teamId) || (c.userId && c.userId!==userId)) throw denied()
  return {teamId,userId}
}

export async function token(a:Authority,id:string,secret:string,body:URLSearchParams,signal:AbortSignal){
  const res=await post(a,a.client!.token,body.toString(),{'content-type':form,authorization:'Basic '+Buffer.from(id+':'+secret).toString('base64')},signal)
  if(res.status!==200) throw denied()
  const data=JSON.parse(res.text)
  if(data.ok!==true || data.token_type!=='user') throw denied()
  bearer(data.access_token)
  return data
}

export function authorityNetwork(a:Authority,c:any,signal:AbortSignal,write:boolean,stream:boolean,appToken?:string):ProgramRPC {
  const policy=a.client!
  let target:URL|undefined,handle:string|undefined,ws:WebSocket|undefined,opening=false
  const domain=new URL(a.origin).hostname
  signal.addEventListener('abort',()=>{ws?.terminate()},{once:true})
  return async(input,notify)=>{
    signal.throwIfAborted()
    if(input.type==='socket' && stream && target && handle && input.url===handle && !opening){
      opening=true
      const url=target
      const lookup=await publicSocketLookup(url,signal)
      signal.throwIfAborted()
      const headers=sessionHeaders(a,c)
      const socket=ws=new WebSocket(url,{lookup,followRedirects:false,perMessageDeflate:false,maxPayload:1024*1024,
        handshakeTimeout:20000,headers:appToken?{}:{cookie:headers.cookie,origin:policy.socketOrigin,
          ...(headers['user-agent']?{'user-agent':headers['user-agent']}:{})}})
      socket.on('message',(data,binary)=>{if(binary) socket.terminate();else notify({type:'message',data:data.toString()})})
      socket.on('error',()=>notify({type:'error'}))
      socket.on('close',()=>notify({type:'close'}))
      return true
    }
    if(input.type==='send' && ws?.readyState===WebSocket.OPEN && typeof input.data==='string' && input.data.length<=4096){
      ws.send(input.data)
      return true
    }
    const {path,contentType,body}=input
    if(input.type!=='post'|| typeof body!=='string'||body.length>512*1024||![form,'application/json'].includes(contentType)) throw denied()
    const user=stream && !appToken && c.kind==='web' && path===policy.userSocket
    const app=stream && appToken && [policy.appEvents,policy.appSocket].includes(path)
    if(!policy.read.includes(path) && !(write&&policy.write.includes(path)) && !user && !app) throw denied()
    const headers=app?{authorization:bearer(appToken!)}:sessionHeaders(a,c)
    const params=new URLSearchParams(user?body:'')
    if(user) params.set('token',c.accessToken)
    const res=await post(a,path,user?params.toString():body,{...headers,'content-type':user?form:contentType},signal)
    if((user||path===policy.appSocket)&&res.status===200){
      const data=JSON.parse(res.text)
      if(data.ok===true){
        const url=new URL(data.url)
        if(url.protocol!=='wss:'||url.port||url.username||url.password||url.hash||!url.hostname.endsWith('.'+domain)) throw denied()
        target=url
        handle='wss://'+url.hostname+'/'+randomUUID()
        res.text=JSON.stringify({ok:true,url:handle,team:{id:data.team?.id},self:{id:data.self?.id}})
      }
    }
    return res
  }
}
