import {z} from 'zod'

const field=z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/).refine(k=>k!=='constructor' && k!=='prototype')
const header=z.string().regex(/^x-[a-z0-9-]{1,60}$/)
  .refine(h=>!/^x-(?:forwarded|http|method|original|rewrite|real-ip|switchboard|hub|proxy|host)/.test(h))
const path=z.string().max(512).regex(/^\/[a-zA-Z0-9._~/-]+$/)
  .refine(s=>!s.includes('//') && !s.split('/').some(v=>v==='.'||v==='..'))
const endpoint=z.string().max(1024).refine(raw=>{
  const url=URL.parse(raw)
  return url?.protocol==='https:' && url.origin+url.pathname===raw && path.safeParse(url.pathname).success
})
const route=z.strictObject({path,query:z.record(field,z.string().max(128)).optional()})
const parameter=z.string().regex(/^[A-Za-z][A-Za-z0-9._[\]-]{0,80}$/)
const redirect=z.strictObject({client:parameter,code:parameter,callback:parameter,product:parameter})
  .refine(fields=>new Set(Object.values(fields)).size===4)
const label=z.string().min(1).max(128)
const method=z.strictObject({id:field,label})
export const pairingSchema=z.strictObject({
  account:path,publicFields:z.array(field).min(1).max(16).refine(keys=>keys.every(k=>!/token|pass|key|secret|credential|cookie|session|auth|pin|code/i.test(k))),registry:route,probe:path,reference:endpoint,
  device:method.extend({start:route,verification:endpoint}),
  browser:method.extend({start:route,authorize:endpoint,redirect}),
  manual:method,poll:path,
  tokenHeader:header,clientHeader:header,productHeader:header,
  response:z.strictObject({id:field,code:field,expires:field,token:field}),
  resources:z.strictObject({token:field,connections:field,url:field,name:field,kind:field,owned:field,relay:field,local:field}),
  suffixes:z.array(z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/).max(128)).max(8),
}).refine(p=>new Set([p.device.id,p.browser.id,p.manual.id]).size===3 &&
  new Set([p.tokenHeader,p.clientHeader,p.productHeader]).size===3 &&
  new Set([p.response.id,p.response.code,p.response.expires,p.response.token]).size===4 &&
  new Set(Object.values(p.resources)).size===Object.keys(p.resources).length)
export type Pairing=z.infer<typeof pairingSchema>
