import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {fileURLToPath,pathToFileURL} from 'node:url';

const source=process.env.CONSOLE_TEST_SRC||fileURLToPath(new URL('../../components/local-console/src',import.meta.url));
const {applyDesktop,relayDesktop}=await import(pathToFileURL(path.join(source,'claude-desktop.mjs')));

async function fixture(t,fetchImpl,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'claude-relay-retry-'));
  const home=path.join(root,'home'),dir=path.join(root,'store'),localAppData=path.join(root,'app');
  fs.mkdirSync(path.join(home,'.claude'),{recursive:true});
  fs.writeFileSync(path.join(home,'.claude','settings.json'),JSON.stringify({env:{ANTHROPIC_BASE_URL:'https://fixture.example/anthropic',ANTHROPIC_AUTH_TOKEN:'fixture-secret',ANTHROPIC_DEFAULT_OPUS_MODEL:'claude-opus-fixture'}}));
  applyDesktop({userHome:home,localAppData,dir,useLocalRelay:true});
  if(options.ecnu)fs.writeFileSync(path.join(dir,'claude-desktop-ecnu.json'),JSON.stringify({haiku:true}));
  const server=http.createServer((req,res)=>relayDesktop(req,res,{dir,userHome:home,localAppData,fetchImpl,ecnuCredential:options.ecnu?'ecnu-fixture-secret':undefined,retryDelay:async()=>{}}).catch(error=>{if(res.headersSent)res.destroy();else{res.writeHead(502);res.end(error.message);}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true});});
  const token=fs.readFileSync(path.join(dir,'claude-desktop-token'),'utf8').trim();
  return (model='claude-opus-5',resource='/v1/messages')=>fetch(`http://127.0.0.1:${server.address().port}/claude-desktop${resource}`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({model,max_tokens:32,stream:true,messages:[{role:'user',content:'fixture'}]})});
}
const start='event: message_start\ndata: {"type":"message_start"}\n\n';
const content='event: content_block_start\ndata: {"type":"content_block_start","index":0}\n\n';
const stop='event: message_stop\ndata: {"type":"message_stop"}\n\n';
function stream(parts,fail=false){
  const encoder=new TextEncoder();let index=0;
  return new Response(new ReadableStream({pull(controller){
    if(index<parts.length)controller.enqueue(encoder.encode(parts[index++]));
    else if(fail)controller.error(Object.assign(new Error('reset'),{code:'ECONNRESET'}));else controller.close();
  }}),{headers:{'content-type':'text/event-stream'}});
}
test('retries a reset after message_start without duplicating the streamed answer',async t=>{
  let calls=0;const request=await fixture(t,async()=>++calls===1?stream([start],true):stream([start,content,stop]));
  const response=await request();const text=await response.text();assert.equal(response.status,200,text);
  assert.equal(calls,2);assert.equal(text,start+content+stop);
});
test('does not replay a request after a content block has been forwarded',async t=>{
  let calls=0;const request=await fixture(t,async()=>{calls++;return stream([start,content],true)});
  const response=await request();await assert.rejects(response.text());assert.equal(calls,1);
});
test('retries a temporary upstream error before returning the response',async t=>{
  let calls=0;const request=await fixture(t,async()=>++calls===1?new Response('busy',{status:503}):stream([start,content,stop]));
  const response=await request();const text=await response.text();assert.equal(response.status,200,text);assert.equal(text,start+content+stop);assert.equal(calls,2);
});
test('retries a transient SSE error before any content is delivered',async t=>{
  const busy='event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n';
  let calls=0;const request=await fixture(t,async()=>++calls===1?stream([start,busy]):stream([start,content,stop]));
  const response=await request();assert.equal(response.status,200);assert.equal(await response.text(),start+content+stop);assert.equal(calls,2);
});
test('retries a reset after an empty content block, before delivering it',async t=>{
  const empty='event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"text","text":""}}\n\n';
  let calls=0;const request=await fixture(t,async()=>++calls===1?stream([start,empty],true):stream([start,content,stop]));
  const response=await request();assert.equal(response.status,200);assert.equal(await response.text(),start+content+stop);assert.equal(calls,2);
});
test('forwards a non-retryable SSE error without replay',async t=>{
  const denied='event: error\ndata: {"type":"error","error":{"type":"authentication_error","message":"denied"}}\n\n';
  let calls=0;const request=await fixture(t,async()=>{calls++;return stream([start,denied]);});
  const response=await request();assert.equal(await response.text(),start+denied);assert.equal(calls,1);
});
test('routes only Haiku to ECNU and retains the original Opus provider',async t=>{
  const calls=[];
  const request=await fixture(t,async(url,options)=>{
    calls.push({url,auth:options.headers.get('authorization'),payload:JSON.parse(options.body)});
    if(url.endsWith('/count_tokens'))return Response.json({input_tokens:42});
    if(url.includes('chat.ecnu.edu.cn'))return stream([start,content,stop]);
    return stream([start,content,stop]);
  },{ecnu:true});
  const haiku=await request('claude-haiku-4-5');assert.match(await haiku.text(),/message_stop/);
  const count=await request('claude-haiku-4-5','/v1/messages/count_tokens');assert.equal(count.status,200);assert.equal((await count.json()).input_tokens,42);
  const opus=await request();assert.equal(await opus.text(),start+content+stop);
  assert.equal(calls[0].url,'https://chat.ecnu.edu.cn/open/api/anthropic/v1/messages');assert.equal(calls[0].payload.model,'ecnu-plus');assert.equal(calls[0].payload.messages[0].content,'fixture');assert.equal(calls[0].auth,'Bearer ecnu-fixture-secret');
  assert.equal(calls[1].url,'https://chat.ecnu.edu.cn/open/api/anthropic/v1/messages/count_tokens');assert.equal(calls[1].payload.model,'ecnu-plus');
  assert.match(calls[2].url,/fixture\.example/);assert.equal(calls[2].payload.model,'claude-opus-fixture');assert.equal(calls[2].auth,'Bearer fixture-secret');
});
