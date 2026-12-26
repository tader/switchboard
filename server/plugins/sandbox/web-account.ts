import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {sha256} from '../../crypto.ts'
import {forbidden} from '../../http.ts'
import {limitedText} from '../../public-network.ts'
import {pluginBrowserProfiles} from '../../browser-profiles.ts'
import type {AuthMethod,Connection,ServiceDefinition,AuthenticationProfile} from '../api.ts'
import type {isolatedPackage} from './approval.ts'
import {approvedRequest} from './network.ts'
import {managedAttempts} from './browser.ts'
import {accountId,capture,renewalToken} from './web-capture.ts'
import type {AccountPolicy} from './web-account-schema.ts'

type Package=ReturnType<typeof isolatedPackage>
type Grant=Extract<Package['declaration']['required'][number],{type:'network.http'}>['rules'][number]
const access=z.string().max(100000).regex(/^[A-Za-z0-9._~+/-]+=*$/)
const token=z.strictObject({accessToken:access,scope:z.string().max(32000),expiresAt:z.number().finite()})
const bundleSchema=token.extend({
  format:z.string(),generation:accountId,identity:z.strictObject({tenant:accountId,oid:accountId}),
  refreshToken:renewalToken,clientId:z.string(),origin:z.string(),
  resources:z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,40}$/),token).optional(),
})
type Bundle=z.infer<typeof bundleSchema>
const credentials=z.strictObject({profile:accountId,coreProfile:z.boolean().optional(),bundle:bundleSchema})
function deny():never {throw forbidden('Invalid web account or unapproved endpoint')}
export function webSubject(bundle:Pick<Bundle,'identity'>) {
  return bundle.identity.tenant+':'+bundle.identity.oid
}
function clientAllowed(policy:AccountPolicy,value:Pick<Bundle,'clientId'|'origin'>) {
  return policy.clients.some(c=>c.id===value.clientId && c.origins.includes(value.origin))
}
export function checkWebBundle(policy:AccountPolicy,raw:unknown,subject?:string) {
  const bundle=bundleSchema.safeParse(raw)
  if(!bundle.success || bundle.data.format!==policy.format || !clientAllowed(policy,bundle.data) ||
    subject!==undefined && webSubject(bundle.data)!==subject) deny()
  return bundle.data
}

export function webBinding(pkg:Package) {
  const [http,login]=pkg.declaration.required
  if(http?.type!=='network.http' || !http.rules[0]?.webAccount || login?.type!=='browser') return deny()
  const rule=http.rules[0]
  const policy=rule.webAccount!
  const method='account-'+sha256(JSON.stringify([pkg.identity,rule,login])).slice(0,40)
  const background=pkg.review.candidate.grants.some(g=>g.type==='browser' && g.mode==='background')
  function validate(raw:unknown,subject?:string) {
    const saved=credentials.safeParse(raw)
    if(!saved.success || !subject) return deny()
    checkWebBundle(policy,saved.data.bundle,subject)
    return saved.data
  }
  return {rule,policy,method,login,background,validate}
}

// Consumers must agree on every authority and identity rule before the host
// will obtain credentials. The worker cannot choose this format.
export function accountFormat(rule:Grant) {
  return 'isolated/account/'+sha256(JSON.stringify([rule.origin,rule.path,rule.webAccount]))
}
export class InteractionRequired extends Error {}
export function accountClient(rule:Grant,lifetime:AbortSignal,send=approvedRequest) {
  const policy=rule.webAccount!
  const endpoint=rule.origin+rule.path
  const identity=endpoint+(policy.identity.query?'?'+policy.identity.query:'')
  const deadline=(signal:AbortSignal)=>AbortSignal.any([lifetime,signal,AbortSignal.timeout(20000)])
  async function request(url:string,signal:AbortSignal,headers:Record<string,string>,body?:URLSearchParams,verb='GET') {
    signal.throwIfAborted()
    const result=await send([{type:'network.connect'}],url,signal,body?'POST':verb,body,undefined,
      undefined,false,undefined,undefined,headers,true)
    signal.throwIfAborted()
    return result
  }
  async function json(response:Response,signal:AbortSignal) {
    const data=await limitedText(response,524288)
    signal.throwIfAborted()
    try {return JSON.parse(data)} catch {return deny()}
  }
  async function identify(bundle:Bundle,signal:AbortSignal) {
    const active=deadline(signal)
    const result=await request(identity,active,{authorization:'Bearer '+bundle.accessToken})
    if(!result.ok) {await result.body?.cancel(); return deny()}
    const value=await json(result,active)
    if(value?.[policy.identity.id]!==bundle.identity.oid) deny()
    const label=policy.identity.labels.map(k=>value[k]).find(x=>typeof x==='string' && x.length && x.length<=512)
    return {id:webSubject(bundle),label:label||bundle.identity.oid}
  }
  async function renew(original:Bundle|Awaited<ReturnType<typeof capture>>,signal:AbortSignal,
    persist?:(value:Bundle)=>void|Promise<void>,backend?:string) {
    const audience=backend?policy.audiences?.find(a=>a.backend===backend):undefined
    if(backend && (!audience || !('generation' in original))) deny()
    if(!clientAllowed(policy,original)) deny()
    const active=deadline(signal)
    const url=policy.issuer+'/'+accountId.parse(original.identity.tenant)+policy.tokenPath
    const response=await request(url,active,{origin:original.origin},new URLSearchParams({
      client_id:original.clientId,grant_type:'refresh_token',refresh_token:original.refreshToken,scope:(audience?.scopes??policy.scopes).join(' '),
    }))
    const value=await json(response,active)
    if(!value || typeof value!=='object') deny()
    if(!response.ok || value?.error) {
      if(['invalid_grant','interaction_required','login_required'].includes(value?.error)) throw new InteractionRequired()
      throw forbidden('Token renewal failed')
    }
    const seconds=Number(value.expires_in)
    if(!Number.isFinite(seconds)||seconds<=120||seconds>604800||value.token_type?.toLowerCase()!=='bearer') deny()
    if(audience && 'generation' in original) {
      const updated=checkWebBundle(policy,{...original,refreshToken:value.refresh_token??original.refreshToken,
        resources:{...original.resources,[audience.backend]:{accessToken:value.access_token,
          expiresAt:Date.now()+seconds*1000,scope:value.scope}}})
      if(value.refresh_token) await persist?.(updated)
      return {bundle:updated,account:undefined}
    }
    const next=checkWebBundle(policy,{...original,format:policy.format,
      generation:'generation' in original?original.generation:randomUUID(),
      accessToken:value.access_token,refreshToken:value.refresh_token??original.refreshToken,
      expiresAt:Date.now()+seconds*1000,scope:value.scope})
    // Keep rotations for previously verified accounts even if identity is temporarily unavailable.
    if('generation' in original && value.refresh_token) await persist?.({...original,refreshToken:next.refreshToken})
    const account=await identify(next,active)
    return {bundle:next,account}
  }
  return {endpoint,identity,identify,renew,request}
}

export function webAccountService(id:string,name:string,pkg:Package,lifetime:AbortSignal,send=approvedRequest) {
  const {rule,policy,method,login,background,validate}=webBinding(pkg)
  const {endpoint,identity,identify,renew,request}=accountClient(rule,lifetime,send)
  const attempts=managedAttempts(lifetime)
  const bound=(conn:Connection)=>conn.methodId===method && !!conn.browserProfileId && !!conn.account?.id
  async function signIn(profile:AuthenticationProfile,signal:AbortSignal,silent:boolean,previous?:Connection) {
    const captured=await capture(profile,login.start,policy,silent,signal)
    signal.throwIfAborted()
    if(previous && webSubject(captured)!==previous.account?.id) deny()
    return renew(captured,signal)
  }
  type Options=Parameters<AuthMethod['authorize']>[2]
  async function usable(conn:Connection,opts:Options,silent=false) {
    if(!bound(conn)) deny()
    const saved=validate(conn.credentials,conn.account?.id)
    const active=opts.signal?AbortSignal.any([lifetime,opts.signal]):lifetime
    active.throwIfAborted()
    if(!silent && !opts.force && saved.bundle.expiresAt>Date.now()+120000) return {credentials:saved,account:undefined}
    if(!silent) try {
      const result=await renew(saved.bundle,active,bundle=>opts.persistCredentials?.({...saved,bundle}))
      return {credentials:{...saved,bundle:result.bundle},account:result.account}
    } catch(error) {if(!(error instanceof InteractionRequired)) throw error}
    active.throwIfAborted()
    if(!background || conn.config.background!==true) throw Object.assign(forbidden('Sign in to this account again'),{code:'signin_required'})
    const result=await signIn(pluginBrowserProfiles(id).forConnection(conn),active,true,conn)
    return {credentials:{...saved,bundle:result.bundle},account:result.account}
  }
  const baseUrl=endpoint.slice(0,endpoint.lastIndexOf('/'))
  function check(url:URL,verb:string) {
    if(!rule.methods.some(m=>m===verb) || ![identity,endpoint,endpoint+'/',baseUrl,baseUrl+'/'].includes(url.href)) deny()
  }
  const auth:AuthMethod={
    id:method,name:'Sign in through the local browser',
    browserProfile:{freshLocal:true,verifyReconnectAccount:true},
    fields:[{key:'allowBrowser',type:'boolean',label:'Allow the browser to reach internet and local addresses',default:false},
      ...background?[{key:'background',type:'boolean' as const,label:'Allow silent renewal in the browser on this device',default:false}]:[]],
    connect({config,browserProfile,connection}) {
      if(!browserProfile || config.allowBrowser!==true || (connection && !bound(connection))) return deny()
      return attempts.begin(randomUUID(),'interactive',async signal=>{
        const {bundle,account}=await signIn(browserProfile,signal,false,connection)
        return {credentials:{profile:connection?.credentials.profile??randomUUID(),coreProfile:true,bundle},
          account,config:{background:background && config.background===true}}
      })
    },
    poll:async({pending})=>attempts.poll(pending.id),
    cancel:pending=>attempts.cancel(pending?.id),
    async authorize(req,conn,opts) {
      check(req.url,req.method)
      const {credentials}=await usable(conn,opts)
      req.url.search=new URL(identity).search
      req.url.pathname=rule.path
      req.headers.set('authorization','Bearer '+credentials.bundle.accessToken)
      if(credentials.bundle.accessToken!==conn.credentials.bundle.accessToken ||
        credentials.bundle.refreshToken!==conn.credentials.bundle.refreshToken) return {credentials}
    },
    credentialProvider:{format:accountFormat(rule),async provide(conn,opts) {
      const {credentials,account}=await usable(conn,opts,opts.forceAuthentication)
      const checked=account??await identify(credentials.bundle,opts.signal??lifetime)
      // Only the primary account grant is portable. No browser state, path or auxiliary tokens.
      const {resources,...bundle}=credentials.bundle
      return {bundle,credentials,account:checked}
    }},
  }
  const service:ServiceDefinition={id,name,baseUrl,allowedHosts:[new URL(endpoint).host],authMethods:[auth]}
  async function dispatch(url:URL,verb:string,signal?:AbortSignal,scope?:{headers?:Headers;body?:unknown;upload?:unknown}) {
    check(url,verb)
    const authorization=scope?.headers?.get('authorization')
    if(!authorization || scope?.body || scope?.upload) return deny()
    const active=AbortSignal.any([lifetime,signal??lifetime,AbortSignal.timeout(20000)])
    const response=await request(identity,active,{authorization},undefined,verb)
    if(response.status>=300 && response.status<400) {await response.body?.cancel();return deny()}
    const text=verb==='HEAD'||response.status===204||response.status===205?null:await limitedText(response,524288)
    active.throwIfAborted()
    return new Response(text,{status:response.status,headers:{'content-type':'application/json'}})
  }
  return {service,bound,dispatch}
}
