import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('offline review preserves the old schema version and binds each decision before startup',async t=>{
  const root=mkdtempSync(join(tmpdir(),'review-'))
  process.env.SWITCHBOARD_DATA_DIR=root
  process.env.SWITCHBOARD_WATCH_PLUGINS='false'
  const database=await import('../server/db.ts')
  const {plugins}=await import('../server/plugins/manager.ts')
  const {initKey}=await import('../server/crypto.ts')
  initKey()
  database.initDb()
  t.after(async()=>{ await plugins.stop(); database.db.close(); rmSync(root,{recursive:true,force:true}) })
  const version=database.one('PRAGMA user_version').user_version
  database.db.exec('DROP TABLE plugin_approvals; PRAGMA user_version='+ (version-1))
  const marker=join(root,'imported')
  for (const id of ['changed','denied','isolated','legacy','missing']) {
    const dir=join(root,'plugins',id)
    mkdirSync(dir,{recursive:true})
    const permissions=id==='isolated'?{version:1,required:[],optional:[{feature:'store',reason:'Save data',grants:[
      {type:'browser',mode:'interactive',start:'https://login.example.org/'},
      {type:'program',name:'sample',repository:'example/tool',actions:['inspect']},
      {type:'storage'},{type:'network.http',rules:[{origin:'wss://example.org',path:'/chat',methods:['GET'],duplex:true}]},
      ...(process.platform==='win32'?[]:[{type:'filesystem',root:'sample',mode:'read',listing:true}]),
    ]}]}:undefined
    writeFileSync(join(dir,'plugin.json'),JSON.stringify({name:id,id,version:'1.0.0',permissions,dependencies:id==='missing'?['absent']:[]}))
    writeFileSync(join(dir,'index.ts'),permissions?"export default ()=>({name:'Reader'})":
      "import fs from 'node:fs'; fs.appendFileSync("+JSON.stringify(marker)+","+JSON.stringify(id)+"); export default ()=>({})")
  }
  const wizard=(input:string)=>spawnSync(process.execPath,['server/plugins/review.ts'],{input,encoding:'utf8',timeout:10000})
  const interrupted=wizard('ALLOW changed\n')
  assert.notEqual(interrupted.status,0)
  assert.match(interrupted.stderr,/interrupted/)
  assert.equal(database.one("SELECT name FROM sqlite_master WHERE name='plugin_approvals'"),undefined)
  const result=wizard('ALLOW changed\n\nyes\n\nALLOW legacy\nALLOW missing\nSAVE\n')
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stdout,/arbitrary WebSocket commands/)
  assert.match(result.stdout,/Browser pages may reach the internet, localhost and internal networks/)
  assert.match(result.stdout,/Separate host approval is required.*after revocation/)
  assert.match(result.stdout,/Unrestricted access includes every credential, file, network and program/)
  if(process.platform!=='win32') assert.match(result.stdout,/list and read files/)
  assert.equal(database.one('PRAGMA user_version').user_version,version-1)
  assert.equal(database.one('SELECT count(*) n FROM plugin_approvals').n,4)
  assert.deepEqual(JSON.parse(database.one("SELECT decision FROM plugin_approvals WHERE plugin_id='isolated'").decision).features,[])
  assert.equal(existsSync(marker),false)
  appendFileSync(join(root,'plugins/changed/index.ts'),'\n// updated before activation')
  database.db.close()
  database.initDb()
  await plugins.start()
  assert.equal(plugins.get('changed').status,'blocked')
  assert.equal(plugins.get('denied').status,'blocked')
  assert.equal(plugins.get('missing').status,'blocked')
  assert.equal(plugins.get('legacy').status,'active')
  assert.equal(plugins.get('isolated').status,'active')
  assert.equal((await import('node:fs')).readFileSync(marker,'utf8'),'legacy')
})

test('a missing platform runtime never falls back to importing an approved plugin in Node',t=>{
  const root=mkdtempSync(join(tmpdir(),'no-runtime-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'plugins','sample')
  mkdirSync(dir,{recursive:true})
  const manifest={id:'sample',name:'Sample',version:'1.0.0',permissions:{version:1,required:[]}}
  const sentinel=join(root,'imported')
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(manifest))
  writeFileSync(join(dir,'index.ts'),"import fs from 'node:fs'; fs.writeFileSync("+JSON.stringify(sentinel)+",'executed'); export default ()=>({name:'Sample'})")
  const result=spawnSync(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {initKey} from './server/crypto.ts'
    import {initDb,db} from './server/db.ts'
    import {plugins} from './server/plugins/manager.ts'
    import {denoBinary} from './server/plugins/sandbox/run.ts'
    import {approve,isolatedPackage,saveDecision} from './server/plugins/sandbox/approval.ts'
    initKey()
    initDb()
    saveDecision('sample',approve(isolatedPackage(${JSON.stringify(dir)},${JSON.stringify(manifest)}),'admin',[]))
    Object.defineProperty(process,'arch',{value:'missing-fixture'})
    assert.throws(denoBinary,/missing-fixture/)
    await plugins.start()
    assert.equal(plugins.get('sample').status,'error')
    assert.equal(plugins.get('sample').instance,undefined)
    await plugins.stop()
    db.close()
  `],{env:{...process.env,SWITCHBOARD_DATA_DIR:root,SWITCHBOARD_WATCH_PLUGINS:'false'},encoding:'utf8',timeout:15000})
  assert.equal(existsSync(sentinel),false)
  assert.equal(result.status,0,result.stderr)
})
