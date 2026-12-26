import { forbidden } from '../../http.ts'
import type { AuthenticationPage } from '../api.ts'

export type PasswordLogin={username:string,password:string}

export function passwordLogin(username:unknown,password:unknown):PasswordLogin {
  if(typeof username!=='string' || !username.trim() || username.length>512 ||
      typeof password!=='string' || !password || password.length>2048)
    throw forbidden('Enter a username and password')
  return {username,password}
}

// The page can read the credentials after insertion. Only use the reviewed
// top-level document, never a redirect, a subframe or a worker-chosen selector.
export async function fillLogin(page:AuthenticationPage,frameId:string,start:string,login:PasswordLogin) {
  const {executionContextId}=await page.call('Page.createIsolatedWorld',{frameId,worldName:'switchboard-login'})
  if (!Number.isInteger(executionContextId)) throw forbidden('Browser context unavailable')
  const result=await page.call('Runtime.callFunctionOn',{
    executionContextId,returnByValue:true,
    arguments:[start,login.username,login.password].map(value=>({value})),
    functionDeclaration:`function(start,username,password) {
      if (window!==top || location.href!==start || document.readyState==='loading') return false
      const secrets=document.querySelectorAll('input[type="password"]')
      const secret=secrets[0], form=secret?.form
      if (secrets.length!==1 || !form) return false
      const users=[...form.elements].filter(e=>e instanceof HTMLInputElement && ['text','email'].includes(e.type))
      const safe=()=>location.href===start && form.isConnected && form.method==='post' &&
        new URL(form.action).origin===location.origin && (!form.target || form.target==='_self')
      if (users.length!==1 || !safe()) return false
      users[0].value=username
      secret.value=password
      if (safe()) HTMLFormElement.prototype.requestSubmit.call(form)
      return true
    }`,
  })
  if(result.exceptionDetails) throw forbidden('Unable to complete browser sign-in')
  return result.result?.value===true
}
