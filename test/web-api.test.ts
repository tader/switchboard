import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {permissionSchema,matchesHttp,reviewUpdate} from '../server/plugins/sandbox/permissions.ts'
import {webApiService} from '../server/plugins/sandbox/web-api.ts'
import type {isolatedPackage} from '../server/plugins/sandbox/approval.ts'
import type {Connection,ConnectArgs} from '../server/plugins/api.ts'

const origin='https://api.example.org',issuer='https://login.example.org'
const resource={backend:'alternate',origin:'https://other.example.org',scopes:['extra']}
const account={
  format:'web/v1',issuer,tokenPath:'/token',capturePaths:['/token'],
  clients:[{id:'sample',origins:['https://app.example.org']}],
  tenantClaim:'realm',subjectClaim:'user',identity:{id:'subject',labels:['name']},
  scopes:['profile','offline'],audiences:[resource],
}
const routes=[{prefixes:['/notes'],read:['Read','Edit'],write:['Edit']}]
const webApi={service:'sample',backend:'primary',identityPath:'/v1/self',identityScope:'Profile',account,
  app:{owner:'sample',authorizePath:'/authorize',devicePath:'/code',verification:[issuer],tenant:'general',
    scopes:['Profile'],products:['child']},
  access:[{value:'read',label:'Read',scopes:['Read']},{value:'edit',label:'Edit',scopes:['Edit']}],
  implications:{Edit:['Read']},routes,fallback:{...resource,path:'/v2',routes}}
function make(api=webApi) {
  return {version:1,required:[{type:'network.http',rules:[{origin,path:'/v1',methods:['GET','POST','DELETE'],webApi:api}]}]}
}
function setup(api=webApi,repo='test/sample') {
  const declaration=permissionSchema.parse(make(api))
  const identity=JSON.stringify([api.service,repo,'plugins/'+api.service])
  const review=reviewUpdate(undefined,identity,declaration)
  return {identity,declaration,review,dependencies:api.service===api.app.owner?[]:[api.app.owner]} as unknown as ReturnType<typeof isolatedPackage>
}
const req=(url:string,method='GET')=>({url:new URL(url),method,headers:new Headers()})
const args:ConnectArgs={config:{access:'read'},callbackUrl:'https://local.example.org/callback',state:'test'}
const app={clientId:'client',secret:'private'}
test('application reuse requires matching authority, product and repository',async()=>{
  assert.equal(matchesHttp(setup().declaration.required,origin+'/v1','GET',false),false)
  const controller=new AbortController()
  const main=await webApiService('sample','Sample',setup(),controller.signal,app)
  const child={...webApi,service:'child'}
  const add=(p:ReturnType<typeof setup>)=>webApiService('child','Child',p,controller.signal,{},()=>({services:[main.service]}))
  const result=await add(setup(child))
  const step=await result.service.authMethods[1].connect(args)
  assert.ok('redirect' in step && step.redirect.startsWith(issuer+'/general/authorize?'))
  assert.doesNotMatch(JSON.stringify(step),/private/)
  await assert.rejects(add(setup(child,'another/repo')))
  await assert.rejects(add(setup({...child,service:'other'})))
  await assert.rejects(add(setup({...child,account:{...account,issuer:'https://other-login.example.org'}})))
  assert.equal(permissionSchema.safeParse(make({...webApi,fallback:{...webApi.fallback,scopes:['broad']}})).success,false)
  controller.abort()
  await assert.rejects(async()=>result.service.authMethods[1].connect(args))
})

test('personal and default apps use the correct tenant and never expose the app secret to a device',async()=>{
  const controller=new AbortController()
  let expectedSecret:string|undefined,clientId='client',tenant='general'
  const {service}=await webApiService('sample','Sample',setup(),controller.signal,app,undefined,
    async(_grants,url,signal,method,body)=>{
      signal.throwIfAborted()
      if(method==='POST') {
        assert.ok(body instanceof URLSearchParams)
        assert.equal(body.get('client_secret'),expectedSecret??null)
        assert.equal(body.get('client_id'),clientId)
        if(url===issuer+'/'+tenant+'/code')
          return Response.json({device_code:'temporary',user_code:'sample',verification_uri:issuer+'/verify'})
        assert.equal(url,issuer+'/'+tenant+'/token')
        return Response.json({access_token:'access',refresh_token:'refresh',scope:'Profile Read',expires_in:3600,token_type:'Bearer'})
      }
      assert.equal(url,origin+'/v1/self')
      return Response.json({subject:'account'})
    })
  for(const auth of service.authMethods.slice(1)) {
    const device=!!auth.deviceVerification
    for(const personal of [false,true]) {
      clientId=personal?'personal':'client'
      tenant=personal?'unit.example.org':'general'
      expectedSecret=device?undefined:personal?'personal-secret':'private'
      const input={...args,config:{...args.config,...personal?{tenant,clientId,clientSecret:expectedSecret}:{}}}
      const step=await auth.connect(input)
      assert.ok('pending' in step)
      const result=device?await auth.poll!({...input,pending:step.pending}):
        await auth.callback!({...input,pending:step.pending,params:{code:'temporary'}})
      assert.ok('credentials' in result)
      const conn={...result,serviceId:service.id,methodId:auth.id} as Connection
      await auth.authorize(req(origin+'/v1/notes'),conn,{force:true})
      for(const path of ['/v1/notes/%252e%252e','/v1/notes?$httpMethod=POST','/v1/other','/v1/notes/$batch'])
        await assert.rejects(async()=>auth.authorize(req(origin+path),conn,{}))
      await assert.rejects(async()=>auth.authorize(req(origin+'/v1/notes','POST'),conn,{}))
      await assert.rejects(async()=>auth.connect({...args,config:{...args.config,tenant:'..'}}))
    }
  }
})

test('an alternate audience receives only its own resource token and read limits survive refresh',async()=>{
  const controller=new AbortController()
  const identity={tenant:randomUUID(),oid:randomUUID()},id=identity.tenant+':'+identity.oid
  const bundle={identity,clientId:'sample',origin:account.clients[0].origins[0],format:account.format,
    accessToken:'primary',refreshToken:'renew',scope:'Profile',generation:randomUUID(),expiresAt:Date.now()+3600000}
  const {service}=await webApiService('sample','Sample',setup(),controller.signal,app,undefined,
    async(_grants,url,_signal,verb,body,_cookies,_values,_stream,_upload,_check,headers)=>{
      if(verb==='POST') {
        assert.equal(url,issuer+'/'+identity.tenant+'/token')
        assert.ok(body instanceof URLSearchParams)
        assert.equal(body.get('scope'),'extra')
        return Response.json({access_token:'separate',expires_in:3600,scope:'Edit',token_type:'Bearer'})
      }
      assert.equal(url,origin+'/v1/self')
      assert.equal(headers?.authorization,'Bearer primary')
      return Response.json({subject:identity.oid})
    }, async(ref,{format})=>{
      assert.equal(ref,'ref')
      return {format,bundle,account:{id,label:'Test'}}
    })
  const auth=service.authMethods[0]
  const result=await auth.connect({...args,config:{...args.config,authenticationSource:'ref'}})
  assert.ok('credentials' in result)
  const conn={...result,serviceId:service.id,methodId:auth.id} as Connection
  const target=req(resource.origin+'/v2/notes')
  await auth.authorize(target,conn,{force:true})
  assert.equal(target.headers.get('authorization'),'Bearer separate')
  await assert.rejects(async()=>auth.authorize(req(origin+'/v1/notes'),conn,{}))
  await assert.rejects(async()=>auth.authorize(req(resource.origin+'/v2/notes','DELETE'),conn,{}))
})

test('file redirects are scoped to explicit hosts and lose authorization',async()=>{
  const {webPolicy}=await import('../server/plugins/sandbox/web-api-policy.ts')
  const {directDownload,internal}=await import('../server/plugins/sandbox/transfer.ts')
  const api={...webApi,fallback:undefined,download:{service:'download',label:'Download',request:['files',{}],
    target:['notes',{}],redirects:['cdn.example.org'],reference:'file'}}
  const policy=webPolicy(setup(api as unknown as typeof webApi))
  const signal=new AbortController().signal
  let calls=0
  let target='https://sub.cdn.example.org/signed'
  const invoke=(path:string,method='GET')=>directDownload(policy,new URL(internal+path),method,{access:'read',authenticationSource:'source'},
    'Bearer private',signal,async(_g,url,_s,_v,_b,_c,_p,_stream,_upload,_check,headers)=>{
      calls++
      if(url===origin+'/v1/notes/one') {
        assert.equal(headers?.authorization,'Bearer private')
        return Response.redirect(target)
      }
      assert.equal(url,target)
      assert.equal(headers?.authorization,undefined)
      return new Response('content')
    })
  for(const path of ['/files/%2f','/files/%252f','/files/%3a','/files/$batch','/files/one?other','/files/one/two'])
    await assert.rejects(invoke(path))
  await assert.rejects(invoke('/files/one','POST'))
  assert.equal(calls,0)
  assert.equal(await (await invoke('/files/one')).text(),'content')
  assert.equal(calls,2)
  target='https://othercdn.example.org/other'
  await assert.rejects(invoke('/files/one'))
  assert.equal(calls,3)
})

test('delegated adapter is restricted to fixed routes, owner, verb, query and access',async()=>{
  const {webPolicy}=await import('../server/plugins/sandbox/web-api-policy.ts')
  const {mappedTransfer,internal}=await import('../server/plugins/sandbox/transfer.ts')
  const path=['users',{owner:true},'notes',{}]
  const api={...webApi,fallback:undefined,mapper:{
    routes:[{path,action:'read',fixed:{fields:'title'}},{path,action:'replace'}],
    write:['edit'],owner:{path:['self'],query:{},field:'id',except:[]},
  }}
  assert.equal(permissionSchema.safeParse(make(api as unknown as typeof webApi)).success,false)
  const raw=make(api as unknown as typeof webApi)
  raw.required[0].rules[0].methods.push('PUT')
  const policy=webPolicy({...setup(),declaration:permissionSchema.parse(raw)})
  const signal=new AbortController().signal
  const url=origin+'/v1/users/one/notes/first'
  const worker={source:`export default async function(ctx,args){
    if(JSON.stringify(args).includes('private')) throw Error()
    const request=(url,method='GET',version)=>ctx.call('transfer','request',{url,method,version})
    const url=${JSON.stringify(url)}
    const denied=async result=>{try{await result}catch{return}throw Error()}
    await denied(request(url))
    await denied(request(url+'?fields=title&extra=1'))
    await denied(request(url.replace('/one/','/two/')+'?fields=title'))
    const data=await request(url+'?fields=title')
    await ctx.call('transfer','append',data.data)
    await denied(request(url,'PUT','*'))
    await request(url,'PUT','"1"')
    await denied(request(url,'PUT','"1"'))
    return {status:200,value:atob(data.data)}
  }`}
  let writes=0
  const invoke=(access:string)=>mappedTransfer(policy,worker,new URL(internal+'/save'),'POST',{access},null,'Bearer private',signal,
    async(_g,raw,_s,verb,_b,_c,_p,_stream,upload,_check,headers)=>{
      assert.equal(headers?.authorization,'Bearer private')
      if(raw===origin+'/v1/self?') return Response.json({id:'one'})
      if(verb==='GET' && raw===url+'?fields=title') return new Response('sample')
      writes++
      assert.equal(raw,url)
      assert.equal(headers?.['if-match'],'"1"')
      assert.equal(await new Response(upload!.stream).text(),'sample')
      return Response.json({})
    })
  await assert.rejects(invoke('read'))
  assert.equal(await (await invoke('edit')).json(),'sample')
  assert.equal(writes,1)
})

test('regional API sessions bind the selected user, token audience and operation before worker access',async()=>{
  const domain='files.api.example.org'
  const regional='https://west.'+domain
  const audience=resource.backend
  const relay={client:'sample',write:'edit',readPost:[],
    exchange:{origin,path:'/exchange',audience,header:'x-mode',value:'renew',result:['value'],lifetime:['ttl'],
      subject:'sub',subjectPrefix:'',zone:'zone',server:['endpoint'],domain,credential:'authorization',prefix:'Session '},
    routes:[{path:'/notes/{id}',method:'GET'},{path:'/notes/{id}',method:'POST',invoke:[{path:'/save',method:'POST'}]}]}
  const declaration=permissionSchema.parse(make({...webApi,app:undefined,fallback:undefined,relay} as unknown as typeof webApi))
  const pkg={...setup(),declaration,code:`export default async function(ctx,args) {
    if(JSON.stringify(args).includes('synthetic-secret')) throw Error()
    const issue=(url,method='GET')=>ctx.call('relay','request',{url,method})
    const deny=async result=>{try{await result}catch{return}throw Error()}
    const path='/notes/one'
    await deny(issue('https://east.${domain}'+path))
    await deny(issue(args.origin+path+'?extra=1'))
    await deny(issue(args.origin+'/notes/%2F'))
    await deny(issue(args.origin+'/other'))
    if(args.method==='GET') await deny(issue(args.origin+path,'POST'))
    const response=await issue(args.origin+path,args.method)
    await ctx.call('relay','reply',response.data)
    return {status:200}
  }`}
  const identity={tenant:randomUUID(),oid:randomUUID()}
  const session={identity,format:account.format,clientId:'sample',origin:account.clients[0].origins[0],
    refreshToken:'synthetic-secret-refresh',accessToken:'synthetic-secret-primary',expiresAt:Date.now()+3600000,scope:'Profile Edit',
    generation:randomUUID(),resources:{[audience]:{accessToken:'synthetic-secret-alt',expiresAt:Date.now()+3600000,scope:'extra'}}}
  let endpoint=regional,sub=identity.oid,token='',writes=0,reads=0,exchanges=0
  const controller=new AbortController()
  const result=await webApiService('sample','Sample',pkg,controller.signal,{},undefined,
    async(_g,raw,_signal,method,_body,_cookie,_values,_stream,_upload,_check,headers)=>{
      if(raw===origin+'/exchange') {
        exchanges++
        assert.equal(method,'POST')
        assert.equal(headers?.authorization,'Bearer synthetic-secret-alt')
        token='e30.'+Buffer.from(JSON.stringify({sub,realm:identity.tenant})).toString('base64url')+'.fixture'
        return Response.json({value:token,ttl:3600,zone:'west',endpoint})
      }
      if(method==='POST') writes++
      else reads++
      assert.equal(raw,regional+'/notes/one')
      assert.equal(headers?.authorization,'Session '+token)
      return Response.json({ok:true})
    })
  const auth=result.service.authMethods[0]
  assert.equal(auth.token,undefined)
  const conn={id:'id',name:'Sample',methodId:auth.id,serviceId:result.service.id,account:{label:'Example',id:identity.tenant+':'+identity.oid},
    config:{authenticationSource:'source',access:'read'},credentials:session} as Connection
  async function invoke(method='GET') {
    const input=req('https://isolated.invalid/save',method)
    await auth.authorize(input,conn,{})
    const context={connection:conn.id,user:'test',headers:input.headers,values:conn.config}
    const response=await result.dispatch(input.url,method,controller.signal,context)
    await assert.rejects(result.dispatch(input.url,method,controller.signal,context))
    return response.json()
  }
  await assert.rejects(invoke('POST'))
  assert.equal(exchanges,0)
  assert.deepEqual(await invoke(),{ok:true})
  assert.equal(writes,0)
  conn.config.access='edit'
  assert.deepEqual(await invoke('POST'),{ok:true})
  assert.equal(writes,1)
  endpoint=regional+'.invalid'
  await assert.rejects(invoke())
  endpoint=regional
  sub=randomUUID()
  await assert.rejects(invoke())
  assert.equal(reads,1)
})
