import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {closeSync,constants,fstatSync,lstatSync,openSync,opendirSync,readSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {legacyOperation} from '../../contracts/registry.ts'
import {one} from '../../db.ts'
import {forbidden} from '../../http.ts'
import type {Connection,ContractDefinition,ContractOperation} from '../api.ts'
import type {Grant} from './permissions.ts'
import {approvedFolder,fileName,readPolicy} from './resources.ts'

const names=['filesystem.roots.list','filesystem.entries.list','filesystem.entries.get','filesystem.content.get']
const create='filesystem.files.create'
const withCreate=[...names,create]
const replace='filesystem.files.replace'
const remove='filesystem.files.delete'
const withModify=[...withCreate,replace,remove]
const helper=fileURLToPath(new URL('./folder-mutation.mjs',import.meta.url))
const limit=48*1024
const capabilities={
  nameComparison:'provider',directories:'virtual',persistentEmptyDirectories:false,emptyOnlyDelete:false,
  renameKinds:[],atomicRename:false,atomicReplace:false,versionPinnedReads:false,uploadDispositions:[],
  resumeLifetimeMs:1,restartSurvival:false,
}
function reject(code:string):never {throw Object.assign(Error(code),{code,definitive:true})}

function entry(dir:string,name:string) {
  if (!fileName.safeParse(name).success) return
  const stat=lstatSync(join(dir,name),{throwIfNoEntry:false})
  if (!stat?.isFile() || stat.nlink!==1 || stat.size>limit) return
  return {name,path:[name],kind:'file',size:String(stat.size),modifiedAt:stat.mtime.toISOString()}
}

function list(dir:string,input:Record<string,unknown>) {
  const handle=opendirSync(dir)
  const items=[]
  try {
    for(let i=0;;i++) {
      const file=handle.readSync()
      if (!file) break
      if (i>=1000) reject('size_limit')
      const item=entry(dir,file.name)
      if (item) items.push(item)
    }
  } finally {handle.closeSync()}
  items.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
  const digest=createHash('sha256').update(JSON.stringify([input.rootId,items])).digest('hex')
  const start=input.cursor===undefined?0:Number(String(input.cursor).split('.')[0])
  if (input.cursor!==undefined && (!Number.isSafeInteger(start) || start<1 || start>=items.length ||
      input.cursor!==start+'.'+digest)) reject('stale_cursor')
  const end=start+Number(input.limit??100)
  return {items:items.slice(start,end),coverage:{complete:true},...(end<items.length?{nextCursor:end+'.'+digest}:{})}
}

function createFile(dir:string,name:string,data:string) {
  const bytes=Buffer.from(data,'base64')
  if (bytes.length>limit) reject('size_limit')
  const handle=opendirSync(dir)
  try {
    for(let i=0;handle.readSync();i++) if (i>=999) reject('size_limit')
  } finally {handle.closeSync()}
  // Never replace an entry, including a dangling symlink. After opening,
  // an I/O failure may leave partial data and must remain uncertain.
  let fd:number
  try {fd=openSync(join(dir,name),'wx',0o600)}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code==='EEXIST') reject('conflict')
    throw error
  }
  try {writeFileSync(fd,bytes)} finally {closeSync(fd)}
  return {status:'accepted'}
}

function modifyFile(dir:string,directoryId:string,name:string,data?:string) {
  if (data!==undefined && Buffer.byteLength(data,'base64')>limit) reject('size_limit')
  const stat=lstatSync(join(dir,name),{bigint:true,throwIfNoEntry:false})
  if (!stat?.isFile() || stat.nlink!==1n || stat.size>BigInt(limit)) reject('not_found')
  const expected=[stat.dev,stat.ino,stat.size,stat.mtimeNs].join(':')
  // Use an absolute host module, an empty environment and no plugin arguments.
  const result=spawnSync(process.execPath,['--no-addons',helper],{cwd:dir,env:{},timeout:3000,
    killSignal:'SIGKILL',input:JSON.stringify({name,directoryId,expected,data})})
  if (result.status===2) reject('conflict')
  if (result.status!==0) throw Error('File operation outcome uncertain')
  return {status:'accepted'}
}

function content(dir:string,name:string,input:Record<string,unknown>) {
  if (input.version!==undefined) reject('stale_version')
  const fd=openSync(join(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const stat=fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1 || stat.size>limit) reject('permission_denied')
    const offset=Number(input.offset??0)
    if (offset>stat.size) reject('invalid_range')
    const bytes=Buffer.alloc(Math.min(Number(input.length??limit),stat.size-offset))
    if (readSync(fd,bytes,0,bytes.length,offset)!==bytes.length) reject('stale_version')
    return {offset:String(offset),size:String(stat.size),byteCount:bytes.length,data:bytes.toString('base64'),eof:offset+bytes.length===stat.size}
  } finally {closeSync(fd)}
}

// Only the host sees the path and the file bytes. Re-read policy on discovery,
// authorization and immediately before every synchronous filesystem operation.
export function folderContract(dataDir:string,plugin:string,source:string,binding:string,lifetime:AbortSignal,
  active:(values:Record<string,unknown>)=>Grant[]):ContractDefinition {
  function roots(conn:Connection) {
    lifetime.throwIfAborted()
    const result=new Map<string,{dir:string;writable:boolean;directoryId?:string}>()
    if (conn.config.sourceBinding!==binding || conn.serviceId!==plugin) return result
    const user=one('SELECT user_id FROM connections WHERE id=? AND service_id=? AND peer_id IS NULL',conn.id,plugin)?.user_id
    if (!user) return result
    const grants=active(conn.config)
    let policy
    try {policy=readPolicy(dataDir)} catch {return result}
    for (const grant of grants) {
      if (grant.type!=='filesystem' || !grant.listing || conn.config['list_'+grant.root]!==true) continue
      try {
        const dir=approvedFolder(policy,dataDir,plugin,source,grants,user,conn.config,grant.root,'list')
        let writable=false
        if (conn.config['create_'+grant.root]===true) {
          try {writable=approvedFolder(policy,dataDir,plugin,source,grants,user,conn.config,grant.root,'clientCreate')===dir}
          catch { /* Retain approved read access only. */ }
        }
        let directoryId:string|undefined
        if (writable && conn.config['modify_'+grant.root]===true) {
          try {
            approvedFolder(policy,dataDir,plugin,source,grants,user,conn.config,grant.root,'clientModify')
            directoryId=policy.folders.find(f=>f.plugin===plugin && f.source===source && f.user===user &&
              f.root===grant.root && f.alias===conn.config['folder_'+grant.root])?.directoryId
          } catch { /* No destructive access. */ }
        }
        result.set(grant.root,{dir,writable,directoryId})
      } catch { /* Missing or invalid policy removes the root. */ }
    }
    return result
  }
  function check(conn:Connection,name:string,input:Record<string,unknown>) {
    const allowed=roots(conn)
    if ((name===replace || name===remove) && !allowed.get(String(input.rootId))?.directoryId) throw forbidden('Modification denied')
    if (name===create && !allowed.get(String(input.rootId))?.writable) throw forbidden('Creation denied')
    if (!allowed.size || (name!==names[0] && (!allowed.has(String(input.rootId)) ||
        !Array.isArray(input.path) || (name===names[1]?input.path.length!==0:
          input.path.length!==1 || !fileName.safeParse(input.path[0]).success)))) throw forbidden('Folder denied')
    return allowed
  }
  const operations:Record<string,ContractOperation>={}
  for (const name of withModify) {
    const op=legacyOperation(name)!.operation
    operations[name]={
      category:'filesystem',readOnly:op.effect==='read',inputSchema:op.inputSchema,outputSchema:op.outputSchema,
      authorize(input,ctx){check(ctx.connection,name,input)},
      async invoke(input,ctx) {
        if (!ctx.checkAccess) throw forbidden('Missing access check')
        await ctx.checkAccess()
        ctx.signal.throwIfAborted()
        const allowed=check(ctx.connection,name,input)
        if (name===names[0]) return {items:[...allowed].map(([rootId,{writable,directoryId}])=>({
          rootId,name:rootId,mode:writable?'read-write':'read-only',operations:directoryId?withModify:writable?withCreate:names,capabilities,
          limits:{inlineBytes:limit,chunkBytes:limit,maxObjectBytes:String(limit)},
        })),coverage:{complete:true}}
        const {dir,directoryId}=allowed.get(String(input.rootId))!
        if (name===names[1]) return list(dir,input)
        const file=(input.path as string[])[0]
        if (name===replace || name===remove) {
          if (!directoryId || !ctx.idempotencyKey) throw forbidden('Missing write intent')
          return modifyFile(dir,directoryId,file,name===replace ? String(input.data) : undefined)
        }
        if (name===create) {
          if (!ctx.idempotencyKey) throw forbidden('Missing write intent')
          return createFile(dir,file,String(input.data))
        }
        const item=entry(dir,file)
        if (!item) reject('not_found')
        return name===names[2]?item:content(dir,file,input)
      },
    }
  }
  return {version:1,operations,available:conn=>{
    const allowed=roots(conn)
    if (!allowed.size) return []
    if ([...allowed.values()].some(root=>root.directoryId)) return [...withModify]
    return [...allowed.values()].some(root=>root.writable)?[...withCreate]:[...names]
  }}
}
