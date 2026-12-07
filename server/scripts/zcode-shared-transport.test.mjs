import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sharedZcodeTransport} from '../src/services/zcodeShared.ts';

// The shared backend parses exactly one JSON document per WS message, so this
// fixture replaces connectSharedZcode with a controllable socket and exposes it
// through a process-global registry keyed by per-test temp directories.
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-transport-'));
  const cli=path.join(dir,'zcode-cli-fake');
  fs.writeFileSync(cli,'// Codex Mobile Control: shared ZCode entry.\n'+'x'.repeat(80));
  const entry=path.join(dir,'entry.cjs');
  fs.writeFileSync(entry,'// fixture proxy entry, only its directory matters\n');
  fs.writeFileSync(path.join(dir,'zcode-shared-backend.mjs'),`import fs from 'node:fs';
import {EventEmitter} from 'node:events';
globalThis.__fakeSharedSockets??=[];
export async function connectSharedZcode(configPath){
  const config=JSON.parse(fs.readFileSync(configPath,'utf8'));
  const socket=new EventEmitter();
  socket.readyState=1;socket.sent=[];
  socket.send=value=>socket.sent.push(value);
  socket.terminate=()=>{socket.readyState=3;};
  globalThis.__fakeSharedSockets.push(socket);
  return socket;
}`);
  const configPath=path.join(dir,'config.json');
  fs.writeFileSync(configPath,JSON.stringify({enabled:true,cli,proxyPath:entry}));
  const proxy={command:process.execPath,args:[entry,'--role','gateway','--config',configPath]};
  const socketOf=()=>globalThis.__fakeSharedSockets.at(-1);
  const attach=socket=>socket.emit('message',Buffer.from(JSON.stringify({type:'attached',pid:4242})));
  const start=async()=>{
    globalThis.__fakeSharedSockets=[];
    const transport=sharedZcodeTransport(proxy,'/fixture/cwd',{ZCODE_FIXTURE:'1'});
    // connectSharedZcode resolves asynchronously; wait for the registry entry.
    for(let n=0;n<2000&&!globalThis.__fakeSharedSockets.length;n++)await new Promise(resolve=>setImmediate(resolve));
    assert.ok(globalThis.__fakeSharedSockets.length,'fake backend socket was not created');
    return {transport,socket:socketOf()};
  };
  const until=async(predicate,timeoutMs=2000)=>{
    for(let n=0;n<timeoutMs;n++){
      if(predicate())return;
      await new Promise(resolve=>setImmediate(resolve));
    }
    assert.ok(predicate(),'fixture condition not reached');
  };
  // Everything the backend receives is one JSON document per frame; the first
  // sent frame is always the attach request itself.
  const dataFrames=socket=>socket.sent.filter(row=>{try{return JSON.parse(row).type!=='attach';}catch{return false;}});
  const stdoutLines=transport=>{
    const lines=[];let tail='';
    transport.stdout.on('data',chunk=>{tail+=chunk.toString();let index;while((index=tail.indexOf('\n'))>=0){lines.push(tail.slice(0,index));tail=tail.slice(index+1);}});
    return lines;
  };
  t.after(()=>{fs.rmSync(dir,{recursive:true,force:true});});
  return {start,attach,until,stdoutLines,dataFrames};
}

test('a line written across several chunks arrives as one backend message, including a split UTF-8 sequence',async t=>{
  const {start,attach,until,dataFrames}=fixture(t);
  const {transport,socket}=await start();attach(socket);
  const payload={id:1,method:'session/send',params:{text:'跨片测试🚀ok'}};
  const bytes=Buffer.from(JSON.stringify(payload)+'\n');
  // Cut inside the multi-byte emoji so the boundary falls mid-UTF-8-sequence.
  const cut=bytes.indexOf(Buffer.from('🚀'))+1;
  transport.stdin.write(bytes.subarray(0,cut));
  transport.stdin.write(bytes.subarray(cut,bytes.length-4));
  transport.stdin.write(bytes.subarray(bytes.length-4));
  await until(()=>dataFrames(socket).length===1);
  assert.deepEqual(JSON.parse(dataFrames(socket)[0]),payload);
});

test('multiple lines in one write arrive as separate ordered messages',async t=>{
  const {start,attach,until,dataFrames}=fixture(t);
  const {transport,socket}=await start();attach(socket);
  const lines=[1,2,3].map(id=>JSON.stringify({id,method:'session/list'})).join('\n')+'\n';
  transport.stdin.write(lines);
  await until(()=>dataFrames(socket).length===3);
  assert.deepEqual(dataFrames(socket).map(row=>JSON.parse(row).id),[1,2,3]);
});

test('a long line far beyond 16 KiB is forwarded whole instead of being treated as a chunk boundary',async t=>{
  const {start,attach,until,dataFrames}=fixture(t);
  const {transport,socket}=await start();attach(socket);
  const big='x'.repeat(1024*1024);
  transport.stdin.write(JSON.stringify({id:9,payload:big})+'\n');
  await until(()=>dataFrames(socket).length===1);
  assert.equal(dataFrames(socket).length,1);
  assert.equal(JSON.parse(dataFrames(socket)[0]).payload.length,big.length);
});

test('frames written before attach are drained in write order once the attach completes',async t=>{
  const {start,attach,until,dataFrames}=fixture(t);
  const {transport,socket}=await start();
  transport.stdin.write(JSON.stringify({id:'early-1'})+'\n');
  transport.stdin.write(JSON.stringify({id:'early-2'})+'\n');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(dataFrames(socket),[],'Nothing but the attach request is sent before attach completes');
  attach(socket);
  await until(()=>dataFrames(socket).length===2);
  assert.deepEqual(dataFrames(socket).map(row=>JSON.parse(row).id),['early-1','early-2']);
  assert.equal(JSON.parse(socket.sent[0]).type,'attach');
});

test('each requestId receives exactly one response on stdout, in request order',async t=>{
  const {start,attach,until,stdoutLines,dataFrames}=fixture(t);
  const {transport,socket}=await start();attach(socket);
  const lines=stdoutLines(transport);
  for(let id=1;id<=5;id++)transport.stdin.write(JSON.stringify({id,method:'session/read',params:{sessionId:'s'+id}})+'\n');
  await until(()=>dataFrames(socket).length===5);
  for(const frame of dataFrames(socket)){
    const request=JSON.parse(frame);
    queueMicrotask(()=>socket.emit('message',Buffer.from(JSON.stringify({id:request.id,result:{ok:true,sessionId:request.params.sessionId}}))));
  }
  await until(()=>lines.length===5);
  assert.deepEqual(lines.map(row=>JSON.parse(row).id),[1,2,3,4,5]);
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(lines.length,5,'No duplicate or late responses');
});

test('normal EOF after the queue drains settles exitCode 0 and closes the socket',async t=>{
  const {start,attach,until,dataFrames}=fixture(t);
  const {transport,socket}=await start();attach(socket);
  transport.stdin.write(JSON.stringify({id:'flush'})+'\n');
  await until(()=>dataFrames(socket).length===1);
  transport.stdin.end();
  const result=await transport;
  assert.equal(result.exitCode,0);
  assert.equal(socket.readyState,3);
  transport.stdout.resume();
  await until(()=>transport.stdout.readableEnded);
});

test('EOF inside an unfinished line is a definite failure, not a final message',async t=>{
  const {start,attach,dataFrames}=fixture(t);
  const {transport,socket}=await start();attach(socket);
  transport.stdin.write(JSON.stringify({id:'half'}));
  transport.stdin.end();
  const result=await transport;
  assert.equal(result.exitCode,1);
  assert.deepEqual(dataFrames(socket),[],'The partial frame is dropped, never forwarded');
});

test('a socket closed before attach rejects with exitCode 1 and releases the attach timer',async t=>{
  const {start,until}=fixture(t);
  const {transport,socket}=await start();
  socket.emit('close');
  const result=await transport;
  assert.equal(result.exitCode,1);
  transport.stdout.resume();
  await until(()=>transport.stdout.readableEnded);
});

test('a remote close mid-session reports failure and queued frames are never sent',async t=>{
  const {start,dataFrames}=fixture(t);
  const {transport,socket}=await start();
  transport.stdin.write(JSON.stringify({id:'queued'})+'\n');
  socket.emit('close');
  const result=await transport;
  assert.equal(result.exitCode,1);
  assert.deepEqual(dataFrames(socket),[],'Only the attach request was ever sent, no data frame leaked');
});

test('kill is idempotent, settles once, and writes after close cannot crash the stream',async t=>{
  const {start,until}=fixture(t);
  const {transport,socket}=await start();
  assert.equal(transport.kill(),true);
  assert.equal(transport.kill(),true);
  const result=await transport;
  assert.equal(result.exitCode,0);
  transport.stdin.write(JSON.stringify({id:'late'})+'\n');
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(socket.readyState,3);
  transport.stdout.resume();
  await until(()=>transport.stdout.readableEnded);
});
