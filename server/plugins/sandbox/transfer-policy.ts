import {z} from 'zod'
import {forbidden} from '../../http.ts'

const key=z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
const literal=z.string().max(128).regex(/^[A-Za-z0-9_$.~():='-]*$/).refine(s=>s!=='.'&&s!=='..')
const path=z.array(z.union([literal.min(1),z.strictObject({
  prefix:literal.optional(),suffix:literal.optional(),owner:z.literal(true).optional(),
})])).min(1).max(16)
const parameter=z.string().regex(/^[a-zA-Z0-9$@._-]{1,96}$/).refine(s=>!/^(_method|\$httpmethod)$/i.test(s))
const query=z.record(parameter,z.string().max(512))
const domains=z.array(z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/).max(128)).min(1).max(16)
export const transferPolicy=z.strictObject({
  routes:z.array(z.strictObject({
    path,action:z.enum(['read','download','replace','create']),
    fixed:query.optional(),query:z.array(parameter).max(16).optional(),
  })).min(1).max(64),
  redirects:domains.optional(),
  owner:z.strictObject({path:z.array(literal.min(1)).min(1).max(8),query,
    field:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),except:z.array(key).max(8)}).optional(),
  write:z.array(key).max(8),
})
export const downloadPolicy=z.strictObject({
  service:key,label:z.string().min(1).max(96),request:path,target:path,redirects:domains,reference:key,
}).refine(value=>value.request.filter(p=>typeof p!=='string').length===value.target.filter(p=>typeof p!=='string').length &&
  [...value.request,...value.target].every(p=>typeof p==='string'||!Object.keys(p).length))
export function matchSegments(pattern:z.infer<typeof path>,raw:string) {
  const values=raw.split('/').slice(1)
  if(pattern.length!==values.length) return
  const bindings:{owner:boolean;value:string}[]=[]
  for(const [index,part] of pattern.entries()) {
    const actual=values[index]
    if(typeof part==='string') {
      if(actual!==part) return
      continue
    }
    const {prefix='',suffix=''}=part
    if(!actual.startsWith(prefix)||!actual.endsWith(suffix)) return
    let value
    try {value=decodeURIComponent(actual.slice(prefix.length,actual.length-suffix.length))} catch {return}
    if(!value || value.length>1024 || value==='.' || value==='..' || value.startsWith('$') || value.includes(':') || /[\x00-\x1f\x7f%/\\?#]/.test(value)) return
    bindings.push({value,owner:!!part.owner})
  }
  return bindings
}
export function transferDenied():never {throw forbidden('Transfer outside approved resources')}
