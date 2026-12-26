import {z} from 'zod'
const key=z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
const field=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/).refine(k=>!['constructor','prototype'].includes(k))
const lookup=z.array(field).min(1).max(4)
const origin=z.string().max(512).refine(raw=>raw.startsWith('https://')&&URL.parse(raw)?.origin===raw)
const path=z.string().max(1024).refine(s=>s.startsWith('/')&&s.replace(/\/$/,'').split('/').slice(1).every(p=>
  !!p && p!=='.' && p!=='..' && /^(?:[a-zA-Z0-9._~-]+|\{(?:id|zone|self)\})$/.test(p)))
const param=z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/).refine(k=>!/^(_method|httpmethod)$/i.test(k))
const method=z.enum(['GET','POST','PUT','PATCH','DELETE'])
const invoke=z.strictObject({path,method})
const local=z.array(invoke).min(1).max(32)
export const relayPolicy=z.strictObject({
  client:z.string().regex(/^[a-zA-Z0-9._~-]{1,128}$/),
  write:key,
  readPost:z.array(path).max(8),
  exchange:z.strictObject({
    origin,path,audience:key,header:z.string().regex(/^[a-z0-9]+-[a-z0-9-]+$/).max(64)
      .refine(h=>!/(^content|^transfer|^accept|^sec-|^if-|encoding|length|connection|expect|upgrade|auth(?!z)|forward|method|origin|cookie|proxy|host|token|key|secret)/.test(h)),
    value:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    result:lookup,lifetime:lookup,subject:field,subjectPrefix:z.string().regex(/^[a-zA-Z0-9:_-]{0,40}$/),
    zone:field,server:lookup,domain:z.string().max(128).regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+){2,}$/),
    credential:z.enum(['authentication','authorization']),prefix:z.string().max(32).regex(/^[a-zA-Z0-9_-]+[= ]$/),
  }),
  routes:z.array(invoke.extend({
    origin:origin.optional(),audience:key.optional(),readPost:z.literal(true).optional(),
    query:z.array(param).max(32).optional(),fixed:z.record(param,z.string().max(128)).optional(),
    when:z.array(path).min(1).max(16).optional(),selfPrefix:z.string().regex(/^[a-zA-Z0-9:_-]{1,40}$/).optional(),invoke:local.optional(),
  }).refine(r=>!!r.origin===!!r.audience && (!r.readPost||r.method==='POST') &&
    ((r.method==='GET'||r.readPost)?!r.invoke:!!r.invoke&&r.invoke.every(i=>i.method!=='GET')))).min(1).max(64),
})
export type Relay=z.infer<typeof relayPolicy>
