// Trusted host process. The kernel pins the working directory across renames.
// Only relative single-component names are used after checking its identity.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'

const { directoryId, name, data, expected } = JSON.parse(readFileSync(0,'utf8'))
const stat = statSync('.',{bigint:true})
if (process.platform==='win32' || directoryId!==stat.dev+':'+stat.ino ||
    stat.uid!==BigInt(process.getuid()) || (stat.mode & 0o077n)!==0n ||
    typeof name!=='string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,179}$/.test(name)) process.exit(2)

const matches = s => s.isFile() && s.nlink===1n && s.size<=49152n &&
  [s.dev,s.ino,s.size,s.mtimeNs].join(':')===expected
if (!matches(lstatSync(name,{bigint:true}))) process.exit(2)
const fd=openSync(name,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
if (!matches(fstatSync(fd,{bigint:true}))) process.exit(2)
const saved='.previous-'+randomUUID()
const staged='.pending-'+randomUUID()
let pending=false
try {
  if (data!==undefined) {
    const bytes=Buffer.from(data,'base64')
    if (bytes.length>49152) throw Error()
    writeFileSync(staged,bytes,{flag:'wx',mode:0o600,flush:true})
    pending=true
  }
  // Take the name out of circulation before checking what actually moved.
  // Never clobber a concurrent creator. Preserve the old file on conflict.
  renameSync(name,saved)
  try {
    if (!matches(lstatSync(saved,{bigint:true})) || !matches(fstatSync(fd,{bigint:true}))) throw Error()
    if (pending) linkSync(staged,name)
  } catch (error) {
    linkSync(saved,name)
    unlinkSync(saved)
    throw error
  }
  unlinkSync(saved)
} finally {
  closeSync(fd)
  if (pending) unlinkSync(staged)
}
