import {z} from 'zod'
import type {AuthMethod,Field} from '../api.ts'
import {sha256} from '../../crypto.ts'
import {limitedText} from '../../public-network.ts'
import {accessFields} from './web-consumer.ts'
import {accountClient} from './web-account.ts'
import {deny,type Policy,type Choices} from './web-api-policy.ts'
import {approvedRequest} from './network.ts'

export type Application={clientId?:string;secret?:string;tenant?:string}
const client=z.string().regex(/^[A-Za-z0-9._~-]{1,256}$/)
const tenant=z.string().regex(/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/).max(256)
const token=z.string().max(100000).regex(/^[A-Za-z0-9._~+/-]+=*$/)
export function oauthConfig(policy:Policy,application:Application,kind:string,c:Choices) {
  const app=policy.api.app!
  if(!app || c.backend || c.authenticationSource || c.__credentialScopes || !['oauth','device'].includes(kind)) deny()
  const clientId=client.parse(c.clientId||application.clientId)
  const clientSecret=kind==='device'?undefined:c.clientId?c.clientSecret:application.secret
  if(clientSecret!==undefined && (typeof clientSecret!=='string' || clientSecret.length>4096)) deny()
  const realm=tenant.parse((c.tenant||application.tenant||app.tenant).trim())
  const root=policy.api.account.issuer+'/'+realm
  const scopes=[...new Set([...app.scopes,...policy.chosen(c)])]
  const binding=sha256(JSON.stringify([kind,policy.method(kind),clientId,realm,scopes]))
  return {clientId,clientSecret,root,scopes,binding}
}
export async function oauthMethods(policy:Policy,application:Application,lifetime:AbortSignal,send=approvedRequest) {
  const {api,source,method,check}=policy
  const app=api.app
  if(!app) return []
  const {authorizationCode,deviceCode}=await import('../../../plugins/oauth2/index.ts')
  const {request,identity}=accountClient(source,lifetime,send)
  async function json(url:string,headers:Record<string,string>,form?:URLSearchParams) {
    const active=AbortSignal.any([lifetime,AbortSignal.timeout(30000)])
    const response=await request(url,active,headers,form)
    const raw=await limitedText(response,524288)
    active.throwIfAborted()
    let data
    try {data=JSON.parse(raw)} catch {return deny()}
    if(data?.error && form) {
      return {error:['authorization_pending','slow_down','expired_token','access_denied','invalid_grant'].includes(data.error)?data.error:'oauth_error'}
    }
    if(!response.ok || !data || data.error) deny()
    return data
  }
  function auth(kind:string):AuthMethod {
    const device=kind==='device'
    const id=method(kind)
    const fields:Field[]=[...accessFields(policy,false),
      {key:'clientId',label:'Application (client) ID',advanced:!!application.clientId,required:!application.clientId},
      ...device?[]:[{key:'clientSecret',label:'Client secret for your application',type:'secret' as const,advanced:true}],
      {key:'tenant',label:'Tenant',advanced:true,placeholder:application.tenant||app!.tenant}]
    function build(c:Choices) {
      lifetime.throwIfAborted()
      const {clientId,clientSecret,root,scopes,binding}=oauthConfig(policy,application,kind,c)
      const tokenUrl=root+api.account.tokenPath
      const deviceAuthorizationUrl=root+app!.devicePath
      const common={id,clientId,clientSecret,tokenUrl,scopes,
        async identify(credentials:{accessToken:string}) {
          const info=api.account.identity
          const data=await json(identity,{authorization:'Bearer '+credentials.accessToken})
          const subject=data[info.id]
          if(typeof subject!=='string' || !subject || subject.length>256 ||
             subject===credentials.accessToken || subject===clientSecret) return deny()
          const label=info.labels.map(k=>data[k]).find(x=>typeof x==='string' && x.length && x.length<=512 &&
            x!==credentials.accessToken && x!==clientSecret)
          return {id:subject,label:label||subject}
        },
        async exchange(form:URLSearchParams) {
          const data=await json(tokenUrl,{},form)
          if(data.error) return Response.json(data,{status:400})
          if(!token.safeParse(data.access_token).success || data.access_token===clientSecret ||
             data.refresh_token!==undefined && (!token.safeParse(data.refresh_token).success || data.refresh_token===clientSecret) ||
             data.scope!==undefined && (typeof data.scope!=='string'||data.scope.length>32000) ||
             data.token_type!==undefined && String(data.token_type).toLowerCase()!=='bearer') return deny()
          return Response.json({access_token:data.access_token,refresh_token:data.refresh_token,token_type:'Bearer',
            expires_in:data.expires_in,scope:data.scope,id_token:data.id_token})
        }}
      const base=device?deviceCode({...common,deviceAuthorizationUrl,async requestDevice(form) {
        const data=await json(deviceAuthorizationUrl,{},form)
        const uri=URL.parse(data.verification_uri??data.verification_url)
        if(!uri || !app!.verification.includes(uri.origin) || uri.username || uri.password || uri.hash ||
          typeof data.user_code!=='string' || typeof data.device_code!=='string') return deny()
        return Response.json({verification_uri:uri.href,user_code:data.user_code,device_code:data.device_code,
          expires_in:data.expires_in,interval:data.interval})
      }}):authorizationCode({...common,authorizeUrl:root+app!.authorizePath,
        authorizeParams:{prompt:'select_account',response_mode:'query'}})
      return {base,binding}
    }
    return {id,fields,name:device?'Sign in with a device code':'Sign in with OAuth',deviceVerification:device,
      async connect(args) {
        const {base,binding}=build(args.config)
        const step=await base.connect(args)
        if(!('pending' in step)) return deny()
        return {...step,pending:{...step.pending,binding}}
      },
      callback:device?undefined:async args=>{
        const {base,binding}=build(args.config)
        if(binding!==args.pending?.binding) return deny()
        return {...await base.callback!(args),config:{...args.config,binding}}
      },
      poll:device?async args=>{
        const {base,binding}=build(args.config)
        if(binding!==args.pending?.binding) return deny()
        const result=await base.poll!(args)
        return 'credentials' in result?{...result,config:{...args.config,binding}}:result
      }:undefined,
      async authorize(req,conn,opts) {
        const {base,binding}=build(conn.config)
        if(conn.methodId!==id || binding!==conn.config.binding) deny()
        check(conn.config,req.url,req.method,false)
        const result=await base.authorize(req,conn,opts)
        lifetime.throwIfAborted()
        return result
      }}
  }
  return [auth('oauth'),auth('device')]
}
