import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type {PluginManifest,Connection} from '../server/plugins/api.ts'

test('profile bridge requires independent program, endpoint and owner approval after offline migration',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'gateway-')))
  t.after(()=>rmSync(root,{force:true,recursive:true}))
  process.env.SWITCHBOARD_DATA_DIR=root
  const {initKey,encrypt,decrypt,sha256}=await import('../server/crypto.ts')
  const {initDb,run,one}=await import('../server/db.ts')
  const {protectSettings,connectionStamp}=await import('../server/plugins/upgrade-settings.ts')
  const {inspectHost}=await import('../server/plugins/migrate-host.ts')
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts')
  const {isolatedInstance,localDispatch}=await import('../server/plugins/sandbox/instance.ts')
  const {bridgeDigest,bridgeOwners}=await import('../server/plugins/sandbox/program-bridge.ts')
  const {permissionSchema}=await import('../server/plugins/sandbox/permissions.ts')
  initKey()
  initDb()
  const {db}=await import('../server/db.ts')
  t.after(()=>db.close())
  const id='demo',dir=join(root,'plugins',id)
  const source={type:'github' as const,repo:'owner/example',path:'',commit:'a'.repeat(40)}
  const target={...source,commit:'b'.repeat(40)}
  const gateway={suffix:'service',read:['/records.read'],write:['/records.edit']}
  const program={type:'program',name:'local',actions:['read'],repository:source.repo,background:true,bridge:{gateway}}
  const write={...program,actions:['write']}
  const permissions={version:1,required:[program],optional:[{feature:'edit',reason:'Change records',grants:[write]}]}
  for(const other of [{bridge:{pairing:['qr'],gateway}},{bridge:{account:true,gateway}},{bridge:{gateway:{...gateway,write:gateway.read}}},{background:false}])
    assert(!permissionSchema.safeParse({version:1,required:[{...program,...other}]}).success)
  const manifest={id,name:'Sample',version:'2.0.0',permissions} as PluginManifest
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(manifest))
  writeFileSync(join(dir,'index.ts'),"export default (_,args)=>{if(args.action!=='describe')throw Error('unexpected');return {name:'Sample'}}")
  const pkg=isolatedPackage(dir,manifest,target)
  saveDecision(id,approve(pkg,'admin',['edit']))
  const user='u',tokens={one:'secret-key-for-tests'},profiles=[{id:'one',baseUrl:'https://example.invalid'}]
  const subject=sha256(JSON.stringify(profiles))
  run('INSERT INTO users(id,username,created_at) VALUES(?,?,1)',user,user)
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at)
    VALUES(?,?,'demo-service','old','example',?,'Example',?,?,1,1)`,id,user,subject,encrypt({profiles}),encrypt({tokens}))
  const read=()=>one('SELECT * FROM connections WHERE id=?',id)
  const original=read()
  const settings=protectSettings({source,manifest:{id,name:'Sample',version:'1.0.0'}},{manifest,source:target},null,[connectionStamp(original)])
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings)
  const folder=join(root,'program')
  mkdirSync(folder)
  writeFileSync(join(folder,'entry.mjs'),`
    import {createInterface} from 'node:readline'
    for await(const line of createInterface({input:process.stdin})){
      const {id,input}=JSON.parse(line)
      if(!input)continue
      const body=input.body.echo?input.tokens:{write:input.write,profile:input.profiles[0].id}
      console.log(JSON.stringify({id,ok:true,result:{status:200,body}}))
    }
  `)
  const hash=bridgeDigest(folder)
  const state=join(root,'plugin-data',id)
  mkdirSync(state,{recursive:true})
  const ledger={file:'records.db',sha256:sha256('original')}
  const pin={id,repo:source.repo,path:source.path,from:source.commit,to:target.commit,permissions,
    gateway:{digest:pkg.digest,method:'old',service:'demo-service',sha256:hash,ledger}}
  const allow=(baseUrl:string)=>writeFileSync(join(root,'isolated-private','plugin-resources.json'),JSON.stringify({bridges:[
    {plugin:id,user,name:program.name,repository:program.repository,source:source.repo+'/',
     directory:folder,sha256:hash,actions:['read','write'],allowUnrestrictedProcess:true,
     gateway:{allowProfileTokens:true,profiles:[{id:'one',baseUrl}]}},
  ]}))
  writeFileSync(join(state,ledger.file),'original')
  for(const url of ['http://example.invalid','https://other.invalid']){
    allow(url)
    await assert.rejects(inspectHost(pin,id))
  }
  allow(profiles[0].baseUrl)
  const preview=await inspectHost(pin,id)
  assert(!JSON.stringify(preview).includes(tokens.one))
  writeFileSync(join(state,ledger.file),'changed')
  await assert.rejects(inspectHost(pin,id))
  writeFileSync(join(state,ledger.file),'original')
  db.exec('BEGIN IMMEDIATE')
  try {await inspectHost(pin,id,preview.review);db.exec('COMMIT')}
  finally {if(db.isTransaction)db.exec('ROLLBACK')}
  const row=read(),saved=decrypt(row.credentials_enc)
  assert.equal(row.binding_revision,original.binding_revision)
  assert.equal(saved.recovery.credentials,original.credentials_enc)
  assert.deepEqual(saved.session.tokens,tokens)
  const instance=await isolatedInstance({id,manifest,source:target,dir,enabled:true,
    origin:'installed',overridesBuiltin:false,services:[],logs:[],status:'active'})
  t.after(()=>instance.dispose?.())
  const service=instance.services![0],method=service.authMethods[0]
  assert.equal(service.id,'demo-service')
  assert.equal(row.method_id,method.id)
  const {gatewayUpload}=await import('../server/plugins/sandbox/gateway-service.ts')
  assert(gatewayUpload(service,'/records.edit'))
  assert(!gatewayUpload(service,'/records.read'))
  assert(!gatewayUpload(service,'/records.edit/other'))
  const dispatch=localDispatch.get(service)!
  const values=decrypt(row.config_enc)
  const invoke=(path='/records.read',body='{}',owner=user)=>dispatch(new URL('https://isolated.invalid'+path),
    'POST',undefined,{connection:id,user:owner,session:saved.session,values,body})
  await assert.rejects(invoke())
  const args={config:{...values,acceptProgram:true},callbackUrl:'',state:'test',
    connection:{id,methodId:row.method_id,account:{id:subject},credentials:saved} as Connection}
  bridgeOwners.set(args,user)
  const result=await method.connect(args)
  assert('credentials' in result)
  assert.deepEqual(result.credentials.recovery,saved.recovery)
  Object.assign(values,result.config)
  await assert.rejects(invoke('/records.read','{}','other'))
  await assert.rejects(invoke('/other'))
  await assert.rejects(invoke('/records.read','{"echo":true}'))
  await assert.rejects(invoke('/records.edit'))
  assert.deepEqual(await (await invoke()).json(),{write:false,profile:'one'})
  values[method.fields!.at(-1)!.key]=true
  assert.deepEqual(await (await invoke('/records.edit')).json(),{write:true,profile:'one'})
  writeFileSync(join(folder,'entry.mjs'),'changed')
  await assert.rejects(invoke())
})
