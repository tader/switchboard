import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {approve,isolatedPackage} from '../server/plugins/sandbox/approval.ts'
import {profileServices} from '../server/plugins/sandbox/host-profile.ts'
import {matchesHttp,permissionSchema,reviewUpdate} from '../server/plugins/sandbox/permissions.ts'
import {relays} from '../server/plugins/sandbox/relay.ts'
import {relayLookup} from '../server/plugins/sandbox/network.ts'
import type {Connection,PluginManifest} from '../server/plugins/api.ts'

const rule={origin:'https://tenant.invalid',methods:['GET' as const],path:'/items',
  profile:{id:'token',service:'sample',name:'Sample',label:'Token',site:'url' as const,auth:'bearer' as const,checks:[{path:'/me'}]}}
const other={...rule,origin:'https://example.org',profile:{...rule.profile,service:'extra',name:'Extra',site:undefined}}
const permissions={version:1 as const,tenant:true as const,required:[{type:'network.http' as const,rules:[rule,other]}],
  optional:[{feature:'local',reason:'Local',grants:[{type:'network.local' as const}]},
    {feature:'internet',reason:'Internet',grants:[{type:'network.connect' as const}]}]}
const worker=`export default async(ctx,args)=>{
 if(JSON.stringify(args).includes('synthetic-secret')) throw Error()
 if(args.action==='operations')return []
 return {account:{label:args.profiles[0].name}}
}`
function fixture(features:string[],tenants:string[],socket=false,code=worker) {
  const dir=mkdtempSync(join(tmpdir(),'example-'))
  try {
    const manifest:PluginManifest=JSON.parse(JSON.stringify({version:'1.0.0',name:'Sample',id:'sample',permissions}))
    if(socket) (manifest.permissions!.required[0] as any).rules[0].path="/"
    if(socket) (manifest.permissions!.required[0] as any).rules[0].profile.socket={
      path:'/socket',field:'state',greeting:'ready',reply:'login',token:'key',accepted:'ok',rejected:'error',proxy:true}
    writeFileSync(join(dir,'plugin.json'),JSON.stringify(manifest))
    writeFileSync(join(dir,'index.ts'),code)
    const pkg=isolatedPackage(dir,manifest,undefined,()=>undefined)
    const decision=approve(pkg,'owner',features,tenants)
    return isolatedPackage(dir,manifest,undefined,()=>decision)
  } finally {rmSync(dir,{recursive:true,force:true})}
}
const server='https://one.example.org'
const signIn=(method:any,url:string)=>method.connect({config:{url,token:'synthetic-secret'}})
const request=(url:string,method='GET')=>({url:new URL(url),method,headers:new Headers()})
const connection=(methodId:string,step:any):Connection=>({name:'Test',serviceId:'sample',methodId,id:'fixture',...step})

test('fixed profiles bind to the approved service, target, method and credential',async()=>{
  const pkg=fixture([],[server])
  assert.equal(matchesHttp(pkg.review.candidate.grants,'https://example.org/items','GET',false),false)
  const life=new AbortController()
  let calls=0
  const [sample,extra]=await profileServices(pkg,life.signal,undefined,undefined,async(_,url,_signal,verb,_body,_cookie,_values,_stream,_upload,_check,headers)=>{
    calls++
    assert.equal(url,server+'/context/me')
    assert.equal(verb,'GET')
    assert.equal(headers?.authorization,'Bearer synthetic-secret')
    return Response.json({name:'Sample'})
  })
  assert.equal(sample.service.authMethods.length,1)
  assert.equal(extra.service.id,'extra')
  const [method]=sample.service.authMethods
  for(const other of ['https://two.example.org',server+'?next',server+'/%2f','http://127.0.0.1','https://user@example.org'])
    await assert.rejects(signIn(method,other))
  assert.equal(calls,0)
  const conn=connection(method.id,await signIn(method,server+'/context'))
  assert.ok(sample.bound(conn))
  assert.ok(!extra.bound(conn))
  assert.equal(calls,1)
  const req=request(server+'/context/items/1')
  await method.authorize(req,conn,{})
  assert.equal(req.headers.get('authorization'),'Bearer synthetic-secret')
  for(const invalid of [request(server+'/items'),request(req.url.href,'POST'),request(req.url.href+'?_method=DELETE'),request(req.url.href+'%2fother')])
    await assert.rejects(async()=>method.authorize(invalid,conn,{}))
  const [removed]=await profileServices(fixture(['internet'],[]),life.signal)
  assert.equal(removed.bound(conn),false)
  life.abort()
  assert.equal(sample.bound(conn),false)
  await assert.rejects(async()=>method.authorize(req,conn,{}))
})
test('new account routes require review and cannot replace a worker transport',()=>{
  const pkg=fixture([],[server])
  const next=structuredClone(permissions)
  next.required[0].rules[0].profile.checks[0].path='/new'
  assert.equal(reviewUpdate(pkg.previous,pkg.identity,permissionSchema.parse(next)).requiresReview,true)
  assert.equal(permissionSchema.safeParse({...permissions,tenant:undefined}).success,false)
})
test('only the chosen network zone is used for HTTP and WebSocket authentication',async()=>{
  const life=new AbortController()
  const [sample]=await profileServices(fixture(['local','internet'],[server],true),life.signal,undefined,undefined,
    async(grants)=>{assert.deepEqual(grants,[{type:'network.local'}]);return Response.json({name:'Test'})})
  const [,local,internet]=sample.service.authMethods
  const target='http://127.0.0.1:8123'
  await assert.rejects(signIn(internet,target))
  const conn=connection(local.id,await signIn(local,target))
  const rule=relays.get(sample.service)!.rule(conn)
  assert.equal(rule.origin,'ws://127.0.0.1:8123')
  assert.equal(rule.local,true)
  await relayLookup(rule,life.signal)
  await assert.rejects(relayLookup({...rule,local:false},life.signal))
  const sent:string[]=[]
  const frames=['ready','ok']
  const socket={closed:new Promise<void>(()=>{}),async send(value:any){sent.push(value)},
    async receive(){return JSON.stringify({state:frames.shift()})}}
  await local.authenticateWebSocket!(socket,conn,{force:false,signal:life.signal})
  assert.deepEqual(sent,[JSON.stringify({state:'login',key:'synthetic-secret'})])
  life.abort()
  assert.throws(()=>relays.get(sample.service)!.rule(conn))
})
test('unknown WebSocket schemas are rejected before compilation',async()=>{
  const pkg=fixture(['local'],[],true,`export default ()=>[{id:'test',title:'Test',mode:'command',inputSchema:{type:'object',pattern:'.'}}]`)
  await assert.rejects(profileServices(pkg,new AbortController().signal))
})
