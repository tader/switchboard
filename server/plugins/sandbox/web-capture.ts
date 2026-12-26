import {z} from 'zod'
import type {AuthenticationBrowser,AuthenticationPage,AuthenticationProfile} from '../api.ts'
import type {AccountPolicy} from './web-account-schema.ts'
import {forbidden} from '../../http.ts'

export const accountId=z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
export const renewalToken=z.string().min(1).max(100000)
type Capture={identity:{tenant:string;oid:string};refreshToken:string;clientId:string;origin:string}

function endpoint(raw:string,policy:AccountPolicy) {
  const url=URL.parse(raw)
  if(!url || url.origin!==policy.issuer || url.username || url.password || url.hash) return false
  const tenant=url.pathname.split('/')[1]
  return /^[a-zA-Z0-9._-]{1,128}$/.test(tenant) && policy.capturePaths.includes(url.pathname.slice(tenant.length+1))
}

// Monitor one temporary context and its descendant targets. Neither browser
// commands nor response bodies cross the worker boundary.
export function observe(browser:AuthenticationBrowser,page:AuthenticationPage,start:string,policy:AccountPolicy,signal:AbortSignal) {
  const client=policy.clients[0]
  type Candidate={url:string;form:Promise<boolean>;origin?:string;accepted?:boolean}
  return new Promise<Capture>((resolve,reject)=>{
    const targets=new Set([page.sessionId])
    const candidates=new Map<string,Candidate>()
    const origins=new Map<string,string>()
    let done=false
    const originOf=(headers:Record<string,string>)=>Object.entries(headers??{}).find(([key])=>key.toLowerCase()==='origin')?.[1]
    function finish(value?:Capture) {
      if(done) return
      done=true
      unsubscribe()
      signal.removeEventListener('abort',cancel)
      if(value) resolve(value)
      else reject(forbidden('Browser sign-in ended without verified credentials'))
    }
    function cancel(){finish()}
    const network={maxTotalBufferSize:2097152,maxResourceBufferSize:524288}
    const attach={autoAttach:true,waitForDebuggerOnStart:false,flatten:true}
    const unsubscribe=browser.subscribe(({method,sessionId,params:p})=>{
      if(done || !p) return
      if(method==='Target.detachedFromTarget' && p.sessionId===page.sessionId ||
         method==='Target.targetDestroyed' && p.targetId===page.targetId) return cancel()
      if(!targets.has(sessionId)) return
      if(method==='Target.detachedFromTarget') targets.delete(p.sessionId)
      if(method==='Target.attachedToTarget' && targets.size<64) {
        targets.add(p.sessionId)
        void browser.call('Network.enable',network,p.sessionId).then(()=>{
          if(!done && p.targetInfo?.type==='iframe') return browser.call('Target.setAutoAttach',attach,p.sessionId)
        }).catch(()=>targets.delete(p.sessionId))
      }
      const key=sessionId+':'+p.requestId
      if(method==='Network.requestWillBeSentExtraInfo') {
        const value=originOf(p.headers)
        if(value && origins.size<1024) origins.set(key,value)
      }
      if(method==='Network.requestWillBeSent') {
        candidates.delete(key)
        // CDP reuses IDs across redirects. Never associate previous
        // origin metadata with a redirected request.
        if(p.redirectResponse) {origins.delete(key);return}
        if(p.request.method!=='POST' || !endpoint(p.request.url,policy) || candidates.size>=100) return
        const form=(async()=>{
          const raw=p.request.postData??(await browser.call('Network.getRequestPostData',{requestId:p.requestId},sessionId)).postData
          if(typeof raw!=='string' || raw.length>262144) return false
          const fields=new URLSearchParams(raw)
          return !fields.has('client_secret') && fields.getAll('client_id').length===1 && fields.get('client_id')===client.id &&
            fields.getAll('grant_type').length===1 && ['authorization_code','refresh_token'].includes(fields.get('grant_type')??'')
        })().catch(()=>false)
        candidates.set(key,{form,url:p.request.url,origin:originOf(p.request.headers)})
      }
      const item=candidates.get(key)
      if(method==='Network.responseReceived' && item) {
        item.accepted=p.response.status===200 && p.response.url===item.url &&
          !p.response.fromDiskCache && !p.response.fromServiceWorker && !p.response.fromPrefetchCache
      }
      if(method!=='Network.loadingFinished' && method!=='Network.loadingFailed') return
      const origin=origins.get(key)??item?.origin
      candidates.delete(key)
      origins.delete(key)
      if(method==='Network.loadingFailed' || !item?.accepted || !origin || !client.origins.includes(origin)) return
      void (async()=>{
        if(!await item.form || done || !targets.has(sessionId)) return
        const result=await browser.call('Network.getResponseBody',{requestId:p.requestId},sessionId)
        if(done || typeof result.body!=='string' || result.body.length>700000) return
        const raw=result.base64Encoded?Buffer.from(result.body,'base64').toString():result.body
        if(Buffer.byteLength(raw)>524288) return
        const response=JSON.parse(raw)
        if(!response.refresh_token) return
        // Claims are hints from a TLS response. A subsequent API lookup
        // with a newly issued access token is required to verify the subject.
        const claims=JSON.parse(Buffer.from((response.id_token||response.access_token).split('.')[1],'base64url').toString())
        const identity={tenant:accountId.parse(claims[policy.tenantClaim]),oid:accountId.parse(claims[policy.subjectClaim])}
        finish({identity,origin,clientId:client.id,refreshToken:renewalToken.parse(response.refresh_token)})
      })().catch(cancel)
    })
    signal.addEventListener('abort',cancel,{once:true})
    if(signal.aborted) return cancel()
    void browser.exit.then(cancel,cancel)
    void (async()=>{
      await page.call('Network.enable',network)
      if(done) return
      await page.call('Target.setAutoAttach',attach)
      if(done) return
      if((await page.call('Page.navigate',{url:start})).errorText) cancel()
    })().catch(cancel)
  })
}

export function capture(profile:AuthenticationProfile,start:string,policy:AccountPolicy,headless:boolean,signal:AbortSignal) {
  return profile.run({headless,timeoutMs:headless?75000:300000,signal},async(browser,active)=>{
    const {browserContextId}=await browser.call('Target.createBrowserContext',{disposeOnDetach:true})
    async function copy(from?:string,to?:string) {
      active.throwIfAborted()
      const {cookies}=await browser.call('Storage.getCookies',{browserContextId:from})
      await browser.call('Storage.setCookies',{browserContextId:to,cookies:cookies.map(({size,session,...rest}:any)=>rest)})
    }
    try {
      await copy(undefined,browserContextId)
      const page=await browser.page('about:blank',browserContextId)
      const result=await observe(browser,page,start,policy,active)
      await copy(browserContextId)
      return result
    } finally {await browser.call('Target.disposeBrowserContext',{browserContextId}).catch(()=>{})}
  })
}
