import {after,test} from 'node:test'
import assert from 'node:assert/strict'
import type {approvedRequest} from '../server/plugins/sandbox/network.ts'

const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs')
const {tmpdir}=await import('node:os')
const {join}=await import('node:path')
const dir=mkdtempSync(join(tmpdir(),'api-profile-'))
process.env.SWITCHBOARD_DATA_DIR=dir
after(()=>rmSync(dir,{recursive:true,force:true}))
const {permissionSchema}=await import('../server/plugins/sandbox/permissions.ts')
const {apiProfileService,approvedProfiles}=await import('../server/plugins/sandbox/api-profiles.ts')
const origin='https://api.example.org'
const signIn={authorizeUrl:'https://login.example.org/auth',tokenUrl:'https://tokens.example.org/token',
  confidential:true,offlineConsent:true,scopes:['identity']}
const hostApi={identityOrigin:'https://login.example.org',identityPath:'/subject',signIn,
  profiles:{domain:'example.org',serviceAccounts:true},preview:{path:'/records/one',field:'state',limit:32}}
const declaration=(api:unknown)=>({version:1,required:[{type:'network.http',rules:[{
  origin,path:'/',methods:['GET','POST'],hostApi:api,
}]}]})
const grant=permissionSchema.parse(declaration(hostApi)).required[0]
if(grant.type!=='network.http')throw Error()
const rule=grant.rules[0]
const entry={kind:'oauth',origin,path:'/records',methods:['GET'],scopes:['view','list']}
const second={...entry,origin:'https://other.example.org',methods:['GET','POST']}

test('admin profiles require explicit peer domains, paths, actions and bounded scopes',()=>{
  for(const other of [{profiles:{domain:'org'}},{profiles:{domain:'other.org'}},{personalToken:true},
    {signIn:{...signIn,defaults:['identity']}},{uploadOrigin:origin},{identityOrigin:undefined}])
    assert(!permissionSchema.safeParse(declaration({...hostApi,...other})).success)
  for(const bad of [{origin:'https://api.example.org.other.net'},{origin:'https://fakeexample.org'},
    {origin:'https://example.org'},{origin:'https://api.example.org:8000'},{origin:'https://tokens.example.org'},
    {origin:'https://login.example.org'},{origin:'https://api.example.org/'},{origin:'http://api.example.org'},
    {path:'/'+'../outside'},{methods:['DELETE']},{path:'/a%2fb'},{scopes:[]},{scopes:['view identity']},
    {scopes:['identity']},{reference:{url:'https://example.org/spec?key=private',format:'json'}}])
    assert.throws(()=>approvedProfiles(rule,JSON.stringify([{...entry,...bad}])))
  assert.throws(()=>approvedProfiles(rule,JSON.stringify([entry,entry])))
  assert.throws(()=>approvedProfiles(rule,'invalid'))
  assert.deepEqual(approvedProfiles(rule,''),[])
})

test('each API profile owns its URL, exact token exchange and caller-visible methods',async()=>{
  let exchanges=0,reads=0,granted='identity list view'
  const send:typeof approvedRequest=async(_,url,_signal,method,body,_cookies,_values,_stream,_upload,_before,h)=>{
    if(url===signIn.tokenUrl){
      assert(body instanceof URLSearchParams)
      assert.equal(body.get('client_secret'),'fixture-secret')
      exchanges++
      return Response.json({access_token:'fixture-token',scope:granted})
    }
    assert.equal(h?.authorization,'Bearer fixture-token')
    if(url===hostApi.identityOrigin+'/subject')return Response.json({sub:'subject'})
    assert.equal(url,origin+'/records/one')
    reads++
    return Response.json({ok:true})
  }
  const lifetime=new AbortController()
  const make=(settings:unknown[],source='test')=>apiProfileService('suite','Suite',rule,source,
    lifetime.signal,'client','fixture-secret',JSON.stringify(settings),send)
  const empty=await make([])
  assert(empty.service.authMethods[0].unavailable)
  const {service,dispatch}=await make([entry,second])
  const [method,personal,other]=service.authMethods
  assert.equal(service.authMethods.length,4)
  assert.equal(service.outputPreviews?.length,2)
  assert(service.authMethods.every(m=>!m.token && !m.reusable))
  const args:any={config:{scopes:'write',origin:second.origin},state:'state',callbackUrl:'https://example.org/callback'}
  const start:any=await method.connect(args)
  assert.equal(new URL(start.redirect).searchParams.get('scope'),'identity view list')
  const complete=()=>method.callback!({...args,pending:start.pending,params:{code:'value'}})
  granted+=' write'
  await assert.rejects(async()=>complete())
  granted='view identity list'
  const result=await complete()
  assert.equal(exchanges,2)
  const conn:any={methodId:method.id,config:{},credentials:result.credentials,account:result.account}
  const headers=new Headers(),url=new URL(origin+'/records/one')
  const scope={headers,connection:'fixture',methodId:method.id}
  const authorize=(url:URL,verb='GET')=>method.authorize({url,headers,method:verb},conn,{})
  await assert.rejects(async()=>authorize(url,'POST'))
  await assert.rejects(async()=>authorize(new URL(second.origin+'/records/one')))
  await assert.rejects(async()=>authorize(new URL(origin+'/records-two')))
  await assert.rejects(async()=>authorize(new URL(origin+'/records/a%2Fb')))
  assert(!headers.has('authorization'))
  await authorize(url)
  await assert.rejects(dispatch(url,'GET',undefined,{...scope,methodId:other.id}))
  await assert.rejects(dispatch(url,'GET',undefined,{...scope,methodId:undefined}))
  assert.deepEqual(await (await dispatch(url,'GET',undefined,scope)).json(),{ok:true})
  assert.equal(reads,1)
  assert.equal((await make([second,entry])).service.authMethods[2].id,method.id)
  assert.notEqual((await make([entry],'different')).service.authMethods[0].id,method.id)
  assert.notEqual((await make([{...entry,methods:['GET','POST']}])).service.authMethods[0].id,method.id)
  await assert.rejects(async()=>personal.authorize({url,headers,method:'GET'},conn,{}))
  lifetime.abort()
  await assert.rejects(async()=>authorize(url))
})

test('offline profile upgrades preserve the original authorization only for the pinned client and scopes',async t=>{
  const {config}=await import('../server/config.ts')
  assert.equal(config.dataDir,dir)
  const {initKey,encrypt,decrypt}=await import('../server/crypto.ts')
  const database=await import('../server/db.ts')
  const {connectionStamp,protectSettings}=await import('../server/plugins/upgrade-settings.ts')
  const {inspectHost}=await import('../server/plugins/migrate-host.ts')
  const {hostFields}=await import('../server/plugins/sandbox/host-api.ts')
  const {approve,saveDecision,isolatedPackage}=await import('../server/plugins/sandbox/approval.ts')
  initKey()
  database.initDb()
  t.after(()=>database.db.close())
  const id='records',folder=join(dir,'plugins',id)
  const from='a'.repeat(40),to='b'.repeat(40)
  const source={type:'github' as const,repo:'owner/records',path:'plugins/records',commit:to}
  const manifest={id,name:'Records',version:'2.0.0',permissions:declaration(hostApi)} as any
  mkdirSync(folder,{recursive:true})
  writeFileSync(join(folder,'plugin.json'),JSON.stringify(manifest))
  writeFileSync(join(folder,'index.ts'),'throw Error()')
  const pkg=isolatedPackage(folder,manifest,source)
  saveDecision(id,approve(pkg,'admin',[]))
  const {run,one,db}=database
  run("INSERT INTO users(id,username,created_at) VALUES('u','sample',1)")
  const retained=['identity','view','list','legacy']
  const credentials=encrypt({accessToken:'fixture-token',refreshToken:'fixture-refresh',scope:retained.join(' ')})
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at)
    VALUES('connection','u',?,'oauth','example','subject','Subject',?,?,1,1)`,id,encrypt({scopes:'view,list'}),credentials)
  const read=()=>one("SELECT * FROM connections WHERE id='connection'")
  const original=read()
  const client={clientId:'client',clientSecret:'fixture-secret'}
  const before={...manifest,version:'1.0.0',permissions:undefined,settings:[
    {key:'clientId',label:'ID'},{key:'clientSecret',label:'Secret',type:'secret'}]}
  const settings=decrypt(protectSettings({manifest:before,source:{...source,commit:from}},
    {manifest,source},encrypt(client),[connectionStamp(original)]))
  const fields=hostFields({id,source,manifest})
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(source),encrypt(settings))
  const save=(value:object)=>run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt(value),id)
  const apiProfile={digest:pkg.digest,method:'oauth',profile:entry,retained}
  const pin={id,repo:source.repo,path:source.path,from,to,permissions:manifest.permissions,apiProfile}
  await assert.rejects(inspectHost(pin,'connection'))
  settings[fields[2].key]=JSON.stringify([entry])
  save({...settings,[fields[0].key]:'replacement'})
  await assert.rejects(inspectHost(pin,'connection'))
  save(settings)
  for(const other of [{method:'personal'},{retained:['identity','view','list']},{profile:second},
    {profile:{...entry,scopes:['view']}},{profile:{...entry,path:'/'}}])
    await assert.rejects(inspectHost({...pin,apiProfile:{...apiProfile,...other}},'connection'))
  const review=await inspectHost(pin,'connection')
  assert(!JSON.stringify(review).includes('fixture-'))
  db.exec('BEGIN IMMEDIATE')
  try {
    save({...settings,[fields[2].key]:JSON.stringify([entry,second])})
    await assert.rejects(inspectHost(pin,'connection',review.review))
  } finally {db.exec('ROLLBACK')}
  db.exec('BEGIN IMMEDIATE')
  try {
    await inspectHost(pin,'connection',review.review)
    const converted=read()
    assert.equal(converted.credentials_enc,credentials)
    assert.equal(converted.account_id,original.account_id)
    assert.equal(converted.binding_revision,original.binding_revision)
    assert.deepEqual(decrypt(converted.config_enc),{retainedScopes:retained})
    const installed=decrypt(one('SELECT settings_enc FROM plugins WHERE id=?',id).settings_enc)
    assert.equal(installed[fields[1].key],client.clientSecret)
  } finally {db.exec('ROLLBACK')}
})
