import { z } from 'zod'
import { forbidden } from '../../http.ts'
import { limitedText } from '../../public-network.ts'
import { approvedRequest } from './network.ts'
import type { Grant } from './permissions.ts'

import { matchesQuery, type BrowserQuery } from './query-policy.ts'
type Rule=Extract<Grant,{type:'network.http'}>['rules'][number]

export function queryCookie(policy:BrowserQuery,values:unknown) {
  const valid=z.array(z.string().regex(/^[\x21-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4096}$/)).length(policy.cookies.length).parse(values)
  return valid.map((value,i)=>policy.cookies[i]+'='+value).join('; ')
}

// A positive probe establishes that the session can query a collection. It
// never establishes a person's identity or creates a reusable account.
async function query(origin:string,policy:BrowserQuery,values:string[],rule:Rule,body:unknown,signal:AbortSignal,send:typeof approvedRequest) {
  const response=await send([{type:'network.http',rules:[rule]}],origin+policy.path,signal,'POST',JSON.stringify(body),
    queryCookie(policy,values),undefined,false,undefined,undefined,{'content-type':'application/json; charset=utf-8'},true)
  if (!response.ok || response.redirected) {
    await response.body?.cancel()
    if (response.status>=400) return new Response(null,{status:response.status})
    throw forbidden('Browser lookup rejected')
  }
  const envelope=JSON.parse(await limitedText(response,192*1024))
  signal.throwIfAborted()
  if (!envelope || !Object.hasOwn(envelope,policy.result)) throw forbidden('Missing lookup results')
  const result=envelope[policy.result]
  const records=typeof result==='string'?JSON.parse(result):result
  if (!records || typeof records!=='object' || Array.isArray(records) ||
      Object.entries(records).some(([k,v])=>typeof v!=='string' || values.some(s=>k.includes(s)||v.includes(s))))
    throw forbidden('Invalid lookup results')
  return Response.json({[policy.result]:records})
}

export async function checkQuery(origin:string,policy:BrowserQuery,values:string[],signal:AbortSignal,send=approvedRequest) {
  const rule:Rule={origin,path:policy.path,methods:['POST'],local:false,query:[]}
  const response=await query(origin,policy,values,rule,policy.probe,signal,send)
  await response.body?.cancel()
  if (!response.ok) throw forbidden('Browser lookup failed')
}

const message=z.strictObject({type:z.literal('request'),url:z.string().max(1024),method:z.literal('POST'),body:z.string().max(16384)})
export function queryWorker(origin:string,policy:BrowserQuery,values:string[],expires:number|undefined,
  grants:Grant[],incoming:string,send=approvedRequest) {
  const rules=grants.flatMap(g=>g.type==='network.http'?g.rules:[]).filter(rule=>
    rule.origin===origin && rule.queryBody && rule.path===policy.path && rule.incoming?.some(m=>m===incoming))
  if (!rules.length) throw forbidden('No approved browser lookup')
  const count=new Map<Rule,number>()
  return async(input:unknown,signal:AbortSignal)=>{
    signal.throwIfAborted()
    const {url,body}=message.parse(input)
    if (url!==policy.path || (expires!==undefined && expires<=Date.now())) throw forbidden('Browser lookup unavailable')
    const data=JSON.parse(body)
    const matching=rules.filter(r=>matchesQuery(r.queryBody!,data))
    if (matching.length!==1) throw forbidden('Unapproved lookup fields')
    const [rule]=matching
    const n=count.get(rule)??0
    if (n>=(rule.maxPosts??1)) throw forbidden('Lookup limit exceeded')
    count.set(rule,n+1)
    return query(origin,policy,values,rule,data,signal,send)
  }
}
