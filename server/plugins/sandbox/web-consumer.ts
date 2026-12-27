import type {AuthMethod,Connection,Field} from '../api.ts'
import {forbidden} from '../../http.ts'
import {accountClient,accountFormat,checkWebBundle,InteractionRequired,webSubject} from './web-account.ts'
import {deny,type Policy,type Choices} from './web-api-policy.ts'
import {approvedRequest} from './network.ts'

export function accessFields({api,covers,required}:Policy,linked:boolean):Field[] {
  const full = api.custom ? undefined : api.access.find(option =>
    api.access.every(other=>covers(required({access:option.value}),required({access:other.value}))))
  return api.custom?[{key:'scopes',type:'textarea',label:'Permissions',required:true,
    default:(linked?api.custom.linked:api.custom.oauth).join(' '),
    description:linked?'Select permissions already granted to the browser account.':'Enter delegated permissions separated by spaces.'}]
    :[{key:'access',type:'select',label:'Access',fullAccessValue:full?.value,default:api.access[0].value,options:api.access.map(({value,label})=>({value,label}))}]
}

export function webConsumer(policy:Policy,lifetime:AbortSignal,send=approvedRequest,
  obtain?:typeof import('../../credential-providers.ts').obtainCredentials):AuthMethod {
  const {api,linked,source,required,granted,covers,select,check}=policy
  const format=accountFormat(source)
  const {renew,identify}=accountClient(source,lifetime,send)
  type Bundle=ReturnType<typeof checkWebBundle>
  const token=(c:Choices,b:Bundle)=>select(c).origin===source.origin?b:b.resources?.[api.fallback!.backend]
  const valid=(c:Choices,b:Bundle)=>covers(granted(b),required(c))
  const fresh=(c:Choices,b:Bundle)=>(token(c,b)?.expiresAt??0)>Date.now()+120000
  async function load(c:Choices,signal:AbortSignal,forceAuthentication:boolean,subject?:string) {
    signal.throwIfAborted()
    const get=obtain??(await import('../../credential-providers.ts')).obtainCredentials
    const grant=await get(c.authenticationSource,{format,forceAuthentication,signal})
    signal.throwIfAborted()
    if(grant.format!==format || !grant.account?.id || subject && grant.account.id!==subject) return deny()
    const bundle=checkWebBundle(api.account,grant.bundle,grant.account.id)
    const account=await identify(bundle,signal)
    return {account,bundle}
  }
  async function issue(conn:Connection,opts:Parameters<AuthMethod['authorize']>[2]&{target?:URL}) {
    const active=AbortSignal.any([lifetime,opts.signal??lifetime])
    active.throwIfAborted()
    if(!conn.account?.id||conn.methodId!==linked) deny()
    const c=conn.config
    const original=checkWebBundle(api.account,conn.credentials,conn.account?.id)
    let backend=select(c).origin===source.origin?undefined:api.fallback!.backend
    let bundle=original,current=false
    async function acquire(force:boolean) {
      const replacement=await load(c,active,force,webSubject(original))
      const resources=Object.fromEntries(Object.entries(bundle.resources??{}).map(([k,v])=>[k,{...v,expiresAt:0}]))
      bundle={...replacement.bundle,resources:{...resources,...replacement.bundle.resources}}
      current=true
    }
    const refresh=async()=>{
      if(api.relay && bundle.clientId!==api.relay.client) return deny()
      bundle=(await renew(bundle,active,opts.persistCredentials,backend)).bundle
    }
    async function refreshBackend() {
      if(opts.force && !current) try {await acquire(false)} catch(error:any) {
        if(error?.code!=='peer_offline' || active.aborted) throw error
      }
      try {await refresh()} catch(error) {
        if(!(error instanceof InteractionRequired)) throw error
        if(!current) await acquire(false)
        try {if(backend || opts.force || !fresh(c,bundle)) await refresh()} catch(retry) {
          if(!(retry instanceof InteractionRequired)) throw retry
          await acquire(true)
          await refresh()
        }
      }
    }
    if(opts.force || !fresh(c,bundle)) await refreshBackend()
    if(api.relay) {
      const relay=api.relay
      const required=new Set([relay.exchange.audience,...relay.routes.filter(r=>!r.when || opts.target && r.when.includes(opts.target.pathname)).map(r=>r.audience)])
      for(let attempt=0;attempt<2;attempt++) for(const value of required) {
        if(!value) continue
        backend=value
        if(opts.force && !attempt || (bundle.resources?.[value]?.expiresAt??0)<=Date.now()+120000) {
          if(bundle.clientId!==relay.client) return deny()
          await refreshBackend()
        }
      }
    }
    active.throwIfAborted()
    const selected=token(c,bundle)
    if(!selected || !valid(c,bundle)) throw forbidden('The browser account no longer grants the selected permissions')
    return {accessToken:selected.accessToken,tokenType:'Bearer',expiresAt:selected.expiresAt,
      credentials:bundle===original?undefined:bundle}
  }
  return {
    id:linked,name:'Use a browser account',
    fields:[...accessFields(policy,true),{key:'authenticationSource',type:'credential-source',credentialFormat:format,
      label:'Authentication connection',required:true}],
    credentialConsumer:{format,field:'authenticationSource'},
    reusable:{kind:'oauth',format,context:c=>JSON.stringify([format,c.authenticationSource]),configKeys:['authenticationSource'],
      requiredScopes:required,grantedScopes:granted,coversScopes:covers,
      validate:conn=>identify(checkWebBundle(api.account,conn.credentials),lifetime),
      allowRequest(req,conn) {
        try {check(conn.config,req.url,req.method,true);return true} catch {return false}
      },
      applyToken:(req,_conn,t)=>req.headers.set('authorization','Bearer '+t.accessToken)},
    async connect({config,connection}) {
      const {account,bundle}=await load(config,lifetime,false,connection?.methodId===linked?connection.account?.id:undefined)
      if(api.relay && (bundle.clientId!==api.relay.client || config.envelope!==undefined)) return deny()
      const c={...config,backend:api.backend}
      let session=bundle
      if(!valid(c,bundle)&&api.fallback) {
        c.backend=api.fallback.backend
        session=(await renew(bundle,lifetime,undefined,c.backend)).bundle
      }
      if(!valid(c,session)) throw forbidden('Choose permissions already granted to this account')
      return {config:c,account,credentials:session}
    },
    token:issue,
    async authorize(req,conn,opts) {
      check(conn.config,req.url,req.method,true)
      const result=await issue(conn,opts)
      req.headers.set('authorization','Bearer '+result.accessToken)
      if(result.credentials) return {credentials:result.credentials}
    },
  }
}
