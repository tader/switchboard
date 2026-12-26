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
const { protocol, entry, source, args } = await receive()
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
const result = await plugin.default(ctx, args)
send(result===uploadResult ? {type:'upload'} : result===streamResult ? {type:'stream'} : { type: 'result', value: result ?? null })
