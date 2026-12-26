import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setImmediate as tick} from 'node:timers/promises'
import {permissionSchema,matchesHttp,reviewUpdate} from '../server/plugins/sandbox/permissions.ts'
import {webAccountService,webBinding} from '../server/plugins/sandbox/web-account.ts'
import type {isolatedPackage} from '../server/plugins/sandbox/approval.ts'

const policy={
  format:'web/v1',issuer:'https://login.example.org',tokenPath:'/token',capturePaths:['/token'],
  clients:[{id:'sample',origins:['https://app.example.org']}],
  tenantClaim:'realm',subjectClaim:'user',identity:{id:'subject',labels:['name'],query:'fields=subject,name'},
  scopes:['profile','offline'],
}
const origin='https://api.example.org'
const start='https://app.example.org/sign-in'
const rule={origin,path:'/identity',methods:['GET'],webAccount:policy}
const raw={version:1,required:[{type:'network.http',rules:[rule]},{type:'browser',mode:'interactive',start}],
  optional:[{feature:'silent',reason:'Renew',grants:[{type:'browser',mode:'background',start}]}]}
const declaration=permissionSchema.parse(raw)
const review=reviewUpdate(undefined,'source',declaration)
const pkg={identity:'source',declaration,review} as ReturnType<typeof isolatedPackage>

test('a web account requires exact review and grants no worker access',()=>{
  assert.equal(matchesHttp(declaration.required,origin+'/identity','GET',false),false)
  for(const extra of [{local:true},{handler:'request'},{methods:['GET','POST']},{origin:policy.issuer}]) {
    assert.equal(permissionSchema.safeParse({...raw,required:[{type:'network.http',rules:[{...rule,...extra}]},raw.required[1]]}).success,false)
  }
  assert.equal(permissionSchema.safeParse({...raw,required:raw.required.slice(0,1)}).success,false)
  assert.equal(permissionSchema.safeParse({...raw,required:[...raw.required,{type:'network.connect'}]}).success,false)
  assert.equal(permissionSchema.safeParse({...raw,optional:[{...raw.optional[0],grants:[{type:'browser',mode:'background',start:origin+'/'}]}]}).success,false)
  const next=permissionSchema.parse(JSON.parse(JSON.stringify(raw).replace('login.example','other.example')))
  assert.equal(reviewUpdate(review.candidate,'source',next).requiresReview,true)
  assert.notEqual(webBinding(pkg).method,webBinding({...pkg,declaration:next}).method)
  assert.notEqual(webBinding(pkg).method,webBinding({...pkg,identity:'other'}).method)
})

test('temporary sign-in observes only a successful exact client exchange, validates identity and rotates in host',async()=>{
  const realm=randomUUID(),user=randomUUID()
  const controller=new AbortController()
  let calls=0,observed=0,disposed=0,failed=false,subject=user
  const {service,dispatch}=webAccountService('source','Sample',pkg,controller.signal,
    async(_grants,url,signal,method,body,_cookies,_values,_stream,_upload,_check,headers)=>{
      calls++
      if(method==='POST') {
        assert.equal(url,policy.issuer+'/'+realm+'/token')
        assert.equal(headers?.origin,policy.clients[0].origins[0])
        assert.ok(body instanceof URLSearchParams)
        assert.equal(body.get('client_id'),'sample')
        assert.equal(body.get('scope'),'profile offline')
        assert.ok(['first','rotated'].includes(body.get('refresh_token')!))
        if(failed) return Response.json({error:'interaction_required'},{status:400})
        return Response.json({access_token:'access',refresh_token:'rotated',scope:'profile',expires_in:3600,token_type:'Bearer'})
      }
      signal.throwIfAborted()
      assert.equal(url,origin+'/identity?fields=subject,name')
      assert.equal(headers?.authorization,'Bearer access')
      return Response.json({subject,name:'Example'})
    })
  const auth=service.authMethods[0]
  let event:(input:unknown)=>void
  const captureUrl=policy.issuer+'/common/token'
  function exchange(requestId:string,url:string,status=200,client='sample',sender=policy.clients[0].origins[0],cached=false) {
    const packet=(method:string,params:object)=>event({sessionId:'child',method:'Network.'+method,params:{requestId,...params}})
    packet('requestWillBeSent',{request:{url,method:'POST',headers:{Origin:sender},postData:'grant_type=refresh_token&client_id='+client}})
    packet('responseReceived',{response:{url,status,fromServiceWorker:cached}})
    packet('loadingFinished',{})
  }
  const browser={
    subscribe(fn:typeof event) {event=fn;return ()=>{}},
    exit:new Promise(()=>{}),
    async call(method:string,args:any,sessionId?:string) {
      if(method==='Target.createBrowserContext') return {browserContextId:'temporary'}
      if(method==='Storage.getCookies') return {cookies:[]}
      if(method==='Target.disposeBrowserContext') disposed++
      if(method==='Network.getResponseBody') {
        observed++
        assert.equal(args.requestId,'ok')
        assert.equal(sessionId,'child')
        const claims=Buffer.from(JSON.stringify({realm,user})).toString('base64url')
        return {body:JSON.stringify({refresh_token:'first',id_token:'a.'+claims+'.b'})}
      }
    },
    async page(url:string,context:string) {
      assert.equal(url,'about:blank')
      assert.equal(context,'temporary')
      return {sessionId:'main',targetId:'tab',async call(method:string,args:any) {
        if(method==='Page.navigate') {
          assert.equal(args.url,start)
          event({method:'Target.attachedToTarget',sessionId:'main',params:{sessionId:'child'}})
          exchange('bad1',captureUrl+'-other')
          exchange('bad2',captureUrl,401)
          exchange('bad3',captureUrl,200,'other')
          exchange('bad4',captureUrl,200,'sample','https://other.example')
          exchange('bad5',captureUrl,200,'sample',undefined,true)
          exchange('ok',captureUrl)
        }
        return {}
      }}
    },
  }
  const args:any={browserProfile:{run:(opts:any,callback:any)=>callback(browser,opts.signal)},config:{background:true}}
  assert.throws(()=>auth.connect(args))
  args.config.allowBrowser=true
  const step:any=await auth.connect(args)
  await tick()
  const result:any=await auth.poll!({...args,pending:step.pending})
  assert.equal(observed,1)
  assert.equal(disposed,1)
  assert.equal(calls,2)
  assert.equal(result.account.id,realm+':'+user)
  assert.deepEqual(result.config,{background:false})
  const conn={...result,methodId:auth.id,browserProfileId:'profile'}
  const req={method:'GET',url:new URL(origin+'/identity'),headers:new Headers()}
  await auth.authorize(req,conn,{})
  assert.equal(req.headers.get('authorization'),'Bearer access')
  assert.equal((await dispatch(req.url,'GET',undefined,req)).status,200)
  await assert.rejects(async()=>auth.authorize({...req,url:new URL(origin+'/other')},conn,{}))
  await assert.rejects(async()=>auth.authorize(req,{...conn,account:{id:'different'}},{}))
  let persisted=false
  subject=randomUUID()
  await assert.rejects(async()=>auth.authorize(req,conn,{force:true,persistCredentials:()=>{persisted=true}}))
  assert.equal(persisted,true)
  failed=true
  await assert.rejects(async()=>auth.authorize(req,conn,{force:true}),{code:'signin_required'})
  controller.abort()
  await assert.rejects(async()=>auth.authorize(req,conn,{}))
})
