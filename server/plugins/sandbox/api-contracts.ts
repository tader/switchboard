import {sha256} from '../../crypto.ts'
import {z} from 'zod'
import type {Connection,ContractDefinition,ContractRequest} from '../api.ts'
import {config} from '../../config.ts'
import {forbidden} from '../../http.ts'
import {legacyOperation} from '../../contracts/registry.ts'
import {bindContracts} from './contracts.ts'
import {runIsolated} from './run.ts'
import {storageFor} from './storage.ts'
import {apiContractsSchema,type ApiContracts} from './api-contract-policy.ts'

type Account={subject?:{tenant:string;oid:string;name?:string};origin:string,access:string,backend:string,scopes:string[]}
type Operation=ApiContracts['operations'][number]
const failure=z.strictObject({
  contractError:z.enum(['invalid_cursor','not_found','conflict','invalid_request','permission_denied',
    'authentication_required','rate_limited','source_unavailable']),
  retryAfterMs:z.number().int().min(0).max(86400000).optional(),
})
const message=z.strictObject({
  type:z.literal('request'),url:z.string().max(16384),method:z.string(),
  headers:z.record(z.string(),z.string().max(4096).regex(/^[\x20-\x7e]*$/)).optional(),
  body:z.string().max(256*1024).optional(),
})
const extendedMessage=message.extend({body:z.string().max(25*1024*1024).optional()})
const read=(method:string)=>method==='GET'||method==='HEAD'
function matches(path:string,pattern:string) {
  const parts=path.split('/'),template=pattern.split('/')
  return parts.length===template.length && template.every((part,i)=>{
    if (part!=='{id}') return part===parts[i]
    try {
      const value=decodeURIComponent(parts[i])
      return !!value && !/[\x00-\x1f\x7f%/\\?#]/.test(value) && value!=='.' && value!=='..'
    } catch {return false}
  })
}

export function contractRequest(op:Operation,origin:string,readOnly:boolean,input:unknown):ContractRequest {
  const {method,url,headers,body}=(op.extended?extendedMessage:message).parse(input)
  const target=new URL(url)
  const pairs=Object.entries(headers??{})
  const route=op.routes.find(r=>r.origin===origin && target.origin===origin && r.methods.some(m=>m===method) &&
    matches(target.pathname,r.path) && pairs.every(([k])=>r.headers?.some(h=>k===h)) &&
    [...target.searchParams.keys()].every(k=>r.query?.includes(k) || Object.hasOwn(r.fixed??{},k)) &&
    Object.entries(r.fixed??{}).every(([k,v])=>target.searchParams.getAll(k).length===1 && target.searchParams.get(k)===v))
  if (!route || target.href!==url || target.username || target.password || url.includes('#') ||
      (readOnly && !read(method)) || (read(method) && body!==undefined) ||
      (body!==undefined && headers?.['content-type']!=='application/json')) throw forbidden('Contract request outside approved routes')
  if(body!==undefined) JSON.parse(body)
  return {method,url,headers:pairs,body}
}

export function apiContracts(policy:ApiContracts,describe:{contracts:string[],collect?:boolean},
  bundle:Parameters<typeof runIsolated>[0]['bundle'],identity:string,lifetime:AbortSignal,
  resolve:(conn:Connection)=>Account|undefined):ContractDefinition {
  const {operations,storage}=apiContractsSchema.parse(policy)
  const names=[...describe.contracts,...(describe.collect?['collect']:[])]
  if(!bundle || names.length!==operations.length || operations.some(op=>!names.includes(op.name)))
    throw forbidden('Contract declaration mismatch')
  for(const op of operations) {
    if((op.name==='collect' || legacyOperation(op.name)?.operation.effect==='read') &&
      op.routes.some(route=>route.methods.some(m=>!read(m)))) throw forbidden('Read contract cannot write')
  }
  const enabled=(op:Operation,account?:Account)=>account && op.access.includes(account.access) &&
    op.routes.some(r=>r.origin===account.origin)
  const definition=bindContracts(describe.contracts,async(handler,args,ctx,user,readOnly)=>{
    const op=operations.find(o=>o.name===(handler==='collect'?handler:handler.slice('contract/'.length)))
    const account=resolve(ctx.connection)
    if(!op || !account || !enabled(op,account)) throw forbidden('Contract unavailable')
    const signal=AbortSignal.any([ctx.signal,lifetime])
    const check=async(active:AbortSignal)=>{
      active.throwIfAborted()
      await ctx.checkAccess!({signal:active})
      active.throwIfAborted()
    }
    const store=storage && storageFor(config.dataDir,identity,user,ctx.connection.id)
    let written=false,retry:string|undefined,attempts=0
    const result=await runIsolated({source:'',bundle,signal,timeoutMs:30000,contractResponse:true,extendedContract:op.extended,
      args:{...args,account:{subject:account.subject,connection:account.subject?ctx.connection.id:sha256(JSON.stringify([identity,ctx.connection.id,ctx.connection.account?.id])),origin:account.origin,access:account.access,backend:account.backend,scopes:account.scopes}},
      storage:store?async msg=>{await check(signal);return store(msg)}:undefined,
      handlerRequest:async(msg,active)=>{
        const request=contractRequest(op,account.origin,readOnly,msg)
        const write=!read(request.method)
        if(write){
          if(written && (!retry || retry!==sha256(JSON.stringify(request))))throw forbidden('Only one write per operation')
          written=true
          retry=undefined
          attempts++
        }
        await check(active)
        const response=await ctx.request(request)
        if(op.extended && write && !response.redirected && response.status===429 && attempts<4)
          retry=sha256(JSON.stringify(request))
        await check(active)
        return response
      },
    })
    await check(signal)
    const error=failure.safeParse(result)
    if(error.success) {
      const {contractError:code,retryAfterMs}=error.data
      throw Object.assign(Error(code),{code,retryAfterMs})
    }
    return result
  },describe.collect)
  if(!definition) throw forbidden('Missing contract definition')
  definition.available=conn=>{
    lifetime.throwIfAborted()
    const account=resolve(conn)
    return operations.filter(op=>op.name!=='collect' && enabled(op,account)).map(op=>op.name)
  }
  for(const op of operations) if(op.omit && op.name!=='collect'){
    definition.operations[op.name].inputConstraints=conn=>{
      const backend=resolve(conn)?.backend
      const allOf=op.omit!.filter(o=>o.backend===backend).flatMap(o=>o.fields.map(field=>
        field.split('.').reduceRight<unknown>((value,key)=>({properties:{[key]:value}}),false)))
      return allOf.length?{allOf}:{}
    }
  }
  return definition
}
