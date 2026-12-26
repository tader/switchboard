import {profileTransition,profileSnapshot,copyProfile} from './migrate-relay.ts'
import {readFileSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {config} from '../config.ts'
import {one,db,run} from '../db.ts'
import {sha256,encrypt,decrypt} from '../crypto.ts'
import {peerConnection} from '../peers.ts'
import {validateManifest} from './manager.ts'
import {connectionStamp,recoveryKey} from './upgrade-settings.ts'
import {isolatedPackage} from './sandbox/approval.ts'
import {accountFormat,checkWebBundle,webBinding} from './sandbox/web-account.ts'
import {compatibleApplication} from './sandbox/web-api.ts'
import {webPolicy} from './sandbox/web-api-policy.ts'
import {oauthConfig} from './sandbox/web-oauth.ts'
import {hostFields} from './sandbox/host-api.ts'

const key=z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
const digest=z.string().regex(/^[a-f0-9]{64}$/)
const sibling=z.strictObject({id:key,digest,path:z.string().min(1),to:z.string().regex(/^[a-f0-9]{40}$/)})
export const webTransition=z.strictObject({
  digest,method:z.enum(['oauth','device','authentication-source']),service:key,backend:key,target:z.url(),
  owner:sibling.extend({from:z.string().regex(/^[a-f0-9]{40}$/)}),application:z.boolean(),
  profile:profileTransition.optional(),provider:z.union([sibling,z.literal('peer')]).optional(),shared:z.string().min(1).max(128).optional(),
})
function check(value:unknown):asserts value {
  if(!value) throw Error('Incompatible web account transition')
}
function approved(repo:string,expected:z.infer<typeof sibling>) {
  const row=one('SELECT source,settings_enc FROM plugins WHERE id=? AND enabled=1',expected.id)
  const source=JSON.parse(row.source)
  check(source.type==='github'&&source.repo.toLowerCase()===repo&&source.path===expected.path&&source.commit===expected.to)
  const dir=join(config.dataDir,'plugins',expected.id)
  check(lstatSync(dir).isDirectory())
  const manifest=JSON.parse(readFileSync(join(dir,'plugin.json'),'utf8'))
  validateManifest(manifest)
  check(manifest.id===expected.id)
  const pkg=isolatedPackage(dir,manifest,source)
  check(!pkg.review.requiresReview && !pkg.previous?.unrestricted && pkg.digest===expected.digest && pkg.previous?.digest===pkg.digest)
  return {pkg,settings:decrypt(row.settings_enc)??{},row,source,manifest}
}

export function inspectWebApi(pin:{id:string;repo:string;from:string;to:string;webApi:z.infer<typeof webTransition>},
  pkg:ReturnType<typeof isolatedPackage>,row:any,encrypted:string,apply?:string) {
  const {digest,method,service,backend,target,owner,provider,shared,application}=pin.webApi
  const p=webPolicy(pkg)
  const {api,select,source}=p
  check(digest===pkg.digest && row.method_id===method && row.account_id && (api.service===service || api.download?.service===service) && (api.relay?pin.id:api.app?.owner)===owner.id)
  const parent=approved(pin.repo,owner)
  if(owner.id!==pin.id) {
    check(pkg.dependencies.length===1 && pkg.dependencies[0]===owner.id)
    compatibleApplication({identity:parent.pkg.identity,policy:webPolicy(parent.pkg),app:{},references:parent.pkg.references,
      lifetime:new AbortController().signal},pkg.identity,p)
  } else check(!pkg.dependencies.length && owner.digest===digest && owner.from===pin.from && owner.to===pin.to)
  const cfg=decrypt(row.config_enc)??{}
  const fields=hostFields({id:owner.id,manifest:parent.manifest,source:parent.source})
  check(api.relay?!!pin.webApi.profile && !application && !shared && method==='authentication-source':!pin.webApi.profile && fields.length===3)
  let snapshot
  const settings=parent.settings
  if(application) {
    const archive=settings[recoveryKey].at(-1)
    check(archive.source.repo.toLowerCase()===pin.repo && archive.source.path===owner.path && archive.source.commit===owner.from &&
      archive.destination.path===owner.path && archive.destination.repo.toLowerCase()===pin.repo && archive.destination.commit===owner.to)
    for(const [index,name] of ['clientId','clientSecret','tenant'].entries()) {
      const value=archive.values[name]
      if(value===undefined) continue
      const dest=fields[index].key
      check((settings[dest]===undefined || settings[dest]===value) && typeof value==='string' && value.length<=4096 &&
        (index===1 || /^[a-zA-Z0-9._~-]{1,256}$/.test(value)))
      settings[dest]=value
    }
  }
  let binding,credential,context,format,providerStamp
  if(api.mapper || service!==api.service) check(!shared)
  const scope=api.custom?'scopes':'access'
  if(method==='authentication-source') {
    if(api.relay) {
      check(!cfg.backend && backend===api.backend)
      cfg.backend=backend
    }
    check(provider && cfg.backend===backend && Object.keys(cfg).every(k=>[scope,'authenticationSource','backend'].includes(k)))
    if(api.mapper && !cfg.access && api.access.length===1) cfg.access=api.access[0].value
    const resource=select(cfg)
    check(resource.origin+resource.path===target)
    const previous=api.account.format
    format=accountFormat(source)
    let ref=cfg.authenticationSource
    let bundle=decrypt(row.credentials_enc)
    if(api.relay && pin.webApi.profile) {
      const pinProfile=pin.webApi.profile
      snapshot=profileSnapshot(pinProfile,pin.id,bundle)
      cfg.envelope=pinProfile.envelope
      bundle=bundle[cfg.envelope]
      check(bundle?.clientId===api.relay.client)
    }
    if(shared) {
      check(!bundle && !ref)
      credential=one("SELECT * FROM credentials WHERE id=? AND user_id=? AND status='ok'",shared,row.user_id)
      check(credential?.kind==='oauth' && credential.account_id===row.account_id && credential.config_keys==='["authenticationSource"]')
      ref=decrypt(credential.config_enc).authenticationSource
      const old=JSON.stringify([previous,ref])
      context=JSON.stringify([format,ref])
      check(credential.format===previous && decrypt(credential.context_enc)===old ||
        credential.format===format && decrypt(credential.context_enc)===context)
      const was={context:old,baseUrl:target,hosts:[new URL(target).host],scopes:p.required(cfg)}
      check(JSON.stringify(decrypt(row.credential_binding_enc))===JSON.stringify(was))
      binding={...was,context}
      bundle=decrypt(credential.credentials_enc)
    }
    const session=checkWebBundle(api.account,bundle,row.account_id)
    check(p.covers(p.granted(session),p.required(cfg)))
    const auth=one("SELECT * FROM connections WHERE id=? AND user_id=? AND status='ok'",ref,row.user_id)
    check(auth && !one('SELECT 1 FROM connect_flows WHERE connection_id=?',auth.id))
    providerStamp=connectionStamp(auth)
    if(provider==='peer') {
      check(auth.peer_id)
      const entry=peerConnection(row.user_id,auth.peer_id,auth.remote_connection_id)
      check(entry.route.length===1 && entry.credentialProvider?.format===format)
    } else {
      const resolved=webBinding(approved(pin.repo,provider).pkg)
      check(!auth.peer_id && !auth.credential_id && auth.account_id===row.account_id && auth.service_id===provider.id &&
        auth.method_id===resolved.method && auth.browser_profile_id && accountFormat(resolved.rule)===format)
      resolved.validate(decrypt(auth.credentials_enc),auth.account_id)
    }
  } else {
    check(!api.mapper && !shared && !provider && backend===api.backend && target===p.primary && api.app &&
      Object.keys(cfg).every(k=>[scope,'clientId','clientSecret','tenant'].includes(k) && typeof cfg[k]==='string'))
    const saved=decrypt(row.credentials_enc)
    const token=z.string().regex(/^[a-zA-Z0-9._~+/-]+=*$/).max(100000)
    z.strictObject({accessToken:token,refreshToken:token.optional(),scope:z.string().optional(),tokenType:z.string().optional(),
      idToken:z.string().optional(),expiresAt:z.number().optional()}).parse(saved)
    const [clientId,secret,tenant]=fields.map(f=>settings[f.key])
    check(cfg.clientId || application)
    cfg.binding=oauthConfig(p,{clientId,secret,tenant},method,cfg).binding
  }
  const review=sha256(JSON.stringify([pin,snapshot,pkg.previous,connectionStamp(row),encrypted,parent.row.settings_enc,
    parent.pkg.previous,credential,providerStamp,cfg,binding]))
  if(apply!==undefined) {
    check(db.isTransaction && apply===review)
    if(snapshot) copyProfile(snapshot,pkg.identity,row.user_id,row.id)
    if(application) run('UPDATE plugins SET settings_enc=? WHERE id=?',encrypt(settings),owner.id)
    if(credential && credential.format!==format)
      check(run('UPDATE credentials SET format=?,context_enc=?,version=version+1 WHERE id=? AND version=?',
        format,encrypt(context),shared,credential.version).changes===1)
    check(run('UPDATE connections SET method_id=?,config_enc=?,credential_binding_enc=?,policy_identity_enc=NULL,updated_at=? WHERE id=? AND binding_revision=?',
      p.method(method),encrypt(cfg),binding?encrypt(binding):null,Date.now(),row.id,row.binding_revision).changes===1)
  }
  return {plugin:pin.id,connection:row.id,method,service,from:pin.from,to:pin.to,digest,backend,target,owner,provider,shared,application,review}
}
