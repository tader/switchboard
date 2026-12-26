import test from 'node:test'
import assert from 'node:assert/strict'
import {permissionSchema,covers} from '../server/plugins/sandbox/permissions.ts'
import {authorityNetwork,sessionHeaders} from '../server/plugins/sandbox/authority-network.ts'
import {publicSocketLookup} from '../server/plugins/sandbox/network.ts'

const shared={provider:'source',consumer:'sample',origin:'https://example.invalid',identity:'/identity',cookie:'session',
  tenantField:'group',userField:'member',botField:'app'}
const client={readPosts:['/search'],read:['/identity','/items'],write:['/edit'],authorize:'/consent',token:'/token',
  userSocket:'/user/open',appSocket:'/app/open',appEvents:'/events',socketOrigin:'https://app.example.invalid',
  readScopes:['read'],writeScopes:['write']}
const base={type:'program',name:'sample',repository:'example/service',background:true}
const required={...base,actions:['read'],authority:{...shared,client}}
const option=(feature:string)=>({feature,reason:'Enable feature',grants:[{...base,actions:[feature]}]})
const parse=(grant:unknown,features:string[])=>permissionSchema.parse({version:1,required:[grant],optional:features.map(option)})
test('session approvals distinguish destination, action, provider and consumer',()=>{
  const provider={...required,authority:shared}
  parse(provider,['browser','desktop'])
  const before=parse(required,['oauth','source','write','stream']).required
  for(const action of ['browser','desktop','send']) assert.throws(()=>parse(required,[action]))
  for(const action of ['oauth','write','stream']) assert.throws(()=>parse(provider,[action]))
  for(const variant of [{bridge:{}},{background:false},{fixedCommand:true}])assert.throws(()=>parse({...required,...variant},[]))
  const preview={path:'/summary',field:'state',maxBytes:32}
  parse({...required,authority:{...shared,client:{...client,preview}}},[])
  for(const policy of [{preview:{...preview,maxBytes:257}},{preview:{...preview,path:'/../other'}},
    {token:'/edit'},{authorize:'//redirect'},{userSocket:'/x/../y'},{socketOrigin:'https://other.invalid'}]){
    assert.throws(()=>parse({...required,authority:{...shared,client:{...client,...policy}}},[]))
  }
  const after=parse({...required,authority:{...shared,client:{...client,read:[...client.read,'/added']}}},[])
  assert(!covers(before,after.required[0]))
})
test('session broker denies unauthorized routes and local sockets before connection',async()=>{
  const lifetime=new AbortController()
  const rpc=authorityNetwork({...shared,client},{accessToken:'synthetic'},lifetime.signal,false,false)
  for(const path of ['/edit','/token','/events','/app/open','/user/open','/identity?extra','https://other.invalid/items']){
    await assert.rejects(rpc({type:'post',path,body:'',contentType:'application/json'},()=>{}),/destination/)
  }
  await assert.rejects(rpc({type:'socket',url:'wss://app.example.invalid'},()=>{}))
  await assert.rejects(publicSocketLookup(new URL('wss://127.0.0.1'),lifetime.signal),/Destination denied/)
  lifetime.abort()
  await assert.rejects(rpc({type:'post',path:'/items',body:'',contentType:'application/json'},()=>{}))
})

test('web sessions omit an empty user agent and reject invalid headers',()=>{
  const session={kind:'web',accessToken:'synthetic',cookie:'sample',userAgent:''}
  assert.deepEqual(sessionHeaders(shared,session),{authorization:'Bearer synthetic',cookie:'session=sample'})
  assert.equal(sessionHeaders(shared,{...session,userAgent:'Example'})['user-agent'],'Example')
  for(const userAgent of [undefined,null,42,'x\r\ny','x'.repeat(1025)]){
    assert.throws(()=>sessionHeaders(shared,{...session,userAgent}),/destination/)
  }
})
