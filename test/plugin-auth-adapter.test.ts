import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type {PluginManifest} from '../server/plugins/api.ts'
import {isolatedPackage,approve} from '../server/plugins/sandbox/approval.ts'
import {adapterService} from '../server/plugins/sandbox/auth-adapter.ts'
import {adapterNetwork} from '../server/plugins/sandbox/adapter-network.ts'
import {featureField,permissionSchema,reviewUpdate,matchesPath} from '../server/plugins/sandbox/permissions.ts'
import {connectionChanged} from '../server/connection-events.ts'

const origin='https://example.org'
const target='https://sample.example.org'
const adapter={
  tenant:'site',base:'/data/',config:['site'],credentials:['origin','key'],headers:['authorization'],
  requests:[{url:origin+'/login',methods:['POST' as const],cookies:true as const}],
  methods:[{id:'direct',name:'Sign in',fields:[
    {key:'site',label:'Site',type:'text' as const,required:true},
    {key:'input',label:'Code',type:'secret' as const},
  ]}],
}
const read={origin,path:'/data/',methods:['GET' as const],adapterRoute:'prefix' as const,adapter}
const edit={origin,path:'/data/{id}',methods:['PUT' as const],adapterRoute:'exact' as const}
const declaration={
  version:1 as const,required:[{type:'network.http' as const,rules:[read]},{type:'secrets.read' as const,name:'session'}],
  optional:[{feature:'edit',reason:'Edit items',grants:[{type:'network.http' as const,rules:[edit]}]}],
}
const plugin=`export default async (ctx,args)=>{
  if(args.action==='connect'){
    const origin='https://'+args.config.site+'.example.org'
    const response=await ctx.http.fetch(origin+'/login',{method:'POST',body:JSON.stringify({input:args.config.input})})
    const key=response.headers.getSetCookie()[0].split('=')[1]
    return {account:{label:'Example'},config:{site:origin},credentials:{origin,key}}
  }
  if(args.action==='authorize'){
    if(args.force) await ctx.http.fetch(args.credentials.origin+'/login',{method:'POST',body:'{}'})
    return {headers:{authorization:'Bearer '+args.credentials.key}}
  }
}`
test('authentication requires the entire reviewed login contract',()=>{
  assert.ok(matchesPath('/items/{slugs}','/items/item-1%2Citem-2'))
  assert.ok(!matchesPath('/items/{slugs}','/items/item-1%2Fitem-2'))
  const parsed=permissionSchema.parse(declaration)
  const previous={source:'same',features:[],grants:parsed.required}
  assert.equal(reviewUpdate(previous,'same',parsed).requiresReview,false)
  for(const change of [{headers:['authorization','cookie']},{credentials:['origin','key','password']},
    {requests:[{url:origin+'/other',methods:['GET']}]}]){
    const next=structuredClone(declaration)
    Object.assign(next.required[0].rules![0].adapter,change)
    assert.equal(reviewUpdate(previous,'same',permissionSchema.parse(next)).requiresReview,true)
  }
  for(const change of [{headers:['host']},{headers:['x-http-method-override']},
    {requests:[{url:target+'/login',methods:['GET']}]},{config:['input']}]){
    const next=structuredClone(declaration)
    Object.assign(next.required[0].rules![0].adapter,change)
    assert.equal(permissionSchema.safeParse(next).success,false)
  }
  assert.equal(permissionSchema.safeParse({...declaration,required:declaration.required.slice(0,1)}).success,false)
  assert.equal(permissionSchema.safeParse({...declaration,required:[...declaration.required,{type:'network.connect'}]}).success,false)
})

test('login broker enforces exact targets and separates response metadata',async()=>{
  let calls=0
  const request={type:'request',url:target+'/login',method:'POST',body:'{}'}
  const send=adapterNetwork(adapter,target,undefined,undefined,async()=>{
    calls++
    return new Response(null,{status:303,headers:{location:origin,'set-cookie':'key=demo','x-other':'private'}})
  })
  const signal=new AbortController().signal
  for(const patch of [{url:origin+'/login'},{url:target+'/login?input=x'},{method:'PUT'},{headers:{cookie:'demo'}},
    {url:target+'/login/'},{url:target+'/login#fragment'},{body:'{"_method":"DELETE"}'}])
    await assert.rejects(send({...request,...patch},signal))
  const result=await send(request,signal)
  assert.equal(calls,1)
  assert.equal(result.status,303)
  assert.deepEqual([...result.headers],[['set-cookie','key=demo']])
})

test('Deno signs in on the selected subdomain, enforces both approvals and cancels renewal',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'example-adapter-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const manifest:PluginManifest={id:'example',name:'Example',version:'1.0.0',permissions:declaration}
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(manifest))
  writeFileSync(join(dir,'index.ts'),plugin)
  const readPackage=()=>isolatedPackage(dir,manifest,undefined,()=>undefined)
  const original=readPackage()
  const controller=new AbortController()
  let begin!:()=>void
  const started=new Promise<void>(resolve=>{begin=resolve})
  const load=(features:string[])=>{
    const pkg=isolatedPackage(dir,manifest,undefined,()=>approve(original,'admin',features))
    return adapterService('example','Example',pkg,controller.signal,undefined,undefined,false,
      async(_grants,url,signal,method,payload)=>{
        assert.equal(url,target+'/login')
        assert.equal(method,'POST')
        if (payload==='{}') {
          begin()
          return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
        }
        assert.equal(payload,'{"input":"sample"}')
        return new Response('ok',{headers:{'set-cookie':'key=sample'}})
      })
  }
  const {service,bound}=load(['edit'])
  const method=service.authMethods[0]
  const field=featureField(original.identity,original.declaration.optional[0])
  const setup=async(site:string,edit:boolean)=>{
    const step=await method.connect({state:'',callbackUrl:'',config:{site,input:'sample',[field]:edit}})
    assert.ok('credentials' in step && step.config)
    return {id:'item',name:'Example',methodId:method.id,serviceId:service.id,config:step.config,credentials:step.credentials}
  }
  for (const site of ['nested.other','http://sample','sample:80','sample/login','user@sample'])
    await assert.rejects(setup(site,false))
  const reader=await setup('sample',false),editor=await setup('sample',true)
  const call=async(conn:typeof reader,methodName:string,path:string,force=false)=>{
    const req={method:methodName,url:new URL(path,target),headers:new Headers({'x-original-url':'/other'})}
    await method.authorize(req,conn,{force})
    return [...req.headers]
  }
  assert.equal(bound(reader),true)
  assert.equal(load([]).bound(editor),false)
  assert.equal(reader.config.input,undefined)
  assert.deepEqual(await call(reader,'GET','/data/books'),[['authorization','Bearer sample']])
  assert.deepEqual(await call(editor,'PUT','/data/23'),[['authorization','Bearer sample'],['content-type','application/json']])
  await assert.rejects(call(reader,'PUT','/data/23'))
  for (const path of ['/data/key','/data/23?extra=1','https://other.example.org/data/23','/data/23/other'])
    await assert.rejects(call(editor,'PUT',path))
  for (const path of ['/data/%2fother','/data/books?_method=DELETE','/data//items','/login'])
    await assert.rejects(call(editor,'GET',path))
  const renewing=call(reader,'GET','/data/books',true)
  await Promise.race([renewing,started])
  connectionChanged(reader.id)
  await assert.rejects(renewing)
})

test('only the approved token exchange can use a configured client secret',async()=>{
  const tokenUrl=origin+'/token'
  const rule={...adapter,tenant:undefined,requests:[{url:tokenUrl,methods:['POST' as const],form:true as const}],
    oauth:{tokenUrl,authorizeUrl:origin+'/authorize'}}
  const input={type:'request',url:tokenUrl,method:'POST',body:'client_id=client&grant_type=refresh_token'}
  let calls=0
  const send=adapterNetwork(rule,origin,'client','sample-secret',async(_grants,_url,_signal,_method,payload)=>{
    const data=new URLSearchParams(String(payload))
    assert.equal(data.get('client_secret'),calls===2?null:'sample-secret')
    calls++
    return Response.json({value:calls===2?'sample-secret':'example'})
  })
  const signal=new AbortController().signal
  await assert.rejects(send({...input,body:'client_id=client&grant_type=client_credentials'},signal))
  await assert.rejects(send({...input,url:tokenUrl+'?override=1'},signal))
  assert.deepEqual(await (await send(input,signal)).json(),{value:'example'})
  await assert.rejects(send(input,signal),/Unsafe token response/)
  await send({...input,body:'client_id=other&grant_type=refresh_token'},signal)
  assert.equal(calls,3)
})
