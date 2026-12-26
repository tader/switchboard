import { config } from '../../config.ts'
import { project, projectedForms, projectionCall, projectionFiles } from './projection.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AuthenticationPage } from '../api.ts'
import { CDP, findBrowser } from '../../authentication-browser.ts'
import { forbidden } from '../../http.ts'
import { limitedText } from '../../public-network.ts'
import { approvedRequest } from './network.ts'
import { matchesHttp, type Grant } from './permissions.ts'
import type { BrowserOperation } from './operation-policy.ts'

type Login=Extract<Grant,{type:'browser'}>
type Route=Extract<Grant,{type:'network.http'}>['rules'][number]
const stateSchema=z.strictObject({
  cookies:z.array(z.strictObject({
    name:z.string(),value:z.string().regex(/^[\x21-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4096}$/),
    expires:z.number().positive().optional(),
  })).min(1).max(24),
  local:z.array(z.tuple([z.string(),z.string().max(16384)])).max(24).optional(),
  userAgent:z.string().regex(/^[\x20-\x7e]{1,512}$/).optional(),
})
export type OperationState=z.output<typeof stateSchema>

export function validateOperationState(policy:BrowserOperation,input:unknown) {
  const state=stateSchema.parse(input)
  const names=state.cookies.map(c=>c.name)
  const keys=(state.local??[]).map(([k])=>k)
  if (new Set(names).size!==names.length || names.length!==policy.cookies.length ||
      names.some(name=>!policy.cookies.includes(name)) || new Set(keys).size!==keys.length ||
      keys.some(k=>!policy.localStorage?.includes(k)) || Buffer.byteLength(JSON.stringify(state))>128*1024)
    throw forbidden('Browser state does not match the grant')
  return state
}

export async function captureOperation(page:AuthenticationPage,frameId:string,login:Login) {
  const policy=login.operation!
  const {origin,hostname}=new URL(login.start)
  const {cookies}=await page.call('Network.getCookies',{urls:[origin+'/']})
  const selected=[]
  for (const name of policy.cookies) {
    const matches=cookies.filter((c:any)=>c.name===name && c.domain===hostname && c.secure===true &&
      c.path==='/' && !c.partitionKey && !c.partitionKeyOpaque && (c.session===true || c.expires*1000>Date.now()))
    if (matches.length!==1) return
    const [cookie]=matches
    selected.push({name,value:cookie.value,...(cookie.session?{}:{expires:cookie.expires})})
  }
  const {executionContextId}=await page.call('Page.createIsolatedWorld',{frameId,worldName:'switchboard-snapshot'})
  if (!Number.isInteger(executionContextId)) throw forbidden('Missing browser context')
  const expression=`(() => {
    if(location.origin!==${JSON.stringify(origin)} || location.pathname!==${JSON.stringify(login.complete)})return null
    const names=${JSON.stringify(policy.localStorage??[])}
    return {userAgent:navigator.userAgent,local:names.map(k=>[k,localStorage.getItem(k)]).filter(([,v])=>v!==null)}
  })()`
  const {result}=await page.call('Runtime.evaluate',{contextId:executionContextId,expression,returnByValue:true})
  if (!result?.value) return
  return validateOperationState(policy,{...result.value,cookies:selected})
}

function member(data:unknown,path:string) {
  for (const name of path.split('.')) {
    if (!data || typeof data!=='object' || !Object.hasOwn(data,name)) return
    data=(data as Record<string,unknown>)[name]
  }
  return typeof data==='string'?data:undefined
}

const routeGrant=(rule:Route):Grant[]=>[{type:'network.http',rules:[rule]}]
function readRule(url:URL):Route {
  return {origin:url.origin,local:false,methods:['GET'],path:url.pathname,query:[...url.searchParams.keys()]}
}
function validSubject(subject:unknown):subject is string {
  return typeof subject==='string' && /^[a-zA-Z0-9_-]{1,96}$/.test(subject)
}
const messageSchema=z.strictObject({
  type:z.literal('request'),url:z.string().max(8192).regex(/^\/(?!\/)/),
  method:z.enum(['GET','POST','PATCH']),body:z.string().max(192*1024).optional(),
})

// Match client intent independently of the worker-chosen destination. Neither
// a more general grant nor a second rule may fill in missing permissions.
function availableRoutes(grants:Grant[],origin:string,incoming:string,path:string) {
  return grants.flatMap(g=>g.type==='network.http'?g.rules:[]).filter(rule=>{
    if (!rule.viaBrowser || rule.origin!==origin || !rule.incoming?.some(m=>m===incoming)) return false
    const match=rule.viaBrowser.incomingPath
    if (!match) return true
    const parts=path.split('/')
    const pattern=match.split('/')
    return pattern.length===parts.length && pattern.every((part,i)=>part==='{uuid}'
      ? /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(parts[i]) : part===parts[i])
  })
}
export function operationRoutes(grants:Grant[],origin:string,incoming:string,path:string) {
  const routes=availableRoutes(grants,origin,incoming,path)
  const spent=new Map<Route,number>()
  return (input:unknown)=>{
    const {url,method,body}=messageSchema.parse(input)
    let payload=body
    const raw=origin+url
    const matching=routes.filter(r=>matchesHttp(routeGrant(r),raw,method,false))
    if (matching.length!==1 || new URL(raw).origin!==origin) throw forbidden('Browser destination denied')
    const [rule]=matching
    if (method==='GET') {
      if (body!==undefined) throw forbidden('Unexpected body')
    } else {
      const count=spent.get(rule)??0
      if (!body || count>=(rule.maxPosts??1)) throw forbidden('Browser operation denied')
      const data=rule.form ? undefined : JSON.parse(body)
      // Serialize the validated JSON so duplicate discriminator keys cannot
      // acquire a different meaning at the upstream parser.
      if (!rule.form) payload=JSON.stringify(data)
      if (rule.form && [...new URLSearchParams(body).keys()].some(key=>key.toLowerCase()==='_method'))
        throw forbidden('Method override denied')
      const single=rule.viaBrowser!.singleItem
      if (single && (!Array.isArray(data) || data.length!==1 || data[0]?.[single.key]!==single.value))
        throw forbidden('Body is outside the approved operation')
      spent.set(rule,count+1)
    }
    return {rule,url:new URL(raw),method,body:payload}
  }
}

type Request=ReturnType<ReturnType<typeof operationRoutes>>
type PageState={subject:string;headers:Record<string,string>}

async function readPage(page:AuthenticationPage,origin:string,policy:BrowserOperation,signal:AbortSignal):Promise<PageState> {
  const expression=`(()=>{
    if (location.origin!==${JSON.stringify(origin)} || location.pathname!==${JSON.stringify(policy.page)}) return null
    const first=paths=>{
      for (const path of paths) {
        let v=window
        for(const key of path.split('.')) {
          if(!v || typeof v!=='object'){v=undefined;break}
          v=Object.getOwnPropertyDescriptor(v,key)?.value
        }
        if(typeof v==='string' && v && v.length<=8192) return v
      }
    }
    const subject=first(${JSON.stringify(policy.subject)})
    const headers={}
    for(const {name,fields} of ${JSON.stringify(policy.headers)}) headers[name]=first(fields)
    return {subject,headers}
  })()`
  const deadline=Date.now()+8000
  while (Date.now()<deadline) {
    signal.throwIfAborted()
    const reply=await page.call('Runtime.evaluate',{expression,returnByValue:true})
    const data=reply?.result?.value
    if (validSubject(data?.subject) && policy.headers.every(h=>h.path || data.headers?.[h.name]))
      return z.strictObject({subject:z.string(),headers:z.record(z.string(),z.string().regex(/^[\x20-\x7e]{1,8192}$/))}).parse(data)
    await delay(150,undefined,{signal})
  }
  throw forbidden('Browser account unavailable')
}

function activeCookie(state:OperationState) {
  if (state.cookies.some(c=>c.expires!==undefined && c.expires*1000<=Date.now()))
    throw forbidden('Browser session expired')
  return state.cookies.map(c=>c.name+'='+c.value).join('; ')
}

// One invocation, one temporary profile. The page has no general network
// transport. Only the approved document and host-initiated requests are
// fulfilled via the normal address-pinned HTTPS transport.
async function openOperation(login:Login,raw:OperationState,signal:AbortSignal,expected:string|undefined,send:typeof approvedRequest,files?:ReturnType<typeof projectionFiles>) {
  const policy=login.operation!
  const {origin,host}=new URL(login.start)
  const state=validateOperationState(policy,raw)
  const pageUrl=files?.url??new URL(policy.page,origin)
  const ua:Record<string,string>=state.userAgent?{'user-agent':state.userAgent}:{}
  const doc=await send(routeGrant(readRule(pageUrl)),pageUrl.href,signal,'GET',undefined,activeCookie(state),undefined,false,undefined,undefined,ua,true)
  if (!doc.ok || doc.redirected) {
    await doc.body?.cancel()
    throw forbidden('Browser document rejected')
  }
  const html=await limitedText(doc,2*1024*1024)
  // Use the system Chrome sandbox profile for disposable Linux sessions.
  const executable=await findBrowser(undefined,process.platform==='linux'?'chrome':undefined)
  signal.throwIfAborted()
  const directory=await mkdtemp(join(tmpdir(),'operation-browser-'))
  let browser:CDP|undefined
  const stop=()=>{void browser?.close()}
  const close=async()=>{
    signal.removeEventListener('abort',stop)
    await browser?.close()
    await rm(directory,{force:true,recursive:true,maxRetries:3})
  }
  try {
    signal.throwIfAborted()
    browser=new CDP(executable,directory,{headless:true,extraArgs:[
      '--host-resolver-rules=MAP * ~NOTFOUND','--disable-extensions','--disable-sync',
      '--proxy-server=http://blocked.invalid:1','--proxy-bypass-list=<-loopback>',
    ]})
    signal.addEventListener('abort',stop,{once:true})
    const page=await browser.page('about:blank')
    await page.call('Page.enable')
    await page.call('Network.setBypassServiceWorker',{bypass:true})
    await page.call('Fetch.enable')
    let initial=true
    let pending:{nonce:string;url:string;method:string;run:()=>Promise<Response>}|undefined
    browser.subscribe(event=>{
      if (event.sessionId!==page.sessionId || event.method!=='Fetch.requestPaused') return
      const {request,requestId,resourceType}=event.params
      const reject=()=>page.call('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'}).catch(()=>{})
      void (async()=>{
        if (initial && resourceType==='Document' && request.method==='GET' && request.url===pageUrl.href) {
          initial=false
          const csp="default-src 'none'; script-src 'unsafe-inline'"+(files?.assets.size?" 'self'":'')+"; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'; sandbox allow-same-origin allow-scripts"
          return page.call('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[
            {name:'content-type',value:'text/html; charset=utf-8'},{name:'content-security-policy',value:csp},
          ],body:Buffer.from(html).toString('base64')})
        }
        const asset=files?.assets.get(request.url)
        if (!initial && asset && request.method==='GET' && resourceType==='Script')
          return page.call('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[
            {name:'content-type',value:'text/javascript; charset=utf-8'},
          ],body:asset.toString('base64')})
        const ticket=pending
        if (!ticket || request.url!==ticket.url || request.method!==ticket.method ||
            !Object.entries(request.headers).some(([k,v])=>k.toLowerCase()==='x-switchboard-intent' && v===ticket.nonce))
          return reject()
        pending=undefined
        signal.throwIfAborted()
        const response=await ticket.run()
        const body=response.ok ? await limitedText(response,240*1024) : ''
        if (!response.ok) await response.body?.cancel()
        signal.throwIfAborted()
        return page.call('Fetch.fulfillRequest',{requestId,responseCode:response.status>=300 && response.status<400?502:response.status,
          body:Buffer.from(body).toString('base64')})
      })().catch(reject)
    })
    if (state.local?.length) await page.call('Page.addScriptToEvaluateOnNewDocument',{
      source:`if(location.origin===${JSON.stringify(origin)})for(const [key,value] of ${JSON.stringify(state.local)})localStorage.setItem(key,value)`,
    })
    await page.call('Page.navigate',{url:pageUrl.href})
    const data=await readPage(page,origin,policy,signal)
    if (expected!==undefined && data.subject!==expected) throw forbidden('Browser account changed')
    const secrets=[...state.cookies.map(c=>c.value),...state.local?.map(([,value])=>value)??[],...Object.values(data.headers)].filter(Boolean)
    const check=(text:string)=>{if(secrets.some(value=>text.includes(value)))throw forbidden('Browser response contained reserved data')}
    check(data.subject)
    const {frameTree}=await page.call('Page.getFrameTree')
    const world=await page.call('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName:'switchboard-operation'})
    if (!Number.isInteger(world.executionContextId)) throw forbidden('Missing operation context')
    const request=async({url,rule,method,body}:Request)=>{
      signal.throwIfAborted()
      const headers:Record<string,string>={...ua,accept:'application/json'}
      for (const h of policy.headers) {
        if (h.path && !url.pathname.startsWith(h.path)) continue
        if (!data.headers[h.name]) throw forbidden('Required browser header unavailable')
        headers[h.name]=data.headers[h.name]
      }
      if (body) {
        headers['content-type']=rule.form?'application/x-www-form-urlencoded':'application/json'
        headers.origin=origin
      }
      const nonce=randomUUID()
      // Only a nonce crosses the page request boundary. The host supplies
      // the approved payload and headers independently of browser input.
      pending={nonce,url:url.href,method,run:()=>send(routeGrant(rule),url.href,signal,method,body,
        activeCookie(state),undefined,false,undefined,undefined,headers,true)}
      const expression=`(async()=>{
        if(location.href!==${JSON.stringify(pageUrl.href)})return null
        const res=await fetch(${JSON.stringify(url.href)},{
          method:${JSON.stringify(method)},credentials:'omit',redirect:'error',
          headers:{'x-switchboard-intent':${JSON.stringify(nonce)}}
        })
        return {status:res.status,text:await res.text()}
      })()`
      const reply=await page.call('Runtime.evaluate',{expression,contextId:world.executionContextId,returnByValue:true,awaitPromise:true})
      signal.throwIfAborted()
      const result=reply?.result?.value
      if (reply.exceptionDetails || typeof result?.text!=='string' || pending) throw forbidden('Operation failed')
      check(result.text)
      // Escaped JSON values may differ from the literal bytes on the wire.
      let decoded:unknown
      try { decoded=JSON.parse(result.text) } catch {}
      if (decoded!==undefined) check(JSON.stringify(decoded))
      return new Response(result.status>=400 || [204,205].includes(result.status)?null:result.text,{status:result.status})
    }
    const url=new URL(policy.identity.path.replace('{subject}',data.subject),origin)
    const response=await request({method:'GET',url,rule:readRule(url),body:undefined})
    if (!response.ok) throw forbidden('Account check failed')
    const record=await response.json()
    const {identity}=policy
    const label=identity.label.map(key=>member(record,key)).find(Boolean)
    const flag=identity.reject && member(record,identity.reject.field)
    if (!label || label.length>256 || member(record,identity.id)!==data.subject ||
        (identity.reject && (!flag || flag===identity.reject.value))) throw forbidden('Invalid browser account')
    check(label)
    const projection=async(stage:'read'|'build'|'confirm',payload?:unknown)=>{
      if (!files) throw forbidden('No projected page')
      return project(page,files,check,signal,stage,payload)
    }
    return {close,request,projection,subject:data.subject,account:{id:host+':'+data.subject,label}}
  } catch (error) {
    await close()
    throw error
  }
}

export async function checkOperation(login:Login,state:OperationState,signal:AbortSignal,expectedSubject?:string,send=approvedRequest) {
  const {close,subject,account}=await openOperation(login,state,signal,expectedSubject,send)
  await close()
  return {subject,account}
}

export function operationWorker(login:Login,state:OperationState,subject:string,grants:Grant[],method:string,path:string,send=approvedRequest,root=config.dataDir) {
  if (!validSubject(subject) || !login.operation) throw forbidden('Missing browser account')
  const {origin}=new URL(login.start)
  const match=operationRoutes(grants,origin,method,path)
  const policy=login.operation
  const mayBuild=method==='POST' && availableRoutes(grants,origin,method,path).some(r=>r.viaBrowser?.projectForm)
  let current:ReturnType<typeof openOperation>|undefined
  let pageId:string|undefined,built=false,ready=false
  const forms:{path:string;body:string}[]=[]
  return {
    linked:{origin,account:{id:subject},operation:{version:1,page:login.operation.page}},
    async request(input:unknown,signal:AbortSignal) {
      const message=messageSchema.parse(input)
      if (message.url.startsWith('/.projection/')) {
        if (!policy.projection) throw forbidden('Projection denied')
        const call=projectionCall(policy.projection,message)
        if (call.stage==='read') {
          if (pageId) throw forbidden('Page already projected')
          const files=projectionFiles(root,origin,policy,call.id)
          await (await current)?.close()
          pageId=call.id
          current=openOperation(login,state,signal,subject,send,files)
          const model=await (await current).projection('read')
          ready=true
          return Response.json(model)
        }
        if (!mayBuild || !ready || built || !current || call.id!==pageId) throw forbidden('Projection changes denied')
        built=true
        const payload=projectedForms.parse(await (await current).projection('build',call.values))
        forms.push(...payload.forms)
        return Response.json(payload.value)
      }
      const operation=match(message)
      const form=operation.rule.viaBrowser?.projectForm
      if (form) {
        const approved=forms.shift()
        if (!approved || approved.path!==operation.url.pathname+operation.url.search || approved.body!==operation.body) {
          forms.length=0
          throw forbidden('Form differs from approved projection')
        }
      }
      current??=openOperation(login,state,signal,subject,send)
      const page=await current
      try {
        const result=await page.request(operation)
        if (!form) return result
        if (!result.ok) { forms.length=0; return result }
        const confirmation=await page.projection('confirm',await result.text())
        if (!confirmation.confirmed) forms.length=0
        return Response.json(confirmation)
      } catch(error) {
        forms.length=0
        throw error
      }
    },
    async close(){await (await current?.catch(()=>undefined))?.close()},
  }
}
