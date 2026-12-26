import {z} from 'zod'
import {sha256} from '../../crypto.ts'
import {forbidden} from '../../http.ts'
import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange} from '../../connection-events.ts'
import type {AuthMethod,Connection,ServiceDefinition,ConnectArgs} from '../api.ts'
import type {isolatedPackage} from './approval.ts'
import {featureField,selectedGrants,matchesPath,workerBoundary} from './permissions.ts'
import {runIsolated} from './run.ts'
import {approvedRequest} from './network.ts'
import {forwardStream} from './stream.ts'
import {adapterNetwork,safeHeaders} from './adapter-network.ts'

type Package=ReturnType<typeof isolatedPackage>
type Values=Record<string,unknown>
const fields=z.record(z.string(),z.unknown())
const account=z.strictObject({id:z.string().min(1).max(256).optional(),label:z.string().min(1).max(256)})
const connected=z.strictObject({credentials:fields,config:fields,account})
const authorized=z.strictObject({headers:safeHeaders,credentials:fields.optional()})

function select(keys:string[],input:Values) {
  return Object.fromEntries(keys.filter(k=>Object.hasOwn(input,k)).map(k=>[k,input[k]]))
}

function checked(keys:string[],input:Values) {
  if (!input || Object.keys(input).some(k=>!keys.includes(k))) throw forbidden('Undeclared authentication field')
  return select(keys,input)
}

function chooseOrigin(base:string,tenant?:string,value?:unknown) {
  if (!tenant) return base
  const domain=new URL(base).hostname
  if (typeof value==='string') {
    const label=value.trim().toLowerCase().replace(/^https:\/\//,'').replace(/\/$/,'')
    const bare=label.endsWith('.'+domain)?label.slice(0,-domain.length-1):label
    if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(bare)) return 'https://'+bare+'.'+domain
  }
  throw forbidden('Enter one approved HTTPS subdomain')
}

export function adapterPolicy(pkg:Package,clientId?:string) {
  const grant=pkg.declaration.required[0]
  if (grant.type!=='network.http' || !grant.rules[0].adapter || pkg.dependencies.length) throw forbidden('Invalid adapter')
  const adapter=grant.rules[0].adapter
  const origin=grant.rules[0].origin
  const options=pkg.declaration.optional.filter(o=>pkg.review.candidate.features.includes(o.feature))
    .map(o=>({...o,key:featureField(pkg.identity,o)}))
  function selected(values:Values) {
    return options.filter(o=>values[o.key]===true).map(o=>o.feature)
  }
  function methodId(method:string) {
    const spec=adapter.methods.find(m=>m.id===method)
    if (!spec) throw forbidden('Unapproved sign-in method')
    return 'auth-'+method+'-'+sha256(JSON.stringify([pkg.identity,adapter,spec.redirect?clientId:null])).slice(0,20)
  }
  function bind(method:string,config:Values,credentials:Values,features:string[],target:string) {
    if (features.some(f=>!options.some(o=>o.feature===f))) throw forbidden('Unapproved access')
    checked(adapter.credentials,credentials)
    if (!Object.keys(credentials).length) throw forbidden('Empty credentials')
    const values=checked(adapter.config,config)
    if (adapter.tenant && (values[adapter.tenant]!==target || credentials.origin!==target))
      throw forbidden('Incompatible tenant')
    const grants=selectedGrants(pkg.declaration,features)
    const binding=workerBoundary(pkg.identity,grants)
    return {methodId:methodId(method),
      config:{...values,adapterBinding:binding,adapterOrigin:target,
        ...Object.fromEntries(options.filter(o=>features.includes(o.feature)).map(o=>[o.key,true]))}}
  }
  const choose=(values:Values)=>chooseOrigin(origin,adapter.tenant,adapter.tenant?values[adapter.tenant]:undefined)
  function checkTarget(values:Values,url:URL,method:string) {
    const grants=selectedGrants(pkg.declaration,selected(values))
    if (workerBoundary(pkg.identity,grants)!==values.adapterBinding || choose(values)!==values.adapterOrigin ||
        url.origin!==values.adapterOrigin || url.username || url.password || url.href.includes('#') ||
        url.pathname.includes('//') || /%(?:25|2e|2f|5c|00)/i.test(url.pathname) ||
        [...url.searchParams.keys()].some(k=>/^(?:\$httpmethod|_method)$/i.test(k)) ||
        !grants.some(g=>g.type==='network.http' && g.rules.some(r=>r.methods.some(m=>m===method) &&
          (r.adapterRoute==='prefix'?url.pathname.startsWith(r.path):!url.href.includes('?') && matchesPath(r.path,url.pathname)))))
      throw forbidden('Outside the approved API')
  }
  return {adapter,options,selected,bind,choose,checkTarget,methodId}
}

function active(lifetime:AbortSignal,id:string,signal?:AbortSignal) {
  const changed=new AbortController()
  const off=onConnectionChange(key=>{if (!key||key===id) changed.abort()})
  const access=onAccessChange(()=>changed.abort())
  return {signal:AbortSignal.any([lifetime,changed.signal,...(signal?[signal]:[])]),release(){off();access()}}
}

export function adapterService(id:string,name:string,pkg:Package,lifetime:AbortSignal,
  clientId?:string,secret?:string,offlineAccess=false,send=approvedRequest) {
  const {adapter,options,selected,bind,choose,checkTarget,methodId:identifier}=adapterPolicy(pkg,clientId)
  const base=(conn:Connection)=>choose(conn.config)+adapter.base
  const methods:AuthMethod[]=adapter.methods.map(spec=>{
    const methodId=identifier(spec.id)
    const settings=spec.redirect ? {clientId,offlineAccess} : {}
    async function invoke(action:string,target:string,args:object,signal=lifetime) {
      signal.throwIfAborted()
      const redirect=action==='connect' && spec.redirect
      const result=await runIsolated({
        source:pkg.code,bundle:pkg.bundle,signal,timeoutMs:30000,
        args:{action,methodId:spec.id,settings,...args},
        loginResponse:true,handlerRequest:redirect?undefined:adapterNetwork(adapter,target,
          spec.redirect?clientId:undefined,spec.redirect?secret:undefined,send),
      }).catch(()=>{throw forbidden('Authentication failed. Check your account and sign in again.')})
      signal.throwIfAborted()
      if (result && typeof result==='object' && 'reauthenticationRequired' in result && result.reauthenticationRequired===true)
        throw Object.assign(new Error('Sign in again to renew this connection.'),{reauthenticationRequired:true})
      return result
    }
    function finish(raw:unknown,args:ConnectArgs) {
      const result=connected.safeParse(raw)
      if (!result.success) throw forbidden('Invalid authentication response')
      const {credentials,config,account}=result.data
      const publicResult=JSON.stringify({account,config})
      for (const field of spec.fields) {
        const input=args.config[field.key]
        if (field.type==='secret' && typeof input==='string' && input && publicResult.includes(JSON.stringify(input)))
          throw forbidden('Invalid public account data')
      }
      const target=choose(args.config)
      const binding=bind(spec.id,config,credentials,selected(args.config),target)
      if (args.connection && (args.connection.config.adapterOrigin!==target ||
          (args.connection.account?.id && args.connection.account.id!==account.id))) throw forbidden('Account changed')
      return {config:binding.config,credentials,account}
    }
    function setup(args:ConnectArgs) {
      const target=choose(args.config)
      if (args.connection && args.connection.config.adapterOrigin!==target) throw forbidden('Server changed')
      return {config:select(spec.fields.map(f=>f.key),args.config),features:selected(args.config),
        ...(spec.redirect?{state:args.state,callbackUrl:args.callbackUrl}:{})}
    }
    return {
      id:methodId,name:spec.name,
      description:[spec.description,'The isolated plugin reads the sign-in fields and this connection’s session credentials.'].filter(Boolean).join(' '),
      fields:[...spec.fields,...options.map(o=>({key:o.key,type:'boolean' as const,label:o.reason,default:false}))],
      async connect(args) {
        const result=await invoke('connect',choose(args.config),setup(args))
        if (!spec.redirect) return finish(result,args)
        const step=z.strictObject({redirect:z.string().max(8192),pending:fields}).safeParse(result)
        const url=step.success && URL.parse(step.data.redirect)
        if (!step.success || !url || url.username || url.password || url.hash ||
            url.origin+url.pathname!==adapter.oauth?.authorizeUrl ||
            url.searchParams.getAll('state').length!==1 || url.searchParams.get('state')!==args.state ||
            url.searchParams.getAll('redirect_uri').length!==1 || url.searchParams.get('redirect_uri')!==args.callbackUrl)
          throw forbidden('Invalid sign-in redirect')
        return step.data
      },
      callback:spec.redirect ? async args=>finish(await invoke('callback',choose(args.config),{
        ...setup(args),pending:args.pending,params:args.params,
      }),args) : undefined,
      async authorize(req,conn,opts) {
        checkTarget(conn.config,req.url,req.method)
        if (conn.methodId!==methodId) throw forbidden('Authentication method changed')
        const call=active(lifetime,conn.id,opts.signal)
        try {
          const data=await invoke('authorize',choose(conn.config),{
            config:select(adapter.config,conn.config),credentials:checked(adapter.credentials,conn.credentials),
            features:selected(conn.config),force:!!opts.force,method:req.method,url:req.url.origin+req.url.pathname,
          },call.signal)
          call.signal.throwIfAborted()
          const result=authorized.safeParse(data)
          if (!result.success || !Object.keys(result.data.headers).length ||
              Object.keys(result.data.headers).some(key=>!adapter.headers.includes(key)))
            throw forbidden('Invalid authentication headers')
          for (const key of [...req.headers.keys()]) if (!['accept','content-type','if-match','if-none-match','range'].includes(key)) req.headers.delete(key)
          if (!['GET','HEAD'].includes(req.method)) req.headers.set('content-type','application/json')
          for (const [k,v] of Object.entries(result.data.headers)) req.headers.set(k,v)
          if (result.data.credentials) {
            bind(spec.id,select(adapter.config,conn.config),result.data.credentials,selected(conn.config),choose(conn.config))
            return {credentials:result.data.credentials}
          }
        } finally {call.release()}
      },
    }
  })
  const service:ServiceDefinition={id,name,baseUrl:base,allowedHosts:conn=>[new URL(base(conn)).host],authMethods:methods,
    openapi:pkg.apiReference ? conn=>({...pkg.apiReference,servers:[{url:base(conn)}]}) : undefined}
  function bound(conn:Connection) {
    return methods.some(m=>m.id===conn.methodId) && conn.config.adapterBinding===workerBoundary(pkg.identity,selectedGrants(pkg.declaration,selected(conn.config)))
  }
  async function dispatch(url:URL,method:string,signal?:AbortSignal,scope?:{connection:string;headers?:Headers;values?:Values;body?:string|Uint8Array|null;upload?:unknown}) {
    if (!scope?.values || !scope.headers || scope.upload) throw forbidden('Invalid API request')
    checkTarget(scope.values,url,method)
    const headers=Object.fromEntries(scope.headers)
    if (scope.body!=null) {
      const body=JSON.parse(typeof scope.body==='string'?scope.body:new TextDecoder().decode(scope.body))
      if (body && typeof body==='object' && Object.keys(body).some(k=>k.toLowerCase()==='_method'))
        throw forbidden('Method overrides are unavailable')
    }
    const call=active(lifetime,scope.connection,signal)
    try {
      return await forwardStream(s=>send([{type:'network.connect'}],url.href,s,method,scope.body,undefined,undefined,
        false,undefined,undefined,headers,true),call.signal,call.release,120000,true)
    } catch (error) {call.release();throw error}
  }
  return {service,bound,dispatch}
}
