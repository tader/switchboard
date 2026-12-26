import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {CDP,findBrowser} from '../server/authentication-browser.ts'
import type {AuthenticationProfile} from '../server/plugins/api.ts'
import {browserAttempts,sessionHeader,signIn} from '../server/plugins/sandbox/browser.ts'
import {covers,type Grant} from '../server/plugins/sandbox/permissions.ts'

const origin='https://login.example.invalid'
const login={type:'browser',mode:'interactive',start:origin+'/login',complete:'/done',sessionCookie:'session'} as const
const api:Grant={type:'network.http',rules:[{origin,local:false,methods:['GET'],path:'/me',query:[]}]}
const cookie={name:'session',value:'synthetic',secure:true,path:'/',domain:'login.example.invalid',session:true}

test('browser may visit local destinations but session acceptance and forwarding stay scoped',async()=>{
  const visited=['http://localhost/done',origin+'/done?private=ignored']
  let requests=0
  const profile:AuthenticationProfile={id:'fixture',async run(options,operation){
    assert.equal(options.headless,false)
    const page={targetId:'t',sessionId:'s',async call(method:string){
      if(method==='Page.getFrameTree') return {frameTree:{frame:{url:visited.shift()}}}
      assert.equal(method,'Network.getCookies')
      assert.equal(visited.length,0)
      requests++
      return {cookies:[{...cookie,name:'other'},{...cookie,domain:'.example.invalid'},cookie]}
    }}
    return operation({call:async()=>assert.fail(),subscribe:()=>()=>{},exit:Promise.resolve(),page:async url=>{
      assert.equal(url,login.start)
      return page
    }},options.signal!)
  }}
  const session=await signIn(profile,login,AbortSignal.timeout(3000))
  assert.equal(requests,1)
  assert.equal(sessionHeader([login,api],session,origin+'/me','GET'),'session=synthetic')
  for(const url of [origin+'/other',origin+'/me?extra=yes','https://other.invalid/me']){
    assert.equal(sessionHeader([login,api,{type:'network.connect'}],session,url,'GET'),undefined)
  }
  assert.equal(sessionHeader([login],session,origin+'/me','GET'),undefined)
  assert.throws(()=>sessionHeader([api],session,origin+'/me','GET'))
  assert.throws(()=>sessionHeader([login,api],{...session,expires:1},origin+'/me','GET'))
  for(const change of [{complete:'/new'},{sessionCookie:'other'},{mode:'background' as const}]) {
    assert.equal(covers([login],{...login,...change}),false)
  }
})

test('cancellation and revocation interrupt browser attempts and discard pending results',async()=>{
  const lifetime=new AbortController()
  const attempts=browserAttempts(lifetime.signal)
  const signals:AbortSignal[]=[]
  const profile:AuthenticationProfile={id:'fixture',async run(options){
    signals.push(options.signal!)
    return new Promise((_,reject)=>options.signal!.addEventListener('abort',()=>reject(Error('closed'))))
  }}
  for(const id of ['cancel','revoke']) {
    const result=attempts.begin(id,profile,login,{})
    assert.ok('device' in result && result.device.browser)
    assert.equal(JSON.stringify(result).includes(login.start),false)
    assert.ok('wait' in attempts.poll(id))
    if(id==='cancel') attempts.cancel(id)
    else lifetime.abort()
    assert.ok(signals.at(-1)?.aborted)
    assert.throws(()=>attempts.poll(id))
  }
})

test('managed Chromium completes a synthetic HTTPS sign-in without contacting a provider',async t=>{
  const executable=await findBrowser(undefined,'chrome').catch(()=>undefined)
  if(!executable || process.getuid?.()===0) return t.skip('No usable browser')
  const dir=await mkdtemp(join(tmpdir(),'isolated-browser-'))
  const browser=new CDP(executable,dir,{headless:true})
  t.after(async()=>{await browser.close();await rm(dir,{recursive:true,force:true})})
  const posts:string[]=[]
  const profile:AuthenticationProfile={id:'fixture',async run(options,operation){
    const page=await browser.page('about:blank')
    await page.call('Fetch.enable')
    const off=browser.subscribe(event=>{
      if(event.method!=='Fetch.requestPaused'||event.sessionId!==page.sessionId) return
      const {requestId,request}=event.params
      if(request.method==='POST') posts.push(request.url+' '+request.postData)
      if(request.url===origin+'/form') {
        void page.call('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'text/html'}],
          body:Buffer.from('<form method="post" action="/done"><input name="user"><input type="password" name="pass"></form>').toString('base64')}).catch(()=>{})
        return
      }
      const start=request.url===login.start
      void page.call('Fetch.fulfillRequest',{requestId,responseCode:start?302:200,responseHeaders:start?
        [{name:'Location',value:origin+'/done'}]:
        [{name:'Content-Type',value:'text/html'},{name:'Set-Cookie',value:'session=synthetic; Secure; HttpOnly; Path=/'}],body:Buffer.from(
          `<script>sessionStorage.setItem("oidc.user:${origin}:sample", JSON.stringify({id_token:"id",refresh_token:"refresh",access_token:"hidden"}))</script>`
        ).toString('base64')}).catch(()=>{})
    })
    try {
      return await operation({call:async()=>assert.fail(),subscribe:()=>off,exit:browser.exit,page:async url=>{
        await page.call('Page.navigate',{url})
        return page
      }},options.signal!)
    } finally {off()}
  }}
  // Browser startup has its own CDP deadline. Start the sign-in timer after it is ready.
  await browser.ready()
  const session=await signIn(profile,{...login,mode:'background'},AbortSignal.timeout(12000))
  assert.equal(session.value,'synthetic')
  const result=await signIn(profile,{...login,sessionCookie:undefined,
    oidc:{issuer:origin,clientIds:['sample'],secret:'account'}},AbortSignal.timeout(12000))
  assert.deepEqual(JSON.parse(result.record!),{clientId:'sample',idToken:'id',refreshToken:'refresh'})
  const password={...login,start:origin+'/form',passwordForm:true as const,sessionCheck:{cookiePath:'/',path:'/me'}}
  const credentials={username:'reader',password:'example+value'}
  assert.equal(covers([password],{...password,passwordForm:undefined}),false)
  assert.equal(covers([{...password,passwordForm:undefined}],password),false)
  await assert.rejects(signIn(profile,login,AbortSignal.timeout(1000),credentials))
  await assert.rejects(signIn(profile,password,AbortSignal.timeout(1000)))
  const signed=await signIn(profile,password,AbortSignal.timeout(12000),credentials)
  assert.equal(signed.value,'synthetic')
  assert(!JSON.stringify(signed).includes(credentials.password))
  assert.deepEqual(posts,[origin+'/done user=reader&pass=example%2Bvalue'])
})

test('renewal requires an approved background procedure and a matching authorized request',async()=>{
  const {renewSession,browserBinding}=await import('../server/plugins/sandbox/browser.ts')
  const refresh={...login,mode:'background' as const,start:origin+'/renew'}
  const expired={binding:browserBinding(login),value:'old',expires:1}
  let count=0
  const profile:AuthenticationProfile={id:'fixture',async run(options,operation){
    count++
    assert.equal(options.headless,true)
    return operation({page:async url=>{
      assert.equal(url,refresh.start)
      return {sessionId:'s',targetId:'t',call:async method=>method==='Page.getFrameTree'?
        {frameTree:{frame:{url:origin+'/done'}}}:{cookies:[cookie]}}
    },call:async()=>assert.fail(),subscribe:()=>()=>{},exit:Promise.resolve()},options.signal!)
  }}
  const check=(grants:Grant[],path='/me',session=expired)=>renewSession(login,grants,session,origin+path,'GET',()=>profile,AbortSignal.timeout(2000))
  assert.equal(await check([login,api]),undefined)
  assert.equal(await check([login,refresh]),undefined)
  assert.equal(await check([login,api,{...refresh,start:'https://other.invalid/start'}]),undefined)
  assert.equal(await check([login,api,refresh],'/other'),undefined)
  assert.equal(await check([login,api,refresh],'/me',{...expired,expires:Date.now()+60000}),undefined)
  assert.equal(count,0)
  const result=await check([login,api,refresh])
  assert.equal(count,1)
  assert.equal(sessionHeader([login,api],result,origin+'/me','GET'),'session=synthetic')
})

test('interactive session storage shares only named token fields with both approvals',async()=>{
  const {runInNewContext}=await import('node:vm')
  const {browserSecret}=await import('../server/plugins/sandbox/browser.ts')
  const {permissionSchema}=await import('../server/plugins/sandbox/permissions.ts')
  const oidc={secret:'account',issuer:origin,clientIds:['client']}
  const browser={type:'browser',mode:'interactive',start:origin+'/login',complete:'/done',oidc} as const
  const secret={type:'secrets.read',name:'account'} as const
  const grants=[browser,secret]
  permissionSchema.parse({version:1,required:grants})
  for(const bad of [[browser],[{...browser,sessionCookie:'other'},secret],[{...browser,mode:'background'},secret]])
    assert.throws(()=>permissionSchema.parse({version:1,required:bad}))
  const profile:AuthenticationProfile={id:'fixture',async run(options,operation){
    const page={targetId:'t',sessionId:'s',async call(method:string,params:any){
      if(method==='Page.getFrameTree') return {frameTree:{frame:{id:'top',url:origin+'/done'}}}
      if(method==='Page.createIsolatedWorld') {
        assert.equal(params.frameId,'top')
        return {executionContextId:12}
      }
      assert.equal(method,'Runtime.evaluate')
      assert.equal(params.contextId,12)
      const location={origin,pathname:'/done'}
      const sessionStorage={getItem(key:string){
        assert.equal(key,'oidc.user:'+origin+':client')
        return JSON.stringify({id_token:'id',refresh_token:'refresh',access_token:'hidden'})
      }}
      for(const changed of [{...location,origin:'https://other.invalid'},{...location,pathname:'/else'}])
        assert.equal(runInNewContext(params.expression,{location:changed,sessionStorage}),null)
      return {result:{value:runInNewContext(params.expression,{location,sessionStorage})}}
    }}
    return operation({call:async()=>assert.fail(),subscribe:()=>()=>{},exit:Promise.resolve(),page:async()=>page},options.signal!)
  }}
  const session=await signIn(profile,browser,AbortSignal.timeout(3000))
  assert.deepEqual(JSON.parse(browserSecret(grants,session,'account')!),{clientId:'client',idToken:'id',refreshToken:'refresh'})
  const changed={...browser,oidc:{...oidc,clientIds:['other']}}
  assert.equal(covers(grants,changed),false)
  for(const denied of [[browser],[secret],[changed,secret]]) assert.equal(browserSecret(denied,session,'account'),undefined)
  assert.equal(browserSecret(grants,session,'other'),undefined)
  assert.equal(sessionHeader(grants,session,origin+'/done','GET'),undefined)
})

test('account checks bind secure scoped cookies to a reviewed page and a linked service',async()=>{
  const {permissionSchema}=await import('../server/plugins/sandbox/permissions.ts')
  const {identifySession}=await import('../server/plugins/sandbox/browser.ts')
  const sessionCheck={cookiePath:'/app/',path:'/app/account?mode=basic',extraCookies:['secondary']}
  const checked={...login,sessionCheck}
  const share={type:'network.http',rules:[{origin,handler:'request',shareWith:'reader',methods:['GET'],incoming:['GET'],path:'/app/items'}]}
  const declaration=(browser:object)=>permissionSchema.parse({version:1,required:[browser,share]})
  const allowed=declaration(checked).required
  for(const change of [{path:'//other.invalid/app/'},{path:'/admin'},{path:'/app/../outside'},
    {path:'/app/account?_method=DELETE'},{extraCookies:['session']},{extraCookies:['one','one']},{cookiePath:'/other/'}])
    assert.throws(()=>declaration({...checked,sessionCheck:{...sessionCheck,...change}}))
  assert.throws(()=>declaration({...checked,complete:undefined}))
  assert.equal(covers(allowed,{...checked,sessionCheck:{...sessionCheck,path:'/app/new'}}),false)
  const profile:AuthenticationProfile={id:'fixture',async run(options,operation){
    return operation({call:async()=>assert.fail(),subscribe:()=>()=>{},exit:Promise.resolve(),page:async()=>({
      targetId:'t',sessionId:'s',async call(method,params) {
        if(method==='Page.getFrameTree')return {frameTree:{frame:{url:origin+'/done'}}}
        assert.equal(method,'Network.getCookies')
        assert.deepEqual(params,{urls:[origin+'/app/']})
        return {cookies:[{...cookie,path:'/app'},{...cookie,path:'/app-other',value:'wrong'},
          {...cookie,name:'secondary',value:'second-value'},{...cookie,name:'unrelated',value:'ignored'}]}
      }
    })},options.signal!)
  }}
  const signal=AbortSignal.timeout(3000)
  const session=await signIn(profile,checked,signal)
  const header='session=synthetic; secondary=second-value'
  assert.equal(sessionHeader(allowed,session,origin+'/app/items','GET'),header)
  assert.equal(sessionHeader([...allowed,api],session,origin+'/me','GET'),undefined)
  const parse=async(page:string)=>{
    assert.equal(page,'example account')
    return {id:'subject',label:'Example'}
  }
  const result=await identifySession(checked,session,parse,signal,async(_,url,_signal,method,_body,cookie)=>{
    assert.equal(url,origin+sessionCheck.path)
    assert.equal(method,'GET')
    assert.equal(cookie,header)
    return new Response('example account')
  })
  assert.deepEqual(result,{subject:'subject',account:{id:'login.example.invalid:subject',label:'Example'}})
  for(const response of [new Response('second-value'),new Response('synthetic'),new Response(null,{status:302})])
    await assert.rejects(identifySession(checked,session,async()=>assert.fail(),signal,async()=>response))
  await assert.rejects(identifySession({...checked,sessionCheck:{...sessionCheck,path:'/app/new'}},session,parse,signal,async()=>assert.fail()))
})

test('checked renewal verifies the original subject and refuses a different account page',async()=>{
  const {renewSession,browserBinding}=await import('../server/plugins/sandbox/browser.ts')
  const interactive={...login,sessionCheck:{cookiePath:'/',path:'/account'}}
  const refresh={...interactive,mode:'background' as const,start:origin+'/renew'}
  const expired={binding:browserBinding(interactive),value:'previous',expires:1,subject:'one'}
  let visits=0
  const profile:AuthenticationProfile={id:'fixture',async run(options,operation){
    visits++
    assert.equal(options.headless,true)
    return operation({page:async()=>({sessionId:'s',targetId:'t',call:async method=>method==='Page.getFrameTree'?
      {frameTree:{frame:{url:origin+'/done'}}}:{cookies:[cookie]}}),
      call:async()=>assert.fail(),subscribe:()=>()=>{},exit:Promise.resolve()},options.signal!)
  }}
  const check=(id:string,grant:Grant=refresh)=>renewSession(interactive,[interactive,api,grant],expired,
    origin+'/me','GET',()=>profile,AbortSignal.timeout(2000),async page=>{
      assert.equal(page,'profile')
      return {id,label:'Example'}
    },async(_,url,_signal,method,_body,cookie)=>{
      assert.equal(url,origin+'/account')
      assert.equal(method,'GET')
      assert.equal(cookie,'session=synthetic')
      return new Response('profile')
    })
  assert.equal(await check('one',{...refresh,sessionCheck:{cookiePath:'/',path:'/other'}}),undefined)
  assert.equal(visits,0)
  await assert.rejects(check('two'),/account changed/)
  assert.equal(expired.value,'previous')
  const session=await check('one')
  assert.equal(session?.subject,'one')
  assert.equal(session?.binding,expired.binding)
  assert.equal(session?.value,'synthetic')
  const noExpiry=(status:number,id='one')=>renewSession(interactive,[interactive,api,refresh],{...expired,expires:undefined},
    origin+'/me','GET',()=>profile,AbortSignal.timeout(2000),async()=>({id,label:'Example'}),
    async(_,url,_signal,method,_body,cookie)=>{
      assert.equal(method,'GET')
      assert.equal(url,origin+'/account')
      return new Response('profile',{status:cookie==='session=previous'?status:200})
    })
  const before=visits
  assert.equal(await noExpiry(200),undefined)
  await assert.rejects(noExpiry(200,'two'),/account changed/)
  await assert.rejects(noExpiry(500),/check rejected/)
  assert.equal(visits,before)
  assert.equal((await noExpiry(401))?.subject,'one')
  assert.equal((await noExpiry(302))?.value,'synthetic')
  assert.equal(visits,before+2)
})
