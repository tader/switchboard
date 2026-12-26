// Trusted bootstrap. Only this file is part of the static module graph.
// The parent treats every output line (including forged ones) as untrusted.
const input = Deno.stdin.readable.pipeThrough(new TextDecoderStream()).getReader()
let buffer = ''
async function receive() {
  while (!buffer.includes('\n')) {
    const { value, done } = await input.read()
    if (done) throw new Error('Channel closed')
    buffer += value
  }
  const end = buffer.indexOf('\n')
  const message = JSON.parse(buffer.slice(0, end))
  buffer = buffer.slice(end + 1)
  return message
}
const send = message => console.log(JSON.stringify(message))
const { protocol, entry, source, args, socket } = await receive()
if (protocol !== 1) throw new Error('Unsupported host protocol')
const plugin = await import(entry ?? 'data:application/typescript;base64,' + source)
let queue = Promise.resolve()
function store(area) {
  function call(op,key,value) {
    const result = queue.then(async () => {
      send({type:'storage',area,op,key,value})
      const response = await receive()
      if (response.error) throw new Error(response.error)
      return response.value
    })
    queue = result.catch(() => {})
    return result
  }
  function batch(commands) {
    // Keep an entire transfer together when the plugin queues concurrent calls.
    const result = queue.then(async () => {
      if (!Array.isArray(commands) || !commands.length || commands.length > 128) throw Error('Invalid batch')
      const encoder = new TextEncoder()
      const groups = [[]]
      let size = 0
      for (const command of commands) {
        const length = encoder.encode(JSON.stringify(command)).length + 1
        if (length > 250 * 1024) throw Error('Storage command too large')
        if (size + length > 250 * 1024) {
          groups.push([])
          size = 0
        }
        groups.at(-1).push(command)
        size += length
      }
      for (const [index, part] of groups.entries()) {
        const last = index === groups.length - 1
        send(groups.length === 1 ? {type:'storage',area,op:'batch',commands:part}
          : {type:'storage',area,op:'fragment',index,last,commands:part})
        const response = await receive()
        if (response.error) throw Error(response.error)
        if (last) return response.value
      }
    })
    queue = result.catch(() => {})
    return result
  }
  return {batch,getMany:keys=>resource({type:'storage',area,op:'getMany',keys}),
    get:key=>call('get',key), set:(key,value)=>call('set',key,value), delete:key=>call('delete',key)}
}
function resource(message) {
  const result = queue.then(async () => {
    send(message)
    const response = await receive()
    if (response.error) throw new Error(response.error)
    return response.value
  })
  queue = result.catch(() => {})
  return result
}
const uploadResult=Symbol('upload')
const streamResult=Symbol('stream')
const ctx = {
  stream:()=>streamResult,
  upload:()=>uploadResult,
  call:(dependency,operation,input)=>resource({type:'helper',dependency,operation,input}),
  filesystem:{
    read:(root,name)=>resource({type:'file',op:'read',root,name}),
    create:(root,name,value)=>resource({type:'file',op:'create',root,name,value}),
  },
  program:{
    workflow:(name,stage,data)=>resource({type:'program',op:'workflow',name,stage,data}),
    start:(name,action)=>resource({type:'program',op:'start',name,action}),
    stop:(name,action)=>resource({type:'program',op:'stop',name,action}),
    run:(name,action)=>resource({type:'program',name,action})},
  secrets:{read(name) {
    const result = queue.then(async () => {
      send({type:'secret',name})
      const response = await receive()
      if (response.error) throw new Error(response.error)
      return response.value
    })
    queue = result.catch(() => {})
    return result
  }},
  websocket:{async receive(url) { return (await ctx.http.fetch(url)).text() }},
  storage:{persistent:store('persistent'),private:store('private'),cache:store('cache')},
  http: {
    fetch(url, { method = 'GET', body, headers } = {}) {
      const result = queue.then(async () => {
        send({ type: 'request', url, method, body, headers })
        const response = await receive()
        if (response.error) throw new Error(response.error)
        return new Response(response.body, { status: response.status, headers: response.headers })
      })
      queue = result.catch(() => {})
      return result
    },
  },
}
if(socket) await socketSession()
const result = await plugin.default(ctx, args)
send(result===uploadResult ? {type:'upload'} : result===streamResult ? {type:'stream'} : { type: 'result', value: result ?? null })

// This channel carries only text frames after host-managed authentication.
async function socketSession() {
  const pending = new Map()
  const frames = []
  let reader
  const channel = {
    closed:new Promise(()=>{}),
    async send(value){send({type:'frame',value})},
    receive(signal){
      signal.throwIfAborted()
      if(frames.length) return Promise.resolve(frames.shift())
      return new Promise((resolve,reject)=>{
        const cancel=()=>reject(Error('Cancelled'))
        signal.addEventListener('abort',cancel,{once:true})
        reader=value=>{signal.removeEventListener('abort',cancel);resolve(value)}
      })
    },
  }
  const session=plugin.createSession(channel,new AbortController().signal)
  send({type:'ready'})
  async function start({type,id,operationId,args}) {
    const controller=new AbortController()
    pending.set(id,controller)
    try {
      if(type==='subscribe') {
        const subscription=await session.subscribe(operationId,args,value=>send({type:'event',id,value}),controller.signal)
        if(controller.signal.aborted) await subscription.stop?.()
        else controller.signal.addEventListener('abort',()=>{void Promise.resolve(subscription.stop?.()).catch(()=>{})},{once:true})
        send({type:'complete',id})
      } else {
        const value=await session.call(operationId,args,controller.signal)
        pending.delete(id)
        send({type:'complete',id,value})
      }
    } catch {
      pending.delete(id)
      send({type:'error',id})
    }
  }
  while(true) {
    const message=await receive()
    if(message.type==='frame') {
      if(reader) {const consume=reader;reader=undefined;consume(message.value)}
      else if(frames.length<128) frames.push(message.value)
      else throw Error('Too many frames')
    } else if(message.type==='cancel') {
      pending.get(message.id)?.abort()
      pending.delete(message.id)
    } else void start(message)
  }
}
