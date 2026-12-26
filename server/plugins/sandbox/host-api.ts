import {createHash, createPrivateKey, sign} from 'node:crypto'
import YAML from 'yaml'
import type {AuthMethod,ServiceDefinition,Field} from '../api.ts'
import type {PluginRecord} from '../manager.ts'
import type {Grant} from './permissions.ts'
import type {Upload} from './upload.ts'
import {permissionSchema} from './permissions.ts'
import {approvedRequest} from './network.ts'
import {forwardStream} from './stream.ts'
import {limitedText} from '../../public-network.ts'
import {forbidden} from '../../http.ts'
import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange} from '../../connection-events.ts'

type Rule=Extract<Grant,{type:'network.http'}>['rules'][number]
const digest=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const validToken=(s:unknown):s is string=>typeof s==='string' && /^[a-zA-Z0-9._~+/-]{1,16384}=*$/.test(s) && s.length<=16384

// Only host-created, migration-only methods may refresh a shared grant here.
const fixedIssuers=new WeakMap<AuthMethod,NonNullable<AuthMethod['token']>>()
export const fixedIssuer=(method:AuthMethod)=>fixedIssuers.get(method)

export function sameScopes(value:unknown,expected:string[]) {
  if(typeof value!=='string') return false
  const granted=new Set(value.split(/\s+/).filter(Boolean))
  return granted.size===expected.length && expected.every(scope=>granted.has(scope)) &&
    new Set(expected).size===expected.length
}

export function serviceKey(key:Record<string,unknown>,subject:string,tokenUrl:string) {
  const email=(value:unknown):value is string=>typeof value==='string' && /^[a-zA-Z0-9._+-]{1,128}@[a-zA-Z0-9.-]{1,128}$/.test(value)
  if (!key || !email(key.client_email) || !email(subject) || (key.token_uri!==undefined && key.token_uri!==tokenUrl) ||
      typeof key.private_key!=='string' || key.private_key.length>16384) throw forbidden('Invalid service account or token endpoint')
  try {
    const privateKey=createPrivateKey(key.private_key)
    if (privateKey.asymmetricKeyType==='rsa' && (privateKey.asymmetricKeyDetails?.modulusLength??0)>=2048)
      return {issuer:key.client_email,privateKey}
  } catch { /* Do not expose key parser diagnostics. */ }
  throw forbidden('Invalid RSA service account key')
}

export function hostFields(p:Pick<PluginRecord,'id'|'source'|'manifest'>):Field[] {
  const parsed=permissionSchema.safeParse(p.manifest.permissions)
  const grant=parsed.success && parsed.data.required[0]
  if (grant && grant.type==='program' && grant.authority?.client) {
    const key='sbOAuth_'+digest([p.id,p.source?.repo.toLowerCase(),p.source?.path,grant])
    return [{key:key+'_id',label:'OAuth client ID for '+grant.authority.origin},
      {key:key+'_secret',label:'OAuth client secret',type:'secret'},
      {key:key+'_events',label:'Use an app for event streams',type:'boolean'},
      {key:key+'_app',label:'Event application ID'},
      {key:key+'_appToken',label:'Event application token',type:'secret'}]
  }
  if (!grant || grant.type!=='network.http') return []
  const rule=grant.rules[0]
  if (rule.webApi?.app?.owner===p.id) {
    const api=rule.webApi,issuer=api.account.issuer
    const key='sbOAuth_'+digest([p.id,p.source?.repo.toLowerCase(),p.source?.path,rule.origin,rule.path,api.app,api.account])
    return [{key:key+'_id',label:'OAuth client ID for '+issuer},
      {key:key+'_secret',label:'OAuth client secret for '+issuer,type:'secret'},
      {key:key+'_tenant',label:'Default tenant',placeholder:api.app!.tenant}]
  }
  const login=grant.rules.find(r=>r.profile?.login && !r.profile.login.publicClient)?.profile?.login
  if (login) {
    const key='sbOAuth_'+digest([p.id,p.source?.repo.toLowerCase(),p.source?.path,grant.rules])
    return [{key:key+'_id',label:'OAuth client ID for '+login.authorizeUrl},
      {key:key+'_secret',label:'OAuth client secret for '+login.tokenUrl,type:'secret',
        description:'Used only by the host. Leave blank to keep the current value.'}]
  }
  if (rule.adapter?.oauth) {
    const key='sbOAuth_'+digest([p.id,p.source?.repo.toLowerCase(),p.source?.path,parsed.data])
    return [{key:key+'_id',label:'OAuth client ID for '+rule.adapter.oauth.authorizeUrl},
      {key:key+'_secret',label:'OAuth client secret for '+rule.adapter.oauth.tokenUrl,type:'secret',
        description:'Added by Switchboard to the token request. Leave blank to keep the current value.'},
      {key:key+'_offline',label:'Request offline access',type:'boolean'}]
  }
  const auth=rule.hostApi?.signIn
  if (!auth) return []
  const key='sbOAuth_'+digest([p.id,p.source?.repo.toLowerCase(),p.source?.path,rule])
  return [{key:key+'_id',label:'OAuth client ID for '+auth.authorizeUrl},
    {key:key+'_secret',label:'OAuth client secret for '+auth.tokenUrl,type:'secret',
      description:'Used only by the host. Leave blank to keep the current value.'},
    ...(rule.hostApi!.profiles?[{key:key+'_profiles',type:'textarea' as const,label:'Approved API profiles',
      description:'JSON array of profiles. Each needs kind, HTTPS origin, path, methods and scopes. Empty disables connections.'}]:[])]
}

// This capability only authorizes the caller's own URL. No plugin callback
// receives the request, response, credential, upload stream or token exchange.
export function checkApiTarget(rule:Rule,url:URL,method:string) {
  const api=rule.hostApi
  if (!api || url.username || url.password || url.href.includes('#') || url.protocol!=='https:' ||
      [...url.searchParams.keys()].some(key=>/^(?:\$httpmethod|_method)$/i.test(key)) ||
      !rule.methods.some(m=>m===method) ||
      !(url.origin===rule.origin || (url.origin===api.uploadOrigin && method==='POST')) ||
      (rule.path!=='/' && (url.pathname!==rule.path && !url.pathname.startsWith(rule.path+'/') ||
        /%(?:25|2e|2f|5c)/i.test(url.pathname) || url.pathname.includes('//'))))
    throw forbidden('Outside the approved API')
}

function writeAllowed(routes:{method:string;path:string}[]|undefined,url:URL,method:string) {
  if(!routes || method==='GET' || method==='HEAD') return true
  const path=url.pathname.split('/')
  return routes.some(r=>{
    const parts=r.path.split('/')
    return r.method===method && parts.length===path.length &&
      parts.every((p,i)=>p==='{id}' ? /^[a-zA-Z0-9_-]+$/.test(path[i]) : p===path[i])
  })
}

export function parseReference(text:string,format:string) {
  if (format==='yaml') return YAML.parse(text,{maxAliasCount:50})
  if (format==='json') return JSON.parse(text)
  const marker=/__redoc_state\s*=\s*/.exec(text)
  if (marker) {
    const start=marker.index+marker[0].length
    let level=0,quoted=false
    for (let i=start;i<text.length;i++) {
      const c=text[i]
      if (quoted && c==='\\') i++
      else if (c==='"') quoted=!quoted
      else if (!quoted && c==='{') level++
      else if (!quoted && c==='}' && --level===0) return JSON.parse(text.slice(start,i+1)).spec.data
    }
  }
  throw forbidden('Invalid API reference')
}

export async function hostService(id:string,name:string,rule:Rule,source:string,lifetime:AbortSignal,
  clientId?:string,secret?:string,send=approvedRequest) {
  const api=rule.hostApi!
  const baseUrl=rule.origin+(api.absolutePaths || rule.path==='/' ? '' : rule.path)
  const headers={'user-agent':'switchboard',accept:'application/json','accept-encoding':'identity'}
  const deadline=()=>AbortSignal.any([lifetime,AbortSignal.timeout(20000)])
  // All callers below choose a reviewed URL or check the complete client URL.
  const request=(url:string,method:string,signal:AbortSignal,extra:Record<string,string>,body?:string|Uint8Array|URLSearchParams|null,upload?:Upload)=>
    send([{type:'network.connect'}],url,signal,method,body,undefined,undefined,!!upload,upload,undefined,{...headers,...extra},true)
  const account=async(token:string)=>{
    if (!api.identityPath || !validToken(token)) throw forbidden('Invalid API credential')
    const response=await request((api.identityOrigin??rule.origin)+api.identityPath,'GET',deadline(),{authorization:'Bearer '+token})
    if (!response.ok) {await response.body?.cancel();throw forbidden('Account check rejected')}
    const text=await limitedText(response,256*1024)
    let data
    try {data=JSON.parse(text)} catch {throw forbidden('Invalid account response')}
    const subject=data?.id??data?.sub
    if ((!Number.isSafeInteger(subject) && typeof subject!=='string') || !/^[a-zA-Z0-9._:@-]{1,200}$/.test(String(subject)) ||
        String(subject)===token || String(subject)===secret) throw forbidden('Invalid account identity')
    lifetime.throwIfAborted()
    return {id:String(subject),label:String(subject)}
  }
  const methods:AuthMethod[]=[]
  const migrated:AuthMethod[]=[]
  function add(method:AuthMethod,readOnly=false,writes?:{method:string;path:string}[]) {
    const authorize=method.authorize
    // Changing source, app identity or the approved API retires prior methods.
    method.id=method.id+'-'+digest([source,rule,method.id,method.id==='token' || method.id.startsWith('personal-')?null:clientId]).slice(0,32)
    delete method.token
    method.authorize=async(req,conn,opts)=>{
      lifetime.throwIfAborted()
      if (method.unavailable || conn.methodId!==method.id) throw forbidden('Reconnect this account')
      checkApiTarget(rule,req.url,req.method)
      if (readOnly && !['GET','HEAD'].includes(req.method)) throw forbidden('Read-only connection')
      if(!writeAllowed(writes,req.url,req.method)) throw forbidden('Outside the approved write routes')
      const result=await authorize(req,conn,opts)
      lifetime.throwIfAborted()
      return result
    }
    methods.push(method)
  }
  if (api.personalToken) add({
    id:'token',name:'Personal API token',fields:[{key:'token',label:'API token for '+rule.origin,type:'secret',required:true}],
    async connect({config}) {
      const token=String(config.token??'').trim()
      return {config:{},credentials:{token},account:await account(token)}
    },
    authorize(req,conn) {
      if (!validToken(conn.credentials.token)) throw forbidden('Reconnect this account')
      req.headers.set('authorization','Bearer '+conn.credentials.token)
    },
  })
  const delegated=api.serviceAccount
  if (delegated) for (const [index,option] of delegated.access.entries()) {
    const exchange=async(key:Record<string,unknown>,subject:string)=>{
      lifetime.throwIfAborted()
      const {issuer,privateKey}=serviceKey(key,subject,delegated.tokenUrl)
      const now=Math.floor(Date.now()/1000)
      const encode=(data:object)=>Buffer.from(JSON.stringify(data)).toString('base64url')
      const claims={iss:issuer,sub:subject,scope:option.scope,aud:delegated.tokenUrl,iat:now,exp:now+3600}
      const content=encode({alg:'RS256',typ:'JWT'})+'.'+encode(claims)
      const assertion=content+'.'+sign('RSA-SHA256',Buffer.from(content),privateKey).toString('base64url')
      const response=await request(delegated.tokenUrl,'POST',deadline(),{'content-type':'application/x-www-form-urlencoded'},
        new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}))
      if (!response.ok) {await response.body?.cancel();throw forbidden('Service account delegation rejected')}
      let data
      try {data=JSON.parse(await limitedText(response,65536))} catch {throw forbidden('Invalid service token response')}
      lifetime.throwIfAborted()
      if (!validToken(data?.access_token) || data.access_token===assertion ||
          (data.scope!==undefined && !sameScopes(data.scope,option.scope.split(' '))) ||
          (data.token_type!==undefined && String(data.token_type).toLowerCase()!=='bearer') ||
          !Number.isSafeInteger(data.expires_in) || data.expires_in<=0) throw forbidden('Invalid service token')
      return {key,accessToken:data.access_token,expiresAt:(now+Math.min(3600,data.expires_in))*1000}
    }
    add({
      id:'service-account-'+index,name:(option.readOnly?'Read only · ':'Service account · ')+option.scope,
      fields:[{key:'key',label:'Service account JSON key',type:'secret',required:true},
        {key:'subject',label:'Act as',required:true}],
      async connect({config}) {
        let input
        try {input=JSON.parse(config.key)} catch {throw forbidden('Invalid service account key')}
        if (input?.type!=='service_account') throw forbidden('Invalid service account key')
        const {client_email,private_key,token_uri}=input
        const subject=config.subject
        const credentials=await exchange({client_email,private_key,token_uri},subject)
        return {credentials,config:{subject},account:{id:client_email+':'+subject,label:subject}}
      },
      async authorize(req,conn,opts) {
        const {subject}=conn.config
        const {key,expiresAt,accessToken}=conn.credentials
        if (!key || conn.account?.id!==key.client_email+':'+subject) throw forbidden('Reconnect this account')
        const credentials=opts.force || !validToken(accessToken) || !(expiresAt>Date.now()+60000)
          ? await exchange(key,subject) : undefined
        req.headers.set('authorization','Bearer '+(credentials?.accessToken ?? accessToken))
        return credentials ? {credentials} : undefined
      }
    },option.readOnly)
  }
  const auth=api.signIn
  if (auth) {
    const {authorizationCode,clientCredentials,deviceCode}=await import('../../../plugins/oauth2/index.ts')
    lifetime.throwIfAborted()
    const scopes=(config:Record<string,unknown>)=>{
      const chosen=String(config.scopes??(auth.defaults??auth.scopes).join(' ')).split(/[\s,]+/).filter(Boolean)
      if (chosen.some(s=>!auth.scopes.includes(s)) || config.__credentialScopes !== undefined) throw forbidden('Scope outside approved list')
      return [...new Set(chosen)]
    }
    const fields:Field[]=[{key:'scopes',label:'OAuth scopes',advanced:true,required:false,
      default:(auth.defaults??auth.scopes).join(' '),description:'Approved scopes include '+auth.scopes.join(', ')}]
    const exchange=async(form:URLSearchParams,device=false,exact?:string[])=>{
      const url=device?auth.deviceUrl!:auth.tokenUrl
      const extra:Record<string,string>={}
      if (!device && auth.basic && secret)
        extra.authorization='Basic '+Buffer.from(encodeURIComponent(clientId!)+':'+encodeURIComponent(secret)).toString('base64')
      const response=await request(url,'POST',deadline(),extra,form)
      const text=await limitedText(response,65536)
      let data
      try {data=JSON.parse(text)} catch {throw forbidden('Invalid OAuth response')}
      lifetime.throwIfAborted()
      if (data?.error) {
        const error=['authorization_pending','slow_down','expired_token','access_denied','invalid_grant'].includes(data.error)?data.error:'oauth_error'
        return Response.json({error},{status:400})
      }
      if (!response.ok || !data) throw forbidden('OAuth request rejected')
      if (device) {
        const uri=URL.parse(data.verification_uri??data.verification_url)
        if (!uri || uri.origin!==new URL(auth.authorizeUrl).origin || uri.username || uri.password ||
            typeof data.device_code!=='string' || typeof data.user_code!=='string') throw forbidden('Invalid device authorization')
        return Response.json({verification_uri:uri.href,user_code:data.user_code,device_code:data.device_code,
          expires_in:data.expires_in,interval:data.interval})
      }
      if (exact) {
        const granted=typeof data.scope==='string'?data.scope.split(' ').filter(Boolean):[]
        if ((data.scope===undefined && form.get('grant_type')!=='refresh_token') ||
            (data.scope!==undefined && (granted.some((s:string)=>!exact.includes(s)) || exact.some(s=>!granted.includes(s)))))
          throw forbidden('Unexpected OAuth permissions')
      }
      if (!validToken(data.access_token) || data.access_token===secret ||
          (form.has('client_secret') && (form.get('client_secret')===data.access_token || form.get('client_secret')===data.refresh_token)) ||
          (data.refresh_token!==undefined && (!validToken(data.refresh_token)||data.refresh_token===secret)) ||
          (!exact && data.scope!==undefined && (typeof data.scope!=='string'||data.scope.split(/[ ,]+/).some((s:string)=>s && !auth.scopes.includes(s)))))
        throw forbidden('Unexpected OAuth response')
      return Response.json({access_token:data.access_token,refresh_token:data.refresh_token,expires_in:data.expires_in,scope:data.scope})
    }
    const shared={clientId,clientSecret:secret,tokenUrl:auth.tokenUrl,tokenAuth:auth.basic?'basic' as const:'post' as const,
      exchange:(form:URLSearchParams)=>exchange(form)}
    const user={...shared,fields,scopes,scopeSeparator:auth.commaSeparated?',':' ',
      identify:(c:{accessToken:string})=>account(c.accessToken)}
    const unavailable='Configure the OAuth application in plugin settings.'
    const browser={...user,authorizeUrl:auth.authorizeUrl,pkce:auth.pkce,
      authorizeParams:{...(auth.showDialog?{show_dialog:'true'}:{}),
        ...(auth.offlineConsent?{access_type:'offline',prompt:'consent select_account',include_granted_scopes:'false'}:{})},
      unavailable:clientId && (!auth.confidential || secret)?undefined:unavailable}
    if (auth.access) {
      for (const [index,option] of auth.access.entries()) {
        const fixed=[...auth.scopes,option.scope,...(option.additional??[])]
        for (const personal of auth.confidential && !auth.basic?[false,true]:[false]) {
          const method=authorizationCode({...browser,id:(personal?'personal-':'oauth-')+index,
            fields:personal?[
              {key:'clientId',label:'Personal OAuth client ID',required:true},
              {key:'clientSecret',label:'Personal OAuth client secret',type:'secret',required:true},
            ]:[],
            ...(personal?{clientId:(c:Record<string,string>)=>c.clientId,clientSecret:(c:Record<string,string>)=>c.clientSecret,
              unavailable:undefined}:{}),
            name:(personal?'Personal application · ':'')+(option.readOnly?'Read only · ':'Sign in · ')+[option.scope,...(option.additional??[])].join(', '),
            scopes:config=>{
              if (config.__credentialScopes!==undefined) throw forbidden('Unexpected scopes')
              return fixed
            },
            exchange:form=>exchange(form,false,fixed),
          })
          const authorize=method.authorize
          method.authorize=(request,connection,opts)=>{
            // Only the offline converter can set this field. Consent flows
            // always request the manifest's current fixed scopes.
            const retained=connection.config.retainedScopes
            if (!retained) return authorize(request,connection,opts)
            if (!Array.isArray(retained) || !fixed.every(scope=>retained.includes(scope)) ||
                !sameScopes(connection.credentials.scope,retained)) throw forbidden('Reconnect this account')
            const legacy=authorizationCode({...browser,
              ...(personal?{clientId:connection.config.clientId,clientSecret:connection.config.clientSecret}:{}),
              exchange:form=>exchange(form,false,retained)})
            return legacy.authorize(request,connection,opts)
          }
          add(method,option.readOnly,option.writes)
          if (!auth.confidential || auth.basic) continue
          // The converter alone supplies the link and retained scope set. Never
          // request those broader scopes at sign-in or offer a new link.
          const blocked=()=>{throw forbidden('Use a new independent sign-in')}
          const linked:AuthMethod={
            id:'linked-'+method.id,name:method.name,hidden:true,unavailable:method.unavailable,
            connect:blocked,authorize:blocked,token:blocked,
            reusable:{
              kind:'oauth',format:'oauth2/bearer/v1',configKeys:['clientId','clientSecret'],
              context:cfg=>JSON.stringify([auth.tokenUrl,personal?cfg.clientId:clientId,'post','delegated-user',null]),
              requiredScopes:cfg=>cfg.fixedLink ? fixed : blocked(),
              grantedScopes:creds=>String(creds.scope??'').split(/\s+/),
              applyToken:(req,_conn,token)=>{req.headers.set('authorization','Bearer '+token.accessToken)},
              validate:conn=>conn.config.fixedLink ? account(conn.credentials.accessToken) : blocked(),
              allowRequest:(req,conn)=>{
                try {
                  checkApiTarget(rule,req.url,req.method)
                  decodeURIComponent(req.url.pathname)
                  return !lifetime.aborted && !linked.unavailable && conn.methodId===linked.id &&
                    conn.config.fixedLink?.account===conn.account?.id && Array.isArray(conn.config.retainedScopes) &&
                    sameScopes(conn.credentials.scope,conn.config.retainedScopes) &&
                    writeAllowed(option.writes,req.url,req.method) &&
                    (!option.readOnly || ['GET','HEAD'].includes(req.method)) &&
                    !['x-http-method-override','x-http-method','x-method-override'].some(h=>req.headers.has(h))
                } catch {return false}
              }
            },
          }
          // Keep the refresh callback out of the public token method and out
          // of fallback issuer selection for unrelated consumers.
          fixedIssuers.set(linked,async(conn,opts)=>{
            lifetime.throwIfAborted()
            const {retainedScopes:retained,fixedLink}=conn.config
            if (linked.unavailable || conn.methodId!==linked.id || !fixedLink || fixedLink.account!==conn.account?.id ||
                !Array.isArray(retained) || !fixed.every(scope=>retained.includes(scope)) ||
                !sameScopes(conn.credentials.scope,retained)) blocked()
            const issuer=authorizationCode({...browser,
              ...(personal?{clientId:conn.config.clientId,clientSecret:conn.config.clientSecret}:{}),
              exchange:form=>exchange(form,false,retained)})
            const result=await issuer.token!(conn,opts)
            lifetime.throwIfAborted()
            return result
          })
          migrated.push(linked)
        }
      }
    } else add(authorizationCode(browser))
    if (auth.deviceUrl) add(deviceCode({...user,clientSecret:undefined,deviceAuthorizationUrl:auth.deviceUrl,
      requestDevice:form=>exchange(form,true),unavailable:clientId?undefined:unavailable}))
    if (auth.clientCredentials) add(clientCredentials({...shared,id:'app',name:'Application access',
      identify:()=>({id:'app',label:'Application'}),unavailable:clientId && secret?undefined:unavailable}))
  }
  methods.push(...migrated)
  let cache:{at:number;doc:object}|undefined
  const ref=api.reference
  const service:ServiceDefinition={id,name,baseUrl,allowedHosts:[new URL(baseUrl).host,...(api.uploadOrigin?[new URL(api.uploadOrigin).host]:[])],
    outputPreviews:api.preview?[{origin:rule.origin,method:'GET',path:api.preview.path,authMethods:methods.map(m=>m.id),
      fields:{[api.preview.field]:{maxBytes:api.preview.limit}}}]:undefined,
    authMethods:methods,openapi:ref?async()=>{
      lifetime.throwIfAborted()
      if (cache && Date.now()-cache.at<86400000) return cache.doc
      const response=await request(ref.url,'GET',AbortSignal.any([lifetime,AbortSignal.timeout(60000)]),{accept:'*/*'})
      if (!response.ok) {await response.body?.cancel();throw forbidden('Reference unavailable')}
      const parsed=parseReference(await limitedText(response,32*1024*1024),ref.format)
      lifetime.throwIfAborted()
      if (!parsed?.paths || typeof parsed.paths!=='object') throw forbidden('Invalid API reference')
      const doc={...parsed,servers:[{url:baseUrl}]}
      // Legacy descriptions may also supply a host and base path.
      delete doc.host
      delete doc.basePath
      delete doc.schemes
      cache={at:Date.now(),doc}
      return doc
    }:undefined}
  async function dispatch(url:URL,method:string,signal?:AbortSignal,scope?:{headers?:Headers;connection:string;body?:string|Uint8Array|null;upload?:Upload}) {
    checkApiTarget(rule,url,method)
    const authorization=scope?.headers?.get('authorization')
    if (!scope || !authorization?.startsWith('Bearer ') || !validToken(authorization.slice(7))) throw forbidden('Missing authorization')
    const extra:Record<string,string>={authorization}
    for (const [k,v] of scope.headers??[]) if (['accept','content-type','if-match','if-none-match','range','cache-control','x-request-id'].includes(k) ||
        /^x-[a-z0-9]+-api-version$/.test(k)) extra[k]=v
    const changed=new AbortController()
    const off=onConnectionChange(key=>{if(!key||key===scope.connection)changed.abort()})
    const offAccess=onAccessChange(()=>changed.abort())
    const release=()=>{off();offAccess()}
    const active=AbortSignal.any([lifetime,changed.signal,...(signal?[signal]:[])])
    try {
      return await forwardStream(s=>request(url.href,method,s,extra,scope.body,scope.upload),active,release,120000,true)
    } catch (error) {release();throw error}
  }
  return {service,dispatch}
}
