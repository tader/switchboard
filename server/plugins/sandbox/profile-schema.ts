import {z} from 'zod'

const key=z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
const label=z.string().min(1).max(128)
const path=z.string().max(512).regex(/^\/[a-zA-Z0-9._~/-]+$/)
  .refine(s=>!s.includes('//') && !s.split('/').some(v=>v==='.'||v==='..'))
const endpoint=z.string().max(1024).refine(raw=>{
  const url=URL.parse(raw)
  return url?.protocol==='https:' && url.origin+url.pathname===raw && path.safeParse(url.pathname).success
})
const login=z.strictObject({
  authorizeUrl:endpoint,tokenUrl:endpoint,revokeUrl:endpoint.optional(),
  basic:z.literal(true).optional(),publicClient:z.literal(true).optional(),pkce:z.literal(false).optional(),
  scopes:z.array(z.string().regex(/^[a-zA-Z0-9._:/-]{1,128}$/)).max(128),
  audience:z.string().regex(/^[a-zA-Z0-9.-]{1,128}$/).optional(),consent:z.literal(true).optional(),
}).refine(o=>o.authorizeUrl!==o.tokenUrl && new URL(o.authorizeUrl).origin===new URL(o.tokenUrl).origin &&
  (!o.revokeUrl||new URL(o.revokeUrl).origin===new URL(o.tokenUrl).origin) && !(o.basic && o.publicClient))
const check=z.strictObject({
  path,query:z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/),z.string().max(128)).optional(),
  optional:z.literal(true).optional(),
})
const word=z.string().regex(/^[a-z][a-z0-9_]{0,62}$/)
const socket=z.strictObject({
  path,field:word,greeting:word,reply:word,token:word,accepted:word,rejected:word,
  proxy:z.literal(true).optional(),
})
export const profileSchema=z.strictObject({
  service:key,name:label,id:key,label,description:z.string().max(512).optional(),
  auth:z.enum(['basic','bearer','oauth']),login:login.optional(),
  site:z.enum(['url','site']).optional(),subdomain:z.literal(true).optional(),
  chooseSite:z.literal(true).optional(),accountLabel:z.literal(true).optional(),
  checks:z.array(check).min(1).max(4),
  reference:z.strictObject({url:endpoint,base:path.optional(),augment:z.literal(true).optional()}).optional(),
  socket:socket.optional(),
  preview:z.strictObject({path,field:key,limit:z.number().int().min(1).max(256)}).optional(),
}).refine(p=>(p.auth==='oauth')===!!p.login && (!p.subdomain||!!p.site) &&
  (!p.preview || !p.site) && (!p.chooseSite||(!p.site && !!p.login)) && (!p.socket || (p.site && p.auth!=='basic')) &&
  (!p.site || !p.login || (p.login.publicClient && new URL(p.login.tokenUrl).origin==='https://tenant.invalid')))
export type Profile=z.infer<typeof profileSchema>
