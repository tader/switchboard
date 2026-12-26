import { endpoints } from './gateway-policy.ts'
import {monitorPolicy} from './program-policy.ts'
import type { backgroundPrograms } from './background.ts'
import { cachedProgram } from './programs.ts'
import { createHash } from 'node:crypto'
import { runProgram } from './program-process.ts'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import type { Grant } from './permissions.ts'

const key = z.string().regex(/^[a-z][a-z0-9._-]{0,95}$/)
const hostPath = z.string().refine(isAbsolute)
const owner = { plugin:key, source:z.string().min(1), user:z.string().min(1) }
export const policy = z.strictObject({
  authorities:z.array(z.strictObject({...owner,name:key,repository:z.string(),directory:hostPath,
    sha256:z.string().regex(/^[a-f0-9]{64}$/),actions:z.array(z.enum(['read','write','source','desktop','browser','oauth','stream'])).min(1).max(7),
    allowUnrestrictedProcess:z.literal(true)})).optional(),
  bridges:z.array(z.strictObject({...owner,name:key,repository:z.string(),directory:hostPath,device:z.literal(true).optional(),
    gateway:z.strictObject({profiles:endpoints,allowProfileTokens:z.literal(true)}).optional(),
    sha256:z.string().regex(/^[a-f0-9]{64}$/),actions:z.array(z.enum(['read','write','send'])).min(1).max(3),
    allowUnrestrictedProcess:z.literal(true)}).refine(b=>!b.gateway || (!b.device && !b.actions.includes('send')))).default([]),
  commands:z.array(z.strictObject({...owner,name:key,repository:z.string(),sha256:z.string().regex(/^[a-f0-9]{64}$/),
    allowUnrestrictedProcess:z.literal(true)})).default([]),
  folders:z.array(z.strictObject({...owner,root:key,alias:key,listing:z.literal(true).optional(),clientCreate:z.literal(true).optional(),
    clientModify:z.literal(true).optional(),directoryId:z.string().regex(/^[0-9]+:[0-9]+$/).optional(),path:hostPath,writable:z.boolean()})).default([]),
  workflows:z.array(z.strictObject({...owner,name:key,repository:z.string(),base:z.string(),origin:z.string(),
    cookies:z.array(z.string()).min(1),path:hostPath,sha256:z.string().regex(/^[a-f0-9]{64}$/),
    allowUnrestrictedProcess:z.literal(true),allowSessionTransfer:z.literal(true)})).optional(),
  programs:z.array(z.strictObject({...owner,name:key,repository:z.string(),action:key,
    path:hostPath.optional(),release:z.strictObject({tag:z.string(),asset:z.string()}).optional(),sha256:z.string().regex(/^[a-f0-9]{64}$/),args:z.array(z.string()).max(32),
    background:z.boolean().default(false),allowUnrestrictedProcess:z.literal(true)}).refine(p=>!!p.path!==!!p.release)).default([]),
})
const fileRequest = z.strictObject({
  type:z.literal('file'), root:key, op:z.enum(['read','create']),
  name:z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,179}$/),
  value:z.string().max(48*1024).optional(),
})
const programRequest = z.strictObject({type:z.literal('program'), name:key, action:key, op:z.enum(['start','stop']).optional()})

function overlaps(a:string,b:string) {
  const path = relative(a,b)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..'+sep)
}

// Host configuration is independent of the manifest. No user-supplied path or argv.
export function resources(dataDir:string, plugin:string, source:string, grants:Grant[], user:string, values:Record<string,unknown>, binding?:{connection:string, manager:ReturnType<typeof backgroundPrograms>,workflow?:(input:unknown,signal:AbortSignal)=>Promise<unknown>}) {
  return async (input:unknown,signal:AbortSignal,work:string) => {
    signal.throwIfAborted()
    if (binding?.workflow) return binding.workflow(input,signal)
    const config=readPolicy(dataDir)
    const task = programRequest.safeParse(input)
    if (task.success) {
      const {name,action,op} = task.data
      const select=(policy:typeof config)=>policy.programs.filter(p=>p.user===user && p.plugin===plugin && p.source===source && p.name===name && p.action===action &&
        grants.some(g=>g.type==='program' && !g.authority && !g.bridge && !g.workflow && !g.fixedCommand && g.background===!!op && p.background===!!op && g.name===name && g.repository===p.repository && g.actions.includes(action)))
      const matches=select(config)
      if (matches.length!==1) throw Error('Program denied')
      const entry = matches[0]
      if (op && !binding) throw Error('Missing program binding')
      if (op==='stop') return binding!.manager.control(binding!.connection,user,name,action,undefined,[])
      const program = entry.path ?? cachedProgram(dataDir,entry.sha256)
      if (!lstatSync(program).isFile() || lstatSync(program).size>256*1024*1024) throw Error('Invalid program')
      const binary = readFileSync(program)
      if (createHash('sha256').update(binary).digest('hex')!==entry.sha256) throw Error('Program changed')
      const monitor=()=>monitorPolicy(dataDir,()=>JSON.stringify(select(readPolicy(dataDir)))===JSON.stringify(matches))
      if (op==='start') return binding!.manager.control(binding!.connection,user,name,action,binary,entry.args,monitor)
      const path = join(work,process.platform==='win32'?'approved.exe':'approved')
      writeFileSync(path,binary,{flag:'wx',mode:0o700})
      const guard=monitor()
      try {
        const active=AbortSignal.any([signal,guard.signal])
        const stdout = await runProgram(path,entry.args,work,active)
        guard.check()
        active.throwIfAborted()
        return stdout
      } finally {guard.close()}
    }
    const {root,op,name,value} = fileRequest.parse(input)
    const dir=approvedFolder(config,dataDir,plugin,source,grants,user,values,root,op)
    // Expose only direct, regular files. Never overwrite an existing inode.
    const path = join(dir,name)
    if (op==='create') {
      if (value===undefined) throw Error('Missing content')
      writeFileSync(path,value,{flag:'wx',mode:0o600})
      return null
    }
    if (!lstatSync(path).isFile()) throw Error('File denied')
    const fd = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink!==1 || stat.size>48*1024) throw Error('File denied')
      return readFileSync(fd,'utf8')
    } finally { closeSync(fd) }
  }
}

export const fileName=fileRequest.shape.name
export function approvedFolder(config:z.output<typeof policy>,dataDir:string,plugin:string,source:string,
  grants:Grant[],user:string,values:Record<string,unknown>,root:string,op:'read'|'create'|'list'|'clientCreate'|'clientModify') {
  const matches = config.folders.filter(f=>f.plugin===plugin && f.source===source && f.user===user && f.root===root && f.alias===values['folder_'+root])
  if (matches.length!==1 || process.platform==='win32') throw Error('Folder denied')
  const folder = matches[0]
  if (op==='list' && !folder.listing) throw Error('Listing denied')
  if (!grants.some(g=>{
    if (g.type!=='filesystem' || g.root!==root) return false
    if (g.contractOnly && (op==='read'||op==='create')) return false
    if (op==='read') return true
    if (op==='list') return g.listing
    if (!folder.writable || g.mode!=='read-write') return false
    if (op==='clientModify' && (!g.clientModify || !folder.clientModify || !folder.directoryId)) return false
    return op==='create' || (g.clientCreate && g.listing && folder.clientCreate && folder.listing)
  })) throw Error('Folder denied')
  const dir = realpathSync(folder.path)
  const data = realpathSync(dataDir)
  if (dir!==folder.path || overlaps(dir,data) || overlaps(data,dir)) throw Error('Folder denied')
  if (folder.directoryId) {
    const stat=lstatSync(dir,{bigint:true})
    if (!stat.isDirectory() || stat.dev+':'+stat.ino!==folder.directoryId ||
        (folder.clientModify && (stat.uid!==BigInt(process.getuid!()) || (stat.mode & 0o077n)!==0n))) throw Error('Folder changed')
  }
  return dir
}

export function readPolicy(dataDir:string) {
  const file = join(dataDir,'isolated-private','plugin-resources.json')
  if (!lstatSync(file).isFile()) throw Error('Invalid policy')
  return policy.parse(JSON.parse(readFileSync(file,'utf8')))
}
