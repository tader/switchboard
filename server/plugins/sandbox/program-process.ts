import { spawn, type ChildProcess } from 'node:child_process'

// Never send a group signal unless we created that group ourselves. Stop
// companions at leader exit as well, before they can keep output pipes open.
const groups = new WeakSet<ChildProcess>()
const running = new Set<ChildProcess>()
process.once('exit',()=>{ for(const child of running) stopProgram(child) })

export function stopProgram(child:ChildProcess) {
  if (groups.delete(child) && child.pid && child.pid>1) {
    try { process.kill(-child.pid,'SIGKILL') } catch { /* leader may already be gone */ }
  }
  if (child.exitCode===null && child.signalCode===null && !child.killed) child.kill('SIGKILL')
}

export function startProgram(path:string,args:string[],cwd:string,background:boolean|'pipe',env:NodeJS.ProcessEnv={},windowsVerbatimArguments=false) {
  const detached=process.platform!=='win32'
  const child=spawn(path,args,{cwd,env,windowsHide:true,windowsVerbatimArguments,detached,
    stdio:background==='pipe'?['pipe','pipe','ignore']:background?'ignore':['ignore','pipe','pipe']})
  running.add(child)
  if (detached && child.pid) groups.add(child)
  child.once('exit',()=>{
    stopProgram(child)
    running.delete(child)
  })
  child.once('close',()=>running.delete(child))
  return child
}

export function runProgram(path:string,args:string[],cwd:string,signal:AbortSignal):Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve,reject)=>{
    const child=startProgram(path,args,cwd,false)
    const chunks:Buffer[]=[]
    let failure:Error|undefined
    const fail=(error:Error)=>{
      if (failure) return
      failure=error
      stopProgram(child)
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    const abort=()=>fail(new DOMException('Program stopped','AbortError'))
    const timer=setTimeout(()=>fail(Error('Program timed out')),4000)
    signal.addEventListener('abort',abort,{once:true})
    for (const stream of [child.stdout,child.stderr]) {
      let size=0
      stream!.on('error',fail)
      stream!.on('data',(chunk:Buffer)=>{
        size+=chunk.length
        if (size>48*1024) fail(Error('Program output too large'))
        else if (stream===child.stdout) chunks.push(chunk)
      })
    }
    child.on('error',fail)
    child.once('close',code=>{
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
      if (failure || code!==0) reject(failure??Error('Program failed'))
      else resolve(Buffer.concat(chunks).toString())
    })
  })
}
