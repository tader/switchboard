import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,symlinkSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {storageFor} from '../server/plugins/sandbox/storage.ts'
import {runIsolated} from '../server/plugins/sandbox/run.ts'

test('storage is confined by host identity, connection and area across Deno invocations', async t=>{
  const dir = mkdtempSync(join(tmpdir(),'storage-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const storage = storageFor(dir,'plugin','owner','one')
  const source = `export default async ({storage},write)=>{
    if(write) await storage.private.set('../key','value')
    return Promise.all([storage.private.get('../key'),storage.persistent.get('../key'),storage.cache.get('../key')])
  }`
  await assert.rejects(runIsolated({source,args:true}))
  assert.deepEqual(await runIsolated({storage,source,args:true}),['value',null,null])
  assert.deepEqual(await runIsolated({storage,source}),['value',null,null])
  const get = {type:'storage',op:'get',key:'../key',area:'private'}
  for(const scope of [['other','owner','one'],['plugin','other','one'],['plugin','owner','two']]){
    assert.equal(storageFor(dir,scope[0],scope[1],scope[2])(get),null)
  }
  assert.throws(()=>storage({...get,user:'other'}))
  assert.throws(()=>storage({...get,area:'../outside'}))
  storage({...get,op:'delete'})
  assert.equal(storage(get),null)
})

test('storage refuses a redirected root',t=>{
  const dir = mkdtempSync(join(tmpdir(),'storage-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  mkdirSync(join(dir,'other'))
  symlinkSync(join(dir,'other'),join(dir,'isolated-private'),'junction')
  assert.throws(()=>storageFor(dir,'plugin','owner','one')({type:'storage',op:'get',key:'k',area:'private'}))
})

test('secret reads return only approved names from the current host context',async()=>{
  const source = `export default async ({secrets})=>Promise.all(['session','refresh','constructor'].map(name=>secrets.read(name).catch(()=>null)))`
  assert.deepEqual(await runIsolated({source,secrets:{session:'fixture'}}),['fixture',null,null])
  assert.deepEqual(await runIsolated({source}),[null,null,null])
})

test('concurrent Deno transactions serialize checks and roll back all writes on conflict',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'storage-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const storage=storageFor(dir,'plugin','owner','one')
  const source=`export default async ({storage},id)=>storage.persistent.batch([
    {op:'set',key:id,value:'marker'},
    {op:'check',key:'winner',value:null},
    {op:'set',key:'winner',value:id}
  ])`
  const results=await Promise.all(['a','b'].map(args=>runIsolated({source,args,storage})))
  assert.equal(results.filter(Boolean).length,1)
  const get=(key:string)=>storage({type:'storage',area:'persistent',op:'get',key})
  assert.equal(get('winner'),results[0]?'a':'b')
  assert.equal(get(results[0]?'b':'a'),null)
})

test('denial reports contain only host-defined operation names',async()=>{
  const denied:string[]=[]
  await runIsolated({denied:kind=>denied.push(kind),source:`export default async ctx=>{
    await ctx.secrets.read('fixture-sensitive').catch(()=>{})
    await ctx.storage.private.get('fixture-sensitive').catch(()=>{})
    await ctx.http.fetch('https://example.invalid/?s=fixture-sensitive').catch(()=>{})
  }`})
  assert.deepEqual(denied,['secret','storage','network'])
})

test('large batches authorize once at commit, preserve read order and roll back late conflicts', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'storage-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const store=storageFor(dir,'plugin','owner','one')
  const source=`export default async ({storage},value)=>{
    const commands=Array.from({length:60},(_,i)=>({op:'set',key:String(i),value:value.repeat(49152)}))
    commands.push({op:'check',key:'revision',value:null},{op:'set',key:'revision',value:'done'})
    return storage.persistent.batch(commands)
  }`
  let calls=0
  const storage=(msg:unknown)=>{ calls++; return store(msg) }
  assert.equal(await runIsolated({storage,source,args:'a'}),true)
  assert.equal(calls,1)
  assert.equal(await runIsolated({storage,source,args:'b'}),false)
  assert.equal(calls,2)
  await assert.rejects(runIsolated({storage:()=>{throw Error('revoked')},source,args:'c'}))
  assert.deepEqual(await runIsolated({storage,source:`export default async ({storage})=>
    (await storage.persistent.getMany(['59','missing','0','revision','0'])).map(v=>v?.slice(0,4)??null)`}),
    ['aaaa',null,'aaaa','done','aaaa'])
})

test('incomplete or malformed transfers never reach storage and cannot resume in another worker',async()=>{
  let calls=0
  const storage=()=>{ calls++; return true }
  const part={type:'storage',op:'fragment',area:'private',index:0,last:false,commands:[{op:'delete',key:'k'}]}
  const source=`export default (_,parts)=>{for(const p of parts)console.log(JSON.stringify(p));return true}`
  assert.equal(await runIsolated({source,storage,args:[part]}),true)
  const last={...part,index:1,last:true}
  for (const args of [[last],[part,part],[part,{...last,area:'persistent'}],[part,{...last,commands:Array(128).fill(part.commands[0])}]]) {
    await assert.rejects(runIsolated({source,storage,args}))
  }
  assert.equal(calls,0)
})

test('revocation between fragments discards the pending transaction',async()=>{
  const controller=new AbortController()
  let committed=false
  const source=`export default async ctx=>{
    const part={type:'storage',op:'fragment',area:'private',index:0,last:false,commands:[{op:'delete',key:'k'}]}
    console.log(JSON.stringify(part))
    await ctx.call('fixture','pause',{})
    console.log(JSON.stringify({...part,index:1,last:true}))
  }`
  await assert.rejects(runIsolated({source,signal:controller.signal,
    storage:()=>{committed=true;return true},
    helper:async()=>{ controller.abort(); return null },
  }))
  assert.equal(controller.signal.aborted,true)
  assert.equal(committed,false)
})

test('migration copies only one read-only input into a single invocation',async()=>{
  const key='a'.repeat(64)
  const source=`export default async (_,key)=>{
    const file='./legacy/'+key+'.db'
    const read=await Deno.readTextFile(file).catch(()=>null)
    const write=await Deno.writeTextFile(file,'changed').then(()=>true,()=>false)
    const other=await Deno.readTextFile('./legacy/other.db').catch(()=>null)
    return {read,write,other}
  }`
  const request={source:'',bundle:{entry:'main.ts',files:new Map([['main.ts',Buffer.from(source)]])},args:key}
  const bytes=Buffer.from('synthetic')
  assert.deepEqual(await runIsolated({...request,migration:{key,bytes}}),{read:'synthetic',write:false,other:null})
  assert.deepEqual(await runIsolated(request),{read:null,write:false,other:null})
  await assert.rejects(runIsolated({...request,migration:{key:'../other',bytes}}))
})

test('migration only resumes an identical snapshot and rejects any conflicting content',t=>{
  const dir=mkdtempSync(join(tmpdir(),'storage-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const stage=storageFor(dir,'plugin','owner','one',true)
  const store=storageFor(dir,'plugin','owner','one')
  const scope={type:'storage',area:'persistent'}
  const batch={...scope,op:'batch',commands:[{op:'check',key:'a',value:null},{op:'set',key:'a',value:'one'}]}
  assert.equal(stage(batch),true)
  assert.equal(stage(batch),true)
  store({...scope,op:'set',key:'other',value:'retain'})
  assert.equal(stage(batch),false)
  store({...scope,op:'delete',key:'other'})
  store({...scope,op:'set',key:'a',value:'two'})
  assert.equal(stage(batch),false)
  assert.equal(store({...scope,op:'get',key:'a'}),'two')
})
