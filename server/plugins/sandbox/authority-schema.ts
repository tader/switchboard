import {z} from 'zod'
const key=z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
const id=z.string().regex(/^[a-z][a-z0-9._-]{0,95}$/)
const path=z.string().max(512).regex(/^\/[a-zA-Z0-9_-][a-zA-Z0-9._/-]*$/).refine(p=>new URL(p,'https://example.invalid').pathname===p && !p.includes('//'))
const scope=z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/)
const routes=z.array(path).min(1).max(64)
const client=z.strictObject({
  preview:z.strictObject({path,field:key,maxBytes:z.number().int().min(1).max(256)}).optional(),
  readPosts:z.array(path).max(16),authorize:path,token:path,read:routes,write:routes,
  readScopes:z.array(scope).min(1).max(64),writeScopes:z.array(scope).min(1).max(64),
  userSocket:path,appSocket:path,appEvents:path,socketOrigin:z.string().regex(/^https:\/\/[a-z0-9.-]+$/),
}).refine(c=>{
  const paths=[c.authorize,c.token,...c.read,...c.write,c.userSocket,c.appSocket,c.appEvents]
  return new Set(paths).size===paths.length
})
export const authoritySchema=z.strictObject({
  provider:id,consumer:id,origin:z.string().max(256).regex(/^https:\/\/[a-z0-9.-]+$/).refine(s=>URL.parse(s)?.origin===s),
  identity:path,cookie:key,tenantField:key,userField:key,botField:key,client:client.optional(),
}).refine(a=>a.provider!==a.consumer && (!a.client || (a.client.read.includes(a.identity) &&
  a.client.socketOrigin.endsWith('.'+new URL(a.origin).hostname))))
export type Authority=z.infer<typeof authoritySchema>
