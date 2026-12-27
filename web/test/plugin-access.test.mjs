import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { resolve } from 'node:path';

test('review renders distinct browser, program, API and unrestricted warnings', async t => {
  const vite = await createServer({
    root: resolve(import.meta.dirname, '..'), configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { GrantList, UnrestrictedNotice } = await vite.ssrLoadModule('/src/components/PluginChanges.tsx');
  const render = grant => renderToStaticMarkup(createElement(GrantList, { grants: [grant] }));
  const site = renderToStaticMarkup(createElement(GrantList, {site:{domain:'example.org',page:'/catalog'},grants:[
    {type:'network.http',rules:[{origin:'https://tenant.invalid',methods:['GET'],query:[],path:'/__page__'}]},
  ]}));
  assert.ok(site.includes('https://*.example.org/catalog'));
  assert.doesNotMatch(site,/tenant\.invalid|__page__/);
  const managed = render({type:'network.http',rules:[{origin:'https://records.example.org',path:'/',query:[],methods:['GET'],
    hostApi:{profiles:{domain:'example.org',serviceAccounts:true},identityPath:'/subject',signIn:{
      authorizeUrl:'https://auth.example.org/authorize',tokenUrl:'https://auth.example.org/token',scopes:['identity']}}}]});
  for (const phrase of ['Administrator-approved API profiles','*.example.org','No profiles means no access','private key','Required OAuth scopes'])
    assert.ok(managed.includes(phrase),phrase);
  const browser = render({ type: 'browser', mode: 'interactive', start: 'https://login.example.org/' });
  assert.match(browser, /Redirects and page resources.*local network.*localhost/);
  assert.doesNotMatch(browser, /server account/);
  const operation = render({ type:'browser', mode:'interactive', start:'https://example.invalid/login',
    operation:{ projection:{name:'example',query:{record:'{id}'},sha256:'b'.repeat(64),assets:[{path:'/asset.js',sha256:'c'.repeat(64)}]},page:'/dashboard', cookies:['sid'], localStorage:['selection'], subject:['viewer.id'],
      identity:{path:'/members/{subject}',id:'member.id',label:['member.name']},
      headers:[{name:'x-check',fields:['request.check']}] } });
  for (const phrase of ['Read form example','separate page script','/asset.js','temporary browser','/dashboard','sid','selection','viewer.id','/members/{subject}','x-check','request.check'])
    assert.ok(operation.includes(phrase),phrase);
  const route=render({type:'network.http',rules:[{origin:'https://example.invalid',path:'/change',
    incoming:['POST'],handler:'request',methods:['PATCH'],query:[],viaBrowser:{incomingPath:'/commit/{uuid}'}}]});
  assert.match(route,/temporary browser session only for .commit.\{uuid\}/);
  const lookup=render({type:'browser',mode:'interactive',start:'https://example.invalid/login',
    sessionQuery:{cookies:['sid'],path:'/find',probe:{mode:'find'},result:'entries'}});
  for (const phrase of ['sid','/find','mode','entries','without establishing account identity'])
    assert.ok(lookup.includes(phrase),phrase);
  const fields=render({type:'network.http',rules:[{origin:'https://example.invalid',path:'/find',
    incoming:['GET'],handler:'request',methods:['POST'],query:[],queryBody:{mode:'find',term:{text:64}}}]});
  for (const phrase of ['lookup fields','mode','term','64']) assert.ok(fields.includes(phrase),phrase);
  const program = render({ type: 'program', name: 'sample', repository: 'example/tool', actions: ['inspect'] });
  for (const phrase of ['example/tool', 'inspect', 'server account', 'Separate host approval', 'after revocation'])
    assert.ok(program.includes(phrase));
  const fixed=render({type:'program',name:'sample',repository:'example/tool',fixedCommand:true,actions:['run']});
  assert.ok(fixed.includes('exact command') && fixed.includes('server account'));
  const gateway=render({type:'program',name:'sample',repository:'example/tool',bridge:{gateway:{read:['/read'],write:['/edit']}},actions:['read']});
  for (const phrase of ['Share profile keys','POST /read','administrator']) assert.ok(gateway.includes(phrase),phrase);
  assert(!gateway.includes('/edit'));
  const bridge=render({type:'program',name:'sample',repository:'example/tool',bridge:{},actions:['write']});
  for (const phrase of ['write','external program sample','full permissions','approve its files','survive revocation'])
    assert.ok(bridge.includes(phrase),phrase);
  const device=render({type:'program',name:'sample',repository:'example/tool',bridge:{pairing:['qr']},background:true,actions:['read']});
  for (const phrase of ['background','links your device','over the network','full permissions'])
    assert.ok(device.includes(phrase),phrase);
  const flow = render({type:'program',name:'sample',repository:'example/tool',workflow:{base:'/drafts'},background:true,actions:['preview','commit','cancel']});
  for (const phrase of ['Transfer approved browser lookup cookies','/drafts/{id}/preview','five-minute','exact preview'])
    assert.ok(flow.includes(phrase),phrase);
  const scoped = render({type:'network.http',rules:[{
    origin:'https://example.org',path:'/items/',methods:['GET'],query:[],adapterRoute:'prefix',
    adapter:{tenant:'site',methods:[{id:'sample',name:'Login',fields:[{key:'code'}]}],
      credentials:['key'],headers:['authorization'],requests:[{
        url:'https://example.org/signin',methods:['POST'],location:true,cookies:true,
      }]},
  }]});
  for (const phrase of ['one subdomain','read these sign-in fields','Login · code','Credentials · key',
    'POST https://example.org/signin','Read cookies','Read redirects','all paths below it']) assert.ok(scoped.includes(phrase));
  const api = render({ type: 'network.http', rules: [{
    methods: ['GET'], origin: 'https://api.example.org', path: '/items', query: [], local: false,
    hostApi: {identityOrigin: 'https://identity.example.org', identityPath: '/me',
      signIn: {authorizeUrl: 'https://login.example.org/start', tokenUrl: 'https://tokens.example.org/exchange',
        scopes: ['profile'], access: [{scope: 'read', additional: ['metadata.read'], readOnly: true}]}},
  }] });
  for (const phrase of ['api.example.org/items', 'any query', 'identity.example.org/me', 'login.example.org/start',
    'tokens.example.org/exchange', 'profile', 'Required scopes', 'one access option', 'metadata.read', 'GET and HEAD only']) assert.ok(api.includes(phrase), phrase);
  assert.doesNotMatch(api, /Default scopes/);
  for (const html of [api, browser, program]) assert.doesNotMatch(html, /bg-amber|role="alert"/);
  const xml = render({type:'network.http',rules:[{
    methods:['POST'], origin:'https://example.org',path:'/selection',handler:'request',sessionFrom:'source',
    incoming:['GET'],xml:true,navigation:['<select>',{type:'integer'},'</select>'],query:[],local:false,
  }]});
  for (const phrase of ['with XML','Review XML request template','A read can send one POST','&lt;select&gt;','integer'])
    assert.ok(xml.includes(phrase),phrase);
  const form=render({type:'network.http',rules:[],formLogin:{
    origin:'https://example.org',issuer:'https://identity.example.org',relay:'https://relay.example.org',
    sessionCookie:'sample',sessionCheck:{path:'/profile'},
  }});
  for (const phrase of ['both factors','identity.example.org','relay.example.org','example.org/profile','setup key','sample'])
    assert.ok(form.includes(phrase),phrase);
  const profile=render({type:'network.http',rules:[{origin:'https://tenant.invalid',path:'/',methods:['GET'],query:[],
    profile:{name:'Example',label:'Token',auth:'bearer',checks:[{path:'/me'}],socket:{path:'/socket',proxy:true}}}]});
  for (const phrase of ['Server chosen per connection','Local HTTP sends credentials in plain text','GET https://tenant.invalid/me',
    'Plugin code can send and read messages','raw proxy access']) assert.ok(profile.includes(phrase));
  const pairing=render({type:'network.http',rules:[{origin:'https://example.org',path:'/',methods:['GET'],query:[],
    pairing:{tokenHeader:'x-auth',account:'/me',device:{start:{path:'/issue'},verification:'https://example.org/verify'},
      browser:{start:{path:'/issue',query:{mode:'browser'}},authorize:'https://example.org/open'},publicFields:['name'],
      registry:{path:'/services'},probe:'/check',poll:'/tickets',suffixes:['example.org'],reference:'https://example.org/description.yaml'}}]});
  for (const phrase of ['POST https://example.org/issue','/issue?mode=browser','manually selected server may receive the account token',
    'public HTTPS subdomains','GET https://example.org/services']) assert.ok(pairing.includes(phrase));
  const unrestricted = renderToStaticMarkup(createElement(UnrestrictedNotice));
  for (const phrase of ['all credentials', 'local networks', 'start other programs', 'dependency', 'independent processes'])
    assert.ok(unrestricted.includes(phrase));
});

test('access review defaults to supported options and labels the actual selection', async t => {
  const vite = await createServer({
    plugins: [{
      name: 'inline-dialog',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/components/ui.tsx')) return code.replace(
          "import { createPortal } from 'react-dom';",
          'const createPortal = (children: React.ReactNode) => children; const document = { body: {} };',
        );
      },
    }],
    root: resolve(import.meta.dirname, '..'), configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { AccessDialog } = await vite.ssrLoadModule('/src/components/PluginChanges.tsx');
  const options = ['storage', 'network.connect'].map(type => ({feature:type, reason:type, grants:[{type}]}));
  const review = (optional, approved = false, features = []) => renderToStaticMarkup(createElement(AccessDialog, {
    plugin: { id:'sample', name:'Sample', version:'1' },
    access: { approved, features, permissions: {required:[], optional} },
  }));
  const initial = review(options);
  assert.equal(initial.match(/checked=""/g)?.length, 2);
  assert.match(initial, /Approve all permissions/);
  const partial = review(options, true, ['storage']);
  assert.equal(partial.match(/checked=""/g)?.length, 1);
  assert.match(partial, /Approve selected permissions/);
  assert.doesNotMatch(review(options, true), /checked=""/);
  assert.match(review([]), /Approve permissions/);
  const unavailable = review([{feature:'future', grants:[{type:'future'}]}]);
  assert.match(unavailable, /disabled=""/);
  assert.doesNotMatch(unavailable, /checked=""/);
  assert.match(unavailable, /Approve selected permissions/);
});

test('bulk approval selects available permissions without changing the existing review', async t => {
  const vite = await createServer({
    root: resolve(import.meta.dirname, '..'), configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { bulkApproval } = await vite.ssrLoadModule('/src/components/PluginChanges.tsx');
  const storage = { type: 'storage' }, unsupported = { type: 'unknown' };
  const permissions = { required: [storage], optional: [
    { feature: 'extra', grants: [storage] }, { feature: 'future', grants: [unsupported] },
  ] };
  const changes = [
    { id: 'one', approvalRequired: true, permissions },
    { id: 'two', approvalRequired: true, dependency: true, permissions, features: ['extra'] },
    { id: 'legacy', approvalRequired: true },
    { id: 'blocked', approvalRequired: true, permissions: { required: [unsupported], optional: [] } },
    { id: 'unchanged', approvalRequired: false },
    { id: 'other', contract: {}, approvalRequired: true },
  ];
  const choices = new Map([['one', []]]);
  const result = bulkApproval(changes, choices);
  assert.deepEqual([...choices], [['one', []]]);
  assert.deepEqual([...result.next], [['one', ['extra']], ['two', ['extra']], ['legacy', []]]);
  assert.deepEqual([result.selected, result.total, result.unrestricted, result.optional], [2, 5, 1, 2]);
  const again = bulkApproval(changes, result.next);
  assert.equal(again.selected, again.total);
  assert.deepEqual(again.next, result.next);
});

test('review reports missing approvals and validates server lists across all required rules', async t => {
  const vite = await createServer({
    root: resolve(import.meta.dirname, '..'), configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { reviewIssue, permissionRisk } = await vite.ssrLoadModule('/src/components/PluginChanges.tsx');
  const change = { approvalRequired: true, permissions: { tenant: true, required: [
    { type: 'storage' }, { type: 'network.http', rules: [{}, {}] },
  ] } };
  const rated = {permissions:{required:[{type:'network.http',rules:[{origin:'https://example.org'}]}],optional:[
    {feature:'files',grants:[{type:'filesystem'}]}, {feature:'execute',grants:[{type:'program'}]},
  ]}};
  assert.equal(permissionRisk(rated,[]),'Low');
  assert.equal(permissionRisk(rated,['files']),'Medium');
  assert.equal(permissionRisk(rated,['files','execute']),'High');
  assert.equal(permissionRisk({},[]),'High');
  for(const type of ['network.connect','network.local','browser','secrets.read'])
    assert.equal(permissionRisk({permissions:{required:[{type}],optional:[]}},[]),'Medium');
  const {connectionValues} = await vite.ssrLoadModule('/src/components/forms.tsx');
  const fields = ['acceptForm','share_sample','feature_sample','relink','pkce'].map(key=>({key,type:'boolean',default:false}));
  assert.deepEqual(connectionValues(fields),{acceptForm:true,share_sample:true,feature_sample:true,relink:false,pkce:false});
  assert.equal(connectionValues(fields,{share_sample:false}).share_sample,false);
  const levels = [{key:'access',type:'select',default:'read',fullAccessValue:'write',options:[{value:'read'},{value:'write'}]}];
  assert.equal(connectionValues(levels).access,'write');
  assert.equal(connectionValues(levels,{access:'read'}).access,'read');
  assert.equal(reviewIssue(change, true, '').target, 'server');
  const scoped = {...change, permissions:{...change.permissions,tenantPage:true,connectionSite:{domain:'example.org',page:'/catalog'}}};
  assert.equal(reviewIssue(scoped, true, ''), undefined);
  assert.equal(reviewIssue(scoped, false, '').target, 'approval');
  assert.equal(reviewIssue(change, false, 'https://example.org').target, 'approval');
  assert.equal(reviewIssue(change, true, 'https://example.org'), undefined);
  for (const rule of [{profile: {}}, {pairing: {}}]) {
    change.permissions.required[1].rules[1] = rule;
    assert.equal(reviewIssue(change, true, ''), undefined);
    assert.equal(reviewIssue(change, true, 'http://example.org').target, 'server');
  }
  change.permissions.required.push({type: 'unknown'});
  assert.equal(reviewIssue(change, true, '').target, 'plugin');
});
