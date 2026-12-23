import type {monitorPolicy} from './program-policy.ts'
import type { ChildProcess } from 'node:child_process'
import { startProgram, stopProgram } from './program-process.ts'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onConnectionChange } from '../../connection-events.ts'
import { onAccessChange } from '../../access-events.ts'

type Guard=ReturnType<typeof monitorPolicy>
type Job = {guard:Guard,connection:string, child:ChildProcess, ready:Promise<void>, closed:Promise<void>}
const active = new Set<Job>()

// One registry per approved plugin instance. Neither paths nor process IDs cross IPC.
export function backgroundPrograms() {
  const jobs=new Map<string,Job>()
  let disposed=false
  function stop(connection?:string) {
    const pending:Promise<void>[]=[]
    for (const job of jobs.values()) {
      if (connection && job.connection!==connection) continue
      stopProgram(job.child)
      pending.push(job.closed)
    }
    return Promise.all(pending)
  }
  const offConnection=onConnectionChange(id=>{ void stop(id) })
  const offAccess=onAccessChange(()=>{ void stop() })
  return {
    async dispose() {
      disposed=true
      offConnection()
      offAccess()
      await stop()
    },
    async control(connection:string,user:string,name:string,action:string,binary:Buffer | undefined,args:string[],monitor?:()=>Guard) {
      if (disposed || !connection) throw Error('Inactive program binding')
      const key=JSON.stringify([connection,user,name,action])
      const existing=jobs.get(key)
      if (!binary) {
        if (existing) stopProgram(existing.child)
        await existing?.closed
        return null
      }
      if (existing) {
        existing.guard.check()
        existing.guard.signal.throwIfAborted()
        if (existing.child.killed) throw Error('Program stopping')
        await existing.ready
        return null
      }
      if (active.size>=16) throw Error('Program limit reached')
      if (!monitor) throw Error('Missing host approval monitor')
      const cwd=mkdtempSync(join(tmpdir(),'switchboard-program-'))
      const cleanup=()=>{ try { rmSync(cwd,{recursive:true,force:true}) } catch { /* best effort after exit */ } }
      let guard:Guard|undefined
      try {
        const path=join(cwd,process.platform==='win32'?'approved.exe':'approved')
        writeFileSync(path,binary,{flag:'wx',mode:0o700})
        guard=monitor()
        const child=startProgram(path,args,cwd,true)
        guard.signal.addEventListener('abort',()=>stopProgram(child),{once:true})
        const ready=new Promise<void>((resolve,reject)=>{
          child.once('spawn',resolve)
          child.on('error',reject)
        })
        const closed=new Promise<void>(resolve=>child.once('close',()=>{
          job.guard.close()
          active.delete(job)
          jobs.delete(key)
          cleanup()
          resolve()
        }))
        const job:Job={guard,connection,child,ready,closed}
        jobs.set(key,job)
        active.add(job)
        await ready
        return null
      } catch (error) {
        guard?.close()
        cleanup()
        throw error
      }
    },
  }
}
