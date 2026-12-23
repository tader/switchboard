import { z } from 'zod'
import type { ServiceDefinition, Connection } from '../api.ts'

// Parse a closed subset without compiling worker-supplied code, patterns or references.
const name=z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/)
const object=z.strictObject({type:z.literal('object'),additionalProperties:z.literal(false),
  properties:z.record(name,z.unknown()),required:z.array(name).max(64).default([])})
const scalar=z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('string'),minLength:z.int().nonnegative().optional(),maxLength:z.int().nonnegative().optional(),
    enum:z.array(z.string()).min(1).max(64).optional()}),
  z.strictObject({type:z.literal('integer'),minimum:z.int().optional(),maximum:z.int().optional()}),
  z.strictObject({type:z.literal('boolean')}),
  z.strictObject({type:z.literal('array'),items:z.unknown()}),
])
function validator(raw:unknown,depth=0):(value:unknown)=>boolean {
  if(depth>8) throw Error('Local schema too deep')
  if(!depth || (raw as any)?.type==='object') {
    const {properties,required}=object.parse(raw)
    const fields=new Map(Object.entries(properties).map(([k,v])=>[k,validator(v,depth+1)]))
    if(fields.size>64 || required.some(k=>!fields.has(k))) throw Error('Invalid local fields')
    return value=>!!value && typeof value==='object' && !Array.isArray(value) &&
      required.every(k=>Object.hasOwn(value,k)) && Object.entries(value).every(([k,v])=>fields.get(k)?.(v))
  }
  const rule=scalar.parse(raw)
  if(rule.type==='array') {
    const item=validator(rule.items,depth+1)
    return value=>Array.isArray(value) && value.every(item)
  }
  if(rule.type==='boolean') return value=>typeof value==='boolean'
  if(rule.type==='integer') return value=>typeof value==='number' && Number.isSafeInteger(value) &&
    value>=(rule.minimum??Number.MIN_SAFE_INTEGER) && value<=(rule.maximum??Number.MAX_SAFE_INTEGER)
  return value=>{
    if(typeof value!=='string') return false
    const length=[...value].length
    return length>=(rule.minLength??0) && length<=(rule.maxLength??Infinity) && (!rule.enum || rule.enum.includes(value))
  }
}

export const localDeclarations=z.array(z.strictObject({id:name,summary:z.string().trim().min(1).max(512),
  readOnly:z.boolean(),inputSchema:object,outputSchema:object})).max(64)
type Context={user:string;conn:Connection;storageKey:string;callerKey:string;callerRoleKey?:string;checkAccess:()=>void;signal:AbortSignal}
type Invoke=(args:object,context:Context,readOnly:boolean)=>Promise<unknown>
function operations(definitions:z.infer<typeof localDeclarations>,invoke:Invoke) {
  if(new Set(definitions.map(d=>d.id)).size!==definitions.length) throw Error('Duplicate local operation')
  return definitions.map(d=>({
    ...d,input:validator(d.inputSchema),output:validator(d.outputSchema),
    run(input:unknown,ctx:Context) {
      const {storageKey,callerKey,callerRoleKey}=ctx
      return invoke({action:'local',operation:d.id,input,storageKey,callerKey,callerRoleKey},ctx,d.readOnly)
    },
  }))
}
// Connection IDs carry client grants. Only the original source may reuse them.
export const connectionBindings = new WeakMap<ServiceDefinition, (connection: Connection) => boolean>()
export const localOperations=new WeakMap<ServiceDefinition,ReturnType<typeof operations>>()
export function bindLocal(service:ServiceDefinition,definitions:z.infer<typeof localDeclarations>,invoke:Invoke) {
  if(definitions.length) localOperations.set(service,operations(definitions,invoke))
}

// Keep writes fenced until the connection row is removed, including while the
// worker reads its snapshot. The host chooses the owner and the binding.
type Guard=(user:string,conn:Connection,storageKey:string)=>Promise<void>
export const deletionGuards=new WeakMap<ServiceDefinition,Guard>()
export const disconnecting=new Set<string>()

// Prepare in an isolated worker before the synchronous connection transaction.
// The returned commit writes one batch to a host-selected, newly allocated store.
export const localInitializers = new WeakMap<ServiceDefinition,
  (user:string, id:string, storageKey:string)=>Promise<()=>void>>()
