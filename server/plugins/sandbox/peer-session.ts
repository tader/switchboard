import {sessionAccountId} from './browser.ts'
import {peerRoute} from '../../peer-protocol.ts'
import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {getConnectionRow,loadConnection,saveCredentials,withLock} from '../../connections.ts'
import {onConnectionChange} from '../../connection-events.ts'
import {onAccessChange} from '../../access-events.ts'
import {sharedConnection} from '../../peer-settings.ts'
import {httpBinding,peerConnection,requestPeer} from '../../peers.ts'
import {one} from '../../db.ts'
import {forbidden} from '../../http.ts'
import {limitedText} from '../../public-network.ts'
import {record,type Caller} from '../../audit.ts'
import type {Connection,ServiceDefinition} from '../api.ts'
import {tenantTemplate} from './permissions.ts'
import {dynamicSiteMethod,binding,consumerRules,linkedSession,peerFormat,peerRoutes,renewLinkedSession,routeKey} from './session-link.ts'
import {workerNetwork} from './worker-network.ts'

const denied=()=>forbidden('Shared session unavailable or changed. Review access and reconnect.')
const key=z.string().regex(/^[a-z][a-z0-9._-]{0,95}$/)
const digest=z.string().regex(/^[a-f0-9]{64}$/)
const base=z.strictObject({connection:z.string().min(1).max(256),revision:digest})
const payload=z.union([
  base.extend({operation:z.literal('site')}),
  base.extend({operation:z.enum(['describe','open']),consumer:key,keys:z.array(digest).min(1).max(128),
    incoming:z.enum(['GET','PUT','PATCH','DELETE','POST']).optional(),subject:z.string().min(1).max(512).optional()}),
  base.extend({operation:z.enum(['request','close']),ticket:z.string().uuid(),message:z.unknown().optional()}),
])
const profile=z.object({id:z.string().min(1).max(512),name:z.string().max(512)})
const reply=z.strictObject({status:z.number().int().min(200).max(599),body:z.string().nullable()})
const tickets=new Map<string,{owner:string;run:(message:unknown,signal:AbortSignal)=>Promise<unknown>;dispose:()=>void}>()

export function peerBinding(owner:string,row:any,provider:string,origin:string){
  if(!row?.peer_id || row.user_id!==owner || row.status!=='ok') throw denied()
  const descriptor=peerConnection(owner,row.peer_id,row.remote_connection_id)
  if(descriptor.serviceId!==provider || descriptor.route.length!==1 || descriptor.credentialProvider?.format!==peerFormat(provider,origin) ||
    !descriptor.httpBinding || !httpBinding(row,descriptor)) throw denied()
  return {peer:row.peer_id,connection:row.remote_connection_id,revision:descriptor.httpBinding}
}

function access(owner:string,service:ServiceDefinition,config:Record<string,any>,methodId?:string) {
  const rules=consumerRules(service,config,methodId)
  if(!rules?.length || !rules.every(r=>r.peerSession && r.sessionFrom===rules[0].sessionFrom && r.origin===config.origin)) throw denied()
  const row=getConnectionRow(owner,config.browserConnection)
  const target=peerBinding(owner,row,rules[0].sessionFrom!,methodId && dynamicSiteMethod(service,methodId)?tenantTemplate:config.origin)
  const setup={connection:target.connection,revision:target.revision,consumer:service.id,keys:rules.map(routeKey)}
  return {rules,row,target,setup}
}

type Relay=(peer:string,user:string,operation:string,payload:unknown,timeout:number,signal?:AbortSignal)=>Promise<unknown>

export async function bindPeerSession(owner:string,service:ServiceDefinition,config:Record<string,any>,methodId:string,relay:Relay=requestPeer) {
  if(dynamicSiteMethod(service,methodId)){
    const row=getConnectionRow(owner,config.browserConnection)
    const provider=peerConnection(owner,row.peer_id,row.remote_connection_id).serviceId
    const target=peerBinding(owner,row,provider,tenantTemplate)
    const result=await relay(target.peer,owner,'session',{operation:'site',connection:target.connection,revision:target.revision},15000)
    config.origin=z.strictObject({origin:z.string().max(512)}).parse(result).origin
  }
  const {rules,row,target,setup}=access(owner,service,config,methodId)
  const account=profile.parse(await relay(target.peer,owner,'session',{...setup,operation:'describe'},15000))
  Object.assign(config,{browserConnection:row.id,browserRevision:row.binding_revision,browserRule:binding(rules),browserPeer:target,browserSubject:account.id})
}

export async function remoteSession(owner:string,service:ServiceDefinition,conn:Connection,method:string,signal:AbortSignal,relay:Relay=requestPeer){
  const cfg=conn.config
  const verify=()=>{
    const active=access(owner,service,cfg,dynamicSiteMethod(service,conn.methodId)?conn.methodId:undefined)
    if(active.row.id!==cfg.browserConnection || active.row.binding_revision!==cfg.browserRevision ||
      JSON.stringify(active.target)!==JSON.stringify(cfg.browserPeer) || binding(active.rules)!==cfg.browserRule || !cfg.browserSubject) throw denied()
    return active
  }
  const {rules,target,setup}=verify()
  const result=z.object({account:profile,ticket:z.string().uuid()}).parse(await relay(target.peer,owner,'session',{
    ...setup,operation:'open',incoming:method,subject:cfg.browserSubject},120000,signal))
  if(result.account.id!==cfg.browserSubject) throw denied()
  const beforeSend=async()=>{signal.throwIfAborted();verify()}
  const forward=async(message:unknown,active:AbortSignal)=>{
    await beforeSend()
    const {status,body}=reply.parse(await relay(target.peer,owner,'session',{connection:target.connection,
      revision:target.revision,operation:'request',ticket:result.ticket,message},60000,active))
    await beforeSend()
    if(status>=300&&status<400 || (status>=400&&body!==null)) throw denied()
    return new Response(body,{status})
  }
  const close=()=>void relay(target.peer,owner,'session',{connection:target.connection,
    revision:target.revision,operation:'close',ticket:result.ticket},5000).catch(()=>{})
  return {id:cfg.browserConnection,revision:cfg.browserRevision,cookie:'',lifetime:signal,close,
    worker:{origin:cfg.origin,routes:rules,account:result.account},beforeSend,forward}
}

// This endpoint never exports a cookie. Keep the network closure (including POST
// counters and navigation state) on the device that owns the authentication.
export async function servePeerSession(peer:string,actor:string,caller:Caller,raw:unknown,signal:AbortSignal,send?:Parameters<typeof workerNetwork>[1]){
  if ((peerRoute.getStore()?.path.length??1)!==1) throw denied()
  const input=payload.parse(raw)
  const verify=()=>{
    const row=sharedConnection(peer,input.connection)
    if(row.peer_id || httpBinding(row)!==input.revision ||
      !one('SELECT 1 FROM connection_credential_shares WHERE peer_id=? AND connection_id=?',peer,row.id)) throw denied()
    return row
  }
  const initial=verify()
  const owner=JSON.stringify([peer,actor,initial.user_id,initial.id,input.revision])
  return withLock(initial.id,async()=>{
    signal.throwIfAborted()
    const row=verify()
    if('ticket' in input){
      const active=tickets.get(input.ticket)
      if(!active || active.owner!==owner) throw denied()
      if(input.operation==='close'){active.dispose();return {ok:true}}
      const started=Date.now()
      let status=502
      try{
        const result=reply.parse(await active.run(input.message,signal))
        status=result.status
        return result
      }catch{active.dispose();throw denied()}
      finally{record({userId:row.user_id,connection:{id:row.id,name:row.name,serviceId:row.service_id},caller,
        method:'SESSION',url:'Shared session request',status,durationMs:Date.now()-started})}
    }
    const {conn,service,method}=loadConnection(row.user_id,row.id)
    const dynamic=dynamicSiteMethod(service,conn.methodId)
    if(method.credentialProvider?.format!==peerFormat(service.id,dynamic?tenantTemplate:conn.config.origin)) throw denied()
    if(input.operation==='site'){
      if(!dynamic) throw denied()
      return {origin:conn.config.origin}
    }
    if(new Set(input.keys).size!==input.keys.length) throw denied()
    const routes=peerRoutes(service,conn,input.consumer,input.keys)
    const account=profile.parse({id:conn.credentials.session?.subject,name:conn.account?.label})
    if(conn.account?.id!==sessionAccountId(conn.config.origin,account.id)) throw denied()
    if(input.operation==='describe') return account
    const incoming=input.incoming
    if(!incoming||account.id!==input.subject||tickets.size>=1024) throw denied()
    const consumer={id:input.consumer} as ServiceDefinition
    const link={...conn,config:{browserConnection:row.id,browserRevision:conn.bindingRevision,browserRule:binding(routes)}}
    await renewLinkedSession(row.user_id,consumer,link,loadConnection,incoming,signal,saveCredentials,routes)
    verify()
    const session=linkedSession(row.user_id,consumer,link,loadConnection,routes)
    if(!session || session.worker?.account?.id!==account.id) throw denied()
    const beforeSend=session.beforeSend
    session.beforeSend=async()=>{verify();await beforeSend()}
    const run=workerNetwork([{type:'network.http',rules:routes}],send,incoming,session)
    if(!run) throw denied()
    const ticket=randomUUID(),stop=new AbortController()
    const timer=setTimeout(dispose,90000)
    timer.unref()
    const off=onConnectionChange(id=>{if(!id||id===row.id)dispose()})
    const clear=onAccessChange(dispose)
    function dispose(){
      clearTimeout(timer);off();clear();tickets.delete(ticket);stop.abort()
      session?.lifetime.removeEventListener('abort',dispose)
    }
    session.lifetime.addEventListener('abort',dispose,{once:true})
    tickets.set(ticket,{owner,dispose,async run(message,request){
      const abort=AbortSignal.any([request,stop.signal,session.lifetime])
      const response=await run(message,abort)
      const body=response.body?await limitedText(response,1400000):null
      abort.throwIfAborted()
      await session.beforeSend()
      if(body && (Buffer.byteLength(JSON.stringify(body))>1700000 || session.cookie.split('; ').some(pair=>{
        const value=pair.slice(pair.indexOf('=')+1)
        return value.length>=8 && body.includes(value)
      }))) throw denied()
      return {status:response.status,body}
    }})
    return {account,ticket}
  })
}
