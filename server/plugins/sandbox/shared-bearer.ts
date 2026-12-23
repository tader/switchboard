import { createHash } from 'node:crypto'
import type { AuthMethod } from '../api.ts'
import type { Grant } from './permissions.ts'
import { approvedRequest, bearerKey } from './network.ts'
import { forbidden } from '../../http.ts'

// A separate, owner-selected method. Never import arbitrary credential bundles or
// give the worker a credential handle. Only a fixed, read-only validation URL is supported.
export function sharedBearer(grants:Grant[],sourceBinding:string,lifetime:AbortSignal,request=approvedRequest):AuthMethod|undefined {
  const grant=grants[0]
  if (grants.length!==1 || grant?.type!=='network.http' || grant.rules.length!==1) return
  const rule=grant.rules[0]
  if (rule.handler || !rule.bearer || rule.methods.length!==1 || rule.methods[0]!=='GET' || rule.query.length) return
  const key=bearerKey(rule)
  const target=rule.origin+rule.path
  // The method ID pins an existing connection to both code origin and destination.
  // The credential context permits deliberate reuse across equivalent services.
  const id='shared-'+createHash('sha256').update(sourceBinding+key).digest('hex').slice(0,40)
  function prepare(config:Record<string,unknown>) {
    if (typeof config.replacement!=='string' || !config.replacement.trim()) throw forbidden('Enter a bearer token')
    return {token:config.replacement.trim()}
  }
  async function validate(credentials:{token:string}) {
    const signal=AbortSignal.any([lifetime,AbortSignal.timeout(5000)])
    const response=await request(grants,target,signal,'GET',undefined,undefined,{[key]:credentials.token})
    await response.body?.cancel()
    signal.throwIfAborted()
    if (!response.ok) throw forbidden('The approved endpoint rejected the credential')
    return undefined
  }
  return {
    id,name:'Reusable bearer token',
    description:'Switchboard sends a GET to '+target+' to check the token. Only link credentials you trust for this endpoint.',
    fields:[{key:'replacement',type:'secret',label:'Bearer token for '+target,required:false}],
    reusable:{
      kind:'static',format:'isolated/bearer/v1',context:()=>key,
      prepare,validate:conn=>validate(conn.credentials),
    },
    async connect({config}) {
      const credentials=prepare(config)
      await validate(credentials)
      return {config:{},credentials}
    },
    async authorize(_req,conn) {
      lifetime.throwIfAborted()
      if (conn.methodId!==id || typeof conn.credentials?.token!=='string') throw forbidden('Reconnect this service')
    },
  }
}
