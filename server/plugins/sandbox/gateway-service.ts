import {isDeepStrictEqual} from 'node:util'
import {z} from 'zod'
import type {Connection,Field,ServiceDefinition} from '../api.ts'
import type {isolatedPackage} from './approval.ts'
import {featureField} from './permissions.ts'
import {bridgeDigest,bridgeOwners} from './program-bridge.ts'
import {devicePrograms} from './device-program.ts'
import {endpoints,profileKeys} from './gateway-policy.ts'
import {sha256} from '../../crypto.ts'
import {forbidden} from '../../http.ts'
import {onAccessChange} from '../../access-events.ts'
import {onConnectionChange,onCredentialsChange} from '../../connection-events.ts'

function check(value:unknown):asserts value {if(!value)throw forbidden('Profile or operation not approved')}
const origin='https://isolated.invalid'
const writes=new WeakMap<ServiceDefinition,Set<string>>()
export function gatewayUpload(service:ServiceDefinition,path:string){return writes.get(service)?.has(path)===true}
const result=z.strictObject({status:z.number().int().min(200).max(599),body:z.record(z.string(),z.unknown())})
function decode(value:unknown){
  try {return typeof value==='string'?JSON.parse(value):value}
  catch {throw forbidden('Invalid profile configuration')}
}
const sessionSchema=z.strictObject({binding:z.string(),subject:z.string(),stamp:z.string(),profiles:endpoints,tokens:profileKeys})

export function gatewayService(data:string,id:string,name:string,source:string,pkg:ReturnType<typeof isolatedPackage>,lifetime:AbortSignal){
  const [base]=pkg.declaration.required
  check(base?.type==='program' && base.bridge?.gateway && !pkg.dependencies.length)
  const gateway=base.bridge.gateway
  const serviceId=gateway.suffix?id+'-'+gateway.suffix:id
  check(serviceId.length<=64)
  const binding=sha256(JSON.stringify([id,pkg.identity,base]))
  const method='profiles-'+binding.slice(0,20)
  const feature=pkg.declaration.optional.find(o=>pkg.previous?.features.includes(o.feature))
  const writeKey=feature && featureField(pkg.identity,feature)
  const programs=devicePrograms(data,id,source,{...base,gateway:true},lifetime)
  const stop=()=>programs.stopAll()
  const off=[onConnectionChange(stop),onCredentialsChange(stop),onAccessChange(stop)]
  lifetime.addEventListener('abort',()=>{off.forEach(f=>f());stop()},{once:true})
  const fields:Field[]=[
    {key:'profiles',type:'textarea',required:true,label:'Approved endpoint profiles (JSON)',description:'Enter an array of id and baseUrl entries approved for your account.'},
    {key:'tokens',type:'secret',required:false,label:'Profile keys (JSON, leave blank to keep existing)',description:'The approved external program receives these keys and runs with full server permissions.'},
    {key:'acceptProgram',type:'boolean',default:false,label:'Share these profile keys with the approved background program'},
  ]
  if(writeKey)fields.push({key:writeKey,type:'boolean',default:false,label:feature!.reason})
  function prepare(owner:string,profiles:unknown,tokens:unknown,write:boolean){
    lifetime.throwIfAborted()
    const entry=programs.decision(owner)
    check('gateway' in entry && entry.gateway && (!write||entry.actions.includes('write')))
    check(bridgeDigest(entry.directory)===entry.sha256)
    const accepted=endpoints.safeParse(profiles),secrets=profileKeys.safeParse(tokens)
    check(accepted.success && secrets.success)
    const rows=accepted.data,keys=secrets.data
    check(rows.length===Object.keys(keys).length && rows.every(r=>Object.hasOwn(keys,r.id) &&
      entry.gateway!.profiles.some(p=>isDeepStrictEqual(p,r))))
    const subject=sha256(JSON.stringify(rows))
    const stamp=sha256(JSON.stringify(entry))
    return {entry,session:{binding,subject,stamp,profiles:rows,tokens:keys}}
  }
  const enabled=(values:Record<string,unknown>)=>!!writeKey && values[writeKey]===true
  const bound=(conn:Connection)=>conn.methodId===method && conn.credentials?.session?.binding===binding &&
    !!conn.account?.id && conn.credentials.session.subject===conn.account.id
  const service:ServiceDefinition={
    id:serviceId,name,baseUrl:origin,allowedHosts:['isolated.invalid'],
    openapi:pkg.apiReference && {...pkg.apiReference,servers:[{url:origin}]},
    authMethods:[{id:method,name:'Approved gateway profiles',fields,
      connect(args){
        const owner=bridgeOwners.get(args)
        check(owner && args.config.acceptProgram===true && (!args.connection||bound(args.connection)))
        const previous=args.connection?.credentials?.session
        const {session}=prepare(owner,decode(args.config.profiles),args.config.tokens?decode(args.config.tokens):previous?.tokens,enabled(args.config))
        check(args.config.tokens || previous?.stamp===session.stamp)
        check(!args.connection || session.subject===args.connection.account?.id)
        return {credentials:{session,...(args.connection?.credentials?.recovery?{recovery:args.connection.credentials.recovery}:{})},config:{acceptProgram:true,profiles:JSON.stringify(session.profiles),...(writeKey?{[writeKey]:enabled(args.config)}:{})},
          account:{id:session.subject,label:name+' ('+session.profiles.map(p=>p.id).join(', ')+')'}}
      },
      authorize(_req,conn){check(bound(conn))},
    }],
  }
  async function dispatch(url:URL,verb:string,signal?:AbortSignal,ctx?:{user:string;connection:string;session?:unknown;upload?:unknown;values?:Record<string,unknown>;body?:string|Uint8Array|null}){
    check(ctx?.connection && ctx.user && ctx.values && !ctx.upload && url.origin===origin && verb==='POST' &&
      !url.search && !url.hash && ctx.body && Buffer.byteLength(ctx.body)<=6*1024*1024)
    const write=gateway.write.includes(url.pathname)
    check(ctx.values.acceptProgram===true)
    check(write ? enabled(ctx.values) : gateway.read.includes(url.pathname))
    const parsed=sessionSchema.safeParse(ctx.session)
    check(parsed.success)
    const saved=parsed.data
    const {entry,session}=prepare(ctx.user,saved.profiles,saved.tokens,write)
    check(isDeepStrictEqual(saved,session) && isDeepStrictEqual(decode(ctx.values.profiles),session.profiles))
    const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(ctx.body)))
    check(body && typeof body==='object' && !Array.isArray(body))
    const {status,body:reply}=result.parse(await programs.call(ctx.user,{
      operation:'request',connection:ctx.connection,path:url.pathname,write,body,profiles:saved.profiles,tokens:saved.tokens,
    },write,signal,undefined,JSON.stringify(entry)))
    lifetime.throwIfAborted()
    signal?.throwIfAborted()
    check(!Object.values(saved.tokens).some(key=>JSON.stringify(reply).includes(JSON.stringify(key).slice(1,-1))))
    return Response.json(reply,{status,headers:{'cache-control':'no-store'}})
  }
  if(writeKey)writes.set(service,new Set(gateway.write))
  return {service,bound,dispatch,prepare,binding,method}
}
