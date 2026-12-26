import {z} from 'zod'

const key=z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
const field=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*){0,4}$/)
  .refine(s=>!s.split('.').some(k=>['constructor','prototype'].includes(k)))
const route=z.strictObject({
  origin:z.string().max(512).refine(raw=>raw.startsWith('https://') && URL.parse(raw)?.origin===raw),
  path:z.string().max(1024).refine(value=>value.startsWith('/') && value.slice(1).split('/').every(
    part=>part==='{id}' || (/^[a-zA-Z0-9._~():$-]+$/.test(part) && !['.','..'].includes(part)))),
  methods:z.array(z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE'])).min(1).max(6),
  headers:z.array(z.enum(['accept','content-type','if-match','if-none-match','prefer','idempotency-key'])).max(6).optional(),
  fixed:z.record(z.string().regex(/^[a-zA-Z0-9$._-]{1,96}$/).refine(k=>!/^(_method|\$httpmethod)$/i.test(k)),z.string().max(512)).optional(),
  query:z.array(z.string().regex(/^[a-zA-Z0-9$._-]{1,96}$/).refine(k=>!/^(_method|\$httpmethod)$/i.test(k))).max(64).optional(),
})
export const apiContractsSchema=z.strictObject({
  storage:z.literal(true).optional(),
  operations:z.array(z.strictObject({
    extended:z.literal(true).optional(),name:key,access:z.array(key).min(1).max(32),routes:z.array(route).min(1).max(64),
    omit:z.array(z.strictObject({backend:key,fields:z.array(field).min(1).max(32)})).max(16).optional(),
  })).min(1).max(128).refine(items=>new Set(items.map(item=>item.name)).size===items.length),
})
export type ApiContracts=z.infer<typeof apiContractsSchema>
