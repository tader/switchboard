import {z} from 'zod'

export const adapterKey=z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,62}$/)
  .refine(key=>!['prototype','constructor','adapterBinding','adapterOrigin','adapterFeatures'].includes(key))
const keys=z.array(adapterKey).max(64).refine(items=>new Set(items).size===items.length)
const field=z.strictObject({
  key:adapterKey,label:z.string().min(1).max(128),description:z.string().max(512).optional(),
  type:z.enum(['text','secret','select']).optional(),required:z.boolean().optional(),advanced:z.boolean().optional(),
  default:z.string().max(64).optional(),
  options:z.array(z.strictObject({value:z.string().max(64),label:z.string().max(128)})).max(32).optional(),
}).refine(f=>f.type!=='secret'||f.default===undefined)
const header=z.string().max(64).regex(/^(?:accept|authorization|cookie|[a-z][a-z0-9]*id|x-[a-z0-9-]+)$/)
  .refine(h=>!/^x-(?:forwarded|http|method|original|rewrite|real-ip|switchboard|hub|proxy|host)/.test(h))
const endpoint=z.string().max(1024).refine(raw=>{
  const url=URL.parse(raw)
  return url?.protocol==='https:' && url.origin+url.pathname===raw &&
    /^\/[A-Za-z0-9._~/-]*$/.test(url.pathname) && !url.pathname.includes('//')
})
const route=z.strictObject({
  url:endpoint,methods:z.array(z.enum(['GET','POST','PUT'])).min(1).max(3),
  query:z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/).refine(name=>name.toLowerCase()!=='_method')).max(32).optional(),
  headers:z.array(z.union([header,z.literal('origin')])).max(16).optional(),
  form:z.literal(true).optional(),cookies:z.literal(true).optional(),location:z.literal(true).optional(),
})
export const adapterSchema=z.strictObject({
  base:z.string().max(512).regex(/^\/(?:[A-Za-z0-9_~-]+\/)*$/),
  tenant:adapterKey.optional(),
  headers:z.array(header).min(1).max(16),
  credentials:keys,config:keys,
  requests:z.array(route).min(1).max(32),
  oauth:z.strictObject({authorizeUrl:endpoint,tokenUrl:endpoint}).optional(),
  methods:z.array(z.strictObject({
    id:adapterKey,name:z.string().min(1).max(128),description:z.string().max(512).optional(),
    fields:z.array(field).max(32),redirect:z.literal(true).optional(),
  }).refine(method=>new Set(method.fields.map(f=>f.key)).size===method.fields.length &&
    (!method.redirect || method.fields.every(f=>f.type!=='secret')))).min(1).max(16),
}).refine(a=>a.credentials.length>0 && new Set(a.methods.map(m=>m.id)).size===a.methods.length &&
  new Set(a.requests.map(r=>r.url)).size===a.requests.length &&
  (!a.oauth || (!a.tenant && a.requests.some(r=>r.url===a.oauth?.tokenUrl && r.form &&
    r.methods.length===1 && r.methods[0]==='POST' && !r.query?.length && !r.cookies && !r.location))) &&
  a.methods.every(m=>(!m.redirect || a.oauth) && (!a.tenant || m.fields.some(f=>f.key===a.tenant && f.type==='text' && f.required)) &&
    m.fields.every(f=>f.type!=='secret'||!a.config.includes(f.key))))
export type AuthAdapter=z.infer<typeof adapterSchema>
