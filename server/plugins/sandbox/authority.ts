import {loadConnection,saveCredentials,withLock} from '../../connections.ts'
import {z} from 'zod'
import type {Connection,ServiceDefinition,AuthMethod,Field} from '../api.ts'
import type {isolatedPackage} from './approval.ts'
import {bridgeOwners} from './program-bridge.ts'
import {devicePrograms} from './device-program.ts'
import {bindContracts} from './contracts.ts'
import {sha256} from '../../crypto.ts'
import {forbidden} from '../../http.ts'
import {onConnectionChange} from '../../connection-events.ts'
import {onAccessChange} from '../../access-events.ts'
import {authorityNetwork,identity,token} from './authority-network.ts'
import {obtainCredentials,sourceDescriptor} from '../../credential-providers.ts'

type Package=ReturnType<typeof isolatedPackage>
type Settings={clientId?:string;clientSecret?:string;events?:boolean;appId?:string;appToken?:string}
const denied=()=>forbidden('Approve the session program, destination and action for this owner')
export function authorityBinding(pkg:Package,mode:string) {
  const grant=pkg.declaration.required[0]
  if(grant.type!=='program'||!grant.authority || !pkg.review.candidate.grants.some(g=>g.type==='program'&&g.actions[0]===mode)) throw denied()
  const {client,...shared}=grant.authority
  const binding=sha256(JSON.stringify([pkg.identity,grant,mode]))
  return {binding,method:'session-'+mode+'-'+binding.slice(0,20),
    format:'session/'+sha256(JSON.stringify([grant.repository,shared]))}
}
export function authorityService(data:string,id:string,name:string,source:string,pkg:Package,lifetime:AbortSignal,names:string[],settings:Settings) {
  const [base]=pkg.declaration.required
  if (base.type!=='program'||!base.authority || source!==base.repository+'/plugins/'+id) throw denied()
  const a=base.authority,client=a.client
  if(id!==(client?a.consumer:a.provider)) throw denied()
  const programs=devicePrograms(data,id,source,base,lifetime,true)
  const approved=(action:string)=>pkg.review.candidate.grants.some(g=>g.type==='program' && g.actions[0]===action)
  const allowed=(owner:string,action:string)=>approved(action)&&programs.decision(owner).actions.some(v=>v===action)
  function check(owner:string,mode:string,config:any) {
    if(!owner||!allowed(owner,mode)|| (config.access==='write'&&!allowed(owner,'write'))||
      (config.events===true&&!allowed(owner,'stream'))) throw denied()
  }
  const modes=(client?['source','oauth']:['browser','desktop']).filter(approved)
  const {clientId,clientSecret}=settings
  function bound(conn:Connection){
    const s=conn.credentials?.session
    if(!s?.owner || !modes.includes(s.mode) || !s.credentials || !conn.account?.id || s.account!==conn.account.id) return false
    const {binding,method}=authorityBinding(pkg,s.mode)
    return method===conn.methodId && s.binding===binding && (s.mode!=='source'||s.ref===conn.config.authenticationSource) &&
      (s.mode!=='oauth'||s.credentials.clientId===clientId)
  }
  function ensure(conn:Connection){
    if (!bound(conn)) throw denied()
    const s=conn.credentials.session
    check(s.owner,s.mode,conn.config)
    return s
  }
  const methods:AuthMethod[]=modes.map(mode=>{
    const {binding,method,format}=authorityBinding(pkg,mode)
    const fields:Field[]=client?[
      ...(approved('write')?[{key:'access',label:'Access',type:'select' as const,fullAccessValue:'write',default:'read',options:[
        {value:'read',label:'Read only'},{value:'write',label:'Read and write'}]}]:[]),
      ...(approved('stream')?[{key:'events',label:'Subscribe to live events over public WebSockets',type:'boolean' as const,default:false}]:[]),
      ...(mode==='source'?[{key:'authenticationSource',label:'Authentication connection',type:'credential-source' as const,credentialFormat:format,required:true}]:[]),
    ]:[{key:'workspaceUrl',label:'Workspace URL',required:true},
      {key:'consent',type:'boolean',label:mode==='browser'?'Open a dedicated browser with internet and local network access':'Import a desktop session using local files and a macOS Keychain item',default:false}]
    function finish(owner:string,config:any,credentials:any,account:import('../api.ts').AccountInfo,old?:Connection) {
      check(owner,mode,config)
      if(!account.id || (old && old.account?.id!==account.id)) throw denied()
      return {credentials:{session:{owner,mode,binding,account:account.id,ref:config.authenticationSource,credentials},
        recovery:old?.credentials?.recovery},account,config}
    }
    function workspace(raw:unknown) {
      const url=new URL(String(raw))
      if(url.protocol!=='https:'||url.port||url.username||url.password||url.search||url.hash||
        !url.hostname.endsWith('.'+new URL(a.origin).hostname)) throw denied()
      return url.href
    }
    async function exchange(params:Record<string,string>,signal:AbortSignal,old?:any){
      if(!clientId||!clientSecret) throw denied()
      const raw=await token(a,clientId,clientSecret,new URLSearchParams(params),signal)
      const ttl=Number(raw.expires_in)
      const next={accessToken:raw.access_token,refreshToken:raw.refresh_token??old?.refreshToken,
        expiresAt:Number.isFinite(ttl)&&ttl>0?Date.now()+1000*ttl:undefined,
        tokenType:raw.token_type,scope:raw.scope??raw.authed_user?.scope??old?.scope,clientId,
        teamId:raw.team?.id??old?.teamId,userId:raw.authed_user?.id??old?.userId}
      if(old && (next.teamId!==old.teamId || next.userId!==old.userId)) throw denied()
      return next
    }
    async function provide(conn:Connection,opts:{forceAuthentication:boolean;signal?:AbortSignal}){
      const s=ensure(conn)
      const raw=await programs.call(s.owner,{operation:'provide',mode,credentials:s.credentials,force:opts.forceAuthentication},false,opts.signal)
      const bundle=raw.credentials.bundle
      if(raw.account.id!==s.account || bundle.teamId+':'+bundle.userId!==s.account) throw denied()
      return {bundle,credentials:{...conn.credentials,session:{...s,credentials:raw.credentials}},account:raw.account}
    }
    return {
      id:method,name:({source:'Use an authentication connection',oauth:'User OAuth',browser:'Sign in with a dedicated browser',desktop:'Import a macOS desktop session'} as Record<string,string>)[mode],fields,
      unavailable:mode==='desktop'&&process.platform!=='darwin'?'Requires macOS':mode==='oauth'&&(!clientId||!clientSecret)?'Configure OAuth client ID and secret':undefined,
      credentialConsumer:mode==='source'?{field:'authenticationSource',format}:undefined,
      credentialProvider:!client?{format,provide}:undefined,
      async connect(args){
        const owner=bridgeOwners.get(args),old=args.connection
        if(!owner || old && (ensure(old).owner!==owner || old.methodId!==method)) throw denied()
        const config:Record<string,any>=client?{access:args.config.access==='write'?'write':'read',events:args.config.events===true,
          ...(mode==='source'?{authenticationSource:args.config.authenticationSource}:{})}:{workspaceUrl:workspace(args.config.workspaceUrl)}
        check(owner,mode,config)
        if(!client){
          if(args.config.consent!==true||mode==='desktop'&&process.platform!=='darwin') throw denied()
          const raw=await programs.call(owner,{operation:'connect',mode,config,credentials:old?.credentials.session.credentials})
          const token=z.strictObject({id:z.string().uuid()}).parse(raw.pending)
          return {device:{verificationUri:workspace(raw.device.verificationUri),userCode:'LOCAL-'+mode.toUpperCase(),expiresIn:600,interval:3},pending:{binding,owner,token,config}}
        }
        if(mode==='source'){
          const provided=await obtainCredentials(config.authenticationSource,{format,signal:lifetime})
          const c=provided.bundle
          const who=await identity(a,c,lifetime)
          if(provided.format!==format || who.teamId+':'+who.userId!==provided.account.id) throw denied()
          return finish(owner,config,c,provided.account,old)
        }
        if(!clientId||!clientSecret) throw denied()
        const {callbackUrl,state}=args,redirect=new URL(a.origin+client.authorize)
        redirect.search=new URLSearchParams({client_id:clientId,response_type:'code',redirect_uri:callbackUrl,state,
          scope:[...client.readScopes,...(config.access==='write'?client.writeScopes:[])].join(',')}).toString()
        return {redirect:redirect.href,pending:{binding,owner,config,callbackUrl,state}}
      },
      async callback({params,pending,connection}){
        if(mode!=='oauth'||pending?.binding!==binding||!params.code||params.error||params.state!==pending.state) throw denied()
        check(pending.owner,mode,pending.config)
        const c=await exchange({grant_type:'authorization_code',code:params.code,redirect_uri:pending.callbackUrl},lifetime)
        const who=await identity(a,c,lifetime)
        const id=who.teamId+':'+who.userId
        return finish(pending.owner,pending.config,{...c,...who},{id,label:id},connection)
      },
      async poll({pending,connection}){
        if(client||pending?.binding!==binding) throw denied()
        check(pending.owner,mode,pending.config)
        const raw=await programs.call(pending.owner,{operation:'poll',mode,pending:pending.token})
        if(raw.wait) return {wait:true}
        if(raw.credentials.bundle.teamId+':'+raw.credentials.bundle.userId!==raw.account.id) throw denied()
        return finish(pending.owner,{workspaceUrl:workspace(raw.config.workspaceUrl)},raw.credentials,raw.account,connection)
      },
      async authorize(req,conn,opts={}){
        const s=ensure(conn)
        if(!client) return {credentials:(await provide(conn,{forceAuthentication:!!opts.force,signal:opts.signal})).credentials}
        const c=s.credentials,signal=AbortSignal.any([lifetime,opts.signal??lifetime])
        const force=opts.force || (req.url.pathname==='/status'&&req.url.searchParams.get('renew')==='true')
        let next
        if(mode==='source'&&(force||s.verifySource)){
          const provided=await obtainCredentials(s.ref,{format,signal,forceAuthentication:!!opts.force})
          if(provided.account.id!==s.account || provided.format!==format) throw denied()
          next=provided.bundle
        }else if(mode==='oauth'&&(force|| c.expiresAt<=Date.now()+60_000)){
          if(!c.refreshToken){if(c.expiresAt!==undefined) throw denied();return}
          next=await exchange({grant_type:'refresh_token',refresh_token:c.refreshToken},signal,c)
        }else return
        if(next.teamId+':'+next.userId!==s.account) throw denied()
        const credentials={...conn.credentials,session:{...s,credentials:next,verifySource:false}}
        await opts.persistCredentials?.(credentials)
        return {credentials}
      },
      async revoke(conn){
        if(client) return
        const s=ensure(conn)
        await programs.call(s.owner,{operation:'revoke',mode,credentials:s.credentials})
      },
    }
  })
  async function invoke(owner:string,key:string,s:any,values:any,request:any,effect:boolean,signal?:AbortSignal,publish?:(batch:any)=>Promise<void>){
    if (!client || !s || s.verifySource || s.owner!==owner || !modes.includes(s.mode) || s.binding!==authorityBinding(pkg,s.mode).binding ||
      (effect && values.access!=='write') || (publish&&values.events!==true)) throw denied()
    check(owner,s.mode,values)
    if(s.mode==='source') sourceDescriptor(owner,s.ref,authorityBinding(pkg,s.mode).format)
    const {teamId,userId,kind,scope,expiresAt}=s.credentials
    if(teamId+':'+userId!==s.account) throw denied()
    const connection={id:key,credentials:{teamId,userId,kind,scope,expiresAt},config:{access:values.access}}
    const controller=new AbortController(),cancel=()=>controller.abort()
    const off=onConnectionChange(id=>{if(!id || id===key || id===s.ref)cancel()})
    const clear=onAccessChange(cancel)
    try{
      const active=AbortSignal.any([controller.signal,lifetime,signal??lifetime])
      if(publish&&settings.events&&(!settings.appToken||!settings.appId)) throw denied()
      const app=publish&&settings.events&&settings.appToken&&settings.appId
      const rpc=authorityNetwork(a,s.credentials,active,effect,!!publish,app?settings.appToken:undefined)
      const result=await programs.call(owner,{...request,connection,appId:app||undefined},effect,active,publish,undefined,rpc)
      active.throwIfAborted()
      return result
    } finally {cancel();off();clear()}
  }
  if (!methods.length) methods.push({
    id:'disabled',name:'Sign-in disabled',unavailable:'Approve a sign-in method in plugin access.',
    connect(){throw denied()},authorize(){throw denied()},
  })
  async function contractSession(conn:Connection,signal:AbortSignal){
    const s=ensure(conn)
    if(!s.verifySource && (s.mode!=='oauth'||s.credentials.expiresAt===undefined||s.credentials.expiresAt>Date.now()+60_000)) return s
    return withLock(conn.id,async()=>{
      const current=loadConnection(s.owner,conn.id)
      if(current.service!==service || current.method.id!==conn.methodId || current.conn.account?.id!==s.account ||
        JSON.stringify(current.conn.config)!==JSON.stringify(conn.config)) throw denied()
      const result=await current.method.authorize({url:new URL(origin),method:'GET',headers:new Headers()},
        current.conn,{signal,persistCredentials:value=>saveCredentials(conn.id,value)})
      return result?.credentials?.session??ensure(current.conn)
    })
  }
  const contracts=client?bindContracts(names,async(_handler,args,ctx,owner,readOnly)=>{
    const c=ctx.connection
    await ctx.checkAccess!()
    return invoke(owner,c.id,await contractSession(c,ctx.signal),c.config,{operation:'contract',args},!readOnly,ctx.signal)
  },true,approved('stream')?{
    async receive(ctx,publish,checkpoint){
      const c=ctx.connection,s=await contractSession(c,ctx.signal)
      await invoke(s.owner,c.id,s,c.config,{operation:'watch',checkpoint},false,ctx.signal,batch=>publish(JSON.stringify(batch),ctx.signal))
    },
    async transform(message){return JSON.parse(message)},
  }:undefined):undefined
  if(contracts) contracts.available=conn=>{
    try {
      ensure(conn)
      return names.filter(n=>contracts.operations[n].readOnly || conn.config.access==='write')
    } catch {return []}
  }
  const origin='https://isolated.invalid'
  const service:ServiceDefinition={id,name,baseUrl:origin,allowedHosts:['isolated.invalid'],authMethods:methods,contracts,
    outputPreviews:client?.preview?[{origin,method:'GET',path:client.preview.path,authMethods:methods.map(m=>m.id),
      fields:{[client.preview.field]:{maxBytes:client.preview.maxBytes}}}]:undefined,
    openapi:pkg.apiReference && {...pkg.apiReference,servers:[{url:origin}]}}
  async function dispatch(url:URL,verb:string,signal?:AbortSignal,ctx?:{user:string;connection:string;session?:unknown;upload?:unknown;values?:Record<string,unknown>;body?:string|Uint8Array|null}){
    if(!ctx || !ctx.values || ctx.upload || url.origin!==origin || !['GET','HEAD','POST','PATCH','DELETE'].includes(verb) ||
      (ctx.body && ctx.body.length>128*1024)) throw denied()
    if(!client){
      if(!['GET','HEAD'].includes(verb)||url.search||!['/',a.identity].includes(url.pathname)) throw denied()
      return Response.json({ok:true})
    }
    const body=ctx.body?.length?Buffer.from(ctx.body).toString():undefined
    const raw=await invoke(ctx.user,ctx.connection,ctx.session,ctx.values,
      {operation:'request',method:verb,path:url.pathname+url.search,body},!['GET','HEAD'].includes(verb) && !(verb==='POST' && client.readPosts.includes(url.pathname)),signal)
    const result=z.strictObject({status:z.number().int().min(200).max(599),body:z.unknown()}).parse(raw)
    return Response.json(result.body,{status:result.status,headers:{'cache-control':'no-store'}})
  }
  return {service,bound,dispatch}
}
