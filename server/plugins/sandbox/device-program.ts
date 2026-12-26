import {watch} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {dirname,join,delimiter} from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {StringDecoder} from 'node:string_decoder'
import {bridgeDigest} from './program-bridge.ts'
import {monitorPolicy} from './program-policy.ts'
import {startProgram,stopProgram} from './program-process.ts'
import {readPolicy} from './resources.ts'
import {forbidden} from '../../http.ts'

type Publish=(batch:unknown)=>Promise<void>
export type ProgramRPC=(input:any,notify:(event:object)=>void)=>Promise<unknown>
type Waiting={rpc?:ProgramRPC;calls:number;resolve:(value:any)=>void;reject:()=>void;publish?:Publish}
const denied=()=>forbidden('Device program approval required')

export function devicePrograms(data:string,plugin:string,source:string,grant:{name:string;repository:string;gateway?:true},lifetime:AbortSignal,authority=false){
  const active=new Map<string,ReturnType<typeof launch>>()
  function decision(owner:string) {
    const policy=readPolicy(data)
    const entries=authority?(policy.authorities??[]):policy.bridges.filter(b=>grant.gateway?!!b.gateway:!!b.device)
    const matches=entries.filter(b=> b.user===owner && b.source===source &&
      b.plugin===plugin && b.name===grant.name && b.repository===grant.repository && b.actions.includes('read'))
    if (matches.length!==1) throw denied()
    return matches[0]
  }
  function launch(owner:string,entry:ReturnType<typeof decision>) {
    if (bridgeDigest(entry.directory)!==entry.sha256) throw denied()
    lifetime.throwIfAborted()
    const signature=JSON.stringify(entry)
    const guard=monitorPolicy(data,()=>JSON.stringify(decision(owner))===signature)
    let files,child
    try {
      files=watch(entry.directory,{recursive:true,persistent:false},stop)
      child=startProgram(process.execPath,[join(entry.directory,'entry.mjs'),join(data,'plugin-data',plugin)],entry.directory,'pipe',
        {HOME:homedir(),TMPDIR:tmpdir(),PATH:[dirname(process.execPath),'/usr/bin','/bin'].join(delimiter),LANG:'en_US.UTF-8'})
    } catch (error) {
      files?.close()
      guard.close()
      throw error
    }
    const processHandle=child,watcher=files
    const waiting=new Map<string,Waiting>()
    const decode=new StringDecoder()
    let buffer='',closed=false
    function stop(){
      if (closed) return
      closed=true
      active.delete(owner)
      lifetime.removeEventListener('abort',stop)
      guard.close()
      watcher.close()
      stopProgram(processHandle)
      processHandle.stdin?.destroy()
      processHandle.stdout?.destroy()
      for (const job of waiting.values()) job.reject()
      waiting.clear()
    }
    function send(message:object) {
      if (closed || processHandle.stdin!.writableLength>4*1024*1024) return stop()
      processHandle.stdin!.write(JSON.stringify(message)+'\n')
    }
    watcher.on('error',stop)
    guard.signal.addEventListener('abort',stop,{once:true})
    lifetime.addEventListener('abort',stop,{once:true})
    processHandle.once('error',stop)
    processHandle.once('exit',stop)
    processHandle.stdin!.on('error',stop)
    processHandle.stdout!.on('error',stop)
    processHandle.stdout!.on('data',(chunk:Buffer)=>{
      buffer+=decode.write(chunk)
      if (buffer.length>16*1024*1024) return stop()
      for(let pos=buffer.indexOf('\n');pos>=0;pos=buffer.indexOf('\n')){
        const line=buffer.slice(0,pos)
        buffer=buffer.slice(pos+1)
        try {
          const message=JSON.parse(line)
          const {id}=message,job=waiting.get(id)
          if (!job) continue
          guard.check()
          if (closed) return
          if (job.rpc && message.rpc) {
            const {request}=message
            if (typeof request!=='string' || request.length>64 || ++job.calls>32) return stop()
            const reply=(value:object)=>{
              if (waiting.has(id)) send({id,request,...value})
            }
            void job.rpc(message.rpc,event=>{if(waiting.has(id)) send({id,event})})
              .then(answer=>reply({answer}),()=>reply({failed:true})).finally(()=>job.calls--)
          } else if (message.batch && job.publish) {
            const publish=job.publish
            job.publish=undefined
            void publish(message.batch).then(()=>{
              if(waiting.has(id)){job.publish=publish;send({id,ack:true})}
            },()=>{send({id,cancel:true});job.reject()})
          } else if (message.ok===true) job.resolve(message.result)
          else job.reject()
        } catch {stop()}
      }
    })
    async function call(input:object,signal:AbortSignal,publish?:Publish,rpc?:ProgramRPC){
      guard.check()
      if (closed || waiting.size>=64 || (grant.gateway?Buffer.byteLength(JSON.stringify(input))>7*1024*1024:JSON.stringify(input).length>1024*1024)) throw denied()
      const id=randomUUID()
      const cancel=()=>{
        if (waiting.has(id)) {send({id,cancel:true});waiting.get(id)?.reject()}
      }
      signal.throwIfAborted()
      signal.addEventListener('abort',cancel,{once:true})
      try {
        return await new Promise<any>((resolve,reject)=>{
          waiting.set(id,{rpc,calls:0,resolve,reject:()=>reject(Error('Device operation interrupted or unavailable')),publish})
          send({id,input})
        })
      } finally {waiting.delete(id);signal.removeEventListener('abort',cancel)}
    }
    return {signature,call,stop}
  }
  async function call(owner:string,input:object,write=false,signal?:AbortSignal,publish?:Publish,expected?:string,rpc?:ProgramRPC){
    const entry=decision(owner)
    if(expected!==undefined && JSON.stringify(entry)!==expected) throw denied()
    if(write && !entry.actions.includes('write')) throw denied()
    let process=active.get(owner)
    if (process && process.signature!==JSON.stringify(entry)) {process.stop();process=undefined}
    if (!process) {process=launch(owner,entry);active.set(owner,process)}
    return process.call(input,AbortSignal.any([lifetime,signal??lifetime,...(publish?[]:[AbortSignal.timeout(90_000)])]),publish,rpc)
  }
  function stopAll(){for(const process of active.values())process.stop()}
  return {call,decision,stopAll}
}
