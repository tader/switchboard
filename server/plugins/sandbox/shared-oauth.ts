import {createHash} from 'node:crypto'
import {forbidden} from '../../http.ts'
import type {PluginRecord} from '../manager.ts'
import type {AuthMethod,Field} from '../api.ts'
import {matchesHttp,permissionSchema,type Grant} from './permissions.ts'
import {approvedRequest,bearerKey} from './network.ts'

async function readJson(response:Response,signal:AbortSignal) {
  if ((!response.ok && response.status!==400) || !response.body) throw forbidden('OAuth request rejected')
  const chunks:Buffer[]=[]
  let size=0
  for await (const chunk of response.body) {
    signal.throwIfAborted()
    size+=chunk.byteLength
    if (size>65536) throw forbidden('OAuth response too large')
    chunks.push(Buffer.from(chunk))
  }
  signal.throwIfAborted()
  try {
    const data=JSON.parse(Buffer.concat(chunks).toString())
    if (data && typeof data==='object' && !Array.isArray(data)) return data
  } catch { /* Do not include response bytes in errors. */ }
  throw forbidden('Invalid OAuth response')
}

// Only the host may define this settings namespace. The key binds the
// administrator's input to the exact source and reviewed destinations.
export const oauthPrefix='sbOAuth_'
export function oauthSetting(p:PluginRecord):Field|undefined {
  if (!p.manifest.permissions || p.manifestError) return
  const parsed=permissionSchema.safeParse(p.manifest.permissions)
  if (!parsed.success) return
  const grant=parsed.data.required[0]
  if (grant?.type!=='network.http') return
  const oauth=grant.rules[0].oauth
  if (!oauth?.confidential) return
  const context=[p.id,p.source?.repo.toLowerCase(),p.source?.path,grant.rules.map(bearerKey).sort()]
  return {
    key:oauthPrefix+createHash('sha256').update(JSON.stringify(context)).digest('hex'),
    label:'OAuth client secret for '+oauth.clientId,type:'secret',
    description:'Only Switchboard sends this secret to '+oauth.tokenUrl+'. Leave blank to keep the current secret.',
  }
}

// The token endpoint is reachable only from the host's OAuth transport.
// Its grant never enters the worker's request or streaming dispatch.
export async function sharedOAuth(grants:Grant[],sourceBinding:string,lifetime:AbortSignal,clientSecret?:string):Promise<AuthMethod|undefined> {
  const grant=grants[0]
  if (grants.length!==1 || grant?.type!=='network.http') return
  const rule=grant.rules[0]
  const oauth=rule.oauth
  if (!oauth) return
  if (oauth.confidential && !clientSecret) {
    const unavailable='An administrator must configure the OAuth client secret in plugin settings.'
    const deny=()=>{throw forbidden(unavailable)}
    return {id:'oauth-unconfigured',name:'OAuth sign-in',unavailable,connect:deny,authorize:deny}
  }
  const {authorizationCode,OAuthError}=await import('../../../plugins/oauth2/index.ts')
  lifetime.throwIfAborted()
  const key=grant.rules.length===1 ? bearerKey(rule) :
    createHash('sha256').update(JSON.stringify(grant.rules.map(bearerKey).sort())).digest('hex')
  const target=grant.rules.map(r=>r.methods.join('/')+' '+r.origin+r.path).join(', ')
  const identity={...rule,path:oauth.identityPath,methods:['GET'] as ['GET'],query:[]}
  const identityGrant:Grant={type:'network.http',rules:[identity]}
  const accountUrl=rule.origin+oauth.identityPath
  const endpoint=new URL(oauth.tokenUrl)
  const tokenGrant:Grant={type:'network.http',rules:[{
    origin:endpoint.origin,path:endpoint.pathname,local:rule.local,methods:['POST'],query:[],
  }]}
  const id='oauth-'+createHash('sha256').update(sourceBinding+key).digest('hex').slice(0,40)
  const deadline=()=>AbortSignal.any([lifetime,AbortSignal.timeout(10000)])
  const method=authorizationCode({
    ...oauth,id,name:'OAuth sign-in',clientSecret:oauth.confidential?clientSecret:undefined,
    description:'Sign in at '+oauth.authorizeUrl+' with client '+oauth.clientId+' for '+oauth.scopes.join(', ')+
      '. Switchboard exchanges and refreshes tokens at '+oauth.tokenUrl+' and sends the access token to '+target+
      ' and the account check at '+accountUrl+'.',
    reusable:{
      context:()=>key,
      allowRequest:(req,conn)=>!lifetime.aborted && conn.methodId===id &&
        req.url.origin==='https://isolated.invalid' && !req.url.hash &&
        matchesHttp(grants,rule.origin+req.url.pathname+req.url.search,req.method,rule.local),
    },
    async exchange(form) {
      const signal=deadline()
      const response=await approvedRequest([tokenGrant],oauth.tokenUrl,signal,'POST',form)
      const data=await readJson(response,signal)
      if (clientSecret && [data.access_token,data.refresh_token].includes(clientSecret)) throw forbidden('Invalid OAuth response')
      if (data.error==='invalid_grant') throw new OAuthError('invalid_grant')
      if (!response.ok || data.error || typeof data.access_token!=='string' || !/^[a-zA-Z0-9._~+/-]+=*$/.test(data.access_token) ||
          (data.token_type!==undefined && String(data.token_type).toLowerCase()!=='bearer') ||
          (data.refresh_token!==undefined && typeof data.refresh_token!=='string') ||
          (data.expires_in!==undefined && (!Number.isSafeInteger(Number(data.expires_in)) || Number(data.expires_in)<=0)) ||
          (data.scope!==undefined && (typeof data.scope!=='string' ||
            !oauth.scopes.every(s=>data.scope.split(' ').includes(s)) ||
            !data.scope.split(' ').every((s:string)=>oauth.scopes.includes(s))))) throw forbidden('Invalid OAuth token or permissions')
      return Response.json(data)
    },
    async identify(credentials) {
      const signal=deadline()
      const response=await approvedRequest([identityGrant],accountUrl,signal,'GET',undefined,undefined,
        {[bearerKey(identity)]:credentials.accessToken})
      const account=await readJson(response,signal)
      const subject=account.sub??account.id
      if (typeof subject!=='string' || !/^[A-Za-z0-9._:@-]{1,200}$/.test(subject) ||
          subject===clientSecret || subject===credentials.accessToken || subject===credentials.refreshToken) throw forbidden('Cannot verify OAuth account')
      return {id:subject,label:subject}
    },
  })
  // Separate format prevents conventional OAuth bundles from being linked.
  method.reusable!.format='isolated/oauth/v1'
  const connect=method.connect
  method.connect=args=>{
    lifetime.throwIfAborted()
    // Linked flows normally union scopes. Here the exact reviewed set is fixed.
    return connect({...args,config:{...args.config,__credentialScopes:[]}})
  }
  const authorize=method.authorize
  method.authorize=async(req,conn,opts)=>{
    if (!method.reusable!.allowRequest!(req,conn)) throw forbidden('OAuth destination denied')
    return authorize(req,conn,opts)
  }
  return method
}
