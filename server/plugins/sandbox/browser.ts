import { fillLogin, type PasswordLogin } from './browser-password.ts'
import { checkQuery } from './session-query.ts'
import { captureOperation, checkOperation, type OperationState } from './operation-browser.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import type { AuthenticationProfile, Connected, ConnectStep, PollResult } from '../api.ts'
import { formLogin, matchesHttp, type Grant, type FormLogin } from './permissions.ts'
import { approvedRequest } from './network.ts'
import { limitedText } from '../../public-network.ts'
import { z } from 'zod'
import { forbidden } from '../../http.ts'

type Login = Extract<Grant,{type:'browser'}>
type Session = { binding:string; queryValues?:string[]; operation?:OperationState; record?:string; value?:string; extra?:string[]; expires?:number; subject?:string }
type Attempt = { controller:AbortController; timer:NodeJS.Timeout; result?:Connected; failed?:boolean }

export function browserBinding(login:Login) {
  return createHash('sha256').update(JSON.stringify([login.mode,login.start,login.complete,login.sessionCookie,...(login.passwordForm?[true]:[]),...(login.sessionQuery?[login.sessionQuery]:[]),...(login.operation?[login.operation]:[]),...(login.oidc?[login.oidc]:[]),...(login.sessionCheck?[login.sessionCheck.path,login.sessionCheck.cookiePath,login.sessionCheck.extraCookies]:[])])).digest('hex')
}

export function formBinding(spec:FormLogin) {
  return createHash('sha256').update(JSON.stringify(['form',formLogin.parse(spec)])).digest('hex')
}

export function browserSecret(grants:Grant[],session:Session|undefined,name:string) {
  if (!session?.record || !grants.some(g=>g.type==='secrets.read' && g.name===name)) return
  if (grants.some(g=>g.type==='browser' && g.oidc?.secret===name && browserBinding(g)===session.binding))
    return session.record
}

// The browser has ordinary host network access. No CDP command, browser DOM,
// redirect URL, cookie or profile path is returned over the plugin channel.
export async function signIn(profile:AuthenticationProfile, login:Login, signal:AbortSignal,password?:PasswordLogin):Promise<Session> {
  if (!!password!==!!login.passwordForm) throw forbidden('Unexpected browser sign-in method')
  const start = new URL(login.start)
  return profile.run({headless:login.mode==='background',signal,timeoutMs:300_000}, async (browser,active)=>{
    active.throwIfAborted()
    const page = await browser.page(start.href)
    let submitted=false
    while (true) {
      active.throwIfAborted()
      const tree = await page.call('Page.getFrameTree')
      const frame = tree?.frameTree?.frame
      const current = typeof frame?.url === 'string' ? URL.parse(frame.url) : null
      if (password && !submitted && current?.href===start.href && !frame.unreachableUrl) {
        submitted=await fillLogin(page,frame.id,start.href,password)
      }
      if (current && !frame.unreachableUrl && current.origin===start.origin &&
          (login.complete ? current.pathname===login.complete : login.sessionCookie || (current.pathname==='/' && start.pathname!=='/'))) {
        const binding = browserBinding(login)
        if (login.oidc) {
          // A separate world avoids page-defined accessors. Recheck the origin
          // and path inside the document in case navigation races the frame read.
          const {executionContextId}=await page.call('Page.createIsolatedWorld',{frameId:frame.id,worldName:'switchboard-sign-in'})
          if (!Number.isInteger(executionContextId)) throw forbidden('Browser context unavailable')
          const {issuer,clientIds}=login.oidc
          const expression=`(() => {
            if (location.origin!==${JSON.stringify(start.origin)} || location.pathname!==${JSON.stringify(login.complete)}) return null
            for (const clientId of ${JSON.stringify(clientIds)}) {
              try {
                const item=JSON.parse(sessionStorage.getItem(${JSON.stringify('oidc.user:'+issuer+':')}+clientId))
                if (!item || item.expired || typeof item.id_token!=='string' || !item.id_token || item.id_token.length>16384) continue
                const record={clientId,idToken:item.id_token}
                if (typeof item.refresh_token==='string' && item.refresh_token.length<=8192) record.refreshToken=item.refresh_token
                return JSON.stringify(record)
              } catch {}
            }
            return null
          })()`
          const reply=await page.call('Runtime.evaluate',{contextId:executionContextId,expression,returnByValue:true})
          active.throwIfAborted()
          const record=reply?.result?.value
          if (typeof record==='string' && record.length<=32768) return {binding,record}
          await delay(400,undefined,{signal:active})
          continue
        }
        if (login.operation) {
          const operation=await captureOperation(page,frame.id,login)
          if (operation) return {binding,operation}
          await delay(400,undefined,{signal:active})
          continue
        }
        if (!login.sessionCookie && !login.sessionQuery) return {binding}
        const path=login.sessionCheck?.cookiePath??'/'
        const {cookies}=await page.call('Network.getCookies',{urls:[start.origin+path]})
        const names=login.sessionQuery?.cookies ?? [login.sessionCookie,...login.sessionCheck?.extraCookies??[]]
        const selected=names.map(name=>{
          const matches=cookies.filter((c:any)=>c.name===name && c.secure===true &&
            c.domain===start.hostname && typeof c.path==='string' && c.path.startsWith('/') &&
            (path===c.path || path.startsWith(c.path.endsWith('/')?c.path:c.path+'/')) &&
            !c.partitionKey && !c.partitionKeyOpaque && validCookie(c.value) &&
            (c.session===true || c.expires*1000>Date.now()))
          return matches.length===1 ? matches[0] : undefined
        })
        if (selected.every(Boolean)) {
          const expires=Math.min(...selected.map(c=>c.session?Infinity:c.expires*1000))
          if (login.sessionQuery) return {binding,queryValues:selected.map(c=>c.value),expires:Number.isFinite(expires)?expires:undefined}
          return {binding,value:selected[0].value,expires:Number.isFinite(expires)?expires:undefined,
            ...(selected.length>1?{extra:selected.slice(1).map(c=>c.value)}:{})}
        }
      }
      await delay(400,undefined,{signal:active})
    }
  })
}

export function validCookie(value:unknown):value is string {
  return typeof value==='string' && /^[\x21-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4096}$/.test(value)
}

function cookieHeader(login:Login|FormLogin,session:Session) {
  const values=[session.value,...session.extra??[]]
  const names=[login.sessionCookie,...login.sessionCheck?.extraCookies??[]]
  if (!login.sessionCookie || names.length!==values.length || !values.every(validCookie))
    throw forbidden('Browser session unavailable')
  return names.map((name,i)=>name+'='+values[i]).join('; ')
}

type Identify=(page:string,signal:AbortSignal)=>Promise<unknown>

export class SignInRequired extends Error {}

// Browser and form sessions share a host-scoped identity. Subjects cannot
// contain a colon, so a host (including its optional port) is unambiguous.
export function sessionAccountId(origin:string,subject:string) {
  return new URL(origin).host+':'+subject
}

export async function identifySession(login:Login|FormLogin,session:Session,identify:Identify,signal:AbortSignal,send=approvedRequest,privateValues:string[]=[]) {
  const start='issuer' in login?login.origin:login.start
  const binding='issuer' in login?formBinding(login):browserBinding(login)
  if (!login.sessionCheck || session.binding!==binding || (session.expires!==undefined && session.expires<=Date.now()))
    throw forbidden('Invalid browser binding')
  const url=new URL(login.sessionCheck.path,start)
  if (url.origin!==new URL(start).origin) throw forbidden('Invalid account endpoint')
  const rule={origin:url.origin,path:url.pathname,query:[...url.searchParams.keys()],methods:['GET' as const],local:false}
  const response=await send([{type:'network.http',rules:[rule]}],url.href,signal,'GET',undefined,cookieHeader(login,session),
    undefined,false,undefined,undefined,undefined,true)
  if (!response.ok || response.redirected) {
    await response.body?.cancel()
    if (response.status===401 || response.status===403 || [301,302,303,307,308].includes(response.status))
      throw new SignInRequired('Session check requires sign-in')
    throw forbidden('Session check rejected')
  }
  const page=await limitedText(response,192*1024)
  signal.throwIfAborted()
  const secrets=[session.value,...session.extra??[],...privateValues]
  if (secrets.some(value=>value && page.includes(value))) throw forbidden('Unsafe account response')
  const result=z.strictObject({id:z.string().regex(/^[A-Za-z0-9._@-]{1,160}$/),label:z.string().min(1).max(256)})
    .parse(await identify(page,signal))
  signal.throwIfAborted()
  return {subject:result.id,account:{id:sessionAccountId(url.origin,result.id),label:result.label}}
}

export function sessionHeader(grants:Grant[],session:Session|undefined,target:string,method:string) {
  if (!session?.value) return
  const login = grants.find((g):g is Login=>g.type==='browser' && browserBinding(g)===session.binding) ??
    grants.flatMap(g=>g.type==='network.http' && g.formLogin && formBinding(g.formLogin)===session.binding?[g.formLogin]:[])[0]
  if (!login?.sessionCookie || (session.expires!==undefined && session.expires<=Date.now())) throw forbidden('Browser session expired or revoked')
  const url = new URL(target)
  if (('issuer' in login?login.origin:new URL(login.start).origin)!==url.origin) return
  // Broad transport permission alone never authorizes forwarding a cookie.
  if (!matchesHttp(grants,target,method,false) && !matchesHttp(grants,target,method,true)) return
  if (login.sessionCheck && !url.pathname.startsWith(login.sessionCheck.cookiePath)) return
  return cookieHeader(login,session)
}

export function browserAttempts(lifetime:AbortSignal,identify?:Identify) {
  const attempts=managedAttempts(lifetime)
  return {
    ...attempts,
    begin(id:string, profile:AuthenticationProfile, login:Login, config:Record<string,unknown>,password?:PasswordLogin):ConnectStep {
      return attempts.begin(id,login.mode,signal=>signIn(profile,login,signal,password).then(async session=>{
        if (login.sessionCheck && !identify) throw forbidden('No account check available')
        if (login.sessionQuery)
          await checkQuery(new URL(login.start).origin,login.sessionQuery,session.queryValues!,signal)
        const checked=login.operation ? await checkOperation(login,session.operation!,signal)
          : login.sessionCheck ? await identifySession(login,session,identify!,signal) : undefined
        if (checked) session.subject=checked.subject
        return {credentials:{session,...(password?{passwordLogin:password}:{})},config,...(checked?{account:checked.account}:{})}
      }))
    },
  }
}

export function managedAttempts(lifetime:AbortSignal) {
  const attempts = new Map<string,Attempt>()
  function cancel(id:string) {
    const attempt = attempts.get(id)
    if (!attempt) return
    attempts.delete(id)
    clearTimeout(attempt.timer)
    attempt.controller.abort()
  }
  lifetime.addEventListener('abort',()=>{ for (const id of attempts.keys()) cancel(id) },{once:true})
  return {
    begin(id:string, mode:Login['mode'], start:(signal:AbortSignal)=>Promise<Connected>):ConnectStep {
      lifetime.throwIfAborted()
      if (attempts.size>=8 || attempts.has(id)) throw forbidden('Too many browser sign-ins')
      const attempt:Attempt = {controller:new AbortController(),timer:setTimeout(()=>cancel(id),300_000).unref()}
      attempts.set(id,attempt)
      const signal=attempt.controller.signal
      void start(signal).then(result=>{
        if (!signal.aborted) attempt.result=result
      }).catch(()=>{attempt.failed=true})
      return {device:{browser:true,instructions:mode==='interactive'?'Complete sign-in using the browser on this device.':'Waiting for the managed browser to finish signing in.',expiresIn:300,interval:1},pending:{id}}
    },
    poll(id:string):PollResult {
      lifetime.throwIfAborted()
      const attempt = attempts.get(id)
      if (!attempt || attempt.failed) {
        cancel(id)
        throw forbidden('Browser sign-in ended. Start a new connection.')
      }
      if (!attempt.result) return {wait:true,interval:1}
      cancel(id)
      return attempt.result
    },
    cancel,
  }
}

// A background grant is independent of the interactive grant. Match both
// to the same cookie and HTTPS origin before reusing a connection's profile.
export function compatibleRefresh(login:Login, other:Grant):other is Login {
  return login.mode==='interactive' && !!login.sessionCookie && other.type==='browser' &&
    other.mode==='background' && other.passwordForm===login.passwordForm && (!login.passwordForm || login.start===other.start) && other.sessionCookie===login.sessionCookie && JSON.stringify(login.sessionCheck)===JSON.stringify(other.sessionCheck) &&
    new URL(other.start).origin===new URL(login.start).origin
}

export async function renewSession(login:Login,allowed:Grant[],session:Session|undefined,target:string,method:string,
  profile:()=>AuthenticationProfile,signal:AbortSignal,identify?:Identify,send=approvedRequest,password?:PasswordLogin) {
  if (!session?.value || session.binding!==browserBinding(login) || (!login.sessionCheck && session.expires===undefined) ||
      (session.expires!==undefined && session.expires>Date.now()+30_000) || new URL(login.start).origin!==new URL(target).origin ||
      (!matchesHttp(allowed,target,method,false) && !matchesHttp(allowed,target,method,true))) return
  const candidates=allowed.filter(g=>compatibleRefresh(login,g))
  if (candidates.length!==1) return
  signal.throwIfAborted()
  if (login.sessionCheck && (!identify || !session.subject)) throw forbidden('Missing browser account binding')
  const active=AbortSignal.any([signal,AbortSignal.timeout(30_000)])
  if (session.expires===undefined) {
    // Check once before the operation. Never retry a write after an uncertain result.
    try {
      const current=await identifySession(login,session,identify!,active,send)
      if (current.subject!==session.subject) throw forbidden('Browser account changed. Reconnect to continue.')
      return
    } catch (error) {
      if (!(error instanceof SignInRequired)) throw error
      active.throwIfAborted()
    }
  }
  const fresh=await signIn(profile(),candidates[0],active,password)
  if (login.sessionCheck) {
    const checked=await identifySession(candidates[0],fresh,identify!,active,send)
    if (checked.subject!==session.subject) throw forbidden('Browser account changed. Reconnect to continue.')
    fresh.subject=checked.subject
  }
  signal.throwIfAborted()
  return {...fresh,binding:session.binding}
}
