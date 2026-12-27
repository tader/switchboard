import {apiProfile,apiProfileService} from './sandbox/api-profiles.ts';
import { inspectWebApi, webTransition } from './migrate-web-api.ts';
import { webBinding } from './sandbox/web-account.ts';
import {peerConnection} from '../peers.ts';
import {authorityBinding} from './sandbox/authority.ts';
import { passwordLogin } from './sandbox/browser-password.ts';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { gatewayService } from './sandbox/gateway-service.ts';
import { binding as routeBinding, sameRoute, shareField } from './sandbox/session-link.ts';
import { deviceBinding,deviceCredentials } from './sandbox/device-service.ts';
import { devicePrograms } from './sandbox/device-program.ts';
import { bridgeDigest,bridgeService } from './sandbox/program-bridge.ts';
import { fixedService } from './sandbox/fixed-command.ts';
import { pairingPolicy } from './sandbox/pairing.ts';
import { profiles } from './sandbox/host-profile.ts';
import { adapterPolicy } from './sandbox/auth-adapter.ts';
// Offline only. The operator supplies an independently reviewed transition file.
// Never read migration policy from a plugin, a catalog, or a request.
import { readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { config } from '../config.ts';
import { db, one, openCurrentDb, run } from '../db.ts';
import { initKey, encrypt, decrypt, sha256 } from '../crypto.ts';
import { lockInstance } from '../updates/instance-lock.ts';
import { isolatedPackage } from './sandbox/approval.ts';
import { browserBinding, formBinding, validCookie } from './sandbox/browser.ts';
import { siteOrigin, tenantTemplate, writeRoutes, bindTenant, featureField, selectedGrants, workerBoundary } from './sandbox/permissions.ts';
import { hostFields, hostService, sameScopes, serviceKey } from './sandbox/host-api.ts';
import { validateManifest } from './manager.ts';
import { validateOperationState } from './sandbox/operation-browser.ts';
import { storageFor } from './sandbox/storage.ts';
import { connectionStamp, recoveryKey } from './upgrade-settings.ts';

const commit = z.string().regex(/^[0-9a-f]{40}$/);
const transition = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), repo: z.string(), path: z.string(),
  from: commit, to: commit, permissions: z.unknown(),
});
const name = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const sessionPin = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  method: name,
  origin: z.string().max(512),
  bundle: name,
  format: z.string().min(1).max(128),
});
const policy = z.union([
  transition.extend({webApi:webTransition}),
  transition.extend({webAccount:z.strictObject({
    digest:sessionPin.shape.digest,method:name,format:sessionPin.shape.format,
    identity:z.string().url(),issuer:z.string().url(),background:z.boolean(),
  })}),
  transition.extend({operation:z.strictObject({
    digest:z.string().regex(/^[a-f0-9]{64}$/),method:name,origin:z.string().max(512),
    pageField:name,scopeField:name,subjectField:name,snapshot:z.string().regex(/^[a-f0-9]{64}$/),
  })}),
  transition.extend({
    pairing:z.strictObject({
      digest:z.string().regex(/^[a-f0-9]{64}$/),method:name,clientId:z.uuid(),
      mode:z.enum(['account','approved','internet','local']),target:z.string().url(),
    }),
  }),
  transition.extend({
    profile: z.strictObject({
      digest:z.string().regex(/^[a-f0-9]{64}$/), service:name, method:name,
      mode:z.enum(['fixed','approved','internet','local']),target:z.string().url(),shared:name.optional(),
    }),
  }),
  transition.extend({
    adapter: z.strictObject({
      digest:z.string().regex(/^[a-f0-9]{64}$/), method:name,
      credentials:z.array(name).min(1), config:z.array(name),
      target:z.string().url(),
      options:z.array(z.strictObject({feature:name,enabledBy:name})),
      application:z.literal(true).optional(),
    }),
  }),
  transition.extend({linked:sessionPin.omit({bundle:true}).extend({
    peer:z.strictObject({peer:z.string().min(1),connection:z.string().min(1),revision:sessionPin.shape.digest}).optional(),
    provider:z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), providerPath:z.string().min(1),
    providerDigest:sessionPin.shape.digest, reference:name, pagePath:z.string().min(2).max(512).optional(),
    access:name, features:z.array(name).max(32),
  })}),
  transition.extend({authority:z.strictObject({
    digest:sessionPin.shape.digest,sha256:sessionPin.shape.digest,method:name,
    mode:z.enum(['desktop','browser','oauth','source']),reference:name.optional(),access:z.enum(['read','write']).optional(),
  })}),
  transition.extend({device:z.strictObject({
    digest:sessionPin.shape.digest, method:name, sha256:sessionPin.shape.digest,
    mode:z.enum(['qr','phone']),access:z.enum(['read','write']),
  })}),
  transition.extend({gateway:z.strictObject({
    digest:sessionPin.shape.digest,method:name,service:name,sha256:sessionPin.shape.digest,ledger:z.strictObject({file:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),sha256:sessionPin.shape.digest}),
  })}),
  transition.extend({bridge:z.strictObject({
    digest:sessionPin.shape.digest, method:name, sha256:sessionPin.shape.digest,
    localId:z.string().min(1).max(128).optional(),
  })}),
  transition.extend({fixedCommand:z.strictObject({
    digest:sessionPin.shape.digest, method:name, enabledBy:name, field:name, sha256:sessionPin.shape.digest,
  })}),
  transition.extend({browser:sessionPin.extend({feature:name.optional(),passwordPage:z.string().url().optional()})}),
  transition.extend({form:sessionPin.extend({
    feature:name, issuer:z.string().max(512), relay:z.string().max(512).optional(),
    login:name, setupKey:name,
  })}),
  transition.extend({apiProfile:z.strictObject({
    digest:sessionPin.shape.digest,profile:apiProfile,method:z.enum(['personal','oauth','service-account']),
    retained:z.array(z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/)).min(1).max(64).optional(),
  })}),
  transition.extend({fixedAccess:z.strictObject({
    shared:z.strictObject({
      id:name,service:name,baseUrl:z.string().url(),hosts:z.array(z.string()).min(1),
      scopes:z.array(z.string()).min(1),path:z.string().regex(/^\/[a-zA-Z0-9._/-]+$/),
      methods:z.array(z.string()).min(1),readOnly:z.boolean(),writes:writeRoutes.optional(),
    }).optional(),
    digest:sessionPin.shape.digest, access:name, scope:z.string().min(1).max(128),
    retained:z.array(z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/)).min(1).max(64),
    application:z.union([z.literal('personal'),z.strictObject({id:name,path:z.string().min(1),commit,archivedBy:commit.optional()})]),
  })}),
  transition.extend({ methods: z.array(z.enum(['token', 'oauth', 'device', 'app', 'service-account'])).min(1) }),
  transition.extend({
    worker: z.strictObject({
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      method: name,
      // Absent for a guest connection. Never import an entire credential object.
      transfer: z.strictObject({ feature: name, secret: name, field: name }).optional(),
    }),
  }),
]);
function check(condition: unknown): asserts condition {
  if (!condition) throw Error('Incompatible migration');
}

export async function inspectHost(input: unknown, id: string, apply?: string) {
  const pin = policy.parse(input);
  const installed = one('SELECT source,settings_enc FROM plugins WHERE id=? AND enabled=1', pin.id);
  const source = JSON.parse(installed.source);
  check(source.type === 'github' && source.repo.toLowerCase() === pin.repo && source.path === pin.path && source.commit === pin.to);
  const dir = join(config.dataDir, 'plugins', pin.id);
  check(lstatSync(join(config.dataDir, 'plugins')).isDirectory() && lstatSync(dir).isDirectory());
  const manifest = JSON.parse(readFileSync(join(dir,'plugin.json'),'utf8'));
  validateManifest(manifest);
  check(manifest.id === pin.id && JSON.stringify(manifest.permissions) === JSON.stringify(pin.permissions));
  const pkg = isolatedPackage(dir, manifest, source);
  check(!pkg.review.requiresReview && pkg.previous?.digest === pkg.digest && !pkg.previous.unrestricted);
  const row = one(`SELECT * FROM connections WHERE id=? AND service_id=? AND status='ok'
    AND peer_id IS NULL AND kind='http'`, id, 'webApi' in pin?pin.webApi.service:'profile' in pin?pin.profile.service:'gateway' in pin?pin.gateway.service:pin.id);
  check((row?.credential_id??undefined)===('webApi' in pin?pin.webApi.shared:'profile' in pin?pin.profile.shared:'fixedAccess' in pin?pin.fixedAccess.shared?.id:undefined));
  check(row?.binding_revision && (!!row.browser_profile_id === ('webAccount' in pin || 'browser' in pin || 'operation' in pin)));
  check(!one('SELECT 1 FROM connection_policies WHERE connection_id=?', id));
  check(!one('SELECT 1 FROM connect_flows WHERE connection_id=?', id));
  const settings = decrypt(installed.settings_enc);
  const stamp = connectionStamp(row);
  const entry = settings[recoveryKey].at(-1);
  check(entry.source.repo.toLowerCase() === pin.repo && entry.source.path === pin.path && entry.source.commit === pin.from &&
    entry.destination.repo.toLowerCase() === pin.repo && entry.destination.path === pin.path &&
    entry.destination.commit === pin.to && entry.connections.includes(stamp));
  if ('webApi' in pin) return inspectWebApi(pin,pkg,row,installed.settings_enc,apply);
  if ('webAccount' in pin) {
    const {digest,method,format,identity,issuer,background}=pin.webAccount;
    check(digest===pkg.digest && row.method_id===method && !pkg.dependencies.length);
    const target=webBinding(pkg);
    check(format===target.policy.format && identity===target.rule.origin+target.rule.path &&
      issuer===target.policy.issuer && (!background || target.background));
    const profile=one('SELECT * FROM browser_profiles WHERE id=? AND user_id=?',row.browser_profile_id,row.user_id);
    check(profile && (!profile.legacy_plugin || profile.legacy_plugin===pin.id));
    const saved=target.validate(decrypt(row.credentials_enc),row.account_id);
    check(saved.coreProfile || profile.legacy_plugin===pin.id);
    check(!Object.keys(decrypt(row.config_enc)??{}).length);
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,profile]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      check(run('UPDATE connections SET method_id=?,config_enc=?,policy_identity_enc=NULL,updated_at=? WHERE id=? AND binding_revision=?',
        target.method,encrypt({background}),Date.now(),id,row.binding_revision).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,format,identity,issuer,background,review};
  }
  if ('operation' in pin) {
    const {digest,method,origin,pageField,scopeField,subjectField,snapshot}=pin.operation;
    check(digest===pkg.digest && row.method_id===method && !pkg.dependencies.length);
    const grants=pkg.declaration.required;
    const login=grants.find(g=>g.type==='browser');
    check(login?.operation && new URL(login.start).origin===origin && grants.some(g=>g.type==='storage'));
    const profile=one('SELECT * FROM browser_profiles WHERE id=? AND user_id=?',row.browser_profile_id,row.user_id);
    check(profile && (!profile.legacy_plugin || profile.legacy_plugin===pin.id));
    const previous=decrypt(row.credentials_enc);
    const subject=previous[subjectField],scope=previous[scopeField];
    check(typeof subject==='string' && /^[a-zA-Z0-9_-]{1,96}$/.test(subject) && row.account_id===subject);
    check(typeof scope==='string' && scope.length && scope.length<=128 && previous.origin===origin &&
      typeof previous[pageField]==='string' && '/'+previous[pageField]===login.operation.page);
    const {host,hostname}=new URL(origin);
    const cookies=login.operation.cookies.map(name=>{
      const choices=previous.state.cookies.filter((item:Record<string,unknown>)=>item.name===name &&
        item.secure===true && item.domain===hostname && item.path==='/' && !item.partitionKey && !item.partitionKeyOpaque);
      check(choices.length===1);
      const [{value,expires}]=choices;
      check(expires===-1 || (typeof expires==='number' && expires*1000>Date.now()));
      return {name,value,...(expires===-1?{}:{expires})};
    });
    const stores=previous.state.origins.filter((item:Record<string,unknown>)=>item.origin===origin);
    check(stores.length<=1);
    const local=(stores[0]?.localStorage??[]).filter((item:Record<string,string>)=>login.operation!.localStorage?.includes(item.name))
      .map((item:Record<string,string>)=>[item.name,item.value]);
    const operation=validateOperationState(login.operation,{cookies,local,userAgent:previous.userAgent});
    // A separately reviewed offline converter stages one encrypted snapshot. Never run plugin code here.
    const folder=join(config.dataDir,'isolated-private');
    check(lstatSync(folder).isDirectory());
    const file=join(folder,'transition-'+snapshot);
    const stat=lstatSync(file);
    check(stat.isFile() && stat.nlink===1 && stat.size<=6*1024*1024);
    const encrypted=readFileSync(file,'utf8');
    check(sha256(encrypted)===snapshot);
    const staged=decrypt(encrypted);
    check(staged.stamp===stamp && staged.digest===digest && staged.scope===scope &&
      staged.origin===origin && staged.subject===subject && staged.page===login.operation.page);
    const commands=z.array(z.strictObject({op:z.literal('set'),key:z.string().min(1).max(256).regex(/^[^\0]+$/),
      value:z.string().max(48*1024)})).min(1).max(128).parse(staged.commands);
    check(new Set(commands.map(c=>c.key)).size===commands.length);
    const binding=browserBinding(login),next='login-'+binding.slice(0,20);
    const sourceBinding=sha256(pkg.identity),account=host+':'+subject;
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,profile]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      const recovery={config:row.config_enc,credentials:row.credentials_enc};
      const identity=JSON.stringify([pin.id,next,account,sourceBinding]);
      check(run(`UPDATE connections SET method_id=?,account_id=?,config_enc=?,credentials_enc=?,policy_identity_enc=?,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        next,account,encrypt({sourceBinding,workerBoundary:workerBoundary(pkg.identity,grants)}),
        encrypt({session:{binding,operation,subject},recovery}),encrypt(identity),Date.now(),id,row.binding_revision,method).changes===1);
      check(storageFor(config.dataDir,pkg.identity,row.user_id,id,true)({
        type:'storage',area:'persistent',op:'batch',commands})===true);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,origin,review,
      page:login.operation.page,records:commands.length,cookies:login.operation.cookies,localStorage:login.operation.localStorage};
  }
  if ('pairing' in pin) {
    const {digest,method,mode,target,clientId}=pin.pairing;
    check(digest===pkg.digest && row.method_id===method && !pkg.dependencies.length && row.account_id);
    const values=z.strictObject({serverUrl:z.string().optional(),serverName:z.string().optional()}).parse(decrypt(row.config_enc)??{});
    const key=z.string().max(16384).regex(/^[a-zA-Z0-9._~+/-]+=*$/);
    const session=z.strictObject({token:key,serverToken:key.optional()}).parse(decrypt(row.credentials_enc));
    check((mode==='account')===!values.serverUrl && (!session.serverToken || values.serverUrl));
    const policy=pairingPolicy(pkg);
    const next=policy.bind(method,{...values,mode},clientId);
    check(policy.base(next)===target);
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,next]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      check(run('UPDATE connections SET method_id=?,config_enc=?,policy_identity_enc=NULL,updated_at=? WHERE id=? AND binding_revision=?',
        next.method,encrypt(next),Date.now(),id,row.binding_revision).changes===1);
    }
    return {plugin:pin.id,connection:id,method,mode,from:pin.from,to:pin.to,digest,target,account:policy.root,review};
  }
  if ('profile' in pin) {
    const {digest,method,service,mode,target}=pin.profile;
    check(digest===pkg.digest && row.method_id===method && !pkg.dependencies.length);
    const grant=pkg.declaration.required[0];
    check(grant.type==='network.http' && grant.rules.every(r=>!!r.profile));
    const rule=grant.rules.find(r=>r.profile?.service===service && r.profile.id===method);
    check(rule?.profile);
    const profile=rule.profile;
    const application=!!profile.login && !profile.login.publicClient;
    const fields=hostFields({id:pin.id,manifest,source});
    if (application) {
      check(fields.length===2);
      for (const [index,key] of ['clientId','clientSecret'].entries()) {
        const value=entry.values[key];
        const dest=fields[index].key;
        check((settings[dest]===undefined || settings[dest]===value) && typeof value==='string' && value.length>0 &&
          value.length<=4096 && (index!==0 || /^[A-Za-z0-9._~-]{1,256}$/.test(value)));
        settings[dest]=value;
      }
    }
    const selected=profiles(pkg,application?settings[fields[0].key]:undefined).find(p=>p.rule===rule && p.mode===mode);
    check(selected);
    const values=decrypt(row.config_enc)??{};
    let session=decrypt(row.credentials_enc);
    let linked;
    if (row.credential_id) {
      check(!session && !profile.login);
      linked=one('SELECT * FROM credentials WHERE id=? AND user_id=?',row.credential_id,row.user_id);
      check(linked?.kind==='static' && linked.status==='ok' && linked.config_keys==='[]' &&
        linked.format===(profile.auth==='basic'?'api-key/basic/v1':'api-key/opaque/v1') &&
        decrypt(linked.context_enc)==='static-secret');
      const binding={context:'static-secret',baseUrl:target,hosts:[new URL(target).host],scopes:[]};
      check(JSON.stringify(decrypt(row.credential_binding_enc))===JSON.stringify(binding));
      const bundle=decrypt(linked.credentials_enc);
      session=profile.auth==='basic'?bundle:{token:bundle.secret};
      // Earlier direct links could materialize the imported credential fields
      // in encrypted config as well. Discard only proven duplicates.
      for (const key of Object.keys(session)) {
        if (!Object.hasOwn(values,key)) continue;
        check(values[key]===session[key]);
        delete values[key];
      }
      if (Object.hasOwn(values,'__credentialScopes')) {
        check(Array.isArray(values.__credentialScopes) && !values.__credentialScopes.length);
        delete values.__credentialScopes;
      }
    }
    const config=[profile.site,...(profile.chooseSite?['site','cloudId']:[]),profile.accountLabel?'label':undefined,
      profile.login?.scopes.length?'scopes':undefined];
    check(Object.keys(values).every(key=>config.includes(key) && typeof values[key]==='string'));
    const credentials=profile.auth==='basic'?['username','password']:profile.auth==='bearer'?['token']:
      ['accessToken','refreshToken','scope','expiresAt','tokenType','idToken'];
    check(session && Object.keys(session).every(key=>credentials.includes(key)));
    const required=profile.auth==='oauth'?['accessToken']:credentials;
    check(required.every(k=>typeof session[k]==='string' && session[k].length>0));
    if(profile.login?.scopes.length) {
      for(const scopes of [session.scope,values.scopes]) check(!scopes ||
        typeof scopes==='string' && scopes.split(/[ ,]+/).every(s=>!s || profile.login!.scopes.includes(s)));
    }
    const next=selected.bind(values);
    check(next.profileTarget===target);
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,next,linked]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      if (application) run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt(settings),pin.id);
      check(run('UPDATE connections SET method_id=?,config_enc=?,policy_identity_enc=NULL,updated_at=? WHERE id=? AND binding_revision=?',
        selected.id,encrypt(next),Date.now(),id,row.binding_revision).changes===1);
    }
    return {plugin:pin.id,connection:id,method,service,mode,from:pin.from,to:pin.to,digest,target,application,shared:pin.profile.shared,rule,review};
  }
  if ('adapter' in pin) {
    const {digest,method,credentials,config,target,options,application}=pin.adapter;
    check(digest===pkg.digest && row.method_id===method && !pkg.dependencies.length);
    const values=decrypt(row.config_enc)??{};
    const session=decrypt(row.credentials_enc);
    check(session && Object.keys(session).every(key=>credentials.includes(key)));
    check(Object.keys(values).every(key=>config.includes(key)));
    const fields=hostFields({id:pin.id,manifest,source});
    if (application) {
      check(fields.length===3);
      for (const [index,key] of ['clientId','clientSecret','offlineAccess'].entries()) {
        const value=entry.values[key];
        const dest=fields[index].key;
        check(settings[dest]===undefined || settings[dest]===value);
        if (value===undefined) continue;
        check(index===2 ? typeof value==='boolean' : typeof value==='string' && value.length<=4096 &&
          (index!==0 || /^[A-Za-z0-9._~-]{1,256}$/.test(value)));
        settings[dest]=value;
      }
    }
    const clientId=fields.length ? settings[fields[0].key] : undefined;
    const policy=adapterPolicy(pkg,clientId);
    check(policy.choose(values)===target);
    check(policy.adapter.methods.some(m=>m.id===method && !!m.redirect===!!application));
    check(credentials.every(key=>policy.adapter.credentials.includes(key)) && config.every(key=>policy.adapter.config.includes(key)));
    const features=options.filter(o=>values[o.enabledBy]===true).map(o=>o.feature);
    check(features.every(feature=>pkg.previous?.features.includes(feature)));
    const next=policy.bind(method,values,session,features,target);
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,next]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      if (application) run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt(settings),pin.id);
      check(run('UPDATE connections SET method_id=?,config_enc=?,policy_identity_enc=NULL,updated_at=? WHERE id=? AND binding_revision=?',
        next.methodId,encrypt(next.config),Date.now(),id,row.binding_revision).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,target,credentials,config,
      application:!!application,grants:selectedGrants(pkg.declaration,features),review};
  }
  if ('linked' in pin) {
    const {digest,method,origin,format,provider,providerPath,providerDigest,reference,pagePath,access,features}=pin.linked;
    check(digest===pkg.digest && row.method_id===method && pkg.dependencies.length===1 && pkg.dependencies[0]===provider);
    const endpoint=origin+(pagePath??'');
    const matchesSite=(candidate:typeof pkg)=>candidate.declaration.connectionSite
      ? siteOrigin(candidate.declaration.connectionSite,origin)===origin && candidate.declaration.connectionSite.page===pagePath
      : candidate.tenants?.includes(endpoint);
    check(pkg.declaration.tenant && !!pkg.declaration.tenantPage===(pagePath!==undefined) &&
      matchesSite(pkg) && new URL(origin).origin===origin);
    const previous=decrypt(row.credentials_enc);
    const cfg=decrypt(row.config_enc);
    const subject=previous?.user?.id;
    check(previous?.format===format && previous.origin===origin && typeof subject==='string' && subject &&
      row.account_id===new URL(origin).host+':'+subject && cfg?.access===access && cfg.pagePath===pagePath);
    check(Object.keys(cfg).every(key=>[reference,'pagePath','access'].includes(key)) &&
      Object.hasOwn(cfg,reference) && typeof cfg[reference]==='string');
    // Resolve only the saved ID. A remote source additionally needs an explicit
    // pin for the direct peer, remote connection and current HTTP binding.
    const parent=one(`SELECT * FROM connections WHERE id=? AND user_id=? AND status='ok'
      AND credential_id IS NULL AND kind='http'`,cfg[reference],row.user_id);
    check(parent?.binding_revision && !one('SELECT 1 FROM connect_flows WHERE connection_id=?',parent.id));
    const peer=pin.linked.peer;
    if(peer){
      const {peerBinding}=await import('./sandbox/peer-session.ts');
      check(JSON.stringify(peerBinding(row.user_id,parent,provider,pkg.declaration.connectionSite?tenantTemplate:origin))===JSON.stringify(peer));
    }else check(!parent.peer_id && parent.service_id===provider && parent.account_id===row.account_id);
    const sibling=join(config.dataDir,'plugins',provider);
    check(lstatSync(sibling).isDirectory());
    const siblingSource=JSON.parse(one('SELECT source FROM plugins WHERE id=? AND enabled=1',provider).source);
    check(siblingSource.type==='github' && siblingSource.repo.toLowerCase()===pin.repo &&
      siblingSource.path===providerPath && siblingSource.commit===pin.to);
    const siblingManifest=JSON.parse(readFileSync(join(sibling,'plugin.json'),'utf8'));
    validateManifest(siblingManifest);
    check(siblingManifest.id===provider);
    const auth=isolatedPackage(sibling,siblingManifest,siblingSource);
    check(!auth.review.requiresReview && auth.previous?.digest===providerDigest && providerDigest===auth.digest &&
      !auth.previous.unrestricted && auth.declaration.tenant && !!auth.declaration.tenantPage===(pagePath!==undefined) &&
      matchesSite(auth));
    const values=peer?{}:decrypt(parent.config_enc);
    const session=peer?undefined:decrypt(parent.credentials_enc)?.session;
    if(!peer) check(values?.origin===origin && values.sourceBinding===sha256(auth.identity) && session?.subject===subject);
    const enabled=auth.declaration.optional.filter(o=>auth.previous!.features.includes(o.feature) &&
      (peer?features.includes(o.feature):values[featureField(auth.identity,o)]===true)).map(o=>o.feature);
    const grants=bindTenant(selectedGrants(auth.declaration,enabled),origin,pagePath);
    if(!peer) check(grants.some(g=>{
      const key=g.type==='browser' && g.mode==='interactive'?browserBinding(g):
        g.type==='network.http' && g.formLogin?formBinding(g.formLogin):undefined;
      const template=auth.declaration.connectionSite && (g.type==='browser' ? browserBinding({...g,start:tenantTemplate+g.start.slice(origin.length)}) :
        g.type==='network.http' && g.formLogin ? formBinding({...g.formLogin,origin:tenantTemplate}) : undefined);
      const prefix=g.type==='browser'?'login-':'form-';
      return key && key===session.binding && (parent.method_id===prefix+key.slice(0,20) ||
        (template && parent.method_id===prefix+template.slice(0,20)));
    }));
    const offers=grants.flatMap(g=>g.type==='network.http'?g.rules:[]);
    // Only migrate a documented ordered access ladder. Its feature names must
    // coincide with the old access values. Read access never enables options.
    const level=access==='read'?-1:pkg.declaration.optional.findIndex(option=>option.feature===access);
    check((access==='read' || level>=0) && features.length===level+1 &&
      features.every((feature,i)=>pkg.declaration.optional[i].feature===feature));
    const flags:Record<string,boolean>={};
    for (const feature of features) {
      const option=pkg.declaration.optional.find(o=>o.feature===feature);
      check(option && pkg.previous.features.includes(feature));
      flags[featureField(pkg.identity,option)]=true;
    }
    const selected=bindTenant(selectedGrants(pkg.declaration,features),origin,pagePath);
    check(selected.every(g=>g.type==='network.http' && !g.formLogin));
    const rules=selected.flatMap(g=>g.type==='network.http'?g.rules:[]);
    check(rules.every(rule=>rule.origin===origin && rule.sessionFrom===provider && rule.handler==='request' &&
      offers.some(offer=>offer.shareWith===pin.id && sameRoute(offer,rule) && (peer?rule.peerSession:values[shareField(offer)]===true))));
    const next=pkg.declaration.connectionSite?'isolated':'linked-'+sha256(origin).slice(0,20);
    const bound={sourceBinding:sha256(pkg.identity),origin,browserConnection:parent.id,
      browserRevision:parent.binding_revision,browserRule:routeBinding(rules),...(peer?{browserPeer:peer,browserSubject:subject}:{}),...flags};
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,auth.previous,connectionStamp(parent),bound]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      const recovery={config:row.config_enc,credentials:row.credentials_enc};
      check(run(`UPDATE connections SET method_id=?,config_enc=?,credentials_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        next,encrypt(bound),encrypt({recovery}),Date.now(),id,row.binding_revision,method).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,origin,pagePath,
      provider,providerConnection:parent.id,peer,access,features,rules,review};
  }
  if ('authority' in pin) {
    const {digest,method,sha256:hash,mode,access,reference}=pin.authority;
    const [grant]=pkg.declaration.required;
    check(grant.type==='program' && grant.authority && !pkg.dependencies.length &&
      digest===pkg.digest && row.method_id===method && row.account_id &&
      method===(mode==='source'?'authentication-source':mode) && pin.repo===grant.repository &&
      pin.path==='plugins/'+pin.id);
    const credentials=decrypt(row.credentials_enc);
    const values=decrypt(row.config_enc);
    const next=authorityBinding(pkg,mode);
    const program=devicePrograms(config.dataDir,pin.id,pin.repo+'/'+pin.path,grant,new AbortController().signal,true);
    const local=program.decision(row.user_id);
    check(local.sha256===hash && bridgeDigest(local.directory)===hash && local.actions.some(v=>v===mode));
    const a=grant.authority;
    let sourceStamp:string|undefined,verifySource=false;
    if(a.client){
      check(pin.id===a.consumer && (mode==='oauth'||mode==='source') && access && values.access===access &&
        Object.keys(values).every(key=>key==='access'||key==='authenticationSource'));
      if(access==='write') check(local.actions.includes('write') &&
        pkg.review.candidate.grants.some(g=>g.type==='program' && g.actions[0]==='write'));
      if(mode==='source'){
        check(reference==='authenticationSource' && credentials.kind==='web' && values.authenticationSource);
        const parent=one('SELECT * FROM connections WHERE id=? AND user_id=? AND status=?',values.authenticationSource,row.user_id,'ok');
        check(parent && parent.id===values.authenticationSource);
        if(parent.peer_id){
          const remote=peerConnection(row.user_id,parent.peer_id,parent.remote_connection_id);
          check(remote.route.length===1 && remote.status==='ok' && remote.serviceId===a.provider &&
            remote.credentialProvider?.format===next.format);
          sourceStamp=sha256(JSON.stringify([connectionStamp(parent),parent.peer_id,parent.remote_connection_id,remote]));
          // No local account metadata is available on direct peer descriptors.
          verifySource=true;
        }else{
          check(parent.service_id===a.provider && parent.account_id===row.account_id &&
            decrypt(parent.credentials_enc)?.session?.owner===row.user_id);
          sourceStamp=connectionStamp(parent);
        }
      }else check(!reference && !values.authenticationSource && credentials.clientId && credentials.clientId===entry.values.clientId);
      const fields=hostFields({id:pin.id,manifest,source});
      check(fields.length===5);
      for (const [index,key] of ['clientId','clientSecret','socketMode','socketAppId','socketAppToken'].entries()){
        const value=entry.values[key],dest=fields[index].key;
        if(value===undefined) continue;
        check((settings[dest]===undefined || settings[dest]===value) &&
          (index===2?typeof value==='boolean':typeof value==='string' && value.length<=8192));
        settings[dest]=value;
      }
    }else{
      check(pin.id===a.provider && !access && !reference && (mode==='browser'||mode==='desktop') &&
        credentials.bundle?.kind==='web' && credentials.selected?.url===values.workspaceUrl &&
        new URL(values.workspaceUrl).protocol==='https:' && new URL(values.workspaceUrl).hostname.endsWith('.'+new URL(a.origin).hostname) &&
        Object.keys(values).length===1 && z.string().uuid().safeParse(credentials.profile).success);
    }
    const current=a.client?credentials:credentials.bundle;
    check(current.teamId+':'+current.userId===row.account_id && current.accessToken);
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,next.method,local,values.authenticationSource,sourceStamp]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      if(a.client) run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt(settings),pin.id);
      const recovery={config:row.config_enc,credentials:row.credentials_enc};
      const session={owner:row.user_id,mode,binding:next.binding,credentials,account:row.account_id,ref:values.authenticationSource,verifySource};
      check(run(`UPDATE connections SET method_id=?,credentials_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        next.method,encrypt({session,recovery}),Date.now(),id,row.binding_revision,method).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,hash,review,mode,access,origin:a.origin};
  }
  if ('device' in pin) {
    const {digest,method,sha256:hash,mode,access}=pin.device;
    const [grant]=pkg.declaration.required;
    check(grant.type==='program' && grant.bridge?.pairing && !pkg.dependencies.length &&
      digest===pkg.digest && row.method_id===method && row.account_id);
    const credentials=deviceCredentials.parse(decrypt(row.credentials_enc));
    const original=decrypt(row.config_enc);
    check(credentials.account===row.account_id && original?.access===access && Object.keys(original).length===1);
    const next=deviceBinding(pkg,mode);
    const program=devicePrograms(config.dataDir,pin.id,pin.repo+'/'+pin.path,grant,new AbortController().signal);
    const local=program.decision(row.user_id);
    check(local.sha256===hash && bridgeDigest(local.directory)===hash);
    if(access==='write') check(local.actions.includes('write') &&
      pkg.review.candidate.grants.some(g=>g.type==='program' && g.actions[0]==='write'));
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,next.method,local]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      const recovery={config:row.config_enc,credentials:row.credentials_enc};
      const session={owner:row.user_id,mode,binding:next.binding,credentials};
      check(run(`UPDATE connections SET method_id=?,credentials_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        next.method,encrypt({session,recovery}),Date.now(),id,row.binding_revision,method).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,hash,review,mode,access};
  }
  if ('gateway' in pin) {
    const {digest,method,sha256:hash,service}=pin.gateway
    const [grant]=pkg.declaration.required
    check(grant.type==='program' && grant.bridge?.gateway && !pkg.dependencies.length &&
      digest===pkg.digest && row.method_id===method && row.account_id)
    check(row.account_label)
    const dir=join(config.dataDir,'plugin-data',pin.id)
    check(lstatSync(join(config.dataDir,'plugin-data')).isDirectory() && lstatSync(dir).isDirectory())
    const file=join(dir,pin.gateway.ledger.file)
    const stat=lstatSync(file)
    check(stat.isFile() && stat.nlink===1)
    for(const suffix of ['-journal','-wal','-shm'])check(!lstatSync(file+suffix,{throwIfNoEntry:false}))
    const bytes=createHash('sha256')
    for await(const chunk of createReadStream(file))bytes.update(chunk)
    check(bytes.digest('hex')===pin.gateway.ledger.sha256)
    const previous=decrypt(row.credentials_enc)
    const original=decrypt(row.config_enc)
    check(Object.keys(previous).join(',')==='tokens' && Object.keys(original).join(',')==='profiles')
    const lifetime=new AbortController()
    try {
      const next=gatewayService(config.dataDir,pin.id,manifest.name,pin.repo+'/'+pin.path,pkg,lifetime.signal)
      const {entry,session}=next.prepare(row.user_id,original.profiles,previous.tokens,false)
      check(entry.sha256===hash && session.subject===row.account_id && next.service.id===service)
      const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,next.method,entry]))
      if (apply!==undefined) {
        check(db.isTransaction && apply===review)
        const recovery={config:row.config_enc,credentials:row.credentials_enc}
        check(run(`UPDATE connections SET method_id=?,config_enc=?,credentials_enc=?,policy_identity_enc=NULL,updated_at=?
          WHERE id=? AND binding_revision=? AND method_id=?`,
          next.method,encrypt({profiles:JSON.stringify(session.profiles)}),encrypt({session,recovery}),Date.now(),id,row.binding_revision,method).changes===1)
      }
      return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,hash,review,actions:['read']}
    } finally {lifetime.abort()}
  }
  if ('bridge' in pin) {
    const {digest,method,sha256:hash,localId}=pin.bridge;
    const [grant]=pkg.declaration.required;
    check(grant.type==='program' && grant.bridge && !grant.bridge.pairing && !pkg.dependencies.length &&
      digest===pkg.digest && row.method_id===method && row.account_id);
    const previous=decrypt(row.credentials_enc);
    const original=decrypt(row.config_enc)??{};
    check(typeof previous?.token==='string' && /^[A-Za-z0-9_-]{43}$/.test(previous.token) &&
      Object.keys(previous).every(k=>k==='token'||k==='scope'));
    const next=bridgeService(config.dataDir,pin.id,manifest.name,pin.repo+'/'+pin.path,pkg,new AbortController().signal);
    const entry=next.approved(row.user_id,['read']);
    check(entry.sha256===hash);
    const scope=previous.scope??{local:true};
    const values:Record<string,string>={};
    if (grant.bridge.account) {
      check(!localId && scope.accountId===row.account_id && typeof scope.email==='string' &&
        Object.keys(scope).every(key=>key==='accountId' || key==='email') &&
        Object.keys(original).every(key=>key==='email' && typeof original.email==='string' &&
          original.email.trim().toLowerCase()===scope.email.toLowerCase()));
      values.account=scope.email;
    } else {
      check(localId===row.account_id && scope.local===true && Object.keys(scope).length===1 && !Object.keys(original).length);
    }
    const session={binding:next.binding,scope,subject:row.account_id,stamp:sha256(JSON.stringify([entry.directory,entry.sha256]))};
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,next.method,entry]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      const recovery={config:row.config_enc,credentials:row.credentials_enc};
      check(run(`UPDATE connections SET method_id=?,config_enc=?,credentials_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        next.method,encrypt(values),encrypt({session,recovery}),Date.now(),id,row.binding_revision,method).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,hash,review,actions:['read']};
  }
  if ('fixedCommand' in pin) {
    const {digest,method,enabledBy,field,sha256:hash}=pin.fixedCommand;
    const [grant]=pkg.declaration.required;
    check(grant.type==='program' && grant.fixedCommand && !pkg.dependencies.length &&
      digest===pkg.digest && row.method_id===method && entry.values[enabledBy]===true);
    const previous=decrypt(row.credentials_enc);
    const command=previous?.[field];
    check(typeof command==='string' && Object.keys(previous).length===1 && sha256(command)===hash &&
      !Object.keys(decrypt(row.config_enc)??{}).length);
    const next=fixedService(config.dataDir,pin.id,manifest.name,pin.repo+'/'+pin.path,sha256(pkg.identity),grant,new AbortController().signal);
    check(next.approved(row.user_id,command));
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,next.method]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      const recovery={config:row.config_enc,credentials:row.credentials_enc};
      check(run(`UPDATE connections SET method_id=?,credentials_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        next.method,encrypt({session:{binding:next.binding,command},recovery}),
        Date.now(),id,row.binding_revision,method).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,hash,review};
  }
  if ('browser' in pin || 'form' in pin) {
    const {digest,method,origin,bundle,format,feature}='browser' in pin?pin.browser:pin.form;
    check(digest===pkg.digest && row.method_id===method && !pkg.dependencies.length);
    const site=pkg.declaration.connectionSite;
    const endpoint=site && siteOrigin(site,origin)===origin ? origin+site.page : pkg.tenants?.find(raw=>new URL(raw).origin===origin);
    check(pkg.declaration.tenant && endpoint);
    const option=feature?pkg.declaration.optional.find(o=>o.feature===feature):undefined;
    if (feature) check(option && option.grants.length===1 && pkg.previous.features.includes(feature));
    const grants=bindTenant(option?.grants??pkg.declaration.required,origin,
      pkg.declaration.tenantPage?new URL(endpoint).pathname:undefined);
    const previous=decrypt(row.credentials_enc);
    const oldConfig=decrypt(row.config_enc);
    const sourceBinding=sha256(pkg.identity);
    const configValues:Record<string,unknown>={sourceBinding,origin};
    if (option) configValues[featureField(pkg.identity,option)]=true;
    let profile, binding:string, names:string[], login, storedPassword;
    if ('browser' in pin) {
      const browser=grants.find(g=>g.type==='browser');
      check(browser?.mode==='interactive' && browser.sessionCheck && browser.sessionCookie && new URL(browser.start).origin===origin);
      profile=one('SELECT * FROM browser_profiles WHERE id=? AND user_id=?',row.browser_profile_id,row.user_id);
      check(profile && (!profile.legacy_plugin || profile.legacy_plugin===pin.id));
      check(!!browser.passwordForm===(pin.browser.passwordPage!==undefined));
      if (!browser.passwordForm) check(previous?.password===undefined || previous?.username===undefined);
      if (browser.passwordForm) {
        check(browser.start===pin.browser.passwordPage && previous?.username===oldConfig?.username);
        storedPassword=passwordLogin(previous.username,previous.password);
        configValues.username=storedPassword.username;
      }
      binding=browserBinding(browser);
      names=[browser.sessionCookie,...browser.sessionCheck.extraCookies??[]];
    } else {
      const [grant]=grants;
      check(grant.type==='network.http' && grant.formLogin);
      const spec=grant.formLogin;
      check(spec.origin===origin && spec.issuer===pin.form.issuer && spec.relay===pin.form.relay);
      const stored=previous?.[pin.form.login];
      check(stored && Object.hasOwn(stored,pin.form.setupKey));
      const {username,password}=stored,setupKey=stored[pin.form.setupKey];
      check(username===oldConfig?.username && [username,password,setupKey].every(value=>
        typeof value==='string' && value.trim() && value.length<=2048));
      check(/^[A-Z2-7]{16,}={0,6}$/i.test(setupKey.replace(/\s/g,'')));
      login={username,password,setupKey};
      configValues.username=username;
      binding=formBinding(spec);
      names=[spec.sessionCookie,...spec.sessionCheck.extraCookies??[]];
    }
    const saved=previous?.[bundle];
    check(saved?.format===format && saved.origin===origin && oldConfig?.origin===origin);
    const subject=saved.user?.id;
    check(typeof subject==='string' && /^[A-Za-z0-9._@-]{1,160}$/.test(subject) &&
      row.account_id===new URL(origin).host+':'+subject);
    check(Array.isArray(saved.cookies) && saved.cookies.length<=100);
    const [value,...extra]=names.map(name=>{
      const matches=saved.cookies.filter((item:unknown)=>typeof item==='object' && item && 'name' in item && item.name===name);
      check(matches.length===1 && validCookie(matches[0].value) && matches[0].expires===undefined);
      return matches[0].value;
    });
    const template=(option?.grants??pkg.declaration.required).find(g=>g.type==='browser' || g.type==='network.http' && g.formLogin);
    const methodBinding=site && template?.type==='browser' ? browserBinding(template) :
      site && template?.type==='network.http' && template.formLogin ? formBinding(template.formLogin) : binding;
    const next=(login?'form-':'login-')+methodBinding.slice(0,20);
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,profile]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      // Recovery stays with this connection and expires on replacement or deletion.
      const recovery={config:row.config_enc,credentials:row.credentials_enc};
      const identity=JSON.stringify([pin.id,next,row.account_id,sourceBinding]);
      check(run(`UPDATE connections SET method_id=?,config_enc=?,credentials_enc=?,policy_identity_enc=?,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        next,encrypt(configValues),encrypt({session:{binding,value,extra,subject},recovery,login,passwordLogin:storedPassword}),encrypt(identity),
        Date.now(),id,row.binding_revision,method).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,origin,names,review,
      ...('form' in pin?{issuer:pin.form.issuer,relay:pin.form.relay}:{passwordPage:pin.browser.passwordPage}),
      notice:'Session retained offline. The owner must approve linked routes and background renewal separately.'};
  }
  if ('worker' in pin) {
    const {digest,method,transfer} = pin.worker;
    check(digest === pkg.digest && row.method_id === method && method !== 'isolated');
    check(!pkg.dependencies.length && !Object.keys(decrypt(row.config_enc) ?? {}).length);
    const features = transfer ? [transfer.feature] : [];
    const grants = selectedGrants(pkg.declaration, features);
    check(grants.some(g=>g.type==='network.http') && grants.every(g=>
      g.type==='storage' || g.type==='secrets.read' ||
      (g.type==='network.http' && g.rules.every(r=>r.handler==='request' && r.incoming))));
    const secrets = grants.filter(g=>g.type==='secrets.read');
    const credentials = decrypt(row.credentials_enc) ?? {};
    const configValues: Record<string,unknown> = {sourceBinding:sha256(pkg.identity)};
    if (transfer) {
      const option = pkg.declaration.optional.find(o=>o.feature===transfer.feature);
      check(option && pkg.previous.features.includes(option.feature) && row.account_id);
      check(secrets.length===1 && secrets[0].name===transfer.secret && option.grants.includes(secrets[0]));
      check(Object.hasOwn(credentials,transfer.field));
      const value = credentials[transfer.field];
      check(typeof value==='string' && value.length>0 && value.length<=32768);
      configValues[featureField(pkg.identity,option)] = true;
      configValues['secret_'+transfer.secret] = JSON.stringify({accountId:row.account_id,value});
      configValues.workerBoundary = workerBoundary(pkg.identity,grants);
    } else {
      check(!row.account_id && !secrets.length && !Object.keys(credentials).length);
    }
    const review = sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc]));
    if (apply !== undefined) {
      check(db.isTransaction && apply===review);
      check(run(`UPDATE connections SET method_id='isolated',config_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        encrypt(configValues),Date.now(),id,row.binding_revision,method).changes===1);
    }
    return {plugin:pin.id,connection:id,method,from:pin.from,to:pin.to,digest,transfer,grants,review};
  }
  if ('apiProfile' in pin) {
    const {digest,method,profile,retained}=pin.apiProfile;
    const grant=pkg.declaration.required[0];
    check(digest===pkg.digest && row.account_id && !pkg.dependencies.length &&
      grant.type==='network.http' && grant.rules.length===1);
    const rule=grant.rules[0],auth=rule.hostApi?.signIn;
    check(rule.hostApi?.profiles && auth);
    const fields=hostFields({id:pin.id,manifest,source});
    const cfg=decrypt(row.config_enc),credentials=decrypt(row.credentials_enc);
    const delegated=method==='service-account';
    check((profile.kind==='service-account')===delegated && row.method_id===(delegated?'service-account':'oauth'));
    check(typeof cfg?.scopes==='string' && sameScopes(cfg.scopes.replaceAll(',',' '),profile.scopes) &&
      (cfg.openapi || undefined)===profile.reference?.url);
    let next;
    if(delegated){
      check(!retained && Object.keys(cfg).every(k=>['subject','scopes','openapi'].includes(k)));
      const {issuer}=serviceKey(credentials.key,cfg.subject,auth.tokenUrl);
      check(row.account_id===issuer+':'+cfg.subject);
      next={subject:cfg.subject};
    } else {
      check(retained && typeof credentials?.accessToken==='string' && credentials.accessToken &&
        sameScopes(credentials.scope,retained) && [...auth.scopes,...profile.scopes].every(s=>retained.includes(s)));
      check(Object.keys(cfg).every(k=>['clientId','clientSecret','scopes','openapi'].includes(k)));
      const personal=method==='personal';
      if(!personal)check(!cfg.clientId && !cfg.clientSecret);
      const {clientId,clientSecret}=personal?cfg:entry.values;
      check(typeof clientId==='string' && /^[a-zA-Z0-9._~-]{1,256}$/.test(clientId) &&
        typeof clientSecret==='string' && clientSecret.length && clientSecret.length<=4096);
      if(!personal)for(const [i,value] of [clientId,clientSecret].entries()){
        const key=fields[i].key;
        check(settings[key]===undefined || settings[key]===value);
        settings[key]=value;
      }
      next={retainedScopes:retained,...(personal?{clientId,clientSecret}:{})};
    }
    const {profiles}=await apiProfileService(pin.id,manifest.name,rule,sha256(pkg.identity),new AbortController().signal,
      settings[fields[0].key],settings[fields[1].key],settings[fields[2].key]);
    const selected=[...profiles].find(([m,p])=>m.id.startsWith(method+'-') && !m.unavailable &&
      JSON.stringify(profile)===JSON.stringify(p))?.[0];
    check(selected);
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,selected.id]));
    if(apply!==undefined){
      check(db.isTransaction && apply===review);
      if(method==='oauth')run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt(settings),pin.id);
      check(run(`UPDATE connections SET method_id=?,config_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        selected.id,encrypt(next),Date.now(),id,row.binding_revision,row.method_id).changes===1);
    }
    return {plugin:pin.id,connection:id,from:pin.from,to:pin.to,method,profile,retained,review};
  }
  if ('fixedAccess' in pin) {
    const {digest,access,scope,retained,application,shared}=pin.fixedAccess;
    check(row.account_id && row.method_id==='oauth' && digest===pkg.digest && !pkg.dependencies.length);
    const grant=pkg.declaration.required[0];
    check(grant.type==='network.http' && grant.rules.length===1);
    const rule=grant.rules[0],auth=rule.hostApi?.signIn;
    check(auth?.access && auth.confidential && !auth.basic);
    const index=auth.access.findIndex(option=>option.scope===scope);
    check(index>=0 && (!auth.access[index].level || auth.access[index].level===access));
    const selected=auth.access[index],fixed=[...auth.scopes,scope,...(selected.additional??[])];
    check(fixed.every(s=>retained.includes(s)) &&
      auth.access.every(option=>fixed.includes(option.scope) || !retained.includes(option.scope)));
    const cfg=decrypt(row.config_enc);
    let credentials=decrypt(row.credentials_enc),linked;
    if (shared) {
      check(!row.credentials_enc && row.account_label && !rule.hostApi?.uploadOrigin);
      linked=one('SELECT * FROM credentials WHERE id=? AND user_id=?',shared.id,row.user_id);
      check(linked?.service_id===shared.service && linked.method_id==='oauth' && linked.status==='ok' &&
        linked.account_id===row.account_id && linked.kind==='oauth' && linked.format==='oauth2/bearer/v1' &&
        linked.config_keys==='["clientId","clientSecret"]');
      const base=new URL(shared.baseUrl);
      check(base.origin===rule.origin && !base.username && !base.password && !base.search && !base.hash &&
        shared.hosts.includes(base.host) && fixed.every(s=>shared.scopes.includes(s)) &&
        (base.pathname==='/' || shared.path===base.pathname || shared.path.startsWith(base.pathname+'/')) &&
        (rule.path===shared.path || rule.path.startsWith(shared.path+'/')) &&
        (!shared.readOnly || selected.readOnly) &&
        (!shared.writes || selected.readOnly || (selected.writes && selected.writes.every(w=>
          shared.writes!.some(old=>old.method===w.method && old.path===w.path)))) &&
        rule.methods.every(m=>(selected.readOnly || (selected.writes && !selected.writes.some(w=>w.method===m))) &&
          !['GET','HEAD'].includes(m) || shared.methods.includes(m)));
      const lifecycle=decrypt(linked.config_enc);
      for(const field of ['clientId','clientSecret']) {
        check(!Object.hasOwn(cfg,field) || cfg[field]===lifecycle[field]);
        cfg[field]=lifecycle[field];
      }
      if (Object.hasOwn(cfg,'__credentialScopes')) {
        check(Array.isArray(cfg.__credentialScopes) && cfg.__credentialScopes.every((s:unknown)=>
          typeof s==='string' && (retained.includes(s) || shared.scopes.includes(s))));
        delete cfg.__credentialScopes;
      }
      credentials=decrypt(linked.credentials_enc);
    }
    check(typeof credentials?.accessToken==='string' && credentials.accessToken && sameScopes(credentials.scope,retained));
    check(cfg?.access===access && Object.keys(cfg).every(key=>['access','clientId','clientSecret'].includes(key)));
    const personal=application==='personal';
    let client=cfg,provider;
    if (!personal) {
      check(!cfg.clientId && !cfg.clientSecret && application.id!==pin.id);
      provider=one('SELECT source,settings_enc FROM plugins WHERE id=? AND enabled=1',application.id);
      const ref=JSON.parse(provider.source);
      const matches=(value:any,sha:string)=>value?.type==='github' && value.repo.toLowerCase()===pin.repo &&
        value.path===application.path && value.commit===sha;
      const stored=decrypt(provider.settings_enc);
      if(application.archivedBy) {
        check(application.archivedBy!==application.commit && matches(ref,application.archivedBy));
        const history=stored?.[recoveryKey];
        check(Array.isArray(history));
        const archived=history.at(-1);
        check(matches(archived?.source,application.commit) && matches(archived?.destination,application.archivedBy));
        client=archived.values;
      } else {
        check(matches(ref,application.commit));
        client=stored;
      }
    }
    const {clientId,clientSecret}=client;
    check(typeof clientId==='string' && /^[a-zA-Z0-9._~-]{1,256}$/.test(clientId) &&
      typeof clientSecret==='string' && clientSecret.length && clientSecret.length<=4096);
    const fields=hostFields({id:pin.id,manifest,source});
    if (!personal) {
      check(fields.length===2);
      for(const [i,value] of [clientId,clientSecret].entries()) {
        const key=fields[i].key;
        check(settings[key]===undefined || settings[key]===value);
        settings[key]=value;
      }
    }
    const {service}=await hostService(pin.id,manifest.name,rule,sha256(pkg.identity),new AbortController().signal,
      personal?undefined:clientId,personal?undefined:clientSecret);
    const prefix=(shared?'linked-':'')+(personal?'personal-':'oauth-')+index+'-';
    const method=service.authMethods.find(m=>m.id.startsWith(prefix) && !m.unavailable);
    check(method);
    let binding;
    if(shared) {
      const context=method.reusable!.context(cfg);
      const original={context,baseUrl:shared.baseUrl,hosts:shared.hosts,scopes:shared.scopes};
      check(context===decrypt(linked.context_enc) &&
        JSON.stringify(original)===JSON.stringify(decrypt(row.credential_binding_enc)));
      binding={context,baseUrl:service.baseUrl,hosts:[new URL(rule.origin).host],scopes:fixed};
    }
    const review=sha256(JSON.stringify([pin,pkg.previous,stamp,installed.settings_enc,provider,method.id,linked]));
    if (apply!==undefined) {
      check(db.isTransaction && apply===review);
      if (!personal) run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt(settings),pin.id);
      const values={retainedScopes:retained,...(shared?{fixedLink:{id:shared.id,service:shared.service,account:row.account_id}}:
        personal?{clientId,clientSecret}:{})};
      check(run(`UPDATE connections SET method_id=?,config_enc=?,credential_binding_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id='oauth'`,
        method.id,encrypt(values),binding?encrypt(binding):null,Date.now(),id,row.binding_revision).changes===1);
    }
    return {plugin:pin.id,connection:id,from:pin.from,to:pin.to,application,access,scope,retained,shared,rule,review};
  }
  check(row.account_id && pin.methods.includes(row.method_id));
  const grant = pkg.declaration.required[0];
  check(grant.type === 'network.http' && grant.rules.length === 1);
  const rule = grant.rules[0];
  check(rule.hostApi && !rule.hostApi.profiles && !rule.hostApi.signIn?.access);
  const delegated = rule.hostApi.serviceAccount;
  if (delegated) {
    check(row.method_id === 'service-account' && pin.methods.length === 1);
    const cfg = decrypt(row.config_enc);
    check(cfg && Object.keys(cfg).every(key => ['subject','access'].includes(key)));
    check(cfg.access === 'readonly' || cfg.access === 'full');
    const choices = delegated.access.filter(a => !!a.readOnly === (cfg.access === 'readonly'));
    check(choices.length === 1);
    const index = delegated.access.indexOf(choices[0]);
    const credentials = decrypt(row.credentials_enc);
    const {issuer} = serviceKey(credentials.key,cfg.subject,delegated.tokenUrl);
    check(row.account_id === issuer + ':' + cfg.subject);
    const {service} = await hostService(pin.id,manifest.name,rule,sha256(pkg.identity),new AbortController().signal);
    const method = service.authMethods.find(m => m.id.startsWith('service-account-'+index+'-'));
    check(method);
    const review = sha256(JSON.stringify([pin,pkg.digest,pkg.previous,stamp,installed.settings_enc,method.id]));
    if (apply !== undefined) {
      check(db.isTransaction && apply === review);
      check(run(`UPDATE connections SET method_id=?,config_enc=?,policy_identity_enc=NULL,updated_at=?
        WHERE id=? AND binding_revision=? AND method_id=?`,
        method.id,encrypt({subject:cfg.subject}),Date.now(),id,row.binding_revision,row.method_id).changes===1);
    }
    return {plugin:pin.id,method:row.method_id,from:pin.from,to:pin.to,access:choices[0],permissions:pin.permissions,review};
  }
  const {clientId, clientSecret} = entry.values;
  const fields = hostFields({id:pin.id, manifest, source});
  const personal = row.method_id === 'token';
  if (!personal) {
    check(fields.length === 2 && typeof clientId === 'string' && clientId.length > 0);
    for (const [i, value] of [clientId, clientSecret].entries()) {
      const key = fields[i].key;
      check(settings[key] === undefined || settings[key] === value);
      if (value !== undefined) {
        check(typeof value === 'string' && value.length <= 4096);
        settings[key] = value;
      }
    }
  }
  const credentials = decrypt(row.credentials_enc);
  const cfg = decrypt(row.config_enc) ?? {};
  check(Object.keys(cfg).every(key => ['scopes','access'].includes(key)));
  check(typeof (personal ? credentials.token : credentials.accessToken) === 'string');
  if (!personal) {
    const scopes = String(credentials.scope ?? cfg.scopes ?? cfg.access ?? '').split(/[ ,]+/).filter(Boolean);
    check(scopes.every(s => rule.hostApi?.signIn?.scopes.includes(s)));
    if (cfg.access !== undefined) { cfg.scopes = cfg.access; delete cfg.access; }
  }
  const {service} = await hostService(pin.id, manifest.name, rule, sha256(pkg.identity), new AbortController().signal, clientId, clientSecret);
  const method = service.authMethods.find(m => m.id.startsWith(row.method_id + '-') && !m.unavailable);
  check(method);
  const review = sha256(JSON.stringify([pin, pkg.digest, pkg.previous, stamp, installed.settings_enc, method.id]));
  if (apply !== undefined) {
    check(db.isTransaction && apply === review);
    if (!personal) run('UPDATE plugins SET settings_enc=? WHERE id=?', encrypt(settings),pin.id);
    check(run('UPDATE connections SET method_id=?,config_enc=?,policy_identity_enc=NULL,updated_at=? WHERE id=? AND binding_revision=?',
      method.id, encrypt(cfg), Date.now(), id, row.binding_revision).changes === 1);
  }
  return { plugin: pin.id, method: row.method_id, from: pin.from, to: pin.to, permissions: pin.permissions, review };
}

// Local operator input only. Group conversions with database-only side effects.
// Rehearse every write under a savepoint, including dependencies between rows.
export async function inspectGroup(input: unknown, apply?: string) {
  check(db.isTransaction);
  const items = z.array(z.strictObject({connection:z.string().min(1).max(128),transition:policy})).min(1).max(500).parse(input);
  check(new Set(items.map(item=>item.connection)).size===items.length);
  check(!items.some(item=>'operation' in item.transition));
  const previews = [];
  for (const item of items) previews.push(await inspectHost(item.transition,item.connection));
  const review = sha256(JSON.stringify([items,previews]));
  check(apply===undefined || apply===review);
  db.exec('SAVEPOINT host_group');
  try {
    for (const item of items) {
      // A previous row may have restored this application's encrypted settings.
      const current = await inspectHost(item.transition,item.connection);
      await inspectHost(item.transition,item.connection,current.review);
    }
    if (!apply) db.exec('ROLLBACK TO host_group');
  } catch (error) {
    db.exec('ROLLBACK TO host_group');
    throw error;
  } finally { db.exec('RELEASE host_group'); }
  return {review, connections:previews.map((p,i)=>({connection:items[i].connection,plugin:p.plugin,method:p.method,from:p.from,to:p.to}))};
}

if (import.meta.main) {
  try {
    const [file,id,flag,code,...extra] = process.argv.slice(2);
    check(file && id && !extra.length && (flag === undefined || (flag === '--apply' && /^[a-f0-9]{64}$/.test(code))));
    const pin = JSON.parse(readFileSync(file, 'utf8'));
    const unlock = lockInstance(config.dataDir);
    try {
      check(config.secretKey || lstatSync(join(config.dataDir,'secret.key')).isFile());
      initKey();
      const group = id === '--group';
      openCurrentDb(!code && !group);
      try {
        if (group && code) {
          const {createUpgradeBackup} = await import('./upgrade-backup.ts');
          console.log('Backup ID',createUpgradeBackup());
        }
        if (code || group) db.exec('BEGIN IMMEDIATE');
        const result = group ? await inspectGroup(pin,code) : await inspectHost(pin,id,code);
        if (code) db.exec('COMMIT');
        console.log(code ? (group ? 'Group migrated.' : 'Connection migrated.') : JSON.stringify(result,null,2));
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
        db.close();
      }
    } finally { unlock(); }
  } catch {
    console.error('Migration stopped. Check the reviewed transition, approved package, independent connection and current review code.');
    process.exitCode = 1;
  }
}
