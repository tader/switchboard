import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

const key=z.string().min(1).max(256).regex(/^[^\0]+$/)
const value=z.string().max(48*1024)
const command=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('check'),key,value:value.nullable()}),
  z.strictObject({op:z.literal('set'),key,value}),
  z.strictObject({op:z.literal('delete'),key}),
])
const scope={type:z.literal('storage'),area:z.enum(['persistent','private','cache'])}
const operation=z.discriminatedUnion('op',[
  z.strictObject({...scope,op:z.literal('get'),key}),
  z.strictObject({...scope,op:z.literal('getMany'),keys:z.array(key).min(1).max(5)}),
  z.strictObject({...scope,op:z.literal('set'),key,value}),
  z.strictObject({...scope,op:z.literal('delete'),key}),
  z.strictObject({...scope,op:z.literal('batch'),commands:z.array(command).min(1).max(128)}),
])

const fragment=z.strictObject({
  ...scope,op:z.literal('fragment'),index:z.number().int().min(0),last:z.boolean(),
  commands:z.array(command).min(1).max(128),
})

// One accumulator per worker. Only complete batches reach the normal authorization
// and transaction path. No database or lock survives a round trip to a worker.
export function storageTransfer() {
  let pending:z.infer<typeof command>[]=[]
  let index=0
  let area:string|undefined
  let bytes=0
  return (input:unknown,size:number)=>{
    const part=fragment.parse(input)
    bytes+=size
    if (part.index!==index || (area && area!==part.area) ||
        pending.length+part.commands.length>128 || bytes>3*1024*1024) throw Error('Invalid storage transfer')
    area=part.area
    pending.push(...part.commands)
    index++
    if (!part.last) return null
    const result={type:'storage',op:'batch',area,commands:pending}
    pending=[]
    index=bytes=0
    area=undefined
    return result
  }
}

// All paths and SQL are host-owned. The child receives only string values.
export function storageFor(root:string, identity:string, user:string, connection:string, initialSnapshot=false) {
  const name = createHash('sha256').update(JSON.stringify([identity,user,connection])).digest('hex')+'.db'
  return (input:unknown) => {
    const request = operation.parse(input)
    const {area} = request
    const dir = join(root,'isolated-'+area)
    mkdirSync(dir,{recursive:true, mode:0o700})
    if (!lstatSync(dir).isDirectory()) throw Error('Invalid storage directory')
    const file = join(dir,name)
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const stat = lstatSync(file+suffix,{throwIfNoEntry:false})
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('Invalid storage file')
    }
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA max_page_count=4096; CREATE TABLE IF NOT EXISTS items(k TEXT PRIMARY KEY,v TEXT NOT NULL) STRICT')
      const read=db.prepare('SELECT v FROM items WHERE k=?')
      if (request.op==='get') return read.get(request.key)?.v ?? null
      if (request.op==='getMany') {
        db.exec('BEGIN')
        const values=request.keys.map(k=>read.get(k)?.v ?? null)
        db.exec('COMMIT')
        if (Buffer.byteLength(JSON.stringify(values))>250*1024) throw Error('Storage response too large')
        return values
      }
      const set=db.prepare('INSERT OR REPLACE INTO items VALUES(?,?)')
      const remove=db.prepare('DELETE FROM items WHERE k=?')
      db.exec('BEGIN IMMEDIATE')
      try {
        if (initialSnapshot) {
          if (request.op!=='batch') throw Error('Expected initial batch')
          const values=new Map<string,string>()
          for (const item of request.commands) {
            if (item.op==='check') {
              if ((values.get(item.key)??null)!==item.value) throw Error('Invalid initial check')
            } else if (item.op==='set') values.set(item.key,item.value)
            else values.delete(item.key)
          }
          if (!values.size) throw Error('Empty initial snapshot')
          // A crash between the two database commits may leave a complete copy.
          const count=db.prepare('SELECT count(*) AS n FROM items').get()!.n
          if (count!==0) {
            const matches=count===values.size && [...values].every(([k,v])=>read.get(k)?.v===v)
            db.exec('ROLLBACK')
            return matches
          }
        }
        for (const item of request.op==='batch' ? request.commands : [request]) {
          if (item.op==='delete') remove.run(item.key)
          else if (item.op==='set') set.run(item.key,item.value)
          else if ((read.get(item.key)?.v ?? null)!==item.value) {
            db.exec('ROLLBACK')
            return false
          }
        }
        db.exec('COMMIT')
        return request.op==='batch' ? true : null
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    } finally { db.close() }
  }
}
