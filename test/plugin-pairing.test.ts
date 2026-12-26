import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {approve,isolatedPackage} from '../server/plugins/sandbox/approval.ts'
import {pairingPolicy,pairingService} from '../server/plugins/sandbox/pairing.ts'
import {matchesHttp,permissionSchema,reviewUpdate} from '../server/plugins/sandbox/permissions.ts'
import type {Connection,PluginManifest} from '../server/plugins/api.ts'

const root='https://account.example.org'
const host='https://server.example.org'
const pairing={
  account:'/owner',publicFields:['name'],registry:{path:'/services'},probe:'/check',reference:root+'/description.yaml',
  device:{id:'code',label:'Code',start:{path:'/issue'},verification:root+'/verify'},
  browser:{id:'redirect',label:'Continue',start:{path:'/issue'},authorize:root+'/go',
    redirect:{client:'client',code:'pass',callback:'next',product:'app'}},
  manual:{id:'key',label:'Existing key'},poll:'/tickets',
  tokenHeader:'x-auth',clientHeader:'x-app-id',productHeader:'x-name',
  response:{id:'ticket',code:'pass',expires:'duration',token:'key'},
  resources:{token:'key',connections:'hosts',url:'url',name:'name',kind:'kind',owned:'mine',local:'lan',relay:'via'},
  suffixes:['example.org'],
}
const rule={origin:root,methods:['GET' as const],path:'/',pairing}
const permissions={version:1 as const,tenant:true as const,required:[{type:'network.http' as const,rules:[rule]}],
  optional:[{feature:'local',reason:'Local',grants:[{type:'network.local' as const}]},
    {feature:'internet',reason:'Internet',grants:[{type:'network.connect' as const}]}]}
const worker=`export default async(ctx,args)=>{
 if(JSON.stringify(args).includes('synthetic-secret')) throw Error()
 if(args.action==='rank') return [0,1,2]
 return {id:'sample',label:args.user.name}
}`
function fixture(features:string[],tenants:string[]) {
  const dir=mkdtempSync(join(tmpdir(),'example-'))
  try {
    const manifest:PluginManifest={version:'1.0.0',name:'Sample',id:'sample',permissions}
    writeFileSync(join(dir,'plugin.json'),JSON.stringify(manifest))
    writeFileSync(join(dir,'index.ts'),worker)
    const pkg=isolatedPackage(dir,manifest,undefined,()=>undefined)
    const decision=approve(pkg,'owner',features,tenants)
    return isolatedPackage(dir,manifest,undefined,()=>decision)
  } finally {rmSync(dir,{recursive:true,force:true})}
}

test('device pairing and discovery require explicit destinations, methods and server credentials',async()=>{
  const pkg=fixture([],[host])
  const life=new AbortController()
  let client=''
  const requests:string[]=[]
  const {service,bound}=pairingService('sample','Sample',pkg,life.signal,
    async(grants,url,_signal,method,_body,_cookie,_values,_stream,_upload,_check,headers)=>{
      requests.push(url)
      assert.deepEqual(grants,[{type:'network.connect'}])
      const key=headers?.['x-auth']
      if(url===root+'/issue'){
        assert.equal(method,'POST')
        assert.equal(key,undefined)
        client=headers!['x-app-id']
        return Response.json({ticket:3,pass:'pair',duration:60})
      }
      assert.equal(headers!['x-app-id'],client)
      if(url===root+'/tickets/3') return Response.json({key:'synthetic-secret-account'})
      if(url===root+'/owner') return Response.json({name:'Test',secret:'synthetic-secret-account'})
      if(url===root+'/services') return Response.json([
        {key:'synthetic-secret-other',hosts:[{url:'https://other.example.org'}]},
        {key:'synthetic-secret-server',hosts:[{url:host}]},
      ])
      assert.equal(url,host+'/check')
      assert.equal(key,'synthetic-secret-server')
      return Response.json({})
    })
  const [redirect,code,manual]=service.authMethods
  const args:any={config:{mode:'approved'},state:'state123',callbackUrl:'https://app.example.org/callback'}
  const browser:any=await redirect.connect(args)
  const fragment=new URLSearchParams(new URL(browser.redirect).hash.slice(2))
  assert.equal(fragment.get('client'),client)
  assert.equal(fragment.get('pass'),'pair')
  assert.equal(fragment.get('next'),args.callbackUrl+'?state=state123')
  const step:any=await code.connect(args)
  assert.equal(step.device.userCode,'pair')
  const result:any=await code.poll!({...args,pending:step.pending})
  const conn:Connection={name:'Test',serviceId:'sample',methodId:code.id,id:'fixture',...result}
  assert.ok(bound(conn))
  assert.equal(conn.config.serverUrl,host)
  assert.equal(requests.some(r=>r.includes('other.example.org')),false)
  for(const [url,key] of [[host,'synthetic-secret-server'],[root,'synthetic-secret-account']]) {
    const req={url:new URL(url),method:'GET',headers:new Headers()}
    await code.authorize(req,conn,{})
    assert.equal(req.headers.get('x-auth'),key)
  }
  await assert.rejects(async()=>manual.connect({...args,config:{mode:'local',token:'synthetic-secret-account'}}))
  await assert.rejects(async()=>code.authorize({url:new URL(host),method:'POST',headers:new Headers()},conn,{}))
  await assert.rejects(async()=>code.authorize({url:new URL('https://other.example.org'),method:'GET',headers:new Headers()},conn,{}))
  life.abort()
  assert.equal(bound(conn),false)
})
test('paired servers never imply unrestricted network or account token access',()=>{
  const pkg=fixture(['local','internet'],[])
  const policy=pairingPolicy(pkg)
  assert.throws(()=>policy.server('approved',host))
  assert.throws(()=>policy.server('internet','http://example.org'))
  assert.throws(()=>policy.server('local',root))
  assert.throws(()=>policy.server('local','http://user:pass@127.0.0.1'))
  assert.throws(()=>policy.server('internet',host+'?q=yes'))
  const values=policy.bind('key',{mode:'local',serverUrl:'http://127.0.0.1:8080/site'},crypto.randomUUID())
  assert.throws(()=>policy.check(values,new URL('http://127.0.0.1:8080/other'),'GET'))
  assert.equal(policy.check(values,new URL(values.serverUrl+'/items'),'GET').local,true)
  assert.throws(()=>policy.check(values,new URL(host),'GET'))
  assert.equal(policy.check({...values,aliases:true},new URL(host),'GET').server,false)
  const next=structuredClone(permissions)
  next.required[0].rules[0].pairing.registry.path='/elsewhere'
  assert.equal(reviewUpdate(pkg.previous,pkg.identity,permissionSchema.parse(next)).requiresReview,true)
  assert.equal(matchesHttp(pkg.declaration.required,root+'/','GET',false),false)
})
