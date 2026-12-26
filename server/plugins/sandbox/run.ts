import { storageTransfer } from './storage.ts'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const runner = fileURLToPath(new URL('./runner.mjs', import.meta.url))
const limit = 256 * 1024

export function denoBinary() {
  const { platform, arch } = process
  const name = platform + '-' + arch + (platform === 'linux' ? '-glibc' : '')
  const executable = platform === 'win32' ? 'deno.exe' : 'deno'
  return createRequire(import.meta.url).resolve(`@deno/${name}/${executable}`)
}

export function modulePath(name:string) {
  return typeof name==='string' && name.length<=240 &&
    /^(?:[a-zA-Z0-9_-]+\/){0,12}[a-zA-Z0-9_-]+\.(?:m?js|ts|json)$/.test(name) &&
    !/(?:^|\/)(?:package|deno|plugin|tsconfig|import_map)\.json$/i.test(name) &&
    name.split('/').every(part=>!/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))
}

export const streamResult=Symbol('stream')
export interface SandboxRequest {
  migration?: { key:string; bytes:Buffer }
  socket?:(message:any,write:(data:object)=>void)=>Promise<void>
  publicDescription?:true
  upload?:boolean
  bundle?: {entry:string; files:ReadonlyMap<string,Buffer>}
  source: string
  args?: unknown
  signal?: AbortSignal
  timeoutMs?: number
  contractResponse?:boolean
  extendedContract?:boolean
  loginResponse?:boolean
  handlerStatus?:boolean
  linkedPostBudget?:number
  handlerRequest?: (message:unknown,signal:AbortSignal)=>Promise<Response>
  transferChunks?:boolean
  helper?: (dependency:string,operation:string,input:unknown,signal:AbortSignal)=>Promise<unknown>
  denied?: (kind:'helper'|'network'|'storage'|'secret'|'file'|'program')=>void
  secrets?: Record<string,string>
  resources?: (message:unknown,signal:AbortSignal,work:string) => Promise<unknown>
  storage?: (message:unknown) => unknown
  // The host owns the complete destination. Never pass an unverified plugin URL to fetch.
  get?: { url: string; method?:string; execute: (signal: AbortSignal) => Promise<Response> }
}

async function reply(get: SandboxRequest['get'], message: any, signal: AbortSignal) {
  if (!get || message.body!==undefined || message.method !== (get.method ?? 'GET') || message.url !== get.url) return { error: 'permission_denied' }
  return bufferedReply(await get.execute(signal))
}

async function contractReply(response:Response,maximum:number) {
  const retry=response.headers.get('retry-after')
  const headers=retry && /^\d{1,8}$/.test(retry)?[['retry-after',retry]]:[]
  if (!response.ok || response.redirected) {
    await response.body?.cancel()
    if(response.redirected || response.status<400) throw Error('Redirect rejected')
    return {status:response.status,headers,body:null}
  }
  return {...await bufferedReply(response,false,maximum),headers}
}

async function bufferedReply(response:Response,login=false,maximum=limit):Promise<{headers?:string[][];status?:number;body?:string|null;error?:string}> {
  if (login) {
    const headers=[...response.headers.getSetCookie().map(value=>['set-cookie',value])]
    if (response.headers.has('location')) headers.push(['location',response.headers.get('location')!])
    if (!response.ok) {
      await response.body?.cancel()
      return {headers,status:response.status,body:null}
    }
    return {...await bufferedReply(response),headers}
  }
  if (!response.ok || response.redirected) {
    await response.body?.cancel()
    return { error: 'upstream_rejected' }
  }
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength
    if (length > maximum) throw new Error('Response too large')
    chunks.push(Buffer.from(chunk))
  }
  return { status: response.status, body: [204,205].includes(response.status) ? null : Buffer.concat(chunks).toString() }
}

// One process per invocation. No shared writable cache or inherited server environment.
let running = 0
export async function runIsolated(request: SandboxRequest): Promise<unknown> {
  // Keep the aggregate worker heap budget unchanged for larger contract payloads.
  const slots=request.contractResponse && request.extendedContract ? 4 : 1
  if (running+slots > 16) throw new Error('Plugin execution capacity reached')
  running+=slots
  try { return await execute(request) } finally { running-=slots }
}

async function execute(request: SandboxRequest): Promise<unknown> {
  const binary = denoBinary()
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'plugin-run-')))
  try {
    let entry:string|undefined
    if (request.bundle) {
      const {files,entry:name}=request.bundle
      if (name.endsWith('.json') || !files.has(name) || files.size>129) throw Error('Invalid plugin bundle')
      let size=0
      for (const [file,bytes] of files) {
        size+=bytes.length
        if (!modulePath(file) || size>4*1024*1024) throw Error('Invalid plugin module')
        const dest=join(dir,'modules',file)
        await mkdir(dirname(dest),{recursive:true,mode:0o700})
        await writeFile(dest,bytes,{flag:'wx',mode:0o400})
      }
      entry=pathToFileURL(join(dir,'modules',name)).href
    }
    if (request.migration) {
      const {key,bytes}=request.migration
      if (!entry || !/^[a-f0-9]{64}$/.test(key) || bytes.length>32*1024*1024) throw Error('Invalid migration input')
      await mkdir(join(dir,'legacy'),{mode:0o700})
      await writeFile(join(dir,'legacy',key+'.db'),bytes,{flag:'wx',mode:0o400})
    }
    const init=JSON.stringify({protocol:1,entry,socket:!!request.socket,source:entry ? undefined : Buffer.from(request.source).toString('base64'),args:request.args})
    if (Buffer.byteLength(init)>(request.publicDescription?136:request.transferChunks?32:4)*limit) throw Error('Plugin input too large')
    const signal = AbortSignal.any([AbortSignal.timeout(request.timeoutMs ?? 5000), ...(request.signal ? [request.signal] : [])])
    signal.throwIfAborted()
    const extended=request.contractResponse && request.extendedContract
    const maximum=extended ? 25*1024*1024 : limit
    const child = spawn(binary, [
      'run', '--no-config', '--no-npm', '--no-remote', '--no-lock', '--no-prompt', '--no-code-cache',
      request.migration ? '--allow-read=./modules,./legacy' : entry ? '--allow-read=./modules' : '--deny-read', '--deny-write', '--deny-net', '--deny-env', '--deny-sys', '--deny-run',
      '--deny-import', '--deny-ffi', '--v8-flags=--max-old-space-size='+(extended?384:96), runner,
    ], {
      cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { DENO_DIR: dir, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, DENO_NO_UPDATE_CHECK: '1' },
    })
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    const stop = () => { child.kill('SIGKILL') }
    child.once('error', stop)
    child.stdin.on('error', stop)
    let rejectAbort!: (reason: unknown) => void
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
    // An abort may occur before the first host request.
    void aborted.catch(() => {})
    const cancel = () => {
      stop()
      rejectAbort(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      child.stdin.write(init + '\n')
      let pending = ''
      let pendingBytes=0
      let budget=64*1024*1024
      let sent = false
      const transfer = storageTransfer()
      let linkedPosts=Math.min(102,request.linkedPostBudget??0)
      let count = 0
      child.stdout.setEncoding('utf8')
      for await (const chunk of child.stdout) {
        signal.throwIfAborted()
        pending += chunk
        const bytes=Buffer.byteLength(chunk)
        pendingBytes+=bytes
        if (extended && (budget-=bytes)<0) throw Error('Contract transfer too large')
        if (pendingBytes > (request.socket?12*limit:maximum)) throw new Error('Plugin message too large')
        if (!chunk.includes('\n')) continue
        while (pending.includes('\n')) {
          const end = pending.indexOf('\n')
          const size = Buffer.byteLength(pending.slice(0,end))
          pendingBytes-=size+1
          let msg
          try { msg = JSON.parse(pending.slice(0, end)) } catch { throw new Error('Invalid plugin message') }
          pending = pending.slice(end + 1)
          if (request.socket) {
            await Promise.race([request.socket(msg,value=>{
              signal.throwIfAborted()
              const line=JSON.stringify(value)+'\n'
              if (child.stdin.writableLength+Buffer.byteLength(line)>12*limit) throw Error('Socket queue exceeded')
              child.stdin.write(line)
            }),aborted])
            continue
          }
          if (msg?.type === 'upload') {
            if (!request.upload || sent) throw Error('Upload denied')
            return streamResult
          }
          if (msg?.type === 'stream') {
            if (!request.get || request.get.method!=='GET' || sent) throw Error('Streaming denied')
            return streamResult
          }
          if (msg?.type === 'result') return msg.value
          if (msg?.type==='request' && msg.method==='POST' && linkedPosts>0) linkedPosts--
          else if (++count > (request.transferChunks?1024:extended?256:32)) throw new Error('Invalid plugin request')
          if (msg?.type === 'helper') {
            signal.throwIfAborted()
            let result:{value?:unknown; error?:string}
            try {
              if (!request.helper || typeof msg.dependency!=='string' || typeof msg.operation!=='string') throw Error('Unavailable helper')
              result={value:await request.helper(msg.dependency,msg.operation,msg.input,signal)}
            } catch {
              request.denied?.('helper')
              result={error:'helper_rejected'}
            }
            signal.throwIfAborted()
            child.stdin.write(JSON.stringify(result)+'\n')
            continue
          }
          if (msg?.type === 'file' || msg?.type === 'program') {
            signal.throwIfAborted()
            let result:{error?:string; value?:unknown} = {error:'permission_denied'}
            try {
              if (request.resources) result = {value:await request.resources(msg,signal,dir)}
            } catch { result = {error:'resource_rejected'} }
            signal.throwIfAborted()
            if (result.error) request.denied?.(msg.type)
            child.stdin.write(JSON.stringify(result)+'\n')
            continue
          }
          if (msg?.type === 'secret') {
            signal.throwIfAborted()
            const allowed = typeof msg.name === 'string' && request.secrets && Object.hasOwn(request.secrets,msg.name)
            const value = allowed ? request.secrets![msg.name] : undefined
            const denied=value === undefined || Buffer.byteLength(value)>limit
            if (denied) request.denied?.('secret')
            child.stdin.write(JSON.stringify(denied ? {error:'permission_denied'} : {value})+'\n')
            continue
          }
          if (msg?.type === 'storage') {
            signal.throwIfAborted()
            let result:{error?:string; value?:unknown} = {error:'permission_denied'}
            if (request.storage && msg.op==='fragment') {
              msg=transfer(msg,size)
              if (!msg) {
                child.stdin.write('{"value":null}\n')
                continue
              }
            }
            try {
              if (request.storage) result = {value:await request.storage(msg)}
            } catch { result = {error:'storage_rejected'} }
            signal.throwIfAborted()
            if (result.error) request.denied?.('storage')
            child.stdin.write(JSON.stringify(result)+'\n')
            continue
          }
          if (msg?.type !== 'request') throw new Error('Invalid plugin request')
          if (request.handlerRequest) {
            signal.throwIfAborted()
            const response = await Promise.race([
              request.handlerRequest(msg,signal).then(response=>
                request.contractResponse ? contractReply(response,maximum) : request.handlerStatus && response.status>=400 && !response.body ? {status:response.status,body:null} : bufferedReply(response,request.loginResponse)),aborted,
            ]).catch(()=>{
              request.denied?.('network')
              return {error:'request_rejected'}
            })
            signal.throwIfAborted()
            const encoded=JSON.stringify(response)+'\n'
            if (extended) {
              const length=Buffer.byteLength(encoded)
              if (length>maximum || (budget-=length)<0) throw Error('Contract transfer too large')
            }
            child.stdin.write(encoded)
            continue
          }
          const capability = request.get
          const write = capability && !['GET','HEAD'].includes(capability.method ?? 'GET')
          if (write && sent) throw new Error('Write already dispatched')
          if (write) sent = true
          const result = await Promise.race([reply(capability, msg, signal), aborted]).catch(error=>{
            if (error?.status===403) request.denied?.('network')
            throw error
          })
          if (result.error==='permission_denied') request.denied?.('network')
          signal.throwIfAborted()
          child.stdin.write(JSON.stringify(result) + '\n')
        }
      }
      signal.throwIfAborted()
      throw new Error('Plugin execution failed')
    } finally {
      signal.removeEventListener('abort', cancel)
      stop()
      await closed
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
