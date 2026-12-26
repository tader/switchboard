import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runIsolated } from '../server/plugins/sandbox/run.ts'

test('Deno denies ambient access during module evaluation and callbacks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sandbox-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'outside.ts')
  const url = pathToFileURL(file).href
  await writeFile(file, 'export const value = 42')
  const source = `
    import { readFileSync } from 'node:fs'
    const file = ${JSON.stringify(file)}
    const denied = async (fn: () => unknown) => {
      try { await fn(); return false } catch (e) { return e.name === 'NotCapable' || e.code === 'ERR_ACCESS_DENIED' }
    }
    const before = await denied(() => Deno.readTextFile(file))
    export default async () => [before,
      await denied(() => readFileSync(file)),
      await denied(() => Deno.writeTextFile(file, 'modified')),
      await denied(() => Deno.env.get('HOME')),
      await denied(() => new Deno.Command(${JSON.stringify(process.execPath)}, {args:['--version']}).output()),
      await denied(() => Deno.connect({hostname:'127.0.0.1',port:1})),
      await denied(() => Deno.listen({hostname:'127.0.0.1',port:0})),
      await denied(() => Deno.dlopen(file, {})),
    ]`
  assert.deepEqual(await runIsolated({ source }), Array(8).fill(true))
  assert.equal(await readFile(file, 'utf8'), 'export const value = 42')
  for (const specifier of [url, 'https://example.invalid/module.ts', 'npm:example']) {
    await assert.rejects(runIsolated({ source: `import ${JSON.stringify(specifier)}; export default () => true` }), /execution failed/)
  }
})

test('only the exact approved GET reaches the host, including forged channel requests', async t => {
  const seen: string[] = []
  const server = createServer((req, res) => {
    seen.push(req.url!)
    res.end('approved')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/approved`
  const get = { url, execute: (signal: AbortSignal) => fetch(url, { redirect: 'manual', signal }) }
  const source = `export default async (ctx, url) => {
    const results = []
    for (const [target, method] of [[url, 'GET'], [url, 'POST'], [url+'/other', 'GET'], [url+'?extra', 'GET']]) {
      try { results.push(await (await ctx.http.fetch(target, {method})).text()) }
      catch(e) { results.push(e.message) }
    }
    try { await fetch(url); results.push('direct') } catch {}
    return results
  }`
  assert.deepEqual(await runIsolated({source, args:url, get}), ['approved', ...Array(3).fill('permission_denied')])
  assert.deepEqual(await runIsolated({source, args:url}), Array(4).fill('permission_denied'))
  await runIsolated({get, source: `export default () => {
    console.log(JSON.stringify({type:'request', method:'GET', url:'http://example.invalid/', admin:true}))
    return null
  }`})
  assert.deepEqual(seen, ['/approved'])
})

test('implicit storage is ephemeral and isolated between processes', async () => {
  const source = `export default () => {
    const previous = localStorage.getItem('marker')
    localStorage.setItem('marker', 'present')
    return previous
  }`
  for (let i=0; i<2; i++) assert.equal(await runIsolated({source}), null)
})

test('timeouts, revocation and invalid channel data stop the process', async () => {
  const source = 'export default () => { while (true) {} }'
  await assert.rejects(runIsolated({ source, timeoutMs: 200 }), {name:'TimeoutError'})
  const controller = new AbortController()
  const pending = runIsolated({ source, signal:controller.signal })
  setTimeout(() => controller.abort(), 150)
  await assert.rejects(pending, {name:'AbortError'})
  await assert.rejects(runIsolated({source:"console.log('bad'); export default () => null"}), /Invalid plugin message/)
  await assert.rejects(runIsolated({source:"export default () => 'a'.repeat(300000)"}), /too large/)
})

test('revocation interrupts a pending host call and redirects are never returned as successes', async () => {
  const url = 'https://example.invalid/data'
  const source = `export default async (ctx, url) => {
    try { return await (await ctx.http.fetch(url)).text() }
    catch (error) { return error.message }
  }`
  const controller = new AbortController()
  const pending = runIsolated({source, args:url, signal:controller.signal, get:{url, execute: () => {
    controller.abort()
    return new Promise<Response>(() => {})
  }}})
  await assert.rejects(pending, {name:'AbortError'})
  const result = await runIsolated({source, args:url, get:{url, execute:async () => Response.redirect('https://other.invalid/')}})
  assert.equal(result,'upstream_rejected')
})

test('multi-file execution reads only declared modules, including during evaluation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'outside-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'other.ts')
  await writeFile(file,"export const name='outside'")
  const run=(source:string)=>runIsolated({source:'',bundle:{entry:'main.ts',files:new Map([
    ['main.ts',Buffer.from(source)],['lib/a.ts',Buffer.from("export const name:string='module'")],
  ])}})
  assert.equal(await run("import {name} from './lib/a.ts'; export default ()=>name"),'module')
  await assert.rejects(run("import './missing.ts'; export default ()=>1"))
  await assert.rejects(run("import "+JSON.stringify(pathToFileURL(file).href)+"; export default ()=>1"))
  await assert.rejects(run("export default ()=>Deno.readTextFile("+JSON.stringify(file)+")"))
  await assert.rejects(run("export default ()=>Deno.writeTextFile(new URL('./lib/a.ts',import.meta.url),'changed')"))
  await assert.rejects(runIsolated({source:'',bundle:{entry:'../other.ts',files:new Map([['../other.ts',Buffer.from('')]])}}))
})

test('opted-in handler errors expose status without provider response content',async()=>{
  const source=`export default async ctx=>{
    try {
      const response=await ctx.http.fetch('https://example.org/items')
      return [response.status,await response.text()]
    } catch {return 'denied'}
  }`
  const handlerRequest=async()=>new Response(null,{status:404})
  assert.deepEqual(await runIsolated({source,handlerRequest,handlerStatus:true}),[404,''])
  assert.equal(await runIsolated({source,handlerRequest}),'denied')
  assert.equal(await runIsolated({source,handlerStatus:true,handlerRequest:async()=>new Response('private',{status:404})}),'denied')
})

test('declared JSON data can be imported without admitting configuration files or JSON entrypoints',async()=>{
  const code=Buffer.from("import data from './fixtures.json' with {type:'json'}; export default ()=>data.label")
  const data=Buffer.from('{"label":"fixture"}')
  const files=new Map([['index.ts',code],['fixtures.json',data]])
  const run=(entry:string)=>runIsolated({source:'',bundle:{entry,files}})
  assert.equal(await run('index.ts'),'fixture')
  await assert.rejects(run('fixtures.json'))
  for(const name of ['package.json','subdir/deno.json','plugin.json','TSCONFIG.json']) {
    files.set(name,data)
    await assert.rejects(run('index.ts'))
    files.delete(name)
  }
})
