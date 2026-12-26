import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {z} from 'zod'
import {sha256} from '../../crypto.ts'
import {forbidden} from '../../http.ts'
import {limitedText} from '../../public-network.ts'
import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange} from '../../connection-events.ts'
import type {AuthMethod,Connection,Field,ServiceDefinition} from '../api.ts'
import type {isolatedPackage} from './approval.ts'
import {approvedRequest} from './network.ts'
import {runIsolated} from './run.ts'
import {forwardStream} from './stream.ts'
import {parseReference} from './host-api.ts'
import type {Upload} from './upload.ts'

type Package=ReturnType<typeof isolatedPackage>
type Values=Record<string,any>
const token=z.string().max(16384).regex(/^[a-zA-Z0-9._~+/-]+=*$/)
const label=z.string().min(1).max(256)
const identity=z.strictObject({id:label,label,avatarUrl:z.string().url().startsWith('https://').max(2048).optional()})
const pin=z.union([z.number().int().positive(),z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)])
const pending=z.strictObject({id:pin,clientId:z.uuid()})
function deny():never {throw forbidden('Invalid pairing or unapproved server')}
function urlFor(root:string,route:{path:string;query?:Record<string,string>}) {
  const url=new URL(root+route.path)
  for(const [k,v] of Object.entries(route.query??{})) url.searchParams.set(k,v)
  return url.href
}

export function pairingPolicy(pkg:Package) {
  const grant=pkg.declaration.required[0]
  if(grant.type!=='network.http'||!grant.rules[0]?.pairing) return deny()
  const rule=grant.rules[0],p=rule.pairing!,root=rule.origin
  const modes=['account']
  if(pkg.tenants?.length) modes.push('approved')
  if(pkg.review.candidate.grants.some(g=>g.type==='network.connect')) modes.push('internet')
  if(pkg.review.candidate.grants.some(g=>g.type==='network.local')) modes.push('local')
  function methodId(name:string) {
    if(![p.manual,p.browser,p.device].some(m=>m.id===name)) deny()
    return 'pair-'+sha256(JSON.stringify([pkg.identity,rule,name])).slice(0,32)
  }
  function server(mode:string,input?:string) {
    if(!modes.includes(mode)) return deny()
    if(!input) return undefined
    const text=input.trim().replace(/\/+$/,'')
    const url=URL.parse(text)
    if(!url || mode==='account' || url.username || url.password || url.origin===root ||
      (url.protocol!=='https:' && !(mode==='local' && url.protocol==='http:')) ||
      url.href!==(text===url.origin?text+'/':text) || /[?#%\\]/.test(text) ||
      !/^\/[A-Za-z0-9._~/-]*$/.test(url.pathname) || url.pathname.includes('//') ||
      (mode==='approved' && !pkg.tenants?.includes(url.origin))) return deny()
    return text
  }
  function bind(name:string,values:Values,clientId:string) {
    const mode=values.mode??'account'
    const serverUrl=server(mode,values.serverUrl)
    const aliases=values.aliases===true
    if(aliases && (!p.suffixes.length || !modes.includes('internet'))) deny()
    const method=methodId(name)
    return {method,clientId:z.uuid().parse(clientId),mode:serverUrl?mode:'account',serverUrl,aliases,
      serverName:values.serverName?label.parse(values.serverName):undefined}
  }
  function base(values:Values) {return server(values.mode,values.serverUrl)??root}
  function hosts(values:Values) {
    const allowed=[new URL(root).host,new URL(base(values)).host]
    if(values.aliases===true) {
      if(!modes.includes('internet')) deny()
      allowed.push(...p.suffixes.map(domain=>'*.'+domain))
    }
    return [...new Set(allowed)]
  }
  function check(values:Values,url:URL,method:string) {
    if(!rule.methods.some(m=>m===method) || url.username || url.password || url.href.includes('#') ||
      [...url.searchParams.keys()].some(k=>/^(?:\$httpmethod|_method)$/i.test(k))) deny()
    const target=new URL(base(values))
    if(values.serverUrl && url.origin===target.origin) {
      if(target.pathname!=='/' && ((url.pathname!==target.pathname && !url.pathname.startsWith(target.pathname+'/')) ||
        /%(?:25|2e|2f|5c)/i.test(url.pathname)||url.pathname.includes('//'))) deny()
      return {local:values.mode==='local',server:true}
    }
    if(url.origin!==root && !(values.aliases===true && modes.includes('internet') && url.protocol==='https:' &&
      p.suffixes.some(domain=>url.host.endsWith('.'+domain)))) deny()
    return {local:false,server:false}
  }
  return {p,root,modes,methodId,server,bind,base,hosts,check}
}

export function pairingService(id:string,name:string,pkg:Package,lifetime:AbortSignal,send=approvedRequest) {
  const {p,root,modes,methodId,server,bind,base,hosts,check}=pairingPolicy(pkg)
  const deadline=(timeout=20000)=>AbortSignal.any([lifetime,AbortSignal.timeout(timeout)])
  const request=(local:boolean,url:string,method:string,signal:AbortSignal,headers:Record<string,string>,body?:string|Uint8Array|null,upload?:Upload)=>
    send([{type:local?'network.local':'network.connect'}],url,signal,method,body,undefined,undefined,!!upload,upload,undefined,
      {'user-agent':'switchboard',accept:'application/json','accept-encoding':'identity',...headers},true)
  const invoke=(args:object)=>runIsolated({source:pkg.code,bundle:pkg.bundle,args,signal:lifetime})
  function headers(clientId:string,credential?:string) {
    const values:Record<string,string>={[p.productHeader]:'Switchboard',[p.clientHeader]:z.uuid().parse(clientId)}
    if(credential) values[p.tokenHeader]=token.parse(credential)
    return values
  }
  async function json(url:string,client:string,credential?:string,verb='GET') {
    lifetime.throwIfAborted()
    const response=await request(false,url,verb,deadline(),headers(client,credential))
    if(!response.ok) {await response.body?.cancel();throw forbidden('Account request rejected')}
    const text=await limitedText(response,512*1024)
    lifetime.throwIfAborted()
    try {return JSON.parse(text)} catch {return deny()}
  }
  const fields:Field[]=[
    {key:'mode',label:'Server access',type:'select',default:'account',options:modes.map(value=>({value,
      label:value==='account'?'Account only':value==='approved'?'Approved public HTTPS servers':value==='local'?'Local network':'Public internet'}))},
    {key:'serverUrl',label:'Server URL',type:'url',description:'Leave blank to discover a server in the selected network. A manually chosen server may receive the account token. Local HTTP is unencrypted.'},
  ]
  if(p.suffixes.length && modes.includes('internet')) fields.push({key:'aliases',type:'boolean',default:false,
    label:'Also send the account token to public HTTPS subdomains of '+p.suffixes.join(', ')})
  async function discover(clientId:string,credential:string,values:Values) {
    const mode=values.mode??'account'
    const wanted=server(mode,values.serverUrl)
    if(mode==='account') return {}
    const data=await json(urlFor(root,p.registry),clientId,credential).catch(()=>[])
    lifetime.throwIfAborted()
    if(!Array.isArray(data)) return deny()
    const f=p.resources
    const candidates:{url:string;name:string;key?:string;metadata:object}[]=[]
    for(const entry of data.slice(0,128)) {
      if(!Array.isArray(entry?.[f.connections])) continue
      for(const item of entry[f.connections].slice(0,32)) {
        let url
        try {url=server(mode,item[f.url])} catch {continue}
        if(!url) continue
        const key=token.safeParse(entry[f.token])
        const metadata={kind:String(entry[f.kind]??'').slice(0,256),owned:!!entry[f.owned],
          local:!!item[f.local],relay:!!item[f.relay],secure:url.startsWith('https://')}
        candidates.push({url,key:key.success?key.data:undefined,name:String(entry[f.name]??'').slice(0,256),metadata})
        if(candidates.length>=256) break
      }
      if(candidates.length>=256) break
    }
    // The worker can order existing candidates, never provide a URL or token.
    const indexes=z.array(z.number().int().nonnegative().max(255)).max(256).parse(await invoke({
      action:'rank',resources:candidates.map(c=>c.metadata),
    }))
    const probing=deadline(15000)
    for(const index of new Set(indexes)) {
      const match=candidates[index]
      if(!match || (wanted && wanted!==match.url)) continue
      // An automatic probe requires a server-specific token from the trusted registry.
      if(!wanted) {
        if(probing.aborted) break
        if(!match.key) continue
        const response=await request(mode==='local',match.url+p.probe,'GET',AbortSignal.any([probing,deadline(3000)]),headers(clientId,match.key)).catch(()=>undefined)
        lifetime.throwIfAborted()
        await response?.body?.cancel()
        if(!response?.ok) continue
      }
      return {serverUrl:match.url,serverName:match.name,serverToken:match.key}
    }
    return {serverUrl:wanted}
  }
  async function finish(method:string,client:string,raw:unknown,values:Values) {
    const credential=token.parse(raw)
    const profile=await json(root+p.account,client,credential)
    const user=Object.fromEntries(p.publicFields.flatMap(k=>typeof profile?.[k]==='string'?[[k,profile[k].slice(0,2048)]]:[]))
    const {serverUrl,serverName,serverToken}=await discover(client,credential,values)
    if([credential,serverToken].some(s=>s && JSON.stringify({user,serverName}).includes(s))) deny()
    const account=identity.parse(await invoke({action:'account',user,serverName}))
    lifetime.throwIfAborted()
    return {account,credentials:{token:credential,serverToken},config:bind(method,{...values,serverUrl,serverName},client)}
  }
  const status=async(state:z.infer<typeof pending>)=>(await json(root+p.poll+'/'+state.id,state.clientId))?.[p.response.token]
  const methods:AuthMethod[]=[p.browser,p.device,p.manual].map(spec=>{
    const manual=spec===p.manual,device=spec===p.device
    const method=methodId(spec.id)
    return {id:method,name:spec.label,deviceVerification:device,fields:manual?[...fields,{key:'token',type:'secret',label:'Account token',required:true}]:fields,
      async connect(args) {
        const clientId=args.connection?.config.clientId??randomUUID()
        server(args.config.mode??'account',args.config.serverUrl)
        if(manual) return finish(spec.id,clientId,args.config.token,args.config)
        const data=await json(urlFor(root,device?p.device.start:p.browser.start),clientId,undefined,'POST')
        const step=pending.parse({clientId,id:data[p.response.id]})
        const code=label.parse(data[p.response.code])
        if(device) return {pending:step,device:{userCode:code,verificationUri:p.device.verification,interval:2,
          expiresIn:z.number().int().positive().max(3600).catch(900).parse(data[p.response.expires])}}
        const callback=new URL(args.callbackUrl)
        callback.searchParams.set('state',args.state)
        const keys=p.browser.redirect
        const url=new URL(p.browser.authorize)
        url.hash='?'+new URLSearchParams({[keys.client]:clientId,[keys.code]:code,
          [keys.callback]:callback.href,[keys.product]:'Switchboard'})
        return {pending:step,redirect:url.href}
      },
      callback:spec===p.browser?async args=>{
        const state=pending.parse(args.pending)
        for(let i=0;i<6;i++) {
          const key=await status(state)
          if(key) return finish(spec.id,state.clientId,key,args.config)
          await delay(1000,undefined,{signal:lifetime})
        }
        throw forbidden('Pairing incomplete')
      }:undefined,
      poll:device?async args=>{
        const state=pending.parse(args.pending)
        const key=await status(state)
        return key?finish(spec.id,state.clientId,key,args.config):{wait:true}
      }:undefined,
      authorize(req,conn) {
        if(!bound(conn) || conn.methodId!==method) deny()
        const route=check(conn.config,req.url,req.method)
        const key=route.server?(conn.credentials.serverToken??conn.credentials.token):conn.credentials.token
        for(const [k,v] of Object.entries(headers(conn.config.clientId,token.parse(key)))) req.headers.set(k,v)
        if(!req.headers.has('accept')) req.headers.set('accept','application/json')
      }}
  })
  function bound(conn:Connection) {
    if(lifetime.aborted || conn.serviceId!==id || conn.config.method!==conn.methodId || !methods.some(m=>m.id===conn.methodId)) return false
    try {hosts(conn.config);return z.uuid().safeParse(conn.config.clientId).success} catch {return false}
  }
  let cache:{at:number;doc:object}|undefined
  const service:ServiceDefinition={id,name,authMethods:methods,baseUrl:conn=>base(conn.config),allowedHosts:conn=>hosts(conn.config),
    async openapi(conn) {
      if(!bound(conn)||!conn.config.serverUrl) return
      if(cache && Date.now()-cache.at<86400000) return cache.doc
      const response=await request(false,p.reference,'GET',deadline(60000),{accept:'*/*'})
      if(!response.ok) {await response.body?.cancel();throw forbidden('Reference unavailable')}
      const parsed=parseReference(await limitedText(response,32*1024*1024),'yaml')
      if(!parsed?.paths) return deny()
      const doc={...parsed,servers:[{url:'/'}]}
      delete doc.host
      delete doc.schemes
      delete doc.basePath
      cache={at:Date.now(),doc}
      return doc
    }}
  async function dispatch(url:URL,method:string,signal?:AbortSignal,scope?:{headers?:Headers;connection:string;values?:Values;body?:string|Uint8Array|null;upload?:Upload}) {
    if(!scope?.values || !scope.headers?.has(p.tokenHeader)) return deny()
    const route=check(scope.values,url,method)
    const extra:Record<string,string>={}
    for(const [k,v] of scope.headers) if(['accept','content-type','if-match','if-none-match','range','cache-control',
      p.clientHeader,p.productHeader,p.tokenHeader].includes(k)) extra[k]=v
    const changed=new AbortController()
    const off=onConnectionChange(key=>{if(!key||key===scope.connection)changed.abort()})
    const offAccess=onAccessChange(()=>changed.abort())
    const release=()=>{off();offAccess()}
    const active=AbortSignal.any([lifetime,changed.signal,...(signal?[signal]:[])])
    try {
      return await forwardStream(s=>request(route.local,url.href,method,s,extra,scope.body,scope.upload),active,release,120000,true)
    } catch(error) {release();throw error}
  }
  return {service,bound,dispatch}
}
