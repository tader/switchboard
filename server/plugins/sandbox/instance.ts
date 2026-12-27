import {apiProfileService} from './api-profiles.ts'
import {apiContracts} from './api-contracts.ts'
import {webApiService} from './web-api.ts'
import {webAccountService} from './web-account.ts'
import {authorityService} from './authority.ts'
import { passwordLogin } from './browser-password.ts'
import {pairingService} from './pairing.ts'
import {gatewayService} from './gateway-service.ts'
import {profileServices} from './host-profile.ts'
import { workflowPrograms } from './workflow.ts'
import {adapterService} from './auth-adapter.ts'
import { queryWorker } from './session-query.ts'
import { operationWorker } from './operation-browser.ts'
import {hostService} from './host-api.ts'
import { connectionBindings,bindLocal,localInitializers,localDeclarations,deletionGuards,disconnecting } from './local.ts'
import { isolatedDirectory } from '../../local-clients.ts'
import { approvedWatch,liveReceivers,receiveChanges,watchField } from './watch.ts'
import { sharedOAuth } from './shared-oauth.ts'
import { folderContract } from './folder-contract.ts'
import { pluginBrowserProfiles } from '../../browser-profiles.ts'
import { formSignIn, renewFormSession } from './form-login.ts'
import { formBinding, browserSecret, compatibleRefresh, renewSession, browserAttempts, browserBinding, sessionHeader } from './browser.ts'
import { createHash, randomUUID } from 'node:crypto'
import { onAccessChange } from '../../access-events.ts'
import { workerNetwork } from './worker-network.ts'
import { handlerNetwork } from './handler-network.ts'
import { siteOrigin, tenantTemplate, bindTenant, executable, featureField, workerBoundary, forHandler, selectedGrants, type Grant } from './permissions.ts'
import { backgroundPrograms } from './background.ts'
import { resources } from './resources.ts'
import { config } from '../../config.ts'
import { storageFor } from './storage.ts'
import { onConnectionChange } from '../../connection-events.ts'
import { approvedRequest, bearerKey } from './network.ts'
import { z } from 'zod'
import type { AuthMethod, Field, ServiceDefinition, PluginInstance } from '../api.ts'
import type { PluginRecord } from '../manager.ts'
import { forbidden } from '../../http.ts'
import { isolatedPackage } from './approval.ts'
import { bindContracts } from './contracts.ts'
import { registerSessionLinks, shareField } from './session-link.ts'
import { bindRelay, relayField } from './relay.ts'
import { bindViews } from './views.ts'
import { isolatedViews } from '../../view-schema.ts'
import { sharedBearer } from './shared-bearer.ts'
import type { Upload } from './upload.ts'
import { deviceService } from './device-service.ts'
import { bridgeService } from './program-bridge.ts'
import { fixedService } from './fixed-command.ts'
import { forwardStream } from './stream.ts'
import { runIsolated, streamResult } from './run.ts'

// Only the host can register a dispatch function. Never deserialize executable hooks.
type Scope = {methodId?:string;workflow?:ReturnType<ReturnType<typeof workflowPrograms>['bind']>;query?:ReturnType<typeof queryWorker>;operation?:ReturnType<typeof operationWorker>;headers?:Headers;linked?:ReturnType<typeof import('./session-link.ts').linkedSession>;upload?:Upload; sharedToken?:string; streaming?:boolean; user:string; connection:string; origin?:string; session?:Parameters<typeof sessionHeader>[1]; values?:Record<string,unknown>; body?:Uint8Array|string|null}
type Dispatch = (url:URL, method:string, signal?:AbortSignal, scope?:Scope) => Promise<Response>
export const localDispatch = new WeakMap<ServiceDefinition,Dispatch>()

type Helper=(operation:string,input:unknown,signal:AbortSignal)=>Promise<unknown>
const activeLinks=new Set<string>()
const helpers=new WeakMap<PluginInstance,Helper>()
const cancellation=new WeakMap<PluginInstance,()=>void>()
export function cancelIsolated(instance?:PluginInstance) {
  if (instance) cancellation.get(instance)?.()
}

export async function isolatedInstance(p:PluginRecord, denied?:(kind:string)=>void,dependency?:(id:string)=>PluginInstance|undefined,clientSecret?:string,clientId?:string,offlineAccess=false,tenant?:string,appId?:string,appToken?:string):Promise<PluginInstance> {
  const pkg = isolatedPackage(p.dir,p.manifest,p.source)
  if (pkg.previous?.digest !== pkg.digest || pkg.review.requiresReview) throw forbidden('Permission approval required')
  const lifetime = new AbortController()
  const resourceSource=p.source ? p.source.repo.toLowerCase()+'/'+p.source.path : 'manual'
  const sourceBinding = createHash('sha256').update(pkg.identity).digest('hex')
  const origin = 'https://isolated.invalid'
  const features = pkg.review.candidate.features
  const grants = pkg.review.candidate.grants
  if (!grants.every(executable)) {
    throw forbidden('Unsupported permission')
  }
  const options = pkg.declaration.optional.filter(o=>features.includes(o.feature)).map(o=>({
    ...o, field:featureField(pkg.identity,o),
  }))
  const enabled = (values?:Record<string,unknown>)=>options.filter(o=>values?.[o.field]===true).map(o=>o.feature)
  const site=pkg.declaration.connectionSite
  const servers=pkg.tenants?.map(raw=>new URL(raw).origin)
  const pages=new Map(pkg.declaration.tenantPage ? pkg.tenants?.map(raw=>{
    const url=new URL(raw)
    return [url.origin,url.pathname] as const
  }) : [])
  const tenantGrants=(allowed:Grant[],server:unknown)=>{
    if (!pkg.declaration.tenant) return allowed
    if (typeof server!=='string' || !(site ? siteOrigin(site,server)===server : servers?.includes(server))) throw forbidden('Choose an approved server')
    return bindTenant(allowed,server,site?.page??pages.get(server))
  }
  const needsBoundary=(allowed:Grant[])=>allowed.some(g=>g.type==='secrets.read' || g.type==='browser' && (g.operation || g.sessionQuery)) &&
    allowed.some(g=>g.type==='network.http' && g.rules.some(r=>r.incoming))
  const workerBound=(values:Record<string,unknown>)=>{
    const allowed=selectedGrants(pkg.declaration,enabled(values))
    return values.workerBoundary===undefined ? !needsBoundary(allowed) :
      values.workerBoundary===workerBoundary(pkg.identity,allowed)
  }
  const secretNames = [...new Set(grants.flatMap(g=>g.type==='secrets.read' ? [g.name] : []))]
  const rules = grants.flatMap(g => g.type === 'network.http' ? g.rules : [])
  const origins = [...new Set(rules.filter(r=>r.handler!=='request'||r.shareWith).map(r => r.origin))]
  const broad = grants.some(g => g.type === 'network.connect' || g.type === 'network.local')
  function selected(value:unknown, allowed:Grant[]) {
    const active = allowed.flatMap(g=>g.type==='network.http'?g.rules.filter(r=>r.handler!=='request'||r.shareWith):[])
    const any = allowed.some(g=>g.type==='network.connect'||g.type==='network.local')
    if (!active.length && !any) return undefined
    if (!any && origins.length === 1 && value === undefined) return origins[0]
    const parsed = typeof value === 'string' ? URL.parse(value) : null
    if (!parsed || !['https:','http:','ws:','wss:'].includes(parsed.protocol) || parsed.origin !== value ||
        (!any && !active.some(r=>r.origin===parsed.origin))) throw forbidden('Choose an approved server origin')
    return parsed.origin
  }
  let workflows:ReturnType<typeof workflowPrograms>|undefined
  let manager:ReturnType<typeof backgroundPrograms>|undefined
  const guardedStore = (scope:Scope,signal?:AbortSignal)=>{
    const store=storageFor(config.dataDir,pkg.identity,scope.user,scope.connection)
    return (message:unknown)=>{
      lifetime.signal.throwIfAborted()
      signal?.throwIfAborted()
      if (disconnecting.has(scope.connection)) throw forbidden('Disconnect in progress')
      return store(message)
    }
  }
  const describe = {action:'describe'}
  const invoke = (args:object, signal?:AbortSignal, target?:string, scope?:Scope, method='GET', features:string[]=[], grants:Grant[]=[]) => runIsolated({
    // The first worker after unpacking a runtime can incur native translation costs.
    timeoutMs:args===describe ? 15000 : grants.some(g=>g.type==='network.http' && g.rules.some(r=>r.incoming)) ? 30000 : undefined,
    denied,
    helper:async (id,operation,input,signal)=>{
      if (!p.manifest.dependencies?.includes(id)) throw forbidden('Undeclared dependency')
      const instance=dependency?.(id)
      const call=instance && helpers.get(instance)
      if (!call) throw forbidden('Unavailable helper')
      return call(operation,input,signal)
    },
    resources:scope && grants.some(g=>g.type==='program'||g.type==='filesystem') ? resources(config.dataDir,p.id,resourceSource,grants,scope.user,scope.values ?? {},manager ? {connection:scope.connection,manager,workflow:scope.workflow} : undefined) : undefined,
    storage:scope && grants.some(g => g.type === 'storage') ? guardedStore(scope,signal) : undefined,
    source:pkg.code, bundle:pkg.bundle, args:{...args, features, target,
      ...(scope?.operation?{linked:scope.operation.linked}:scope?.linked?.worker?{linked:{origin:scope.linked.worker.origin,account:scope.linked.worker.account,pagePath:site?.page??pages.get(scope.linked.worker.origin)}}:{})},
    secrets:scope ? Object.fromEntries(secretNames.flatMap(name=>{
      if (!grants.some(g=>g.type==='secrets.read' && g.name===name)) return []
      const value = browserSecret(grants,scope.session,name) ?? scope.values?.['secret_'+name]
      return typeof value === 'string' ? [[name,value]] : []
    })) : undefined,
    linkedPostBudget:scope?.linked?.worker?.routes.reduce((n,r)=>r.incoming?.some(m=>m===method)?n+(r.maxPosts??0):n,0),
    handlerStatus:grants.some(g=>g.type==='network.http' && g.rules.some(r=>r.incoming)),
    handlerRequest:scope && !target ? scope.query ?? scope.operation?.request ?? workerNetwork(grants,undefined,method,scope.linked) : undefined,
    upload:!!target && !!scope?.upload,
    get:target && !scope?.upload ? {url:target, method, execute:signal => approvedRequest(grants,target,signal,method,scope?.body,scope?.linked?.cookie ?? sessionHeader(grants,scope?.session,target,method),scope?.values,false,undefined,scope?.linked?.beforeSend)} : undefined,
    signal:signal ? AbortSignal.any([signal,lifetime.signal]) : lifetime.signal,
  })
  // Version one accepts a data-only service description, never an upstream URL or credentials.
  const info = z.strictObject({
    name:z.string().min(1).max(128),
    helpers:z.array(z.string().regex(/^[a-z][a-z0-9._-]{0,95}$/)).max(64).default([]),
    views:isolatedViews.default([]),
    localOperations:localDeclarations.default([]),
    initializeStorage:z.boolean().default(false),
    protectDisconnect:z.boolean().default(false),
    collect:z.boolean().default(false),
    watch:z.boolean().default(false),
    contracts:z.array(z.string().max(128)).max(128).default([]),
    helperOnly:z.boolean().default(false),
  }).parse(await invoke(describe))
  if (grants[0]?.type==='program' && (grants[0].bridge||grants[0].authority)) {
    if (pkg.dependencies.length) throw forbidden('A local bridge must be independent')
    const {service,bound,dispatch}=grants[0].authority?
      authorityService(config.dataDir,p.id,info.name,resourceSource,pkg,lifetime.signal,info.contracts,{clientId,clientSecret,events:offlineAccess,appId,appToken}):
      grants[0].bridge!.pairing?
      deviceService(config.dataDir,p.id,info.name,resourceSource,pkg,lifetime.signal,info.contracts):
      (grants[0].bridge!.gateway?gatewayService:bridgeService)(config.dataDir,p.id,info.name,resourceSource,pkg,lifetime.signal)
    connectionBindings.set(service,bound)
    localDispatch.set(service,dispatch)
    const cancel=()=>lifetime.abort()
    const instance={services:[service],dispose:async()=>cancel()}
    cancellation.set(instance,cancel)
    return instance
  }
  if (grants[0]?.type==='program' && grants[0].fixedCommand) {
    if (pkg.dependencies.length) throw forbidden('A fixed command must be independent')
    const {service,bound,dispatch}=fixedService(config.dataDir,p.id,info.name,resourceSource,sourceBinding,grants[0],lifetime.signal)
    connectionBindings.set(service,bound)
    localDispatch.set(service,dispatch)
    const cancel=()=>lifetime.abort()
    const instance={services:[service],dispose:async()=>cancel()}
    cancellation.set(instance,cancel)
    return instance
  }
  if (rules[0]?.webApi) {
    const {service,bound,dispatch,resolve,download}=await webApiService(p.id,info.name,pkg,lifetime.signal,{clientId,secret:clientSecret,tenant},dependency)
    const contracts=rules[0].webApi.contracts
    if(contracts) service.contracts=apiContracts(contracts,info,pkg.bundle,pkg.identity,lifetime.signal,resolve)
    else if(info.collect || info.contracts.length) throw forbidden('Missing contract permission')
    connectionBindings.set(service,bound)
    localDispatch.set(service,dispatch)
    const cancel=()=>lifetime.abort()
    if(download) {
      connectionBindings.set(download.service,download.bound)
      localDispatch.set(download.service,download.dispatch)
    }
    const instance={services:download?[service,download.service]:[service],dispose:async()=>cancel()}
    cancellation.set(instance,cancel)
    return instance
  }
  if (rules[0]?.webAccount) {
    const {service,bound,dispatch}=webAccountService(p.id,info.name,pkg,lifetime.signal)
    connectionBindings.set(service,bound)
    localDispatch.set(service,dispatch)
    const cancel=()=>lifetime.abort()
    const instance={services:[service],dispose:async()=>cancel()}
    cancellation.set(instance,cancel)
    return instance
  }
  if (rules[0]?.pairing) {
    const {service,bound,dispatch}=pairingService(p.id,info.name,pkg,lifetime.signal)
    connectionBindings.set(service,bound)
    localDispatch.set(service,dispatch)
    const cancel=()=>lifetime.abort()
    const instance={services:[service],dispose:async()=>cancel()}
    cancellation.set(instance,cancel)
    return instance
  }
  if (rules[0]?.profile) {
    const entries=await profileServices(pkg,lifetime.signal,clientId,clientSecret)
    for(const {service,bound,dispatch} of entries) {
      connectionBindings.set(service,bound)
      localDispatch.set(service,dispatch)
    }
    const cancel=()=>lifetime.abort()
    const instance={services:entries.map(e=>e.service),dispose:async()=>cancel()}
    cancellation.set(instance,cancel)
    return instance
  }
  if (rules[0]?.adapter) {
    const {service,bound,dispatch}=adapterService(p.id,info.name,pkg,lifetime.signal,clientId,clientSecret,offlineAccess)
    connectionBindings.set(service,bound)
    localDispatch.set(service,dispatch)
    const cancel=()=>lifetime.abort()
    const instance={services:[service],dispose:async()=>cancel()}
    cancellation.set(instance,cancel)
    return instance
  }
  if (rules[0]?.hostApi) {
    const api=rules[0].hostApi
    const {service,dispatch}=api.profiles?
      await apiProfileService(p.id,info.name,rules[0],sourceBinding,lifetime.signal,clientId,clientSecret,tenant):
      await hostService(p.id,info.name,rules[0],sourceBinding,lifetime.signal,clientId,clientSecret)
    if(api.contracts) {
      service.contracts=apiContracts(api.contracts,info,pkg.bundle,pkg.identity,lifetime.signal,conn=>{
        const match=/^(?:linked-)?(?:personal|oauth)-(\d+)-/.exec(conn.methodId)
        const option=match && api.signIn?.access?.[Number(match[1])]
        if(!option?.level || !service.authMethods.some(m=>m.id===conn.methodId && !m.unavailable)) return
        const scopes=String(conn.credentials.scope??'').split(/\s+/)
        const selected=[option.scope,...(option.additional??[])]
        if(!selected.every(s=>scopes.includes(s))) return
        return {origin:rules[0].origin,access:option.level,backend:'api',scopes:selected}
      })
    } else if(info.collect || info.contracts.length) throw forbidden('Missing contract permission')
    // Host API method IDs already include the source and approved rule.
    connectionBindings.set(service, conn => service.authMethods.some(method => method.id === conn.methodId))
    localDispatch.set(service,dispatch)
    const cancel=()=>lifetime.abort()
    const instance={services:[service],dispose:async()=>cancel()}
    cancellation.set(instance,cancel)
    return instance
  }
  if (info.initializeStorage && !info.localOperations.length) throw forbidden('Missing local operations')
  if (info.protectDisconnect && !info.localOperations.length &&
      (!pkg.declaration.required.some(g=>g.type==='storage') || !rules.some(r=>r.handler==='request')))
    throw forbidden('A disconnect guard requires local operations or a worker with required storage')
  if (info.localOperations.length && (!pkg.declaration.required.some(g=>g.type==='storage') ||
      grants.some(g=>g.type!=='storage') || info.helperOnly || info.contracts.length || info.helpers.length))
    throw forbidden('Local operations require a storage-only plugin')
  if (info.helperOnly && (!info.helpers.length || grants.length || info.views.length || info.contracts.length)) throw forbidden('Pure helpers must have no grants')
  const fields:Field[] = secretNames.map(name=>({key:'secret_'+name,type:'secret',required:pkg.declaration.required.some(g=>g.type==='secrets.read' && g.name===name),label:'Share '+name+' with this plugin',description:'The plugin can read the original value.'}))
  for (const rule of rules) {
    if (!rule.bearer || fields.some(f=>f.key===bearerKey(rule))) continue
    fields.push({key:bearerKey(rule),type:'secret',required:false,label:'Bearer token for '+rule.bearer,
      description:'Sent to '+rule.methods.join(', ')+' '+rule.origin+rule.path+' for '+(rule.handler ?? 'proxy requests')+'. The endpoint may echo the token.'})
  }
  const receive=rules.find(rule=>rule.sessionFrom)
  if (receive && !pkg.declaration.tenant) fields.push({key:'browserConnection',required:true,
    label:'Browser connection from '+receive.sessionFrom,description:'Enter your connection name or ID. Its session will be used for approved routes on '+receive.origin+'.'})
  const watch=info.watch && rules.find(rule=>rule.handler==='watch')
  if (watch) fields.push({key:watchField(watch),type:'boolean',default:false,
    label:'Receive live updates from '+watch.origin+watch.path,
    description:'The plugin processes messages while clients subscribe and for up to 15 minutes after activity ends.'})
  const duplex=rules.filter(r=>r.duplex)
  for (const rule of duplex) fields.push({key:relayField(rule),type:'boolean',default:false,
    label:'Allow two-way WebSocket messages at '+rule.origin+rule.path,
    description:'Clients with this connection can send arbitrary commands, including changes to data. Select at most one relay.'})
  for (const option of options) fields.push({key:option.field,type:'boolean',label:option.reason,default:false,
    ...(option.grants.some(g=>g.type==='program' && g.workflow)?{description:'Share approved browser cookies with a native program running with full server permissions. This program can submit changes.'}:{})})
  for (const root of new Set(grants.flatMap(g=>g.type==='filesystem' ? [g.root] : []))) {
    fields.push({key:'folder_'+root,label:'Folder alias for '+root,required:pkg.declaration.required.some(g=>g.type==='filesystem' && g.root===root),description:'Use the alias assigned by your administrator.'})
  }
  const listings=new Set(grants.flatMap(g=>g.type==='filesystem' && g.listing ? [g.root] : []))
  for (const root of listings) fields.push({key:'list_'+root,type:'boolean',default:false,
    label:'Allow clients to list and read files in '+root,
    description:'Anyone with contract access to this connection can see file names and read file contents.'})
  for (const root of listings) if (grants.some(g=>g.type==='filesystem' && g.root===root && g.clientCreate))
    fields.push({key:'create_'+root,type:'boolean',default:false,
      label:'Allow clients to create files in '+root,
      description:'Requires listing. Clients can add new files, including binary data, but cannot overwrite existing files.'})
  for (const root of listings) if (grants.some(g=>g.type==='filesystem' && g.root===root && g.clientModify))
    fields.push({key:'modify_'+root,type:'boolean',default:false,
      label:'Allow clients to replace and delete files in '+root,
      description:'Requires file creation. Existing contents may be permanently lost.'})
  if (broad) fields.push({key:'origin',type:'text',label:'Server origin including protocol and port'})
  else if (origins.length > 1) fields.push({key:'origin',type:'select',label:'Server',options:origins.map(value=>({value,label:value}))})
  const identify=(page:string,signal:AbortSignal)=>runIsolated({
    source:pkg.code,bundle:pkg.bundle,args:{action:'identify',page},signal
  })
  const attempts = browserAttempts(lifetime.signal,identify)
  const logins = grants.filter(g=>g.type==='browser')
  const browserOptions = options.filter(o=>o.grants.some(g=>g.type==='browser' || (g.type==='network.http' && g.formLogin)))
  if (pkg.declaration.required.filter(g=>g.type==='browser').length>1 ||
      browserOptions.some(o=>o.grants.filter(g=>g.type==='browser').length>1)) {
    throw forbidden('Choose one browser procedure per sign-in method')
  }
  const methods:AuthMethod[] = []
  const requiredLogin = pkg.declaration.required.some(g=>g.type==='browser') || rules.some(r=>r.handler==='request' && r.shareWith)
  const methodServers=new Map<string,string>()
  const destinations=site ? [undefined,...servers??[]] : servers??[undefined]
  function siteFields(id:string,server:string|undefined,inputs:Field[]) {
    if(server) methodServers.set(id,server)
    if(!site || server) return inputs
    methodServers.set(id,tenantTemplate)
    const display=(text:string)=>text.replaceAll(tenantTemplate,'the selected site').replaceAll('/__page__',site.page)
    if(!receive) inputs.unshift({key:'origin',type:'text',required:true,label:'HTTPS site URL',description:'Example: https://site.'+site.domain})
    return inputs.map(f=>({...f,label:display(f.label),description:f.description && display(f.description)}))
  }
  function bindSite(server:string|undefined,config:Record<string,any>,previous?:string) {
    if(!site || server) return server
    const origin=siteOrigin(site,config.origin)
    if(!origin || (previous!==undefined && previous!==origin)) throw forbidden('Choose a valid HTTPS site and keep the original site on reconnect')
    // Route consent is recorded against the concrete destination, never a wildcard.
    if(!receive) {
      const bound=tenantGrants(grants,origin).flatMap(g=>g.type==='network.http'?g.rules:[])
      rules.forEach((rule,i)=>{
        if(rule.shareWith) config[shareField(bound[i])]=config[shareField(rule)]===true
      })
    }
    return origin
  }
  for (const server of destinations) for (const template of [...(requiredLogin ? [] : [undefined]), ...logins]) {
    const login=template && server ? bindTenant([template],server)[0] as typeof template : template
    const routes=server ? tenantGrants(grants,server).flatMap(g=>g.type==='network.http'?g.rules:[]) : rules
    if (login?.sessionCheck && login.mode==='background') continue
    if (login?.oidc && !secretNames.includes(login.oidc.secret)) continue
    const option = browserOptions.find(o=>template && o.grants.includes(template))
    const methodFields = fields.filter(f=>!browserOptions.some(o=>o.field===f.key) &&
      (!login?.oidc || f.key!=='secret_'+login.oidc.secret))
    if ((server || site) && receive) methodFields.push({key:'browserConnection',required:true,
      label:'Browser connection from '+receive.sessionFrom,description:server?'Choose your connection for '+server+'.':'The selected connection determines the site.'})
    const refresh = template && browserOptions.find(o=>o.grants.length===1 && compatibleRefresh(template,o.grants[0]))
    const background=refresh && (server ? bindTenant(refresh.grants,server)[0] : refresh.grants[0])
    if (refresh && background) {
      const grant=background
      if (grant.type==='browser') methodFields.push({key:refresh.field,type:'boolean',default:false,
        label:'Renew expiring sessions in the background',description:grant.start+' can access the internet and local network through this browser profile.'})
    }
    if (login?.passwordForm) methodFields.push(
      {key:'username',label:'Username',required:true},
      {key:'password',label:'Password',type:'secret',required:true,
        description:'Switchboard stores this password and fills it into '+login.start+'. The site can read it.'})
    if (login?.sessionCookie) for (const rule of routes) {
      if (rule.shareWith && rule.origin===new URL(login.start).origin) methodFields.push({
        key:shareField(rule),type:'boolean',default:false,label:'Let '+rule.shareWith+' use this session for '+rule.methods.join(', ')+' '+rule.origin+rule.path,
        description:(rule.peerSession?'A direct peer with authentication sharing can also use this route. The endpoint may echo credentials.':'Only your own linked connections can use this session. The endpoint may echo credentials.')+
          (rule.navigation && rule.incoming?.includes('GET')?' A read can send one XML POST matching the approved navigation template.':'')})
    }
    if (login) methodFields.push({key:'acceptBrowserNetwork',type:'boolean',label:'Allow the browser to reach internet and local network sites',description:'The browser starts at '+login.start+'. Redirects and page resources can contact other sites, including localhost.'+
      (login.sessionQuery ? ' Switchboard uses '+login.sessionQuery.cookies.join(', ')+' only for approved lookups at '+login.sessionQuery.path+'. This checks access without verifying account identity.' : '')+
      (login.operation ? ' Switchboard uses a temporary browser for '+login.operation.page+' and checks the account at '+login.operation.identity.path+'. It copies these cookies: '+login.operation.cookies.join(', ')+'.'+
        (login.operation.localStorage?' It also copies these local storage entries: '+login.operation.localStorage.join(', ')+'.':'') : '')+
      (login.sessionCheck ? ' The plugin reads the account check response from '+new URL(login.sessionCheck.path,login.start).href+'.' : '')+
      (login.oidc ? ' Enable '+login.oidc.secret+' to share ID and refresh tokens from '+login.oidc.issuer+' with the plugin.' : '')})
    const id=login ? 'login-'+browserBinding(login).slice(0,20) :
      server ? 'linked-'+createHash('sha256').update(server).digest('hex').slice(0,20) : 'isolated'
    methods.push({
      id,
      name:(login ? (option?.reason ?? 'Browser sign-in')+' ('+login.mode+')' : 'Local connection')+(server?' · '+server:''),
      fields:siteFields(id,server,methodFields),
      ...(login ? {
        browserProfile:{freshLocal:true,...(login.sessionCheck || login.operation?{verifyReconnectAccount:true}:{})},
        poll:async ({state})=>attempts.poll(state),
        cancel:(pending)=>attempts.cancel(pending?.id),
      } : {}),
      ...(info.localOperations.length || login?.sessionCheck || login?.operation ? { connectionPolicyTarget:()=>sourceBinding } : {}),
      connect:({config:input,browserProfile,state,connection}) => {
        const config:Record<string,any> = {...input}
        const destination=bindSite(server,config,connection?.config.origin)
        const login=template && destination ? bindTenant([template],destination)[0] as typeof template : template
        if (option) config[option.field]=true
        const allowed = tenantGrants(selectedGrants(pkg.declaration,enabled(config)),destination)
        if (login?.oidc) {
          if (!allowed.some(g=>g.type==='secrets.read' && g.name===login.oidc?.secret)) throw forbidden('Enable the session feature for this browser')
          delete config['secret_'+login.oidc.secret]
        }
        for (const grant of allowed) {
          if (grant.type==='secrets.read' && grant.name!==login?.oidc?.secret && !config['secret_'+grant.name]) throw forbidden('Missing shared secret')
          if (grant.type==='filesystem' && !config['folder_'+grant.root]) throw forbidden('Missing folder alias')
        }
        for (const root of listings) {
          if (config['modify_'+root]===true && (config['create_'+root]!==true ||
              !allowed.some(g=>g.type==='filesystem' && g.root===root && g.clientModify)))
            throw forbidden('Enable file creation and approved modification first')
          if (config['create_'+root]===true && (config['list_'+root]!==true ||
              !allowed.some(g=>g.type==='filesystem' && g.root===root && g.clientCreate)))
            throw forbidden('Enable folder listing and the approved creation feature first')
        }
        const password=login?.passwordForm?passwordLogin(config.username,config.password):undefined
        if (password) delete config.password
        const bound:Record<string,any> = {...config,sourceBinding,origin:destination ?? selected(config.origin,allowed)}
        if (login && rules.some(r=>r.handler==='request' && r.shareWith)) bound.origin=new URL(login.start).origin
        if (login?.sessionCheck && refresh && config[refresh.field]===true) {
          if(background?.type==='browser') bound.renewalBinding=browserBinding(destination ? bindTenant(refresh.grants,destination)[0] as typeof background : background)
        }
        if (needsBoundary(allowed))
          bound.workerBoundary=workerBoundary(pkg.identity,allowed)
        if (watch && config[watchField(watch)]===true && (watch.origin!==bound.origin ||
            !allowed.some(g=>g.type==='network.http' && g.rules.includes(watch))))
          throw forbidden('Enable live updates on the selected server first')
        for (const grant of allowed) if (grant.type==='network.http') for (const rule of grant.rules) {
          if (rule.handler==='watch' && config[watchField(rule)]!==true) continue
          if (rule.bearer && rule.origin===bound.origin && !config[bearerKey(rule)]) throw forbidden('Missing endpoint token')
        }
        const chosen=duplex.filter(rule=>config[relayField(rule)]===true)
        if (chosen.length>1 || chosen.some(rule=>rule.origin!==bound.origin ||
            !allowed.some(g=>g.type==='network.http' && g.rules.includes(rule)))) throw forbidden('Choose one enabled relay on the selected server')
        if (login) {
          if (!browserProfile || input.acceptBrowserNetwork!==true || allowed.filter(g=>g.type==='browser' && !compatibleRefresh(login,g)).length!==1) throw forbidden('Approve one browser sign-in on this device')
          return attempts.begin(state,browserProfile,login,bound,password)
        }
        if (info.localOperations.length) {
          if (connection && (connection.config.sourceBinding!==sourceBinding || !connection.account?.id))
            throw forbidden('Migrate the existing local connection before reconnecting')
          return {credentials:{},config:bound,account:connection?.account ?? {id:randomUUID(),label:info.name}}
        }
        return {credentials:{},config:bound}
      },
      authorize:async (request,connection,opts) => {
        lifetime.signal.throwIfAborted()
        if (connection.config.sourceBinding !== sourceBinding) throw forbidden('Reconnect after a plugin source change')
        const destination=server ?? (site ? connection.config.origin : undefined)
        const login=template && destination ? bindTenant([template],destination)[0] as typeof template : template
        if (!login || !refresh || connection.config[refresh.field]!==true || !connection.config.origin) return
        const allowed=tenantGrants(selectedGrants(pkg.declaration,enabled(connection.config)),destination)
        const target=selected(connection.config.origin,allowed)+request.url.pathname+request.url.search
        const changed=new AbortController()
        const off=onConnectionChange(id=>{ if (!id || id===connection.id) changed.abort() })
        const offAccess=onAccessChange(()=>changed.abort())
        try {
          const signal=AbortSignal.any([lifetime.signal,changed.signal,...(opts.signal?[opts.signal]:[])])
          const session=await renewSession(login,forHandler(allowed),connection.credentials.session,target,request.method,
            ()=>pluginBrowserProfiles(p.id).forConnection(connection),signal)
          if (session) return {credentials:{session}}
        } finally {off();offAccess()}
      },
    })
  }
  for (const server of destinations) for (const option of browserOptions) {
    const grant=(server ? tenantGrants(option.grants,server) : option.grants)[0]
    if (grant.type!=='network.http' || !grant.formLogin) continue
    const spec=grant.formLogin
    const binding=formBinding(spec)
    const id='form-'+binding.slice(0,20)
    const methodFields:Field[]=[
      {key:'username',label:'Username',required:true},
      {key:'password',label:'Password',type:'secret'},
      {key:'setupKey',label:'Authenticator setup key',type:'secret',description:'Use a Base32 setup key. Switchboard generates a six-digit code on this device.'},
      {key:'acceptForm',type:'boolean',label:'Send the username, password and one-time code to '+spec.issuer,
        description:'Sign in to '+spec.origin+(spec.relay?' through '+spec.relay:'')+'. The plugin reads the account page at '+spec.origin+spec.sessionCheck.path+'.'},
      {key:'renewForm',type:'boolean',default:false,label:'Store both factors for automatic sign-in',
        description:'The password and authenticator setup key are encrypted together on this instance. Anyone with access to both can sign in as you.'},
      ...fields.filter(f=>!browserOptions.some(o=>o.field===f.key)),
    ]
    for (const g of server ? tenantGrants(grants,server) : grants) if (g.type==='network.http') for (const rule of g.rules) {
      if (!rule.shareWith) continue
      methodFields.push({key:shareField(rule),type:'boolean',default:false,
        label:'Let '+rule.shareWith+' use this session for '+rule.methods.join(', ')+' '+rule.origin+rule.path,
        description:(rule.peerSession?'A direct peer with authentication sharing can also use this route. ':'')+'The endpoint may echo credentials.'+(rule.navigation && rule.incoming?.includes('GET')?
          ' A read can send one XML POST matching the approved navigation template.':'')})
    }
    const baseSpec=spec
    methods.push({
      id,name:'Password and authenticator code'+(site && !server?'':' · '+spec.origin),fields:siteFields(id,server,methodFields),
      connectionPolicyTarget:()=>sourceBinding,
      async connect({config,connection}) {
        const destination=bindSite(server,config,connection?.config.origin)
        const spec=destination ? {...baseSpec,origin:destination} : baseSpec
        const binding=formBinding(spec)
        if (config.acceptForm!==true || (connection && (connection.methodId!==id ||
            connection.config.sourceBinding!==sourceBinding || connection.config.origin!==spec.origin ||
            connection.credentials.session?.binding!==binding || !connection.account?.id)))
          throw forbidden('Approve this sign-in method and keep the original account and destination')
        const {password,setupKey,...publicConfig}=config
        const saved=connection?.credentials.login
        if (saved && config.username!==saved.username && (!password || !setupKey))
          throw forbidden('Enter both factors for the selected username')
        const login={username:config.username,password:password??saved?.password,setupKey:setupKey??saved?.setupKey}
        if (!login.password || !login.setupKey) throw forbidden('Enter a password and an authenticator setup key')
        const {session,account}=await formSignIn(spec,login,identify,lifetime.signal,connection?.account?.id)
        return {credentials:{session,...(config.renewForm===true?{login}:{})},account,
          config:{...publicConfig,origin:spec.origin,sourceBinding,[option.field]:true}}
      },
      authorize(){ throw forbidden('Use a linked connection') },
    })
  }
  if (requiredLogin && !methods.length) throw forbidden('Approve a sign-in method for this service')
  const oauth=await sharedOAuth(grants,sourceBinding,lifetime.signal,clientSecret)
  const reusable=pkg.declaration.optional.length ? undefined : oauth ?? sharedBearer(grants,sourceBinding,lifetime.signal)
  if (oauth) methods.splice(0,methods.length,oauth)
  else if (reusable) methods.push(reusable)
  async function localHandler(handler:string,args:object,readOnly:boolean,user:string,connection:string,methodId:string,values:Record<string,unknown>,
    session:Scope['session'],active:AbortSignal,check:()=>void|Promise<void>) {
    if (methodId!==reusable?.id && values.sourceBinding!==sourceBinding) throw forbidden('Reconnect after a plugin source change')
    const features=enabled(values)
    const allowed=selectedGrants(pkg.declaration,features)
    const store=allowed.some(g=>g.type==='storage') ? storageFor(config.dataDir,pkg.identity,user,connection) : undefined
    const changed=new AbortController()
    const off=onConnectionChange(id=>{if (!id || id===connection) changed.abort()})
    const offAccess=onAccessChange(()=>changed.abort())
    const signal=AbortSignal.any([active,lifetime.signal,changed.signal])
    try {
      const server=selected(values.origin,allowed)
      const handlerRequest=handlerNetwork(handler,readOnly,server,allowed,values,session,check)
      if (handler==='collect' && !handlerRequest) throw Object.assign(Error('Collection disabled'),{code:'collector_not_supported'})
      const result=await runIsolated({
        source:pkg.code,bundle:pkg.bundle,denied,args:{...args,features},signal,
        handlerRequest,
        storage:store ? async message=>{
          await check()
          signal.throwIfAborted()
          if (!readOnly && disconnecting.has(connection)) throw forbidden('Disconnect in progress')
          if (readOnly && !['get','getMany'].includes((message as {op:string}).op)) throw forbidden('Read-only operation')
          return store(message)
        } : undefined,
      })
      await check()
      signal.throwIfAborted()
      return result
    } finally { off();offAccess() }
  }
  const service:ServiceDefinition = {
    views:bindViews(info.views,(handler,args,ctx,owner,readOnly)=>{
      const {storageKey,id,methodId}=ctx.binding
      const directory=info.localOperations.length ? {storageKey,...isolatedDirectory(owner.user,id,storageKey)} : {}
      return localHandler(handler,{...args,...directory},readOnly,owner.user,id,methodId,owner.config,owner.session,ctx.signal,ctx.checkAccess)
    }),
    contracts:bindContracts(info.contracts,(handler,args,ctx,user,readOnly)=>
      localHandler(handler,args,readOnly,user,ctx.connection.id,ctx.connection.methodId,ctx.connection.config,ctx.connection.credentials?.session,ctx.signal,ctx.checkAccess!),
      info.collect && rules.some(rule=>rule.handler==='collect'),watch ? {
        receive:(ctx,publish)=>receiveChanges(ctx,sourceBinding,lifetime.signal,
          selectedGrants(pkg.declaration,enabled(ctx.connection.config)),publish),
        transform:(message,checkpoint,signal)=>runIsolated({
          source:pkg.code,bundle:pkg.bundle,denied,signal,args:{action:'watch',message,checkpoint},
        }),
      } : undefined),
    openapi:pkg.apiReference && {...pkg.apiReference,servers:[{url:origin}]},
    id:p.id, name:info.name, baseUrl:origin, allowedHosts:['isolated.invalid'],authMethods:methods,
  }
  connectionBindings.set(service, conn => methods.some(method => method.id === conn.methodId) &&
    (!pkg.declaration.tenant || (site && methodServers.get(conn.methodId)===tenantTemplate
      ? !!conn.config.origin && siteOrigin(site,conn.config.origin)===conn.config.origin
      : methodServers.get(conn.methodId)===conn.config.origin)) &&
    (conn.methodId === reusable?.id || (conn.config.sourceBinding === sourceBinding && workerBound(conn.config))))
  bindLocal(service,info.localOperations,(args,ctx,readOnly)=>
    localHandler('local',args,readOnly,ctx.user,ctx.conn.id,ctx.conn.methodId,ctx.conn.config,undefined,ctx.signal,ctx.checkAccess))
  if (info.initializeStorage) localInitializers.set(service,async (user,id,storageKey)=>{
    let batch:unknown
    const ready=await runIsolated({
      source:pkg.code,bundle:pkg.bundle,denied,signal:lifetime.signal,args:{action:'initialize',storageKey,features:[]},
      storage(message) {
        const part=message as {area:string;op:string}
        if (batch || part.area!=='persistent' || part.op!=='batch') throw forbidden('Expected one persistent batch')
        batch=message
        return true
      },
    })
    if (!batch || ready!==true) throw forbidden('Local initialization failed')
    return ()=>{
      lifetime.signal.throwIfAborted()
      if (storageFor(config.dataDir,pkg.identity,user,id)(batch)!==true) throw forbidden('Storage initialization conflict')
    }
  })
  if (info.protectDisconnect) deletionGuards.set(service,async (user,conn,storageKey)=>{
    const allowed=await localHandler('disconnect',{action:'canDisconnect',storageKey},true,
      user,conn.id,conn.methodId,conn.config,undefined,lifetime.signal,()=>lifetime.signal.throwIfAborted())
    if (allowed!==true) throw forbidden(info.localOperations.length
      ? 'Empty the local data in the connection view before disconnecting'
      : 'Resolve pending operations before disconnecting')
  })
  if (watch) liveReceivers.set(service,conn=>!lifetime.signal.aborted &&
    !!approvedWatch(conn,sourceBinding,selectedGrants(pkg.declaration,enabled(conn.config))))
  if (listings.size) {
    const folders=folderContract(config.dataDir,p.id,resourceSource,sourceBinding,lifetime.signal,
      values=>selectedGrants(pkg.declaration,enabled(values)))
    const other=service.contracts
    service.contracts=other ? {...other,operations:{...other.operations,...folders.operations},
      available:async conn=>[...await other.available(conn),...await folders.available(conn)]} : folders
  }
  registerSessionLinks(service,rules,sourceBinding,lifetime.signal,values=>tenantGrants(selectedGrants(pkg.declaration,enabled(values)),values.origin),
    async (conn,allowed,rule,signal)=>{
      const form=allowed.flatMap(g=>g.type==='network.http' && g.formLogin?[g.formLogin]:[])
        .find(spec=>formBinding(spec)===conn.credentials.session?.binding)
      const login=allowed.find(g=>g.type==='browser' && g.mode==='interactive' && g.sessionCheck &&
        browserBinding(g)===conn.credentials.session?.binding)
      if (!form && (!login || login.type!=='browser' || !allowed.some(g=>compatibleRefresh(login,g) &&
          browserBinding(g)===conn.config.renewalBinding))) return
      const changed=new AbortController()
      const off=onConnectionChange(id=>{ if (!id || id===conn.id) changed.abort() })
      const offAccess=onAccessChange(()=>changed.abort())
      try {
        if (form) {
          if (conn.config.renewForm!==true || !conn.account?.id || !conn.credentials.login ||
              conn.methodId!=='form-'+formBinding(methodServers.get(conn.methodId)===tenantTemplate?{...form,origin:tenantTemplate}:form).slice(0,20)) return
          return await renewFormSession(form,conn.credentials.session,conn.credentials.login,conn.account.id,identify,
            AbortSignal.any([signal,changed.signal,lifetime.signal]))
        }
        if (!login || login.type!=='browser') return
        return await renewSession(login,allowed,conn.credentials.session,rule.origin+rule.path,rule.methods[0],
          ()=>pluginBrowserProfiles(p.id).forConnection(conn),
          AbortSignal.any([signal,changed.signal,lifetime.signal]),identify,undefined,conn.credentials.passwordLogin)
      } finally {off();offAccess()}
    },methodServers)
  if (duplex.length) bindRelay(service,lifetime.signal,sourceBinding,values=>selectedGrants(pkg.declaration,enabled(values)))
  if (grants.some(g=>g.type==='program' && g.workflow)) workflows=workflowPrograms(config.dataDir,p.id,resourceSource)
  if (grants.some(g=>g.type==='program' && g.background)) manager=backgroundPrograms()
  localDispatch.set(service,async (url,method,signal,scope) => {
    if (info.localOperations.length) throw forbidden('Use local operations')
    if (scope && disconnecting.has(scope.connection)) throw forbidden('Disconnect in progress')
    if (url.origin !== origin || !['GET','HEAD','POST','PUT','PATCH','DELETE'].includes(method)) throw forbidden('Unsupported isolated operation')
    if (scope?.sharedToken!==undefined) {
      if (!reusable) throw forbidden('Credential sharing unavailable')
      const tokenRule=rules.find(rule=>rule.path===url.pathname && rule.methods.some(m=>m===method))
      if (!tokenRule) throw forbidden('Credential destination denied')
      scope={...scope,values:{[bearerKey(tokenRule)]:scope.sharedToken}}
    }
    if (scope?.values && !workerBound(scope.values)) throw forbidden('Review changed permissions before using this connection')
    const activeFeatures = enabled(scope?.values)
    const effective = tenantGrants(selectedGrants(pkg.declaration,activeFeatures),scope?.origin)
    const server = selected(scope?.origin,effective)
    const worker=rules.some(r=>r.handler==='request')
    if (worker && rules.some(r=>r.shareWith)) throw forbidden('Use a linked connection')
    if (worker && receive && !scope?.linked?.worker) throw forbidden('Bound browser session required')
    const lookup=effective.find(g=>g.type==='browser' && g.sessionQuery)
    if (lookup?.type==='browser' && lookup.sessionQuery) {
      if (!scope?.session?.queryValues || scope.session.binding!==browserBinding(lookup) ||
          !scope.values || !workerBound(scope.values) || scope.values.sourceBinding!==sourceBinding || scope.linked)
        throw forbidden('Reconnect the lookup browser')
      scope={...scope,query:queryWorker(new URL(lookup.start).origin,lookup.sessionQuery,
        scope.session.queryValues,scope.session.expires,effective,method)}
    }
    const browser=effective.find(g=>g.type==='browser' && g.operation)
    if (browser?.type==='browser' && browser.operation) {
      if (!scope?.session?.operation || !scope.session.subject || scope.session.binding!==browserBinding(browser) ||
          !scope.values || !workerBound(scope.values) || scope.values.sourceBinding!==sourceBinding || scope.linked)
        throw forbidden('Reconnect the operation browser')
      if (!effective.some(g=>g.type==='network.http' && g.rules.some(r=>r.incoming?.some(m=>m===method))))
        throw forbidden('Incoming method denied')
      scope={...scope,operation:operationWorker(browser,scope.session.operation,scope.session.subject,effective,method,url.pathname)}
    }
    let body:unknown
    if (worker && scope?.upload) throw forbidden('Only buffered requests are supported')
    if (worker && method!=='GET') {
      if (!scope?.operation && !scope?.query && !workerNetwork(effective,undefined,method,scope?.linked)) throw forbidden('Incoming method denied')
      if (scope?.body!=null) {
        if (Buffer.byteLength(scope.body)>65536) throw forbidden('Request too large')
        try { body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(scope.body))) }
        catch { throw forbidden('Expected JSON') }
      }
    }
    if (scope?.query && scope.session?.queryValues && workflows) {
      scope.workflow=workflows.bind(effective,{user:scope.user,connection:scope.connection,method,url,body,
        values:scope.session.queryValues,expires:scope.session.expires})
    }
    const allowed = forHandler(effective,worker?'request':undefined)
    const allPaths = allowed.some(g=>g.type==='network.connect'||g.type==='network.local')
    const rule = allowed.flatMap(g=>g.type==='network.http'?g.rules:[]).find(r => r.origin === server && r.path === url.pathname && r.methods.some(m=>m===method))
    if (server && !allPaths && !rule && method !== 'GET') throw forbidden('Unsupported isolated operation')
    const target = server && (rule || allPaths) ? server + url.pathname + url.search : undefined
    if (rule?.sessionFrom && (!scope?.linked || url.search || method!=='GET')) throw forbidden('Bound browser session required')
    const link=scope?.operation?.linked ?? scope?.linked?.worker
    const lock=scope && link && JSON.stringify([scope.user,link.origin,link.account?.id??scope.linked?.id])
    if (lock) {
      if (activeLinks.has(lock)) return Response.json({error:'A linked operation is already in progress.'},{status:409})
      activeLinks.add(lock)
    }
    const binding = new AbortController()
    const offAccess = onAccessChange(()=>binding.abort())
    const off = onConnectionChange(id=>{ if (!id || id===scope?.connection || id===scope?.linked?.id) binding.abort() })
    let handedOff=false
    const release=()=>{if(lock)activeLinks.delete(lock);off();offAccess()}
    try {
      const active = AbortSignal.any([binding.signal,lifetime.signal,...(scope?.linked?[scope.linked.lifetime]:[]),...(signal?[signal]:[])])
      const result = await invoke({ action:'request', uploadLength:scope?.upload?.length, method, body, path:url.pathname, query:[...url.searchParams] },active,target,scope,method,activeFeatures,allowed)
      lifetime.signal.throwIfAborted()
      active.throwIfAborted()
      if (result===streamResult && target) {
        if (!scope?.streaming) throw forbidden('Streaming requires direct proxy access')
        const response=await forwardStream(s=>approvedRequest(allowed,target,s,method,scope?.body,
          scope?.linked?.cookie ?? sessionHeader(allowed,scope?.session,target,method),scope?.values,true,scope?.upload,scope?.linked?.beforeSend),active,release,scope?.upload ? 120_000 : 10_000)
        handedOff=true
        return response
      }
      if (scope?.upload) throw forbidden('Plugin did not accept the upload')
      if (worker && result && typeof result==='object' && 'workerError' in result) {
        const err=z.strictObject({workerError:z.object({
          status:z.union([z.literal(400),z.literal(403),z.literal(404),z.literal(409),z.literal(413),z.literal(422),z.literal(502)]),
          message:z.string().min(1).max(512),
        })}).parse(result).workerError
        return Response.json({error:err.message},{status:err.status})
      }
      return Response.json(result)
    } finally {
      try { await scope?.operation?.close() }
      finally { if (!handedOff) release() }
    }
  })
  let stopped:Promise<void>|undefined
  const cancel=()=>{
    lifetime.abort()
    stopped ??= Promise.all([manager?.dispose(),workflows?.dispose()]).then(()=>undefined)
  }
  const instance:PluginInstance={services:info.helperOnly ? [] : [service],dispose:async()=>{ cancel(); await stopped }}
  if (info.helpers.length) helpers.set(instance,async (operation,input,signal)=>{
    if (!info.helpers.includes(operation)) throw forbidden('Unknown helper operation')
    // A pure call gets neither plugin’s grants, credentials, connection data nor further calls.
    return runIsolated({source:pkg.code,bundle:pkg.bundle,denied,
      args:{action:'helper',operation,input,features:[]},signal:AbortSignal.any([signal,lifetime.signal])})
  })
  cancellation.set(instance,cancel)
  return instance
}
