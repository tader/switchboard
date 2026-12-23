import { test } from 'node:test'
import assert from 'node:assert/strict'
import { permissionSchema, reviewUpdate } from '../server/plugins/sandbox/permissions.ts'
import { workerNetwork } from '../server/plugins/sandbox/worker-network.ts'

const origin='https://example.org'
const read={origin,handler:'request',path:'/items/{id}/{slug}',methods:['GET'],headers:['x-example']}
const post={origin,handler:'request',path:'/register',methods:['POST']}
const declaration=(...rules:object[])=>permissionSchema.parse({version:1,required:[{type:'network.http',rules}]})

test('worker rules restrict complete destinations and headers before transport',async ()=>{
  const seen:string[]=[]
  const run=workerNetwork(declaration(read,post).required,async (_g,url,_s,_m,_p,_c,_v,_stream,_u,_b,h)=>{
    assert.deepEqual(h,{'x-example':'ok'})
    seen.push(url)
    return Response.json({})
  })!
  const url=origin+'/items/12/a-b_3'
  const send=(other:object)=>run({type:'request',method:'GET',url,headers:{'x-example':'ok'},...other},new AbortController().signal)
  await send({})
  for (const bad of ['/items/ab/a','/items/1/..','/items/1/a%2Fb','/items/1/a?','/items/1/a/b','/items/1/a#','/items/1/'+ 'b'.repeat(97)]) await assert.rejects(send({url:origin+bad}))
  for (const change of [{method:'POST'},{url:'https://other.invalid/items/12/a'},{body:'{}'},{headers:{authorization:'a'}},{headers:{'x-example':'a\r\nb'}}]) await assert.rejects(send(change))
  assert.deepEqual(seen,[url])
})

test('worker writes enforce encoding, single dispatch and fresh consent',async ()=>{
  for (const form of [false,true]) {
    const rule=form?{...post,form}:post
    const run=workerNetwork(declaration(rule).required,async (_g,_url,_s,_m,payload)=>{
      assert.equal(payload instanceof URLSearchParams,form)
      return Response.json({})
    })!
    const send=(body:string)=>run({type:'request',method:'POST',url:origin+'/register',body},new AbortController().signal)
    if (!form) await assert.rejects(send('bad'))
    await send(form?'a=b':'{}')
    await assert.rejects(send('{}'))
  }
  const first=reviewUpdate(undefined,'source',declaration(read,post)).candidate
  for (const rule of [{...read,headers:['authorization']},{...post,form:true},{...read,path:'/items/{slug}/{slug}'}])
    assert.equal(reviewUpdate(first,'source',declaration(rule)).requiresReview,true)
  for (const change of [{headers:['host']},{headers:['x-forwarded-host']},{handler:'watch'},{local:true},{query:['q']},{path:'/a/{any}'}])
    assert.throws(()=>declaration({...read,...change}))
})
