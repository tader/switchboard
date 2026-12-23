import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {WebSocketServer} from 'ws'
import {approvedRequest} from '../server/plugins/sandbox/network.ts'
import {permissionSchema} from '../server/plugins/sandbox/permissions.ts'

test('checked connections separate public and local networks and bind writes to the approved method', async t=>{
  const seen:string[]=[]
  const server = createServer(async(req,res)=>{
    let data=''
    for await(const part of req) data+=part
    seen.push(req.method+' '+req.url+' '+data)
    res.end('received')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const addr=server.address()
  assert.ok(addr && typeof addr==='object')
  const origin='http://127.0.0.1:'+addr.port
  const signal=AbortSignal.timeout(3000)
  const grants=permissionSchema.parse({version:1,required:[{type:'network.http',rules:[{origin,local:true,methods:['POST'],path:'/save'}]}]}).required
  await assert.rejects(approvedRequest([{type:'network.connect'}],origin+'/',signal,'GET'),/denied/)
  await assert.rejects(approvedRequest([{type:'network.local'}],'https://1.1.1.1/',signal,'GET'),/denied/)
  await assert.rejects(approvedRequest(grants,origin+'/save',signal,'GET'),/denied/)
  await assert.rejects(approvedRequest(grants,origin+'/other',signal,'POST'),/denied/)
  assert.equal(await (await approvedRequest(grants,origin+'/save',signal,'POST','test')).text(),'received')
  assert.equal(await (await approvedRequest([{type:'network.local'}],origin+'/',signal,'GET')).text(),'received')
  assert.deepEqual(seen,['POST /save test','GET / '])
  const ws = new WebSocketServer({server})
  t.after(()=>ws.close())
  ws.on('connection',client=>client.send('event'))
  const stream=origin.replace('http:','ws:')
  const events=permissionSchema.parse({version:1,required:[{type:'network.http',rules:[{origin:stream,local:true,methods:['GET'],path:'/events'}]}]}).required
  await assert.rejects(approvedRequest(events,origin+'/events',signal,'GET'),/denied/)
  assert.equal(await (await approvedRequest(events,stream+'/events',signal,'GET')).text(),'event')
})

test('multiple socket messages preserve framing and downstream cancellation closes the socket',{timeout:5000},async t=>{
  const {forwardStream}=await import('../server/plugins/sandbox/stream.ts')
  const ws=new WebSocketServer({host:'127.0.0.1',port:0})
  t.after(()=>{for (const client of ws.clients) client.terminate(); ws.close()})
  await once(ws,'listening')
  const addr=ws.address()
  assert.ok(addr && typeof addr==='object')
  const url='ws://127.0.0.1:'+addr.port+'/events'
  const open=(signal:AbortSignal)=>approvedRequest([{type:'network.local'}],url,signal,'GET',undefined,undefined,undefined,true)
  const closed=new Promise<void>(resolve=>ws.on('connection',client=>{
    client.once('close',()=>resolve())
    client.send('one\ntwo')
    client.send('three')
  }))
  let releases=0
  const response=await forwardStream(open,AbortSignal.timeout(4000),()=>{releases++})
  const reader=response.body!.getReader()
  assert.equal(response.headers.get('content-type'),'application/x-ndjson')
  for (const expected of ['one\ntwo','three']) assert.equal(JSON.parse(new TextDecoder().decode((await reader.read()).value)),expected)
  await reader.cancel()
  await closed
  assert.equal(releases,1)
})

test('streaming rejects socket binary data and stops unread upstream bodies on revocation',{timeout:5000},async t=>{
  const {forwardStream}=await import('../server/plugins/sandbox/stream.ts')
  const ws=new WebSocketServer({host:'127.0.0.1',port:0})
  t.after(()=>{for (const client of ws.clients) client.terminate(); ws.close()})
  await once(ws,'listening')
  const addr=ws.address()
  assert.ok(addr && typeof addr==='object')
  const url='ws://127.0.0.1:'+addr.port+'/events'
  ws.on('connection',client=>client.send(Buffer.from('binary')))
  const open=(signal:AbortSignal)=>approvedRequest([{type:'network.local'}],url,signal,'GET',undefined,undefined,undefined,true)
  const response=await forwardStream(open,AbortSignal.timeout(4000),()=>{})
  await assert.rejects(response.text())
  let stopped=false, releases=0
  const stop=new AbortController()
  const upstream=new Response(new ReadableStream({cancel(){stopped=true}}),{headers:{'content-type':'text/html'}})
  const output=await forwardStream(async()=>upstream,stop.signal,()=>{releases++})
  assert.equal(output.headers.get('content-type'),'application/octet-stream')
  stop.abort()
  assert.ok(stopped)
  assert.equal(releases,1)
  await assert.rejects(output.text())
})

test('upload framing rejects invalid lengths, buffered overflows and incomplete streams',{timeout:5000},async t=>{
  const {bufferedBody,proxyUpload}=await import('../server/plugins/sandbox/upload.ts')
  const make=(length:string,method='PUT')=>new Request('https://example.org/',{
    method,headers:{'content-length':length},body:new Uint8Array([1,2,3]),
  })
  for(const size of ['0','-1','1e2','268435457','']) assert.throws(()=>proxyUpload(make(size)))
  assert.throws(()=>proxyUpload(make('3','DELETE')))
  const tooBig=new Request('https://example.org/',{method:'PUT',body:new Uint8Array(262145)})
  await assert.rejects(bufferedBody(tooBig),{status:413})
  assert.deepEqual([...await bufferedBody(make('3'))],[1,2,3])
  const server=createServer((req,res)=>{
    req.on('error',()=>{})
    req.resume()
    req.on('end',()=>{res.writeHead(307,{location:'/other'});res.end()})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const address=server.address()
  assert.ok(address && typeof address==='object')
  const url='http://127.0.0.1:'+address.port+'/test'
  const upload=(size:string)=>approvedRequest([{type:'network.local'}],url,AbortSignal.timeout(3000),'PUT',undefined,undefined,undefined,true,proxyUpload(make(size)))
  await assert.rejects(upload('2'))
  await assert.rejects(upload('4'))
  assert.equal((await upload('3')).status,502)
})

test('handler requests revalidate after lookup, reject forged scope and never inherit broad grants',async t=>{
  const {handlerNetwork}=await import('../server/plugins/sandbox/handler-network.ts')
  const server=createServer((_req,res)=>{hits++;res.end('ok')})
  let hits=0,checks=0
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const address=server.address()
  assert.ok(address && typeof address==='object')
  const origin='http://127.0.0.1:'+address.port
  const handler='view/list'
  const grants=permissionSchema.parse({version:1,required:[{type:'network.local'},{type:'network.http',rules:[
    {origin,local:true,handler,path:'/items',methods:['GET']},
    {origin,local:true,path:'/private',methods:['GET']},
  ]}]}).required
  const send=handlerNetwork(handler,true,origin,grants,{},undefined,()=>{if(++checks===2) throw Error('revoked')})!
  const signal=AbortSignal.timeout(2000)
  const input={type:'request',url:'/items',method:'GET'}
  await assert.rejects(send(input,signal),/revoked/)
  for(const change of [{handler:'view/other'},{url:'/private'},{url:'//other.invalid/'},{url:origin+'/items'},{body:'{}'},{method:'DELETE'}]){
    await assert.rejects(send({...input,...change},signal))
  }
  assert.equal(handlerNetwork('collect',true,origin,grants,{},undefined,()=>{}),undefined)
  assert.equal(hits,0)
  assert.equal(await (await send(input,signal)).text(),'ok')
  assert.equal(hits,1)
})

test('live message framing handles fragmented UTF-8, comments, incomplete events and bounded input',async()=>{
  const {messages}=await import('../server/plugins/sandbox/watch.ts')
  const read=async(raw:string,type='text/event-stream',socket=false)=>{
    const bytes=Buffer.from(raw)
    const body=new ReadableStream<Uint8Array>({start(controller){
      for(let i=0;i<bytes.length;i+=bytes.length>100?4096:1)
        controller.enqueue(bytes.subarray(i,i+(bytes.length>100?4096:1)))
      controller.close()
    }})
    const result:string[]=[]
    for await (const message of messages(body,type,socket)) result.push(message)
    return result
  }
  assert.deepEqual(await read('\uFEFF: comment\r\nid: 9\r\ndata: naïve\r\ndata: two\r\n\r\ndata: three\r\rdata: incomplete\n'),['naïve\ntwo','three'])
  assert.deepEqual(await read('{"item":1}\n\n{"item":2}\r\n','application/x-ndjson'),['{"item":1}','{"item":2}'])
  assert.deepEqual(await read('"text\\nmessage"\n','application/x-ndjson',true),['text\nmessage'])
  await assert.rejects(read('bad\n','application/x-ndjson'))
  await assert.rejects(read('{}\n','application/x-ndjson',true))
  await assert.rejects(read('anything','text/html'))
  await assert.rejects(read('a'.repeat(65537)))
  await assert.rejects(read(('data: '+'b'.repeat(1000)+'\n').repeat(70)))
})

test('live WebSockets bind the approved source and stop on connection changes',{timeout:5000},async t=>{
  const {watchField,receiveChanges}=await import('../server/plugins/sandbox/watch.ts')
  const {connectionChanged}=await import('../server/connection-events.ts')
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  t.after(()=>{for(const socket of server.clients)socket.terminate();server.close()})
  await once(server,'listening')
  const addr=server.address()
  assert.ok(addr && typeof addr==='object')
  const origin='ws://127.0.0.1:'+addr.port
  const rule={origin,path:'/live',local:true,query:[],methods:['GET' as const],handler:'watch'}
  const grants=permissionSchema.parse({version:1,required:[{type:'network.http',rules:[rule]}]}).required
  const signal=AbortSignal.timeout(4000)
  const connection={id:'synthetic',methodId:'isolated',serviceId:'reader',name:'test',
    credentials:{},config:{origin,sourceBinding:'source',[watchField(rule)]:true}}
  const ctx={connection,signal,checkAccess:async()=>{},publish:async()=>{},request:async()=>{throw Error()}}
  await assert.rejects(receiveChanges(ctx,'changed',signal,grants,async()=>{}),{code:'watch_not_supported'})
  const connected=once(server,'connection')
  const received:string[]=[]
  const run=receiveChanges(ctx,'source',signal,grants,async text=>{
    received.push(text)
    connectionChanged(connection.id)
  })
  const [socket,request]=await connected
  assert.equal(request.url,'/live')
  const closed=once(socket,'close')
  socket.send('first')
  socket.send('second')
  await assert.rejects(run)
  await closed
  assert.deepEqual(received,['first'])
})
