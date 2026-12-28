import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const dir=mkdtempSync(join(tmpdir(),'session-links-'))
process.env.SWITCHBOARD_DATA_DIR=dir
for(const dynamic of [false,true]) test('direct peers use approved routes with the source cookie only at send time, dynamic site: '+dynamic,async t=>{
  const {initKey,encrypt}=await import('../server/crypto.ts')
  const database=await import('../server/db.ts')
  const {one,run}=database
  const {plugins}=await import('../server/plugins/manager.ts')
  const {permissionSchema,bindTenant,covers}=await import('../server/plugins/sandbox/permissions.ts')
  const {registerSessionLinks,routeKey,shareField}=await import('../server/plugins/sandbox/session-link.ts')
  const {browserBinding}=await import('../server/plugins/sandbox/browser.ts')
  const {httpBinding,syncPeerConnections}=await import('../server/peers.ts')
  const {servePeerSession,remoteSession,bindPeerSession}=await import('../server/plugins/sandbox/peer-session.ts')
  mkdirSync(dir,{recursive:true})
  initKey();database.initDb()
  const controller=new AbortController()
  t.after(()=>{controller.abort();database.db.close();rmSync(dir,{recursive:true,force:true})})
  const origin='https://example.org'
  const methodOrigin=dynamic?'https://tenant.invalid':origin
  const route={origin:'https://tenant.invalid',path:'/records',handler:'request',sessionFrom:'source',incoming:['GET'],methods:['GET']}
  const grant=(peerSession?:true)=>permissionSchema.parse({version:1,tenant:true,required:[{type:'network.http',rules:[{...route,peerSession}]}]}).required
  assert(!covers(grant(),grant(true)[0]))
  const [http]=bindTenant(grant(true),origin)
  assert(http.type==='network.http')
  const {sessionFrom,...rule}=http.rules[0]
  const offer={...rule,shareWith:'reader'}
  const service:any={id:'source',name:'Source',baseUrl:origin,authMethods:[{id:'login',fields:[]}]}
  const login={type:'browser' as const,mode:'interactive' as const,start:origin+'/login',sessionCookie:'sample'}
  registerSessionLinks(service,[offer],'source',controller.signal,()=>[login,{type:'network.http',rules:[offer]}],undefined,new Map([['login',methodOrigin]]))
  await assert.rejects(service.authMethods[0].credentialProvider.provide())
  ;(plugins as any).services.set('source',{pluginId:'source',service})
  run("INSERT INTO users (id,username,created_at) VALUES ('owner','owner',1)")
  run("INSERT INTO peers(id,name,owner_user_id,token_hash,created_at,updated_at) VALUES ('peer','peer','owner','fake',1,1)")
  const config={origin,sourceBinding:'source',[shareField(offer)]:true}
  const session={binding:browserBinding(login),value:'synthetic-cookie',subject:'123'}
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at)
    VALUES ('source-id','owner','source','login','sample','example.org:123','Sample',?,?,1,1)`,encrypt(config),encrypt({session}))
  run("INSERT INTO connection_peer_shares(connection_id,peer_id) VALUES('source-id','peer')")
  const revision=httpBinding(one("SELECT * FROM connections WHERE id='source-id'"))
  const base={connection:'source-id',revision}
  const input={operation:'open',consumer:'reader',keys:[routeKey(offer)],incoming:'GET',subject:'123'}
  let sends=0
  const call=(payload:object,actor='user')=>servePeerSession('peer',actor,{source:'plugin',ip:null,userAgent:null,tokenId:null,tokenName:null},
    {...base,...payload},controller.signal,async(_grants,url,_signal,_method,_body,cookie,_values,_stream,_upload,before)=>{
      await before!()
      assert.equal(url,origin+'/records')
      assert.equal(cookie,'sample=synthetic-cookie')
      return Response.json({records:++sends},{headers:{'set-cookie':'newsecret'}})
    }) as Promise<any>
  await assert.rejects(call(input))
  await assert.rejects(call({operation:'site'}))
  run("INSERT INTO connection_credential_shares(connection_id,peer_id) VALUES('source-id','peer')")
  const {sharedCatalogue}=await import('../server/peer-agent.ts')
  const advertised=()=>sharedCatalogue('peer').connections.find(c=>c.id==='source-id')!
  const registry=(plugins as any).services
  const registered=registry.get('source')
  registry.delete('source')
  try {
    assert.equal(advertised().status,'unavailable')
    assert.equal(advertised().credentialProvider,undefined)
    assert.equal(advertised().httpBinding,undefined)
  } finally { registry.set('source',registered) }
  assert.ok(advertised().credentialProvider)
  for(const other of [{revision:'a'.repeat(64)},{subject:'456'},{incoming:'PUT'},{consumer:'other'},{keys:['f'.repeat(64)]}])
    await assert.rejects(call({...input,...other}))
  const {account,ticket}=await call(input)
  assert.deepEqual(account,{id:'123',name:'Sample'})
  const request={operation:'request',ticket,message:{type:'request',method:'GET',url:'/records'}}
  await assert.rejects(call(request,'other'))
  assert.deepEqual(await call(request),{status:200,body:'{"records":1}'})
  await assert.rejects(call({...request,message:{...request.message,url:'/other'}}))
  run("INSERT INTO peer_users(peer_id,user_id,created_at) VALUES('peer','owner',1)")
  run("UPDATE peers SET catalog_json=? WHERE id='peer'",JSON.stringify({connections:[{
    id:'source-id',name:'Shared source',serviceId:'source',serviceName:'Source',kind:'http',status:'ok',
    httpBinding:revision,route:['remote-instance'],credentialProvider:{format:service.authMethods[0].credentialProvider.format},
  }]}))
  syncPeerConnections('owner')
  const browserConnection=one("SELECT id FROM connections WHERE peer_id='peer'").id
  const consumer:any={id:'reader',authMethods:[{id:'local',fields:[{key:'browserConnection'}]}]}
  registerSessionLinks(consumer,http.rules,'reader',controller.signal,()=>[http],undefined,new Map([['local',methodOrigin]]))
  assert.equal(consumer.authMethods[0].fields[0].credentialFormat,service.authMethods[0].credentialProvider.format)
  const relay=async(peer:string,user:string,operation:string,payload:any)=>{
    assert.deepEqual([peer,user,operation],['peer','owner','session'])
    assert(!JSON.stringify(payload).includes('synthetic-cookie'))
    const response=await call(payload)
    assert(!JSON.stringify(response).includes('synthetic-cookie'))
    return response
  }
  const link:any={browserConnection}
  await bindPeerSession('owner',consumer,link,'local',relay)
  assert.equal(link.origin,origin)
  assert.equal(link.browserSubject,'123')
  const open=(config:any)=>remoteSession('owner',consumer,{config,methodId:'local'} as any,'GET',controller.signal,relay)
  await assert.rejects(open({...link,browserSubject:'wrong'}))
  const remote=await open(link)
  const response=await remote.forward(request.message,controller.signal)
  assert.equal((await response.json()).records,2)
  assert.equal(response.headers.get('set-cookie'),null)
  remote.close()
  const other=await call(input)
  run("DELETE FROM connection_credential_shares")
  await assert.rejects(call({...request,ticket:other.ticket}))
  assert.equal(sends,2)
})
