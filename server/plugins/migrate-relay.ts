import {join} from 'node:path'
import {readFileSync,lstatSync} from 'node:fs'
import {z} from 'zod'
import {config} from '../config.ts'
import {storageFor} from './sandbox/storage.ts'

const key=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/).refine(k=>!['constructor','prototype'].includes(k))
export const profileTransition=z.strictObject({
  envelope:key,profile:key,directory:z.string().regex(/^[a-zA-Z0-9_-]{1,63}$/),
  file:z.string().regex(/^[a-zA-Z0-9_-]{1,64}\.json$/),
})
// Only an explicit offline transition can seed storage. The worker never
// receives a host path or chooses which old account to read.
export function profileSnapshot(pin:z.infer<typeof profileTransition>,id:string,credentials:any) {
  const profile=z.uuid().parse(credentials[pin.profile])
  let parent=config.dataDir
  for(const name of ['plugin-data',id,pin.directory,profile]) {
    parent=join(parent,name)
    const stat=lstatSync(parent,{throwIfNoEntry:false})
    if(!stat) return
    if(!stat.isDirectory()) throw Error('Invalid profile')
  }
  const path=join(parent,pin.file)
  const stat=lstatSync(path,{throwIfNoEntry:false})
  if(!stat) return
  if(!stat.isFile() || stat.nlink!==1 || stat.size>1536*1024) throw Error('Invalid profile data')
  const data=readFileSync(path)
  z.record(z.string(),z.unknown()).parse(JSON.parse(data.toString()))
  return data.toString('base64')
}
export function copyProfile(snapshot:string,identity:string,user:string,connection:string) {
  const values=snapshot.match(/.{1,40960}/g)!
  const commands=[{op:'set',key:'snapshot',value:String(values.length)},...values.map((value,i)=>({op:'set',key:'snapshot/'+i,value}))]
  if(!storageFor(config.dataDir,identity,user,connection,true)({type:'storage',op:'batch',area:'persistent',commands}))
    throw Error('Existing profile storage')
}
