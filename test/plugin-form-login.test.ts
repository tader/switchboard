import test from 'node:test'
import assert from 'node:assert/strict'
import { Secret, TOTP } from 'otpauth'
import { permissionSchema,reviewUpdate,bindTenant,selectedGrants } from '../server/plugins/sandbox/permissions.ts'
import { formSignIn } from '../server/plugins/sandbox/form-login.ts'
import { formBinding,sessionHeader } from '../server/plugins/sandbox/browser.ts'

const origin='https://catalog.example.org'
const issuer='https://identity.example.org'
const relay='https://relay.example.org'
const spec={
  origin,issuer,relay,start:'/login',sessionCookie:'sample',sessionCheck:{cookiePath:'/',path:'/profile'},
  verificationField:'guard',challenges:[
    {kind:'username' as const,path:'/enter/name',fields:['name']},
    {kind:'password' as const,path:'/enter/pass',fields:['pass']},
    {kind:'code' as const,path:'/verify',fields:['answer'],formId:'confirm',required:['nonce']},
  ],returns:{fields:['ticket'],service:['/finish'],relay:['/exchange']},
  continuation:{success:'ok',location:'target'},
}
const fields={username:'reader',password:'test-password',setupKey:new Secret().base32}
const signal=new AbortController().signal
const grant={type:'network.http',rules:[],formLogin:spec}
function permissions(login:object,server=origin,tenant=false) {
  return permissionSchema.parse({version:1,tenant:tenant||undefined,required:[{type:'network.http',rules:[
    {handler:'request',origin:server,path:'/items',shareWith:'reader',methods:['GET'],incoming:['GET']},
  ]}],optional:[{feature:'login',reason:'Sign in',grants:[{...grant,formLogin:login}]}]})
}

test('form login requires a separately approved issuer, service and field policy',()=>{
  const parsed=permissions(spec)
  const prior={source:'source',features:['login'],grants:selectedGrants(parsed,['login'])}
  assert(!reviewUpdate(prior,'source',parsed).requiresReview)
  for(const change of [{issuer:'https://other.example.org'},{sessionCookie:'other'},{verificationField:'another'}]) {
    const updated=reviewUpdate(prior,'source',permissions({...spec,...change}))
    assert(updated.requiresReview)
    assert.deepEqual(updated.candidate.features,[])
  }
  for(const change of [{issuer:origin},{issuer:'http://example.org'},{relay:issuer},{challenges:[]},
    {start:'//other'},{returns:{fields:['ticket'],service:['/']}}]) assert.throws(()=>permissions({...spec,...change}))
  assert.throws(()=>permissionSchema.parse({version:1,required:[grant]}))
  const tenant='https://tenant.invalid'
  const declaration=permissions({...spec,origin:tenant},tenant,true)
  const bound=bindTenant(selectedGrants(declaration,['login']),origin)
  assert.deepEqual(bound,prior.grants)
  assert.throws(()=>bindTenant(selectedGrants(declaration,['login']),issuer))
})

const redirect=(location:string,status=303)=>new Response(null,{status,headers:{location}})
const challenge=(name:string,action:string)=>new Response(
  '<form id="confirm" method="POST" action="'+action+'"><input type="hidden" name="guard" value="x&amp;y">'+
  '<input type="hidden" name="nonce" value="abc"><input name="'+name+'" type="'+(name==='pass'?'password':'text')+'"></form>',
  {headers:{'set-cookie':'progress=test-step; Secure; Path=/'}})
const finish=()=>new Response('done',{headers:{'set-cookie':'sample=test-session; Secure; Path=/; Max-Age=180'}})
const handoff=(target:string)=>new Response('<form method="post" action="'+target+'"><input type="hidden" name="ticket" value="handoff"></form>')
function responses() {
  return [redirect(relay+'/start'),new Response('<meta http-equiv="refresh" content="0;url='+issuer+'/prompt">'),
    challenge('name','/enter/name'),challenge('pass','/enter/pass'),challenge('answer','/verify'),
    Response.json({ok:true,target:issuer+'/done'}),handoff(relay+'/exchange'),handoff(origin+'/finish'),finish(),new Response('profile')]
}
function run(queue:Response[],expected?:string,inputs=fields) {
  const calls:{url:string;method:string;cookie?:string;body:URLSearchParams}[]=[]
  const pages:string[]=[]
  const result=formSignIn(spec,inputs,async page=>{
    pages.push(page)
    return {id:'sample',label:'Example'}
  },signal,expected,async(_grants,url,_,method,payload,cookie)=>{
    calls.push({url,method,cookie,body:new URLSearchParams(String(payload??''))})
    return queue.shift()!
  })
  return {calls,pages,result}
}

test('the host fills each challenge once, scopes the jars and releases only the account page',async()=>{
  const {result,pages,calls}=run(responses())
  const {session,account}=await result
  assert.deepEqual(pages,['profile'])
  assert.deepEqual(account,{id:'catalog.example.org:sample',label:'Example'})
  assert.equal(calls[3].body.get('name'),fields.username)
  assert.equal(calls[4].body.get('pass'),fields.password)
  assert.equal(calls[5].body.get('guard'),'x&y')
  assert.notEqual(new TOTP({secret:fields.setupKey}).validate({token:calls[5].body.get('answer')!,window:1}),null)
  assert.equal(calls[5].cookie,'progress=test-step')
  assert.equal(calls[7].cookie,'')
  assert.equal(calls[8].cookie,'')
  assert.equal(calls[9].cookie,'sample=test-session')
  assert(!JSON.stringify(calls).includes(fields.setupKey))
  assert.equal(session.binding,formBinding(spec))
  const approved=selectedGrants(permissions(spec),['login'])
  assert.equal(sessionHeader(approved,session,origin+'/items','GET'),'sample=test-session')
  assert.equal(sessionHeader(approved,session,origin+'/other','GET'),undefined)
  assert.throws(()=>sessionHeader(permissions(spec).required,session,origin+'/items','GET'))
  assert.throws(()=>sessionHeader(selectedGrants(permissions({...spec,start:'/changed'}),['login']),session,origin+'/items','GET'))
})

test('no credential replay, origin changes, cookie widening or challenge content in worker messages',async()=>{
  for (const [index,response] of [
    [0,redirect('https://other.example.org/')],[2,challenge('pass','/enter/pass')],
    [3,challenge('pass',relay+'/enter/pass')],[3,challenge('pass','/elsewhere')],
    [3,challenge('name','/enter/name')],[4,redirect('/next',307)],
    [4,challenge('answer','/verify/other')],[5,Response.json({ok:true,target:'https://other.example.org'})],
    [6,handoff(origin+'/denied')],[7,handoff(issuer+'/enter/pass')],
    [8,new Response('',{headers:{'set-cookie':'sample=test-session; Path=/'}})],
    [8,new Response('',{headers:{'set-cookie':'sample=test-session; Secure; Domain=example.org; Path=/'}})],
    [9,new Response(fields.password)],[9,new Response('test-session')],[9,redirect(issuer)],
  ] as const) {
    const queue=responses()
    queue[index]=response
    const {calls,result,pages}=run(queue)
    await assert.rejects(result,/Sign-in was not confirmed/)
    assert.equal(calls.length,index+1)
    assert.deepEqual(pages,[])
  }
  await assert.rejects(run(responses(),'catalog.example.org:another').result)
  const invalid=run(responses(),undefined,{...fields,setupKey:'123456'})
  await assert.rejects(invalid.result)
  assert.equal(invalid.calls.length,0)
})

test('sessions with no expiry repeat sign-in only on a confirmed challenge',async()=>{
  const {renewFormSession}=await import('../server/plugins/sandbox/form-login.ts')
  const {session:previous,account}=await run(responses()).result
  const session={...previous,expires:undefined}
  let count=0
  let queue=[new Response('profile')]
  const renew=()=>renewFormSession(spec,session,fields,account.id,async page=>({id:page==='profile'?'sample':'other',label:'Example'}),signal,
    async()=>{count++;return queue.shift()!})
  assert.equal(await renew(),undefined)
  assert.equal(count,1)
  for(const first of [new Response('different'),new Response('',{status:500}),new Response(fields.password)]) {
    queue=[first,...responses()]
    await assert.rejects(renew())
    assert.equal(queue.length,responses().length)
  }
  queue=[new Response(null,{status:401}),...responses()]
  assert.equal((await renew())?.subject,'sample')
  assert.equal(queue.length,0)
})
