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
export function workerNetwork(grants:Grant[], send=approvedRequest) {
  const rules=grants.flatMap(g=>g.type==='network.http'?g.rules.filter(r=>r.handler==='request'):[])
  if (!rules.length) return
  const sent=new Set<string>()
  return async (message:unknown,signal:AbortSignal)=>{
    const {url,method,body,headers}=request.parse(message)
    const matching=rules.filter(rule=>matchesHttp([{type:'network.http',rules:[rule]}],url,method,false) &&
      Object.keys(headers).every(name=>rule.headers?.includes(name)))
    if (matching.length!==1 || url.includes('?')) throw forbidden('Worker destination denied')
    const [rule]=matching
    if (method==='GET') {
      if (body!==undefined) throw forbidden('Unexpected body')
    } else {
      const key=rule.origin+rule.path
      if (sent.has(key) || !body) throw forbidden('Write denied')
      if (!rule.form) JSON.parse(body)
      sent.add(key)
    }
    const payload=body && rule.form ? new URLSearchParams(body) : body
    return send([{type:'network.http',rules:[rule]}],url,signal,method,payload,
      undefined,undefined,false,undefined,undefined,
      {...headers,...(body && !rule.form ? {'content-type':'application/json'}:{})})
  }
}
