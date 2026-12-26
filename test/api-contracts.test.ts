import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type {ApiContracts} from '../server/plugins/sandbox/api-contract-policy.ts'

const root=mkdtempSync(join(tmpdir(),'contract-routes-'))
process.env.SWITCHBOARD_DATA_DIR=root
const {apiContracts,contractRequest}=await import('../server/plugins/sandbox/api-contracts.ts')
const {initKey}=await import('../server/crypto.ts')
const db=await import('../server/db.ts')
initKey()
db.initDb()
after(()=>{db.db.close();rmSync(root,{recursive:true,force:true})})
const origin='https://records.example.org'
const name='calendar.events.get'
const policy:ApiContracts={operations:[{name,access:['view'],routes:[
  {origin,path:'/records/{id}',methods:['GET'],query:['fields'],headers:['accept']},
],omit:[{backend:'web',fields:['details.extra']}]}]}
const message={type:'request',method:'GET',url:origin+'/records/one?fields=name'}
test('the contract host rejects unapproved paths, methods, headers and query parameters',()=>{
  const op=policy.operations[0]
  assert.equal(contractRequest(op,origin,true,message).url,message.url)
  for(const path of ['/records/a%2Fb','/records/a%252Fb','/records//','/records/../private','/records/one#',
    '/records/one?other=yes','/records/a/b','/records/one?_method=POST']){
    assert.throws(()=>contractRequest(op,origin,true,{...message,url:origin+path}))
  }
  for(const other of [{method:'POST'},{headers:{authorization:'anything'}},{body:'{}'},{url:'https://other.invalid/records/id'}])
    assert.throws(()=>contractRequest(op,origin,true,{...message,...other}))
})

test('the worker receives only approved responses and loses access on cancellation',async()=>{
  db.run("INSERT INTO users(id,username,created_at) VALUES('u','reader',1)")
  db.run(`INSERT INTO connections(id,user_id,service_id,method_id,name,created_at,updated_at)
    VALUES('c','u','records','oauth','records',1,1)`)
  const bundle={entry:'index.ts',files:new Map([['index.ts',Buffer.from(`
    export default async function(ctx,args){
      if(JSON.stringify(args).includes('synthetic-secret'))throw Error()
      const response=await ctx.http.fetch(args.account.origin+'/records/one?fields=name')
      return {status:response.status,headers:[...response.headers],body:await response.text()}
    }`)]])}
  const owner=new AbortController()
  const resolve=()=>({origin,access:'view',backend:'web',scopes:['view']})
  const bind=(p:ApiContracts)=>apiContracts(p,{contracts:[name]},bundle,'identity',owner.signal,resolve)
  assert.throws(()=>bind({operations:[{name,access:['view'],routes:[{origin,path:'/records',methods:['POST']}]}]}))
  const contract=bind(policy)
  let calls=0
  const ctx:any={connection:{id:'c',serviceId:'records',credentials:{token:'synthetic-secret'}},
    signal:new AbortController().signal,checkAccess:async()=>{},
    async request(request:any){
      assert.equal(request.url,message.url)
      calls++
      return new Response('synthetic-secret',{status:429,headers:{'retry-after':'30','set-cookie':'synthetic-secret'}})
    }}
  const op=contract.operations[name]
  assert.deepEqual(contract.available(ctx.connection),[name])
  assert.deepEqual(op.inputConstraints!(ctx.connection),{allOf:[{properties:{details:{properties:{extra:false}}}}]})
  assert.deepEqual(await op.invoke({},ctx),{status:429,headers:[['retry-after','30']],body:''})
  owner.abort()
  await assert.rejects(op.invoke({},ctx))
  assert.equal(calls,1)
})

test('fixed parameters must occur exactly once with the approved value',()=>{
  const op={...policy.operations[0],routes:[{...policy.operations[0].routes[0],fixed:{notify:'none'}}]}
  const check=(suffix:string)=>contractRequest(op,origin,true,{...message,url:message.url+suffix})
  assert.doesNotThrow(()=>check('&notify=none'))
  for(const suffix of ['','&notify=all','&notify=none&notify=none','&notify=none&%6Eotify=all'])
    assert.throws(()=>check(suffix))
})
