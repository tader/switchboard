import {z} from 'zod'
import type {Connection,AuthMethod} from '../api.ts'
import {config} from '../../config.ts'
import {limitedText} from '../../public-network.ts'
import {storageFor} from './storage.ts'
import type {isolatedPackage} from './approval.ts'
import type {approvedRequest} from './network.ts'
import {checkWebBundle} from './web-account.ts'
import {deny,type Policy,type Choices} from './web-api-policy.ts'
import {runIsolated} from './run.ts'
import {internal} from './transfer.ts'

type Session=ReturnType<typeof checkWebBundle>
type Scope={headers?:Headers;connection:string;user?:string;values?:Choices;body?:string|Uint8Array|null}
const message=z.strictObject({url:z.string().max(16384),method:z.enum(['GET','POST','PUT','PATCH','DELETE']),body:z.string().max(192*1024).optional()})
const part=z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(128*1024)
const packet=z.strictObject({status:z.number().int().min(200).max(599)})
function matches(template:string,raw:string,zone='',self='') {
  const pattern=template.split('/'),segments=raw.split('/')
  return pattern.length===segments.length && pattern.every((p,i)=>{
    const segment=segments[i]
    if(p==='{zone}') return !!zone && zone===segment
    if(p!=='{id}' && p!=='{self}') return p===segment
    let value
    try {value=decodeURIComponent(segment)} catch {return false}
    return !!value && value.length<=1024 && value!=='.' && value!=='..' && !/[\x00-\x1f\x7f%/\\?#]/.test(value) &&
      (p!=='{self}' || self===value)
  })
}
function get(value:any,fields:string[]) {
  for(const field of fields) {
    if(!value || !Object.hasOwn(value,field)) return
    value=value[field]
  }
  return value
}
function resource(session:Session,id:string) {
  const value=session.resources?.[id]
  if(!value || value.expiresAt<=Date.now()) return deny()
  return value.accessToken
}

export function relayAdapter(policy:Policy,pkg:ReturnType<typeof isolatedPackage>,consumer:AuthMethod,
  send:typeof approvedRequest,lifetime:AbortSignal) {
  const {api}=policy
  const relay=api.relay!,x=relay.exchange
  const requests=new WeakMap<Headers,{session:Session;label?:string;connection:string;url:string;method:string}>()
  const pending=new Map<string,Promise<void>>()
  const sessionFor=(conn:Connection)=>checkWebBundle(api.account,conn.config.envelope?
    conn.credentials[conn.config.envelope]:conn.credentials,conn.account?.id)
  const auth:AuthMethod={...consumer,token:undefined,reusable:undefined,
    async authorize(req,conn,opts) {
      const {url,method}=req
      policy.chosen(conn.config)
      if(!conn.id || url.origin!==internal || url.username || url.password || url.hash ||
        !(method==='GET'|| method==='POST' && relay.readPost.includes(url.pathname) ||
          conn.config.access===relay.write && ['POST','PUT','PATCH','DELETE'].includes(method))) deny()
      const original=sessionFor(conn)
      if(original.clientId!==relay.client) return deny()
      const wrap=(value:any)=>conn.config.envelope?{...conn.credentials,[conn.config.envelope]:value}:value
      const options={...opts,target:url,persistCredentials:(value:any)=>opts.persistCredentials?.(wrap(value))}
      const result=await consumer.token!({...conn,credentials:original},options)
      const session=checkWebBundle(api.account,result.credentials??original,conn.account?.id)
      if(session.clientId!==relay.client) return deny()
      requests.set(req.headers,{session,label:conn.account?.label,connection:conn.id,url:url.href,method})
      if(result.credentials) return {credentials:wrap(session)}
    },
  }
  async function exchange(session:Session,signal:AbortSignal) {
    const headers={authorization:'Bearer '+resource(session,x.audience),[x.header]:x.value,'accept-encoding':'identity'}
    const response=await send([{type:'network.connect'}],x.origin+x.path,signal,'POST',undefined,undefined,undefined,false,undefined,undefined,headers,true)
    if(!response.ok) {await response.body?.cancel(); return deny()}
    const value=JSON.parse(await limitedText(response,512*1024))
    const token=z.string().max(100000).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/).parse(get(value,x.result))
    const ttl=Number(get(value,x.lifetime))
    const claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString())
    // The exact approved HTTPS exchange is the authority. Claims additionally
    // bind its returned token to the selected account and tenant.
    if(!Number.isFinite(ttl)||ttl<=120||ttl>604800||claims[x.subject]!==x.subjectPrefix+session.identity.oid||
      claims[api.account.tenantClaim]!==session.identity.tenant) return deny()
    const zone=z.string().regex(/^[a-z]{2,10}$/).parse(value[x.zone])
    const target=new URL(get(value,x.server)??'https://'+zone+'.'+x.domain)
    const prefix=target.hostname.slice(0,-x.domain.length-1)
    if(target.protocol!=='https:' || target.port || target.username || target.password ||
      !target.hostname.endsWith('.'+x.domain)||!/^[a-z0-9-]+$/.test(prefix)) return deny()
    const expiresAt=Math.min(Date.now()+ttl*1000,...[x,...relay.routes].flatMap(r=>
      r.audience && ('when' in r ? !r.when : true) ? [session.resources?.[r.audience]?.expiresAt??0]:[]))
    return {zone,origin:target.origin,token,expiresAt}
  }
  async function dispatch(url:URL,method:string,scope:Scope,signal:AbortSignal) {
    const request=scope.headers && requests.get(scope.headers)
    if(!scope.user || !request || request.connection!==scope.connection || request.url!==url.href ||
      request.method!==method || scope.body&&Buffer.byteLength(scope.body)>192*1024) return deny()
    requests.delete(scope.headers!)
    const previous=pending.get(scope.connection)
    let finish!:()=>void
    const complete=new Promise<void>(resolve=>{finish=resolve})
    pending.set(scope.connection,complete)
    await previous
    try {
      signal.throwIfAborted()
      const {session}=request
      const {origin,zone,token,expiresAt}=await exchange(session,signal)
      const secrets=[token,session.accessToken,session.refreshToken,...Object.values(session.resources??{}).map(r=>r.accessToken)]
      const user=scope.user
      const store=storageFor(config.dataDir,pkg.identity,user,scope.connection)
      const output:Buffer[]=[]
      let size=0,total=0
      let buffer=Buffer.alloc(0)
      function take() {
        const data=buffer.subarray(0,96*1024).toString('base64')
        buffer=buffer.subarray(96*1024)
        return {data,more:!!buffer.length}
      }
      const result=packet.parse(await runIsolated({source:pkg.code,bundle:pkg.bundle,signal,
        timeoutMs:120000,transferChunks:true,storage:async msg=>store(msg),
        args:{action:'relay',url:url.href,method,origin,zone,identity:{...session.identity,name:request.label},
          expiresAt,body:scope.body?Buffer.from(scope.body).toString():undefined},
        async helper(id,op,value,active) {
          active.throwIfAborted()
          if(id!=='relay') return deny()
          if(op==='reply') {
            const data=Buffer.from(part.parse(value),'base64')
            size+=data.length
            if(size>8*1024*1024) return deny()
            output.push(data)
            return null
          }
          if(op==='next' && buffer.length) return take()
          if(op!=='request'||buffer.length) return deny()
          const {url:raw,method:verb,body}=message.parse(value)
          const target=new URL(raw)
          if(target.href!==raw||target.username||target.password||raw.includes('#')||body!==undefined&&verb==='GET'||
            new Set(target.searchParams.keys()).size!==target.searchParams.size) return deny()
          const rule=relay.routes.find(r=>r.method===verb && (!r.when||r.when.includes(url.pathname)) && (r.origin??origin)===target.origin &&
            matches(r.path,target.pathname,zone,(r.selfPrefix??'')+session.identity.oid) &&
            [...target.searchParams.keys()].every(k=>r.query?.includes(k)||Object.hasOwn(r.fixed??{},k)) &&
            Object.entries(r.fixed??{}).every(([k,v])=>target.searchParams.get(k)===v) &&
            (verb==='GET'||r.readPost||scope.values?.access===relay.write &&
              r.invoke?.some(i=>i.method===method && matches(i.path,url.pathname))))
          if(!rule) return deny()
          const headers:Record<string,string>={'accept-encoding':'identity'}
          if(rule.audience) headers.authorization='Bearer '+resource(session,rule.audience)
          else headers[x.credential]=x.prefix+token
          if(body!==undefined) {JSON.parse(body); headers['content-type']='application/json'}
          const response=await send([{type:'network.connect'}],raw,active,verb,body,undefined,undefined,false,undefined,undefined,headers,true)
          if(response.status<200 || response.status>=300 && response.status<400) {
            await response.body?.cancel()
            return deny()
          }
          const retry=response.headers.get('retry-after')
          const data=await limitedText(response,16*1024*1024)
          total+=Buffer.byteLength(data)
          if(total>64*1024*1024 || secrets.some(s=>s.length>8 && data.includes(s))) return deny()
          buffer=Buffer.from(data)
          return {status:response.status,retry:retry&&/^\d{1,8}$/.test(retry)?retry:undefined,...take()}
        },
      }))
      signal.throwIfAborted()
      if(result.status!==200 && result.status<400) return deny()
      return Response.json(JSON.parse(Buffer.concat(output).toString()),{status:result.status,headers:{'cache-control':'no-store'}})
    } finally {
      finish()
      if(pending.get(scope.connection)===complete) pending.delete(scope.connection)
    }
  }
  return {auth,dispatch,sessionFor}
}
