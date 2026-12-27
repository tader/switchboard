import {z} from 'zod'
import type {Connection,ServiceDefinition,AuthMethod,ConnectArgs,Field} from '../api.ts'
import type {isolatedPackage} from './approval.ts'
import {bridgeOwners} from './program-bridge.ts'
import {devicePrograms} from './device-program.ts'
import {bindContracts} from './contracts.ts'
import {decrypt,sha256} from '../../crypto.ts'
import {all} from '../../db.ts'
import {forbidden} from '../../http.ts'
import {onConnectionChange} from '../../connection-events.ts'
import {onAccessChange} from '../../access-events.ts'

const denied=()=>forbidden('Approve this device, owner and operation before continuing')
const account=z.string().min(1).max(512)
export const deviceCredentials=z.strictObject({profile:z.string().uuid(),account,
  cacheId:z.string().uuid().optional(),sessionRevision:z.string().uuid().optional()})
const connected=z.object({credentials:deviceCredentials,account:z.object({id:account,label:z.string().max(512)})})
const qr=z.strictObject({qrCode:z.string().min(1).max(4096),qrExpiresAt:z.number().optional(),instructions:z.string().max(1000).optional(),
  interval:z.number().min(1).max(60),expiresIn:z.number().min(1).max(600)})
const phone=z.strictObject({userCode:z.string().min(1).max(100),verificationUri:z.string().url().startsWith('https://'),
  interval:z.number().min(1).max(60),expiresIn:z.number().min(1).max(600)})
type Mode='qr'|'phone'
export function deviceBinding(pkg:ReturnType<typeof isolatedPackage>,mode:Mode) {
  const grant=pkg.declaration.required[0]
  if(grant.type!=='program'||!grant.bridge?.pairing?.includes(mode)) throw denied()
  const binding=sha256(JSON.stringify([pkg.identity,grant,mode]))
  return {binding,method:'device-'+mode+'-'+binding.slice(0,20)}
}
export function deviceService(data:string,id:string,name:string,source:string,pkg:ReturnType<typeof isolatedPackage>,lifetime:AbortSignal,names:string[]) {
  const [base]=pkg.declaration.required
  if (base.type!=='program'||!base.bridge?.pairing) throw denied()
  const programs=devicePrograms(data,id,source,base,lifetime)
  const writes=pkg.review.candidate.grants.some(g=>g.type==='program' && g.actions[0]==='write')
  const modes=base.bridge.pairing
  function bound(conn:Connection) {
    const s=conn.credentials?.session
    return !!s?.owner && modes.some(mode=>{
      const {method,binding}=deviceBinding(pkg,mode)
      return method===conn.methodId && binding===s.binding && mode===s.mode
    }) && deviceCredentials.safeParse(s.credentials).success && conn.account?.id===s.credentials.account
  }
  function project(owner:string,key:string,session:any,values:Record<string,unknown>,effect=false) {
    if (!session || session.owner!==owner || !modes.includes(session.mode) ||
      session.binding!==deviceBinding(pkg,session.mode).binding) throw denied()
    const access=writes && values.access==='write' && programs.decision(owner).actions.includes('write')?'write':'read'
    if (effect && access!=='write') throw denied()
    return {id:key,mode:session.mode,credentials:deviceCredentials.parse(session.credentials),config:{access}}
  }
  const methods:AuthMethod[]=modes.map(mode=>{
    const {binding,method}=deviceBinding(pkg,mode)
    const fields:Field[]=[
      ...(mode==='phone'?[{key:'phone',label:'Phone number in international format',type:'secret' as const}]:[]),
      ...(writes?[{key:'access',label:'Access',type:'select' as const,fullAccessValue:'write',default:'read',options:[
        {value:'read',label:'Read only'},{value:'write',label:'Read and write'}]}]:[]),
      {key:'relink',label:'Link a replacement device',type:'boolean',advanced:true,default:false},
    ]
    function finish(raw:unknown,owner:string,access:string,connection?:Connection) {
      const result=connected.parse(raw)
      if(result.account.id!==result.credentials.account || (connection && connection.account?.id!==result.account.id)) throw denied()
      return {credentials:{session:{owner,mode,binding,credentials:result.credentials}},account:result.account,config:{access}}
    }
    const display=(input:unknown)=>mode==='qr'?qr.parse(input):phone.parse(input)
    return {
      id:method,name:mode==='qr'?'Link a device with a QR code':'Link a device with a phone code',fields,
      async connect(args:ConnectArgs) {
        const owner=bridgeOwners.get(args)
        const old=args.connection
        if(!owner || old && (!bound(old)||old.methodId!==method)) throw denied()
        const access=writes && args.config.access==='write'?'write':'read'
        const raw=await programs.call(owner,{operation:'connect',mode,config:{access,
          phone:mode==='phone'?args.config.phone:undefined,relink:args.config.relink===true},
          connection:old?project(owner,old.id,old.credentials.session,old.config):undefined},access==='write')
        if(!raw?.device) return finish(raw,owner,access,old)
        const token=z.strictObject({id:z.string().uuid()}).parse(raw.pending)
        return {device:display(raw.device),pending:{token,owner,access,binding}}
      },
      async poll({pending,connection}) {
        if(pending?.binding!==binding || (!writes && pending.access==='write')) throw denied()
        const raw=await programs.call(pending.owner,{operation:'poll',mode,pending:pending.token},pending.access==='write')
        if(raw?.wait) return {wait:true,...(raw.device?{device:display(raw.device)}:{})}
        return finish(raw,pending.owner,pending.access,connection)
      },
      authorize(_req,conn){if(!bound(conn)) throw denied()},
      async revoke(conn) {
        if(!bound(conn)) throw denied()
        const {owner}=conn.credentials.session
        await programs.call(owner,{operation:'revoke',connection:project(owner,conn.id,conn.credentials.session,conn.config)})
      },
    }
  })
  async function invoke(owner:string,key:string,session:unknown,values:Record<string,unknown>,request:object,
    effect:boolean,signal?:AbortSignal,publish?:(value:unknown)=>Promise<void>) {
    const conn=project(owner,key,session,values,effect)
    const controller=new AbortController()
    const cancel=()=>controller.abort()
    const off=onConnectionChange(id=>{if(!id || id===key)cancel()})
    const clear=onAccessChange(cancel)
    try{
      const active=AbortSignal.any([controller.signal,lifetime,signal??lifetime])
      const result=await programs.call(owner,{...request,connection:conn},effect,active,publish)
      active.throwIfAborted()
      return result
    } finally {off();clear()}
  }
  const contracts=bindContracts(names,async(_handler,args,ctx,owner,readOnly)=>{
    const c=ctx.connection
    if(!bound(c)) throw denied()
    await ctx.checkAccess!()
    return invoke(owner,c.id,c.credentials.session,c.config,{operation:'contract',args},!readOnly,ctx.signal)
  },false,names.length?{
    async receive(ctx,publish,checkpoint){
      const c=ctx.connection
      if(!bound(c)) throw denied()
      await invoke(c.credentials.session.owner,c.id,c.credentials.session,c.config,{operation:'watch',
        checkpoint},false,ctx.signal,batch=>publish(JSON.stringify(batch),ctx.signal))
    },
    async transform(message){return JSON.parse(message)},
  }:undefined)
  if(contracts) contracts.available=conn=>{
    if(!bound(conn)) return []
    const {owner}=conn.credentials.session
    try {
      const entry=programs.decision(owner)
      return names.filter(n=>contracts.operations[n].readOnly || (writes && entry.actions.includes('write') && conn.config.access==='write'))
    } catch {return []}
  }
  const origin='https://isolated.invalid'
  const service:ServiceDefinition={id,name,baseUrl:origin,allowedHosts:['isolated.invalid'],authMethods:methods,contracts,
    openapi:pkg.apiReference && {...pkg.apiReference,servers:[{url:origin}]}}
  async function dispatch(url:URL,verb:string,signal?:AbortSignal,ctx?:{user:string;connection:string;session?:unknown;upload?:unknown;values?:Record<string,unknown>;body?:string|Uint8Array|null}){
    if(!ctx || !ctx.values || ctx.upload || url.origin!==origin || !['GET','HEAD','POST'].includes(verb) ||
      (ctx.body && ctx.body.length>128*1024)) throw denied()
    const body=ctx.body?.length?Buffer.from(ctx.body).toString():undefined
    const raw=await invoke(ctx.user,ctx.connection,ctx.session,ctx.values,
      {operation:'request',method:verb,path:url.pathname+url.search,body},verb==='POST',signal)
    const result=z.strictObject({status:z.number().int().min(200).max(599),body:z.unknown()}).parse(raw)
    return Response.json(result.body,{status:result.status,headers:{'cache-control':'no-store'}})
  }
  // Resume only individually approved, local connections. Do not scan unrelated profiles.
  setImmediate(()=>{
    if(lifetime.aborted) return
    for(const row of all("SELECT * FROM connections WHERE service_id=? AND status='ok' AND peer_id IS NULL AND credential_id IS NULL",id)){
      try {
        const credentials=decrypt(row.credentials_enc)
        const config=decrypt(row.config_enc)
        if (!bound({methodId:row.method_id,credentials,account:{id:row.account_id}} as Connection)) continue
        void invoke(row.user_id,row.id,credentials.session,config,{operation:'restore'},false).catch(()=>{})
      } catch { /* Leave an incompatible connection untouched. */ }
    }
  })
  return {service,bound,dispatch}
}
