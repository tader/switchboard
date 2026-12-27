import type { PluginManifest } from '../server/plugins/api.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'settings-upgrade-'));
process.env.SWITCHBOARD_DATA_DIR = root;
process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
const { encrypt, decrypt, initKey } = await import('../server/crypto.ts');
const { protectSettings, recoveryKey, upgradeNotice } = await import('../server/plugins/upgrade-settings.ts');
const { initDb, run, one } = await import('../server/db.ts');
initKey();
initDb();
after(async () => {
  const { db } = await import('../server/db.ts');
  db.close();
  rmSync(root, { recursive: true, force: true });
});
const source = { type: 'github' as const, repo: 'owner/example', path: 'plugins/example', commit: 'a'.repeat(40) };
const manifest = { id: 'example', name: 'Example', version: '1.0.0', settings: [
  { key: 'name', label: 'Name' }, { key: 'key', label: 'Key', type: 'secret' as const }
] };
const before = { source, manifest };
const stored = encrypt({ name: 'demo', key: 'old-value' });

test('compatible updates retain encrypted bytes, new origins receive no previous values', () => {
  const update = { ...before, source: { ...source, commit: 'b'.repeat(40) } };
  assert.equal(upgradeNotice(before, update), undefined);
  assert.equal(protectSettings(before, update, stored), stored);
  for (const change of [{ repo: 'other/example' }, { path: 'other' }]) {
    const target = { ...before, source: { ...source, ...change } };
    assert.match(upgradeNotice(before, target)!, /source changes/);
    const result = decrypt(protectSettings(before, target, stored));
    assert.deepEqual(Object.keys(result), [recoveryKey]);
    assert.deepEqual(result[recoveryKey][0].values, decrypt(stored));
  }
});

test('a secret redefined as text cannot appear in settings and survives a subsequent save', async () => {
  const { plugins } = await import('../server/plugins/manager.ts');
  const target = { ...before, manifest: { ...manifest, settings: [{ key: 'key', label: 'New text' }, manifest.settings[0]] } };
  const protectedBlob = protectSettings(before, target, stored);
  run('INSERT INTO plugins(id,settings_enc) VALUES(?,?)', manifest.id, protectedBlob);
  plugins.plugins.set(manifest.id, { ...target, id: manifest.id, dir: root, origin: 'installed', enabled: false,
    overridesBuiltin: false, services: [], logs: [], status: 'disabled' });
  assert.deepEqual(plugins.settingsForAdmin(manifest.id).values, { name: 'demo' });
  await plugins.saveSettings(manifest.id, { name: 'replacement' });
  const result = decrypt(one('SELECT settings_enc FROM plugins WHERE id=?', manifest.id).settings_enc);
  assert.equal(result.name, 'replacement');
  assert.equal(result[recoveryKey][0].values.key, 'old-value');
});

test('reviewed host migration retains the same connection, tokens and grants without running plugin code', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { db } = await import('../server/db.ts');
  const { inspectHost } = await import('../server/plugins/migrate-host.ts');
  const { connectionStamp } = await import('../server/plugins/upgrade-settings.ts');
  const { hostFields } = await import('../server/plugins/sandbox/host-api.ts');
  const { approve, isolatedPackage, saveDecision } = await import('../server/plugins/sandbox/approval.ts');
  const id = 'inbox';
  const dir = join(root, 'plugins', id);
  mkdirSync(dir, {recursive:true});
  const permissions = {version:1, required:[{type:'network.http',rules:[{
    origin:'https://api.example.org',path:'/v1',methods:['GET'],hostApi:{identityPath:'/v1/me',signIn:{
      authorizeUrl:'https://login.example.org/auth',tokenUrl:'https://login.example.org/token',scopes:['read'],confidential:true
    }}
  }]}]};
  const next = { id, name:'Inbox', version:'2.0.0', permissions };
  const target = {...source,commit:'b'.repeat(40)};
  writeFileSync(join(dir,'plugin.json'), JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'), 'throw Error("must not execute")');
  const pin = {id, repo:source.repo, path:source.path, from:source.commit, to:target.commit, methods:['oauth'], permissions};
  run("INSERT INTO users(id,username,created_at) VALUES('u','sample',1)");
  const creds = encrypt({accessToken:'sample-access', refreshToken:'sample-refresh',scope:'read'});
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,created_at,updated_at)
       VALUES('c_one','u',?,'oauth','one','subject',?,?,1,1)`,id,encrypt({scopes:'read'}),creds);
  const connection = () => one("SELECT * FROM connections WHERE id='c_one'");
  const original = connection();
  const settings = protectSettings({...before,manifest:{...manifest,id}}, {manifest:next as PluginManifest,source:target},
    encrypt({clientId:'client',clientSecret:'private-value'}),[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  await assert.rejects(inspectHost(pin,'c_one'));
  const pkg = isolatedPackage(dir,next as PluginManifest,target);
  saveDecision(id,approve(pkg,'admin',[]));
  for (const change of [{path:'other'}, {repo:'other/example'}, {from:target.commit}, {permissions:{}}, {methods:['token']}])
    await assert.rejects(inspectHost({...pin,...change},'c_one'));
  const preview = await inspectHost(pin,'c_one');
  assert.doesNotMatch(JSON.stringify(preview), /sample-access|sample-refresh|private-value/);
  assert.deepEqual(connection(), original);
  db.exec('BEGIN IMMEDIATE');
  try {
    await assert.rejects(inspectHost(pin,'c_one','wrong'));
    await inspectHost(pin,'c_one',preview.review);
    db.exec('COMMIT');
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
  const migrated = connection();
  assert.match(migrated.method_id, /^oauth-[a-f0-9]{32}$/);
  for (const field of ['id','user_id','account_id','credentials_enc','binding_revision']) assert.equal(migrated[field], original[field]);
  const fields = hostFields({id,source:target,manifest:next as PluginManifest});
  const saved = decrypt(one('SELECT settings_enc FROM plugins WHERE id=?',id).settings_enc);
  assert.equal(saved[fields[0].key],'client');
  assert.equal(saved[fields[1].key],'private-value');
  await assert.rejects(inspectHost(pin,'c_one'));
});

test('worker migration binds a single approved secret, preserves guests and leaves optional writes off', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { db } = await import('../server/db.ts');
  const { inspectHost } = await import('../server/plugins/migrate-host.ts');
  const { connectionStamp } = await import('../server/plugins/upgrade-settings.ts');
  const { approve, isolatedPackage, saveDecision } = await import('../server/plugins/sandbox/approval.ts');
  const { isolatedInstance, localDispatch } = await import('../server/plugins/sandbox/instance.ts');
  const { connectionBindings } = await import('../server/plugins/sandbox/local.ts');
  const { featureField } = await import('../server/plugins/sandbox/permissions.ts');
  const id = 'worker-test';
  const dir = join(root, 'plugins', id);
  mkdirSync(dir, {recursive:true});
  const read = {handler:'request', origin:'https://example.org',path:'/items',methods:['GET'],incoming:['GET']};
  const permissions = {version:1, required:[{type:'network.http',rules:[read]}], optional:[
    {feature:'personal',reason:'Read my items',grants:[{type:'secrets.read',name:'key'}]},
    {feature:'write',reason:'Save changes',grants:[{type:'network.http',rules:[{...read,methods:['POST'],incoming:['PUT']}]}]},
  ]};
  const next = { id, name:'Example', version:'2.0.0', permissions } as PluginManifest;
  const target = {...source,commit:'b'.repeat(40)};
  const packageAt = (manifest:PluginManifest) => {
    writeFileSync(join(dir,'plugin.json'), JSON.stringify(manifest));
    return isolatedPackage(dir,manifest,target);
  };
  writeFileSync(join(dir,'index.ts'), `export default async (ctx,args) => {
    if(args.action==='describe') return {name:'Example'}
    if(!args.features.length) return 'guest'
    const {accountId,value}=JSON.parse(await ctx.secrets.read('key'))
    return {matched:accountId==='subject' && value==='sample', features:args.features}
  }`);
  const pkg = packageAt(next);
  const connection = (id:string) => one('SELECT * FROM connections WHERE id=?',id);
  run("INSERT INTO users(id,username,created_at) VALUES('u2','second',1)");
  for(const method of ['guest','member']){
    run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,created_at,updated_at)
      VALUES(?,'u2',?,?,?,?,?,?,1,1)`,method,id,method,method,method==='member'?'subject':null,
      encrypt({}),encrypt(method==='member'?{key:'sample',extra:'unrelated'}:{}));
  }
  const stamps=['member','guest'].map(k=>connectionStamp(connection(k)));
  const settings=protectSettings({...before,manifest:{...manifest,id}}, {manifest:next,source:target},null,stamps);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const transfer={feature:'personal',secret:'key',field:'key'};
  const pin={id, repo:source.repo,path:source.path,from:source.commit,to:target.commit,permissions};
  const member={...pin,worker:{digest:pkg.digest,method:'member',transfer}};
  const guest={...pin,worker:{digest:pkg.digest,method:'guest'}};
  saveDecision(id,approve(pkg,'admin',[]));
  await assert.rejects(inspectHost(member,'member'));
  saveDecision(id,approve(pkg,'admin',['personal','write']));
  for(const change of [{digest:'0'.repeat(64)},{transfer:undefined},{transfer:{...transfer,feature:'write'}},{transfer:{...transfer,secret:'other'}}])
    await assert.rejects(inspectHost({...pin,worker:{...member.worker,...change}},'member'));
  const {inspectGroup} = await import('../server/plugins/migrate-host.ts');
  const group = [guest,member].map(transition=>({connection:transition.worker.method, transition}));
  db.exec('BEGIN IMMEDIATE');
  try {
    const rehearsal = await inspectGroup(group);
    assert.equal(connection('guest').method_id,'guest');
    assert.equal(connection('member').method_id,'member');
    await assert.rejects(inspectGroup([...group,group[0]]));
    await assert.rejects(inspectGroup(group.slice().reverse(),rehearsal.review));
    await inspectGroup(group,rehearsal.review);
    for(const entry of group) assert.equal(connection(entry.connection).method_id,'isolated');
  } finally { db.exec('ROLLBACK'); }
  for(const spec of [guest,member]){
    const key=spec.worker.method;
    const original=connection(key);
    const preview=await inspectHost(spec,key);
    assert.equal(preview.digest,pkg.digest);
    assert.equal(preview.connection,key);
    assert.doesNotMatch(JSON.stringify(preview),/sample|unrelated/);
    db.exec('BEGIN IMMEDIATE');
    try {
      await assert.rejects(inspectHost(spec,key,'0'.repeat(64)));
      assert.equal(connection(key).method_id,key);
      await inspectHost(spec,key,preview.review);
      db.exec('COMMIT');
    } finally { if(db.isTransaction)db.exec('ROLLBACK'); }
    const updated=connection(key);
    assert.equal(updated.method_id,'isolated');
    assert.equal(updated.binding_revision,original.binding_revision);
    assert.equal(updated.credentials_enc,original.credentials_enc);
    const values=decrypt(updated.config_enc);
    assert.equal(values[featureField(pkg.identity,pkg.declaration.optional[1])],undefined);
    assert.doesNotMatch(JSON.stringify(values),/unrelated/);
    await assert.rejects(inspectHost(spec,key));
  }
  const load=(manifest:PluginManifest)=>isolatedInstance({id,manifest,source:target,dir,enabled:true,
    origin:'installed',overridesBuiltin:false,services:[],logs:[],status:'active'});
  const instance=await load(next);
  try {
    const dispatch=localDispatch.get(instance.services![0])!;
    for(const key of ['guest','member']){
      const scope={user:'u2',connection:key,values:decrypt(connection(key).config_enc)};
      const url=new URL('https://isolated.invalid/items');
      const result=await dispatch(url,'GET',undefined,scope);
      assert.deepEqual(await result.json(),key==='guest'?'guest':{matched:true,features:['personal']});
      await assert.rejects(dispatch(url,'PUT',undefined,scope),/Incoming method denied/);
    }
  } finally {await instance.dispose?.();}
  const changed=structuredClone(next);
  const grant=changed.permissions!.required[0];
  if(grant.type!=='network.http')throw Error();
  grant.rules[0].path='/new';
  saveDecision(id,approve(packageAt(changed),'admin',['personal']));
  const replacement=await load(changed);
  try {
    const bound=connectionBindings.get(replacement.services![0])!;
    const values=decrypt(connection('member').config_enc);
    assert.equal(bound({methodId:'isolated',config:values} as any),false);
    const dispatch=localDispatch.get(replacement.services![0])!;
    await assert.rejects(dispatch(new URL('https://isolated.invalid/new'),'GET',undefined,
      {user:'u2',connection:'member',values}),/Review changed permissions/);
  } finally {await replacement.dispose?.();}
});

test('delegated account migration keeps the original key, identity and access level', async () => {
  const { mkdirSync,writeFileSync }=await import('node:fs');
  const { generateKeyPairSync }=await import('node:crypto');
  const { db }=await import('../server/db.ts');
  const { inspectHost }=await import('../server/plugins/migrate-host.ts');
  const { connectionStamp }=await import('../server/plugins/upgrade-settings.ts');
  const { approve,isolatedPackage,saveDecision }=await import('../server/plugins/sandbox/approval.ts');
  const { isolatedInstance }=await import('../server/plugins/sandbox/instance.ts');
  const id='delegation', dir=join(root,'plugins',id);
  mkdirSync(dir,{recursive:true});
  const tokenUrl='https://auth.example.org/token';
  const access=[{scope:'read',readOnly:true},{scope:'edit'}];
  const permissions={version:1,required:[{type:'network.http',rules:[{
    origin:'https://api.example.org',path:'/v1',methods:['GET','POST'],hostApi:{serviceAccount:{tokenUrl,access}}
  }]}]};
  const next={id,name:'Delegation',version:'2.0.0',permissions} as PluginManifest;
  const target={...source,commit:'b'.repeat(40)};
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),"export default ()=>({name:'Delegation'})");
  const pin={id,repo:source.repo,path:source.path,from:source.commit,to:target.commit,methods:['service-account'],permissions};
  run("INSERT INTO users(id,username,created_at) VALUES('delegator','delegator',1)");
  const subject='user@example.org';
  const key={client_email:'app@example.org',private_key:generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'}),token_uri:tokenUrl};
  const get=(cid:string)=>one('SELECT * FROM connections WHERE id=?',cid);
  const levels=['readonly','full','unknown','wrong-issuer','wrong-endpoint'];
  for(const level of levels){
    const credentials=encrypt({key:{...key,token_uri:level==='wrong-endpoint'?'https://other.example.org/token':tokenUrl},
      accessToken:'example-access',expiresAt:Date.now()+3600000});
    run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at)
      VALUES(?,'delegator',?,'service-account',?,?,?,?,?,1,1)`,level,id,level,
      level==='wrong-issuer'?'other':key.client_email+':'+subject,subject,
      encrypt({subject,access:level.startsWith('wrong')?'full':level}),credentials);
  }
  const settings=protectSettings({...before,manifest:{...manifest,id}},{manifest:next,source:target},null,
    levels.map(level=>connectionStamp(get(level))));
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  saveDecision(id,approve(isolatedPackage(dir,next,target),'admin',[]));
  for (const level of levels.slice(2)) await assert.rejects(inspectHost(pin,level));
  const instance=await isolatedInstance({id,manifest:next,source:target,dir,enabled:true,
    origin:'installed',overridesBuiltin:false,services:[],logs:[],status:'active'});
  try {
    for(const level of levels.slice(0,2)){
      const old=get(level);
      const review=await inspectHost(pin,level);
      assert.doesNotMatch(JSON.stringify(review),/PRIVATE KEY|example-access/);
      db.exec('BEGIN IMMEDIATE');
      try {await inspectHost(pin,level,review.review);db.exec('COMMIT');}
      finally {if(db.isTransaction)db.exec('ROLLBACK');}
      const row=get(level);
      assert.equal(row.credentials_enc,old.credentials_enc);
      assert.equal(row.binding_revision,old.binding_revision);
      const method=instance.services![0].authMethods.find(m=>m.id===row.method_id)!;
      const conn={methodId:row.method_id,config:decrypt(row.config_enc),credentials:decrypt(row.credentials_enc),account:{id:row.account_id}};
      const headers=new Headers();
      const use=async (verb:string)=>method.authorize({url:new URL('https://api.example.org/v1/items'),headers,method:verb} as any,conn as any,{force:false} as any);
      await use('GET');
      assert.equal(headers.get('authorization'),'Bearer example-access');
      if(level==='readonly')await assert.rejects(use('POST'),/Read-only/);
      else await use('POST');
    }
  } finally {await instance.dispose?.();}
});

test('offline adapter transition preserves the encrypted session and honors previous write choices', async()=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {db}=await import('../server/db.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,saveDecision,isolatedPackage}=await import('../server/plugins/sandbox/approval.ts');
  const {adapterPolicy}=await import('../server/plugins/sandbox/auth-adapter.ts');
  const id='adapter-example',origin='https://example.org';
  const adapter={base:'/items/',config:['write'],credentials:['session'],headers:['authorization'],
    requests:[{url:origin+'/login',methods:['POST']}],methods:[{id:'direct',name:'Example',fields:[]}]};
  const read={origin,path:'/items/',methods:['GET'],adapterRoute:'prefix',adapter};
  const write={origin,path:'/items/{id}',methods:['PUT'],adapterRoute:'exact'};
  const permissions={version:1,required:[{type:'network.http',rules:[read]},{type:'secrets.read',name:'session'}],
    optional:[{feature:'edit',reason:'Change an item',grants:[{type:'network.http',rules:[write]}]}]};
  const next={id,name:'Example',version:'2.0.0',permissions} as PluginManifest;
  const dir=join(root,'plugins',id);
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'), JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),"throw new Error('Migration must never execute plugin code')");
  const target={...source,commit:'d'.repeat(40)};
  const pkg=isolatedPackage(dir,next,target);
  run("INSERT INTO users(id,username,created_at) VALUES('adapter-user','adapter-test',1)");
  const rows=['read','edit'].map(role=>{
    const ref='example-'+role;
    run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,created_at,updated_at)
      VALUES(?,'adapter-user',?,'direct',?,'subject',?,?,1,1)`,ref,id,ref,encrypt({write:role==='edit'}),encrypt({session:'sample-session'}));
    return one('SELECT * FROM connections WHERE id=?',ref);
  });
  const settings=protectSettings({...before,manifest:{...manifest,id}}, {manifest:next,source:target},null,rows.map(connectionStamp));
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const pin={id,repo:source.repo,path:source.path,from:source.commit,to:target.commit,permissions,
    adapter:{method:'direct',digest:pkg.digest,target:origin,credentials:['session'],config:['write'],
      options:[{feature:'edit',enabledBy:'write'}]}};
  saveDecision(id,approve(pkg,'admin',[]));
  await assert.rejects(inspectHost(pin,rows[1].id));
  saveDecision(id,approve(pkg,'admin',['edit']));
  const policy=adapterPolicy(isolatedPackage(dir,next,target));
  for (const row of rows) {
    for(const change of [{target:'https://other.example.org'},{digest:'9'.repeat(64)},{credentials:['different']}])
      await assert.rejects(inspectHost({...pin,adapter:{...pin.adapter,...change}},row.id));
    const review=await inspectHost(pin,row.id);
    assert.doesNotMatch(JSON.stringify(review),/sample-session/);
    db.exec('BEGIN IMMEDIATE');
    try {
      await inspectHost(pin,row.id,review.review);
      db.exec('COMMIT');
    } finally {if(db.isTransaction)db.exec('ROLLBACK');}
    const current=one('SELECT * FROM connections WHERE id=?',row.id);
    assert.equal(current.credentials_enc,row.credentials_enc);
    assert.equal(current.binding_revision,row.binding_revision);
    assert.equal(current.method_id,policy.methodId('direct'));
    const config=decrypt(current.config_enc);
    policy.checkTarget(config,new URL('/items/1',origin),'GET');
    const edit=()=>policy.checkTarget(config,new URL('/items/1',origin),'PUT');
    if (row.id==='example-edit') edit();
    else assert.throws(edit);
    await assert.rejects(inspectHost(pin,row.id));
  }
});

test('browser migration retains only reviewed cookies for the original account and profile',async()=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {db}=await import('../server/db.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts');
  const id='browser-test',dir=join(root,'plugins',id);
  const target={...source,commit:'d'.repeat(40)};
  const origin='https://one.example.org',template='https://tenant.invalid';
  const permissions={version:1,tenant:true,required:[
    {type:'browser',mode:'interactive',start:template+'/login',complete:'/done',sessionCookie:'first',
      sessionCheck:{path:'/me',cookiePath:'/',extraCookies:['second']}},
    {type:'network.http',rules:[{origin:template,path:'/items',methods:['GET'],incoming:['GET'],handler:'request',shareWith:'reader'}]},
  ]};
  const next={id,name:'Sample',version:'2.0.0',permissions} as PluginManifest;
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),"export default ()=>({name:'Sample'})");
  const pkg=isolatedPackage(dir,next,target);
  const credentials={password:'unused-value',bundle:{origin,format:'sample/v1',user:{id:'person'},cookies:[
    {name:'other',value:'unrelated-value'},{name:'first',value:'first-value'},{name:'second',value:'second-value'}]}};
  run("INSERT INTO users(id,username,created_at) VALUES('u_browser','browser-owner',1)");
  run("INSERT INTO browser_profiles(id,user_id,created_at) VALUES('p_browser','u_browser',1)");
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,browser_profile_id,created_at,updated_at)
    VALUES('c_browser','u_browser',?,'login','example','one.example.org:person',?,?,'p_browser',1,1)`,id,encrypt({origin}),encrypt(credentials));
  const read=()=>one("SELECT * FROM connections WHERE id='c_browser'");
  const original=read();
  const settings=protectSettings({...before,manifest:{...manifest,id}},{manifest:next,source:target},null,[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const pin={id,repo:source.repo,path:source.path,from:source.commit,to:target.commit,permissions,
    browser:{digest:pkg.digest,method:'login',origin,bundle:'bundle',format:'sample/v1'}};
  assert.throws(()=>approve(pkg,'admin',[]));
  saveDecision(id,approve(pkg,'admin',[],[origin,'https://two.example.org']));
  for(const other of [{origin:'https://two.example.org'},{format:'other'},{digest:'1'.repeat(64)}])
    await assert.rejects(inspectHost({...pin,browser:{...pin.browser,...other}},original.id));
  const preview=await inspectHost(pin,original.id);
  assert(!JSON.stringify(preview).includes('-value'));
  db.exec('BEGIN IMMEDIATE');
  try {
    await assert.rejects(inspectHost(pin,original.id,'0'.repeat(64)));
    await inspectHost(pin,original.id,preview.review);
    const row=read(),config=decrypt(row.config_enc),active=decrypt(row.credentials_enc);
    assert.deepEqual(Object.keys(config).sort(),['origin','sourceBinding']);
    assert.equal(active.session.value,'first-value');
    assert.deepEqual(active.session.extra,['second-value']);
    assert.equal(active.session.subject,'person');
    assert(!JSON.stringify(active).match(/unused|unrelated/));
    assert.equal(row.binding_revision,original.binding_revision);
    assert.equal(row.browser_profile_id,original.browser_profile_id);
    assert.deepEqual(decrypt(active.recovery.credentials),credentials);
    assert.deepEqual(decrypt(active.recovery.config),{origin});
    db.exec('COMMIT');
  } finally { if(db.isTransaction)db.exec('ROLLBACK'); }
  await assert.rejects(inspectHost(pin,original.id));
});

for (const form of [false,true]) test('migration requires the approved optional '+(form?'form':'browser')+' method and keeps sharing off',async(t)=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {Secret}=await import('otpauth');
  const {db}=await import('../server/db.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts');
  const {featureField}=await import('../server/plugins/sandbox/permissions.ts');
  const id=form?'sample-form':'sample-browser',dir=join(root,'plugins',id);
  const target={...source,commit:'e'.repeat(40)};
  const origin='https://one.example.org',template='https://tenant.invalid',issuer='https://login.example.org';
  const sessionCheck={path:'/me',cookiePath:'/'},sessionCookie='session';
  const browser={type:'browser',mode:'interactive',start:template+'/start',complete:'/done',sessionCookie,sessionCheck};
  const formLogin={origin:template,issuer,start:'/login',sessionCookie,sessionCheck,verificationField:'guard',
    challenges:['username','password','code'].map(kind=>({kind,path:'/'+kind,fields:[kind]})),
    returns:{fields:['ticket'],service:['/finish']}};
  const permissions={version:1,tenant:true,...(form?{tenantPage:true}:{}),required:[
    {type:'network.http',rules:[{origin:template,path:form?'/__page__':'/catalog',methods:['GET'],incoming:['GET'],handler:'request',shareWith:form?'reader':'viewer'}]},
  ],optional:[
    {feature:'interactive',reason:'Browser',grants:[browser]},
    {feature:'http',reason:'Sign in',grants:[{type:'network.http',rules:[],formLogin}]},
  ]};
  const next={id,name:'Sample',version:'2.0.0',permissions} as PluginManifest;
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),"export default ()=>({name:'Sample'})");
  const pkg=isolatedPackage(dir,next,target);
  const factors={username:'reader',password:'fixture-password',seed:new Secret().base32};
  const credentials={...(form?{factors}:{}),bundle:{origin,format:'sample/v1',user:{id:'person'},cookies:[
    {name:sessionCookie,value:'first-value'},{name:'another',value:'unused-value'}]}};
  const originalConfig=form?{origin,username:factors.username}:{origin};
  run('INSERT INTO users(id,username,created_at) VALUES(?,?,1)',id,id);
  if (!form) run('INSERT INTO browser_profiles(id,user_id,created_at) VALUES(?,?,1)',id,id);
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,browser_profile_id,created_at,updated_at)
    VALUES(?,?,?,'login','example','one.example.org:person',?,?,?,1,1)`,id,id,id,encrypt(originalConfig),encrypt(credentials),form?null:id);
  const read=()=>one('SELECT * FROM connections WHERE id=?',id);
  const original=read();
  const settings=protectSettings({...before,manifest:{...manifest,id}},{manifest:next,source:target},null,[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const feature=form?'http':'interactive';
  const session={digest:pkg.digest,method:'login',origin,bundle:'bundle',format:'sample/v1',feature};
  const transition={id,repo:source.repo,path:source.path,from:source.commit,to:target.commit,permissions};
  const options={...session,issuer,login:'factors',setupKey:'seed'};
  const pin=form?{...transition,form:options}:{...transition,browser:session};
  saveDecision(id,approve(pkg,'admin',[form?'interactive':'http'],[form?origin+'/catalog':origin]));
  await assert.rejects(inspectHost(pin,id));
  saveDecision(id,approve(pkg,'admin',[feature],[form?origin+'/catalog':origin]));
  if (form) for(const other of [{issuer:'https://another.example.org'},{origin:'https://elsewhere.example.org'},{setupKey:'absent'}])
    await assert.rejects(inspectHost({...transition,form:{...options,...other}},id));
  const preview=await inspectHost(pin,id);
  assert(!JSON.stringify(preview).includes(factors.seed));
  assert(!JSON.stringify(preview).includes(factors.password));
  assert(!JSON.stringify(preview).includes('first-value'));
  db.exec('BEGIN IMMEDIATE');
  try {
    await inspectHost(pin,id,preview.review);
    const row=read(),config=decrypt(row.config_enc),active=decrypt(row.credentials_enc);
    const key=featureField(pkg.identity,pkg.declaration.optional.find(o=>o.feature===feature)!);
    assert.equal(config[key],true);
    assert(!Object.keys(config).some(k=>k.startsWith('share_') || k.startsWith('renew')));
    assert(!JSON.stringify(config).includes(factors.seed));
    assert.equal(active.session.value,'first-value');
    assert.equal(active.session.subject,'person');
    assert(!JSON.stringify(active).includes('unused-value'));
    assert.equal(row.binding_revision,original.binding_revision);
    assert.equal(row.browser_profile_id,original.browser_profile_id);
    assert.equal(row.account_id,original.account_id);
    assert.equal(row.method_id.startsWith(form?'form-':'login-'),true);
    assert.deepEqual(active.login,form?{username:factors.username,password:factors.password,setupKey:factors.seed}:undefined);
    assert.deepEqual(decrypt(active.recovery.credentials),credentials);
    assert.deepEqual(decrypt(active.recovery.config),originalConfig);
    db.exec('COMMIT');
  } finally { if(db.isTransaction)db.exec('ROLLBACK'); }
  await assert.rejects(inspectHost(pin,id));
  await t.test('linked migration pins the owner, source, account and '+(form?'page':'origin'),()=>checkLinked(form));
});

test('operation migration verifies the scoped snapshot and resumes after an interrupted commit',async()=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {db}=await import('../server/db.ts');
  const {sha256}=await import('../server/crypto.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts');
  const {storageFor}=await import('../server/plugins/sandbox/storage.ts');
  const id='sample-records',dir=join(root,'plugins',id),origin='https://service.example.invalid';
  const target={...source,commit:'d'.repeat(40)};
  const login={type:'browser',mode:'interactive',start:origin+'/login',complete:'/done',operation:{
    page:'/dashboard',cookies:['sid'],localStorage:['selection'],subject:['viewer.id'],
    identity:{path:'/members/{subject}',id:'user.id',label:['user.label']},headers:[],
  }};
  const read={origin,path:'/items',methods:['GET'],incoming:['GET'],handler:'request',viaBrowser:{}};
  const permissions={version:1,required:[login,{type:'storage'},{type:'network.http',rules:[read]}]};
  const next={id,name:'Sample',version:'2.0.0',permissions} as PluginManifest;
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),"export default ()=>({name:'Sample'})");
  const pkg=isolatedPackage(dir,next,target);
  const credentials={origin,section:'dashboard',owner:'person',folder:'original',state:{
    cookies:[{name:'sid',domain:'service.example.invalid',path:'/',secure:true,expires:-1,value:'private-cookie'},
      {name:'other',value:'unused'}],
    origins:[{origin,localStorage:[{name:'selection',value:'choice'},{name:'other',value:'unused'}]}],
  }};
  run("INSERT INTO users(id,username,created_at) VALUES('u_records','records-owner',1)");
  run("INSERT INTO browser_profiles(id,user_id,created_at) VALUES('p_records','u_records',1)");
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,browser_profile_id,created_at,updated_at)
    VALUES('c_records','u_records',?,'login','records','person',?,?,'p_records',1,1)`,id,encrypt({}),encrypt(credentials));
  const row=()=>one("SELECT * FROM connections WHERE id='c_records'");
  const original=row(),stamp=connectionStamp(original);
  const settings=protectSettings({...before,manifest:{...manifest,id}},{manifest:next,source:target},null,[stamp]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  saveDecision(id,approve(pkg,'admin',[]));
  const transition=(scope:string,value:string)=>{
    const data=encrypt({stamp,digest:pkg.digest,scope,origin,subject:'person',page:'/dashboard',
      commands:[{op:'set',key:'pending',value}]});
    const snapshot=sha256(data);
    writeFileSync(join(root,'isolated-private','transition-'+snapshot),data);
    return {id,repo:source.repo,path:source.path,from:source.commit,to:target.commit,permissions,
      operation:{digest:pkg.digest,method:'login',origin,pageField:'section',scopeField:'folder',subjectField:'owner',snapshot}};
  };
  await assert.rejects(inspectHost(transition('other','secret-record'),original.id));
  const pin=transition('original','secret-record');
  const apply=async(spec:typeof pin,commit:boolean)=>{
    const preview=await inspectHost(spec,original.id);
    assert.doesNotMatch(JSON.stringify(preview),/private-cookie|secret-record|choice/);
    db.exec('BEGIN IMMEDIATE');
    try {
      await inspectHost(spec,original.id,preview.review);
      if(commit)db.exec('COMMIT');
    } finally { if(db.isTransaction)db.exec('ROLLBACK'); }
  };
  await apply(pin,false);
  assert.equal(row().method_id,'login');
  await assert.rejects(apply(transition('original','changed'),true));
  assert.equal(row().credentials_enc,original.credentials_enc);
  await apply(pin,true);
  const saved=row(),active=decrypt(saved.credentials_enc);
  assert.equal(saved.binding_revision,original.binding_revision);
  assert.equal(saved.browser_profile_id,original.browser_profile_id);
  assert.equal(saved.account_id,'service.example.invalid:person');
  assert.equal(active.session.operation.cookies[0].value,'private-cookie');
  assert.deepEqual(active.session.operation.local,[['selection','choice']]);
  assert(!JSON.stringify(active.session).includes('unused'));
  assert.equal(storageFor(root,pkg.identity,original.user_id,original.id)({type:'storage',area:'persistent',op:'get',key:'pending'}),'secret-record');
});

async function checkLinked(form:boolean){
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {db}=await import('../server/db.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts');
  const {bindTenant}=await import('../server/plugins/sandbox/permissions.ts');
  const {shareField}=await import('../server/plugins/sandbox/session-link.ts');
  const provider=form?'sample-form':'sample-browser',id=form?'reader':'viewer',dir=join(root,'plugins',id);
  const target={...source,path:'plugins/'+id,commit:'e'.repeat(40)};
  const origin='https://one.example.org',pagePath=form?'/catalog':undefined;
  const permissions={version:1,tenant:true,...(form?{tenantPage:true}:{}),required:[
    {type:'network.http',rules:[{origin:'https://tenant.invalid',path:form?'/__page__':'/catalog',methods:['GET'],
      incoming:['GET'],handler:'request',sessionFrom:provider}]},
  ],optional:[]};
  const next={id,name:'Reader',version:'2.0.0',permissions,dependencies:[provider],dependencyVersions:{[provider]:'^2.0.0'}} as PluginManifest;
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),"export default ()=>({name:'Reader'})");
  const pkg=isolatedPackage(dir,next,target);
  saveDecision(id,approve(pkg,'admin',[],[origin+(pagePath??'')]));
  const read=(key:string)=>one('SELECT * FROM connections WHERE id=?',key);
  const parent=read(provider);
  const config={access:'read',pagePath,ref:provider};
  const credentials={format:'sample/v1',origin,user:{id:'person'},cookies:[{name:'session',value:'old-value'}]};
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,created_at,updated_at)
    VALUES(?,?,?,'reference','reader','one.example.org:person',?,?,1,1)`,id,provider,id,encrypt(config),encrypt(credentials));
  const original=read(id);
  const settings=protectSettings({source:{...source,path:target.path},manifest:{...manifest,id}},{manifest:next,source:target},null,[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const authDir=join(root,'plugins',provider);
  const {readFileSync}=await import('node:fs');
  const auth=isolatedPackage(authDir,JSON.parse(readFileSync(join(authDir,'plugin.json'),'utf8')),source);
  const linked={digest:pkg.digest,method:'reference',origin,pagePath,format:credentials.format,provider,
    providerDigest:auth.digest,providerPath:source.path,reference:'ref',access:'read',features:[]};
  const pin={id,repo:source.repo,path:target.path,from:source.commit,to:target.commit,permissions,linked};
  await assert.rejects(inspectHost(pin,id));
  const [http]=bindTenant(auth.declaration.required,origin,pagePath);
  assert(http.type==='network.http');
  const share=shareField(http.rules[0]);
  run('UPDATE connections SET config_enc=? WHERE id=?',encrypt({...decrypt(parent.config_enc) as Record<string,unknown>,[share]:true}),provider);
  for(const other of [{providerPath:'plugins/other'},{access:'edit'},{features:['edit']},{pagePath:'/other'},{pagePath:form?undefined:'/catalog'},{providerDigest:'b'.repeat(64)}])
    await assert.rejects(inspectHost({...pin,linked:{...linked,...other}},id));
  const preview=await inspectHost(pin,id);
  assert(!JSON.stringify(preview).includes('old-value'));
  db.exec('BEGIN IMMEDIATE');
  try {
    run("INSERT INTO users(id,username,created_at) VALUES('other-user','other-user',1)");
    run('UPDATE connections SET user_id=? WHERE id=?','other-user',provider);
    await assert.rejects(inspectHost(pin,id));
    run('UPDATE connections SET user_id=?, account_id=? WHERE id=?',provider,'one.example.org:someone',provider);
    await assert.rejects(inspectHost(pin,id));
    run('UPDATE connections SET account_id=?,binding_revision=? WHERE id=?',parent.account_id,'changed',provider);
    await assert.rejects(inspectHost(pin,id,preview.review));
    run('UPDATE connections SET binding_revision=? WHERE id=?',parent.binding_revision,provider);
    await inspectHost(pin,id,preview.review);
    const row=read(id),values=decrypt(row.config_enc),session=decrypt(row.credentials_enc);
    assert.deepEqual(Object.keys(session),['recovery']);
    assert.deepEqual(decrypt(session.recovery.credentials),credentials);
    assert.equal(values.browserConnection,provider);
    assert.equal(values.browserRevision,parent.binding_revision);
    assert.equal(row.binding_revision,original.binding_revision);
    assert.equal(row.account_id,original.account_id);
  } finally {db.exec('ROLLBACK');}
}

test('fixed commands require exact per-user host decisions at migration and each invocation',async t=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {db}=await import('../server/db.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts');
  const {isolatedInstance,localDispatch}=await import('../server/plugins/sandbox/instance.ts');
  const {permissionSchema}=await import('../server/plugins/sandbox/permissions.ts');
  const {sha256}=await import('../server/crypto.ts');
  const id='fixed-test',dir=join(root,'plugins',id);
  const target={...source,commit:'e'.repeat(40)};
  const program={type:'program',name:'local',actions:['run'],repository:'owner/example',fixedCommand:true};
  const permissions={version:1,required:[program],optional:[]};
  for (const required of [[{...program,background:true}],[program,{type:'network.connect'}]])
    assert(!permissionSchema.safeParse({...permissions,required}).success);
  const next={id,name:'Sample',version:'2.0.0',permissions} as PluginManifest;
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),"export default (_,args)=>{if(args.action!=='describe')throw Error('unexpected');return {name:'Sample'}}");
  const pkg=isolatedPackage(dir,next,target);
  saveDecision(id,approve(pkg,'admin',[]));
  const command=process.platform==='win32'?'echo confirmed':'printf confirmed';
  const user='u_fixed';
  run('INSERT INTO users(id,username,created_at) VALUES(?,?,1)',user,user);
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,config_enc,credentials_enc,created_at,updated_at)
    VALUES(?,?,?,'launch','example',?,?,1,1)`,id,user,id,encrypt({}),encrypt({command}));
  const read=()=>one('SELECT * FROM connections WHERE id=?',id);
  const original=read();
  const settings=protectSettings({...before,manifest:{...manifest,id,settings:[{key:'enabled',label:'Enabled',type:'boolean'}]}},
    {manifest:next,source:target},encrypt({enabled:true}),[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const fixedCommand={digest:pkg.digest,method:'launch',enabledBy:'enabled',field:'command',sha256:sha256(command)};
  const pin={id,repo:source.repo,path:source.path,from:source.commit,to:target.commit,permissions,fixedCommand};
  await assert.rejects(inspectHost(pin,id));
  const policy=join(root,'isolated-private');
  mkdirSync(policy,{recursive:true});
  const allow=(text:string)=>writeFileSync(join(policy,'plugin-resources.json'),JSON.stringify({commands:[
    {plugin:id,user,name:program.name,repository:program.repository,source:source.repo+'/'+source.path,
      sha256:sha256(text),allowUnrestrictedProcess:true},
  ]}));
  allow(command);
  const preview=await inspectHost(pin,id);
  assert(!JSON.stringify(preview).includes('confirmed'));
  db.exec('BEGIN IMMEDIATE');
  try {
    await inspectHost(pin,id,preview.review);
    db.exec('COMMIT');
  } finally {if(db.isTransaction)db.exec('ROLLBACK');}
  const row=read(),saved=decrypt(row.credentials_enc);
  assert.equal(row.binding_revision,original.binding_revision);
  assert.equal(saved.recovery.credentials,original.credentials_enc);
  const instance=await isolatedInstance({id,manifest:next,source:target,dir,enabled:true,
    origin:'installed',overridesBuiltin:false,services:[],logs:[],status:'active'});
  t.after(()=>instance.dispose?.());
  const service=instance.services![0],method=service.authMethods[0];
  assert.equal(row.method_id,method.id);
  assert.equal(method.fields?.[0].type,'secret');
  const dispatch=localDispatch.get(service)!;
  const invoke=(owner=user,session=saved.session)=>dispatch(new URL('https://isolated.invalid/ignored?input=ignored'),
    'POST',undefined,{connection:id,user:owner,session,body:'ignored'});
  await assert.rejects(invoke('other'));
  await assert.rejects(invoke(user,{...saved.session,command:command+'x'}));
  const response=await invoke();
  assert.equal((await response.text()).trim(),'confirmed');
  assert.equal(response.headers.get('x-shell-exit-code'),'0');
  allow(command+' ');
  await assert.rejects(invoke());
  if(process.platform!=='win32'){
    const wait='sleep 15';
    allow(wait);
    const pending=invoke(user,{...saved.session,command:wait});
    allow(command);
    await assert.rejects(pending);
  }
});

test('local program upgrade keeps the owner and ledger, requires complete package integrity and disables writes',async t=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {db}=await import('../server/db.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts');
  const {isolatedInstance,localDispatch}=await import('../server/plugins/sandbox/instance.ts');
  const {bridgeDigest,bridgeOwners}=await import('../server/plugins/sandbox/program-bridge.ts');
  const {permissionSchema}=await import('../server/plugins/sandbox/permissions.ts');
  const id='bridge-test',dir=join(root,'plugins',id);
  const target={...source,commit:'e'.repeat(40)};
  const program={type:'program',name:'local',actions:['read'],repository:'owner/example',bridge:{}};
  const write={...program,actions:['write']};
  const permissions={version:1,required:[program],optional:[{feature:'edit',reason:'Change records',grants:[write]}]};
  for(const other of [{fixedCommand:true},{workflow:{base:'/demo'}},{background:true},{actions:['send']}])
    assert(!permissionSchema.safeParse({...permissions,required:[{...program,...other}]}).success);
  const next={id,name:'Sample',version:'2.0.0',permissions} as PluginManifest;
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),"export default (_,args)=>{if(args.action!=='describe')throw Error('unexpected');return {name:'Sample'}}");
  const pkg=isolatedPackage(dir,next,target);
  saveDecision(id,approve(pkg,'admin',['edit']));
  const user='u_bridge';
  run('INSERT INTO users(id,username,created_at) VALUES(?,?,1)',user,user);
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,created_at,updated_at)
    VALUES(?,?,?,'desktop','example','one',?,?,1,1)`,id,user,id,encrypt({}),encrypt({token:'a'.repeat(43)}));
  const read=()=>one('SELECT * FROM connections WHERE id=?',id);
  const original=read();
  const settings=protectSettings({...before,manifest:{...manifest,id}},{manifest:next,source:target},null,[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const {realpathSync}=await import('node:fs');
  const folder=join(realpathSync(root),'bridge');
  mkdirSync(folder);
  writeFileSync(join(folder,'support.mjs'),"export const value='fixture'");
  writeFileSync(join(folder,'entry.mjs'),`
    import {value} from './support.mjs'
    import {readFileSync} from 'node:fs'
    const request=JSON.parse(readFileSync(0,'utf8'))
    const body=request.operation==='connect'?{scope:{local:true},account:{id:'one',label:'One'}}:
      {value,actions:request.actions,scope:request.scope}
    process.stdout.write(JSON.stringify({status:200,body}))
  `);
  const hash=bridgeDigest(folder);
  const bridge={digest:pkg.digest,method:'desktop',localId:'one',sha256:hash};
  const pin={id,repo:source.repo,path:source.path,from:source.commit,to:target.commit,permissions,bridge};
  const policy=join(root,'isolated-private');
  mkdirSync(policy,{recursive:true});
  const allow=(actions:string[])=>writeFileSync(join(policy,'plugin-resources.json'),JSON.stringify({bridges:[
    {plugin:id,user,name:program.name,repository:program.repository,source:source.repo+'/'+source.path,
      directory:folder,sha256:hash,actions,allowUnrestrictedProcess:true},
  ]}));
  allow(['write']);
  await assert.rejects(inspectHost(pin,id));
  allow(['read']);
  await assert.rejects(inspectHost({...pin,bridge:{...bridge,localId:'other'}},id));
  const preview=await inspectHost(pin,id);
  db.exec('BEGIN IMMEDIATE');
  try {
    await inspectHost(pin,id,preview.review);
    db.exec('COMMIT');
  } finally {if(db.isTransaction)db.exec('ROLLBACK');}
  const row=read(),saved=decrypt(row.credentials_enc);
  assert.equal(row.binding_revision,original.binding_revision);
  assert.equal(saved.recovery.credentials,original.credentials_enc);
  const instance=await isolatedInstance({id,manifest:next,source:target,dir,enabled:true,
    origin:'installed',overridesBuiltin:false,services:[],logs:[],status:'active'});
  t.after(()=>instance.dispose?.());
  const service=instance.services![0],method=service.authMethods[0];
  assert.equal(row.method_id,method.id);
  const dispatch=localDispatch.get(service)!;
  const invoke=(verb='GET',owner=user,values=decrypt(row.config_enc))=>dispatch(new URL('https://isolated.invalid/items'),
    verb,undefined,{connection:id,user:owner,session:saved.session,values});
  await assert.rejects(invoke('GET','other'));
  await assert.rejects(invoke('POST'));
  assert.deepEqual(await (await invoke()).json(),{value:'fixture',scope:{local:true},actions:['read']});
  const args={config:{[method.fields![0].key]:true},callbackUrl:'',state:'test'};
  await assert.rejects(Promise.resolve(method.connect(args)));
  bridgeOwners.set(args,user);
  await assert.rejects(Promise.resolve(method.connect(args)));
  allow(['read','write']);
  const result=await method.connect(args);
  assert('credentials' in result);
  await assert.rejects(invoke('POST'));
  assert.equal((await invoke('POST',user,args.config)).status,200);
  writeFileSync(join(folder,'support.mjs'),"export const value='different'");
  await assert.rejects(invoke());
});

test('fixed OAuth upgrades require an unchanged application, exact grants and the original source',async()=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {db}=await import('../server/db.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts');
  const {hostFields}=await import('../server/plugins/sandbox/host-api.ts');
  const id='records',dir=join(root,'plugins',id);
  const target={...source,path:'plugins/records',commit:'e'.repeat(40)};
  const signIn={authorizeUrl:'https://login.example.org/auth',tokenUrl:'https://login.example.org/token',
    confidential:true,scopes:['identity'],access:[{scope:'read',readOnly:true},{scope:'write'}]};
  const permissions={version:1,required:[{type:'network.http',rules:[{
    origin:'https://api.example.org',path:'/records',methods:['GET','POST'],hostApi:{identityPath:'/records/me',signIn},
  }]}]};
  const next={id,name:'Records',version:'2.0.0',permissions} as PluginManifest;
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),'throw Error()');
  const pkg=isolatedPackage(dir,next,target);
  saveDecision(id,approve(pkg,'admin',[]));
  const app={id:'identity',path:source.path,commit:source.commit};
  const credentials=encrypt({accessToken:'fixture-token',refreshToken:'fixture-refresh',scope:'identity read'});
  run("INSERT INTO users(id,username,created_at) VALUES('reader-id','reader-id',1)");
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,config_enc,credentials_enc,created_at,updated_at)
    VALUES('fixed','reader-id',?,'oauth','records','person',?,?,1,1)`,id,encrypt({access:'view'}),credentials);
  const read=()=>one("SELECT * FROM connections WHERE id='fixed'");
  const original=read();
  const settings=protectSettings({source:{...source,path:target.path},manifest:{...manifest,id}},
    {manifest:next,source:target},null,[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const client={clientId:'client',clientSecret:'fixture-secret'};
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',app.id,JSON.stringify(source),encrypt(client));
  const fixedAccess={access:'view',scope:'read',digest:pkg.digest,retained:['identity','read'],application:app};
  const pin={id,repo:source.repo,path:target.path,from:source.commit,to:target.commit,permissions,fixedAccess};
  for(const other of [{access:'edit'},{retained:['identity']},{scope:'write'},{application:'personal'},
    {application:{...app,path:'elsewhere'}},{application:{...app,commit:target.commit}}])
    await assert.rejects(inspectHost({...pin,fixedAccess:{...fixedAccess,...other}},'fixed'));
  db.exec('BEGIN IMMEDIATE');
  try {
    const successor={...source,commit:target.commit};
    const old={...manifest,id:app.id,settings:[{key:'clientId',label:'ID'},{key:'clientSecret',label:'Secret',type:'secret' as const}]};
    const retired=protectSettings({manifest:old,source},{manifest:{...next,id:app.id},source:successor},encrypt(client));
    run('UPDATE plugins SET source=?,settings_enc=? WHERE id=?',JSON.stringify(successor),retired,app.id);
    await assert.rejects(inspectHost(pin,'fixed'));
    const archived={...app,archivedBy:successor.commit};
    const use=(application:typeof archived)=>({...pin,fixedAccess:{...fixedAccess,application}});
    for(const change of [{commit:'c'.repeat(40)},{archivedBy:source.commit},{path:'other'}])
      await assert.rejects(inspectHost(use({...archived,...change}),'fixed'));
    const review=await inspectHost(use(archived),'fixed');
    assert(!JSON.stringify(review).includes('fixture-'));
    await inspectHost(use(archived),'fixed',review.review);
    const fields=hostFields({id,source:target,manifest:next});
    const stored=decrypt(one('SELECT settings_enc FROM plugins WHERE id=?',id).settings_enc);
    assert.deepEqual(fields.map(f=>stored[f.key]),[client.clientId,client.clientSecret]);
  } finally {db.exec('ROLLBACK');}
  const preview=await inspectHost(pin,'fixed');
  assert(!JSON.stringify(preview).includes('fixture-'));
  db.exec('BEGIN IMMEDIATE');
  try {
    run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt({...client,clientSecret:'changed'}),app.id);
    await assert.rejects(inspectHost(pin,'fixed',preview.review));
  } finally {db.exec('ROLLBACK');}
  db.exec('BEGIN IMMEDIATE');
  try {
    await inspectHost(pin,'fixed',preview.review);
    const migrated=read();
    assert.match(migrated.method_id,/^oauth-0-/);
    assert.equal(migrated.credentials_enc,credentials);
    assert.equal(migrated.binding_revision,original.binding_revision);
    assert.deepEqual(decrypt(migrated.config_enc),{retainedScopes:fixedAccess.retained});
    const fields=hostFields({id,source:target,manifest:next});
    const installed=decrypt(one('SELECT settings_enc FROM plugins WHERE id=?',id).settings_enc);
    assert.deepEqual(fields.map(f=>installed[f.key]),[client.clientId,client.clientSecret]);
  } finally {db.exec('ROLLBACK');}
});

test('shared fixed access checks the original binding and renews only through the approved host',async()=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const {db}=await import('../server/db.ts');
  const {sha256}=await import('../server/crypto.ts');
  const {inspectHost}=await import('../server/plugins/migrate-host.ts');
  const {connectionStamp}=await import('../server/plugins/upgrade-settings.ts');
  const {approve,isolatedPackage,saveDecision}=await import('../server/plugins/sandbox/approval.ts');
  const {hostService}=await import('../server/plugins/sandbox/host-api.ts');
  const {plugins}=await import('../server/plugins/manager.ts');
  const {localDispatch}=await import('../server/plugins/sandbox/instance.ts');
  const {loadConnection,toView}=await import('../server/connections.ts');
  const {execute}=await import('../server/proxy.ts');
  const id='library',dir=join(root,'plugins',id);
  const target={...source,path:'plugins/library',commit:'b'.repeat(40)};
  const origin='https://api.example.org';
  const signIn={authorizeUrl:'https://login.example.org/auth',tokenUrl:'https://login.example.org/token',
    confidential:true,scopes:['identity'],access:[{scope:'read',readOnly:true},{scope:'write'}]};
  const permissions={version:1,required:[{type:'network.http',rules:[{
    origin,path:'/books',methods:['GET','POST'],hostApi:{identityPath:'/books/me',signIn},
  }]}]};
  const next={id,name:'Library',version:'2.0.0',permissions} as PluginManifest;
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'plugin.json'),JSON.stringify(next));
  writeFileSync(join(dir,'index.ts'),'throw Error()');
  const pkg=isolatedPackage(dir,next,target);
  saveDecision(id,approve(pkg,'admin',[]));
  const client={clientId:'client',clientSecret:'fixture-secret'};
  const context=JSON.stringify([signIn.tokenUrl,client.clientId,'post','delegated-user',null]);
  const retained=['identity','read','other'];
  const credentials=encrypt({accessToken:'fixture-token',refreshToken:'fixture-refresh',scope:retained.join(' '),expiresAt:1});
  const user={id:'viewer',username:'viewer',role:'user' as const,disabled:false,hasPassword:false,createdAt:1};
  run("INSERT INTO users(id,username,created_at) VALUES('viewer','viewer',1)");
  const shared={id:'cred_one',service:'other',baseUrl:origin,hosts:['api.example.org','old.example.org'],
    scopes:['identity','read'],path:'/books',methods:['GET'],readOnly:true};
  const binding={context,baseUrl:origin,hosts:shared.hosts,scopes:shared.scopes};
  run(`INSERT INTO credentials(id,user_id,name,service_id,method_id,format,kind,context_enc,config_keys,config_enc,
    credentials_enc,account_id,account_label,created_at,updated_at) VALUES('cred_one','viewer','shared','other','oauth',
    'oauth2/bearer/v1','oauth',?,'["clientId","clientSecret"]',?,?,'person','Person',1,1)`,encrypt(context),encrypt(client),credentials);
  run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credential_id,
    credential_binding_enc,created_at,updated_at) VALUES('linked','viewer',?,'oauth','books','person','Person',?,'cred_one',?,1,1)`,
    id,encrypt({access:'view'}),encrypt(binding));
  const read=()=>one("SELECT * FROM connections WHERE id='linked'");
  const grant=()=>one("SELECT * FROM credentials WHERE id='cred_one'");
  const original=read(),originalGrant=grant();
  const settings=protectSettings({source:{...source,path:target.path},manifest:{...manifest,id}},
    {manifest:next,source:target},null,[connectionStamp(original)]);
  run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(target),settings);
  const fixedAccess={access:'view',scope:'read',digest:pkg.digest,retained,application:'personal',shared};
  const pin={id,repo:source.repo,path:target.path,from:source.commit,to:target.commit,permissions,fixedAccess};
  for (const change of [{id:'different'},{service:id},{baseUrl:origin+'/other'},{scopes:['identity']},
    {hosts:['api.example.org']},{path:'/books/shelf'},{methods:['POST']}])
    await assert.rejects(inspectHost({...pin,fixedAccess:{...fixedAccess,shared:{...shared,...change}}},'linked'));
  const preview=await inspectHost(pin,'linked');
  assert(!JSON.stringify(preview).includes('fixture-'));
  for(const [field,value] of [['context_enc',encrypt('other')],['account_id','another'],['status','revoked'],
    ['credentials_enc',encrypt({accessToken:'fixture-token',scope:'identity read'})],['config_enc',encrypt({...client,clientId:'other'})]]) {
    db.exec('BEGIN IMMEDIATE');
    try {
      run("UPDATE credentials SET "+field+"=? WHERE id='cred_one'",value);
      await assert.rejects(inspectHost(pin,'linked'));
    } finally {db.exec('ROLLBACK');}
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    run("UPDATE credentials SET version=version+1 WHERE id='cred_one'");
    await assert.rejects(inspectHost(pin,'linked',preview.review));
  } finally {db.exec('ROLLBACK');}
  db.exec('BEGIN IMMEDIATE');
  try {
    await inspectHost(pin,'linked',preview.review);
    const migrated=read();
    for(const key of ['credential_id','account_id','binding_revision','credentials_enc']) assert.equal(migrated[key],original[key]);
    assert.deepEqual(grant(),originalGrant);
    assert.deepEqual(decrypt(migrated.credential_binding_enc),{...binding,baseUrl:origin+'/books',hosts:['api.example.org']});
    const permission=pkg.declaration.required[0];
    assert(permission.type==='network.http');
    let renewals=0,calls=0,expanded=false;
    const {service,dispatch}=await hostService(id,next.name,permission.rules[0],sha256(pkg.identity),
      new AbortController().signal,undefined,undefined,async(_,url,_signal,method,body,_cookies,_values,_stream,_upload,_before,h)=>{
        if(url===signIn.tokenUrl) {
          renewals++;
          assert.equal(method,'POST');
          assert(body instanceof URLSearchParams);
          assert.equal(body.get('client_secret'),client.clientSecret);
          assert.equal(body.get('refresh_token'),'fixture-refresh');
          return Response.json({access_token:'renewed',refresh_token:'rotated',scope:retained.join(' ')+(expanded?' write':''),expires_in:3600});
        }
        calls++;
        assert.equal(url,origin+'/books/one');
        assert.equal(h?.authorization,'Bearer renewed');
        return Response.json({ok:true});
      });
    localDispatch.set(service,dispatch);
    plugins.services.set(id,{service,pluginId:id});
    assert(!JSON.stringify(toView(migrated)).includes('fixture-'));
    const loaded=loadConnection(user.id,'linked');
    assert.equal(loaded.method.token,undefined);
    const hidden=service.authMethods.find(m=>m.id===migrated.method_id);
    assert(hidden?.hidden && hidden.token);
    await assert.rejects(async()=>hidden.token!(loaded.conn,{}));
    await assert.rejects(async()=>hidden.connect({config:loaded.conn.config,callbackUrl:'',state:'test'}));
    const proxy=(url:string,method='GET')=>execute(user,'linked',{method,url});
    await assert.rejects(proxy('one','POST'));
    await assert.rejects(proxy('one?_method=DELETE'));
    await assert.rejects(proxy(origin+'/elsewhere'));
    await assert.rejects(proxy('https://old.example.org/books/one'));
    assert.equal(renewals,0);
    expanded=true;
    await assert.rejects(proxy('one'));
    assert.equal(calls,0);
    assert.deepEqual(grant(),originalGrant);
    expanded=false;
    for(let i=0;i<2;i++) assert.deepEqual(await (await proxy('one')).response.json(),{ok:true});
    assert.equal(calls,2);
    assert.equal(renewals,2);
    assert.equal(decrypt(grant().credentials_enc).refreshToken,'rotated');
    assert.equal(grant().version,originalGrant.version+1);
    assert.equal(read().credentials_enc,null);
    run("UPDATE credentials SET service_id='different' WHERE id='cred_one'");
    await assert.rejects(proxy('one'));
    assert.equal(calls,2);
  } finally {plugins.services.delete(id);db.exec('ROLLBACK');}
});
