import {watch} from 'node:fs'
import {join} from 'node:path'

// Watch the parent so an atomic file replacement is observed too. Revalidate
// before launch, on change, and periodically for filesystems that miss events.
export function monitorPolicy(dataDir:string,valid:()=>boolean) {
  const controller=new AbortController()
  const revoke=()=>controller.abort()
  const watcher=watch(join(dataDir,'isolated-private'),{persistent:false},check)
  watcher.on('error',revoke)
  const timer=setInterval(check,250).unref()
  function check() {
    try { if (!valid()) revoke() } catch { revoke() }
  }
  function close() {
    clearInterval(timer)
    watcher.close()
  }
  check()
  if (controller.signal.aborted) {
    close()
    throw Error('Program approval changed')
  }
  return {signal:controller.signal,close,check}
}
