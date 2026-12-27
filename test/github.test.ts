import { once } from 'node:events';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as tar from 'tar';

// Uses the HUB_* variables from before the rename to Switchboard, which must keep working.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-gh-'));
process.env.HUB_DATA_DIR = path.join(tmp, 'data');
process.env.HUB_WATCH_PLUGINS = 'false';
fs.mkdirSync(process.env.HUB_DATA_DIR, { recursive: true });
// An existing database from before the rename is moved to its new name.
fs.writeFileSync(path.join(process.env.HUB_DATA_DIR, 'hub.db'), '');

// A fake repository with two plugins, served as GitHub tarballs per commit.
let commit = 'aaa111';
const repoFiles = (version: string) => ({
  'plugins/hello/plugin.json': JSON.stringify({ id: 'hello', name: 'Hello', version, dependencies: ['api-key'] }),
  'plugins/hello/index.ts': `export default (ctx) => ({ services: [{ id: 'hello', name: 'Hello ${version}', baseUrl: 'https://example.com', authMethods: [ctx.require('api-key').bearerToken()] }] });`,
  'plugins/other/plugin.json': JSON.stringify({ id: 'other', name: 'Other', version }),
  'plugins/other/index.ts': `export default () => ({});`,
  'README.md': 'repo',
});

async function tarball(version: string, changes: Record<string, string | null> = {}) {
  const dir = path.join(tmp, `src-${version}`, 'owner-repo-sha');
  for (const [f, content] of Object.entries({ ...repoFiles(version), ...changes })) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  }
  const out = path.join(tmp, `${version}.tgz`);
  await tar.c({ gzip: true, file: out, cwd: path.dirname(dir) }, ['owner-repo-sha']);
  return fs.readFileSync(out);
}

let versions: Record<string, Buffer>;
const refs: Record<string, string> = { 'feature/new': 'ccc333', same: 'bbb222', v1: 'aaa111', aaa111: 'aaa111', broken: 'bad001', wrong: 'bad002', missing: 'bad003', blocked: 'bad004' };
const resolved: string[] = [];
const realFetch = globalThis.fetch;

before(async () => {
  versions = {
    aaa111: await tarball('1.0.0'), bbb222: await tarball('2.0.0'), ccc333: await tarball('3.0.0'),
    bad001: await tarball('broken', { 'plugins/hello/index.ts': 'export default () => { throw new Error("Broken feature"); };' }),
    bad002: await tarball('wrong', { 'plugins/hello/plugin.json': JSON.stringify({ id: 'other', name: 'Wrong', version: '9' }) }),
    bad003: await tarball('missing', { 'plugins/hello/plugin.json': null }),
    bad004: await tarball('blocked', { 'plugins/hello/plugin.json': JSON.stringify({ id: 'hello', name: 'Hello', version: '9', dependencies: ['not-installed'] }) }),
  };
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url === 'https://raw.githubusercontent.com/tader/switchboard-plugins/main/plugins.json') return Response.json({ schemaVersion: 1, plugins: [] });
    if (url.endsWith('/releases/latest')) return Response.json({ tag_name: `v-${commit}`, published_at: '2026-01-01T00:00:00Z' });
    if (url.startsWith('https://api.github.com/repos/owner/repo/releases?')) return Response.json([{ tag_name: `v-${commit}`, published_at: '2026-01-01T00:00:00Z' }]);
    if (url.startsWith('https://api.github.com/repos/owner/repo/commits/')) {
      const ref = decodeURIComponent(url.split('/commits/')[1]);
      resolved.push(ref);
      const sha = ref === 'HEAD' ? commit : ref.startsWith('v-') ? ref.slice(2) : refs[ref];
      return sha ? new Response(sha) : new Response('Not found', { status: 404 });
    }
    const m = url.match(/^https:\/\/api\.github\.com\/repos\/owner\/repo\/tarball\/(\w+)$/);
    if (m) return new Response(new Uint8Array(versions[m[1]]));
    return realFetch(input, init);
  }) as typeof fetch;
  const { initKey } = await import('../server/crypto.ts');
  const { initDb } = await import('../server/db.ts');
  initKey();
  initDb();
  const { plugins } = await import('../server/plugins/manager.ts');
  await plugins.start();
});

test('data and tokens from before the rename to Switchboard', async () => {
  assert.ok(fs.existsSync(path.join(process.env.HUB_DATA_DIR!, 'switchboard.db')), 'hub.db was renamed');
  assert.ok(!fs.existsSync(path.join(process.env.HUB_DATA_DIR!, 'hub.db')));
  const { isApiToken, TOKEN_PREFIX } = await import('../server/users.ts');
  assert.equal(TOKEN_PREFIX, 'swb_');
  assert.ok(isApiToken('hub_old') && isApiToken('swb_new') && !isApiToken('ghp_other'));
});

after(async () => {
  globalThis.fetch = realFetch;
  // Release watchers and SQLite handles before removing the Windows fixture.
  await (await import('../server/plugins/manager.ts')).plugins.stop();
  (await import('../server/db.ts')).db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('install every plugin in a repository, update and uninstall', async (t) => {
  const gh = await import('../server/plugins/github.ts');
  const { plugins } = await import('../server/plugins/manager.ts');

  assert.deepEqual(gh.parseRepo('https://github.com/owner/repo/tree/main/plugins/hello'), { repo: 'owner/repo', ref: 'main', path: 'plugins/hello' });
  assert.deepEqual(gh.parseRepo('owner/repo@v2'), { repo: 'owner/repo', ref: 'v2', path: undefined });

  const denied = await gh.install({repo:'owner/repo'}).then(() => assert.fail('Expected review'), e => {
    assert.equal(e.code,'plugin_review_required');
    return e.plan;
  });
  await assert.rejects(gh.applyPlan(denied.planId),/unrestricted/);
  assert.equal(plugins.service('hello'),undefined);
  const plan = await gh.previewInstall({repo:'owner/repo'});
  const {ids} = await gh.applyPlan(plan.planId,{},plan.changes.map(c=>({id:c.id,features:[],unrestricted:true})));
  assert.deepEqual(ids.sort(), ['hello', 'other']);
  assert.equal(plugins.get('hello').status, 'active');
  assert.equal(plugins.service('hello')?.name, 'Hello 1.0.0');
  assert.equal(plugins.get('hello').source?.path, 'plugins/hello');

  assert.deepEqual((await gh.checkUpdates()).map((u) => u.updateAvailable), [false, false]);
  commit = 'bbb222';
  assert.ok((await gh.checkUpdates()).every((u) => u.updateAvailable));

  const r = await gh.update('hello');
  assert.deepEqual([r.from, r.to], ['aaa111', 'bbb222']);
  assert.equal(plugins.service('hello')?.name, 'Hello 2.0.0');
  assert.equal(plugins.get('other').manifest.version, '1.0.0', 'other plugin untouched');

  await t.test('switch refs, follow future updates, and return to the default branch', async () => {
    const switched = await gh.update('hello', { ref: ' feature/new ' });
    assert.equal(switched.ref, 'feature/new');
    assert.equal(switched.fromRef, 'v-bbb222');
    assert.equal(plugins.service('hello')?.name, 'Hello 3.0.0');
    assert.equal(resolved.at(-1), 'feature/new');
    refs['feature/new'] = 'bbb222';
    assert.equal((await gh.checkUpdates()).find((u) => u.id === 'hello')?.latest, 'bbb222');
    await gh.update('hello');
    assert.equal(plugins.get('hello').source?.ref, 'feature/new');
    assert.equal(plugins.get('hello').source?.commit, 'bbb222');
    const same = await gh.update('hello', { ref: 'same' });
    assert.equal(same.from, same.to);
    assert.equal(plugins.get('hello').source?.ref, 'same');
    await gh.update('hello', { ref: 'v1' });
    assert.equal(plugins.get('hello').source?.commit, 'aaa111');
    await gh.update('hello', { ref: 'aaa111' });
    assert.equal(plugins.get('hello').source?.ref, 'aaa111');
    await gh.update('hello', { ref: null });
    assert.equal(resolved.at(-1), 'HEAD');
    assert.equal(plugins.get('hello').source?.ref, undefined);
    assert.equal(plugins.get('hello').source?.commit, 'bbb222');
    await plugins.reload(['hello']);
    assert.equal(plugins.get('hello').source?.ref, undefined, 'default choice persists across reload');
  });

  await t.test('reject bad input and preserve the previous installation on failure', async () => {
    const { one } = await import('../server/db.ts');
    const before = one('SELECT * FROM plugins WHERE id = ?', 'hello');
    const original = fs.readFileSync(path.join(plugins.get('hello').dir, 'index.ts'), 'utf8');
    for (const input of [null, [], 'main', { ref: false }, { ref: 123 }, { ref: {} }, { ref: '' }, { ref: 'a\nb' }]) assert.throws(() => gh.updateOptions(input));
    for (const ref of ['does-not-exist', 'wrong', 'missing', 'broken', 'blocked']) {
      await assert.rejects(gh.update('hello', { ref }));
      assert.deepEqual(one('SELECT * FROM plugins WHERE id = ?', 'hello'), before, ref);
      assert.equal(fs.readFileSync(path.join(plugins.get('hello').dir, 'index.ts'), 'utf8'), original, ref);
      assert.equal(plugins.service('hello')?.name, 'Hello 2.0.0', ref);
      assert.equal(plugins.get('other').manifest.version, '1.0.0', 'mismatched ID did not overwrite other');
    }
    assert.deepEqual(fs.readdirSync(path.join(process.env.HUB_DATA_DIR!, 'plugins')).sort(), ['hello', 'other']);
  });

  await t.test('serialize updates so omitted refs follow the preceding switch', async () => {
    const [first, second] = await Promise.all([gh.update('hello', { ref: 'v1' }), gh.update('hello')]);
    assert.equal(first.to, 'aaa111');
    assert.equal(second.from, 'aaa111');
    assert.equal(second.ref, 'v1');
    assert.equal(plugins.get('hello').source?.ref, 'v1');
    assert.equal(plugins.get('other').manifest.version, '1.0.0');
  });

  await gh.uninstall('hello');
  assert.equal(plugins.service('hello'), undefined);
  assert.throws(() => plugins.get('hello'));
  await assert.rejects(gh.uninstall('api-key'), /Built-in/);
  assert.equal(fs.readdirSync(path.join(process.env.HUB_DATA_DIR!, 'tmp')).length, 0, 'temp dirs cleaned up');
  await plugins.stop();
});

test('permission declarations cannot be activated via the legacy installer or reload', async () => {
  const gh = await import('../server/plugins/github.ts');
  const { installedDir, plugins } = await import('../server/plugins/manager.ts');
  const id = 'isolated-example';
  const manifest = {id, name:'Example', version:'1.0.0', permissions:{version:1, required:[{type:'storage'}]}};
  const marker = path.join(tmp, 'imported');
  const source = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'loaded'); export default () => ({});`;
  const dir = path.join(installedDir(), id);
  const old = commit;
  try {
    commit = 'aaa999';
    versions[commit] = await tarball('sandbox', {
      'plugins/hello/plugin.json': JSON.stringify(manifest), 'plugins/hello/index.ts':source,
    });
    const input = {repo:'owner/repo',path:'plugins/hello'};
    const plan = await gh.previewInstall(input);
    assert.equal(plan.requiresReview, true);
    assert.deepEqual(plan.changes[0].permissions, {...manifest.permissions,optional:[]});
    await assert.rejects(gh.applyPlan(plan.planId), /isolated execution/);
    assert.equal(fs.existsSync(dir), false);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, 'index.ts'), source);
    await plugins.mutate(reload => reload([id]));
    assert.equal(plugins.get(id).status, 'blocked');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    commit = old;
    fs.rmSync(dir, {recursive:true, force:true});
    await plugins.mutate(reload => reload([id]));
  }
});

test('isolated package approval binds code, optional access, source and update scope', async t => {
  const {createServer} = await import('node:http');
  const gh = await import('../server/plugins/github.ts');
  const {plugins} = await import('../server/plugins/manager.ts');
  const {localDispatch} = await import('../server/plugins/sandbox/instance.ts');
  const {readDecision} = await import('../server/plugins/sandbox/approval.ts');
  const seen:string[] = [];
  const server = createServer((req,res) => {seen.push(req.url!); res.end('received')});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => {server.closeAllConnections();server.close()});
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const id = 'isolated-reader';
  const origin = 'http://127.0.0.1:'+address.port;
  const input = {repo:'owner/repo',path:'plugins/hello'};
  const old = commit;
  const source = `export default async (ctx, args) => {
    if (args.action === 'describe') return {name:'Reader'}
    return args.target ? await (await ctx.http.fetch(args.target)).text() : 'local'
  }`;
  async function version(ref:string, version:string, path:string, code=source) {
    commit=ref;
    const permissions = {version:1, required:[],optional:[{feature:'read',reason:'Read data',
      grants:[{type:'network.http',rules:[{origin,local:true,methods:['GET'],path}]}]}]};
    versions[ref] = await tarball('reader-'+ref,{
      'plugins/hello/plugin.json': JSON.stringify({id,name:'Reader',version,permissions}),
      'plugins/hello/index.ts':code,
    });
  }
  try {
    await version('bb101','1.0.0','/data');
    const plan = await gh.previewInstall(input);
    await gh.applyPlan(plan.planId,{},[{id,features:['read']}]);
    assert.deepEqual(readDecision(id)?.features,['read']);
    const service = plugins.service(id)!;
    const raw = localDispatch.get(service)!;
    const feature = service.authMethods[0].fields!.find(f=>f.type==='boolean')!;
    const dispatch = (url:URL,method:string)=>raw(url,method,undefined,{user:'test',connection:'test',values:{[feature.key]:true}});
    const url = new URL('https://isolated.invalid/data');
    assert.equal(await (await raw(url,'GET')).json(),'local');
    assert.deepEqual(seen,[]);
    assert.equal(await (await dispatch(url,'GET')).json(),'received');
    await assert.rejects(dispatch(new URL(url+'?extra=1'),'GET'));
    await assert.rejects(dispatch(url,'POST'));
    assert.deepEqual(seen,['/data']);
    await version('bb102','1.0.1','/data');
    await gh.update(id);
    await assert.rejects(dispatch(url,'GET'));
    const saved = readDecision(id);
    await version('bb103','1.1.0','/more');
    await assert.rejects(gh.update(id),/Review/);
    assert.deepEqual(readDecision(id),saved);
    await version('bb104','1.0.2','/data','throw new Error("broken")');
    await assert.rejects(gh.update(id),/activate/);
    assert.deepEqual(readDecision(id),saved);
    assert.equal(plugins.get(id).status,'active');
    const {one,run} = await import('../server/db.ts');
    const snapshot = one('SELECT decision FROM plugin_approvals WHERE plugin_id=?',id);
    const review = plugins.reviewAccess(plugins.get(id))!;
    const previous = localDispatch.get(plugins.service(id)!)!;
    await plugins.changeAccess(id,'admin',{action:'revoke',revision:review.revision,features:[]});
    assert.equal(plugins.service(id),undefined);
    await assert.rejects(previous(url,'GET'));
    run('INSERT INTO plugin_approvals(plugin_id,decision) VALUES(?,?)',id,snapshot.decision);
    await plugins.reload([id]);
    assert.equal(plugins.service(id),undefined,'restoring an old database cannot restore revoked access');
    await assert.rejects(plugins.changeAccess(id,'admin',{action:'isolated',revision:review.revision,features:['read']}),/changed/);
    const fresh = plugins.reviewAccess(plugins.get(id))!;
    await plugins.changeAccess(id,'admin',{action:'isolated',revision:fresh.revision,features:['read']});
    assert.equal(plugins.get(id).status,'active');
    fs.appendFileSync(path.join(plugins.get(id).dir,'index.ts'),'\n// changed');
    await plugins.mutate(reload => reload([id]));
    assert.notEqual(plugins.get(id).status,'active');
    await gh.uninstall(id);
    assert.equal(readDecision(id),undefined);
  } finally { commit=old; }
});

test('proxy binds an isolated service to the chosen server and keeps per-connection storage separate',async t=>{
  const {createServer} = await import('node:http');
  const {plugins} = await import('../server/plugins/manager.ts');
  const {createUser} = await import('../server/users.ts');
  const {startConnect} = await import('../server/connections.ts');
  const {execute} = await import('../server/proxy.ts');
  const gh = await import('../server/plugins/github.ts');
  const user = createUser('sample-owner','admin');
  const id = 'sample-bound';
  const origins:string[] = [];
  for (const label of ['first','second']) {
    const server = createServer((_req,res)=>res.end(label));
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close()});
    const address = server.address();
    assert.ok(address && typeof address==='object');
    origins.push('http://127.0.0.1:'+address.port);
  }
  const permissions={version:1,required:[{type:'storage'},{type:'network.http',rules:origins.map(origin=>({origin,local:true,methods:['GET'],path:'/value'}))}]};
  const old=commit;
  commit='dd103';
  versions[commit]=await tarball('bound',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Bound',id,version:'1.0.0',permissions,modules:['lib/name.ts']}),
    'plugins/hello/lib/name.ts':"export const name:string='Bound'",
    'plugins/hello/index.ts':`import {name} from './lib/name.ts'
    export default async (ctx,args)=>{
      if(args.action==='describe') return {name}
      const store=ctx.storage.persistent
      const previous=await store.get('previous')
      const current=await (await ctx.http.fetch(args.target)).text()
      await store.set('previous',current)
      return [previous,current]
    }`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const connect=(origin:string,name:string)=>startConnect(user,{service:id,config:{origin},name});
    await assert.rejects(connect('https://other.invalid','other'));
    const a=await connect(origins[0],'first'), b=await connect(origins[1],'second');
    if(a.status!=='connected'||b.status!=='connected') assert.fail('Expected connected services');
    const read=async (connection:string)=>(await execute(user,connection,{method:'GET',url:'/value'})).response.json();
    assert.deepEqual(await read(a.connection.id),[null,'first']);
    assert.deepEqual(await read(b.connection.id),[null,'second']);
    assert.deepEqual(await read(a.connection.id),['first','first']);
    const {run,one}=await import('../server/db.ts');
    const {encrypt}=await import('../server/crypto.ts');
    const {loadConnection,listConnections}=await import('../server/connections.ts');
    const reconnect=()=>startConnect(user,{service:id,connection:b.connection.id,method:'isolated',config:{origin:origins[1]}});
    assert.equal((await reconnect()).status,'connected');
    for (const [method,sourceBinding] of [['previous',undefined],['isolated','different-source']]) {
      run('UPDATE connections SET method_id=?,config_enc=? WHERE id=?',method,encrypt({sourceBinding}),b.connection.id);
      assert.equal(listConnections(user.id).find(c=>c.id===b.connection.id)?.status,'unavailable');
      assert.throws(()=>loadConnection(user.id,b.connection.id),/no longer offered/);
      await assert.rejects(reconnect(),/new connection/);
      assert.equal(one('SELECT method_id FROM connections WHERE id=?',b.connection.id).method_id,method);
    }
    const helper=path.join(plugins.get(id).dir,'lib/name.ts');
    const original=fs.readFileSync(helper);
    fs.appendFileSync(helper,'\nthrow Error("modified")');
    await plugins.reload([id]);
    assert.equal(plugins.service(id),undefined);
    assert.equal(plugins.reviewAccess(plugins.get(id))!.approved,false);
    fs.writeFileSync(helper,original);
    await plugins.reload([id]);
    assert.ok(plugins.service(id));
    const {revision}=plugins.reviewAccess(plugins.get(id))!;
    await plugins.changeAccess(id,user.id,{revision,action:'revoke',features:[]});
    await assert.rejects(read(a.connection.id));
    await gh.uninstall(id);
  } finally { commit=old; }
});

test('browser installation requires feature approval and separate user acknowledgement before opening a fresh profile',async()=>{
  const gh=await import('../server/plugins/github.ts');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {createUser}=await import('../server/users.ts');
  const {localDispatch}=await import('../server/plugins/sandbox/instance.ts');
  const user=createUser('browser-approver','admin');
  const id='browser-reader', old=commit;
  const grant={type:'browser',mode:'interactive',start:'https://example.invalid/login',complete:'/done',sessionCookie:'sample'};
  const permissions={version:1,required:[],optional:[{feature:'login',reason:'Sign in',grants:[grant]}]};
  commit='dd109';
  versions[commit]=await tarball('browser',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Browser reader',id,version:'1.0.0',permissions}),
    'plugins/hello/index.ts':`export default async (ctx,args)=>args.action==='describe'?{name:'Reader'}:
      {browser:!!ctx.browser,target:args.target,features:args.features,session:args.session}`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    assert.deepEqual(plugins.service(id)!.authMethods.map(m=>m.id),['isolated']);
    const {revision}=plugins.reviewAccess(plugins.get(id))!;
    await plugins.changeAccess(id,user.id,{revision,action:'isolated',features:['login']});
    const service=plugins.service(id)!;
    const method=service.authMethods.find(m=>m.browserProfile)!;
    assert.ok(method.browserProfile?.freshLocal);
    await assert.rejects(startConnect(user,{service:id,method:method.id,config:{acceptBrowserNetwork:true}}),/this device/);
    await assert.rejects(startConnect(user,{service:id,method:method.id,config:{}},{localBrowserRequest:true}),/Approve one browser/);
    const args={config:{acceptBrowserNetwork:true},callbackUrl:'',state:'test-flow',browserProfile:{
      id:'test-profile',async run(_options:unknown,operation:any){
        return operation({page:async (url:string)=>{
          assert.equal(url,grant.start);
          return {call:async (command:string)=>command==='Page.getFrameTree'?
            {frameTree:{frame:{url:'https://example.invalid/done'}}}:
            {cookies:[{name:'sample',domain:'example.invalid',secure:true,path:'/',value:'fixture-session',session:true}]}};
        }},new AbortController().signal);
      },
    }};
    const started=await method.connect(args);
    assert.ok('device' in started);
    await new Promise(resolve=>setImmediate(resolve));
    const done=await method.poll!({...args,pending:started.pending});
    if ('wait' in done) assert.fail('Expected a completed browser flow');
    assert.equal(done.credentials.session.value,'fixture-session');
    const result=await localDispatch.get(service)!(new URL('https://isolated.invalid/data'),'GET',undefined,{
      user:user.id,connection:'fixture',values:done.config,session:done.credentials.session,
    });
    assert.deepEqual(await result.json(),{browser:false,features:['login']});
    await gh.uninstall(id);
  } finally {commit=old;}
});

test('declared helper operations run without either plugin’s authority and stop with the dependency',async()=>{
  const gh=await import('../server/plugins/github.ts');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {localDispatch}=await import('../server/plugins/sandbox/instance.ts');
  const old=commit;
  const id='helper-consumer',dep='helper-library';
  commit='dd109';
  const manifest=(id:string,dependencies:string[],required:unknown[])=>JSON.stringify({name:id,id,version:'1.0.0',dependencies,permissions:{version:1,required}});
  versions[commit]=await tarball('helper-pair',{
    'plugins/hello/plugin.json':manifest(id,[dep],[{type:'storage'}]),
    'plugins/hello/index.ts':`export default async (ctx,args)=>{
      if(args.action==='describe') return {name:'Caller'}
      await ctx.storage.private.set('hidden','private')
      return ctx.call(args.path==='/other'?'other':'helper-library',args.path.slice(1),5)
    }`,
    'plugins/other/plugin.json':manifest(dep,[],[]),
    'plugins/other/index.ts':`export default async (ctx,args)=>{
      if(args.action==='describe') return {name:'Math',helperOnly:true,helpers:['double','read','nested']}
      if(args.operation==='read') return ctx.storage.private.get('hidden')
      if(args.operation==='nested') return ctx.call('helper-library','double',1)
      return args.input*2
    }`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[id,dep].map(id=>({id,features:[]})));
    assert.equal(plugins.service(dep),undefined);
    const {isolatedPackage,readDecision}=await import('../server/plugins/sandbox/approval.ts');
    const caller=plugins.get(id);
    const prior=readDecision(id)!;
    assert.deepEqual(prior.dependencies,[dep]);
    assert.ok(isolatedPackage(caller.dir,caller.manifest,caller.source,()=>({...prior,dependencies:[]})).review.requiresReview);
    const invoke=localDispatch.get(plugins.service(id)!)!;
    const call=(op:string)=>invoke(new URL('https://isolated.invalid/'+op),'GET',undefined,{user:'test',connection:'test'});
    assert.equal(await (await call('double')).json(),10);
    for(const op of ['read','other','nested','undeclared']) await assert.rejects(call(op));
    const {revision}=plugins.reviewAccess(plugins.get(dep))!;
    await plugins.changeAccess(dep,'admin',{revision,action:'revoke',features:[]});
    await assert.rejects(call('double'));
    assert.equal(plugins.service(id),undefined);
    await gh.uninstall(id);
    await gh.uninstall(dep);
  } finally { commit=old; }
});

test('direct plugin streams bind the exact URL and terminate on access changes and revocation',{timeout:15000},async t=>{
  const {createServer}=await import('node:http');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {createUser}=await import('../server/users.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {connectionChanged}=await import('../server/connection-events.ts');
  const {execute}=await import('../server/proxy.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('stream-owner','admin');
  const id='stream-sample';
  const seen:string[]=[];
  const server=createServer((req,res)=>{
    seen.push(req.url!);
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','set-cookie':'unused=1'});
    res.write('data: first\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const origin='http://127.0.0.1:'+address.port;
  const permissions={version:1,required:[{type:'network.http',rules:[{origin,local:true,methods:['GET'],path:'/events'}]}]};
  const old=commit;
  commit='dd110';
  versions[commit]=await tarball('stream',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Events',id,version:'1.0.0',permissions}),
    'plugins/hello/index.ts':"export default (ctx,args)=>args.action==='describe'?{name:'Events'}:ctx.stream()",
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const a=await startConnect(user,{service:id,config:{},name:'events'});
    if(a.status!=='connected') assert.fail();
    const caller={source:'proxy' as const,ip:null,userAgent:null,tokenId:null,tokenName:null};
    const request=(url:string)=>execute(user,a.connection.id,{method:'GET',url},undefined,caller);
    await assert.rejects(execute(user,a.connection.id,{method:'GET',url:'/events'}));
    await assert.rejects(request('/other'));
    await assert.rejects(request('/events?unapproved=1'));
    assert.deepEqual(seen,[]);
    const open=async()=>{
      const {response}=await request('/events');
      assert.equal(response.headers.get('content-type'),'text/event-stream');
      assert.equal(response.headers.get('set-cookie'),null);
      const reader=response.body!.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value),'data: first\n\n');
      return reader;
    };
    const first=await open();
    connectionChanged(a.connection.id);
    await assert.rejects(first.read());
    const next=await open();
    const {revision}=plugins.reviewAccess(plugins.get(id))!;
    await plugins.changeAccess(id,user.id,{revision,action:'revoke',features:[]});
    await assert.rejects(next.read());
    assert.deepEqual(seen,['/events','/events']);
    await gh.uninstall(id);
  } finally { commit=old; }
});

test('two isolated services can explicitly share and rotate a single endpoint token without disclosing it to workers',async t=>{
  const {default:https}=await import('node:https');
  const {EventEmitter}=await import('node:events');
  const {Readable}=await import('node:stream');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {createUser}=await import('../server/users.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {promoteCredential,rotateCredential}=await import('../server/credentials.ts');
  const {execute}=await import('../server/proxy.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('shared-owner','admin');
  const seen:string[]=[];
  t.mock.method(https,'request',(options:any,done:any)=>{
    assert.equal(options.hostname,'127.0.0.1');
    assert.equal(options.path,'/check');
    seen.push(options.headers.authorization);
    return Object.assign(new EventEmitter(),{end:()=>done(Object.assign(Readable.from([Buffer.from('ok')]),{statusCode:200,headers:{}}))});
  });
  const old=commit;
  const ids=['shared-first','shared-second','shared-other'];
  try {
    for(const [index,id] of ids.entries()) {
      commit='dd12'+index;
      const permissions={version:1,required:[{type:'network.http',rules:[{origin:'https://127.0.0.1',local:true,methods:['GET'],path:index===2?'/different':'/check',bearer:'reader'}]}]};
      versions[commit]=await tarball(id,{
        'plugins/hello/plugin.json':JSON.stringify({name:id,id,version:'1.0.0',permissions}),
        'plugins/hello/index.ts':`export default async (ctx,args)=>{
          if(args.action==='describe') return {name:'Reader'}
          try {return await ctx.secrets.read('reader')} catch {}
          return (await ctx.http.fetch(args.target)).text()
        }`,
      });
      const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
      await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    }
    const connect=(service:string,credentialId?:string)=>startConnect(user,{service,name:service,credentialId,
      method:plugins.service(service)!.authMethods.find(m=>m.reusable)!.id,config:credentialId?{}:{replacement:'first-token'}});
    const a=await connect(ids[0]);
    if(a.status!=='connected') assert.fail();
    const credential=await promoteCredential(user,a.connection.id,'shared-credential');
    const b=await connect(ids[1],credential.id);
    if(b.status!=='connected') assert.fail();
    await assert.rejects(connect(ids[2],credential.id),/incompatible/);
    const read=async(id:string)=>(await execute(user,id,{method:'GET',url:'/check'})).response.json();
    assert.equal(await read(b.connection.id),'ok');
    assert.ok(seen.length>=4 && seen.every(v=>v==='Bearer first-token'));
    await rotateCredential(user,credential.id,{version:credential.version,config:{replacement:'second-token'}});
    assert.equal(await read(a.connection.id),'ok');
    assert.equal(await read(b.connection.id),'ok');
    assert.deepEqual(seen.slice(-2),['Bearer second-token','Bearer second-token']);
    for (const id of ids) await gh.uninstall(id);
  } finally { commit=old; }
});

test('direct uploads forward incrementally, enforce the destination and stop on revocation',{timeout:15000},async t=>{
  const {createServer}=await import('node:http');
  const {Hono}=await import('hono');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {createUser,createToken}=await import('../server/users.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {proxy}=await import('../server/routes/connections.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('upload-owner','admin');
  const id='upload-sample';
  const seen:string[]=[];
  let notify!:()=>void;
  const nextChunk=()=>new Promise<void>(resolve=>{notify=resolve});
  let started=nextChunk();
  const server=createServer((req,res)=>{
    seen.push(req.method+' '+req.url);
    assert.equal(req.headers.authorization,undefined);
    assert.equal(req.headers['content-type'],'application/octet-stream');
    let size=0;
    req.on('data',chunk=>{size+=chunk.length;notify()});
    req.on('end',()=>res.end(String(size)));
    req.on('error',()=>{});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const origin='http://127.0.0.1:'+address.port;
  const permissions={version:1,required:[{type:'network.http',rules:[{origin,local:true,methods:['PUT'],path:'/file'}]}]};
  const old=commit;
  commit='dd130';
  versions[commit]=await tarball('upload',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Upload',id,version:'1.0.0',permissions}),
    'plugins/hello/index.ts':`export default async (ctx,args)=>{
      if(args.action==='describe') return {name:'Upload'}
      if(args.body || args.uploadLength!==524288) throw Error()
      const denied=await ctx.http.fetch(args.target,{method:'PUT'}).then(()=>false,()=>true)
      if(!denied) throw Error()
      return ctx.upload()
    }`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const a=await startConnect(user,{service:id,config:{},name:'upload'});
    if(a.status!=='connected') assert.fail();
    const token=createToken(user.id,'upload',[a.connection.id]);
    const app=new Hono().route('/proxy',proxy);
    app.onError((e,c)=>c.text(e.message,500));
    const send=(path:string,body:ReadableStream<Uint8Array>,length='524288')=>app.request(
      new Request('http://localhost/proxy/'+a.connection.id+path,{method:'PUT',body,duplex:'half',
        headers:{authorization:'Bearer '+token.secret,'x-switchboard-upload':'stream','content-length':length}} as RequestInit));
    assert.equal((await send('/file?other=1',new ReadableStream())).ok,false);
    assert.equal((await send('/file',new ReadableStream(),'999999999')).ok,false);
    assert.deepEqual(seen,[]);
    const part=new Uint8Array(262144);
    let source!:ReadableStreamDefaultController<Uint8Array>;
    let cancelled=false;
    const upload=()=>send('/file',new ReadableStream({start(c){source=c;c.enqueue(part)},cancel(){cancelled=true}}));
    const first=upload();
    await started;
    source.enqueue(part);
    source.close();
    assert.equal(await (await first).text(),'524288');
    started=nextChunk();
    const second=upload();
    await started;
    const {revision}=plugins.reviewAccess(plugins.get(id))!;
    await plugins.changeAccess(id,user.id,{revision,action:'revoke',features:[]});
    assert.equal((await second).ok,false);
    assert.equal(cancelled,true);
    assert.deepEqual(seen,['PUT /file','PUT /file']);
    await gh.uninstall(id);
  } finally { commit=old; }
});

async function handlerServer(t:import('node:test').TestContext) {
  const {createServer}=await import('node:http');
  const seen:string[]=[];
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    seen.push([req.method,req.url,body].join(' ').trim());
    if(body) assert.equal(req.headers['content-type'],'application/json');
    res.end('received');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const origin='http://127.0.0.1:'+address.port;
  const rule=(handler:string,path:string,methods:string[])=>({origin,local:true,handler,path,methods});
  return {seen,rule};
}

test('isolated views separate read-only rendering from owner commands and per-connection storage',async t=>{
  const {seen,rule}=await handlerServer(t);
  const network={type:'network.http',rules:[rule('view/note','/note',['GET']),rule('view/note/save','/save',['POST'])]};
  const {createUser,createSession,createToken}=await import('../server/users.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {config}=await import('../server/config.ts');
  const {api}=await import('../server/routes/connections.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('view-owner','admin');
  const id='notes-view';
  const empty={type:'object',additionalProperties:false,properties:{}};
  const view={version:1,id:'note',title:'Note',querySchema:empty,commands:{
    save:{inputSchema:{...empty,properties:{text:{type:'string'}},required:['text']}},
  }};
  const old=commit;
  commit='dd135';
  versions[commit]=await tarball('notes',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Note',id,version:'1.0.0',permissions:{version:1,required:[{type:'storage'},network]}}),
    'plugins/hello/index.ts':`export default async (ctx,args)=>{
      if(args.action==='describe') return {name:'Notes',views:[${JSON.stringify(view)}]}
      const store=ctx.storage.persistent
      if(args.action==='render') {
        if(await ctx.http.fetch('/save',{method:'POST'}).then(()=>true,()=>false)) throw Error()
        if(await ctx.http.fetch('/note?other=1').then(()=>true,()=>false)) throw Error()
        if(await (await ctx.http.fetch('/note')).text()!=='received') throw Error()
        for(const write of [()=>store.set('note','bad'),()=>store.delete('note'),()=>store.batch([{op:'set',key:'note',value:'bad'}])]){
          if(await write().then(()=>true,()=>false)) throw Error('unexpected write')
        }
        return {kind:'text',text:(await store.get('note'))??'empty'}
      }
      if(args.action==='command' && args.command==='save' && args.intentId){
        const write=()=>ctx.http.fetch('/save',{method:'POST',body:JSON.stringify(args.input)})
        await write()
        if(await write().then(()=>true,()=>false)) throw Error()
        await store.set('note',args.input.text)
        return {kind:'saved',next:{}}
      }
      throw Error()
    }`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const connect=async(name:string)=>{
      const result=await startConnect(user,{service:id,name});
      if(result.status!=='connected') assert.fail();
      return result.connection.id;
    };
    const a=await connect('note-a'),b=await connect('note-b');
    const session={cookie:'switchboard_session='+createSession(user.id)};
    const request=(connection:string,path:string,body:object,auth:Record<string,string>=session)=>api.request('/connections/'+connection+'/views/note/'+path,{
      method:'POST',headers:{...auth,origin:config.publicUrl,'content-type':'application/json'},body:JSON.stringify({version:1,...body}),
    });
    const read=async(connection:string)=>{
      const response=await request(connection,'render',{query:{}});
      assert.equal(response.status,200);
      return await response.json() as any;
    };
    const page=await read(a);
    assert.equal(page.screen.text,'empty');
    const input={stamp:page.stamp,input:{text:'saved'},intentId:crypto.randomUUID()};
    const token=createToken(user.id,'notes',[a]);
    assert.equal((await request(a,'commands/save',input,{authorization:'Bearer '+token.secret})).status,403);
    assert.equal((await request(b,'commands/save',input)).status,409);
    assert.equal((await request(a,'commands/save',input)).status,200);
    assert.equal((await read(a)).screen.text,'saved');
    assert.equal((await read(b)).screen.text,'empty');
    assert.deepEqual(seen,['GET /note','POST /save {"text":"saved"}','GET /note','GET /note']);
    await gh.uninstall(id);
  } finally { commit=old; }
});

test('isolated contracts use core schemas, read-only storage and durable replay',async t=>{
  const {seen,rule}=await handlerServer(t);
  const network={type:'network.http',rules:[
    rule('contract/messaging.messages.list','/messages',['GET','POST']),
    rule('contract/messaging.messages.send','/send',['POST']),
    rule('collect','/events',['GET']),
  ]};
  const {createUser,createToken}=await import('../server/users.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {contracts}=await import('../server/contracts/routes.ts');
  const {bindContracts}=await import('../server/plugins/sandbox/contracts.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('contract-owner','admin');
  const id='contract-sample';
  const list='messaging.messages.list',send='messaging.messages.send';
  for(const names of [['unknown.action'],['filesystem.roots.list'],[list,list]]) {
    assert.throws(()=>bindContracts(names,async()=>null));
  }
  const old=commit;
  commit='dd136';
  versions[commit]=await tarball('contracts',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Messages',id,version:'1.0.0',permissions:{version:1,required:[{type:'storage'},network]}}),
    'plugins/hello/index.ts':`export default async (ctx,args)=>{
      if(args.action==='describe') return {name:'Messages',collect:true,contracts:['${list}','${send}']}
      if(args.action==='collect'){
        if(await ctx.storage.persistent.set('count','100').then(()=>true,()=>false)) throw Error()
        if(await ctx.http.fetch('/send',{method:'POST'}).then(()=>true,()=>false)) throw Error()
        await ctx.http.fetch('/events')
        return {checkpoint:'next',events:[{sourceId:'first',event:{category:'messaging',type:'updated',resourceType:'message'}}]}
      }
      if(args.action!=='contract'||args.connection||args.credentials) throw Error()
      const store=ctx.storage.persistent
      const count=Number(await store.get('count'))
      if(args.operation==='${list}'){
        if(await ctx.http.fetch('/messages',{method:'POST'}).then(()=>true,()=>false)) throw Error()
        await ctx.http.fetch('/messages')
        if(args.input.conversationId==='slow') await new Promise(resolve=>setTimeout(resolve,3000))
        if(await store.set('count','100').then(()=>true,()=>false)) throw Error()
        return {items:[],coverage:{complete:true}}
      }
      if(!args.idempotencyKey) throw Error()
      await ctx.http.fetch('/send',{method:'POST',body:JSON.stringify(args.input.text)})
      await store.set('count',String(count+1))
      return {status:'accepted',resourceId:String(count+1)}
    }`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const a=await startConnect(user,{service:id,name:'messages'});
    if(a.status!=='connected') assert.fail();
    const token=createToken(user.id,'messages',[a.connection.id]);
    const call=(operation:string,args:object,idempotencyKey?:string)=>contracts.request('/connections/'+a.connection.id+'/contracts/v1/call',{
      method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
      body:JSON.stringify({operation,arguments:args,idempotencyKey}),
    });
    const args={conversationId:'sample',text:'hello'};
    assert.equal((await call(send,{},'invalid')).ok,false);
    assert.equal((await call(send,args)).ok,false);
    assert.equal((await call(list,{conversationId:'sample'})).status,200);
    for(const [key,n] of [['one','1'],['one','1'],['two','2']]) {
      const result=await call(send,args,key);
      assert.deepEqual(await result.json(),{status:'accepted',resourceId:n});
    }
    const post=async(path:string,body:object)=>await (await contracts.request('/contracts/v1/subscriptions'+path,{
      method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},body:JSON.stringify(body),
    })).json() as any;
    const sub=await post('',{connections:[a.connection.id]});
    const refresh=()=>post('/'+sub.id+'/refresh',{connectionId:a.connection.id});
    assert.equal((await refresh()).status,'completed');
    assert.equal((await refresh()).status,'deferred');
    const {one}=await import('../server/db.ts');
    assert.equal(one('SELECT cursor FROM contract_checkpoints WHERE connection=?',a.connection.id).cursor,'next');
    assert.deepEqual(seen,['GET /messages','POST /send "hello"','POST /send "hello"','GET /events']);
    const {plugins}=await import('../server/plugins/manager.ts');
    const pending=call(list,{conversationId:'slow'});
    const deadline=Date.now()+4000;
    while(seen.length<5 && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(seen.length,5);
    await assert.rejects(plugins.reload([id]),{code:'contract_binding_busy'});
    const {revision}=plugins.reviewAccess(plugins.get(id))!;
    await plugins.changeAccess(id,user.id,{revision,action:'revoke',features:[]});
    assert.equal((await pending).ok,false);
    assert.equal(plugins.service(id),undefined);
    await gh.uninstall(id);
  } finally { commit=old; }
});

test('two-way socket relay needs both approvals, forwards no token and closes on revocation',{timeout:10000},async t=>{
  const {createServer}=await import('node:http');
  const {WebSocketServer,WebSocket}=await import('ws');
  const {attachWebSocketProxy}=await import('../server/websocket-proxy.ts');
  const {createUser,createToken}=await import('../server/users.ts');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {startConnect}=await import('../server/connections.ts');
  const gh=await import('../server/plugins/github.ts');
  const upstream=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(upstream,'listening');
  const proxy=createServer();
  const detach=attachWebSocketProxy(proxy);
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>{detach();proxy.close();for(const c of upstream.clients)c.terminate();upstream.close()});
  const remote=upstream.address(),local=proxy.address();
  assert.ok(remote && local && typeof remote==='object' && typeof local==='object');
  const seen:string[]=[];
  upstream.on('connection',(client,req)=>{
    assert.equal(req.headers.authorization,undefined);
    assert.equal(req.headers.cookie,undefined);
    seen.push(req.url!);
    client.on('message',(data,binary)=>client.send(data,{binary}));
  });
  const user=createUser('socket-owner','admin');
  const id='socket-sample';
  const origin='ws://127.0.0.1:'+remote.port;
  const permissions={version:1,required:[{type:'network.http',rules:[{origin,local:true,methods:['GET'],path:'/chat',duplex:true}]}]};
  const old=commit;
  commit='dd137';
  versions[commit]=await tarball('socket',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Relay',id,version:'1.0.0',permissions}),
    'plugins/hello/index.ts':"export default ()=>({name:'Relay'})",
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await assert.rejects(gh.applyPlan(plan.planId,{},[]));
    const retry=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(retry.planId,{},[{id,features:[]}]);
    const field=plugins.service(id)!.authMethods[0].fields!.find(f=>f.key.startsWith('relay_'))!;
    const connect=async(name:string,enable:boolean)=>{
      const result=await startConnect(user,{service:id,name,config:{[field.key]:enable}});
      if(result.status!=='connected') assert.fail();
      return result.connection.id;
    };
    const a=await connect('off',false),b=await connect('on',true);
    const token=createToken(user.id,'relay',[a,b]);
    const open=(ref:string)=>new WebSocket('ws://127.0.0.1:'+local.port+'/api/connections/'+ref+'/websocket/proxy',{
      headers:{authorization:'Bearer '+token.secret,cookie:'test=hidden'},
    });
    await assert.rejects(once(open(a),'open'));
    assert.deepEqual(seen,[]);
    const client=open(b);
    await once(client,'open');
    for(const frame of ['hello',Buffer.from([1,2,3])]){
      const response=once(client,'message');
      client.send(frame);
      const [data,binary]=await response;
      assert.deepEqual(data,Buffer.from(frame));
      assert.equal(binary,typeof frame!=='string');
    }
    assert.deepEqual(seen,['/chat']);
    const closed=once(client,'close');
    const {revision}=plugins.reviewAccess(plugins.get(id))!;
    await plugins.changeAccess(id,user.id,{revision,action:'revoke',features:[]});
    await closed;
    await gh.uninstall(id);
  } finally {commit=old;}
});

test('browser session links require the same owner, exact rule and live source consent',async t=>{
  const {createUser}=await import('../server/users.ts');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {execute}=await import('../server/proxy.ts');
  const {run,one}=await import('../server/db.ts');
  const {encrypt,decrypt}=await import('../server/crypto.ts');
  const {browserBinding}=await import('../server/plugins/sandbox/browser.ts');
  const {default:https}=await import('node:https');
  const {EventEmitter}=await import('node:events');
  const {Readable}=await import('node:stream');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('session-owner','admin'),other=createUser('session-other','user');
  const source='sample-login',reader='sample-linked',old=commit;
  const origin='https://127.0.0.1';
  const login={type:'browser' as const,mode:'interactive' as const,start:origin+'/login',sessionCookie:'sample'};
  const base={origin,path:'/data',local:true,methods:['GET']};
  const seen:string[]=[];
  t.mock.method(https,'request',(options:any,done:any)=>{
    assert.equal(options.hostname,'127.0.0.1');
    assert.equal(options.path,'/data');
    seen.push(options.headers.cookie);
    return Object.assign(new EventEmitter(),{end:()=>done(Object.assign(Readable.from([Buffer.from('allowed')]),{statusCode:200,headers:{}}))});
  });
  try {
    for(const id of [source,reader]) {
      commit=id===source?'dd141':'dd142';
      const rule=id===source?{...base,shareWith:reader}:{...base,sessionFrom:source};
      const permissions={version:1,required:[...(id===source?[login]:[]),{type:'network.http',rules:[rule]}]};
      versions[commit]=await tarball(id,{
        'plugins/hello/plugin.json':JSON.stringify({name:id,id,version:'1.0.0',permissions}),
        'plugins/hello/index.ts':`export default async (ctx,args)=>{
          if(args.action==='describe') return {name:'Sample'}
          if(args.credentials || args.session || args.cookie || args.linked || !args.target) throw Error()
          return (await ctx.http.fetch(args.target)).text()
        }`,
      });
      const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
      await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    }
    const method=plugins.service(source)!.authMethods[0];
    const share=method.fields!.find(f=>f.key.startsWith('share_'))!;
    const {createHash}=await import('node:crypto');
    const {isolatedPackage}=await import('../server/plugins/sandbox/approval.ts');
    const pkg=plugins.get(source);
    const identity=isolatedPackage(pkg.dir,pkg.manifest,pkg.source).identity;
    const config={origin,sourceBinding:createHash('sha256').update(identity).digest('hex')};
    const credentials={session:{binding:browserBinding(login),value:'fixture-cookie'}};
    run("INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'ok',1,1)",
      'fixture-login',user.id,source,method.id,'browser-source',encrypt(config),encrypt(credentials));
    const link=(owner:typeof user)=>startConnect(owner,{service:reader,config:{browserConnection:'browser-source'}});
    await assert.rejects(link(user));
    run('UPDATE connections SET config_enc=? WHERE id=?',encrypt({...config,[share.key]:true}),'fixture-login');
    await assert.rejects(link(other));
    const result=await link(user);
    if(result.status!=='connected') assert.fail();
    const id=result.connection.id;
    const row=one('SELECT config_enc,credentials_enc FROM connections WHERE id=?',id);
    assert.ok(!JSON.stringify([decrypt(row.config_enc),decrypt(row.credentials_enc)]).includes('fixture-cookie'));
    const binding=decrypt<Record<string,unknown>>(row.config_enc);
    assert.equal(binding.browserConnection,'fixture-login');
    assert.match(String(binding.browserRule),/^share_[a-f0-9]{64}$/);
    const read=async(url='/data')=>(await execute(user,id,{method:'GET',url})).response.json();
    await assert.rejects(read('/other'));
    await assert.rejects(read('/data?other=1'));
    for (const change of [{browserRule:'stale'},{browserRevision:'stale'}]) {
      run('UPDATE connections SET config_enc=? WHERE id=?',encrypt({...binding,...change}),id);
      await assert.rejects(read());
    }
    run('UPDATE connections SET config_enc=? WHERE id=?',row.config_enc,id);
    assert.equal(await read(),'allowed');
    const {linkedSession}=await import('../server/plugins/sandbox/session-link.ts');
    const {loadConnection}=await import('../server/connections.ts');
    const pending=linkedSession(user.id,plugins.service(reader)!,loadConnection(user.id,id).conn,loadConnection)!;
    await pending.beforeSend();
    run('UPDATE connections SET credentials_enc=? WHERE id=?',encrypt({session:{...credentials.session,value:'replacement'}}),'fixture-login');
    await assert.rejects(pending.beforeSend(),/changed during the request/);
    assert.equal(await read(),'allowed');
    const {revision}=plugins.reviewAccess(plugins.get(source))!;
    await plugins.changeAccess(source,user.id,{revision,action:'revoke',features:[]});
    await assert.rejects(read());
    assert.deepEqual(seen,['sample=fixture-cookie','sample=replacement']);
    await gh.uninstall(reader);
    await gh.uninstall(source);
  } finally {commit=old;}
});

test('folder contracts require live host and owner consent for reads, creation and replay',{skip:process.platform==='win32'},async()=>{
  const {createUser,createToken}=await import('../server/users.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {contracts}=await import('../server/contracts/routes.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('folder-owner','admin');
  const id='folder-sample';
  const old=commit;
  commit='dd145';
  const folder=path.join(tmp,'reports');
  fs.mkdirSync(folder,{mode:0o700});
  fs.writeFileSync(path.join(folder,'a.txt'),'hello');
  fs.writeFileSync(path.join(folder,'b.txt'),'next');
  fs.symlinkSync(path.join(folder,'a.txt'),path.join(folder,'link'));
  fs.mkdirSync(path.join(folder,'sub'));
  fs.writeFileSync(path.join(folder,'hidden'),'hidden');
  fs.linkSync(path.join(folder,'hidden'),path.join(folder,'hard'));
  const file=path.join(tmp,'data','isolated-private','plugin-resources.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const policy={plugin:id,source:'owner/repo/plugins/hello',user:user.id,alias:'sample',root:'reports',path:fs.realpathSync(folder),writable:false};
  const allow=(extra:object)=>fs.writeFileSync(file,JSON.stringify({folders:[{...policy,...extra}]}));
  const permissions={version:1,required:[{type:'filesystem',root:'reports',mode:'read-write',listing:true,clientCreate:true,clientModify:true}]};
  versions[commit]=await tarball('folders',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Reports',id,version:'1.0.0',permissions}),
    'plugins/hello/index.ts':"export default (_,args)=>{if(args.action==='describe') return {name:'Reports'}; throw Error()}",
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const connect=async (enabled:boolean,create=false,modify=false)=>{
      const result=await startConnect(user,{service:id,name:'reports-'+enabled+'-'+create+'-'+modify,config:{folder_reports:'sample',list_reports:enabled,create_reports:create,modify_reports:modify}});
      if(result.status!=='connected') assert.fail();
      const token=createToken(user.id,'reader',[result.connection.id]);
      return (name:string,args:object={},idempotencyKey?:string)=>contracts.request('/connections/'+result.connection.id+'/contracts/v1/call',{
        method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
        body:JSON.stringify({operation:'filesystem.'+name,arguments:args,idempotencyKey}),
      });
    };
    allow({listing:true});
    const denied=await connect(false);
    assert.equal((await denied('roots.list')).status,403);
    const call=await connect(true);
    const read=async(name:string,args:object={})=>{
      const response=await call(name,args);
      const data=await response.json() as any;
      assert.equal(response.status,200,JSON.stringify(data));
      return data;
    };
    const roots=await read('roots.list');
    assert.equal(roots.items[0].mode,'read-only');
    assert.ok(!JSON.stringify(roots).includes(folder));
    const base={rootId:'reports',path:[]};
    const page=await read('entries.list',{...base,limit:1});
    assert.equal(page.items[0].name,'a.txt');
    const next=await read('entries.list',{...base,cursor:page.nextCursor});
    assert.deepEqual(next.items.map((item:any)=>item.name),['b.txt']);
    const entry={...base,path:['a.txt']};
    assert.equal((await read('entries.get',entry)).size,'5');
    assert.equal((await read('content.get',{...entry,offset:'1',length:2})).data,'ZWw=');
    for(const args of [{...entry,rootId:'other'},{...base,path:['link']},{...base,path:['hard']},{...base,path:['sub','a.txt']}])
      assert.equal((await call('content.get',args)).ok,false);
    assert.equal((await call('files.delete',entry)).ok,false);
    await assert.rejects(connect(false,true));
    const writer=await connect(true,true);
    const data={...base,path:['result.bin'],data:'AP8B'};
    const create=(key:string,args=data)=>writer('files.create',args,key);
    assert.equal((await create('disabled')).status,403);
    allow({listing:true,writable:true});
    assert.equal((await create('no-contract')).status,403);
    allow({listing:true,writable:true,clientCreate:true});
    assert.equal((await call('files.create',data,'no-owner')).status,403);
    assert.equal((await (await writer('roots.list')).json() as any).items[0].mode,'read-write');
    assert.equal((await create('first-write')).status,200);
    const output=path.join(folder,'result.bin');
    assert.equal(fs.readFileSync(output).toString('base64'),data.data);
    assert.equal((await create('first-write')).status,200);
    assert.equal((await create('collision')).status,409);
    assert.equal((await create('link',{...data,path:['link']})).status,409);
    assert.equal(fs.readFileSync(path.join(folder,'a.txt'),'utf8'),'hello');
    assert.equal((await create('oversize',{...data,path:['large'],data:Buffer.alloc(49153).toString('base64')})).status,413);
    assert.equal(fs.existsSync(path.join(folder,'large')),false);
    await assert.rejects(connect(true,false,true));
    const editor=await connect(true,true,true);
    const change={...data,data:'dXBkYXRlZA=='};
    const remove={rootId:'reports',path:data.path};
    assert.equal((await editor('files.replace',change,'missing-host')).status,403);
    const stat=fs.statSync(folder,{bigint:true});
    const modify={listing:true,writable:true,clientCreate:true,clientModify:true,directoryId:stat.dev+':'+stat.ino};
    allow(modify);
    assert.equal((await writer('files.delete',remove,'missing-owner')).status,403);
    for(const name of ['hard','link','sub','missing']){
      assert.equal((await editor('files.replace',{...change,path:[name]},'replace-'+name)).ok,false);
      assert.equal((await editor('files.delete',{...remove,path:[name]},'delete-'+name)).ok,false);
    }
    assert.equal((await editor('files.replace',change,'replace-result')).status,200);
    assert.equal(fs.readFileSync(output,'utf8'),'updated');
    fs.renameSync(folder,folder+'-saved');
    fs.mkdirSync(folder,{mode:0o700});
    fs.writeFileSync(output,'unrelated');
    assert.equal((await editor('files.delete',remove,'swapped')).status,403);
    assert.equal(fs.readFileSync(output,'utf8'),'unrelated');
    fs.rmSync(folder,{recursive:true});
    fs.renameSync(folder+'-saved',folder);
    assert.equal((await editor('files.delete',remove,'remove-result')).status,200);
    fs.writeFileSync(output,'another');
    assert.equal((await editor('files.delete',remove,'remove-result')).status,200);
    assert.equal(fs.readFileSync(output,'utf8'),'another');
    allow({...modify,clientModify:undefined});
    assert.equal((await editor('files.delete',remove,'remove-result')).status,403);
    assert.equal((await editor('files.replace',change,'revoked-edit')).status,403);
    assert.equal(fs.readFileSync(output,'utf8'),'another');
    fs.unlinkSync(output);
    assert.equal((await create('first-write')).status,200);
    assert.equal(fs.existsSync(output),false);
    allow({listing:true,writable:false,clientCreate:true});
    assert.equal((await create('first-write')).status,403);
    assert.equal((await create('revoked')).status,403);
    assert.equal((await writer('content.get',entry)).status,200);
    for(const change of [{},{listing:true,user:'other'},{listing:true,source:'other'}]){
      allow(change);
      assert.equal((await call('content.get',entry)).status,403);
    }
    await gh.uninstall(id);
  } finally {commit=old;fs.rmSync(file,{force:true});}
});

for (const confidential of [false,true]) test('isolated OAuth with PKCE and rotating tokens for '+(confidential?'confidential multi-route':'public single-route')+' clients',async t=>{
  const {plugins,validateManifest}=await import('../server/plugins/manager.ts');
  const secret='fixture-secret-42';
  const {default:https}=await import('node:https');
  const {EventEmitter}=await import('node:events');
  const {Readable}=await import('node:stream');
  const {createHash}=await import('node:crypto');
  const {createUser}=await import('../server/users.ts');
  const {startConnect,completeRedirect}=await import('../server/connections.ts');
  const {promoteCredential}=await import('../server/credentials.ts');
  const {execute}=await import('../server/proxy.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('oauth-owner-'+Number(confidential),'admin');
  const other=createUser('oauth-other-'+Number(confidential),'admin');
  const origin='https://127.0.0.1';
  const oauth={...(confidential?{confidential:true}:{}),identityPath:'/account',authorizeUrl:origin+'/authorize',tokenUrl:origin+'/token',clientId:'sample-client',scopes:['profile']};
  const seen:string[]=[];
  let challenge='',refreshes=0,scope='profile',rejected=false;
  t.mock.method(https,'request',(options:any,done:any)=>{
    assert.equal(options.hostname,'127.0.0.1');
    return Object.assign(new EventEmitter(),{end:(body:string)=>{
      let result:object;
      if(options.path==='/token'){
        assert.equal(options.method,'POST');
        assert.equal(options.headers['content-type'],'application/x-www-form-urlencoded');
        assert.equal(options.headers.authorization,undefined);
        const form=new URLSearchParams(body);
        assert.equal(form.get('client_id'),oauth.clientId);
        assert.equal(form.get('client_secret'),confidential?secret:null);
        if(form.get('grant_type')==='authorization_code'){
          assert.equal(form.get('code'),'test-code');
          assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'),challenge);
        } else {
          assert.equal(form.get('grant_type'),'refresh_token');
          assert.equal(form.get('refresh_token'),'renew-'+refreshes);
          refreshes++;
        }
        if(rejected) {
          done(Object.assign(Readable.from([Buffer.from(JSON.stringify({error:'invalid_grant',error_description:'private-reason'}))]),{statusCode:400,headers:{}}));
          return;
        }
        result={access_token:'access-'+refreshes,refresh_token:'renew-'+refreshes,scope,expires_in:refreshes<3?5:3600};
      } else {
        assert.ok(!JSON.stringify([options.headers,body]).includes(secret));
        if(options.path==='/write'){
          assert.equal(options.method,'POST');
          assert.equal(body,'approved');
          assert.equal(options.headers.authorization,'Bearer access-3');
        } else assert.equal(options.method,'GET');
        assert.ok(['/account','/items','/items?page=1','/write'].includes(options.path));
        seen.push(options.headers.authorization);
        result=options.path==='/account'?{sub:'test-user'}:{items:[1]};
      }
      done(Object.assign(Readable.from([Buffer.from(JSON.stringify(result))]),{statusCode:200,headers:{}}));
    }});
  });
  const old=commit;
  const ids=['login-a','login-b','login-c'].map(id=>confidential?id+'-secret':id);
  try {
    for(const [index,id] of ids.entries()) {
      commit=(confidential?'dd17':'dd16')+index;
      const rule={origin,local:true,methods:['GET'],path:index===2?'/other':'/items',query:['page'],oauth};
      const rules=[rule];
      if(confidential) rules.push({...rule,path:'/write',methods:['POST'],query:[]});
      const permissions={version:1,required:[{type:'network.http',rules}]};
      versions[commit]=await tarball(id,{
        'plugins/hello/plugin.json':JSON.stringify({name:id,id,version:'1.0.0',permissions}),
        'plugins/hello/index.ts':`export default async (ctx,args)=>{
          if(args.action==='describe') return {name:'Account'}
          if(/access-|renew-|test-code|fixture-secret/.test(JSON.stringify(args))) throw Error()
          return (await ctx.http.fetch(args.target,{method:args.method})).json()
        }`,
      });
      const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
      await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    }
    if(confidential){
      const first=plugins.settingsForAdmin(ids[0]).fields[0];
      assert.equal(first.type,'secret');
      assert.throws(()=>validateManifest({id:'invalid',name:'Invalid',version:'1',settings:[{key:first.key,label:'Expose'}]}),/reserved/);
      await assert.rejects(startConnect(user,{service:ids[0],method:'oauth-unconfigured'}));
      await assert.rejects(plugins.saveSettings(ids[1],{[first.key]:secret}),/changed/);
      for(const id of ids){
        const {key}=plugins.settingsForAdmin(id).fields[0];
        await plugins.saveSettings(id,{[key]:secret});
        const settings=plugins.settingsForAdmin(id);
        assert.deepEqual(settings.secretsSet,[key]);
        assert.ok(!JSON.stringify(settings).includes(secret));
      }
    }
    const signIn=async()=>{
      const step=await startConnect(user,{service:ids[0],name:'first'});
      if(step.status!=='redirect') assert.fail();
      assert.ok(!step.url.includes(secret));
      const url=new URL(step.url);
      assert.equal(url.origin+url.pathname,oauth.authorizeUrl);
      assert.equal(url.searchParams.get('state'),step.flowId);
      assert.equal(url.searchParams.get('code_challenge_method'),'S256');
      assert.equal(url.searchParams.get('scope'),'profile');
      challenge=url.searchParams.get('code_challenge')!;
      await assert.rejects(completeRedirect(step.flowId,{code:'test-code'},other));
      return completeRedirect(step.flowId,{code:'test-code'},user);
    };
    scope='profile write';
    await assert.rejects(signIn());
    assert.deepEqual(seen,[]);
    scope='profile';
    const a=await signIn();
    const credential=await promoteCredential(user,a.id,'account-token');
    assert.equal(refreshes,1);
    const link=(service:string)=>startConnect(user,{service,name:service,credentialId:credential.id});
    await assert.rejects(link(ids[2]),/incompatible/);
    const b=await link(ids[1]);
    if(b.status!=='connected') assert.fail();
    const read=async(id:string,url='/items')=>(await execute(user,id,{method:'GET',url})).response.json();
    await assert.rejects(read(b.connection.id,'/token'));
    await assert.rejects(read(b.connection.id,'/account'));
    await assert.rejects(read(b.connection.id,'/items?extra=1'));
    assert.equal(refreshes,1);
    assert.deepEqual(await read(b.connection.id,'/items?page=1'),{items:[1]});
    assert.deepEqual(await read(a.id),{items:[1]});
    assert.equal(refreshes,3);
    assert.deepEqual(seen.slice(-2),['Bearer access-2','Bearer access-3']);
    if(confidential){
      await assert.rejects(read(a.id,'/write'));
      await assert.rejects(execute(user,a.id,{method:'POST',url:'/items',body:'denied'}));
      const sent=await execute(user,b.connection.id,{method:'POST',url:'/write',body:'approved'});
      assert.deepEqual(await sent.response.json(),{items:[1]});
    }
    if(confidential){
      const key=plugins.settingsForAdmin(ids[1]).fields[0].key;
      await plugins.saveSettings(ids[1],{[key]:''});
      assert.deepEqual(plugins.settingsForAdmin(ids[1]).secretsSet,[]);
      await assert.rejects(read(b.connection.id));
      await plugins.saveSettings(ids[1],{[key]:secret});
      assert.deepEqual(await read(b.connection.id),{items:[1]});
    }
    const {loadConnection}=await import('../server/connections.ts');
    const loaded=loadConnection(user.id,b.connection.id);
    rejected=true;
    await assert.rejects(loaded.method.token!(loaded.conn,{force:true}),error=>
      error instanceof Error && !error.message.includes('private-reason') && /expired or was revoked/.test(error.message));
    await assert.rejects(read(a.id));
    await assert.rejects(read(b.connection.id));
    assert.equal(refreshes,4);
    for (const id of ids) await gh.uninstall(id);
  } finally {commit=old;}
});

test('live updates need owner consent, persist deduplicated events and close on revocation',{timeout:15000},async t=>{
  const {createServer}=await import('node:http');
  const {createUser,createToken}=await import('../server/users.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {contracts}=await import('../server/contracts/routes.ts');
  const {pushSources}=await import('../server/contracts/service.ts');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {one}=await import('../server/db.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('live-owner','admin');
  const id='live-source';
  const old=commit;
  const feeds:import('node:http').ServerResponse[]=[];
  const server=createServer((req,res)=>{
    assert.equal(req.method,'GET');
    assert.equal(req.url,'/updates');
    assert.equal(req.headers.authorization,undefined);
    assert.equal(req.headers.cookie,undefined);
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'});
    res.write(': open\n\n');
    feeds.push(res);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  const addr=server.address();
  assert.ok(addr && typeof addr==='object');
  const rule={origin:'http://127.0.0.1:'+addr.port,path:'/updates',local:true,methods:['GET'],handler:'watch'};
  const permissions={version:1,required:[{type:'network.http',rules:[rule]},{type:'storage'}]};
  commit='dd180';
  versions[commit]=await tarball(id,{
    'plugins/hello/plugin.json':JSON.stringify({name:id,id,version:'1.0.0',permissions}),
    'plugins/hello/index.ts':`export default async (ctx,args)=>{
      if(args.action==='describe') return {name:'Receiver',contracts:['messaging.messages.list'],watch:true}
      if(args.action!=='watch'||args.connection||args.credentials||args.target) throw Error()
      if(await ctx.http.fetch('/updates').then(()=>true,()=>false)) throw Error()
      if(await ctx.storage.persistent.get('test').then(()=>true,()=>false)) throw Error()
      const m=JSON.parse(args.message)
      if(args.checkpoint!==m.previous) throw Error()
      if(m.slow) await new Promise(resolve=>setTimeout(resolve,2000))
      return {checkpoint:m.next,events:[{sourceId:m.id,event:{category:m.category??'messaging',type:'created',resourceType:'message',resourceId:m.id}}]}
    }`,
  });
  const until=async(condition:()=>boolean)=>{
    const end=Date.now()+4000;
    while(!condition()){
      if(Date.now()>end) assert.fail('Timed out waiting for live receiver');
      await new Promise(resolve=>setTimeout(resolve,20));
    }
  };
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const field=plugins.service(id)!.authMethods[0].fields!.find(f=>f.key.startsWith('watch_'))!;
    assert.equal(field.default,false);
    const subscribe=async(enabled:boolean)=>{
      const result=await startConnect(user,{service:id,name:'live-'+enabled,config:{[field.key]:enabled}});
      if(result.status!=='connected') assert.fail();
      const connection=result.connection.id;
      const token=createToken(user.id,'live',[connection]);
      const info=await contracts.request('/connections/'+connection+'/contracts/v1',{
        headers:{authorization:'Bearer '+token.secret},
      });
      assert.equal((await info.json() as any).changes.native,enabled);
      const post=async(path:string,body:object)=>{
        const response=await contracts.request('/contracts/v1/subscriptions'+path,{
          method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},body:JSON.stringify(body),
        });
        assert.ok(response.ok);
        return response.json() as Promise<any>;
      };
      const sub=await post('',{connections:[connection]});
      await post('/'+sub.id+'/activity',{active:true});
      return connection;
    };
    const off=await subscribe(false);
    await until(()=>pushSources().state(off).status==='unsupported');
    assert.equal(feeds.length,0);
    const conn=await subscribe(true);
    await until(()=>feeds.length===1);
    const cursor=()=>one('SELECT cursor FROM contract_push_checkpoints WHERE connection=?',conn)?.cursor;
    const count=()=>one('SELECT count(*) n FROM contract_events WHERE connection=?',conn).n;
    const send=(data:object)=>feeds.at(-1)!.write('data: '+JSON.stringify(data)+'\n\n');
    send({id:'m1',next:'one'});
    send({id:'m1',previous:'one',next:'two'});
    await until(()=>cursor()==='two');
    assert.equal(count(),1);
    send({id:'invalid',previous:'two',next:'invalid',category:'email'});
    await until(()=>pushSources().state(conn).status==='backoff');
    assert.equal(cursor(),'two');
    assert.equal(count(),1);
    pushSources().reset(conn);
    await pushSources().tick();
    await until(()=>feeds.length===2);
    send({id:'m2',previous:'two',next:'three'});
    await until(()=>cursor()==='three');
    send({id:'late',previous:'three',next:'late',slow:true});
    await new Promise(resolve=>setTimeout(resolve,500));
    const {revision}=plugins.reviewAccess(plugins.get(id))!;
    await plugins.changeAccess(id,user.id,{revision,action:'revoke',features:[]});
    await until(()=>feeds[1].destroyed);
    assert.equal(cursor(),'three');
    assert.equal(count(),2);
    await gh.uninstall(id);
  } finally {commit=old;}
});

test('storage-only local operations bind live clients and roles, deny impersonation and retire removed access',async()=>{
  const {createUser,createToken,createSession,updateToken}=await import('../server/users.ts');
  const {saveClientRole}=await import('../server/client-roles.ts');
  const {startConnect,deleteConnection}=await import('../server/connections.ts');
  const {api}=await import('../server/routes/connections.ts');
  const {config}=await import('../server/config.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('local-owner','admin');
  const id='local-records',old=commit;
  const empty={type:'object',additionalProperties:false,properties:{}};
  const text={type:'string'};
  const operations=['read','save','invalid'].map(name=>({id:name,summary:name,readOnly:name!=='save',inputSchema:empty,
    outputSchema:{...empty,properties:{key:text,role:text,value:text},required:['key','role','value']}}));
  const view={version:1,id:'directory',title:'Directory',querySchema:empty,commands:{}};
  commit='dd291';
  versions[commit]=await tarball('local-records',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Records',id,version:'1.0.0',permissions:{version:1,required:[{type:'storage'}]}}),
    'plugins/hello/index.ts':`export default async ({storage},{action,operation,callerKey,callerRoleKey,storageKey,clients,clientRoles})=>{
      if(action==='describe') return {name:'Records',initializeStorage:true,protectDisconnect:true,localOperations:${JSON.stringify(operations)},views:[${JSON.stringify(view)}]}
      if(action==='initialize')return storage.persistent.batch([{op:'check',key:'binding',value:null},{op:'set',key:'binding',value:storageKey}])
      if(await storage.persistent.get('binding')!==storageKey)throw Error('Different binding')
      if(action==='canDisconnect')return !(await storage.persistent.get('occupied'))
      if(action==='render')return {kind:'text',text:JSON.stringify({clients,clientRoles})}
      if(action!=='local'||clients||clientRoles||storageKey.length!==64)throw Error()
      if(operation==='invalid')return {status:200,data:{unexpected:true}}
      if(operation==='save'){await storage.persistent.set(callerKey,'saved');await storage.persistent.set('occupied','yes')}
      else if(await storage.persistent.set(callerKey,'unsafe').then(()=>true,()=>false))throw Error()
      return {status:200,data:{key:callerKey,role:callerRoleKey??'',value:await storage.persistent.get(callerKey)??''}}
    }`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const connect=async(name:string)=>{
      const result=await startConnect(user,{service:id,name});
      if(result.status!=='connected')assert.fail();
      return result.connection.id;
    };
    const a=await connect('local-a'),b=await connect('local-b');
    const role=saveClientRole(user.id,{name:'sensitive-role',connectionIds:[a,b]});
    const token=createToken(user.id,'sensitive-token',[],null,{roleId:role.id});
    const session={cookie:'switchboard_session='+createSession(user.id)};
    const path=(connection:string)=>'/connections/'+connection+'/local-operations';
    const headers={authorization:'Bearer '+token.secret,'content-type':'application/json'};
    const call=(connection:string,op='read',input={})=>api.request(path(connection)+'/'+op,{method:'POST',headers,body:JSON.stringify(input)});
    const read=async(connection:string,op='read')=>{
      const response=await call(connection,op);
      assert.equal(response.status,200);
      return await response.json() as any;
    };
    assert.equal((await api.request(path(a),{headers:session})).status,404);
    assert.equal((await api.request(path(a),{headers})).status,200);
    assert.equal((await call(a,'read',{callerKey:'owner'})).status,400);
    assert.equal((await call(a,'invalid')).status,502);
    const first=await read(a,'save'),second=await read(b);
    const {mcp}=await import('../server/mcp.ts');
    const tool=async(name:string,args:object,secret=token.secret)=>{
      const response=await mcp.request('/',{method:'POST',headers:{...headers,authorization:'Bearer '+secret},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
      return (await response.json() as any).result;
    };
    const body={connection:a,operationId:'read'};
    assert.equal((await tool('list_connections',{})).structuredContent.items.find((c:any)=>c.id===a).hasApiReference,true);
    assert.equal((await tool('search_operations',{connection:a,query:'READ'})).structuredContent.total,1);
    assert.equal((await tool('get_operation',body)).structuredContent.requestBody.additionalProperties,false);
    assert.deepEqual((await tool('call_operation',body)).structuredContent,first);
    assert.equal((await tool('call_operation',{...body,parameters:{x:'test'}})).isError,true);
    assert.equal((await tool('call_operation',{...body,body:{callerKey:'owner'}})).isError,true);
    const limited=createToken(user.id,'limited',[b],null,{audience:'mcp'});
    assert.equal((await tool('get_operation',body,limited.secret)).isError,true);
    assert.equal((await tool('call_operation',body,limited.secret)).isError,true);
    assert.equal((await tool('call_operation',{...body,connection:b},limited.secret)).structuredContent.value,'');
    assert.equal((await startConnect(user,{service:id,connection:a})).status,'connected');
    assert.deepEqual(await read(a),first);
    assert.match(first.key,/^[a-f0-9]{64}$/);
    assert.match(first.role,/^[a-f0-9]{64}$/);
    assert.notEqual(first.key,second.key);
    assert.notEqual(first.role,second.role);
    const page=await api.request('/connections/'+a+'/views/directory/render',{method:'POST',
      headers:{...session,origin:config.publicUrl,'content-type':'application/json'},body:JSON.stringify({version:1,query:{}})});
    assert.equal(page.status,200);
    const directory=(await page.json() as any).screen.text;
    assert.ok(directory.includes(first.key)&&directory.includes(first.role));
    assert.ok(!directory.includes('sensitive'));
    saveClientRole(user.id,{name:'renamed',connectionIds:[a]},role.id);
    assert.deepEqual(await read(a),first);
    assert.equal((await call(b)).status,404);
    saveClientRole(user.id,{name:'renamed',connectionIds:[a,b]},role.id);
    assert.notEqual((await read(b)).key,second.key);
    updateToken(user.id,token.token.id,{connectionIds:[b]});
    assert.equal((await call(a)).status,404);
    updateToken(user.id,token.token.id,{connectionIds:[a,b]});
    const fresh=await read(a);
    assert.notEqual(fresh.key,first.key);
    assert.equal(fresh.value,'');
    assert.equal(fresh.role,'');
    await assert.rejects(deleteConnection(user.id,a),/Empty the local data/);
    await deleteConnection(user.id,b);
    assert.equal((await call(b)).status,404);
    await gh.uninstall(id);
  } finally {commit=old}
});

test('failed local initialization never publishes a connection or applies a staged batch',async()=>{
  const {createUser}=await import('../server/users.ts');
  const {startConnect,listConnections}=await import('../server/connections.ts');
  const {config}=await import('../server/config.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('initialization-owner','admin');
  const id='incomplete-local',old=commit;
  const schema={type:'object',properties:{},additionalProperties:false};
  const description={name:'Local',initializeStorage:true,localOperations:[
    {id:'read',summary:'Read',readOnly:true,inputSchema:schema,outputSchema:schema},
  ]};
  commit='dd292';
  versions[commit]=await tarball('incomplete-local',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Local',id,version:'1.0.0',permissions:{version:1,required:[{type:'storage'}]}}),
    'plugins/hello/index.ts':`export default async ({storage},{action})=>{
      if(action==='describe') return ${JSON.stringify(description)}
      if(action!=='initialize')throw Error()
      await storage.persistent.batch([{op:'set',key:'started',value:'true'}])
      return false
    }`,
  });
  const dir=path.join(config.dataDir,'isolated-persistent');
  const files=()=>fs.existsSync(dir)?fs.readdirSync(dir).sort():[];
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const before=files();
    await assert.rejects(startConnect(user,{service:id,name:'incomplete'}),/initialization failed/);
    assert.deepEqual(listConnections(user.id,null),[]);
    assert.deepEqual(files(),before);
    const {run,one}=await import('../server/db.ts');
    const {encrypt}=await import('../server/crypto.ts');
    const {recoveryKey,connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
    const ref={repo:'owner/repo',path:'plugins/hello'};
    run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at)
      VALUES('old-local',?,?,'retired','old-local','original','Original',?,?,1,1)`,user.id,id,encrypt({}),encrypt({}));
    const row=()=>one("SELECT * FROM connections WHERE id='old-local'");
    const original=row();
    run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt({[recoveryKey]:[
      {source:ref,destination:ref,connections:[connectionStamp(original)]}]}),id);
    const [view]=listConnections(user.id,null);
    assert.equal(view.needsLocalMigration,true);
    assert.match(view.statusMessage!,/offline migration/);
    await assert.rejects(startConnect(user,{service:id,connection:view.id,method:'isolated'}),/offline migration/);
    assert.deepEqual(row(),original);
    assert.deepEqual(files(),before);
    await gh.uninstall(id);
  } finally {commit=old;}
});

test('installed packages cannot take over built-in helpers or service identities',async()=>{
  const {plugins,installedDir}=await import('../server/plugins/manager.ts');
  const gh=await import('../server/plugins/github.ts');
  const old=commit;
  try {
    for(const [index,id] of ['api-key','oauth2','mcp','http'].entries()) {
      commit='ace'+index;
      const manifest=JSON.stringify({id,name:'Replacement',version:'1.0.0',permissions:{version:1,required:[]}});
      versions[commit]=await tarball('reserved-'+index,{'plugins/hello/plugin.json':manifest});
      await assert.rejects(gh.previewInstall({repo:'owner/repo',path:'plugins/hello'}),/Reserved built-in/);
      const dir=path.join(installedDir(),id);
      fs.mkdirSync(dir,{recursive:true});
      try {
        fs.writeFileSync(path.join(dir,'plugin.json'),manifest);
        fs.writeFileSync(path.join(dir,'index.ts'),"throw Error('must never load')");
        await plugins.reload([id]);
        if (id!=='http') {
          assert.equal(plugins.get(id).origin,'builtin');
          assert.equal(plugins.get(id).status,'active');
        }
        assert.ok(plugins.service(id==='api-key'?'http':id));
      } finally { fs.rmSync(dir,{recursive:true,force:true}); }
    }
  } finally {commit=old;}
});

test('approved host API signs in through managed settings and keeps proxy calls out of plugin code',async t=>{
  const {plugins}=await import('../server/plugins/manager.ts');
  const {default:https}=await import('node:https');
  const {EventEmitter}=await import('node:events');
  const {Readable}=await import('node:stream');
  const {createUser}=await import('../server/users.ts');
  const {startConnect,completeRedirect}=await import('../server/connections.ts');
  const {execute}=await import('../server/proxy.ts');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('managed-owner','admin');
  const id='managed-service',old=commit;
  const origin='https://1.1.1.1';
  const signIn={authorizeUrl:'https://1.0.0.1/authorize',tokenUrl:'https://1.0.0.1/token',confidential:true,scopes:['profile']};
  const rule={origin,path:'/v1',methods:['GET'],hostApi:{signIn,identityPath:'/v1/account'}};
  const permissions={version:1,required:[{type:'network.http',rules:[rule]}]};
  const seen:string[]=[];
  t.mock.method(https,'request',(options:any,done:any)=>Object.assign(new EventEmitter(),{end:(body:string)=>{
    seen.push(options.path);
    let result:object;
    if(options.path==='/token'){
      assert.equal(options.hostname,'1.0.0.1');
      assert.equal(new URLSearchParams(body).get('client_secret'),'admin-secret');
      result={access_token:'access-value',scope:'profile'};
    }else{
      assert.equal(options.hostname,'1.1.1.1');
      assert.equal(options.headers.authorization,'Bearer access-value');
      result={id:'account'};
    }
    done(Object.assign(Readable.from([Buffer.from(JSON.stringify(result))]),{statusCode:200,headers:{'content-type':'application/json','set-cookie':'ignore'}}));
  }}));
  try{
    commit='fe77aa';
    versions[commit]=await tarball(id,{
      'plugins/hello/plugin.json':JSON.stringify({name:id,id,version:'1.0.0',permissions}),
      'plugins/hello/index.ts':"export default (_,args)=>{if(args.action!=='describe')throw Error();return {name:'Example'}}",
    });
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const [client,secret]=plugins.settingsForAdmin(id).fields;
    await plugins.saveSettings(id,{[client.key]:'admin-client',[secret.key]:'admin-secret'});
    assert(!JSON.stringify(plugins.settingsForAdmin(id)).includes('admin-secret'));
    const step=await startConnect(user,{service:id,name:'managed'});
    if(step.status!=='redirect')assert.fail();
    assert.equal(new URL(step.url).searchParams.get('client_id'),'admin-client');
    const connection=await completeRedirect(step.flowId,{code:'test-code'},user);
    const read=(url:string)=>execute(user,connection.id,{method:'GET',url});
    const result=await read('items');
    assert.equal(result.response.headers.has('set-cookie'),false);
    assert.deepEqual(await result.response.json(),{id:'account'});
    await assert.rejects(read(origin+'/other'));
    assert.deepEqual(seen,['/token','/v1/account','/v1/items']);
    const reconnect=()=>startConnect(user,{service:id,connection:connection.id,method:connection.methodId});
    const pending=await reconnect();
    if(pending.status!=='redirect')assert.fail();
    const {run,one}=await import('../server/db.ts');
    run('UPDATE connections SET method_id=? WHERE id=?','retired',connection.id);
    await assert.rejects(completeRedirect(pending.flowId,{code:'test-code'},user),/new connection/);
    await assert.rejects(reconnect(),/new connection/);
    assert.equal(one('SELECT method_id FROM connections WHERE id=?',connection.id).method_id,'retired');

    // An approved upgrade may retire a shared method. Only the selected
    // connection is detached, and only after fresh identity verification.
    const {encrypt}=await import('../server/crypto.ts');
    const {connectionStamp,recoveryKey}=await import('../server/plugins/upgrade-settings.ts');
    const ref={repo:'owner/repo',path:'plugins/hello'};
    const row=()=>one('SELECT * FROM connections WHERE id=?',connection.id);
    const archive=()=>run('UPDATE plugins SET settings_enc=? WHERE id=?',
      encrypt({[recoveryKey]:[{source:ref,destination:ref,connections:[connectionStamp(row())]}]}),id);
    const shared=encrypt({token:'old-shared-value'});
    run(`INSERT INTO credentials(id,user_id,name,service_id,method_id,format,kind,context_enc,config_enc,credentials_enc,created_at,updated_at)
      VALUES('shared-old',?,'Shared',?,'retired','sample','oauth',?,?,?,1,1)`,user.id,id,encrypt({}),encrypt({}),shared);
    run("UPDATE connections SET credential_id='shared-old',credentials_enc=NULL WHERE id=?",connection.id);
    archive();
    const stale=await reconnect();
    if(stale.status!=='redirect')assert.fail();
    run('UPDATE connections SET config_enc=? WHERE id=?',encrypt({changed:true}),connection.id);
    await assert.rejects(completeRedirect(stale.flowId,{code:'test-code'},user),/plugin source/);
    assert.equal(row().credential_id,'shared-old');
    archive();
    const fresh=await reconnect();
    if(fresh.status!=='redirect')assert.fail();
    const restored=await completeRedirect(fresh.flowId,{code:'test-code'},user);
    assert.equal(restored.id,connection.id);
    assert.equal(restored.account?.id,connection.account?.id);
    assert.equal(row().credential_id,null);
    assert.equal(one("SELECT credentials_enc FROM credentials WHERE id='shared-old'").credentials_enc,shared);
    await gh.uninstall(id);
  }finally{commit=old;}
});

test('approved HTTP sign-in confines both factors to the issuer and pins the linked identity',async t=>{
  const {createUser}=await import('../server/users.ts');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {one}=await import('../server/db.ts');
  const {decrypt}=await import('../server/crypto.ts');
  const {default:https}=await import('node:https');
  const {EventEmitter}=await import('node:events');
  const {Readable}=await import('node:stream');
  const {Secret}=await import('otpauth');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('form-owner','admin');
  const id='form-provider',old=commit;
  const origin='https://93.184.216.34',issuer='https://93.184.216.35';
  const base='https://tenant.invalid';
  const formLogin={origin:base,issuer,start:'/login',sessionCookie:'sample',sessionCheck:{cookiePath:'/',path:'/profile'},
    verificationField:'guard',challenges:['username','password','code'].map(kind=>({kind,path:'/'+kind,fields:[kind]})),
    returns:{fields:['ticket'],service:['/finish']}};
  const credentials={username:'reader',password:'test-password',setupKey:new Secret().base32};
  let subject='sample';
  let calls=0;
  t.mock.method(https,'request',(options:any,done:any)=>Object.assign(new EventEmitter(),{end:(body?:string)=>{
    calls++;
    const reply=(text:string,headers:Record<string,unknown>={},statusCode=200)=>
      done(Object.assign(Readable.from([Buffer.from(text)]),{statusCode,headers}));
    if (options.headers.host===new URL(origin).host) {
      if (options.path==='/login')return reply('',{location:issuer+'/start'},302);
      if (options.path==='/finish') {
        assert.equal(body,'ticket=fixture');
        return reply('done',{'set-cookie':['sample=fixture-session; Secure; Path=/']});
      }
      assert.equal(options.path,'/profile');
      assert.equal(options.headers.cookie,'sample=fixture-session');
      return reply(subject);
    }
    assert.equal(options.headers.host,new URL(issuer).host);
    const prompt=(kind:string)=>reply('<form method="post" action="/'+kind+'"><input type="hidden" name="guard" value="guard"><input type="'+
      (kind==='password'?'password':'text')+'" name="'+kind+'"></form>');
    if (options.path==='/start')return prompt('username');
    const data=new URLSearchParams(body);
    if (options.path==='/username'){assert.equal(data.get('username'),credentials.username);return prompt('password');}
    if (options.path==='/password'){assert.equal(data.get('password'),credentials.password);return prompt('code');}
    assert.match(data.get('code')!,/^[0-9]{6}$/);
    return reply('<form method="post" action="'+origin+'/finish"><input type="hidden" name="ticket" value="fixture"></form>');
  }}));
  try {
    commit='fe219';
    const permissions={version:1,tenant:true,
      required:[{type:'network.http',rules:[{origin:base,path:'/items',shareWith:'reader',handler:'request',methods:['GET'],incoming:['GET']}]}],
      optional:[{feature:'login',reason:'Authenticate',grants:[{type:'network.http',rules:[],formLogin}]}]};
    versions[commit]=await tarball(id,{
      'plugins/hello/plugin.json':JSON.stringify({name:id,id,version:'1.0.0',permissions}),
      'plugins/hello/index.ts':`export default async (ctx,args)=>{
        if(args.action==='describe') return {name:'Sample'}
        if(args.action!=='identify' || Object.keys(args).length!==2) throw Error()
        return {id:args.page,label:'Example'}
      }`,
    });
    const plan=()=>gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    const tenants=[origin,'https://second.example.org'];
    await assert.rejects(gh.applyPlan((await plan()).planId,{},[{id,tenants,features:[]}]),/sign-in method/);
    await gh.applyPlan((await plan()).planId,{},[{id,tenants,features:['login']}]);
    const methods=plugins.service(id)!.authMethods;
    assert.equal(methods.length,2);
    const connect=(config:object,connection?:string,method=methods[0].id)=>startConnect(user,{service:id,connection,method,config,name:'form-user'});
    await assert.rejects(connect(credentials),/Approve/);
    assert.equal(calls,0);
    const result=await connect({...credentials,acceptForm:true,renewForm:true});
    if(result.status!=='connected')assert.fail();
    const ref=result.connection.id;
    assert(!JSON.stringify(result).includes(credentials.password));
    assert(!JSON.stringify(result).includes(credentials.setupKey));
    const row=()=>one('SELECT * FROM connections WHERE id=?',ref);
    const before=row();
    assert.equal(decrypt(before.credentials_enc).login.setupKey,credentials.setupKey);
    assert(!JSON.stringify(decrypt(before.config_enc)).includes(credentials.setupKey));
    const reconnect={username:'reader',acceptForm:true,renewForm:true};
    const count=calls;
    await assert.rejects(connect(reconnect,ref,methods[1].id));
    assert.equal(calls,count);
    subject='another';
    await assert.rejects(connect(reconnect,ref));
    assert.equal(row().credentials_enc,before.credentials_enc);
    subject='sample';
    await connect({...reconnect,renewForm:false},ref);
    assert.equal(decrypt(row().credentials_enc).login,undefined);
    assert.equal(row().account_id,before.account_id);

    // An obsolete method can be replaced only with a verified upgrade snapshot.
    const {run}=await import('../server/db.ts');
    const {encrypt}=await import('../server/crypto.ts');
    const {connectionStamp,recoveryKey}=await import('../server/plugins/upgrade-settings.ts');
    run("UPDATE connections SET method_id='legacy',config_enc=? WHERE id=?",encrypt({origin}),ref);
    const legacy=row();
    const source={repo:'owner/repo',path:'plugins/hello'};
    const archive=(destination=source,stamp=connectionStamp(legacy))=>run('UPDATE plugins SET settings_enc=? WHERE id=?',
      encrypt({[recoveryKey]:[{source,destination,connections:[stamp]}]}),id);
    const fresh={...credentials,acceptForm:true};
    const baseline=calls;
    archive({...source,path:'plugins/other'});
    await assert.rejects(connect(fresh,ref),/plugin source/);
    archive(source,'stale');
    await assert.rejects(connect(fresh,ref),/plugin source/);
    archive();
    await assert.rejects(connect(fresh,ref,methods[1].id),/original browser connection site/);
    await assert.rejects(connect(reconnect,ref),/Enter a password/);
    assert.equal(calls,baseline);
    subject='different';
    await assert.rejects(connect(fresh,ref),/original account/);
    assert.equal(row().credentials_enc,legacy.credentials_enc);
    subject='sample';
    const switched=await connect(fresh,ref);
    if(switched.status!=='connected')assert.fail();
    assert.equal(switched.connection.id,ref);
    assert.equal(row().method_id,methods[0].id);
    assert.equal(row().account_id,legacy.account_id);
    await gh.uninstall(id);
  } finally {commit=old;}
});

for(const tenant of [false,true,'page']) test('linked worker uses the owner session through the proxy only for enabled operations'+(tenant==='page'?' on a selected page':tenant?' on an approved tenant':''),async t=>{
  const suffix=tenant==='page'?'-selected':tenant?'-tenant':'';
  const {createUser}=await import('../server/users.ts');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {startConnect}=await import('../server/connections.ts');
  const {execute}=await import('../server/proxy.ts');
  const {run}=await import('../server/db.ts');
  const {encrypt}=await import('../server/crypto.ts');
  const {browserBinding}=await import('../server/plugins/sandbox/browser.ts');
  const {default:https}=await import('node:https');
  const {EventEmitter}=await import('node:events');
  const {Readable}=await import('node:stream');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('worker-owner'+suffix,'admin');
  const source='sample-provider'+suffix,reader='sample-consumer'+suffix,old=commit;
  const origin='https://93.184.216.34';
  const tenants=tenant==='page'?[origin+'/page','https://second.example.org/other']:tenant?[origin,'https://second.example.org']:undefined;
  const server=tenant?'https://tenant.invalid':origin;
  const login={type:'browser' as const,mode:'interactive' as const,start:server+'/login',sessionCookie:'sample',...(tenant?{complete:'/done',sessionCheck:{cookiePath:'/',path:'/account'}}:{})};
  const page={origin:server,handler:'request',path:tenant==='page'?'/__page__':'/page',methods:['GET'],incoming:['GET','PUT']};
  const save={origin:server,handler:'request',path:'/save',methods:['POST'],incoming:['PUT'],form:true,maxPosts:100};
  const seen:string[]=[];
  let markStarted!:()=>void, release!:()=>void;
  const started=new Promise<void>(resolve=>{markStarted=resolve;});
  const resume=new Promise<void>(resolve=>{release=resolve;});
  t.mock.method(https,'request',(options:any,done:any)=>{
    assert.equal(options.hostname,'93.184.216.34');
    assert.equal(options.headers.cookie,'sample=fixture-cookie');
    seen.push(options.path);
    return Object.assign(new EventEmitter(),{end:async(body?:string)=>{
      if(seen.length===1){markStarted();await resume;}
      if(options.method==='POST') {
        assert.equal(body,'field=value');
        assert.equal(options.headers['content-type'],'application/x-www-form-urlencoded');
      }
      done(Object.assign(Readable.from([Buffer.from('allowed')]),{statusCode:200,headers:{}}));
    }});
  });
  try {
    for(const id of [source,reader]) {
      commit=tenant==='page'?(id===source?'ee175':'ee176'):tenant?(id===source?'ee173':'ee174'):(id===source?'ee171':'ee172');
      const grant=(...routes:object[])=>({type:'network.http',rules:routes.map(r=>id===source?{...r,shareWith:reader}:{...r,sessionFrom:source})});
      const permissions=id===source?{version:1,required:[login,grant(page,save)]}:
        {version:1,required:[grant(page)],optional:[{feature:'edit',reason:'Edit items',grants:[grant(save)]}]};
      versions[commit]=await tarball(id,{
        'plugins/hello/plugin.json':JSON.stringify({name:id,id,version:'1.0.0',permissions:{...permissions,tenant:tenant?true:undefined,tenantPage:tenant==='page'?true:undefined}}),
        'plugins/hello/index.ts':`export default async (ctx,args)=>{
          if(args.action==='describe') return {name:'Sample'}
          if(JSON.stringify(args).includes('fixture-cookie') || args.linked.account.id!=='subject') throw Error()
          const value=await (await ctx.http.fetch(${tenant==='page'?'args.linked.pagePath':"'/page'"})).text()
          if(args.method==='PUT') {
            const post=()=>ctx.http.fetch('/save',{method:'POST',body:'field=value'})
            for(let i=0;i<100;i++)await post()
            try {await post()} catch {return value}
            throw Error('Submission limit ignored')
          }
          return value
        }`,
      });
      const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
      await gh.applyPlan(plan.planId,{},[{id,tenants,features:id===reader?['edit']:[]}]);
    }
    const method=plugins.service(source)!.authMethods[0];
    const shares=method.fields!.filter(f=>f.key.startsWith('share_'));
    assert.equal(shares.length,2);
    const {createHash}=await import('node:crypto');
    const {isolatedPackage}=await import('../server/plugins/sandbox/approval.ts');
    const pkg=plugins.get(source);
    const identity=isolatedPackage(pkg.dir,pkg.manifest,pkg.source).identity;
    const config={origin,sourceBinding:createHash('sha256').update(identity).digest('hex'),[shares[0].key]:true};
    const credentials={session:{binding:browserBinding({...login,start:origin+'/login'}),value:'fixture-cookie'}};
    run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,status,created_at,updated_at)
      VALUES(?,?,?,?,?,'subject','Subject',?,?,'ok',1,1)`,'worker-login'+suffix,user.id,source,method.id,'worker-browser',encrypt(config),encrypt(credentials));
    if (tenant) {
      const {one}=await import('../server/db.ts');
      const {randomUUID}=await import('node:crypto');
      const profile=randomUUID(),id='worker-login'+suffix;
      run('INSERT INTO browser_profiles(id,user_id,created_at) VALUES(?,?,1)',profile,user.id);
      run('UPDATE connections SET browser_profile_id=?,policy_identity_enc=? WHERE id=?',profile,
        encrypt(JSON.stringify([source,method.id,'subject',config.sourceBinding])),id);
      const before=one('SELECT * FROM connections WHERE id=?',id);
      const reconnect=(change:object={})=>startConnect(user,{service:source,connection:id,method:method.id,
        config:{acceptBrowserNetwork:true},...change},{localBrowserRequest:true});
      await assert.rejects(reconnect({method:plugins.service(source)!.authMethods[1].id}),/original browser/);
      await assert.rejects(reconnect({browserProfileId:profile}),/fresh browser/);
      let subject='other';
      const original=method.connect;
      method.connect=({browserProfile})=>{
        assert.equal(browserProfile?.id,profile);
        return {credentials,config,account:{id:subject,label:'Subject'}};
      };
      try {
        await assert.rejects(reconnect(),/Choose Subject/);
        assert.equal(one('SELECT credentials_enc FROM connections WHERE id=?',id).credentials_enc,before.credentials_enc);
        subject='subject';
        const result=await reconnect();
        assert.equal(result.status,'connected');
        const after=one('SELECT * FROM connections WHERE id=?',id);
        assert.equal(after.browser_profile_id,profile);
        assert.equal(after.binding_revision,before.binding_revision);
      } finally { method.connect=original; }
    }
    const edit=plugins.service(reader)!.authMethods[0].fields!.find(f=>f.key.startsWith('feature_'))!.key;
    if(tenant) {
      assert.equal(plugins.service(source)!.authMethods.length,2);
      assert.equal(plugins.service(reader)!.authMethods.length,2);
      await assert.rejects(startConnect(user,{service:reader,method:plugins.service(reader)!.authMethods[1].id,
        name:'wrong',config:{browserConnection:'worker-browser'}}));
    }
    const link=(enabled:boolean)=>startConnect(user,{service:reader,method:plugins.service(reader)!.authMethods[0].id,name:enabled?'writer':'reader',config:{browserConnection:'worker-browser',[edit]:enabled}});
    const read=await link(false);
    if(read.status!=='connected')assert.fail();
    await assert.rejects(link(true));
    const fetchItems=()=>execute(user,read.connection.id,{method:'GET',url:'/items'});
    const pending=fetchItems();
    try {
      await Promise.race([started,pending.then(()=>assert.fail('Expected a pending request'))]);
      assert.equal((await fetchItems()).response.status,409);
    } finally {release();}
    assert.equal(await (await pending).response.json(),'allowed');
    const write=(id:string)=>execute(user,id,{method:'PUT',url:'/items',body:'{}'});
    await assert.rejects(write(read.connection.id));
    run('UPDATE connections SET config_enc=? WHERE id=?',encrypt({...config,[shares[1].key]:true}),'worker-login'+suffix);
    const writer=await link(true);
    if(writer.status!=='connected')assert.fail();
    assert.equal(await (await write(writer.connection.id)).response.json(),'allowed');
    run('UPDATE connections SET config_enc=? WHERE id=?',encrypt(config),'worker-login'+suffix);
    await assert.rejects(write(writer.connection.id));
    assert.deepEqual(seen,['/page','/page',...Array(100).fill('/save')]);
    if (tenant==='page') {
      const {one}=await import('../server/db.ts');
      const {connectionStamp,recoveryKey}=await import('../server/plugins/upgrade-settings.ts');
      const id='old-reader',account=new URL(origin).host+':subject';
      const previous=encrypt({opaque:'unrelated legacy payload'});
      run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at)
        VALUES(?,?,?,'retired','old-reader',?,'Subject',?,?,1,1)`,id,user.id,reader,account,encrypt({}),previous);
      const row=()=>one('SELECT * FROM connections WHERE id=?',id);
      const ref={repo:'owner/repo',path:'plugins/hello'};
      const archive=()=>run('UPDATE plugins SET settings_enc=? WHERE id=?',
        encrypt({[recoveryKey]:[{source:ref,destination:ref,connections:[connectionStamp(row())]}]}),reader);
      const change=()=>startConnect(user,{service:reader,connection:id,method:plugins.service(reader)!.authMethods[0].id,
        config:{browserConnection:'worker-browser'}});
      await assert.rejects(change(),/plugin source/);
      archive();
      await assert.rejects(change(),/original account/);
      assert.equal(row().credentials_enc,previous);
      run('UPDATE connections SET account_id=?,credentials_enc=? WHERE id=?',account,
        encrypt({session:{...credentials.session,subject:'subject'}}),'worker-login'+suffix);
      const switched=await change();
      if(switched.status!=='connected')assert.fail();
      assert.equal(switched.connection.id,id);
      assert.equal(row().account_id,account);
      assert.notEqual(row().credentials_enc,previous);
      assert.equal(await (await execute(user,id,{method:'GET',url:'/items'})).response.json(),'allowed');
      assert.equal(seen.at(-1),'/page');
    }
    if(tenant) {
      const review=plugins.reviewAccess(plugins.get(source))!;
      assert.deepEqual(review.tenants,tenants);
      await plugins.changeAccess(source,user.id,{revision:review.revision,action:'isolated',features:[],tenants:tenant==='page'?[origin+'/new-page',tenants![1]]:[tenants![1]]});
      await assert.rejects(fetchItems());
      assert.equal(seen.length,tenant==='page'?103:102);
    }
    await gh.uninstall(reader);
    await gh.uninstall(source);
  } finally {commit=old;}
});

test('request workers can protect pending records with a read-only disconnect check',async()=>{
  const gh=await import('../server/plugins/github.ts');
  const {createUser}=await import('../server/users.ts');
  const {startConnect,deleteConnection}=await import('../server/connections.ts');
  const {disconnecting}=await import('../server/plugins/sandbox/local.ts');
  const {execute}=await import('../server/proxy.ts');
  const user=createUser('guard-owner','admin');
  const old=commit, id='guarded-worker';
  const permissions={version:1,required:[{type:'storage'},{type:'network.http',rules:[
    {origin:'https://example.invalid',path:'/records',handler:'request',methods:['GET'],incoming:['GET','POST']},
  ]}]};
  commit='dd943';
  versions[commit]=await tarball('guarded',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Guarded records',id,version:'1.0.0',permissions}),
    'plugins/hello/index.ts':`export default async ({storage},{action,method,body})=>{
      if (action==='describe') return {name:'Guarded records',protectDisconnect:true}
      const db=storage.persistent
      if (action==='canDisconnect') {
        if (await db.delete('pending').then(()=>true,()=>false)) throw Error('Guard must be read only')
        return (await db.get('pending'))===null
      }
      if (method==='POST') {
        if (body.pending) await db.set('pending','yes')
        else await db.delete('pending')
      }
      return {pending:await db.get('pending')}
    }`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const opened=await startConnect(user,{service:id,config:{}});
    if (opened.status!=='connected') assert.fail('Expected a new connection');
    const key=opened.connection.id;
    const set=(pending:boolean)=>execute(user,key,{method:'POST',url:'/record',body:JSON.stringify({pending})});
    assert.deepEqual(await (await set(true)).response.json(),{pending:'yes'});
    await assert.rejects(deleteConnection(user.id,key),/Resolve pending/);
    disconnecting.add(key);
    try { await assert.rejects(set(false),/Disconnect in progress/) }
    finally {disconnecting.delete(key)}
    await assert.rejects(deleteConnection(user.id,key),/Resolve pending/);
    await set(false);
    await deleteConnection(user.id,key);
    await gh.uninstall(id);
  } finally {commit=old;}
});

test('operation browser is bound to the approved account and routes throughout a real worker call',async t=>{
  const {findBrowser}=await import('../server/authentication-browser.ts');
  if (process.getuid?.()===0 || !await findBrowser().catch(()=>undefined)) return t.skip('No usable browser');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {createUser}=await import('../server/users.ts');
  const {execute}=await import('../server/proxy.ts');
  const {run}=await import('../server/db.ts');
  const {encrypt}=await import('../server/crypto.ts');
  const {default:https}=await import('node:https');
  const {EventEmitter}=await import('node:events');
  const {Readable}=await import('node:stream');
  const gh=await import('../server/plugins/github.ts');
  const user=createUser('operation-user','admin');
  const id='browser-operations',old=commit,origin='https://93.184.216.34';
  const operation={page:'/dashboard',cookies:['sid'],subject:['member'],
    identity:{path:'/members/{subject}',id:'id',label:['name']},headers:[{name:'x-check',fields:['check']}]};
  const login={type:'browser',mode:'interactive',start:origin+'/login',complete:'/done',operation};
  const rule={origin,path:'/records',handler:'request',methods:['GET'],incoming:['GET'],viaBrowser:{}};
  const permissions={version:1,required:[login,{type:'network.http',rules:[rule]}]};
  const seen:string[]=[];
  t.mock.method(https,'request',(options:any,done:any)=>{
    assert.equal(options.hostname,'93.184.216.34');
    assert.equal(options.headers.cookie,'sid=synthetic-cookie');
    seen.push(options.path);
    if (options.path!=='/dashboard') assert.equal(options.headers['x-check'],'synthetic-header');
    return Object.assign(new EventEmitter(),{end:()=>{
      const content=options.path==='/dashboard'?'<script>window.member="one";window.check="synthetic-header"</script>':
        options.path==='/members/one'?JSON.stringify({id:'one',name:'Member'}):'ok';
      done(Object.assign(Readable.from([Buffer.from(content)]),{statusCode:200,headers:{}}));
    }});
  });
  commit='dd944';
  versions[commit]=await tarball('browser-operations',{
    'plugins/hello/plugin.json':JSON.stringify({name:'Records',id,version:'1.0.0',permissions}),
    'plugins/hello/index.ts':`export default async (ctx,args)=>{
      if(args.action==='describe') return {name:'Records'}
      if(JSON.stringify(args).includes('synthetic-') || args.linked.account.id!=='one') throw Error()
      try { await ctx.http.fetch('/private'); return 'unsafe' } catch {}
      return (await ctx.http.fetch('/records')).text()
    }`,
  });
  try {
    const plan=await gh.previewInstall({repo:'owner/repo',path:'plugins/hello'});
    await gh.applyPlan(plan.planId,{},[{id,features:[]}]);
    const method=plugins.service(id)!.authMethods[0];
    const args={config:{acceptBrowserNetwork:true},callbackUrl:'',state:'test-flow',browserProfile:{
      id:'test-profile',async run(_options:unknown,operation:any){
        return operation({page:async()=>({call:async (command:string)=>{
          if(command==='Page.getFrameTree')return {frameTree:{frame:{url:origin+'/done',id:'frame'}}};
          if(command==='Network.getCookies')return {cookies:[{name:'sid',domain:'93.184.216.34',secure:true,path:'/',value:'synthetic-cookie',session:true}]};
          if(command==='Page.createIsolatedWorld')return {executionContextId:1};
          if(command==='Runtime.evaluate')return {result:{value:{local:[]}}};
          assert.fail();
        }})},new AbortController().signal);
      },
    }};
    const started=await method.connect(args);
    assert.ok('device' in started);
    const deadline=Date.now()+60_000;
    while(true){
      await new Promise(resolve=>setTimeout(resolve,100));
      assert.ok(Date.now()<deadline);
      const done=await method.poll!({...args,pending:started.pending});
      if('wait' in done)continue;
      assert.equal(done.account?.id,'93.184.216.34:one');
      run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,'ok',1,1)`,'operation-test',user.id,id,method.id,'browser',done.account!.id,'Member',encrypt(done.config),encrypt(done.credentials));
      const read=()=>execute(user,'operation-test',{method:'GET',url:'/list'});
      assert.equal(await (await read()).response.json(),'ok');
      assert.deepEqual(seen,['/dashboard','/members/one','/dashboard','/members/one','/records']);
      run('UPDATE connections SET config_enc=? WHERE id=?',encrypt({...done.config,workerBoundary:'changed'}),'operation-test');
      await assert.rejects(read());
      assert.equal(seen.length,5);
      break;
    }
    await gh.uninstall(id);
  } finally {commit=old;}
});
