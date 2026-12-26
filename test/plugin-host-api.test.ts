import {test} from 'node:test'
import assert from 'node:assert/strict'
import {permissionSchema} from '../server/plugins/sandbox/permissions.ts'
import {hostService,hostFields,checkApiTarget} from '../server/plugins/sandbox/host-api.ts'
import {connectionChanged} from '../server/connection-events.ts'
import type {approvedRequest} from '../server/plugins/sandbox/network.ts'

const origin='https://api.example.org'
const uploadOrigin='https://upload.example.org'
const issuer='https://login.example.org'
const signIn={authorizeUrl:issuer+'/authorize',tokenUrl:issuer+'/token',deviceUrl:issuer+'/device',
  clientCredentials:true,basic:true,scopes:['read','write'],defaults:['read']}
const api={identityPath:'/v1/me',personalToken:true,uploadOrigin,signIn}
function declaration(options:object={}) {
  return {version:1,required:[{type:'network.http',rules:[{origin,path:'/v1',methods:['GET','POST'],hostApi:api,...options}]}]}
}
function rule(options:object={}) {
  const grant=permissionSchema.parse(declaration(options)).required[0]
  if(grant.type!=='network.http')throw Error()
  return grant.rules[0]
}
const scope={connection:'one',headers:new Headers({authorization:'Bearer sample',cookie:'no','x-http-method-override':'DELETE'})}
const signal=new AbortController().signal

test('host API rules require dedicated grants, reviewed endpoints and matching path boundaries',async()=>{
  for(const options of [{local:true},{origin:'http://api.example.org'},{path:'/v2'},{bearer:'key'},
    {hostApi:{...api,signIn:{...signIn,tokenUrl:'bad'}}},{hostApi:{...api,signIn:{...signIn,defaults:['admin']}}}])
    assert.equal(permissionSchema.safeParse(declaration(options)).success,false)
  const d=declaration()
  assert.equal(permissionSchema.safeParse({...d,required:[...d.required,{type:'network.connect'}]}).success,false)
  const r=rule()
  for(const url of [origin+'/v1?%24httpMethod=POST',origin+'/v1?_METHOD=DELETE',origin+'/v11',origin+'/v1/%252f',origin+'/v1/../admin',origin+'/v1#x',issuer+'/v1',uploadOrigin+'/v1','https://user@api.example.org/v1'])
    assert.throws(()=>checkApiTarget(r,new URL(url),'GET'))
  checkApiTarget(r,new URL(uploadOrigin+'/v1/file'),'POST')
  assert.throws(()=>checkApiTarget(r,new URL(origin+'/v1'),'DELETE'))
  const local=await hostService('demo','Demo',rule({origin:'https://127.0.0.1'}),'source',signal)
  await assert.rejects(local.dispatch(new URL('https://127.0.0.1/v1'),'GET',signal,scope),/denied/)
})

test('personal token stays in host, source and application bindings cannot be reused',async()=>{
  const send:typeof approvedRequest=async(_,url,_signal,method,_body,_cookie,_values,_stream,_upload,_before,h)=>{
    assert.equal(url,origin+'/v1/me')
    assert.equal(method,'GET')
    assert.equal(h?.authorization,'Bearer sample')
    return Response.json({id:42})
  }
  const create=(source:string,client='client')=>hostService('demo','Demo',rule(),source,signal,client,'secret',send).then(host=>host.service.authMethods)
  const [token,oauth]=await create('source')
  const result=await token.connect({config:{token:'sample'}} as any) as any
  assert.deepEqual(result.config,{})
  assert.equal(result.account.id,'42')
  assert.equal(token.token,undefined)
  const req={url:new URL(origin+'/v1/me'),method:'GET',headers:new Headers()} as any
  const conn={methodId:token.id,credentials:result.credentials} as any
  await token.authorize(req,conn,{} as any)
  assert.equal(req.headers.get('authorization'),'Bearer sample')
  await assert.rejects(async()=>(await create('other'))[0].authorize(req,conn,{} as any),/Reconnect/)
  assert.notEqual(oauth.id,(await create('source','changed'))[1].id)
  const fields=(repo:string)=>hostFields({id:'demo',source:{repo,path:''},manifest:{permissions:declaration()}} as any)
  assert.equal(fields('source')[1].type,'secret')
  assert.notEqual(fields('source')[1].key,fields('other')[1].key)
})

test('code, device and app exchanges use approved endpoints and reject scope escalation',async()=>{
  let elevated=false
  const send:typeof approvedRequest=async(_,url,_signal,method,body,_cookie,_values,_stream,_upload,_before,h)=>{
    if(url===origin+'/v1/me')return Response.json({id:'account'})
    assert.equal(method,'POST')
    assert(body instanceof URLSearchParams)
    assert(!body.has('client_secret'))
    if(url===signIn.deviceUrl) return Response.json({user_code:'check',device_code:'device',verification_uri:issuer+'/check'})
    assert.equal(url,signIn.tokenUrl)
    if(!body.has('device_code'))assert.equal(h?.authorization,'Basic '+Buffer.from('client:secret').toString('base64'))
    return Response.json({access_token:'example',scope:elevated?'admin':'read'})
  }
  const [,code,device,app]=(await hostService('demo','Demo',rule(),'source',signal,'client','secret',send)).service.authMethods
  const args:any={config:{},state:'state',callbackUrl:'https://example.org/callback'}
  await assert.rejects(async()=>code.connect({...args,config:{scopes:'admin'}}),/Scope/)
  const start:any=await code.connect(args)
  const url=new URL(start.redirect)
  assert.equal(url.searchParams.get('scope'),'read')
  assert(url.searchParams.has('code_challenge'))
  const callback=()=>code.callback!({...args,pending:start.pending,params:{code:'value'}})
  assert.equal((await callback() as any).account.id,'account')
  const flow:any=await device.connect(args)
  assert.equal((await device.poll!({...args,pending:flow.pending}) as any).account.id,'account')
  assert.equal((await app.connect(args) as any).account.id,'app')
  elevated=true
  await assert.rejects(async()=>callback(),/Unexpected OAuth/)
})

test('manual redirects and errors preserve status, revoked connections stop streams',async()=>{
  let status=302
  const send:typeof approvedRequest=async(_,url,_signal,method,_body,_cookie,_values,_stream,_upload,_before,h)=>{
    assert.equal(url,origin+'/v1/items?a=b')
    assert.equal(h?.cookie,undefined)
    assert.equal(h?.['x-http-method-override'],undefined)
    return new Response('body',{status,headers:{location:'https://other.example.org/'}})
  }
  const {dispatch}=await hostService('demo','Demo',rule(),'source',signal,undefined,undefined,send)
  const run=()=>dispatch(new URL(origin+'/v1/items?a=b'),'GET',signal,scope)
  const redirect=await run()
  assert.equal(redirect.status,302)
  assert.equal(await redirect.text(),'body')
  status=403
  const refused=await run()
  assert.equal(refused.status,403)
  connectionChanged('one')
  await assert.rejects(refused.text(),/interrupted/)
})

test('fixed access choices bind account lookup, returned scopes, refresh and write access',async()=>{
  const identityOrigin='https://identity.example.org'
  const tokenUrl='https://tokens.example.org/exchange'
  const auth={authorizeUrl:issuer+'/start',tokenUrl,scopes:['profile'],offlineConsent:true,
    access:[{scope:'read',readOnly:true},{scope:'write'}]}
  const r=rule({hostApi:{identityOrigin,identityPath:'/subject',signIn:auth}})
  let granted='profile read write'
  let identified=0
  const send:typeof approvedRequest=async(_,url,_signal,method,body,_cookie,_values,_stream,_upload,_before,h)=>{
    if(url===tokenUrl){
      assert.equal(method,'POST')
      assert(body instanceof URLSearchParams)
      return Response.json({access_token:'access',refresh_token:'refresh',scope:granted})
    }
    assert.equal(url,identityOrigin+'/subject')
    assert.equal(method,'GET')
    assert.equal(h?.authorization,'Bearer access')
    identified++
    return Response.json({sub:'subject'})
  }
  const {service}=await hostService('demo','Demo',r,'source',signal,'app','secret',send)
  const [read,write]=service.authMethods
  const args:any={config:{scopes:'write'},state:'state',callbackUrl:'https://example.org/callback'}
  const start:any=await read.connect(args)
  const url=new URL(start.redirect)
  assert.equal(url.searchParams.get('scope'),'profile read')
  assert.equal(url.searchParams.get('include_granted_scopes'),'false')
  const complete=()=>read.callback!({...args,pending:start.pending,params:{code:'value'}})
  await assert.rejects(async()=>complete(),/Unexpected OAuth permissions/)
  assert.equal(identified,0)
  granted='read profile'
  const result:any=await complete()
  assert.equal(identified,1)
  const conn:any={methodId:read.id,config:{},credentials:result.credentials}
  const request:any={url:new URL(origin+'/v1/items'),method:'POST',headers:new Headers()}
  await assert.rejects(async()=>read.authorize(request,conn,{force:false}),/Read-only/)
  await assert.rejects(async()=>write.authorize(request,conn,{force:false}),/Reconnect/)
  request.method='GET'
  granted='profile write'
  await assert.rejects(async()=>read.authorize(request,conn,{force:true}),/Unexpected OAuth permissions/)
  assert.equal(request.headers.has('authorization'),false)
  granted='profile read'
  await read.authorize(request,conn,{force:true})
  assert.equal(request.headers.get('authorization'),'Bearer access')
  assert.throws(()=>checkApiTarget(r,new URL(identityOrigin+'/subject'),'GET'))
})

test('delegated sign-in pins issuer, subject, scope and endpoint and keeps signing material in the host',async()=>{
  const {generateKeyPairSync,verify}=await import('node:crypto')
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048})
  const key={type:'service_account',client_email:'app@example.org',private_key:privateKey.export({format:'pem',type:'pkcs8'}),token_uri:issuer+'/token'}
  const subject='user@example.org'
  const serviceAccount={tokenUrl:key.token_uri,access:[{scope:'read',readOnly:true},{scope:'write'}]}
  for(const invalid of [{...api,serviceAccount},{serviceAccount:{...serviceAccount,tokenUrl:origin+'/token'}},
    {serviceAccount:{...serviceAccount,access:[{scope:'one'},{scope:'one'}]}},{}])
    assert.equal(permissionSchema.safeParse(declaration({hostApi:invalid})).success,false)
  let calls=0
  let scope='read'
  const send:typeof approvedRequest=async(_,url,_signal,method,body)=>{
    calls++
    assert.equal(url,key.token_uri)
    assert.equal(method,'POST')
    assert(body instanceof URLSearchParams)
    assert.equal(body.get('grant_type'),'urn:ietf:params:oauth:grant-type:jwt-bearer')
    const [header,data,sig]=body.get('assertion')!.split('.')
    assert(verify('RSA-SHA256',Buffer.from(header+'.'+data),publicKey,Buffer.from(sig,'base64url')))
    const claims=JSON.parse(Buffer.from(data,'base64url').toString())
    assert.deepEqual(claims,{iss:key.client_email,sub:subject,scope:'read',aud:url,iat:claims.iat,exp:claims.iat+3600})
    return Response.json({access_token:'sample-'+calls,expires_in:3600,scope})
  }
  const {service}=await hostService('demo','Demo',rule({hostApi:{serviceAccount}}),'source',signal,undefined,undefined,send)
  const [read,write]=service.authMethods
  const connect=(input:object)=>read.connect({config:{key:JSON.stringify(input),subject}} as any)
  for(const invalid of [{...key,token_uri:'https://other.example.org/token'},{...key,private_key:'invalid'}])
    await assert.rejects(async()=>connect(invalid))
  assert.equal(calls,0)
  const result=await connect(key) as any
  assert.deepEqual(result.config,{subject})
  assert.equal(read.token,undefined)
  const conn={...result,methodId:read.id}
  const headers=new Headers()
  const request={url:new URL(origin+'/v1/items'),method:'GET',headers}
  const use=async(method=read,connection=conn,force=false)=>method.authorize(request as any,connection,{force} as any)
  await use()
  assert.equal(headers.get('authorization'),'Bearer sample-1')
  await assert.rejects(use(write))
  await assert.rejects(use(read,{...conn,config:{subject:'other@example.org'}}))
  request.method='POST'
  await assert.rejects(use(),/Read-only/)
  assert.equal(calls,1)
  request.method='GET'
  await use(read,conn,true)
  assert.equal(headers.get('authorization'),'Bearer sample-2')
  scope='write'
  await assert.rejects(use(read,conn,true),/Invalid service token/)
})

test('personal clients stay separate from the installed application during refresh',async()=>{
  const auth={authorizeUrl:issuer+'/start',tokenUrl:issuer+'/token',scopes:['identity'],confidential:true,
    access:[{scope:'read',readOnly:true}]}
  const r=rule({hostApi:{identityPath:'/v1/subject',signIn:auth}})
  let granted='identity read previous'
  let calls=0
  const send:typeof approvedRequest=async(_,url,_signal,method,body)=>{
    assert.equal(url,auth.tokenUrl)
    assert.equal(method,'POST')
    assert(body instanceof URLSearchParams)
    assert.equal(body.get('client_id'),'individual')
    assert.equal(body.get('client_secret'),'personal-secret')
    calls++
    return Response.json({access_token:'renewed',scope:granted})
  }
  const {service}=await hostService('demo','Demo',r,'source',signal,'admin','admin-secret',send)
  const [admin,personal]=service.authMethods
  const config={clientId:'individual',clientSecret:'personal-secret',retainedScopes:granted.split(' ')}
  const start:any=await personal.connect({config,state:'state',callbackUrl:'https://example.org/callback'} as any)
  assert.equal(new URL(start.redirect).searchParams.get('scope'),'identity read')
  assert(!start.redirect.includes('secret'))
  const conn:any={methodId:personal.id,config,credentials:{scope:granted,accessToken:'old',refreshToken:'refresh'}}
  const req:any={url:new URL(origin+'/v1/items'),method:'GET',headers:new Headers()}
  await assert.rejects(async()=>admin.authorize(req,conn,{force:true}),/Reconnect/)
  await assert.rejects(async()=>personal.authorize({...req,method:'POST'},conn,{force:true}),/Read-only/)
  assert.equal(calls,0)
  await personal.authorize(req,conn,{force:true})
  assert.equal(req.headers.get('authorization'),'Bearer renewed')
  granted+=' extra'
  await assert.rejects(async()=>personal.authorize(req,conn,{force:true}),/Unexpected OAuth permissions/)
  await assert.rejects(async()=>personal.authorize(req,{...conn,config:{...config,retainedScopes:['identity','read']}},{force:true}),/Reconnect/)
})

test('fixed profiles enforce extra scopes, exact write paths and narrow preview fields',async()=>{
  const send={scope:'submit',level:'limited',additional:['view'],writes:[{path:'/v1/items/{id}/submit',method:'POST'}]}
  const signIn={authorizeUrl:issuer+'/authorize',tokenUrl:issuer+'/token',confidential:true,
    scopes:['identity'],access:[{scope:'view',level:'view',readOnly:true},send]}
  const hostApi={identityPath:'/v1/me',signIn,preview:{path:'/v1/status',field:'state',limit:32}}
  for(const other of [{preview:{...hostApi.preview,path:'/elsewhere'}},{preview:{...hostApi.preview,limit:999}},
    ...[{additional:['identity']},{readOnly:true},{writes:[{path:'/other',method:'POST'}]}]
      .map(change=>({signIn:{...signIn,access:[{...send,...change}]}}))])
    assert.equal(permissionSchema.safeParse(declaration({hostApi:{...hostApi,...other}})).success,false)
  const {service}=await hostService('demo','Demo',rule({hostApi}),'source',signal,'app','secret',
    async()=>Response.json({access_token:'access',scope:'identity submit'}))
  const method=service.authMethods[2]
  assert.deepEqual(service.outputPreviews,[{origin,method:'GET',path:'/v1/status',fields:{state:{maxBytes:32}},
    authMethods:service.authMethods.map(m=>m.id)}])
  const args:any={config:{},state:'state',callbackUrl:'https://example.org/callback'}
  const start:any=await method.connect(args)
  assert.equal(new URL(start.redirect).searchParams.get('scope'),'identity submit view')
  await assert.rejects(async()=>method.callback!({...args,pending:start.pending,params:{code:'value'}}),/Unexpected OAuth/)
  const conn:any={methodId:method.id,config:{},credentials:{scope:'identity submit view',accessToken:'access'}}
  const request=(path:string)=>method.authorize({url:new URL(origin+path),method:'POST',headers:new Headers()},conn,{})
  await request('/v1/items/one/submit')
  for(const path of ['/v1/items/one','/v1/items/one/remove','/v1/items/a%2Fb/submit','/v1/items/a/submit/b'])
    await assert.rejects(async()=>request(path))
})
