import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import { forbidden } from '../../http.ts'
import type { AuthenticationPage } from '../api.ts'
import { operationPolicy,type BrowserOperation } from './operation-policy.ts'

type Projection=NonNullable<BrowserOperation['projection']>
const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex')
const identifier=z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/)
const unavailable=()=>forbidden('Page projection unavailable')
export function projectionKey(origin:string,policy:BrowserOperation) {
  return digest(JSON.stringify([origin,operationPolicy.parse(policy)]))
}

// The administrator provisions these files independently of the plugin.
// A manifest can pin reviewed bytes but cannot supply new code to the page.
export function projectionFiles(root:string,origin:string,policy:BrowserOperation,id:string) {
  const grant=policy.projection
  if (!grant) throw unavailable()
  identifier.parse(id)
  const directory=join(root,'isolated-private')
  const base=join(directory,'projection-'+projectionKey(origin,policy))
  if (!lstatSync(directory).isDirectory() || !lstatSync(base).isDirectory()) throw unavailable()
  const file=(hash:string,max:number)=>{
    const path=join(base,hash+'.js')
    const stat=lstatSync(path)
    if (!stat.isFile() || stat.nlink!==1 || stat.size>max) throw unavailable()
    const bytes=readFileSync(path)
    if (digest(bytes)!==hash) throw unavailable()
    return bytes
  }
  const url=new URL(policy.page,origin)
  for(const [key,value] of Object.entries(grant.query))url.searchParams.set(key,value==='{id}'?id:value)
  const assets=new Map(grant.assets.map(({path,sha256})=>[origin+path,file(sha256,2*1024*1024)]))
  return {url,id,assets,source:new TextDecoder('utf-8',{fatal:true}).decode(file(grant.sha256,64*1024))}
}

const data=z.strictObject({values:z.record(identifier.refine(k=>!['__proto__','constructor','prototype'].includes(k)),z.union([z.string().max(20000),z.array(z.string().max(512)).max(128)]))})
export function projectionCall(grant:Projection,request:{url:string;method:string;body?:string}) {
  const {url,method,body}=request
  const prefix='/.projection/'+grant.name+'/'
  if (!url.startsWith(prefix)) throw unavailable()
  const id=identifier.parse(url.slice(prefix.length))
  if (method==='GET' && body===undefined) return {id,stage:'read' as const}
  if (method!=='POST' || !body || Buffer.byteLength(body)>65536) throw unavailable()
  const input=JSON.parse(body)
  if (input?.values && Object.hasOwn(input.values,'__proto__')) throw unavailable()
  return {id,stage:'build' as const,values:data.parse(input).values}
}

export async function project(page:AuthenticationPage,files:ReturnType<typeof projectionFiles>,check:(value:string)=>void,
  signal:AbortSignal,stage:'read'|'build'|'confirm',payload?:unknown) {
  signal.throwIfAborted()
  const args=JSON.stringify({stage,id:files.id,origin:files.url.origin,payload})
  const expression=`(async()=>{
    if(location.href!==${JSON.stringify(files.url.href)})return null
    const result=await (${files.source}\n)(JSON.parse(${JSON.stringify(args)}))
    const json=JSON.stringify(result)
    return json && json.length<=196608?json:null
  })()`
  const result=await page.call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})
  signal.throwIfAborted()
  const text=result.result?.value
  if (result.exceptionDetails || typeof text!=='string' || Buffer.byteLength(text)>196608) throw unavailable()
  const value=JSON.parse(text)
  if (!value || typeof value!=='object' || Array.isArray(value)) throw unavailable()
  if (stage==='confirm') return {confirmed:value.confirmed===true}
  check(JSON.stringify(value))
  return value
}

export const projectedForms=z.strictObject({
  value:z.record(z.string(),z.unknown()),
  forms:z.array(z.strictObject({path:z.string().max(1024),body:z.string().min(1).max(192*1024)})).min(1).max(8),
})
