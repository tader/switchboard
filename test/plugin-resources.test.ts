import {once} from 'node:events'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,linkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {resources} from '../server/plugins/sandbox/resources.ts'
import {runIsolated} from '../server/plugins/sandbox/run.ts'

test('resource access requires matching host and plugin decisions', {skip:process.platform==='win32'}, async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'resources-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const folder=join(dir,'folder'), data=join(dir,'data')
  mkdirSync(folder)
  mkdirSync(data)
  mkdirSync(join(data,'isolated-private'))
  const binary=join(dir,'worker')
  writeFileSync(binary,'#!/bin/sh\nprintf "%s" "$1"\n')
  const owner={plugin:'sample',source:'manual',user:'one'}
  const program={...owner,name:'worker',repository:'example/tool',action:'inspect',args:['ready'],path:binary,
    sha256:createHash('sha256').update(readFileSync(binary)).digest('hex'),allowUnrestrictedProcess:true}
  writeFileSync(join(data,'isolated-private','plugin-resources.json'),JSON.stringify({
    folders:[{...owner,root:'docs',alias:'shared',path:folder,writable:true}],programs:[program],
  }))
  const options={folder_docs:'shared'}
  const grant={type:'filesystem',root:'docs',mode:'read-write'} as const
  const access=resources(data,'sample','manual',[grant], 'one',options)
  const source=`export default async ({filesystem:f})=>{await f.create('docs','example','ok');return f.read('docs','example')}`
  assert.equal(await runIsolated({source,resources:access}),'ok')
  await assert.rejects(runIsolated({source,resources:access}))
  const hostOnly=resources(data,'sample','manual',[{...grant,listing:true,clientCreate:true,contractOnly:true}],'one',options)
  for(const request of [{op:'read',name:'example'},{op:'create',name:'new',value:'text'}])
    await assert.rejects(hostOnly({type:'file',root:'docs',...request},AbortSignal.timeout(1000),dir))
  symlinkSync(binary,join(folder,'redirect'))
  linkSync(binary,join(folder,'linked'))
  const check=(name:string)=>access({type:'file',op:'read',root:'docs',name},AbortSignal.timeout(1000),dir)
  for(const name of ['redirect','linked','../worker','/etc','a/b']) await assert.rejects(check(name))
  for(const bound of [resources(data,'sample','manual',[grant],'other',options),resources(data,'sample','manual',[],'one',options),
    resources(data,'sample','other',[grant],'one',options),resources(data,'sample','manual',[{...grant,mode:'read'}],'one',options)]) {
    await assert.rejects(bound({type:'file',op:'create',root:'docs',name:'new',value:'x'},AbortSignal.timeout(1000),dir))
  }
  const task = {source:"export default ctx=>ctx.program.run('worker','inspect')",resources:resources(data,'sample','manual',[
    {type:'program',name:'worker',repository:'example/tool',actions:['inspect'],background:false},
  ],'one',{})}
  assert.equal(await runIsolated(task),'ready')
  await assert.rejects(runIsolated({...task,source:"export default ctx=>ctx.program.run('worker','other')"}))
  writeFileSync(binary,'changed')
  await assert.rejects(runIsolated(task))
})

test('program provisioning requires a pinned release, public asset redirect and matching bytes',async t=>{
  const {provision,cachedProgram}=await import('../server/plugins/sandbox/programs.ts')
  const root=mkdtempSync(join(tmpdir(),'provision-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const entry={repository:'example/tool',tag:'v1',asset:'worker',sha256:createHash('sha256').update('verified').digest('hex')}
  const signal=AbortSignal.timeout(3000)
  const path=cachedProgram(root,entry.sha256)
  await provision(root,entry,signal,async url=>{
    if(url.hostname==='github.com'){
      assert.equal(url.pathname,'/example/tool/releases/download/v1/worker')
      return Response.redirect('https://release-assets.githubusercontent.com/asset')
    }
    return new Response('verified')
  })
  await assert.rejects(provision(root,entry,signal,async()=>new Response('changed')),/digest/)
  await assert.rejects(provision(root,entry,signal,async()=>Response.redirect('https://localhost/asset')),/redirect/)
  await assert.rejects(provision(root,{...entry,tag:'../main'},signal),/coordinate/)
  assert.equal(readFileSync(path,'utf8'),'verified')
})

// Use a real console executable on Windows. The host approves exactly this
// fixture script and marker path, never arguments supplied by the plugin.
function waitingProgram(root:string,pid:string) {
  if(process.platform==='win32') {
    return {path:process.execPath,args:['-e',
      "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},30000)",pid]}
  }
  const path=join(root,'worker')
  writeFileSync(path,'#!/bin/sh\necho $$ > "$1"\nexec /bin/sleep 30\n')
  return {path,args:[pid]}
}

test('background programs require both approvals and stop on connection change or disposal',async t=>{
  const {backgroundPrograms}=await import('../server/plugins/sandbox/background.ts')
  const {connectionChanged}=await import('../server/connection-events.ts')
  const {setTimeout:delay}=await import('node:timers/promises')
  const manager=backgroundPrograms()
  const data=mkdtempSync(join(tmpdir(),'programs-'))
  t.after(async()=>{ await manager.dispose(); rmSync(data,{recursive:true,force:true}) })
  mkdirSync(join(data,'isolated-private'))
  const pidFile=join(data,'pid')
  const {path,args}=waitingProgram(data,pidFile)
  const entry={plugin:'sample',source:'manual',user:'one',name:'worker',repository:'example/tool',action:'listen',args,path,
    sha256:createHash('sha256').update(readFileSync(path)).digest('hex'),allowUnrestrictedProcess:true}
  const configure=(background:boolean)=>writeFileSync(join(data,'isolated-private','plugin-resources.json'),JSON.stringify({programs:[{...entry,background}]}))
  const invoke=(op:string,background=true,connection='a',denied?:(kind:string)=>void)=>runIsolated({denied,source:"export default ctx=>ctx.program."+op+"('worker','listen')",
    // Windows verifies and copies the full Node executable before spawning it.
    // Keep the separate deadlines for observing startup and revocation below.
    timeoutMs:process.platform==='win32'?15000:undefined,
    resources:resources(data,'sample','manual',[{type:'program',name:'worker',repository:'example/tool',actions:['listen'],background}],'one',{},{manager,connection})})
  async function pid() {
    for(let i=0;i<100;i++){
      try { const n=Number(readFileSync(pidFile,'utf8')); if(n>1) return n } catch {}
      await delay(20)
    }
    throw Error('Program did not start')
  }
  const denied=async(op:string,background=true)=>{
    const events:string[]=[]
    await assert.rejects(invoke(op,background,'a',kind=>events.push(kind)),error=>error instanceof Error && error.name!=='TimeoutError')
    assert.deepEqual(events,['program'])
  }
  configure(false)
  await denied('start')
  configure(true)
  await denied('start',false)
  await denied('run')
  await invoke('start')
  const first=await pid()
  await invoke('start')
  await invoke('stop',true,'b')
  connectionChanged('b')
  assert.equal(first,await pid())
  process.kill(first,0)
  connectionChanged('a')
  await invoke('stop')
  assert.throws(()=>process.kill(first,0),{code:'ESRCH'})
  rmSync(pidFile)
  await invoke('start')
  const changed=await pid()
  configure(false)
  const alive=()=>{try{process.kill(changed,0);return true}catch{return false}}
  for(let i=0;i<100 && alive();i++) await delay(20)
  assert.equal(alive(),false)
  rmSync(pidFile)
  configure(true)
  await invoke('start')
  const second=await pid()
  await manager.dispose()
  assert.throws(()=>process.kill(second,0),{code:'ESRCH'})
  await denied('start')
})

test('file mutation binds directory and original file even with concurrent writers',{skip:process.platform==='win32'},async t=>{
  const {spawn}=await import('node:child_process')
  const {statSync,readdirSync}=await import('node:fs')
  const {fileURLToPath}=await import('node:url')
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'managed-files-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'sample')
  writeFileSync(file,'initial')
  const folder=statSync(dir,{bigint:true}),stat=statSync(file,{bigint:true})
  const request={name:'sample',directoryId:folder.dev+':'+folder.ino,expected:[stat.dev,stat.ino,stat.size,stat.mtimeNs].join(':')}
  const invoke=(extra:object)=>new Promise<number|null>((resolve,reject)=>{
    const child=spawn(process.execPath,[fileURLToPath(new URL('../server/plugins/sandbox/folder-mutation.mjs',import.meta.url))],{cwd:dir,env:{}})
    child.on('close',resolve).on('error',reject)
    child.stdin.end(JSON.stringify({...request,...extra}))
  })
  assert.notEqual(await invoke({directoryId:'0:0'}),0)
  assert.equal(readFileSync(file,'utf8'),'initial')
  const results=await Promise.all(['one','two'].map(value=>invoke({data:Buffer.from(value).toString('base64')})))
  assert.equal(results.filter(code=>code===0).length,1)
  assert.notEqual(await invoke({}),0)
  assert.equal(readFileSync(file,'utf8'),['one','two'][results.indexOf(0)])
  assert.deepEqual(readdirSync(dir),['sample'])
})

test('removing the host entry interrupts foreground work before returning output',async t=>{
  const {setTimeout:delay}=await import('node:timers/promises')
  const root=realpathSync(mkdtempSync(join(tmpdir(),'foreground-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const data=join(root,'data'),work=join(root,'work'),pid=join(root,'pid')
  mkdirSync(join(data,'isolated-private'),{recursive:true})
  mkdirSync(work)
  const {path,args}=waitingProgram(root,pid)
  const entry={plugin:'sample',source:'manual',user:'one',name:'tool',repository:'example/tool',action:'inspect',args,path,
    sha256:createHash('sha256').update(readFileSync(path)).digest('hex'),allowUnrestrictedProcess:true}
  const policy=join(data,'isolated-private','plugin-resources.json')
  writeFileSync(policy,JSON.stringify({programs:[entry]}))
  const access=resources(data,'sample','manual',[
    {type:'program',name:'tool',repository:'example/tool',actions:['inspect'],background:false},
  ],'one',{})
  // Staging a verified executable can take several seconds on Windows.
  // Only the policy change should abort the running process, never a test timer.
  const cleanup=new AbortController()
  const pending=access({type:'program',name:'tool',action:'inspect'},cleanup.signal,work)
    .then(()=>({name:'UnexpectedSuccess'}),error=>error)
  try {
    const deadline=Date.now()+15000
    let processId=0
    while(Date.now()<deadline && !processId) {
      const early=await Promise.race([pending,delay(20)])
      if (early) assert.fail('Program exited before policy removal: '+early.name)
      try { processId=Number(readFileSync(pid,'utf8')) } catch {}
    }
    assert.ok(processId>0)
    process.kill(processId,0)
    writeFileSync(policy,'{}')
    const result=await pending
    assert.equal(result.name,'AbortError')
    await delay(50)
    assert.throws(()=>process.kill(processId,0),{code:'ESRCH'})
  } finally {
    cleanup.abort()
    await pending
  }
})

test('program revocation stops same-group companions and closes inherited pipes',{skip:process.platform==='win32'},async t=>{
  const {runProgram,startProgram,stopProgram}=await import('../server/plugins/sandbox/program-process.ts')
  const {setTimeout:delay}=await import('node:timers/promises')
  const root=mkdtempSync(join(tmpdir(),'program-family-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const script='(/bin/sleep 1; echo survived > "$1") & echo ready > "$2"; wait'
  for(const background of [false,true]){
    const ready=join(root,'ready-'+background)
    const args=['-c',script,'fixture',join(root,'survived'),ready]
    const abort=new AbortController()
    const child=background?startProgram('/bin/sh',args,root,true):undefined
    const closed=child?once(child,'close'):assert.rejects(runProgram('/bin/sh',args,root,abort.signal),{name:'AbortError'})
    for(let i=0;i<100;i++){
      try { if(readFileSync(ready,'utf8').trim()==='ready')break } catch {}
      await delay(10)
    }
    assert.equal(readFileSync(ready,'utf8').trim(),'ready')
    if(child)stopProgram(child)
    else abort.abort()
    await closed
  }
  assert.equal(await runProgram('/bin/sh',['-c','(/bin/sleep 1; echo survived > "$1") & echo ok','fixture',join(root,'survived')],root,new AbortController().signal),'ok\n')
  await delay(1200)
  assert.throws(()=>readFileSync(join(root,'survived')),{code:'ENOENT'})
  await assert.rejects(runProgram(process.execPath,['-e',"process.stdout.write('a'.repeat(50000))"],root,new AbortController().signal),/output too large/)
})

test('independently detached programs can outlive host revocation',async t=>{
  const {startProgram,stopProgram}=await import('../server/plugins/sandbox/program-process.ts')
  const {setTimeout:delay}=await import('node:timers/promises')
  const root=mkdtempSync(join(tmpdir(),'program-independent-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
  // The independent fixture self-terminates even if the test is interrupted.
  const independent=`
    const fs=require('node:fs')
    // Publish only complete markers, even when the reader runs between open and write.
    function publish(name,value){
      fs.writeFileSync(name+'.tmp',value)
      fs.renameSync(name+'.tmp',name)
    }
    const timer=setInterval(()=>{
      if(fs.existsSync('released')){
        // Release the working directory before signalling that cleanup can start.
        const done=require('node:path').resolve('done')
        process.chdir('..')
        publish(done,'finished')
        clearInterval(timer)
      }
    },25)
    setTimeout(()=>clearInterval(timer),5000).unref()
    publish('ready','waiting')
  `
  const parent=`
    require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(independent)}],
      {detached:true,stdio:'ignore',windowsHide:true}).unref()
    setTimeout(()=>{},6000)
  `
  const child=startProgram(process.execPath,['-e',parent],root,true)
  const closed=once(child,'close')
  const waitFor=async(name:string)=>{
    for(let i=0;i<120;i++){
      try { return readFileSync(join(root,name),'utf8') } catch {}
      await delay(25)
    }
    throw Error('Missing fixture marker '+name)
  }
  try { assert.equal(await waitFor('ready'),'waiting') }
  finally { stopProgram(child); await closed }
  writeFileSync(join(root,'released'),'ok')
  assert.equal(await waitFor('done'),'finished')
})

test('Windows refuses folder grants even with matching writable host policy',{skip:process.platform!=='win32'},async t=>{
  const {executable}=await import('../server/plugins/sandbox/permissions.ts')
  const {approvedFolder}=await import('../server/plugins/sandbox/resources.ts')
  const root=mkdtempSync(join(tmpdir(),'windows-folders-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const folder=join(root,'selected')
  mkdirSync(folder)
  const grants=[{type:'filesystem',root:'docs',mode:'read-write',listing:true,clientCreate:true,clientModify:true} as const]
  assert.equal(executable(grants[0]),false)
  const config={bridges:[],commands:[],programs:[],folders:[{plugin:'sample',source:'manual',user:'one',root:'docs',alias:'shared',
    path:folder,writable:true,listing:true as const,clientCreate:true as const,clientModify:true as const}]}
  for(const op of ['read','create','list','clientCreate','clientModify'] as const) {
    assert.throws(()=>approvedFolder(config,join(root,'data'),'sample','manual',grants,'one',{folder_docs:'shared'},'docs',op),/Folder denied/)
  }
})
