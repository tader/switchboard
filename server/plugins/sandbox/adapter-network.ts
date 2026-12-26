import {z} from 'zod'
import {limitedText} from '../../public-network.ts'
import {forbidden} from '../../http.ts'
import type {AuthAdapter} from './adapter-schema.ts'
import {approvedRequest} from './network.ts'

export const safeHeaders=z.record(z.string().max(64),z.string().max(16384).regex(/^[\x20-\x7e]*$/))
const request=z.strictObject({
  type:z.literal('request'),url:z.string().max(8192),method:z.enum(['GET','POST','PUT']),
  headers:safeHeaders.default({}),body:z.string().max(65536).optional(),
})

// Authentication has its own broker. Never expose the client's API response to
// this worker, and never follow a redirect with credentials from an earlier hop.
export function adapterNetwork(adapter:AuthAdapter,origin:string,clientId?:string,secret?:string,send=approvedRequest) {
  return async(message:unknown,signal:AbortSignal)=>{
    const {url:raw,method,headers,body}=request.parse(message)
    const url=URL.parse(raw)
    if (!url || url.href!==raw || url.username || url.password || raw.includes('#'))
      throw forbidden('Invalid authentication URL')
    const rule=adapter.requests.find(r=>(adapter.tenant?origin+new URL(r.url).pathname:r.url)===url.origin+url.pathname)
    const keys=[...url.searchParams.keys()]
    if (!rule || !rule.methods.includes(method) || new Set(keys).size!==keys.length || keys.some(k=>!rule.query?.includes(k)) ||
        Object.keys(headers).some(key=>!rule.headers?.includes(key)) || (headers.origin && headers.origin!==url.origin))
      throw forbidden('Authentication endpoint denied')
    let payload=body
    let attached=false
    if (method==='GET') {
      if (body!==undefined) throw forbidden('Unexpected body')
    } else {
      if (!body) throw forbidden('Missing authentication body')
      if (rule.form) {
        const form=new URLSearchParams(body)
        if ([...form.keys()].some(k=>k.toLowerCase()==='_method')) throw forbidden('Unexpected method')
        if (rule.url===adapter.oauth?.tokenUrl && secret && clientId &&
            form.getAll('client_id').length===1 && form.get('client_id')===clientId) {
          if (form.getAll('grant_type').length!==1 ||
              !['authorization_code','refresh_token'].includes(form.get('grant_type')!))
            throw forbidden('Unapproved token flow')
          form.set('client_secret',secret)
          attached=true
        }
        payload=form.toString()
        headers['content-type']='application/x-www-form-urlencoded'
      } else {
        const data=JSON.parse(body)
        if (!data || typeof data!=='object' || Array.isArray(data) ||
            Object.keys(data).some(k=>k.toLowerCase()==='_method')) throw forbidden('Invalid authentication body')
        headers['content-type']='application/json'
      }
    }
    const response=await send([{type:'network.http',rules:[{origin:url.origin,path:url.pathname,methods:[method],local:false,query:keys}]}],
      raw,signal,method,payload,undefined,undefined,false,undefined,undefined,headers,true,!!rule.cookies)
    if (attached && response.ok) {
      const data=await limitedText(response,256*1024)
      if (data.includes(secret!) || data.includes(JSON.stringify(secret).slice(1,-1)))
        throw forbidden('Unsafe token response')
      return new Response(data,{status:response.status})
    }
    const allowed=new Headers()
    if (rule.location && response.headers.has('location')) allowed.set('location',response.headers.get('location')!)
    if (rule.cookies) for (const cookie of response.headers.getSetCookie()) allowed.append('set-cookie',cookie)
    return new Response(response.body,{status:response.status,headers:allowed})
  }
}
