import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { onConnectionChange, onCredentialsChange } from '../../connection-events.ts'
import { onAccessChange } from '../../access-events.ts'
import { readPolicy } from './resources.ts'
import { monitorPolicy } from './program-policy.ts'
import { startProgram, stopProgram } from './program-process.ts'
import type { Grant } from './permissions.ts'
import { queryCookie } from './session-query.ts'

const message=z.strictObject({type:z.literal('program'),op:z.literal('workflow'),name:z.string(),
  stage:z.enum(['preview','inspect','commit','cancel']),data:z.record(z.string(),z.unknown()).optional()})
const reply=z.strictObject({nonce:z.string(),value:z.record(z.string(),z.unknown()),preview:z.record(z.string(),z.unknown()).optional()})
const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex')
const denied=():never=>{throw Error('Workflow unavailable')}
type Context={user:string,connection:string,method:string,url:URL,body:unknown,values:string[],expires?:number}
type Lease={id:string,binding:string,deadline:number,preview?:unknown,busy:boolean,stop:()=>void,closed:Promise<void>,
  send:(command:Record<string,unknown>,signal:AbortSignal)=>Promise<z.output<typeof reply>>}
const active=new Set<Lease>()

// The approved binary is trusted separately, just like other native programs.
// No command line, program path, session state, route or approval comes from IPC.
export function workflowPrograms(root:string,plugin:string,source:string) {
  const leases=new Map<string,Lease>()
  let disposed=false
  const stop=(id?:string)=>{
    for (const [connection,lease] of leases) if (!id || id===connection) lease.stop()
  }
  const off=[onConnectionChange(stop),onCredentialsChange(stop),onAccessChange(()=>stop())]
  return {
    async dispose(){
      disposed=true
      off.forEach(f=>f())
      stop()
      await Promise.all([...leases.values()].map(l=>l.closed))
    },
    bind(grants:Grant[],context:Context){
      const {user,connection,url,method,body,values,expires}=context
      const login=grants.find(g=>g.type==='browser' && g.sessionQuery)
      const grant=grants.find(g=>g.type==='program' && g.workflow)
      if (grant?.type!=='program' || !grant.workflow || login?.type!=='browser' || !login.sessionQuery ||
          !connection || !user || !grant.background || method!=='POST' || url.search || process.platform==='win32') return undefined
      const {base}=grant.workflow
      const origin=new URL(login.start).origin
      const {cookies}=login.sessionQuery
      queryCookie(login.sessionQuery,values)
      const [,prefix,id,action,...extra]=url.pathname.split('/')
      if ('/'+prefix!==base || extra.length || !z.uuid().safeParse(id).success ||
          !grant.actions.includes(action) || !['preview','commit','cancel'].includes(action)) return undefined
      const select=()=>(readPolicy(root).workflows??[]).filter(p=>p.plugin===plugin && p.source===source && p.user===user &&
        p.name===grant.name && p.repository===grant.repository && p.base===base && p.origin===origin && isDeepStrictEqual(p.cookies,cookies))
      let inspected=false,done=false
      return async(input:unknown,signal:AbortSignal)=>{
        signal.throwIfAborted()
        const {stage,name,data}=message.parse(input)
        const now=Date.now()
        if (disposed || done || name!==grant.name || (expires!==undefined && expires<=now)) return denied()
        if (action==='commit') {
          if (!['inspect','commit','cancel'].includes(stage) || (stage==='inspect')===inspected) return denied()
        } else if (stage!==action || !isDeepStrictEqual(body??{},{})) return denied()
        if (stage==='preview' ? (!data || data.id!==id || Buffer.byteLength(JSON.stringify(data))>16384) : data!==undefined) return denied()
        const matches=select()
        if (matches.length!==1) return denied()
        const [policy]=matches
        const binding=digest(JSON.stringify([policy,values,expires]))
        let lease=leases.get(connection)
        if (stage==='preview') {
          if (lease || active.size>=8) return denied()
          const stat=lstatSync(policy.path)
          if (!stat.isFile() || stat.size>256*1024*1024) return denied()
          const bytes=readFileSync(policy.path)
          if (digest(bytes)!==policy.sha256) return denied()
          const guard=monitorPolicy(root,()=>isDeepStrictEqual(select(),matches))
          const deadline=Math.min(now+300_000,expires??Infinity)
          try {
            lease=start(bytes,id,binding,deadline,guard,()=>leases.delete(connection))
            leases.set(connection,lease)
          } catch(error) {guard.close();throw error}
        }
        if (!lease || lease.id!==id || lease.busy || lease.binding!==binding || Date.now()>=lease.deadline) return denied()
        if (action==='commit' && (!lease.preview || !isDeepStrictEqual(body,{confirm:lease.preview}))) return denied()
        lease.busy=true
        done=stage!=='inspect'
        try {
          const privateDir=join(root,'isolated-private')
          const key=digest(JSON.stringify([source,plugin,user,connection,id]))
          // Only the trusted host writes these one-time claims. A worker cannot
          // delete an uncertainty marker, even if it replaces its entire ledger.
          if (stage==='preview'||stage==='commit') {
            writeFileSync(join(privateDir,'workflow-'+stage+'-'+key),'1',{flag:'wx',mode:0o600,flush:true})
          }
          const result=await lease.send({stage,id,...(stage==='preview'?{data,origin,cookies:cookies.map((name,i)=>[name,values[i]])}:{}),
            ...(stage==='commit'?{confirm:lease.preview}:{})},signal)
          signal.throwIfAborted()
          if (disposed || Date.now()>=lease.deadline || (stage==='preview')!==!!result.preview ||
            values.some(s=>JSON.stringify(result).includes(JSON.stringify(s).slice(1,-1)))) return denied()
          if (stage==='preview') lease.preview=result.preview
          if (stage==='inspect') inspected=true
          if (stage==='commit'||stage==='cancel') lease.stop()
          return result.value
        } catch(error) {lease.stop();throw error}
        finally {lease.busy=false}
      }
    },
  }
}

function start(binary:Buffer,id:string,binding:string,deadline:number,guard:ReturnType<typeof monitorPolicy>,remove:()=>void):Lease {
  const dir=mkdtempSync(join(tmpdir(),'workflow-'))
  const cleanup=()=>{try{rmSync(dir,{recursive:true,force:true})}catch{/* best effort */}}
  const file=join(dir,'approved')
  let child
  try {
    writeFileSync(file,binary,{mode:0o700,flag:'wx'})
    guard.check()
    guard.signal.throwIfAborted()
    child=startProgram(file,[],dir,'pipe')
  }catch(error){cleanup();throw error}
  const process=child
  let pending:{nonce:string,accept:(value:z.output<typeof reply>)=>void,reject:()=>void}|undefined
  let buffer=Buffer.alloc(0)
  let stopped=false
  const stop=()=>{
    if(stopped)return
    stopped=true
    pending?.reject()
    pending=undefined
    stopProgram(process)
    process.stdin?.destroy()
    process.stdout?.destroy()
  }
  const timer=setTimeout(stop,Math.max(1,deadline-Date.now()))
  const closed=new Promise<void>(resolve=>process.once('close',()=>{
    stop()
    guard.close()
    clearTimeout(timer)
    active.delete(lease)
    remove()
    cleanup()
    resolve()
  }))
  guard.signal.addEventListener('abort',stop,{once:true})
  process.on('error',stop)
  process.once('exit',stop)
  process.stdin!.on('error',stop)
  process.stdout!.on('error',stop).on('data',(chunk:Buffer)=>{
    if (!pending || buffer.length+chunk.length>48*1024) return stop()
    buffer=Buffer.concat([buffer,chunk])
    if (!buffer.includes(10)) return
    try {
      if (buffer.indexOf(10)!==buffer.length-1) return stop()
      const result=reply.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer)))
      if (result.nonce!==pending.nonce) return stop()
      buffer=Buffer.alloc(0)
      pending.accept(result)
      pending=undefined
    }catch{stop()}
  })
  const lease:Lease={id,binding,deadline,busy:false,stop,closed,async send(command,signal){
    guard.check()
    if (pending || stopped || Date.now()>=deadline) return denied()
    signal.throwIfAborted()
    signal.addEventListener('abort',stop,{once:true})
    const timeout=setTimeout(stop,20000)
    try{
      const result=await new Promise<z.output<typeof reply>>((accept,reject)=>{
        const nonce=randomUUID()
        pending={nonce,accept,reject:()=>reject(Error('Workflow stopped'))}
        process.stdin!.write(JSON.stringify({...command,nonce,version:1})+'\n')
      })
      guard.check()
      if (stopped) return denied()
      return result
    }finally{
      clearTimeout(timeout)
      signal.removeEventListener('abort',stop)
    }
  }}
  active.add(lease)
  return lease
}
