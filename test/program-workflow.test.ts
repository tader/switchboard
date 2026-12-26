import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { workflowPrograms } from '../server/plugins/sandbox/workflow.ts'
import { permissionSchema,selectedGrants,covers } from '../server/plugins/sandbox/permissions.ts'
import { connectionChanged } from '../server/connection-events.ts'
import { accessChanged } from '../server/access-events.ts'

const origin='https://service.example.invalid',cookies=['sid'],probe={mode:'find'}
const browser={type:'browser',mode:'interactive',start:origin+'/login',complete:'/done',sessionQuery:{path:'/find',result:'rows',cookies,probe}}
const rule={origin,path:'/find',handler:'request',methods:['POST'],incoming:['GET','POST'],queryBody:probe}
const required=[browser,{type:'storage'},{type:'network.http',rules:[rule]}]
const grant={type:'program',name:'sample',repository:'example/tool',workflow:{base:'/drafts'},background:true,actions:['preview','commit','cancel']}
const permissions={version:1,required,optional:[{feature:'changes',reason:'Submit reviewed changes',grants:[grant]}]}
const schema=permissionSchema.parse(permissions)
const grants=selectedGrants(schema,['changes'])
test('workflow only with an optional, explicit session transfer and fixed routes',()=>{
  assert.throws(()=>permissionSchema.parse({version:1,required:[...required,grant]}))
  assert.throws(()=>permissionSchema.parse({...permissions,required:required.slice(1)}))
  for (const change of [{background:false},{actions:['run']},{workflow:{base:'/'}}]){
    assert.throws(()=>permissionSchema.parse({...permissions,optional:[{...permissions.optional[0],grants:[{...grant,...change}]}]}))
  }
  assert.equal(covers([{...grant,type:'program',workflow:undefined}],grants.at(-1)!),false)
})

const tool=`#!${process.execPath}
const readline=require('node:readline')
const lines=readline.createInterface({input:process.stdin})
let id
lines.on('line',line=>{
  const msg=JSON.parse(line)
  if (msg.stage==='preview'){
    if(msg.cookies[0][1]!=='synthetic-session')process.exit(1)
    if(msg.data.mode==='hang')return
    if(msg.data.mode==='bad')return console.log('invalid')
    if(msg.data.mode==='echo')return console.log(JSON.stringify({nonce:msg.nonce,value:{leak:msg.cookies},preview:{id:msg.id}}))
    id=msg.id
  }
  if(msg.id!==id)process.exit(1)
  console.log(JSON.stringify({nonce:msg.nonce,value:{stage:msg.stage},preview:msg.stage==='preview'?{id}:undefined}))
})
`
const unsupported=process.platform==='win32'||process.execPath.includes(' ')
test('workflow binds the approved binary, owner, session, exact preview and single submission',{skip:unsupported},async t=>{
  const root=mkdtempSync(join(tmpdir(),'workflow-test-'))
  const path=join(root,'tool'),dir=join(root,'isolated-private')
  mkdirSync(dir)
  writeFileSync(path,tool)
  const policy={plugin:'sample',source:'manual',user:'one',name:grant.name,repository:grant.repository,origin,cookies,
    base:'/drafts',path,sha256:createHash('sha256').update(tool).digest('hex'),allowUnrestrictedProcess:true,allowSessionTransfer:true}
  const configure=(changes:object={})=>writeFileSync(join(dir,'plugin-resources.json'),JSON.stringify({workflows:[{...policy,...changes}]}))
  configure()
  const manager=workflowPrograms(root,'sample','manual')
  t.after(async()=>{await manager.dispose();rmSync(root,{recursive:true,force:true})})
  const id=randomUUID()
  const context={user:'one',connection:'c',values:['synthetic-session'],method:'POST',url:new URL(origin+'/drafts/'+id+'/preview'),body:{}}
  const call=(stage:string,data?:unknown)=>({type:'program',op:'workflow',name:grant.name,stage,data})
  const signal=new AbortController().signal
  const preview=call('preview',{id})
  const open=(changes:object={})=>manager.bind(grants,{...context,...changes})!
  assert.equal(manager.bind(schema.required,context),undefined)
  assert.equal(open({method:'GET'}),undefined)
  assert.equal(open({url:new URL(context.url+'?x=1')}),undefined)
  for(const changes of [{user:'two'},{expires:1},{body:{other:true}}])await assert.rejects(open(changes)(preview,signal))
  for(const changes of [{cookies:['other']},{sha256:'f'.repeat(64)},{allowSessionTransfer:false}]){
    configure(changes)
    await assert.rejects(open()(preview,signal))
  }
  configure()
  await assert.rejects(open()(call('preview',{id:randomUUID()}),signal))
  assert.deepEqual(await open()(preview,signal),{stage:'preview'})
  await assert.rejects(open()(preview,signal))
  const commit=(changes:object={})=>open({url:new URL(origin+'/drafts/'+id+'/commit'),body:{confirm:{id}},...changes})
  for(const changes of [{connection:'other'},{values:['replacement']},{body:{confirm:{id,extra:true}}}])
    await assert.rejects(commit(changes)(call('inspect'),signal))
  const bound=commit()
  await assert.rejects(bound(call('commit'),signal))
  assert.deepEqual(await bound(call('inspect'),signal),{stage:'inspect'})
  assert.deepEqual(await bound(call('commit'),signal),{stage:'commit'})
  await assert.rejects(bound(call('commit'),signal))
  await manager.dispose()
  const restart=workflowPrograms(root,'sample','manual')
  try{await assert.rejects(restart.bind(grants,context)!(preview,signal))}finally{await restart.dispose()}
  for(const mode of ['bad','echo','hang','change','access','policy','cancel']){
    const child=workflowPrograms(root,'sample','manual')
    const id=randomUUID(),url=new URL(origin+'/drafts/'+id+'/preview')
    const controller=new AbortController()
    try{
      const execution=child.bind(grants,{...context,url})!(call('preview',{id,mode}),controller.signal)
      if(mode==='hang') controller.abort()
      if(['bad','echo','hang'].includes(mode))await assert.rejects(execution)
      else{
        await execution
        if(mode==='change')connectionChanged('c')
        if(mode==='access')accessChanged()
        if(mode==='policy')configure({origin:'https://other.invalid'})
        url.pathname='/drafts/'+id+'/cancel'
        const cancel=child.bind(grants,{...context,url})!(call('cancel'),signal)
        if(mode==='cancel')assert.deepEqual(await cancel,{stage:'cancel'})
        else await assert.rejects(cancel)
      }
    }finally{await child.dispose();configure()}
  }
})
