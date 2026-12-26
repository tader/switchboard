import { test } from 'node:test'
import assert from 'node:assert/strict'
import { permissionSchema,reviewUpdate } from '../server/plugins/sandbox/permissions.ts'
import { workerNetwork } from '../server/plugins/sandbox/worker-network.ts'
import { matchesNavigation,navigationTemplate } from '../server/plugins/sandbox/xml-template.ts'

const origin='https://example.org'
const route={origin,handler:'request',sessionFrom:'source',incoming:['GET','PUT']}
const read={...route,methods:['GET'],path:'/catalog'}
const choose={...route,methods:['POST'],xml:true,headers:['accept','locale'],path:'/select',
  navigation:['<select day="',{type:'date-dmy'},'">',
    {type:'repeat',min:1,max:2,parts:['<item key="',{type:'identifier'},'">',{type:'integer'},'</item>']},
    '</select>'],maxPosts:2}
const change={...route,incoming:['PUT'],methods:['POST'],xml:true,path:'/save',maxPosts:100}
const declaration=(...rules:object[])=>permissionSchema.parse({version:1,required:[{type:'network.http',rules}]})
const input='<select day="14-01-2027"><item key="a">-1</item></select>'

test('navigation matches the entire bounded template without markup in slots',()=>{
  const parsed=navigationTemplate.parse(choose.navigation)
  assert(matchesNavigation(parsed,input))
  const item='<item key="b">2</item>'
  assert(matchesNavigation(parsed,input.replace('</select>',item+'</select>')))
  for (const candidate of [
    input.replace('</select>',item+item+'</select>'),input.replace(/<item.*item>/,''),
    input+'\n',input.replace('-1','1.2'),input.replace('14-','14/'),input.replace('a"','&amp;"'),
    input.replace('a"','b" save="yes"'),input.replace('-1','<extra/>'),input.replace('a"', 'x'.repeat(129)+'"'),
  ]) assert(!matchesNavigation(parsed,candidate))
})

test('only approved linked XML routes may navigate from a read',()=>{
  const current=declaration(read,choose,change)
  const prior=reviewUpdate(undefined,'binding',current).candidate
  assert(!reviewUpdate(prior,'binding',current).requiresReview)
  for(const other of [{navigation:['<other/>']},{headers:['locale','region']}])
    assert(reviewUpdate(prior,'binding',declaration(read,{...choose,...other},change)).requiresReview)
  assert(reviewUpdate(prior,'binding',declaration(read,choose,{...change,xml:undefined})).requiresReview)
  for (const other of [
    {sessionFrom:undefined},{form:true},{xml:undefined},{navigation:undefined},{maxPosts:3},{query:['id']},
    {methods:['GET','POST']},{navigation:['<a>',{type:'repeat',min:0,max:10,parts:['x']},'</a>']},
    {navigation:['<a>',{type:'repeat',min:1,max:2,parts:[choose.navigation[3]]},'</a>']},
    ...['cookie','authorization','host','content-length','origin','connection','referer','x-method','method','transfer-encoding'].map(name=>({headers:[name]})),
  ]) assert.throws(()=>declaration({...choose,...other}))
  assert.throws(()=>declaration({...read,headers:['locale']}))
})

test('linked XML enforces submission budgets, navigation bodies and destination headers',async ()=>{
  const required=declaration(read,choose,change).required
  const routes=required.flatMap(g=>g.type==='network.http'?g.rules:[])
  const signal=new AbortController().signal
  let calls=0
  const source={id:'a',revision:'rev',lifetime:signal,cookie:'test=fixture',worker:{origin,routes,account:undefined},beforeSend:async()=>{}}
  const run=(incoming:string)=>workerNetwork(required,async(_,url,_signal,method,payload,cookie,_v,_s,_u,_check,headers)=>{
    calls++
    assert.equal(cookie,source.cookie)
    if (method==='POST') {
      assert.equal(headers?.referer,origin+'/catalog')
      assert.equal(headers?.origin,origin)
      assert.equal(headers?.['content-type'],'text/xml')
      assert.equal(payload,url.endsWith('/select')?input:'<save/>')
    }
    return new Response('ok')
  },incoming,source)!
  const get=run('GET')
  const load={type:'request',method:'GET',url:'/catalog'}
  const select={type:'request',method:'POST',url:'/select',body:input,headers:{locale:'en'}}
  const save={type:'request',method:'POST',url:'/save',body:'<save/>'}
  await assert.rejects(get(select,signal))
  await get(load,signal)
  await assert.rejects(get(save,signal))
  await assert.rejects(get({...select,body:'<save/>'},signal))
  await assert.rejects(get({...select,headers:{locale:'en',cookie:'other'}},signal))
  await get(select,signal)
  await assert.rejects(get(select,signal))
  assert.equal(calls,2)
  const put=run('PUT')
  await put(load,signal)
  await assert.rejects(put({...save,body:'<!DOCTYPE x><save/>'},signal))
  await put(select,signal)
  for(let i=0;i<100;i++)await put(save,signal)
  await assert.rejects(put(save,signal))
  await put(select,signal)
  await assert.rejects(put(select,signal))
  assert.equal(calls,105)
  assert.equal(workerNetwork(declaration(read,choose).required,undefined,'PUT',source),undefined)
})

test('tenant pages bind one reviewed path per server, including navigation literals',async()=>{
  const {tenantTemplate,bindTenant,validTenants}=await import('../server/plugins/sandbox/permissions.ts')
  const template={version:1,tenant:true,tenantPage:true,required:[{type:'network.http',rules:[
    {...read,origin:tenantTemplate,path:'/__page__'},
    {...choose,origin:tenantTemplate,navigation:['<select page="/__page__">',{type:'integer'},'</select>']},
  ]}]}
  const {siteOrigin}=await import('../server/plugins/sandbox/permissions.ts')
  const connectionSite={domain:'example.org',page:'/catalog/items'}
  const dynamic={...template,connectionSite,required:template.required.map(g=>({...g,rules:g.rules.map(r=>({...r,peerSession:true}))}))}
  const scoped=permissionSchema.parse(dynamic)
  const approved=reviewUpdate(undefined,'source',scoped).candidate
  assert(!reviewUpdate(approved,'source',scoped).requiresReview)
  assert(reviewUpdate(approved,'source',{...scoped,connectionSite:undefined}).requiresReview)
  for(const change of [{page:'/other'},{domain:'example.com'}])
    assert(reviewUpdate(approved,'source',{...scoped,connectionSite:{...connectionSite,...change}}).requiresReview)
  assert(validTenants(scoped,[]))
  assert(validTenants(scoped,['https://one.example.org/catalog/items']))
  assert(!validTenants(scoped,['https://one.example.org/different']))
  assert.equal(siteOrigin(connectionSite,'https://one.example.org/'),'https://one.example.org')
  for(const raw of ['http://one.example.org','https://example.org','https://one.example.org.example.com',
    'https://one.two.example.org','https://one.example.org:8080','https://user@one.example.org',
    'https://one.example.org/path','https://one.example.org?x','https://one.example.org#x'])
    assert.equal(siteOrigin(connectionSite,raw),undefined)
  for(const page of ['/select','/__page__','/a/../b','/path?q=1'])
    assert.throws(()=>permissionSchema.parse({...dynamic,connectionSite:{...connectionSite,page}}))
  const parsed=permissionSchema.parse(template)
  assert(validTenants(parsed,[origin+'/items/one']))
  for(const pages of [[origin],[origin+'/'],[origin+'/items?q=1'],[origin+'/select'],
    [origin+'/a/../secret'],[origin+'/a',origin+'/b'],['http://example.org/items']])
    assert(!validTenants(parsed,pages))
  const bound=bindTenant(parsed.required,origin,'/items/one')
  const routes=bound.flatMap(g=>g.type==='network.http'?g.rules:[])
  assert.equal(routes[0].path,'/items/one')
  assert.equal(routes[1].path,'/select')
  assert.equal(routes[1].navigation?.[0],'<select page="/items/one">')
  assert.throws(()=>permissionSchema.parse({...template,tenant:false}))
})
