import { z } from 'zod'

// Operations get a separate, temporary browser. A declaration contains data
// paths only, never expressions, selectors, request code or profile paths.
const key=z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/)
  .refine(value=>!['__proto__','prototype','constructor'].includes(value))
const field=z.string().max(256).refine(value=>value.split('.').length<=8 &&
  value.split('.').every(part=>key.safeParse(part).success))
const fields=z.array(field).min(1).max(8)
const exact=z.string().max(1024).regex(/^\/[a-zA-Z0-9._~/-]*$/)
  .refine(path=>!path.includes('//') && !path.split('/').some(part=>part==='.'||part==='..'))
const checkPath=z.string().max(2048).refine(raw=>{
  const [path]=raw.split('?')
  const parsed=URL.parse(raw,'https://example.invalid')
  if (!parsed || parsed.origin!=='https://example.invalid' || parsed.hash ||
      !exact.safeParse(path.replace('{subject}','id')).success ||
      !path.split('/').includes('{subject}') || parsed.search.includes('{')) return false
  const keys=[...parsed.searchParams.keys()]
  return keys.length<=16 && new Set(keys).size===keys.length &&
    keys.every(k=>/^[A-Za-z0-9_.-]{1,80}$/.test(k) && k.toLowerCase()!=='_method') &&
    path+parsed.search===raw
})
const names=z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)).min(1).max(24)
  .refine(names=>new Set(names).size===names.length)
const digest=z.string().regex(/^[a-f0-9]{64}$/)
const projection=z.strictObject({
  name:z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  sha256:digest,
  query:z.record(key,z.string().regex(/^(?:[a-zA-Z0-9_-]{1,128}|\{id\})$/))
    .refine(fields=>Object.keys(fields).length<=8 && Object.keys(fields).every(k=>k.toLowerCase()!=='_method') &&
      Object.values(fields).filter(v=>v==='{id}').length===1),
  assets:z.array(z.strictObject({path:exact,sha256:digest})).max(12)
    .refine(items=>new Set(items.map(item=>item.path)).size===items.length),
})
export const operationPolicy=z.strictObject({
  projection:projection.optional(),
  page:exact, cookies:names, localStorage:names.optional(),
  subject:fields,
  identity:z.strictObject({
    path:checkPath, id:field, label:fields, reject:z.strictObject({field,value:z.string().min(1).max(128)}).optional(),
  }),
  headers:z.array(z.strictObject({
    name:z.string().regex(/^x-[a-z0-9-]{1,60}$/)
      .refine(h=>!/^x-(?:forwarded|http|method|original|rewrite|real-ip|switchboard|hub|proxy|host)/.test(h)),
    fields,path:exact.optional(),
  })).max(8).refine(items=>new Set(items.map(item=>item.name)).size===items.length),
})
export type BrowserOperation=z.output<typeof operationPolicy>

export const viaBrowser=z.strictObject({
  projectForm:z.literal(true).optional(),
  incomingPath:z.string().max(1024).refine(path=>exact.safeParse(path.replace('{uuid}','id')).success &&
    (!path.includes('{') || path.split('/').includes('{uuid}'))).optional(),
  singleItem:z.strictObject({key,value:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)}).optional(),
})
