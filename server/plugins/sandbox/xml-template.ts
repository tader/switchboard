import { z } from 'zod'

// The manifest supplies literal text and typed slots, never an expression or code.
// Match once from left to right with bounded, non-nested repeats.
const literal=z.string().min(1).max(4096).regex(/^[\x20-\x7e]+$/)
const field=z.strictObject({type:z.enum(['identifier','integer','date-dmy'])})
const part=z.union([literal,field])
const repeat=z.strictObject({
  type:z.literal('repeat'),
  min:z.number().int().min(1).max(128),
  max:z.number().int().min(1).max(128),
  parts:z.array(part).min(1).max(16),
}).refine(group=>group.min<=group.max && typeof group.parts[0]==='string')
export const navigationTemplate=z.array(z.union([part,repeat])).min(1).max(128)
  .refine(parts=>typeof parts[0]==='string' && parts[0].startsWith('<') &&
    typeof parts.at(-1)==='string' && String(parts.at(-1)).endsWith('>') &&
    JSON.stringify(parts).length<=16384)

export function matchesNavigation(parts:z.output<typeof navigationTemplate>,body:string) {
  let offset=0
  const consume=(token:z.output<typeof part>)=>{
    if (typeof token==='string') {
      if (!body.startsWith(token,offset)) return false
      offset+=token.length
      return true
    }
    const pattern=token.type==='integer' ? /-?\d{1,10}/y :
      token.type==='date-dmy' ? /\d{2}-\d{2}-\d{4}/y : /[A-Za-z0-9._{}-]{1,128}/y
    pattern.lastIndex=offset
    if (!pattern.test(body)) return false
    offset=pattern.lastIndex
    return true
  }
  for (const token of parts) {
    if (typeof token!=='string' && token.type==='repeat') {
      let count=0
      while(count<token.max && body.startsWith(String(token.parts[0]),offset)) {
        if (!token.parts.every(consume)) return false
        count++
      }
      if (count<token.min) return false
    } else if (!consume(token)) return false
  }
  return offset===body.length
}
