import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {devicePrograms} from '../server/plugins/sandbox/device-program.ts'
import {bridgeDigest} from '../server/plugins/sandbox/program-bridge.ts'
import {permissionSchema,covers} from '../server/plugins/sandbox/permissions.ts'

const program={type:'program',name:'sample',repository:'example/tool',background:true,actions:['read'],bridge:{pairing:['qr']}}
const permissions={version:1,required:[program],optional:[{feature:'edit',reason:'Change records',
  grants:[{...program,actions:['write']}]}]}

test('device pairing requires a distinct reviewed background grant',()=>{
  const [base]=permissionSchema.parse(permissions).required
  for(const other of [{fixedCommand:true},{workflow:{base:'/drafts'}},{background:false},
    {bridge:{pairing:['qr'],account:true}},{actions:['write']}]){
    assert.throws(()=>permissionSchema.parse({...permissions,required:[{...program,...other}]}))
  }
  const [extra]=permissionSchema.parse({version:1,required:[{...program,bridge:{pairing:['qr','phone']}}]}).required
  assert.equal(covers([base],extra),false)
})

test('device program verifies owner, access, files, stream acknowledgements and revocation',async t=>{
  const data=realpathSync(mkdtempSync(join(tmpdir(),'device-test-')))
  const directory=join(data,'bridge')
  const lifetime=new AbortController()
  t.after(()=>{lifetime.abort();rmSync(data,{recursive:true,force:true,maxRetries:5})})
  mkdirSync(join(directory,'runtime','nested'),{recursive:true})
  const dependency=join(directory,'runtime','nested','module.mjs')
  writeFileSync(dependency,'export const label="sample"')
  writeFileSync(join(directory,'entry.mjs'),`
    import {createInterface} from 'node:readline'
    import {label} from './runtime/nested/module.mjs'
    const send = m=>process.stdout.write(JSON.stringify(m)+'\\n')
    createInterface({input:process.stdin}).on('line',line=>{
      const {id,input,ack}=JSON.parse(line)
      if(input?.stream)send({id,batch:{label}})
      else if(ack || input?.once)send({id,ok:true,result:ack?'ack':label})
    })
  `)
  const entry={plugin:'demo',source:'manual',user:'one',name:program.name,repository:program.repository,
    directory,device:true,sha256:bridgeDigest(directory),actions:['read'],allowUnrestrictedProcess:true}
  mkdirSync(join(data,'isolated-private'))
  const save=(bridges:unknown[])=>writeFileSync(join(data,'isolated-private','plugin-resources.json'),JSON.stringify({bridges}))
  save([entry])
  const programs=devicePrograms(data,'demo','manual',program,lifetime.signal)
  const signal=AbortSignal.timeout(6000)
  await assert.rejects(programs.call('other',{once:true}))
  await assert.rejects(programs.call('one',{once:true},true))
  assert.equal(await programs.call('one',{once:true}), 'sample')
  let published=false
  assert.equal(await programs.call('one',{stream:true},false,signal,async batch=>{
    assert.deepEqual(batch,{label:'sample'})
    published=true
  }),'ack')
  assert(published)
  const pending=programs.call('one',{hold:true},false,signal)
  save([])
  await assert.rejects(pending)
  signal.throwIfAborted()
  save([entry])
  assert.equal(await programs.call('one',{once:true}),'sample')
  const running=programs.call('one',{hold:true},false,signal)
  writeFileSync(dependency,'export const label="changed"')
  await assert.rejects(running)
  signal.throwIfAborted()
  await assert.rejects(programs.call('one',{once:true}))
})
