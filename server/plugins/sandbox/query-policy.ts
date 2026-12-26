import { z } from 'zod'

const key=z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
  .refine(k=>!['constructor','prototype'].includes(k))
const literal=z.union([z.string().max(512),z.number().int().safe(),z.boolean()])
const plain=z.string().max(256).regex(/^[^\x00-\x1f]*$/)
const shape=z.record(key,z.union([literal,
  z.strictObject({text:z.number().int().min(1).max(2048)}),
  z.strictObject({digits:z.literal(true),prefix:plain.optional(),suffix:plain.optional()}),
])).refine(fields=>Object.keys(fields).length<=24 && Object.values(fields).some(v=>typeof v!=='object'))
export const queryBody=shape
export type QueryFields=z.output<typeof shape>
export const sessionQuery=z.strictObject({
  cookies:z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)).min(1).max(12)
    .refine(items=>new Set(items).size===items.length),
  path:z.string().max(1024).regex(/^\/[a-zA-Z0-9_./~-]+$/).refine(path=>!path.includes('//') &&
    !path.split('/').some(segment=>segment==='.'||segment==='..')),
  probe:z.record(key,literal),result:key,
})
export type BrowserQuery=z.output<typeof sessionQuery>

export function matchesQuery(fields:QueryFields,body:unknown) {
  if (!body || typeof body!=='object' || Array.isArray(body) ||
      Object.keys(body).length!==Object.keys(fields).length) return false
  return Object.entries(fields).every(([name,required])=>{
    if (!Object.hasOwn(body,name)) return false
    const value=(body as Record<string,unknown>)[name]
    if (typeof required!=='object') return value===required
    if (typeof value!=='string' || /[\x00-\x1f]/.test(value)) return false
    if ('text' in required) return value.length<=required.text
    const {prefix='',suffix=''}=required
    return value.startsWith(prefix) && value.endsWith(suffix) &&
      /^[0-9]{1,32}$/.test(value.slice(prefix.length,value.length-suffix.length))
  })
}
