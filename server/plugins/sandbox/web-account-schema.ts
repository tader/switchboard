import {z} from 'zod'

const field=z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
const origin=z.string().max(512).refine(raw=>raw.startsWith('https://') && URL.parse(raw)?.origin===raw)
const path=z.string().max(256).regex(/^\/[a-zA-Z0-9._~-]+(?:\/[a-zA-Z0-9._~-]+)*$/)
  .refine(raw=>!raw.split('/').some(s=>s==='.' || s==='..'))
const client=z.strictObject({id:z.string().regex(/^[a-zA-Z0-9._~-]{1,128}$/),origins:z.array(origin).min(1).max(8)})
const renewalScopes=z.array(z.string().regex(/^[A-Za-z0-9._:/-]{1,256}$/)).min(1).max(32)
export const webAccountSchema=z.strictObject({
  format:z.string().regex(/^[a-z0-9._/-]{1,96}$/),
  issuer:origin,tokenPath:path,capturePaths:z.array(path).min(1).max(8),
  clients:z.array(client).min(1).max(8),
  tenantClaim:field,subjectClaim:field,
  identity: z.strictObject({id:field,labels:z.array(field).min(1).max(8),
    query:z.string().regex(/^[a-zA-Z0-9$_.=,&~-]{1,512}$/).optional()}),
  scopes:renewalScopes,
  audiences:z.array(z.strictObject({backend:z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),origin,scopes:renewalScopes})).max(8).optional(),
}).refine(value=>value.tenantClaim!==value.subjectClaim && value.capturePaths.includes(value.tokenPath) &&
  new Set(value.clients.map(c=>c.id)).size===value.clients.length)
export type AccountPolicy=z.infer<typeof webAccountSchema>
