import { z } from 'zod'
import { forbidden } from '../../http.ts'
import { sessionHeader } from './browser.ts'
import { approvedRequest } from './network.ts'
import { forHandler, type Grant } from './permissions.ts'

const request=z.strictObject({
  type:z.literal('request'),
  url:z.string().max(8192).regex(/^\/(?!\/)/),
  method:z.enum(['GET','HEAD','POST','PUT','PATCH','DELETE']),
  body:z.string().optional(),
})

// The host chooses the handler and the origin. A forged channel message can
// supply neither. A failed write also consumes the invocation's write allowance.
export function handlerNetwork(handler:string,readOnly:boolean,origin:string|undefined,grants:Grant[],
  values:Record<string,unknown>,session:Parameters<typeof sessionHeader>[1],check:()=>void|Promise<void>) {
  const scoped=forHandler(grants,handler)
  if (!origin || !scoped.some(g=>g.type==='network.http' && g.rules.some(rule=>rule.origin===origin))) return
  let sent=false
  return async (message:unknown,signal:AbortSignal)=>{
    const {url,method,body}=request.parse(message)
    const target=origin+url
    if (new URL(target).origin!==origin) throw forbidden('Invalid destination')
    if (method==='GET' || method==='HEAD') {
      if (body!==undefined) throw forbidden('Read requests cannot have a body')
    } else {
      if (readOnly || sent) throw forbidden('Write denied')
      if (body!==undefined) JSON.parse(body)
      sent=true
    }
    await check()
    signal.throwIfAborted()
    return approvedRequest(scoped,target,signal,method,body,sessionHeader(scoped,session,target,method),
      values,false,undefined,async()=>{await check()})
  }
}
