import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type {Connection,ServiceDefinition} from '../api.ts'
import type {Grant} from './permissions.ts'
import {sha256} from '../../crypto.ts'
import {forbidden} from '../../http.ts'
import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange} from '../../connection-events.ts'
import {readPolicy} from './resources.ts'
import {monitorPolicy} from './program-policy.ts'
import {startProgram,stopProgram} from './program-process.ts'

type Program=Extract<Grant,{type:'program'}>
function valid(command:unknown):command is string {
  return typeof command==='string' && command.trim().length>0 && command.length<=8192 &&
    !command.includes('\0') && Buffer.from(command).toString()===command
}

// The approval covers the exact bytes interpreted by the local system shell.
// Never append or interpolate a request path, header, argument or payload.
export function fixedService(data:string,id:string,name:string,source:string,identity:string,grant:Program,lifetime:AbortSignal) {
  const binding=sha256(JSON.stringify([id,identity,grant]))
  const method='fixed-'+binding.slice(0,20)
  const approved=(user:string,command:string)=>{
    const digest=sha256(command)
    try {
      return valid(command) && grant.fixedCommand===true && readPolicy(data).commands.filter(c=>
        c.plugin===id && c.user===user && c.source===source && c.name===grant.name &&
        c.repository===grant.repository && c.sha256===digest).length===1
    } catch {return false}
  }
  const bound=(conn:Connection)=>conn.methodId===method && conn.credentials?.session?.binding===binding &&
    valid(conn.credentials.session.command)
  const service:ServiceDefinition={
    id,name,baseUrl:'https://isolated.invalid',allowedHosts:['isolated.invalid'],
    authMethods:[{id:method,name:'Fixed command',
      fields:[{key:'command',label:'Shell command',type:'secret',required:true,
        description:'Runs with full server account permissions. A local administrator must approve this exact command for you.'}],
      connect({config,connection}) {
        if (!valid(config.command) || (connection && (!bound(connection) || connection.credentials.session.command!==config.command)))
          throw forbidden('Use a new connection for a different command')
        return {credentials:{session:{binding,command:config.command}},config:{}}
      },
      authorize(_req,conn){if (!bound(conn)) throw forbidden('Reconnect the approved command')},
    }],
  }
  async function dispatch(_url:URL,_method:string,signal?:AbortSignal,scope?:{user:string;connection:string;session?:unknown;upload?:unknown}) {
    const session=scope?.session as {binding?:unknown;command?:unknown}|undefined
    const command=session?.command
    if (!scope || scope.upload || session?.binding!==binding || !valid(command) || !approved(scope.user,command))
      throw forbidden('Fixed command approval required')
    const guard=monitorPolicy(data,()=>approved(scope.user,command))
    const revoke=new AbortController()
    const cancel=()=>revoke.abort()
    const off=onConnectionChange(key=>{if (!key || key===scope.connection) cancel()})
    const clear=onAccessChange(cancel)
    try {
      const active=AbortSignal.any([signal??lifetime,lifetime,guard.signal,revoke.signal,AbortSignal.timeout(30_000)])
      active.throwIfAborted()
      const result=await run(command,active)
      guard.check()
      active.throwIfAborted()
      return result
    } finally {guard.close(); off(); clear()}
  }
  return {service,bound,dispatch,approved,binding,method}
}

async function run(command:string,signal:AbortSignal):Promise<Response> {
  const windows=process.platform==='win32'
  const root=process.env.SystemRoot??'C:\\Windows'
  const path=windows?join(root,'System32','cmd.exe'):'/bin/sh'
  const args=windows?['/d','/s','/c','"'+command+'"']:['-c',command]
  const env={PATH:process.env.PATH??'/usr/local/bin:/usr/bin:/bin',LANG:process.env.LANG??'C.UTF-8',
    LC_ALL:process.env.LC_ALL??'',TMPDIR:tmpdir(),...(windows?{SystemRoot:root,TEMP:tmpdir(),TMP:tmpdir()}:{})}
  return new Promise((resolve,reject)=>{
    const child=startProgram(path,args,process.cwd(),false,env,windows)
    const stdout:Buffer[]=[],stderr:Buffer[]=[]
    let size=0
    const fail=()=>{
      stopProgram(child)
      child.stdout?.destroy()
      child.stderr?.destroy()
      reject(Error('Command stopped or exceeded the output limit'))
    }
    signal.addEventListener('abort',fail,{once:true})
    child.once('error',fail)
    for (const stream of [child.stdout,child.stderr]) {
      stream!.once('error',fail)
      stream!.on('data',(chunk:Buffer)=>{
        size+=chunk.length
        if (size>1024*1024) return fail()
        if (stream===child.stdout) stdout.push(chunk)
        else stderr.push(chunk)
      })
    }
    child.once('close',code=>{
      signal.removeEventListener('abort',fail)
      const output=Buffer.concat(code===0?stdout:[...stdout,...stderr])
      resolve(new Response(output,{status:code===0?200:500,headers:{
        'content-type':'text/plain; charset=utf-8','x-shell-exit-code':String(code??1),
      }}))
    })
  })
}
