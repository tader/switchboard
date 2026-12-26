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
  for (const bad of ['/items/ab/a','/items/1/..','/items/1/a%2Fb','/items/1/a?','/items/1/a?&&','/items/1/a/b','/items/1/a#','/items/1/'+ 'b'.repeat(97)]) await assert.rejects(send({url:origin+bad}))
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

test('incoming methods and query fields are bound to one rule and expansions need review',async()=>{
  const readPage={...read,path:'/v1/(default)/items/{slug}',incoming:['GET','PUT'],query:['page']}
  const write={...post,path:'/v1/items:save',incoming:['PUT']}
  const grants=declaration(readPage,write).required
  const received:string[]=[]
  const transport:NonNullable<Parameters<typeof workerNetwork>[1]>=async(_g,url)=>{
    received.push(url)
    return new Response('private failure details',{status:404})
  }
  const get=workerNetwork(grants,transport)!
  const put=workerNetwork(grants,transport,'PUT')!
  assert.equal(workerNetwork(grants,transport,'POST'),undefined)
  const signal=new AbortController().signal
  const page={type:'request',method:'GET',url:origin+'/v1/(default)/items/a?page=b%2Bc'}
  const save={type:'request',method:'POST',url:origin+'/v1/items:save',body:'{}'}
  const response=await get(page,signal)
  assert.equal(response.status,404)
  assert.equal(response.body,null)
  for(const suffix of ['&page=2','&extra=1','#x']) await assert.rejects(get({...page,url:page.url+suffix},signal))
  await assert.rejects(get(save,signal))
  await put(save,signal)
  await assert.rejects(put(save,signal))
  assert.deepEqual(received,[page.url,save.url])
  const prior=reviewUpdate(undefined,'source',declaration(readPage,write)).candidate
  for(const expanded of [{...write,incoming:['PUT','GET']},{...readPage,query:['page','filter']}])
    assert.equal(reviewUpdate(prior,'source',declaration(expanded)).requiresReview,true)
  assert.throws(()=>declaration({...readPage,handler:undefined}))
})

test('static write references project bounded fields without following external schemas',async()=>{
  const {isolatedReference}=await import('../server/plugins/sandbox/approval.ts')
  const parse=(property:unknown)=>isolatedReference.parse({
    openapi:'3.0.3',info:{title:'Example',version:'1'},servers:[{url:origin}],
    paths:{'/items':{post:{operationId:'createItem',servers:[{url:origin}],requestBody:{
      content:{'application/json':{schema:{type:'object',properties:{title:property}}}}
    }}}}
  })
  const doc=parse({type:'string',example:'discarded'})
  assert(!JSON.stringify(doc).includes(origin))
  assert(!JSON.stringify(doc).includes('discarded'))
  const object=parse({type:'object',description:'Display options',properties:{child:{$ref:origin}}})
  assert.deepEqual(object.paths['/items'].post?.requestBody?.content['application/json'].schema.properties.title,
    {type:'object',description:'Display options'})
  assert(!JSON.stringify(object).includes(origin))
  assert.throws(()=>parse({type:'object',description:'x'.repeat(2049)}))
  assert.throws(()=>parse({$ref:origin}))
  assert.throws(()=>parse({type:'array',items:{type:'array'}}))
  assert.equal(parse({type:'array',items:{type:'object',properties:{label:{type:'string'}}}})
    .paths['/items'].post?.operationId,'createItem')
})

test('linked worker sends only matching owner-approved requests, including each redirect and form submission',async()=>{
  const {registerSessionLinks,shareField,bindSessionLink,linkedSession}=await import('../server/plugins/sandbox/session-link.ts')
  const {browserBinding}=await import('../server/plugins/sandbox/browser.ts')
  const login={type:'browser' as const,mode:'interactive' as const,start:origin+'/login',sessionCookie:'sample'}
  const page={origin,handler:'request',path:'/start',methods:['GET'],incoming:['GET','PUT']}
  const data={...page,path:'/data',query:['offset']}
  const change={...post,form:true,maxPosts:2,incoming:['PUT'],headers:['x-check']}
  const routes=[page,data,change]
  const provider=permissionSchema.parse({version:1,required:[login,{type:'network.http',rules:routes.map(r=>({...r,shareWith:'reader'}))}]})
  const receive=(rules:object[])=>declaration(...rules.map(r=>({...r,sessionFrom:'source'})))
  const consumer=receive(routes)
  const prior=reviewUpdate(undefined,'binding',consumer).candidate
  assert(reviewUpdate(prior,'binding',receive([page,data,{...change,maxPosts:3}])).requiresReview)
  for(const other of [{incoming:['GET']},{headers:['authorization']},{maxPosts:101},{local:true},{path:'/a/{id}'},{origin:'https://other.example.org'}])
    assert.throws(()=>receive([page,{...change,...other}]))
  assert.throws(()=>declaration({...page,sessionFrom:'source'},data))
  const service={id:'source'} as any, reader={id:'reader'} as any
  const lifetime=new AbortController()
  const config:Record<string,unknown>={sourceBinding:'source-key',origin}
  for(const [target,permissions] of [[service,provider],[reader,consumer]] as const) {
    const rules=permissions.required.flatMap(g=>g.type==='network.http'?g.rules:[])
    registerSessionLinks(target,rules,'source-key',lifetime.signal,()=>permissions.required)
    if(target===service)for(const rule of rules)config[shareField(rule)]=true
  }
  const credentials={session:{binding:browserBinding(login),value:'example-cookie'}}
  const load=(owner:string,ref:string)=>{
    assert.equal(owner,'owner')
    assert.equal(ref,'browser')
    return {service,row:{status:'ok'},conn:{id:ref,serviceId:service.id,config,bindingRevision:'rev',credentials,account:{id:'subject',label:'Example'}} as any}
  }
  const input={browserConnection:'browser'}
  const link=()=>linkedSession('owner',reader,{config:input} as any,load)!
  bindSessionLink('owner',reader,input,load)
  const source=link()
  assert.equal(source.worker?.account?.id,'subject')
  assert(!JSON.stringify(input).includes('example-cookie'))
  assert.throws(()=>workerNetwork(consumer.required,undefined,'GET'))
  assert.throws(()=>workerNetwork(receive([{...page,query:['more']}]).required,undefined,'GET',source))
  let location='/data?offset=2'
  const seen:string[]=[]
  const run=workerNetwork(consumer.required,async(_,url,_signal,method,payload,cookie,_v,_s,_u,check,headers)=>{
    assert.equal(cookie,'sample=example-cookie')
    await check!()
    seen.push(url)
    if(url.endsWith('/start'))return new Response(null,{status:302,headers:{location}})
    if(method==='POST'){
      assert.equal(headers?.origin,origin)
      assert.equal(headers?.referer,origin+'/data?offset=2')
      assert.equal(headers?.['content-type'],'application/x-www-form-urlencoded')
      assert.equal(payload,'value=one')
    }
    return Response.json({ok:true})
  },'PUT',source)!
  const get=(url:string)=>run({type:'request',method:'GET',url},lifetime.signal)
  const submit=()=>run({type:'request',method:'POST',url:'/register',body:'value=one',headers:{'x-check':'fixture'}},lifetime.signal)
  for(const bad of [origin+'/data','//other.example.org','/data?q=1','/data?offset=1&offset=2'])await assert.rejects(get(bad))
  assert.equal(seen.length,0)
  await get('/start')
  assert.deepEqual(seen,[origin+'/start',origin+'/data?offset=2'])
  await submit();await submit()
  await assert.rejects(submit(),/Write denied/)
  for(location of ['/denied','https://other.example.org/data','/data?other=1'])await assert.rejects(get('/start'))
  assert.equal(seen.length,7)
  const last=Object.keys(config).at(-1)!
  config[last]=false
  assert.throws(link)
  await assert.rejects(get('/data'))
  config[last]=true
  credentials.session.value='rotated'
  await assert.rejects(get('/data'),/changed/)
  assert.equal(seen.length,7)
})

test('linked renewal checks incoming methods, consent and concurrent session changes before saving',async()=>{
  const {registerSessionLinks,shareField,bindSessionLink,renewLinkedSession}=await import('../server/plugins/sandbox/session-link.ts')
  const {browserBinding}=await import('../server/plugins/sandbox/browser.ts')
  const login={type:'browser' as const,mode:'interactive' as const,start:origin+'/login',sessionCookie:'sample',
    complete:'/done',sessionCheck:{cookiePath:'/',path:'/account'}}
  const rule={origin,handler:'request',path:'/start',methods:['GET'],incoming:['GET']}
  const source={id:'source'} as any, reader={id:'reader'} as any
  const lifetime=new AbortController()
  const provider=permissionSchema.parse({version:1,required:[login,{type:'network.http',rules:[{...rule,shareWith:'reader'}]}]})
  const consumer=declaration({...rule,sessionFrom:'source'})
  const config:Record<string,unknown>={sourceBinding:'source-key',origin}
  let renewals=0, saves=0
  let change=()=>{}
  for(const [target,permissions] of [[source,provider],[reader,consumer]] as const) {
    const rules=permissions.required.flatMap(g=>g.type==='network.http'?g.rules:[])
    registerSessionLinks(target,rules,'source-key',lifetime.signal,()=>permissions.required,async conn=>{
      renewals++
      change()
      return {...conn.credentials.session,value:'replacement'}
    })
    if(target===source)config[shareField(rules[0])]=true
  }
  const credentials={session:{binding:browserBinding(login),value:'original',subject:'one',expires:Date.now()+10000}}
  const load=()=>({service:source,row:{status:'ok'},conn:{id:'browser',serviceId:source.id,config,bindingRevision:'rev',
    credentials:structuredClone(credentials),account:{id:'example.org:one',label:'Example'}} as any})
  const input={browserConnection:'browser'}
  bindSessionLink('owner',reader,input,load)
  const run=(method='GET')=>renewLinkedSession('owner',reader,{config:input} as any,load,method,lifetime.signal,(id,value:any)=>{
    assert.equal(id,'browser')
    assert.equal(value.session.value,'replacement')
    saves++
  })
  await run('POST')
  assert.equal(renewals,0)
  change=()=>{credentials.session.value='rotated'}
  await assert.rejects(run(),/changed during renewal/)
  assert.equal(saves,0)
  change=()=>{}
  await run()
  assert.equal(saves,1)
  change=()=>lifetime.abort()
  await assert.rejects(run())
  assert.equal(saves,1)
})

test('tenant selection requires exact HTTPS origins and only applies to linked worker routes',async()=>{
  const {tenantOrigins,tenantTemplate,bindTenant}=await import('../server/plugins/sandbox/permissions.ts')
  for(const list of [[],[origin,origin],Array(17).fill(origin),[tenantTemplate],['http://example.org'],
    ['https://*.example.org'],[origin+'/'],[origin+'?redirect'],['https://user@example.org']])
    assert.equal(tenantOrigins.safeParse(list).success,false)
  const rule={origin:tenantTemplate,path:'/data',handler:'request',methods:['GET'],incoming:['GET']}
  const declaration=(fields:object)=>permissionSchema.parse({version:1,tenant:true,
    required:[{type:'network.http',rules:[{...rule,...fields}]}]})
  assert.throws(()=>declaration({}))
  assert.throws(()=>declaration({sessionFrom:'source',origin}))
  const template=declaration({sessionFrom:'source'})
  const result=bindTenant(template.required,origin)
  assert.equal((result[0] as any).rules[0].origin,origin)
  assert.equal((template.required[0] as any).rules[0].origin,tenantTemplate)
})
