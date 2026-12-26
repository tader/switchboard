import { z } from 'zod'
import { legacyOperation } from '../../contracts/registry.ts'
import { one } from '../../db.ts'
import { forbidden } from '../../http.ts'
import type { ContractContext, ContractDefinition, ContractWatchContext } from '../api.ts'

const metadata=z.string().max(1024)
const batch=z.strictObject({
  checkpoint:z.string().max(65536),
  events:z.array(z.strictObject({
    sourceId:metadata.min(1),
    event:z.strictObject({
      category:z.enum(['calendar','email','messaging']),
      type:z.enum(['created','updated','deleted','invalidated','resync.required']),
      resourceType:metadata.min(1),resourceId:metadata.optional(),collectionId:metadata.optional(),
      version:metadata.optional(),occurredAt:metadata.optional(),
    }),
  })).max(10000),
})

async function owner(ctx:ContractContext) {
  if (!ctx.checkAccess) throw forbidden('Missing contract access check')
  await ctx.checkAccess()
  const row=one('SELECT user_id FROM connections WHERE id=? AND service_id=? AND peer_id IS NULL',ctx.connection.id,ctx.connection.serviceId)
  if (!row) throw forbidden('Missing contract owner')
  return row.user_id as string
}

// Only names cross the registration channel. Schemas and mutation classifications
// come from core. Filesystem operations need a separate live root policy.
export function bindContracts(names:string[],invoke:(
  handler:string,args:object,ctx:ContractContext,user:string,readOnly:boolean,
)=>Promise<unknown>,collect=false,watch?:{
  receive:(ctx:ContractWatchContext, publish:(message:string,signal:AbortSignal)=>Promise<void>,checkpoint?:string)=>Promise<void>
  transform:(message:string,checkpoint:string|undefined,signal:AbortSignal)=>Promise<unknown>
}):ContractDefinition|undefined {
  if (!names.length && !collect && !watch) return
  if (new Set(names).size!==names.length) throw Error('Duplicate contract operation')
  const operations=names.map(name=>{
    const op=legacyOperation(name)?.operation
    if (!op || op.policy!=='standard-v1') throw Error('Unsupported isolated contract operation')
    const readOnly=op.effect==='read'
    return [name,{
      category:op.category,readOnly,inputSchema:op.inputSchema,outputSchema:op.outputSchema,
      async invoke(input:Record<string,unknown>,ctx:ContractContext) {
        return invoke('contract/'+name,{action:'contract',operation:name,input,idempotencyKey:ctx.idempotencyKey},ctx,await owner(ctx),readOnly)
      },
    }] as const
  })
  const definition:ContractDefinition={version:1,operations:Object.fromEntries(operations),available:()=>[...names]}
  if (collect || watch) {
    const categories=new Set(operations.flatMap(([name,op])=>
      op.readOnly && legacyOperation(name)?.contract.changeEvents ? [op.category] : []))
    if (!categories.size) throw Error('Collection requires an event-capable read operation')
    function validate(value:unknown) {
      const result=batch.parse(value)
      if (result.events.some(item=>!categories.has(item.event.category))) throw Error('Undeclared event category')
      return result
    }
    if (collect) definition.collect=async ({checkpoint},ctx)=>
      validate(await invoke('collect',{action:'collect',checkpoint},ctx,await owner(ctx),true))
    if (watch) definition.watch=async ({checkpoint},ctx)=>{
      await owner(ctx)
      await watch.receive(ctx,async(message,signal)=>{
        const result=validate(await watch.transform(message,checkpoint,signal))
        if (result.events.length>128) throw Error('Too many live events')
        await ctx.checkAccess!()
        signal.throwIfAborted()
        await ctx.publish(result)
        checkpoint=result.checkpoint
      },checkpoint)
    }
  }
  return definition
}
