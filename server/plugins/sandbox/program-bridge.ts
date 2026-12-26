import {createHash} from 'node:crypto'
import {lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {z} from 'zod'
import type {Connection,ConnectArgs,Field,ServiceDefinition} from '../api.ts'
import type {isolatedPackage} from './approval.ts'
import {featureField} from './permissions.ts'
import {sha256} from '../../crypto.ts'
import {forbidden} from '../../http.ts'
import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange} from '../../connection-events.ts'
import {readPolicy} from './resources.ts'
import {monitorPolicy} from './program-policy.ts'
import {startProgram,stopProgram} from './program-process.ts'

export const bridgeOwners=new WeakMap<ConnectArgs,string>()
const denied=()=>forbidden('Local program or action not approved')

// The administrator provisions a dedicated directory including the complete
// import graph, executable and sidecar resources. No links or external modules.
export function bridgeDigest(directory:string) {
  if (realpathSync(directory)!==directory) throw denied()
  const records:string[][]=[]
  let total=0
  function visit(prefix:string,depth=0) {
    for(const name of readdirSync(join(directory,prefix)).sort()) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,191}$/.test(name) || name==='node_modules') throw denied()
      const key=prefix+name,file=join(directory,key)
      const stat=lstatSync(file)
      if (stat.isDirectory() && depth<16 && (name==='lib' || key==='runtime' || key.startsWith('runtime/'))) {visit(key+'/',depth+1);continue}
      total+=stat.size
      if (!stat.isFile() || stat.nlink!==1 || records.length===4096 || total>512*1024*1024 || stat.size>192*1024*1024) throw denied()
      records.push([key,createHash('sha256').update(readFileSync(file)).digest('hex')])
    }
  }
  visit('')
  if (!records.some(([name])=>name==='entry.mjs')) throw denied()
  return sha256(JSON.stringify(records))
}

const result=z.strictObject({status:z.number().int().min(200).max(599),body:z.unknown()})
const connected=z.strictObject({scope:z.record(z.string(),z.unknown()),account:z.strictObject({
  id:z.string().min(1).max(4096),label:z.string().min(1).max(4096),
})})

function run(directory:string,state:string,input:unknown,active:AbortSignal) {
  const request=JSON.stringify(input)
  if (Buffer.byteLength(request)>2*1024*1024) throw denied()
  active.throwIfAborted()
  return new Promise<z.infer<typeof result>>((resolve,reject)=>{
    const child=startProgram(process.execPath,[join(directory,'entry.mjs'),state],directory,'pipe',
      {HOME:homedir(),TMPDIR:tmpdir(),PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'})
    const chunks:Buffer[]=[]
    let size=0
    const fail=()=>{
      stopProgram(child)
      child.stdin?.destroy()
      child.stdout?.destroy()
      reject(Error('Local program stopped without a confirmed result'))
    }
    active.addEventListener('abort',fail,{once:true})
    child.once('error',fail)
    child.stdin!.once('error',fail)
    child.stdout!.once('error',fail)
    child.stdout!.on('data',(chunk:Buffer)=>{
      size+=chunk.length
      if (size>16*1024*1024) return fail()
      chunks.push(chunk)
    })
    child.once('close',code=>{
      active.removeEventListener('abort',fail)
      try {
        if(code!==0) throw denied()
        resolve(result.parse(JSON.parse(Buffer.concat(chunks).toString())))
      } catch {reject(Error('Invalid local program response'))}
    })
    child.stdin!.end(request)
  })
}

export function bridgeService(data:string,id:string,name:string,source:string,pkg:ReturnType<typeof isolatedPackage>,lifetime:AbortSignal){
  const [base]=pkg.declaration.required
  if (base?.type!=='program' || !base.bridge || base.bridge.gateway) throw denied()
  const binding=sha256(JSON.stringify([id,pkg.identity,base]))
  const method='local-'+binding.slice(0,20)
  const options=pkg.declaration.optional.filter(o=>pkg.previous?.features.includes(o.feature)).map(o=>{
    const [g]=o.grants
    if (g.type!=='program' || !g.bridge) throw denied()
    return {field:featureField(pkg.identity,o),action:g.actions[0]}
  })
  const actions=(cfg:Record<string,unknown>)=>['read',...options.filter(o=>cfg[o.field]===true).map(o=>o.action)]
  const fields:Field[]=options.map(o=>({key:o.field,type:'boolean',label:'Allow '+o.action+' operations',default:false}))
  if (base.bridge.account) fields.unshift({key:'account',type:'text',required:true,label:'Local account'})
  const decision=(owner:string,requested:string[])=>{
    const matches=readPolicy(data).bridges.filter(b=>!b.device && !b.gateway && b.user===owner && b.source===source && b.plugin===id &&
      b.name===base.name && b.repository===base.repository && requested.every(action=>b.actions.some(a=>a===action)))
    if (matches.length!==1) throw denied()
    return matches[0]
  }
  function approved(owner:string,requested:string[]) {
    const entry=decision(owner,requested)
    if (bridgeDigest(entry.directory)!==entry.sha256) throw denied()
    return entry
  }
  // Serialize callers so native mutations and durable receipts cannot race.
  let running=Promise.resolve(),pending=0
  async function invoke(owner:string,requested:string[],input:object,signal?:AbortSignal,connection?:string,expected?:string) {
    if(pending>=20) throw denied()
    const revoke=new AbortController()
    const cancel=()=>revoke.abort()
    const off=onConnectionChange(key=>{if (connection && (!key || key===connection)) cancel()})
    const clear=onAccessChange(cancel)
    const active=AbortSignal.any([signal??lifetime,lifetime,revoke.signal,AbortSignal.timeout(90_000)])
    const prior=running
    let release!:()=>void
    running=new Promise<void>(resolve=>{release=resolve})
    pending++
    try {
      await prior
      active.throwIfAborted()
      const entry=approved(owner,requested)
      const stamp=sha256(JSON.stringify([entry.directory,entry.sha256]))
      if (expected!==undefined && expected!==stamp) throw denied()
      const monitor=monitorPolicy(data,()=>JSON.stringify(entry)===JSON.stringify(decision(owner,requested)))
      try {
        const response=await run(entry.directory,join(data,'plugin-data',id),{...input,actions:requested},
          AbortSignal.any([active,monitor.signal]))
        monitor.check()
        monitor.signal.throwIfAborted()
        active.throwIfAborted()
        if (bridgeDigest(entry.directory)!==entry.sha256) throw denied()
        return {response,stamp}
      } finally {monitor.close()}
    } finally {pending--;release();off();clear()}
  }
  const bound=(conn:Connection)=>conn.methodId===method && conn.credentials?.session?.binding===binding &&
    !!conn.account?.id && conn.credentials.session.subject===conn.account.id
  const origin='https://isolated.invalid'
  const service:ServiceDefinition={
    id,name,baseUrl:origin,allowedHosts:['isolated.invalid'],
    openapi:pkg.apiReference && {...pkg.apiReference,servers:[{url:origin}]},
    authMethods:[{id:method,name:'Local program',fields,
      async connect(args) {
        const owner=bridgeOwners.get(args)
        if (!owner || (args.connection && !bound(args.connection))) throw denied()
        const {response,stamp}=await invoke(owner,actions(args.config),{operation:'connect',account:args.config.account})
        if (response.status!==200) throw forbidden('Check the local account and operating system permissions')
        const {scope,account}=connected.parse(response.body)
        if (args.connection && args.connection.account?.id!==account.id) throw denied()
        return {account,credentials:{session:{binding,scope,subject:account.id,stamp}},config:args.config}
      },
      authorize(_req,conn){if(!bound(conn)) throw denied()},
    }],
  }
  async function dispatch(url:URL,verb:string,signal?:AbortSignal,ctx?:{user:string;connection:string;session?:unknown;upload?:unknown;values?:Record<string,unknown>;body?:string|Uint8Array|null}){
    const session=ctx?.session as {binding?:unknown;scope?:unknown;stamp?:unknown}|undefined
    if (!ctx || ctx.upload || !ctx.values || url.origin!==origin || session?.binding!==binding ||
        typeof session.stamp!=='string' || !['GET','POST','PUT','PATCH','DELETE'].includes(verb)) throw denied()
    const requested=actions(ctx.values)
    if (verb!=='GET' && requested.length===1) throw denied()
    if (ctx.body && (typeof ctx.body==='string'?Buffer.byteLength(ctx.body):ctx.body.length)>1024*1024) throw denied()
    const body=ctx.body?.length?JSON.parse(Buffer.from(ctx.body).toString()):undefined
    const {response}=await invoke(ctx.user,requested,{operation:'request',scope:session.scope,
      method:verb,path:url.pathname+url.search,body},signal,ctx.connection,session.stamp)
    return Response.json(response.body,{status:response.status,headers:{'cache-control':'no-store'}})
  }
  return {service,bound,dispatch,approved,binding,method}
}
