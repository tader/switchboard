import type { linkedSession } from './session-link.ts'
import { z } from 'zod'
import { forbidden } from '../../http.ts'
import { approvedRequest } from './network.ts'
import { matchesHttp, type Grant } from './permissions.ts'

const request=z.strictObject({
  type:z.literal('request'), method:z.enum(['GET','POST']),
  url:z.string().max(4096), body:z.string().optional(),
  headers:z.record(z.string(),z.string().max(16384).regex(/^[\x20-\x7e]*$/)).default({}),
})

// The host selects one complete rule. Never combine header permissions across
// destinations or use broad transport grants to satisfy a worker request.
export function workerNetwork(grants:Grant[], send=approvedRequest, incoming='GET', linked?:ReturnType<typeof linkedSession>) {
  const rules=grants.flatMap(g=>g.type==='network.http'?g.rules.filter(r=>r.handler==='request' && !r.shareWith && (r.incoming??['GET']).some(m=>m===incoming)):[])
  if (!rules.length) return
  const scoped=rules.some(r=>r.sessionFrom)
  // Page reads may prepare a write. They cannot authorize a mutation by themselves.
  if (scoped && incoming!=='GET' && !rules.some(r=>r.methods.includes('POST'))) return
  if (scoped && (!linked?.worker || rules.some(r=>!linked.worker!.routes.some(approved=>JSON.stringify(approved)===JSON.stringify(r)))))
    throw forbidden('Unapproved linked routes')
  const session=scoped ? linked : undefined
  const sent=new Map<string,number>()
  let posts=0
  let referer:string|undefined
  return async (message:unknown,signal:AbortSignal)=>{
    const {url:raw,method,body,headers}=request.parse(message)
    if (session && (!raw.startsWith('/') || raw.startsWith('//'))) throw forbidden('Use a relative session path')
    let url=session ? session.worker!.origin+raw : raw
    for (let hop=0;;hop++) {
      const matching=rules.filter(rule=>matchesHttp([{type:'network.http',rules:[rule]}],url,method,false) &&
        Object.keys(headers).every(name=>rule.headers?.includes(name)))
      if (matching.length!==1 || (url.includes('?') && !new URL(url).searchParams.size)) throw forbidden('Worker destination denied')
      const [rule]=matching
      if (method==='GET') {
        if (body!==undefined) throw forbidden('Unexpected body')
      } else {
        const key=rule.origin+rule.path
        const count=sent.get(key)??0
        if (count>=(rule.maxPosts??1) || !body || (session && ++posts>100)) throw forbidden('Write denied')
        if (!rule.form) JSON.parse(body)
        sent.set(key,count+1)
      }
      const payload=body && rule.form ? new URLSearchParams(body) : body
      const extra={...headers,...(body && !rule.form ? {'content-type':'application/json'}:{})}
      if (session) {
        await session.beforeSend()
        if (method==='POST') Object.assign(extra,{origin:rule.origin,...(referer?{referer}:{})})
      }
      const response=await send([{type:'network.http',rules:[rule]}],url,signal,method,
        session && payload instanceof URLSearchParams ? payload.toString() : payload,
        session?.cookie,undefined,false,undefined,session?.beforeSend,
        {...extra,...(session && rule.form && body ? {'content-type':'application/x-www-form-urlencoded'}:{})},!!rule.incoming)
      if (session && method==='GET' && [301,302,303,307,308].includes(response.status)) {
        await response.body?.cancel()
        const location=response.headers.get('location')
        const next=location && URL.parse(location,url)
        if (!next || next.origin!==rule.origin || hop>=4) throw forbidden('Redirect denied')
        url=next.href
        continue
      }
      if (session && method==='GET' && response.ok) referer=url
      if (rule.incoming && !response.ok) {
        await response.body?.cancel()
        if (response.status < 400 || response.status > 599) throw forbidden('Redirect denied')
        // Return the status only. Error bodies may echo submitted secrets.
        return new Response(null,{status:response.status})
      }
      return response
    }
  }
}
