import { test } from 'node:test'
import assert from 'node:assert/strict'
import { permissionSchema,covers } from '../server/plugins/sandbox/permissions.ts'
import { matchesQuery } from '../server/plugins/sandbox/query-policy.ts'
import { checkQuery,queryWorker } from '../server/plugins/sandbox/session-query.ts'
import { workerNetwork } from '../server/plugins/sandbox/worker-network.ts'
import type { approvedRequest } from '../server/plugins/sandbox/network.ts'
import { browserBinding,signIn } from '../server/plugins/sandbox/browser.ts'
import type { AuthenticationProfile } from '../server/plugins/api.ts'

const origin='https://collections.example.invalid'
const probe={mode:'find',limit:5,term:''}
const sessionQuery={path:'/find',result:'rows',cookies:['first','second'],probe}
const browser={type:'browser',mode:'interactive',start:origin+'/login',complete:'/done',sessionQuery} as const
const fields={...probe,term:{text:64}}
const rule={origin,path:'/find',handler:'request',methods:['POST'],incoming:['GET','POST'],queryBody:fields}
const declaration=(rules:object[],login:object=browser)=>permissionSchema.parse({
  version:1,required:[login,{type:'network.http',rules}],
})
const {required}=declaration([rule])

test('query grants require a matching fixed probe and only same-path POST rules',()=>{
  assert.equal(workerNetwork(required),undefined)
  for(const change of [{origin:'https://other.invalid'},{path:'/different'},{queryBody:undefined},
      {headers:['x-test']},{query:['other']},{methods:['GET']},{form:true},{viaBrowser:{}},
      {queryBody:{term:{text:64}}},{queryBody:{...fields,limit:10}}])
    assert.throws(()=>declaration([{...rule,...change}]))
  assert.throws(()=>declaration([rule],{...browser,sessionCookie:'other'}))
  assert.throws(()=>declaration([rule],{...browser,sessionQuery:{...sessionQuery,cookies:['sid','sid']}}))
  assert.equal(covers(required,declaration([{...rule,queryBody:{...fields,term:{text:65}}}]).required[1]),false)
  const changed={...browser,sessionQuery:{...sessionQuery,result:'private'}}
  assert.notEqual(browserBinding(browser),browserBinding(changed))
  assert.equal(covers(required,changed),false)
  const digits={id:{digits:true as const,prefix:'item-',suffix:'-v2'}}
  assert.ok(matchesQuery(digits,{id:'item-123-v2'}))
  for (const id of ['ITEM-1-v2','item--v2','item-0-v1','item-1.0-v2','item-1-v2\n']) assert(!matchesQuery(digits,{id}))
})

test('login captures selected root cookies without creating an identity',async()=>{
  const profile:AuthenticationProfile={id:'fixture',async run(options,operation){
    const cookies=['other','second','first'].map(name=>({name,value:name+'-value',secure:true,path:'/',domain:'collections.example.invalid',session:true}))
    return operation({call:async()=>assert.fail(),subscribe:()=>()=>{},exit:Promise.resolve(),page:async()=>({
      targetId:'t',sessionId:'s',call:async command=>command==='Page.getFrameTree'?
        {frameTree:{frame:{url:origin+'/done'}}}:{cookies},
    })},options.signal!)
  }}
  const state=await signIn(profile,browser,AbortSignal.timeout(1000))
  assert.deepEqual(state.queryValues,['first-value','second-value'])
  assert.equal(state.subject,undefined)
  assert.equal(state.value,undefined)
})

test('lookup broker strips unrelated response fields and refuses forged bodies, paths, redirects and echoes',async()=>{
  const signal=AbortSignal.timeout(2000)
  const cookies=['one-secret','two-secret']
  let result:unknown={rows:'{"1":"Example"}',irrelevant:'hidden'}
  let calls=0
  const send:typeof approvedRequest=async(_grants,url,_,method,body,cookie)=>{
    calls++
    assert.equal(url,origin+'/find')
    assert.equal(method,'POST')
    assert.equal(cookie,'first=one-secret; second=two-secret')
    assert.deepEqual(JSON.parse(String(body)),probe)
    return result instanceof Response?result:Response.json(result)
  }
  await checkQuery(origin,sessionQuery,cookies,signal,send)
  const broker=()=>queryWorker(origin,sessionQuery,cookies,undefined,required,'GET',send)
  const request={type:'request',url:'/find',method:'POST',body:JSON.stringify(probe)}
  const submit=broker()
  for (const change of [{method:'GET'},{url:'/find?mode=all'},{headers:{'x-test':'bad'}},
      ...[{limit:7},{mode:'change'},{extra:'secret'},{term:'s'.repeat(65)}].map(v=>({body:JSON.stringify({...probe,...v})}))])
    await assert.rejects(submit({...request,...change},signal))
  assert.equal(calls,1)
  assert.deepEqual(await (await submit(request,signal)).json(),{rows:{'1':'Example'}})
  await assert.rejects(submit(request,signal),/limit/)
  await assert.rejects(queryWorker(origin,sessionQuery,cookies,1,required,'GET',send)(request,signal))
  await assert.rejects(broker()(request,AbortSignal.abort()))
  assert.equal(calls,2)
  for (const bad of [{rows:{id:'two-secret'}},{rows:[]},{rows:{one:{nested:'bad'}}},new Response(null,{status:302})]) {
    result=bad
    await assert.rejects(broker()(request,signal))
  }
})
