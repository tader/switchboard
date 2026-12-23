import type { ConnectionViewDefinition, ViewContext, ViewOutcome, ViewScreen, ViewValues } from '../api.ts'
import type { isolatedViews } from '../../view-schema.ts'
import type { sessionHeader } from './browser.ts'
import type { z } from 'zod'
import { forbidden } from '../../http.ts'

// The binding is created by the authenticated view route. Its owner and config
// never cross the process boundary, even when a command copies the context.
type Owner={user:string; session?:Parameters<typeof sessionHeader>[1]; config:Record<string,unknown>}
const owners=new WeakMap<ViewContext['binding'],()=>Owner>()
export function bindViewOwner(ctx:ViewContext,resolve:()=>Owner) {
  owners.set(ctx.binding,resolve)
}

type Declaration=z.output<typeof isolatedViews>[number]
type Invoke=(handler:string,args:object,ctx:ViewContext,owner:Owner,readOnly:boolean)=>Promise<unknown>

export function bindViews(views:Declaration[],invoke:Invoke):ConnectionViewDefinition[] {
  return views.map(view=>{
    async function call(ctx:ViewContext,args:object,command?:string) {
      ctx.checkAccess()
      const owner=owners.get(ctx.binding)?.()
      if (!owner) throw forbidden('Unbound view')
      const handler='view/'+view.id+(command ? '/'+command : '')
      const result=await invoke(handler,{view:view.id,...args},ctx,owner,!command)
      ctx.checkAccess()
      return result
    }
    return {
      ...view,
      render:(query,ctx)=>call(ctx,{action:'render',query}) as Promise<ViewScreen>,
      commands:Object.fromEntries(Object.entries(view.commands).map(([command,definition])=>[command,{
        ...definition,
        run:(input:ViewValues,ctx:ViewContext & {intentId:string})=>call(ctx,{
          action:'command',command,input,intentId:ctx.intentId,
        },command) as Promise<ViewOutcome>,
      }])),
    }
  })
}
