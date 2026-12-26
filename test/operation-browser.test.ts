import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findBrowser } from '../server/authentication-browser.ts'
import { covers, permissionSchema, type Grant } from '../server/plugins/sandbox/permissions.ts'
import { checkOperation, operationRoutes, operationWorker, validateOperationState } from '../server/plugins/sandbox/operation-browser.ts'
import type { approvedRequest } from '../server/plugins/sandbox/network.ts'
import { browserBinding } from '../server/plugins/sandbox/browser.ts'

const origin='https://service.example.invalid'
const operation={
  page:'/dashboard',cookies:['sid'],localStorage:['selection'],subject:['viewer.id'],
  identity:{path:'/members/{subject}?summary=true',id:'user.id',label:['user.label'],reject:{field:'user.type',value:'guest'}},
  headers:[{name:'x-check',fields:['request.check']}],
}
const login={type:'browser',mode:'interactive',start:origin+'/login',complete:'/done',operation} as const
const state={cookies:[{name:'sid',value:'session-value'}],local:[['selection','stored-choice'] as [string,string]]}
const read={origin,path:'/items/{slug}',methods:['GET'],incoming:['GET','POST'],handler:'request',viaBrowser:{},query:['mode']}
const write={origin,path:'/items/{slug}',methods:['PATCH'],incoming:['POST'],handler:'request',viaBrowser:{incomingPath:'/commit/{uuid}'}}
const permissions={version:1,required:[login,{type:'network.http',rules:[read]}],
  optional:[{feature:'edit',reason:'Change an item',grants:[{type:'network.http',rules:[write]}]}]}
const parsed=permissionSchema.parse(permissions)
const grants:Grant[]=[...parsed.required,...parsed.optional[0].grants]
const commit='/commit/ffffffff-0000-0000-0000-aaaaaaaaaaaa'
const get={type:'request',url:'/items/one?mode=all',method:'GET'}
const edit={type:'request',url:'/items/one',method:'PATCH',body:'{"value":2}'}

test('browser operations require matching origins, approved state and a fresh review after changes',()=>{
  assert.deepEqual(validateOperationState(operation,state),state)
  assert.throws(()=>validateOperationState(operation,{...state,cookies:[{name:'other',value:'x'}]}))
  assert.throws(()=>validateOperationState(operation,{...state,local:[['other','x']]}))
  for (const change of [{origin:'https://other.invalid'},{viaBrowser:undefined},{headers:['authorization']},
    {methods:['PATCH']},{methods:['POST']},{query:['_method']},{shareWith:'other'}])
    assert.equal(permissionSchema.safeParse({...permissions,required:[login,{type:'network.http',rules:[{...read,...change}]}]}).success,false)
  for(const field of ['constructor.name','viewer.__proto__','window[0]','x()'])
    assert.equal(permissionSchema.safeParse({...permissions,required:[{...login,operation:{...operation,subject:[field]}},permissions.required[1]]}).success,false)
  const changed={...login,operation:{...operation,cookies:['sid','extra']}}
  assert.equal(covers(grants,changed),false)
  assert.notEqual(browserBinding(login),browserBinding(changed))
})

test('request scope binds method, client path, request count and query keys',()=>{
  const send=operationRoutes(grants,origin,'POST',commit)
  for (const req of [{...get,headers:{'x-test':'a'}},{...get,url:'//other.invalid/items/one'},
    {...get,url:'/items/one?override=all'},{...get,url:'/items/one?mode=one&mode=two'},
    {...get,url:'/items/one/extra'},{...get,body:'{}'}]) assert.throws(()=>send(req))
  assert.equal(send(get).url.href,origin+get.url)
  assert.throws(()=>operationRoutes(parsed.required,origin,'POST',commit)(edit))
  assert.throws(()=>operationRoutes(grants,origin,'POST','/preview')(edit))
  assert.throws(()=>operationRoutes(grants,origin,'GET',commit)(edit))
  assert.equal(send(edit).method,'PATCH')
  assert.throws(()=>send(edit))
})

test('a read-only POST is restricted to one named query on one caller path',()=>{
  const search={...read,path:'/query',incoming:['GET'],methods:['POST'],viaBrowser:{
    incomingPath:'/lookup',singleItem:{key:'operation',value:'search'},
  }}
  const {required}=permissionSchema.parse({version:1,required:[login,{type:'network.http',rules:[search]}]})
  const send=operationRoutes(required,origin,'GET','/lookup')
  const call={type:'request',method:'POST',url:'/query',body:'[{"operation":"search"}]'}
  for (const body of ['[]','[{},{}]','[{"operation":"change"}]','{"operation":"search"}'])
    assert.throws(()=>send({...call,body}))
  assert.throws(()=>operationRoutes(required,origin,'GET','/other')(call))
  assert.equal(send({...call,body:'[{"operation":"other","operation":"search"}]'}).body,call.body)
  assert.throws(()=>send(call))
})

test('temporary operation browser checks the account, attaches headers and withholds reserved data',async t=>{
  if (process.getuid?.()===0 || !await findBrowser().catch(()=>undefined)) return t.skip('No usable browser')
  const seen:string[]=[]
  let echo=false
  const send:typeof approvedRequest=async (_grants,url,signal,method,body,cookie,_values,_stream,_upload,_check,headers)=>{
    signal.throwIfAborted()
    assert.equal(cookie,'sid=session-value')
    seen.push(method+' '+url)
    if (url===origin+'/dashboard') return new Response(`<script>
      window.viewer={id:localStorage.selection==='stored-choice'?'reader':'guest'}
      window.request={check:'protected-header'}
      fetch('/unapproved',{method:'POST'}).catch(()=>{})
    </script>`)
    assert.equal(headers?.['x-check'],'protected-header')
    if (url===origin+'/members/reader?summary=true') return Response.json({user:{id:'reader',type:'member',label:'Example'}})
    if (url===origin+get.url) return Response.json({value:echo?'protected-header':'ok'})
    assert.equal(url,origin+edit.url)
    assert.equal(body,edit.body)
    return Response.json({value:2})
  }
  const signal=AbortSignal.timeout(60000)
  const checked=await checkOperation(login,state,signal,undefined,send)
  assert.deepEqual(checked,{subject:'reader',account:{id:'service.example.invalid:reader',label:'Example'}})
  const worker=operationWorker(login,state,'reader',grants,'POST',commit,send)
  try {
    assert.equal(JSON.stringify(worker.linked).includes('session-value'),false)
    assert.deepEqual(await (await worker.request(get,signal)).json(),{value:'ok'})
    assert.deepEqual(await (await worker.request(edit,signal)).json(),{value:2})
    await assert.rejects(worker.request(edit,signal))
    echo=true
    await assert.rejects(worker.request(get,signal),/reserved data/)
    assert.equal(seen.filter(x=>x.startsWith('PATCH')).length,1)
    assert.equal(seen.some(x=>x.includes('unapproved')),false)
    await assert.rejects(checkOperation(login,state,signal,'other',send),/account changed/)
    await assert.rejects(worker.request(get,AbortSignal.abort()))
  } finally {await worker.close()}
})
