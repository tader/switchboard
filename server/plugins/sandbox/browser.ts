import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import type { AuthenticationProfile, Connected, ConnectStep, PollResult } from '../api.ts'
import { matchesHttp, type Grant } from './permissions.ts'
import { forbidden } from '../../http.ts'

type Login = Extract<Grant,{type:'browser'}>
type Session = { binding:string; record?:string; value?:string; expires?:number }
type Attempt = { controller:AbortController; timer:NodeJS.Timeout; result?:Connected; failed?:boolean }

export function browserBinding(login:Login) {
  return createHash('sha256').update(JSON.stringify([login.mode,login.start,login.complete,login.sessionCookie,...(login.oidc?[login.oidc]:[])])).digest('hex')
}

export function browserSecret(grants:Grant[],session:Session|undefined,name:string) {
  if (!session?.record || !grants.some(g=>g.type==='secrets.read' && g.name===name)) return
  if (grants.some(g=>g.type==='browser' && g.oidc?.secret===name && browserBinding(g)===session.binding))
    return session.record
}

// The browser has ordinary host network access. No CDP command, page content,
// redirect URL, cookie or profile path is returned over the plugin channel.
export async function signIn(profile:AuthenticationProfile, login:Login, signal:AbortSignal):Promise<Session> {
  const start = new URL(login.start)
  return profile.run({headless:login.mode==='background',signal,timeoutMs:300_000}, async (browser,active)=>{
    active.throwIfAborted()
    const page = await browser.page(start.href)
    while (true) {
      active.throwIfAborted()
      const tree = await page.call('Page.getFrameTree')
      const frame = tree?.frameTree?.frame
      const current = typeof frame?.url === 'string' ? URL.parse(frame.url) : null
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
        if (!login.sessionCookie) return {binding}
        const {cookies} = await page.call('Network.getCookies',{urls:[start.origin+'/']})
        const matching = cookies.filter((c:any)=>c.name===login.sessionCookie && c.secure===true &&
          c.domain===start.hostname && c.path==='/' && !c.partitionKey && !c.partitionKeyOpaque &&
          typeof c.value==='string' && /^[\x21-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4096}$/.test(c.value) &&
          (c.session===true || c.expires*1000>Date.now()))
        if (matching.length===1) {
          const cookie = matching[0]
          return {binding,value:cookie.value,expires:cookie.session ? undefined : cookie.expires*1000}
        }
      }
      await delay(400,undefined,{signal:active})
    }
  })
}

export function sessionHeader(grants:Grant[],session:Session|undefined,target:string,method:string) {
  if (!session?.value) return
  const login = grants.find((g):g is Login=>g.type==='browser' && browserBinding(g)===session.binding)
  if (!login?.sessionCookie || (session.expires!==undefined && session.expires<=Date.now())) throw forbidden('Browser session expired or revoked')
  const url = new URL(target)
  if (new URL(login.start).origin!==url.origin) return
  // Broad transport permission alone never authorizes forwarding a cookie.
  if (!matchesHttp(grants,target,method,false) && !matchesHttp(grants,target,method,true)) return
  return login.sessionCookie+'='+session.value
}

export function browserAttempts(lifetime:AbortSignal) {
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
    begin(id:string, profile:AuthenticationProfile, login:Login, config:Record<string,unknown>):ConnectStep {
      lifetime.throwIfAborted()
      if (attempts.size>=8 || attempts.has(id)) throw forbidden('Too many browser sign-ins')
      const attempt:Attempt = {controller:new AbortController(),timer:setTimeout(()=>cancel(id),300_000).unref()}
      attempts.set(id,attempt)
      void signIn(profile,login,attempt.controller.signal).then(session=>{
        if (!attempt.controller.signal.aborted) attempt.result={credentials:{session},config}
      },()=>{attempt.failed=true})
      return {device:{browser:true,instructions:login.mode==='interactive'?'Complete sign-in using the browser on this device.':'Waiting for the managed browser to finish signing in.',expiresIn:300,interval:1},pending:{id}}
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
    other.mode==='background' && other.sessionCookie===login.sessionCookie &&
    new URL(other.start).origin===new URL(login.start).origin
}

export async function renewSession(login:Login,allowed:Grant[],session:Session|undefined,target:string,method:string,
  profile:()=>AuthenticationProfile,signal:AbortSignal) {
  if (!session?.value || session.binding!==browserBinding(login) || session.expires===undefined ||
      session.expires>Date.now()+30_000 || new URL(login.start).origin!==new URL(target).origin ||
      (!matchesHttp(allowed,target,method,false) && !matchesHttp(allowed,target,method,true))) return
  const candidates=allowed.filter(g=>compatibleRefresh(login,g))
  if (candidates.length!==1) return
  signal.throwIfAborted()
  const fresh=await signIn(profile(),candidates[0],AbortSignal.any([signal,AbortSignal.timeout(30_000)]))
  signal.throwIfAborted()
  return {...fresh,binding:session.binding}
}
