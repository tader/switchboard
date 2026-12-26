import { z } from 'zod'
const key=z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine(k=>!['__proto__','constructor','prototype'].includes(k))
const path=z.string().max(256).regex(/^\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/)
export const gateway=z.strictObject({
  suffix:z.string().regex(/^[a-z][a-z0-9-]{0,20}$/).optional(),
  read:z.array(path).min(1).max(64),write:z.array(path).max(64),
}).refine(g=>new Set([...g.read,...g.write]).size===g.read.length+g.write.length)
export const endpoints=z.array(z.strictObject({id:key,baseUrl:z.string().max(1024).refine(raw=>{
  const u=URL.parse(raw)
  if (!u || u.username || u.password || u.search || u.hash || raw!==u.href.replace(/\/$/,'') ||
      !/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(u.pathname))return false
  return u.protocol==='https:' || u.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname)
})})).min(1).max(16).refine(rows=>new Set(rows.map(r=>r.id)).size===rows.length)
export const profileKeys=z.record(key,z.string().min(16).max(4096).regex(/^[\x21-\x7e]+$/))
