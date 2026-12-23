import { test } from 'node:test'
import assert from 'node:assert/strict'
import { permissionSchema, reviewUpdate, selectedGrants, matchesHttp, covers } from '../server/plugins/sandbox/permissions.ts'

const rule = {origin:'https://api.example.org', path:'/v1/results', methods:['GET'], query:['date']}
const http = {type:'network.http', rules:[rule]}
const optional = [{feature:'login', reason:'Sign in', grants:[{type:'browser', mode:'interactive', start:'https://login.example.org/start'}]}]
const parse = (...required:unknown[]) => permissionSchema.parse({version:1, required, optional})

test('strict manifest rejects malformed scopes, duplicates and unknown rights', () => {
  for (const invalid of [{type:'unrestricted'}, {type:'storage',path:'/'}, {type:'program'},
    ...['/../other','//other','/a%2fb','/a?b'].map(path => ({...http,rules:[{...rule,path}]}))]) {
    assert.throws(() => parse(invalid))
  }
  assert.throws(() => permissionSchema.parse({version:1,required:[],optional:[...optional,...optional]}))
  assert.throws(() => selectedGrants(parse(), ['unknown']))
})

test('review compares sources and effective grants and never revives dropped access', () => {
  const initial = reviewUpdate(undefined, 'one', parse(http))
  assert.equal(initial.requiresReview, true)
  assert.deepEqual(initial.candidate.features, [])
  const update = (source:string, ...grants:unknown[]) => reviewUpdate(initial.candidate, source, parse(...grants))
  assert.equal(update('one',http).requiresReview, false)
  assert.equal(update('two',http).requiresReview, true)
  assert.equal(update('one',http,{type:'storage'}).requiresReview, true)
  for (const change of [{methods:['GET','POST']}, {path:'/v1/other'}, {local:true}, {query:['extra']}]) {
    assert.equal(update('one',{...http,rules:[{...rule,...change}]}).requiresReview, true)
  }
  const reduced = update('one')
  assert.equal(reduced.requiresReview, false)
  assert.deepEqual(reduced.removed,initial.candidate.grants)
  assert.equal(reviewUpdate(reduced.candidate,'one',parse(http)).requiresReview, true)
})

test('selected optional features and external programs are scoped individually', () => {
  const program = {type:'program', name:'worker',repository:'example/tool',actions:['start']}
  const previous = selectedGrants(parse(program), ['login'])
  assert.equal(previous.length, 2)
  for (const change of [{name:'other'}, {repository:'example/other'}, {background:true}, {actions:['shell']}]) {
    assert.equal(covers(previous,parse({...program,...change}).required[0]),false)
  }
  assert.equal(covers(previous,parse(program).required[0]), true)
  const folder = {type:'filesystem',root:'docs',mode:'read-write'}
  const read = parse({...folder,mode:'read'}).required
  assert.equal(covers(parse(folder).required,read[0]),true)
  assert.equal(covers(read,parse(folder).required[0]),false)
})

test('URL checks distinguish local destinations, WebSockets and exact requests', () => {
  const grants = parse(http).required
  const url = rule.origin + rule.path
  assert.equal(matchesHttp(grants,url+'?date=2026','GET',false),true)
  assert.equal(matchesHttp(grants,url,'GET',true),false)
  assert.equal(matchesHttp(grants,url,'POST',false),false)
  for (const changed of [url+'/extra',url+'?date=1&date=2',url+'?bad',url+'#',url.replace('https','wss'),url.replace('api','a@api')]) {
    assert.equal(matchesHttp(grants,changed,'GET',false),false)
  }
  const ws = parse({...http,rules:[{...rule,origin:'ws://192.168.1.10:8123',local:true}]}).required
  assert.equal(matchesHttp(ws,'ws://192.168.1.10:8123/v1/results','GET',true),true)
  assert.equal(matchesHttp(ws,'ws://192.168.1.11:8123/v1/results','GET',true),false)
})

test('expanded optional rights require separate opt-in while unchanged options stay enabled', () => {
  const declaration = (path:string) => permissionSchema.parse({
    version:1, required:[], optional:[...optional, {
      feature:'results', reason:'Read results', grants:[{...http,rules:[{...rule,path}]}],
    }],
  })
  const features = ['login','results']
  const prior = {source:'one', features, grants:selectedGrants(declaration('/old'),features)}
  assert.deepEqual(reviewUpdate(prior,'one',declaration('/old')).candidate.features,features)
  const review = reviewUpdate(prior,'one',declaration('/new'))
  assert.equal(review.requiresReview,true)
  assert.deepEqual(review.candidate.features,['login'])
  assert.equal(matchesHttp(review.candidate.grants,rule.origin+'/new','GET',false),false)
  assert.deepEqual(reviewUpdate(prior,'two',declaration('/old')).candidate.features,[])
})

test('browser consent pins the HTTPS entry point, completion path, mode and named session',()=>{
  const grant={type:'browser',mode:'interactive',start:'https://example.org/login',complete:'/done',sessionCookie:'sample'}
  const approved=reviewUpdate(undefined,'source',parse(grant)).candidate
  assert.equal(reviewUpdate(approved,'source',parse(grant)).requiresReview,false)
  for(const change of [{start:'https://example.org/new'},{mode:'background'},{complete:'/other'},{sessionCookie:'other'}]){
    assert.equal(reviewUpdate(approved,'source',parse({...grant,...change})).requiresReview,true)
  }
  for(const change of [{start:'http://example.org/'},{start:'https://name@example.org/'},{start:'https://example.org/#x'},
      {complete:'//other.invalid'},{complete:'/../done'},{sessionCookie:'one; two'},{script:'unused'}]){
    assert.throws(()=>parse({...grant,...change}))
  }
})

test('bearer tokens stay bound to the reviewed HTTPS rule despite broader network access',async()=>{
  const {bearerHeaders,bearerKey}=await import('../server/plugins/sandbox/network.ts')
  const secured={...rule,bearer:'reader'}
  const declaration=parse({...http,rules:[secured]},{type:'network.connect'})
  const grants=declaration.required
  const grant=grants[0]
  if (grant.type!=='network.http') assert.fail()
  const values={[bearerKey(grant.rules[0])]:'test-token'}
  const raw=rule.origin+rule.path
  assert.equal(covers(parse(http).required,grant),false)
  assert.throws(()=>parse({...http,rules:[{...secured,origin:'http://example.org'}]}))
  assert.throws(()=>parse({...http,rules:[{...secured,origin:'wss://example.org'}]}))
  assert.deepEqual(bearerHeaders(grants,raw+'?date=1','GET',false,values),{authorization:'Bearer test-token'})
  for (const url of [raw+'/other',raw+'?other=1','https://other.example.org/v1/results']) {
    assert.deepEqual(bearerHeaders(grants,url,'GET',false,values),{})
  }
  assert.deepEqual(bearerHeaders(grants,raw,'GET',true,values),{})
  assert.deepEqual(bearerHeaders(grants,raw,'POST',false,values),{})
  const changed=parse({...http,rules:[{...secured,methods:['GET','POST']}]}).required
  assert.throws(()=>bearerHeaders(changed,raw,'GET',false,values))
  assert.throws(()=>bearerHeaders(grants,raw,'GET',false,{[bearerKey(grant.rules[0])]:'bad\r\nheader'}))
})

test('shared bearer authentication binds source, exact HTTPS rule and owner-controlled validation',async()=>{
  const {sharedBearer}=await import('../server/plugins/sandbox/shared-bearer.ts')
  const {bearerKey}=await import('../server/plugins/sandbox/network.ts')
  const endpoint={...rule,bearer:'reader',query:[]}
  const scoped=(change:object={})=>parse({...http,rules:[{...endpoint,...change}]}).required
  const lifetime=new AbortController()
  const grants=scoped()
  const grant=grants[0]
  if (grant.type!=='network.http') assert.fail()
  const key=bearerKey(grant.rules[0])
  const method=sharedBearer(grants,'a',lifetime.signal,async (allowed,url,signal,verb,body,cookie,values)=>{
    signal.throwIfAborted()
    assert.equal(url,rule.origin+rule.path)
    assert.equal(verb,'GET')
    assert.equal(allowed,grants)
    assert.equal(body,undefined)
    assert.equal(cookie,undefined)
    return new Response(null,{status:values?.[key]==='accepted'?200:502})
  })!
  const other=sharedBearer(scoped(),'b',lifetime.signal)!
  assert.notEqual(method.id,other.id)
  assert.equal(method.reusable!.context({}),other.reusable!.context({}))
  assert.notEqual(method.reusable!.context({}),sharedBearer(scoped({path:'/changed'}),'a',lifetime.signal)!.reusable!.context({}))
  for (const change of [{methods:['POST']},{query:['date']},{bearer:undefined}]) assert.equal(sharedBearer(scoped(change),'a',lifetime.signal),undefined)
  assert.equal(sharedBearer([...grants,{type:'network.connect'}],'a',lifetime.signal),undefined)
  const connect=async (replacement:string)=>method.connect({config:{replacement},state:'',callbackUrl:''})
  assert.deepEqual(await connect('accepted'),{credentials:{token:'accepted'},config:{}})
  await assert.rejects(connect('rejected'))
  lifetime.abort()
  await assert.rejects(connect('accepted'))
})

test('HTTP handler scopes cannot silently switch operation, use broad transport or leak to proxy',async()=>{
  const {forHandler}=await import('../server/plugins/sandbox/permissions.ts')
  const scoped=(handler:string)=>parse({...http,rules:[{...rule,handler}]}).required
  const view=scoped('view/inbox')
  const command=scoped('view/inbox/send')
  assert.equal(covers(view,command[0]),false)
  assert.equal(covers(view,parse(http).required[0]),false)
  assert.equal(covers(parse(http).required,view[0]),false)
  assert.equal(covers(view,view[0]),true)
  assert.deepEqual(forHandler(view),[])
  assert.deepEqual(forHandler([...view,...command,{type:'network.local'},{type:'network.connect'}],'view/inbox'),view)
  for(const handler of ['view/','view/inbox/send/other','contract/','other','view/*']) assert.throws(()=>scoped(handler))
  assert.throws(()=>parse({...http,rules:[{...rule,handler:'view/inbox',methods:['POST']}]}))
})

test('sending socket frames and running a collector require explicit review',()=>{
  const receive={...rule,origin:'wss://api.example.org',query:[]}
  const scoped=(value:unknown)=>parse({...http,rules:[value]}).required
  const duplex={...receive,duplex:true}
  assert.equal(covers(scoped(receive),scoped(duplex)[0]),false)
  assert.equal(covers(scoped(duplex),scoped(receive)[0]),true)
  assert.throws(()=>scoped({...rule,duplex:true}))
  assert.throws(()=>scoped({...duplex,query:['other']}))
  assert.throws(()=>scoped({...rule,handler:'collect',methods:['POST']}))
  assert.equal(covers(scoped(rule),scoped({...rule,handler:'collect'})[0]),false)
})

test('browser session grants require reciprocal, individually reviewed destinations',()=>{
  const read={...rule,query:[]}
  const login={type:'browser',mode:'interactive',start:read.origin+'/login',sessionCookie:'sample'}
  const scope=(value:object,...extra:unknown[])=>permissionSchema.parse({
    version:1,required:[{type:'network.http',rules:[value]},...extra],
  }).required
  const consumer={...read,sessionFrom:'source'}
  const provider={...read,shareWith:'reader'}
  assert.equal(covers(scope(read),scope(consumer)[0]),false)
  assert.equal(covers(scope(consumer),scope({...consumer,sessionFrom:'another'})[0]),false)
  assert.equal(covers(scope(read,login),scope(provider,login)[0]),false)
  assert.equal(covers(scope(provider,login),scope({...provider,shareWith:'another'},login)[0]),false)
  assert.throws(()=>scope(provider))
  assert.throws(()=>scope(provider,{...login,start:'https://other.example.org/login'}))
  assert.throws(()=>scope(consumer,{type:'network.connect'}))
  for (const change of [{origin:'http://api.example.org'},{methods:['POST']},{query:['id']},
    {bearer:'key'},{handler:'collect'},{shareWith:'other'}]) assert.throws(()=>scope({...consumer,...change}))
})

test('listing files for clients needs review even with existing write permission',()=>{
  const grant={type:'filesystem',root:'documents',mode:'read-write'}
  const before=parse(grant).required
  const after=parse({...grant,listing:true}).required
  const writable=parse({...grant,listing:true,clientCreate:true}).required
  const modify=parse({...grant,listing:true,clientCreate:true,clientModify:true}).required
  const hostOnly=parse({...modify[0],contractOnly:true}).required
  assert.equal(covers(hostOnly,modify[0]),false)
  assert.equal(covers(modify,hostOnly[0]),true)
  assert.equal(covers(writable,modify[0]),false)
  assert.equal(covers(modify,writable[0]),true)
  assert.throws(()=>parse({...grant,listing:true,clientModify:true}))
  assert.equal(covers(after,writable[0]),false)
  assert.equal(covers(writable,after[0]),true)
  assert.throws(()=>parse({...grant,clientCreate:true}))
  assert.throws(()=>parse({...grant,listing:true,clientCreate:true,mode:'read'}))
  assert.equal(covers(before,after[0]),false)
  assert.equal(covers(after,before[0]),true)
})

test('OAuth restricts account checks, token exchange and any change to the client or scope',()=>{
  const oauth={identityPath:'/account',authorizeUrl:'https://login.example.org/sign-in',
    tokenUrl:'https://login.example.org/token',clientId:'public',scopes:['profile']}
  const declaration=(config:object,patch:object={},...extra:unknown[])=>permissionSchema.parse({
    version:1,required:[{type:'network.http',rules:[{...rule,oauth:config,...patch}]},...extra],
  })
  const before=declaration(oauth)
  for(const change of [{confidential:true},{identityPath:'/me'},{clientId:'new'},{scopes:['profile','write']},
    {authorizeUrl:'https://login.example.org/authorize'},{tokenUrl:'https://login.example.org/exchange'}]){
    const next=declaration({...oauth,...change})
    assert.equal(reviewUpdate({source:'sample',grants:before.required,features:[]},'sample',next).requiresReview,true)
  }
  assert.equal(covers(parse(http).required,before.required[0]),false)
  for(const change of [{identityPath:'//other'},{scopes:['read write']},{scopes:[]},{clientSecret:'unsupported'},
    {authorizeUrl:'https://login.example.org/start?redirect=elsewhere'},{tokenUrl:'https://other.example.org/token'},
    {tokenUrl:'http://login.example.org/token'},{tokenUrl:oauth.authorizeUrl}]){
    assert.throws(()=>declaration({...oauth,...change}))
  }
  for(const patch of [{origin:'http://api.example.org'},{handler:'collect'},{bearer:'key'}])
    assert.throws(()=>declaration(oauth,patch))
  const multi=(patch:object)=>permissionSchema.parse({version:1,required:[{type:'network.http',rules:[
    {...rule,oauth},{...rule,oauth,path:'/write',methods:['POST'],...patch},
  ]}]})
  const expanded=multi({})
  assert.equal(covers(before.required,expanded.required[0]),false)
  assert.equal(covers(expanded.required,before.required[0]),true)
  for(const patch of [{path:rule.path},{oauth:undefined},{oauth:{...oauth,clientId:'other'}},
    {local:true},{origin:'https://other.example.org'},{oauth:{...oauth,confidential:true}}])
    assert.throws(()=>multi(patch))
  assert.throws(()=>declaration(oauth,{},{type:'network.connect'}))
  assert.throws(()=>permissionSchema.parse({...before,optional}))
})

test('live reception is reviewed separately and cannot send commands or pick a query',async()=>{
  const {forHandler}=await import('../server/plugins/sandbox/permissions.ts')
  const live={...rule,handler:'watch',query:[]}
  const scoped=(...rules:unknown[])=>parse({...http,rules}).required
  for(const origin of ['https://events.example.org','wss://events.example.org']){
    const source={...live,origin}
    const grants=scoped(source)
    assert.equal(covers(scoped({...source,handler:undefined}),grants[0]),false)
    assert.equal(covers(grants,scoped({...source,path:'/other'})[0]),false)
    assert.deepEqual(forHandler(grants),[])
    assert.deepEqual(forHandler(grants,'collect'),[])
    assert.deepEqual(forHandler([...grants,{type:'network.connect'}],'watch'),grants)
    for(const patch of [{duplex:true},{methods:['POST']},{methods:['HEAD']},{query:['cursor']}]){
      assert.throws(()=>scoped({...source,...patch}))
    }
    assert.throws(()=>scoped(source,live))
  }
})

test('adding or restoring dependencies requires approval in both execution modes',async t=>{
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {approve,isolatedPackage,legacyPackage,unrestrictedDecision}=await import('../server/plugins/sandbox/approval.ts')
  const dir=mkdtempSync(join(tmpdir(),'dependencies-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  writeFileSync(join(dir,'index.ts'),'export default ()=>({})')
  for(const isolated of [false,true]){
    const source={repo:'example/sample',path:'module'}
    const inspect=(dependencies:string[],previous?:import('../server/plugins/sandbox/approval.ts').Decision,contract=false)=>{
      const manifest={id:'sample',name:'Sample',version:'1.0.0',dependencies,
        ...(contract?{contractDependencies:[{packageId:'schema',id:'example',major:1,range:'^1.0.0',digests:['a'.repeat(64)]}]}:{}),
        ...(isolated?{permissions:{version:1 as const,required:[]}}:{})}
      writeFileSync(join(dir,'plugin.json'),JSON.stringify(manifest))
      if(isolated){
        const pkg=isolatedPackage(dir,manifest,source,()=>previous)
        return {review:pkg.review.requiresReview,decision:approve(pkg,'fixture',[])}
      }
      const pkg=legacyPackage(dir,manifest,source,()=>previous)
      return {review:!pkg.approved,decision:unrestrictedDecision(pkg,'fixture')}
    }
    const first=inspect(['helper'])
    assert(first.review)
    assert(!inspect(['helper'],first.decision).review)
    assert(inspect(['helper','another'],first.decision).review)
    assert(inspect(['helper'],first.decision,true).review)
    const reduced=inspect([],first.decision)
    assert(!reduced.review)
    assert(inspect(['helper'],reduced.decision).review)
  }
})
