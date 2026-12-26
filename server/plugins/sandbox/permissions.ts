import {apiContractsSchema} from './api-contract-policy.ts'
import {webApiSchema} from './web-api-policy.ts'
import {webAccountSchema} from './web-account-schema.ts'
import {authoritySchema} from './authority-schema.ts'
import {pairingSchema} from './pairing-schema.ts'
import { gateway } from './gateway-policy.ts'
import {profileSchema} from './profile-schema.ts'
import { navigationTemplate } from './xml-template.ts'
import {adapterSchema} from './adapter-schema.ts'
import { sessionQuery, queryBody, matchesQuery } from './query-policy.ts'
import { operationPolicy, viaBrowser } from './operation-policy.ts'
import { z } from 'zod'
import { createHash } from 'node:crypto'

const key = z.string().regex(/^[a-z][a-z0-9._-]{0,95}$/)
const list = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(128)
const origin = z.string().max(512).refine(raw => {
  try {
    const url = new URL(raw)
    return ['https:', 'http:', 'ws:', 'wss:'].includes(url.protocol) && url.origin === raw
  } catch { return false }
})
const endpoint=z.string().max(2048).refine(raw=>{
  const url=URL.parse(raw)
  return !!url && url.protocol==='https:' && url.origin+url.pathname===raw &&
    /^\/[A-Za-z0-9._~/-]*$/.test(url.pathname) && !url.pathname.includes('//')
})
const exactPath=z.string().max(2048).regex(/^\/[A-Za-z0-9._~\/-]*$/).refine(path =>
    !path.includes('//') && !path.split('/').some(part => part === '.' || part === '..'))
const oauth=z.strictObject({
  identityPath:exactPath,
  confidential:z.literal(true).optional(),
  authorizeUrl:endpoint,tokenUrl:endpoint,
  clientId:z.string().regex(/^[A-Za-z0-9._~-]{1,256}$/),
  scopes:z.array(z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/)).min(1).max(32)
    .refine(items=>new Set(items).size===items.length),
}).refine(value=>URL.parse(value.authorizeUrl)?.origin===URL.parse(value.tokenUrl)?.origin &&
  value.authorizeUrl!==value.tokenUrl)
// Only worker requests support typed, whole-segment placeholders.
const requestPath=z.string().max(2048).refine(path=>path.startsWith('/') &&
  path.slice(1).split('/').every(part=>part==='{id}' || part==='{slug}' ||
    (part!=='.' && part!=='..' && /^[A-Za-z0-9._~():-]+$/.test(part))))
const requestHeader=z.string().max(64).regex(/^(?:accept|authorization|x-[a-z0-9-]+)$/)
  .refine(h=>!/^x-(?:forwarded|http|method|original|rewrite|real-ip|switchboard|hub|proxy|host)/.test(h))
// Some XML services use single-word application headers for session metadata.
// Keep routing, request framing, credentials and method overrides host-owned.
const reserved=/^(?:accept|allow|authorization|connection|cookie|cookie2|date|digest|expect|forwarded|from|host|method|origin|priority|proxy|range|referer|referrer|te|trailer|upgrade|via|vary|transferencoding|contentlength|contenttype|httpmethodoverride|__proto__|constructor|prototype)$/
const xmlHeader=z.string().regex(/^[a-z]{3,48}$/).refine(name=>!reserved.test(name))

const publicOrigin=origin.refine(s=>s.startsWith('https://'))
const hostScope=z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/)
export const writeRoutes=z.array(z.strictObject({
  method:z.enum(['POST','PUT','PATCH','DELETE']),
  path:requestPath.refine(p=>!p.includes('{slug}')),
})).min(1).max(128)
const hostApi=z.strictObject({
  profiles:z.strictObject({
    domain:z.string().max(220).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
    serviceAccounts:z.literal(true).optional(),
  }).optional(),
  preview:z.strictObject({path:exactPath,field:key,limit:z.number().int().min(1).max(256)}).optional(),
  contracts:apiContractsSchema.optional(),
  identityOrigin:publicOrigin.optional(),
  identityPath:exactPath.optional(),
  serviceAccount:z.strictObject({
    tokenUrl:endpoint,
    access:z.array(z.strictObject({scope:hostScope,readOnly:z.literal(true).optional()})).min(1).max(16)
      .refine(items=>new Set(items.map(item=>item.scope)).size===items.length),
  }).optional(),
  absolutePaths:z.literal(true).optional(),
  personalToken:z.literal(true).optional(),
  uploadOrigin:publicOrigin.optional(),
  reference:z.strictObject({url:endpoint,format:z.enum(['json','yaml','redoc'])}).optional(),
  signIn:z.strictObject({
    authorizeUrl:endpoint,tokenUrl:endpoint,deviceUrl:endpoint.optional(),
    clientCredentials:z.literal(true).optional(),basic:z.literal(true).optional(),
    confidential:z.literal(true).optional(),pkce:z.literal(false).optional(),
    showDialog:z.literal(true).optional(),commaSeparated:z.literal(true).optional(),
    offlineConsent:z.literal(true).optional(),
    access:z.array(z.strictObject({scope:hostScope,readOnly:z.literal(true).optional(),level:key.optional(),
      additional:z.array(hostScope).min(1).max(8).optional(),writes:writeRoutes.optional()})).min(1).max(16).optional(),
    scopes:z.array(hostScope).max(64),
    defaults:z.array(z.string().max(128)).max(64).optional(),
  }).refine(o=>(!o.deviceUrl || (URL.parse(o.deviceUrl)?.origin===URL.parse(o.tokenUrl)?.origin &&
      URL.parse(o.authorizeUrl)?.origin===URL.parse(o.tokenUrl)?.origin)) &&
    (!o.access || (!o.defaults && !o.deviceUrl && !o.clientCredentials &&
      new Set(o.access.map(a=>a.scope)).size===o.access.length && o.access.every(a=>
        !(a.readOnly && a.writes) && new Set([...o.scopes,a.scope,...(a.additional??[])]).size===
          o.scopes.length+1+(a.additional?.length??0)))) &&
    new Set([o.authorizeUrl,o.tokenUrl,o.deviceUrl]).size===3 &&
    (!o.defaults || o.defaults.every(scope=>o.scopes.includes(scope)))).optional(),
}).refine(a=>a.serviceAccount
  ? !a.personalToken && !a.signIn && !a.identityPath && !a.identityOrigin && !a.uploadOrigin
  : !!a.identityPath && !!(a.personalToken || a.signIn))
const httpRule = z.strictObject({
  profile:profileSchema.optional(),
  webApi:webApiSchema.optional(),
  webAccount:webAccountSchema.optional(),
  pairing:pairingSchema.optional(),
  adapter:adapterSchema.optional(),
  adapterRoute:z.enum(['prefix','exact']).optional(),
  hostApi:hostApi.optional(),
  origin,
  bearer:key.optional(),
  oauth:oauth.optional(),
  queryBody:queryBody.optional(),
  viaBrowser:viaBrowser.optional(),
  peerSession:z.literal(true).optional(),
  sessionFrom:key.optional(),
  shareWith:key.optional(),
  duplex:z.literal(true).optional(),
  handler:z.string().regex(/^(?:request|watch|collect|view\/[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63})?|contract\/[a-zA-Z0-9._-]{1,128})$/).optional(),
  local: z.boolean().default(false),
  path:z.union([exactPath,requestPath,z.string().max(2048).refine(raw=>raw.includes('{slugs}') &&
    requestPath.safeParse(raw.replaceAll('{slugs}','{slug}')).success)]),
  maxPosts:z.number().int().min(1).max(100).optional(),
  incoming:list(z.enum(['GET','POST','PUT','PATCH','DELETE'])).optional(),
  headers:z.array(z.union([requestHeader,xmlHeader])).max(16).optional(),
  xml:z.literal(true).optional(),
  navigation:navigationTemplate.optional(),
  form:z.literal(true).optional(),
  methods: list(z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE'])),
  query: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/)).max(64).default([]),
})
  .refine(r=>!r.path.includes('{slugs}') || r.adapterRoute==='exact')
  .refine(r=>!r.webApi || (!r.local && !r.bearer && !r.hostApi && !r.adapterRoute && !r.oauth && !r.handler &&
    !r.sessionFrom && !r.shareWith && !r.query.length && !r.profile && !r.pairing && !r.webAccount &&
    r.origin.startsWith('https://') && r.origin!==tenantTemplate && r.origin!==r.webApi.account.issuer &&
    r.path!=='/' && !r.path.endsWith('/') && r.webApi.identityPath.startsWith(r.path+'/') &&
    r.methods.includes('GET') && (!r.webApi.fallback ||
      r.webApi.fallback.origin!==r.origin && r.webApi.fallback.origin!==r.webApi.account.issuer)))
  .refine(r=>!r.webAccount || (!r.local && !r.bearer && !r.hostApi && !r.adapterRoute && !r.oauth && !r.handler &&
    !r.sessionFrom && !r.shareWith && !r.query.length && !r.profile && !r.pairing && r.origin.startsWith('https://') &&
    r.origin!==tenantTemplate && r.origin!==r.webAccount.issuer && r.path!=='/' &&
    r.methods.includes('GET') && r.methods.every(m=>m==='GET'||m==='HEAD')))
  .refine(r=>!r.pairing || (!r.local && !r.bearer && !r.hostApi && !r.adapterRoute && !r.oauth && !r.handler &&
    !r.sessionFrom && !r.shareWith && !r.query.length && !r.profile && r.origin.startsWith('https://') &&
    r.origin!==tenantTemplate && r.path==='/' && r.methods.includes('GET')))
  .refine(r=>!r.profile || (!r.local && !r.bearer && !r.hostApi && !r.adapterRoute && !r.oauth && !r.handler &&
    !r.sessionFrom && !r.shareWith && !r.query.length && r.origin.startsWith('https://') &&
    r.methods.includes('GET') && (!r.profile.socket || r.path==='/') && (!r.profile.subdomain || /^https:\/\/[a-z0-9-]+(?:[.][a-z0-9-]+)+$/.test(r.origin)) &&
    (r.origin===tenantTemplate)===(!!r.profile.site && !r.profile.subdomain)))
  .refine(r=>!r.adapter || !!r.adapterRoute)
  .refine(r=>!r.adapterRoute || (r.origin.startsWith('https://') && !r.local && !r.hostApi && !r.oauth && !r.bearer &&
    !r.handler && !r.sessionFrom && !r.shareWith && !r.query.length && (r.adapterRoute!=='prefix' || (r.path.endsWith('/') && !r.path.includes('{')))))
  .refine(r=>!r.hostApi || (r.origin.startsWith('https://') && !r.local && !r.handler && !r.oauth && !r.bearer &&
    !r.sessionFrom && !r.shareWith && !r.query.length && r.methods.includes('GET') &&
    (r.path==='/' || (!r.path.endsWith('/') && (r.hostApi.serviceAccount || (r.hostApi.identityOrigin && r.hostApi.identityOrigin!==r.origin) || r.hostApi.identityPath?.startsWith(r.path+'/')))) &&
    (!r.hostApi.serviceAccount || URL.parse(r.hostApi.serviceAccount.tokenUrl)?.origin!==r.origin) &&
    (!r.hostApi.signIn || ![r.origin,r.hostApi.uploadOrigin].includes(URL.parse(r.hostApi.signIn.tokenUrl)?.origin))))
  .refine(r=>r.handler==='request'
    ? r.origin.startsWith('https://') && !r.local && !r.bearer && !r.oauth &&
      (!r.query.length || !!r.incoming) && r.methods.every(m=>m==='GET'||m==='POST'||(m==='PATCH' && !!r.viaBrowser)) && (!r.form || r.methods.includes('POST'))
    : !r.incoming && !r.headers && !r.form && (!r.path.includes('{') || !!r.adapterRoute))
  .refine(rule=>!rule.oauth || (!rule.bearer && !rule.handler && !rule.sessionFrom && !rule.shareWith &&
    rule.origin.startsWith('https://') &&
    ![rule.oauth.authorizeUrl,rule.oauth.tokenUrl].includes(rule.origin+rule.path) &&
    ![rule.oauth.authorizeUrl,rule.oauth.tokenUrl].includes(rule.origin+rule.oauth.identityPath)))
  .refine(r=>r.xml
    ? !!(r.sessionFrom || r.shareWith) && !r.form && r.handler==='request' &&
      r.methods.length===1 && r.methods[0]==='POST' &&
      !r.headers?.some(h=>h.startsWith('x-') || h==='authorization')
    : !r.navigation && !r.headers?.some(h=>!requestHeader.safeParse(h).success))
  .refine(r=>!r.navigation || (!r.query.length && (r.maxPosts??1)<=2))
  .refine(r=>!r.queryBody || (r.handler==='request' && !!r.incoming && !r.headers && !r.viaBrowser &&
    !r.shareWith && !r.sessionFrom && !r.query.length && !r.form &&
    r.methods.length===1 && r.methods[0]==='POST' && r.incoming.every(m=>m==='GET'||m==='POST')))
  .refine(r=>!r.viaBrowser?.projectForm || (r.form && r.methods.length===1 && r.methods[0]==='POST' &&
    r.incoming?.length===1 && r.incoming[0]==='POST' && !!r.viaBrowser.incomingPath))
  .refine(r=>!r.viaBrowser || (r.handler==='request' && !!r.incoming && !r.headers && !r.shareWith &&
    !r.sessionFrom && !r.query.some(k=>k.toLowerCase()==='_method') &&
    (r.methods.every(m=>m==='GET') || (!!r.viaBrowser.incomingPath &&
      (!r.incoming.includes('GET') || (r.methods.every(m=>m==='POST') && !r.form && !!r.viaBrowser.singleItem))))))
  .refine(r=>!r.maxPosts || (r.handler==='request' && !!(r.sessionFrom || r.shareWith || r.viaBrowser || r.queryBody) && r.methods.includes('POST')))
  .refine(rule=>!rule.peerSession || (rule.handler==='request' && !!(rule.sessionFrom || rule.shareWith)))
  .refine(rule=>!(rule.sessionFrom || rule.shareWith) ||
  (rule.handler==='request' && !(rule.sessionFrom && rule.shareWith) && !!rule.incoming &&
    !rule.path.includes('{') && !rule.headers?.includes('authorization') &&
    !rule.query.some(k=>k.toLowerCase()==='_method') &&
    (!rule.methods.includes('POST') || !rule.incoming.includes('GET') || !!rule.navigation)) ||
  (!(rule.sessionFrom && rule.shareWith) && !rule.bearer && !rule.handler && rule.origin.startsWith('https://') &&
    !rule.query.length && rule.methods.length===1 && rule.methods[0]==='GET'))
  .refine(rule=>!rule.duplex || (rule.origin.startsWith('ws') && !rule.query.length))
  .refine(rule => rule.handler==='watch'
    ? !rule.duplex && !rule.query.length && rule.methods.length===1 && rule.methods[0]==='GET'
    : !rule.handler || (!rule.origin.startsWith('ws') &&
  ((rule.handler!=='collect' && !/^view\/[^/]+$/.test(rule.handler)) || rule.methods.every(m=>m==='GET'||m==='HEAD'))))
  .refine(rule => !rule.bearer || rule.origin.startsWith('https://')).refine(rule => !rule.origin.startsWith('ws') || rule.methods.every(m => m === 'GET'))

const cookieName=z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const sessionCheck=z.strictObject({
  path:z.string().max(2048).refine(raw=>{
    const url=URL.parse(raw,'https://example.invalid')
    if (!url || url.origin!=='https://example.invalid' || url.pathname+url.search!==raw ||
        !exactPath.safeParse(url.pathname).success) return false
    const keys=[...url.searchParams.keys()]
    return keys.length<=16 && new Set(keys).size===keys.length &&
      keys.every(k=>/^[A-Za-z0-9_.-]{1,80}$/.test(k) && k.toLowerCase()!=='_method')
  }),
  cookiePath:exactPath,
  extraCookies:z.array(cookieName).max(5).optional(),
}).refine(check=>check.path.startsWith(check.cookiePath) && check.cookiePath.endsWith('/'))
const fieldName=z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
const fields=z.array(fieldName).min(1).max(16)
const loginOrigin=publicOrigin.refine(s=>!s.includes('*'))
const paths=z.array(exactPath).min(1).max(16)
export const formLogin=z.strictObject({
  origin:loginOrigin,
  issuer:loginOrigin,
  relay:loginOrigin.optional(),
  start:exactPath,
  sessionCheck,
  sessionCookie:cookieName,
  verificationField:fieldName,
  challenges:z.array(z.strictObject({
    kind:z.enum(['username','password','code']),fields,path:exactPath.refine(path=>path!=='/'),
    formId:fieldName.optional(),required:fields.optional(),
  })).min(3).max(12),
  returns:z.strictObject({fields,service:paths,relay:paths.optional()}),
  continuation:z.strictObject({success:fieldName,location:fieldName,fallback:fieldName.optional()}).optional(),
}).refine(spec=>new Set([spec.origin,spec.issuer,spec.relay]).size===3 &&
  !!spec.relay===!!spec.returns.relay &&
  ['username','password','code'].every(kind=>spec.challenges.some(c=>c.kind===kind)) &&
  new Set([spec.sessionCookie,...spec.sessionCheck.extraCookies??[]]).size===1+(spec.sessionCheck.extraCookies?.length??0))
export type FormLogin=z.output<typeof formLogin>

const grant = z.discriminatedUnion('type', [
  z.strictObject({ type:z.literal('network.http'), rules:z.array(httpRule).max(128), formLogin:formLogin.optional() })
    .refine(g=>g.formLogin ? !g.rules.length : !!g.rules.length),
  z.strictObject({ type:z.literal('network.connect') }),
  z.strictObject({ type:z.literal('network.local') }),
  z.strictObject({ type:z.literal('storage') }),
  z.strictObject({ type:z.literal('filesystem'), root:key, listing:z.literal(true).optional(),
    contractOnly:z.literal(true).optional(), clientModify:z.literal(true).optional(), clientCreate:z.literal(true).optional(), mode:z.enum(['read','read-write']) })
    .refine(g=>!g.contractOnly || !!g.listing)
    .refine(g=>!g.clientModify || !!g.clientCreate)
    .refine(g=>!g.clientCreate || (g.listing && g.mode==='read-write')),
  z.strictObject({ type:z.literal('browser'), mode:z.enum(['interactive','background']),
    complete:z.string().max(2048).regex(/^\/[A-Za-z0-9._~\/-]*$/).refine(p=>!p.includes('//') && !p.split('/').some(s=>s==='.'||s==='..')).optional(),
    oidc:z.strictObject({secret:key,issuer:origin.refine(s=>s.startsWith('https://')),
      clientIds:z.array(z.string().regex(/^[A-Za-z0-9._~-]{1,128}$/)).min(1).max(8)}).optional(),
    passwordForm:z.literal(true).optional(),sessionQuery:sessionQuery.optional(),operation:operationPolicy.optional(),sessionCheck:sessionCheck.optional(), sessionCookie:cookieName.optional(), start:z.url({protocol:/^https$/}).refine(s => {
    const url = URL.parse(s)
    return !!url && url.protocol === 'https:' && !url.username && !url.password && !s.includes('#') && url.href === s
  }) }).refine(g=>!g.sessionQuery || (!!g.complete && !g.sessionCookie && !g.oidc && !g.sessionCheck && !g.operation))
    .refine(g=>!g.passwordForm || (!!g.sessionCheck && new URL(g.start).pathname!==g.complete))
    .refine(g=>!g.operation || (!!g.complete && !g.sessionCookie && !g.oidc && !g.sessionCheck))
    .refine(g=>!g.sessionCheck || (!!g.sessionCookie && !!g.complete && !g.oidc &&
    new Set([g.sessionCookie,...g.sessionCheck.extraCookies??[]]).size===1+(g.sessionCheck.extraCookies?.length??0)))
    .refine(g=>!g.oidc || (!g.sessionCookie && !!g.complete && g.mode==='interactive')),
  z.strictObject({ type:z.literal('secrets.read'), name:key }),
  z.strictObject({ type:z.literal('program'), name:key, repository:z.string().regex(/^[\w.-]+\/[\w.-]+$/), actions:list(key), authority:authoritySchema.optional(), workflow:z.strictObject({base:z.string().regex(/^\/[a-z][a-z0-9-]{0,63}$/)}).optional(), fixedCommand:z.literal(true).optional(), bridge:z.strictObject({gateway:gateway.optional(),account:z.literal(true).optional(),pairing:z.array(z.enum(['qr','phone'])).min(1).max(2).refine(a=>new Set(a).size===a.length).optional()}).optional(), background:z.boolean().default(false) }),
])
export const tenantTemplate='https://tenant.invalid'
export const tenantOrigins=z.array(origin.refine(raw=>raw.startsWith('https://') &&
  !raw.includes('*') && !new URL(raw).hostname.endsWith('.invalid'))).min(1).max(16).refine(items=>new Set(items).size===items.length)

export const tenantPages=z.array(z.string().max(512).refine(raw=>{
  const url=URL.parse(raw)
  return !!url && tenantOrigins.safeParse([url.origin]).success && raw===url.origin+url.pathname &&
    /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(url.pathname) && url.pathname!=='/__page__'
})).min(1).max(16).refine(items=>new Set(items.map(item=>URL.parse(item)?.origin)).size===items.length)

const connectionSite=z.strictObject({
  domain:z.string().max(188).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
  page:z.string().max(256),
})

export function siteOrigin(site:z.output<typeof connectionSite>,input:unknown) {
  if(typeof input!=='string') return
  const raw=input.trim()
  const url=URL.parse(raw)
  if(!url || (raw!==url.origin && raw!==url.origin+'/') || !tenantOrigins.safeParse([url.origin]).success) return
  const [label,...suffix]=url.hostname.split('.')
  if(!url.port && suffix.join('.')===site.domain && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return url.origin
}

export const permissionSchema = z.strictObject({
  version:z.literal(1),
  tenant:z.literal(true).optional(),
  tenantPage:z.literal(true).optional(),
  connectionSite:connectionSite.optional(),
  required:z.array(grant).max(128),
  optional:z.array(z.strictObject({ feature:key, reason:z.string().trim().min(1).max(512), grants:list(grant) })).max(64).default([]),
}).refine(value => new Set(value.optional.map(o => o.feature)).size === value.optional.length)
  .refine(value=>{
    const all=[...value.required,...value.optional.flatMap(o=>o.grants)]
    if (value.connectionSite && (!value.tenantPage || !value.tenant ||
        !all.every(g=>g.type==='browser' || g.type==='network.http' && g.rules.every(r=>r.peerSession)) ||
        !validTenants(value,[]))) return false
    if (all.some(g=>g.type==='program' && g.authority)) {
      const [base]=value.required
      if (value.required.length!==1 || base.type!=='program' || !base.authority || value.tenant || value.tenantPage) return false
      const extra=base.authority.client?['source','oauth','write','stream']:['desktop','browser']
      return base.actions[0]==='read' && value.optional.every(o=>o.grants.length===1) &&
        all.every(g=>g.type==='program' && g.name===base.name && g.repository===base.repository &&
          !g.workflow && !g.fixedCommand && !g.bridge && g.background && g.actions.length===1 &&
          (g===base || (!g.authority && extra.includes(g.actions[0]))))
    }
    if (all.some(g=>g.type==='program' && g.bridge)) {
      const [base]=value.required
      return value.required.length===1 && base.type==='program' && !!base.bridge && !value.tenant &&
        base.actions[0]==='read' && value.optional.every(o=>o.grants.length===1) &&
        all.every(g=>g.type==='program' && g.name===base.name && g.repository===base.repository &&
          !g.workflow && !g.fixedCommand && !!g.bridge && Boolean(g.bridge.pairing || g.bridge.gateway)===g.background &&
          (!g.bridge.gateway || (!g.bridge.pairing && !g.bridge.account && value.optional.length<=1)) &&
          (!g.background || (!g.bridge.account && g.actions[0]!=='send')) && JSON.stringify(g.bridge)===JSON.stringify(base.bridge) &&
          g.actions.length===1 && (g===base || g.actions[0]==='write' || g.actions[0]==='send'))
    }
    if (all.some(g=>g.type==='program' && g.fixedCommand)) {
      const [program]=value.required
      return all.length===1 && program?.type==='program' && !program.workflow && !program.background &&
        program.actions.length===1 && program.actions[0]==='run' && !value.tenant
    }
    if (all.some(g=>g.type==='browser' && g.oidc &&
      !all.some(s=>s.type==='secrets.read' && s.name===g.oidc?.secret))) return false
    const rules=all.flatMap(g=>g.type==='network.http'?g.rules:[])
    const forms=all.flatMap(g=>g.type==='network.http' && g.formLogin?[g.formLogin]:[])
    if (forms.length && (forms.length!==1 || !rules.length ||
      !value.optional.some(o=>o.grants.length===1 && o.grants[0].type==='network.http' && o.grants[0].formLogin) ||
      value.required.some(g=>g.type==='browser') ||
      all.some(g=>g.type==='browser' && !g.sessionCheck) ||
      rules.some(r=>!r.shareWith || r.handler!=='request' || r.origin!==forms[0].origin ||
        !r.path.startsWith(forms[0].sessionCheck.cookiePath)))) return false
    if (rules.some(r=>r.webApi)) {
      if(all.length!==1 || value.required.length!==1 || value.tenant || value.tenantPage || rules.length!==1 || forms.length) return false
      const rule=rules[0],api=rule.webApi!
      if(api.relay) return rule.methods.includes('POST') && api.relay.routes.every(r=>rule.methods.includes(r.method)) &&
        (!api.contracts || api.contracts.operations.every(op=>op.access.every(level=>api.access.some(a=>a.value===level)) &&
          op.routes.every(r=>r.origin==='https://isolated.invalid')))
      if(api.mapper && api.mapper.routes.some(r=>(r.action==='create'||r.action==='replace')&&!rule.methods.includes('PUT'))) return false
      if(!api.contracts) return true
      return !api.custom && api.contracts.operations.every(op=>
        op.access.every(level=>api.access.some(a=>a.value===level)) && op.routes.every(r=>
          (r.origin===rule.origin && r.path.startsWith(rule.path+'/') ||
            api.fallback && r.origin===api.fallback.origin && r.path.startsWith(api.fallback.path+'/')) &&
          r.methods.every(m=>rule.methods.includes(m))))
    }
    if (rules.some(r=>r.webAccount)) {
      const [transport,login]=value.required
      const extra=value.optional[0]?.grants
      return !value.tenant && !value.tenantPage && value.required.length===2 &&
        transport.type==='network.http' && rules.length===1 && !!rules[0].webAccount &&
        login.type==='browser' && login.mode==='interactive' && Object.keys(login).length===3 &&
        rules[0].webAccount.clients[0].origins.includes(new URL(login.start).origin) &&
        value.optional.length<=1 && (!extra || (extra.length===1 && extra[0].type==='browser' &&
          extra[0].mode==='background' && extra[0].start===login.start && Object.keys(extra[0]).length===3))
    }
    if (rules.some(r=>r.peerSession) && (!value.tenant || !rules.every(r=>r.peerSession))) return false
    if (rules.some(r=>r.pairing)) return !!value.tenant && !value.tenantPage && rules.length===1 &&
      value.required.length===1 && value.required[0].type==='network.http' &&
      value.optional.every(o=>o.grants.length===1 && (o.grants[0].type==='network.connect'||o.grants[0].type==='network.local'))
    if (rules.some(r=>r.profile)) {
      const first=value.required[0]
      const logins=rules.flatMap(r=>r.profile?.login && !r.profile.login.publicClient?[r.profile.login]:[])
      return value.required.length===1 && first?.type==='network.http' && rules.every(r=>!!r.profile) &&
        new Set(rules.map(r=>r.profile!.service+'/'+r.profile!.id)).size===rules.length &&
        (!!value.tenant===rules.some(r=>r.origin===tenantTemplate)) && !value.tenantPage &&
        logins.every(o=>o.tokenUrl===logins[0].tokenUrl && o.authorizeUrl===logins[0].authorizeUrl && o.basic===logins[0].basic) &&
        value.optional.every(o=>!!value.tenant && o.grants.length===1 &&
          (o.grants[0].type==='network.connect'||o.grants[0].type==='network.local'))
    }
    if (value.tenantPage && (!value.tenant || !value.required.some(g=>g.type==='network.http' &&
      g.rules.some(r=>r.path==='/__page__' && r.methods.length===1 && r.methods[0]==='GET')))) return false
    if (value.tenant && (!rules.length || !all.every(g=>g.type==='network.http' ||
        (g.type==='browser' && !!g.sessionCheck && new URL(g.start).origin===tenantTemplate)) ||
        !rules.every(r=>r.origin===tenantTemplate && r.handler==='request' && !!(r.sessionFrom || r.shareWith)))) return false
    const workflows=all.filter(g=>g.type==='program' && g.workflow)
    const lookup=value.required.find(g=>g.type==='browser' && g.sessionQuery)
    if (workflows.length) {
      const [flow]=workflows
      if (!lookup || workflows.length!==1 || flow.type!=='program' || !flow.background ||
          !value.required.some(g=>g.type==='storage') ||
          !value.optional.some(o=>o.grants.length===1 && o.grants[0]===flow) ||
          flow.actions.join(',')!=='preview,commit,cancel') return false
    }
    if (all.some(g=>g.type==='browser' && g.sessionQuery) || rules.some(r=>r.queryBody)) {
      if (!lookup || lookup.type!=='browser' || lookup.mode!=='interactive' || !lookup.sessionQuery) return false
      const {path,probe}=lookup.sessionQuery
      return all.every(g=>g.type==='storage'||g.type==='network.http'||g===lookup||g===workflows[0]) &&
        value.required.some(g=>g.type==='network.http' && g.rules.some(r=>r.queryBody && matchesQuery(r.queryBody,probe))) &&
        rules.every(r=>!!r.queryBody && r.origin===new URL(lookup.start).origin && r.path===path)
    }
    const operation=value.required.find(g=>g.type==='browser' && g.operation)
    if (all.some(g=>g.type==='browser' && g.operation) || rules.some(r=>r.viaBrowser)) {
      if (!operation || operation.type!=='browser' || operation.mode!=='interactive' ||
          !value.required.some(g=>g.type==='network.http')) return false
      return all.every(g=>g.type==='storage'||g.type==='network.http'||g===operation) &&
        rules.every(r=>!!r.viaBrowser && (!r.viaBrowser.projectForm || !!operation.operation?.projection) && r.origin===new URL(operation.start).origin)
    }
    if (all.some(g=>g.type==='browser' && g.sessionCheck && (!rules.length ||
      rules.some(r=>!r.shareWith || r.handler!=='request' || r.origin!==new URL(g.start).origin ||
        !r.path.startsWith(g.sessionCheck!.cookiePath))))) return false
    if (rules.some(r=>r.adapterRoute)) {
      const first=value.required[0]
      const adapter=rules[0].adapter
      return !!adapter && first?.type==='network.http' && rules.slice(1).every(r=>!r.adapter) &&
        value.required.length===2 && value.required[1].type==='secrets.read' && value.required[1].name==='session' &&
        value.optional.every(o=>o.grants.every(g=>g.type==='network.http')) &&
        rules.every(r=>!!r.adapterRoute && r.origin===rules[0].origin && r.path.startsWith(adapter.base)) &&
        (!adapter.tenant || (/^https:\/\/[a-z0-9-]+(?:[.][a-z0-9-]+)+$/.test(rules[0].origin) &&
          adapter.requests.every(r=>new URL(r.url).origin===rules[0].origin)))
    }
    if (rules.some(r=>r.hostApi)) {
      if (rules.length!==1 || value.optional.length || all.length!==1) return false
      const rule=rules[0],contracts=rule.hostApi?.contracts
      const within=(path:string)=>rule.path==='/' || path===rule.path || path.startsWith(rule.path+'/')
      const preview=rule.hostApi?.preview
      if(preview && (!within(preview.path) || !rule.methods.includes('GET'))) return false
      if(rule.hostApi?.signIn?.access?.some(a=>a.writes?.some(w=>!within(w.path) || !rule.methods.includes(w.method)))) return false
      if(rule.hostApi?.profiles){
        const {signIn,profiles,identityOrigin,personalToken,reference,uploadOrigin}=rule.hostApi
        return rule.path==='/' && new URL(rule.origin).hostname.endsWith('.'+profiles.domain) &&
          !!identityOrigin && !!signIn?.confidential && !signIn.access && !signIn.basic &&
          !signIn.deviceUrl && !signIn.clientCredentials && !signIn.defaults && !signIn.commaSeparated &&
          !personalToken && !reference && !uploadOrigin && !contracts
      }
      if(!contracts) return true
      const levels=rule.hostApi?.signIn?.access?.map(o=>o.level)
      return !!levels && !levels.includes(undefined) && new Set(levels).size===levels.length &&
        contracts.operations.every(op=>op.access.every(level=>levels.includes(level)) && op.routes.every(r=>
          r.origin===rule.origin && (rule.path==='/' || r.path===rule.path || r.path.startsWith(rule.path+'/')) &&
          r.methods.every(m=>rule.methods.includes(m))))
    }
    if (rules.some(r=>r.handler==='request') && (rules.some(r=>r.handler!=='request') ||
      all.some(g=>g.type==='network.connect'||g.type==='network.local'))) return false
    if (rules.filter(r=>r.handler==='watch').length>1) return false
    const link=rules.find(r=>r.handler==='request' && (r.sessionFrom || r.shareWith))
    if (link) {
      if (!rules.every(r=>r.origin===link.origin && r.sessionFrom===link.sessionFrom && r.shareWith===link.shareWith) ||
          !value.required.some(g=>g.type==='network.http') ||
          new Set(rules.map(r=>r.path)).size!==rules.length) return false
      if (link.sessionFrom) return all.every(g=>g.type==='network.http')
      return all.every(g=>g.type==='network.http' || g.type==='browser') &&
        (forms.length>0 || all.some(g=>g.type==='browser' && !!g.sessionCookie && new URL(g.start).origin===link.origin))
    }
    if (rules.some(r=>r.sessionFrom) && (rules.length!==1 || value.optional.length || all.length!==1)) return false
    if (rules.some(r=>r.oauth)) {
      const first=rules[0]
      if (!first.oauth || value.optional.length || all.length!==1 || new Set(rules.map(r=>r.path)).size!==rules.length) return false
      return rules.every(r=>r.origin===first.origin && r.local===first.local &&
        JSON.stringify(r.oauth)===JSON.stringify(first.oauth))
    }
    return rules.every(r=>!r.shareWith || all.some(g=>g.type==='browser' && g.sessionCookie && new URL(g.start).origin===r.origin))
  })

export type Permissions = z.output<typeof permissionSchema>
export type PermissionDeclaration = z.input<typeof permissionSchema>
export type Grant = z.output<typeof grant>

// Only replace explicit placeholders in reviewed linked routes.
export function bindTenant(grants:Grant[],server:string,page?:string):Grant[] {
  tenantOrigins.parse([server])
  if (page!==undefined) tenantPages.parse([server+page])
  return grants.map(g=>{
    if (g.type==='browser' && new URL(g.start).origin===tenantTemplate)
      return {...g,start:server+g.start.slice(tenantTemplate.length)}
    if (g.type==='network.http' && g.formLogin?.origin===tenantTemplate)
      return {...g,formLogin:formLogin.parse({...g.formLogin,origin:server})}
    if (g.type==='network.http' && g.rules.every(r=>r.origin===tenantTemplate))
      return {...g,rules:g.rules.map(r=>({
        ...r,origin:server,path:page && r.path==='/__page__'?page:r.path,
        ...(page && r.navigation?{navigation:r.navigation.map(part=>
          typeof part==='string'?part.replaceAll('/__page__',page):part)}:{}),
      }))}
    throw Error('Invalid tenant grant')
  })
}

export function validTenants(declaration:Permissions,entries?:string[]) {
  if (!declaration.tenant) return entries===undefined
  const site=declaration.connectionSite
  if (site && entries?.length===0) entries=['https://site.'+site.domain+site.page]
  if (declaration.required.some(g=>g.type==='network.http' && g.rules.some(r=>r.profile || r.pairing)))
    return entries?.length===0 || tenantOrigins.safeParse(entries).success
  if (!(declaration.tenantPage?tenantPages:tenantOrigins).safeParse(entries).success) return false
  const grants=[...declaration.required,...declaration.optional.flatMap(o=>o.grants)]
  return entries!.every(entry=>{
    const {origin,pathname}=new URL(entry)
    if(site && (siteOrigin(site,origin)!==origin || site.page!==pathname)) return false
    let bound:Grant[]
    try { bound=bindTenant(grants,origin,declaration.tenantPage?pathname:undefined) }
    catch { return false }
    const routes=bound.flatMap(g=>g.type==='network.http'?g.rules:[])
    return routes.every(rule=>httpRule.safeParse(rule).success) &&
      new Set(routes.map(r=>r.path)).size===routes.length
  })
}

export function executable(grant:Grant) {
  switch (grant.type) {
    case 'network.http': case 'network.local': case 'network.connect':
    case 'browser': case 'secrets.read': case 'storage': return true
    case 'program': return true
    case 'filesystem': return process.platform !== 'win32'
    default: return false
  }
}

export function featureField(identity:string, option:Permissions['optional'][number]) {
  return 'feature_'+createHash('sha256').update(JSON.stringify([identity,option.feature,option.grants])).digest('hex')
}

// Existing worker secrets must never follow an expansion of their connection's grants.
export function workerBoundary(identity:string, grants:Grant[]) {
  return createHash('sha256').update(JSON.stringify([identity,grants])).digest('hex')
}

export function selectedGrants(declaration: Permissions, features: string[]): Grant[] {
  const selected = new Set(features)
  const options = declaration.optional.filter(option => selected.has(option.feature))
  if (selected.size !== options.length) throw new Error('Unknown optional feature')
  return [...declaration.required, ...options.flatMap(option => option.grants)]
}

// A handler may only use its exact rules. Broad transport grants belong to
// direct proxy calls, whose full request target is supplied by the caller.
export function forHandler(grants:Grant[],handler?:string):Grant[] {
  return grants.flatMap<Grant>(grant=>{
    if (grant.type==='network.http') {
      const rules=grant.rules.filter(rule=>rule.handler===handler)
      return rules.length ? [{...grant,rules}] : []
    }
    if (handler && (grant.type==='network.connect'||grant.type==='network.local')) return []
    return [grant]
  })
}

function subset<T>(next:T[], previous:T[]) {
  return next.every(item => previous.includes(item))
}

// Compare scopes, including individual methods and destinations, never just type names.
export function covers(previous:Grant[], next:Grant): boolean {
  if (next.type === 'network.http') {
    if (next.formLogin) return previous.some(g=>g.type==='network.http' && JSON.stringify(g.formLogin)===JSON.stringify(next.formLogin))
    const rules = previous.flatMap(p => p.type === next.type ? p.rules : [])
    return next.rules.every(rule => rule.methods.every(method => rules.some(old =>
      JSON.stringify(rule.webApi)===JSON.stringify(old.webApi) && JSON.stringify(rule.webAccount)===JSON.stringify(old.webAccount) && JSON.stringify(rule.pairing)===JSON.stringify(old.pairing) && JSON.stringify(rule.profile)===JSON.stringify(old.profile) && rule.adapterRoute===old.adapterRoute && JSON.stringify(rule.adapter)===JSON.stringify(old.adapter) &&
      JSON.stringify(rule.queryBody)===JSON.stringify(old.queryBody) && JSON.stringify(rule.viaBrowser)===JSON.stringify(old.viaBrowser) && JSON.stringify(rule.hostApi)===JSON.stringify(old.hostApi) && JSON.stringify(rule.oauth)===JSON.stringify(old.oauth) && rule.peerSession===old.peerSession && rule.sessionFrom===old.sessionFrom && rule.shareWith===old.shareWith &&
      (!rule.duplex || old.duplex) && old.handler === rule.handler && (!rule.bearer || old.bearer === rule.bearer) && old.origin === rule.origin && old.local === rule.local && old.path === rule.path &&
      old.xml===rule.xml && JSON.stringify(old.navigation)===JSON.stringify(rule.navigation) &&
      (rule.maxPosts??1)<=(old.maxPosts??1) && subset(rule.incoming??['GET'],old.incoming??['GET']) && rule.form===old.form && subset(rule.headers??[],old.headers??[]) && old.methods.includes(method) && subset(rule.query, old.query))))
  }
  return previous.some(old => {
    switch (next.type) {
      case 'filesystem': return old.type === next.type && next.root === old.root && (!old.contractOnly || !!next.contractOnly) && (!next.listing || !!old.listing) && (!next.clientCreate || !!old.clientCreate) && (!next.clientModify || !!old.clientModify) &&
        (old.mode === 'read-write' || next.mode === 'read')
      case 'browser': return old.type === next.type && next.mode === old.mode && next.start === old.start && old.complete === next.complete && old.passwordForm===next.passwordForm && old.sessionCookie === next.sessionCookie && JSON.stringify(old.sessionQuery)===JSON.stringify(next.sessionQuery) && JSON.stringify(old.operation)===JSON.stringify(next.operation) && JSON.stringify(old.sessionCheck)===JSON.stringify(next.sessionCheck) && JSON.stringify(old.oidc)===JSON.stringify(next.oidc)
      case 'program': return old.type === next.type && next.name === old.name &&
        JSON.stringify(next.authority)===JSON.stringify(old.authority) && JSON.stringify(next.workflow)===JSON.stringify(old.workflow) && JSON.stringify(next.bridge)===JSON.stringify(old.bridge) && next.fixedCommand === old.fixedCommand && next.repository === old.repository && next.background === old.background && subset(next.actions, old.actions)
      case 'secrets.read': return old.type === next.type && next.name === old.name
      default: return old.type === next.type
    }
  })
}

export interface Approval {
  connectionSite?: Permissions['connectionSite']
  source: string
  grants: Grant[]
  features: string[]
}

// The server supplies a stable source identity (repository and path, excluding version).
export function reviewUpdate(previous: Approval | undefined, source: string, next: Permissions) {
  const same = previous && previous.source === source && source.length > 0
  const enabled = next.optional.filter(o => same && previous.features.includes(o.feature))
  const requested = [...next.required, ...enabled.flatMap(o => o.grants)]
  const added = requested.filter(g => !same || !covers(previous.grants, g))
  // Expanded options need their own opt-in, even when required permissions are accepted.
  const features = enabled.filter(o => o.grants.every(g => !added.includes(g))).map(o => o.feature)
  const grants = selectedGrants(next, features)
  const removed = previous?.grants.filter(g=>!same || !covers(grants,g)) ?? []
  const siteChanged = previous?.connectionSite?.domain !== next.connectionSite?.domain ||
    previous?.connectionSite?.page !== next.connectionSite?.page
  return { requiresReview: !same || siteChanged || added.length > 0, added, removed,
    candidate: {source, features, grants, ...(next.connectionSite ? {connectionSite:next.connectionSite} : {})} }
}

// This only matches request syntax. The transport must pin the checked address
// and repeat authorization on every redirect, including WebSocket upgrades.
export function matchesPath(pattern:string,path:string) {
  if (!pattern.includes('{')) return pattern===path
  const parts=path.split('/'), expected=pattern.split('/')
  return parts.length===expected.length && expected.every((p,i)=>p==='{id}' ? /^[0-9]{1,32}$/.test(parts[i]) :
    p==='{slugs}' ? /^[a-zA-Z0-9_-]{1,96}(?:(?:,|%2[cC])[a-zA-Z0-9_-]{1,96}){0,31}$/.test(parts[i]) :
    p==='{slug}' ? /^[a-zA-Z0-9_-]{1,96}$/.test(parts[i]) : p===parts[i])
}

export function matchesHttp(grants:Grant[], raw:string, method:string, local:boolean) {
  const url = URL.parse(raw)
  if (!url || url.href !== raw || url.username || url.password || raw.includes('#')) return false
  const keys = [...url.searchParams.keys()]
  if (new Set(keys).size !== keys.length) return false
  return grants.some(g => g.type === 'network.http' && g.rules.some(rule =>
    !rule.webApi && !rule.webAccount && !rule.pairing && !rule.profile && !rule.adapterRoute && !rule.hostApi && rule.origin === url.origin && rule.local === local && matchesPath(rule.path,url.pathname) &&
    rule.methods.some(m => m === method) && subset(keys, rule.query)))
}
