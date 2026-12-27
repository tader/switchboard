import { parse, type DefaultTreeAdapterMap } from 'parse5'
import { CookieJar } from 'tough-cookie'
import { TOTP } from 'otpauth'
import { z } from 'zod'
import { forbidden } from '../../http.ts'
import { limitedText } from '../../public-network.ts'
import { formBinding, identifySession, sessionAccountId, SignInRequired } from './browser.ts'
import { approvedRequest } from './network.ts'
import type { FormLogin } from './permissions.ts'

type Node = DefaultTreeAdapterMap['node']
type Step = {url:URL; fields?:URLSearchParams; from?:string}
type Identify=Parameters<typeof identifySession>[2]
const loginFields=z.strictObject({
  username:z.string().min(1).max(2048),
  password:z.string().min(1).max(2048),
  setupKey:z.string().min(1).max(2048),
})

function reject():never { throw forbidden('Sign-in was not confirmed. Check the credentials and sign-in method.') }

function* elements(root:Node, tag:string) {
  const stack=[root]
  while (stack.length) {
    const node=stack.pop()!
    if ('tagName' in node && node.tagName===tag)
      yield {node,attrs:Object.fromEntries(node.attrs.map(a=>[a.name,a.value]))}
    if ('childNodes' in node) for (let i=node.childNodes.length-1;i>=0;i--) stack.push(node.childNodes[i])
  }
}

function matches(path:string,pattern:string) {
  return path===pattern || (pattern.endsWith('/') && path.startsWith(pattern))
}

// Each attempt gets a separate in-memory jar per origin. Neither login pages,
// pending forms nor cookie values are supplied to the isolated module.
export async function formSignIn(spec:FormLogin,values:unknown,identify:Identify,signal:AbortSignal,
  expected?:string,send=approvedRequest) {
  const active=AbortSignal.any([signal,AbortSignal.timeout(60000)])
  try {
    const input=loginFields.parse(values)
    const key=input.setupKey.replace(/\s/g,'').toUpperCase().replace(/={1,6}$/,'')
    if (!/^[A-Z2-7]{16,}$/.test(key) || ![0,2,4,5,7].includes(key.length%8)) reject()
    const otp=new TOTP({secret:key})
    const jars=new Map<string,CookieJar>()
    const destinations=new Set([spec.origin,spec.issuer,spec.relay])
    const sensitive=[input.password,input.setupKey,key]
    let stage=0
    function next(html:string,url:URL,contentType:string):Step {
      const continuation=spec.continuation
      if (url.origin===spec.issuer && stage===3 && continuation && /^application\/json\b/i.test(contentType)) {
        const data=JSON.parse(html)
        const target=data?.[continuation.success]===true ? data[continuation.location] : continuation.fallback && data?.[continuation.fallback]
        if (typeof target!=='string' || !target) reject()
        return {url:new URL(target,url)}
      }
      const page=parse(html)
      for (const {attrs} of elements(page,'meta')) {
        const location=attrs['http-equiv']?.toLowerCase()==='refresh' &&
          /^\s*0;\s*url=(.+)$/i.exec(attrs.content)?.[1]
        if (location) return {url:new URL(location,url)}
      }
      for (const {node,attrs} of elements(page,'form')) {
        if (attrs.method?.toLowerCase()!=='post') continue
        const destination=new URL(attrs.action || url.href,url)
        const fields=new URLSearchParams()
        const prompts=[]
        for (const {attrs:field} of elements(node,'input')) {
          if (!field.name || Object.hasOwn(field,'disabled')) continue
          const type=field.type?.toLowerCase()
          if (type==='hidden') fields.append(field.name,field.value??'')
          else if (!['submit','checkbox','radio','button'].includes(type)) prompts.push(field)
        }
        if (!prompts.length && spec.returns.fields.some(name=>fields.has(name))) {
          const paths=destination.origin===spec.origin ? spec.returns.service :
            destination.origin===spec.relay ? spec.returns.relay : undefined
          if (!paths?.some(path=>matches(destination.pathname,path)) || url.origin===spec.origin) reject()
          return {url:destination,fields,from:url.origin}
        }
        if (url.origin!==spec.issuer || destination.origin!==spec.issuer || prompts.length!==1 ||
            !fields.get(spec.verificationField)) continue
        const field=prompts[0]
        const challenge=spec.challenges.find(c=>c.kind===['username','password','code'][stage] &&
          c.fields.includes(field.name) && matches(destination.pathname,c.path) &&
          (!c.formId || attrs.id===c.formId) && c.required?.some(name=>!fields.has(name))!==true)
        if (!challenge || (challenge.kind==='password')!==(field.type?.toLowerCase()==='password')) reject()
        const value=challenge.kind==='code'?otp.generate():input[challenge.kind]
        if (challenge.kind==='code') sensitive.push(value)
        fields.set(field.name,value)
        stage++
        return {url:destination,fields,from:url.origin}
      }
      return reject()
    }

    let step:Step={url:new URL(spec.start,spec.origin)}
    for(let i=0;i<24;i++) {
      active.throwIfAborted()
      const {url,fields,from}:Step=step
      const names=[...url.searchParams.keys()]
      if (url.href.length>16384 || !destinations.has(url.origin) || url.username || url.password || url.hash ||
          url.protocol!=='https:' || /%|\/\//.test(url.pathname) ||
          names.some(name=>name.toLowerCase()==='_method') || fields?.has('_method')) reject()
      const jar=jars.get(url.origin)??new CookieJar(undefined,{prefixSecurity:'strict'})
      jars.set(url.origin,jar)
      const method=fields?'POST':'GET'
      const response=await send([{type:'network.http',rules:[{
        origin:url.origin,path:url.pathname,methods:[method],local:false,query:names,
      }]}],
        url.href,active,method,fields?.toString(),jar.getCookieStringSync(url.href),undefined,false,undefined,undefined,
        {accept:'text/html',...(fields && from ? {origin:from,'content-type':'application/x-www-form-urlencoded'}:{})},true,true)
      for(const header of response.headers.getSetCookie()) jar.setCookieSync(header,url.href,{ignoreError:true})
      if ([301,302,303,307,308].includes(response.status)) {
        await response.body?.cancel()
        const location=response.headers.get('location')
        if (!location || (fields && response.status>=307)) reject()
        step={url:new URL(location,url)}
        continue
      }
      if (!response.ok) {
        await response.body?.cancel()
        reject()
      }
      const html=await limitedText(response,256*1024)
      if (url.origin===spec.origin && stage===3) {
        const cookies=jar.getCookiesSync(spec.origin+spec.sessionCheck.cookiePath)
        const selected=[spec.sessionCookie,...spec.sessionCheck.extraCookies??[]].map(name=>{
          const choices=cookies.filter(c=>c.key===name && c.secure && c.hostOnly)
          if (choices.length>1) reject()
          return choices[0]
        })
        if (selected.every(Boolean)) {
          const expiry=Math.min(...selected.map(c=>c.expiryTime()??Infinity))
          const session={binding:formBinding(spec),value:selected[0].value,extra:selected.slice(1).map(c=>c.value),
            expires:Number.isFinite(expiry)?expiry:undefined}
          const {account,subject}=await identifySession(spec,session,identify,active,send,sensitive)
          if (expected!==undefined && account.id!==expected) reject()
          return {session:{...session,subject},account}
        }
      }
      step=next(html,url,response.headers.get('content-type')??'')
    }
    return reject()
  } catch {
    signal.throwIfAborted()
    return reject()
  }
}

export async function renewFormSession(spec:FormLogin,session:Parameters<typeof identifySession>[1],
  values:unknown,expected:string,identify:Identify,signal:AbortSignal,send=approvedRequest) {
  if (!session.subject || session.binding!==formBinding(spec) ||
      expected!==sessionAccountId(spec.origin,session.subject)) reject()
  if (session.expires===undefined) {
    const input=loginFields.safeParse(values)
    if (!input.success) reject()
    try {
      const current=await identifySession(spec,session,identify,
        AbortSignal.any([signal,AbortSignal.timeout(30000)]),send,[input.data.password,input.data.setupKey])
      if (current.account.id!==expected) reject()
      return
    } catch (error) {
      // Only a definite authentication challenge can justify resending both factors.
      if (!(error instanceof SignInRequired)) throw error
      signal.throwIfAborted()
    }
  }
  return (await formSignIn(spec,values,identify,signal,expected,send)).session
}
