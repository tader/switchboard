import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { publicOAuthFetch } from '../../public-network.ts'

type Release = {repository:string; tag:string; asset:string; sha256:string}
const part = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,180}$/
const limit = 256*1024*1024
export function cachedProgram(root:string,sha256:string) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('Invalid digest')
  return join(root,'isolated-cache','program-'+sha256)
}

// Downloads are initiated by the host administrator, never by plugin code.
export async function provision(root:string, entry:Release, signal:AbortSignal, request=publicOAuthFetch) {
  const segments=entry.repository.split('/')
  if (segments.length!==2 || ![...segments,entry.tag,entry.asset].every(value=>part.test(value))) throw Error('Invalid release coordinate')
  const file=cachedProgram(root,entry.sha256)
  const dir=join(root,'isolated-cache')
  await mkdir(dir,{recursive:true,mode:0o700})
  if (!(await lstat(dir)).isDirectory()) throw Error('Invalid cache directory')
  const temp=file+'.'+randomUUID()
  let url=new URL('https://github.com/'+entry.repository+'/releases/download/'+entry.tag+'/'+entry.asset)
  for (let hop=0;hop<4;hop++) {
    signal.throwIfAborted()
    const response=await request(url,{redirect:'manual'},signal)
    if ([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel()
      const next=URL.parse(response.headers.get('location')??'')
      if (!next || next.protocol!=='https:' || next.username || next.password || next.port ||
        !['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(next.hostname)) throw Error('Unapproved program redirect')
      url=next
      continue
    }
    if (response.status!==200 || !response.body || response.redirected || Number(response.headers.get('content-length'))>limit) {
      await response.body?.cancel()
      throw Error('Invalid program response')
    }
    const hash=createHash('sha256')
    let length=0
    try {
      await pipeline(response.body,async function* (chunks) {
        for await (const chunk of chunks) {
          length+=chunk.byteLength
          if (length>limit) throw Error('Program too large')
          hash.update(chunk)
          yield chunk
        }
      },createWriteStream(temp,{flags:'wx',mode:0o600}),{signal})
      if (!length || hash.digest('hex')!==entry.sha256) throw Error('Program digest mismatch')
      signal.throwIfAborted()
      await rename(temp,file)
      return
    } finally { await rm(temp,{force:true}) }
  }
  throw Error('Too many program redirects')
}
