import {bindProfileSocket} from './profile-socket.ts'
import {z} from 'zod'
import {createHash} from 'node:crypto'
import {config} from '../../config.ts'
import {forbidden} from '../../http.ts'
import {limitedText} from '../../public-network.ts'
import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange} from '../../connection-events.ts'
import type {AuthMethod,Connection,Field,ServiceDefinition} from '../api.ts'
import {profileOverlay,type isolatedPackage} from './approval.ts'
import {tenantTemplate,type Grant} from './permissions.ts'
import {approvedRequest} from './network.ts'
import {runIsolated} from './run.ts'
import {forwardStream} from './stream.ts'
import type {Upload} from './upload.ts'

type Package=ReturnType<typeof isolatedPackage>
type Values=Record<string,any>
type Mode='fixed'|'approved'|'internet'|'local'
const digest=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const token=z.string().max(16384).regex(/^[a-zA-Z0-9._~+/-]+=*$/)
const label=z.string().min(1).max(512)
const account=z.strictObject({id:label.optional(),label,avatarUrl:z.string().url().startsWith('https://').max(2048).optional()})
const identification=z.strictObject({account,cloudId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),site:label.optional()})
function deny():never {throw forbidden('Invalid connection or unapproved server')}
function prefix(root:string,path:string) {return root+(path==='/'?'':path)}

export function profiles(pkg:Package,clientId?:string) {
  const grant=pkg.declaration.required[0]
  if(grant.type!=='network.http') return deny()
  return grant.rules.flatMap(rule=>{
    const profile=rule.profile!
    const modes:Mode[]=rule.origin===tenantTemplate ? [] : ['fixed']
    if(rule.origin===tenantTemplate) {
      if(pkg.tenants?.length) modes.push('approved')
      for(const grant of pkg.review.candidate.grants) {
        if(grant.type==='network.connect') modes.push('internet')
        if(grant.type==='network.local') modes.push('local')
      }
    }
    return [...new Set(modes)].map(mode=>{
      const local=mode==='local'
      const id='profile-'+digest([pkg.identity,rule,mode,profile.login?.publicClient?config.publicUrl:profile.login?clientId:null]).slice(0,32)
      function site(values:Values) {
        if(!profile.site) return rule.origin
        const input=z.string().trim().min(1).max(1024).parse(values[profile.site]).replace(/\/+$/,'')
        if(/[?#\\\s%]/.test(input) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(input)) deny()
        const suffix='.'+new URL(rule.origin).hostname
        const url=URL.parse(/^https?:\/\//i.test(input)?input:'https://'+input+(profile.subdomain&&!input.includes('.')?suffix:''))
        if(!url || (url.protocol!=='https:' && !(local && url.protocol==='http:')) ||
          url.username || url.password || !/^\/[A-Za-z0-9._~/-]*$/.test(url.pathname) || url.pathname.includes('//') ||
          (mode==='approved' && !pkg.tenants?.includes(url.origin))) return deny()
        if(profile.subdomain && (url.port || url.pathname!=='/' || !url.hostname.endsWith(suffix) ||
          !/^[a-z0-9-]{1,63}$/.test(url.hostname.slice(0,-suffix.length)))) deny()
        return url.href.replace(/\/+$/,'')
      }
      function base(values:Values) {
        const root=prefix(site(values),rule.path)
        if(!profile.chooseSite) return root
        return root+'/'+identification.shape.cloudId.unwrap().parse(values.cloudId)
      }
      function bind(values:Values) {
        const target=base(values)
        return {...values,profileId:id,profileTarget:target}
      }
      function check(values:Values,url?:URL,method?:string) {
        const root=base(values)
        if(values.profileId!==id || values.profileTarget!==root) deny()
        if(url) {
          const baseUrl=new URL(root)
          if(!rule.methods.some(m=>m===method) || url.origin!==baseUrl.origin || url.username || url.password ||
            url.href.includes('#') || [...url.searchParams.keys()].some(k=>/^(?:\$httpmethod|_method)$/i.test(k)) ||
            (baseUrl.pathname!=='/' && ((url.pathname!==baseUrl.pathname && !url.pathname.startsWith(baseUrl.pathname+'/')) ||
            /%(?:25|2e|2f|5c)/i.test(url.pathname)||url.pathname.includes('//')))) deny()
        }
        return root
      }
      return {id,rule,mode,local,profile,base,site,bind,check}
    })
  })
}
type Policy=ReturnType<typeof profiles>[number]
export async function profileServices(pkg:Package,lifetime:AbortSignal,clientId?:string,secret?:string,send=approvedRequest) {
  const {authorizationCode}=await import('../../../plugins/oauth2/index.ts')
  const {basicAuth,bearerToken}=await import('../../../plugins/api-key/index.ts')
  lifetime.throwIfAborted()
  const all=profiles(pkg,clientId)
  const deadline=()=>AbortSignal.any([lifetime,AbortSignal.timeout(20000)])
  const request=(local:boolean,url:string,method:string,signal:AbortSignal,headers:Record<string,string>,body?:string|Uint8Array|URLSearchParams|null,upload?:Upload)=>
    send([{type:local?'network.local':'network.connect'}],url,signal,method,body,undefined,undefined,!!upload,upload,undefined,
      {'user-agent':'switchboard',accept:'application/json','accept-encoding':'identity',...headers},true)
  const invoke=(args:object)=>runIsolated({source:pkg.code,bundle:pkg.bundle,args,signal:lifetime})
  function method(policy:Policy):AuthMethod {
    const {profile:p,rule,mode,local,site,bind,id}=policy
    const login=p.login
    const fields:Field[]=[]
    if(p.site) fields.push({key:p.site,label:p.subdomain?'Site on '+rule.origin:'Server URL',required:true,
      description:mode==='approved'?'Approved HTTPS servers: '+pkg.tenants!.join(', '):local?'Local network only. HTTP sends credentials in plain text.':'HTTPS only.'})
    if(p.chooseSite) fields.push({key:'site',label:'Site (defaults to the first authorized site)'})
    if(p.accountLabel) fields.push({key:'label',label:'Account label'})
    if(login?.scopes.length) fields.push({key:'scopes',label:'Scopes',advanced:true,default:login.scopes.join(' ')})
    const unavailable=login&&!login.publicClient&&!(clientId&&secret)?'Configure the OAuth application in plugin settings.':undefined
    const name=p.label+(mode==='fixed'?'':' · '+(mode==='approved'?'approved servers':mode))
    const requireActive=()=>{
      lifetime.throwIfAborted()
      if(unavailable) deny()
    }
    const current=(conn:Connection)=>{
      requireActive()
      if(conn.methodId!==id || conn.serviceId!==p.service) deny()
      policy.check(conn.config)
    }
    async function identify(authorization:string,values:Values,password?:string) {
      const root=site(values)
      const profiles=[]
      for(const check of p.checks) {
        const url=new URL(root+check.path)
        for(const [k,v] of Object.entries(check.query??{})) url.searchParams.set(k,v)
        try {
          const res=await request(local,url.href,'GET',deadline(),{authorization})
          if(!res.ok) {await res.body?.cancel();deny()}
          const text=await limitedText(res,192*1024)
          if([authorization,authorization.slice(authorization.indexOf(' ')+1),password,secret].some(s=>s && text.includes(s))) deny()
          profiles.push(JSON.parse(text))
        } catch {
          requireActive()
          if(!check.optional) throw forbidden('Account check failed')
          profiles.push(null)
        }
      }
      const result=identification.parse(await invoke({action:'account',service:p.service,method:p.id,origin:root,
        profiles,site:p.chooseSite?values.site:undefined,label:p.accountLabel?values.label:undefined}))
      requireActive()
      return result
    }
    const metadata={id,name,fields,description:p.description,unavailable}
    if(!login) {
      async function account(credentials:Values,values:Values) {
        requireActive()
        const authorization=p.auth==='basic'?
          'Basic '+Buffer.from(label.parse(credentials.username)+':'+z.string().min(1).max(16384).parse(credentials.password)).toString('base64'):
          'Bearer '+token.parse(credentials.token)
        const result=await identify(authorization,values,credentials.password)
        return result.account
      }
      const base=p.auth==='basic'?basicAuth({...metadata,identify:account,usernameLabel:'Email or username',secretLabel:'API token'}):
        bearerToken({...metadata,identify:account})
      return {...metadata,fields:base.fields,async connect(args) {
        requireActive()
        const step=await base.connect(args)
        if(!('credentials' in step)) return deny()
        return {...step,config:bind(step.config??{})}
      },reusable:{...base.reusable!,async validate(conn) {
        // Only the owner can explicitly choose an existing named credential.
        // Set the same binding on reuse as on a newly entered secret.
        if(conn.methodId!==id || conn.serviceId!==p.service) return deny()
        if(conn.config.profileId!==undefined) policy.check(conn.config)
        const result=await account(conn.credentials,conn.config)
        for(const field of base.fields??[]) if(field.type==='secret') delete conn.config[field.key]
        Object.assign(conn.config,bind(conn.config))
        return result
      }},authorize(req,conn,opts) {
        current(conn)
        policy.check(conn.config,req.url,req.method)
        return base.authorize(req,conn,opts)
      }}
    }
    function oauth(values:Values) {
      requireActive()
      if(!login) return deny()
      const endpoint=(url:string)=>p.site?site(values)+new URL(url).pathname:url
      const scopes=String(values.scopes||login.scopes.join(' ')).split(/\s+/).filter(Boolean)
      if(scopes.some(s=>!login.scopes.includes(s))) deny()
      const tokenUrl=endpoint(login.tokenUrl)
      return authorizationCode({clientId:login.publicClient?config.publicUrl+'/':clientId,clientSecret:login.publicClient?undefined:secret,
        tokenUrl,authorizeUrl:endpoint(login.authorizeUrl),pkce:login.pkce,scopes,tokenAuth:login.basic?'basic':'post',
        authorizeParams:{...(login.audience?{audience:login.audience}:{}),...(login.consent?{prompt:'consent'}:{})},
        async exchange(form) {
          const headers:Record<string,string>={}
          if(login.basic) headers.authorization='Basic '+Buffer.from(encodeURIComponent(clientId!)+':'+encodeURIComponent(secret!)).toString('base64')
          const response=await request(local,tokenUrl,'POST',deadline(),headers,form)
          if(!response.ok) {await response.body?.cancel();throw forbidden('OAuth request rejected')}
          const data=JSON.parse(await limitedText(response,65536))
          requireActive()
          if(!token.safeParse(data?.access_token).success || data.access_token===secret ||
            (data.refresh_token!==undefined && (!token.safeParse(data.refresh_token).success || data.refresh_token===secret)) ||
            (data.scope!==undefined && (typeof data.scope!=='string' || (login.scopes.length &&
              data.scope.split(/[ ,]+/).some((s:string)=>s && !scopes.includes(s)))))) throw forbidden('Unexpected token response')
          return Response.json({access_token:data.access_token,refresh_token:data.refresh_token,expires_in:data.expires_in,scope:data.scope})
        },
      })
    }
    return {...metadata,connect(args){return oauth(args.config).connect(args)},
      async callback(args) {
        const result=await oauth(args.config).callback!(args)
        const {account,cloudId,site}=await identify('Bearer '+result.credentials.accessToken,args.config)
        return {account,credentials:result.credentials,config:bind({...args.config,...(p.chooseSite?{cloudId,site}:{})})}
      },
      async authorize(req,conn,opts) {
        current(conn)
        policy.check(conn.config,req.url,req.method)
        const result=await oauth(conn.config).authorize(req,conn,opts)
        requireActive()
        return result
      },
      revoke:login.revokeUrl?async conn=>{
        current(conn)
        if(!conn.credentials.refreshToken) return
        const endpoint=p.site?site(conn.config)+new URL(login.revokeUrl!).pathname:login.revokeUrl!
        const response=await request(local,endpoint,'POST',deadline(),{},new URLSearchParams({token:conn.credentials.refreshToken}))
        await response.body?.cancel()
      }:undefined}
  }
  if(!all.length) {
    const grant=pkg.declaration.required[0]
    if(grant.type!=='network.http') return deny()
    return [...new Set(grant.rules.map(r=>r.profile!.service))].map(id=>{
      const service:ServiceDefinition={id,name:grant.rules.find(r=>r.profile!.service===id)!.profile!.name,
        authMethods:[{id:'disabled',name:'Server access disabled',unavailable:'Choose a server or network in plugin access.',
          connect:deny,authorize:deny}]}
      return {service,bound:(_conn:Connection)=>false,dispatch:async()=>deny()}
    })
  }
  return Promise.all([...new Set(all.map(policy=>policy.profile.service))].map(async id=>{
    const policies=all.filter(policy=>policy.profile.service===id)
    const resolve=(values:Values)=>policies.find(m=>m.id===values.profileId)??deny()
    const base=(conn:Connection)=>resolve(conn.config).check(conn.config)
    const cache=new Map<string,{at:number;doc:object}>()
    async function reference(conn:Connection) {
      const ref=resolve(conn.config).profile.reference
      if(!ref) return pkg.apiReference
      lifetime.throwIfAborted()
      const key=JSON.stringify(ref)
      const cached=cache.get(key)
      if(cached && Date.now()-cached.at<86400000) return cached.doc
      const response=await request(false,ref.url,'GET',AbortSignal.any([lifetime,AbortSignal.timeout(60000)]),{})
      if(!response.ok) {await response.body?.cancel();throw forbidden('Reference unavailable')}
      const doc=JSON.parse(await limitedText(response,32*1024*1024))
      if(!doc?.paths || typeof doc.paths!=='object') throw forbidden('Invalid API reference')
      if(ref.augment) {
        const overlay=profileOverlay.parse(await runIsolated({source:pkg.code,bundle:pkg.bundle,signal:lifetime,
          args:{action:'reference',service:id,doc},publicDescription:true,timeoutMs:15000}))
        for(const [path,item] of Object.entries(overlay.add?.paths??{})) {
          if(path.split('/').some(s=>s==='.'||s==='..') || path.includes('//')) deny()
          doc.paths[path]={...item,...doc.paths[path]}
        }
        for(const {path,parameters} of overlay.append??[]) {
          const get=doc.paths[path]?.get
          if(get) get.parameters=[...(get.parameters??[]),...parameters.filter(p=>p.in==='query')]
        }
      }
      doc.servers=[{url:ref.base??'/'}]
      delete doc.host
      delete doc.schemes
      delete doc.basePath
      lifetime.throwIfAborted()
      cache.set(key,{at:Date.now(),doc})
      return doc
    }
    const service:ServiceDefinition={id,name:policies[0].profile.name,baseUrl:base,allowedHosts:c=>[new URL(base(c)).host],
      authMethods:policies.map(method),openapi:reference,
      outputPreviews:policies.flatMap(({profile,rule,id})=>profile.preview?[{
        origin:rule.origin,method:'GET' as const,path:profile.preview.path,authMethods:[id],fields:{[profile.preview.field]:{maxBytes:profile.preview.limit}},
      }]:[])}
    const bound=(conn:Connection)=>{
      try {base(conn);return conn.serviceId===id && conn.config.profileId===conn.methodId && !lifetime.aborted}
      catch {return false}
    }
    async function dispatch(url:URL,method:string,signal?:AbortSignal,scope?:{headers?:Headers;connection:string;values?:Values;body?:string|Uint8Array|null;upload?:Upload}) {
      const authorization=scope?.headers?.get('authorization')
      if(!scope?.values || !authorization) return deny()
      const policy=resolve(scope.values)
      policy.check(scope.values,url,method)
      const extra:Record<string,string>={authorization}
      for(const [k,v] of scope.headers??[]) if(['accept','content-type','if-match','if-none-match','range','cache-control','x-request-id'].includes(k) ||
        /^x-[a-z0-9]+-token$/.test(k)) extra[k]=v
      const changed=new AbortController()
      const off=onConnectionChange(key=>{if(!key||key===scope.connection)changed.abort()})
      const offAccess=onAccessChange(()=>changed.abort())
      const release=()=>{off();offAccess()}
      const active=AbortSignal.any([lifetime,changed.signal,...(signal?[signal]:[])])
      try {
        return await forwardStream(s=>request(policy.local,url.href,method,s,extra,scope.body,scope.upload),active,release,120000,true)
      } catch(error) {release();throw error}
    }
    const socket=policies.find(m=>m.profile.socket)?.profile.socket
    if(socket) {
      if(!policies.every(m=>JSON.stringify(m.profile.socket)===JSON.stringify(socket))) deny()
      bindProfileSocket(service,lifetime,{source:pkg.code,bundle:pkg.bundle},socket,conn=>{
        if(!bound(conn)) deny()
        const policy=resolve(conn.config)
        return {root:policy.site(conn.config),local:policy.local}
      },await invoke({action:'operations',service:id}))
    }
    return {service,bound,dispatch}
  }))
}
