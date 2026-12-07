import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import WebSocket,{WebSocketServer} from 'ws';
import {rememberDesktopEnvironment,sharedBackendEnvironment} from './shared-backend.mjs';

test('Desktop reconnects after a backend generation change even when the old socket stays open, without replaying a turn',{timeout:15000},async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-desktop-generation-'));
  const token=crypto.randomBytes(32).toString('hex'),servers=[],children=[];
  let starts=0;
  const backend=async pid=>{
    const server=new WebSocketServer({host:'127.0.0.1',port:0,verifyClient:({req})=>req.headers.authorization==='Bearer '+token});
    servers.push(server);await once(server,'listening');
    server.on('connection',socket=>socket.on('message',raw=>{
      const message=JSON.parse(raw.toString());
      if(message.method==='turn/start'){starts++;return;}
      if(message.id!==undefined)socket.send(JSON.stringify({id:message.id,result:{pid}}));
    }));
    const url=`ws://127.0.0.1:${server.address().port}`;
    return {url,desktopUrl:url,token,bridgePid:1,serverPid:pid,startedAt:new Date(pid).toISOString()};
  };
  const launch=()=>{
    const child=spawn(process.execPath,[fileURLToPath(new URL('./desktop-bridge.mjs',import.meta.url)),path.join(directory,'config.json'),'app-server'],{windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,CODEX_HOME:path.join(directory,'home')}});
    children.push(child);let output='',errors='';
    child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>errors+=data);
    const exited=once(child,'exit');
    return {child,exited,output:()=>output,errors:()=>errors};
  };
  const wait=async predicate=>{const end=Date.now()+4000;while(Date.now()<end){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,20));}throw Error('Desktop generation fixture timed out');};
  try{
    await fs.writeFile(path.join(directory,'config.json'),JSON.stringify({gatewayRoot:fileURLToPath(new URL('../',import.meta.url))}));
    const first=await backend(1),next=await backend(2);
    await fs.writeFile(path.join(directory,'endpoint.json'),JSON.stringify(first));
    const old=launch();
    old.child.stdin.write(JSON.stringify({id:1,method:'initialize',params:{clientInfo:{name:'fixture',version:'1'}}})+'\n');
    await wait(()=>old.output().includes('"pid":1'));
    old.child.stdin.write(JSON.stringify({id:2,method:'turn/start',params:{threadId:'fixture'}})+'\n');
    await wait(()=>starts===1);
    assert.ok(servers[0].clients.size>0,'the previous transport is still connected');
    const temporary=path.join(directory,'endpoint.next');await fs.writeFile(temporary,JSON.stringify(next));await fs.rename(temporary,path.join(directory,'endpoint.json'));
    assert.deepEqual(await old.exited,[1,null]);
    assert.match(old.errors(),/generation changed/);
    const fresh=launch();
    fresh.child.stdin.write(JSON.stringify({id:3,method:'initialize',params:{clientInfo:{name:'fixture',version:'1'}}})+'\n');
    await wait(()=>fresh.output().includes('"pid":2'));
    assert.equal(starts,1,'an uncertain turn must not be submitted to the replacement backend');
    fresh.child.stdin.end();assert.deepEqual(await fresh.exited,[0,null]);
  }finally{
    for(const child of children)if(child.exitCode===null)child.kill();
    await Promise.all(servers.map(server=>{for(const socket of server.clients)socket.terminate();return new Promise(resolve=>server.close(resolve));}));
    await fs.rm(directory,{recursive:true,force:true});
  }
});

test('surviving owner uses reconnected Desktop environment without retaining its dead pipe',async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-desktop-env-'));
  const servers=[];
  const open=async()=>{
    const pipe=process.platform==='win32'?`\\\\.\\pipe\\codex-app-tools-${crypto.randomUUID()}`:path.join(directory,crypto.randomUUID()+'.sock');
    const server=net.createServer(socket=>socket.end());servers.push(server);
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(pipe,resolve);});
    return {server,env:{CODEX_APP_TOOLS_PIPE_PATH:pipe,BROWSER_USE_ACCESS_PIPE_PATH:pipe,BROWSER_USE_ACCESS_EXECUTOR_ID:JSON.stringify([crypto.randomUUID(),'native-browser-plugin']),BROWSER_USE_ACCESS_VERIFYING_IDENTITY:'fixture-public-identity'}};
  };
  try{
    const old=await open();
    assert.equal(await rememberDesktopEnvironment(directory,old.env),true);
    await new Promise(resolve=>old.server.close(resolve));
    const fresh=await open();
    assert.equal(await rememberDesktopEnvironment(directory,fresh.env),true);
    // This is the environment a daemon launched by the old window retains.
    const result=await sharedBackendEnvironment(directory,{...old.env,PATH:'unchanged',UNRELATED:'kept'});
    assert.equal(result.CODEX_APP_TOOLS_PIPE_PATH,fresh.env.CODEX_APP_TOOLS_PIPE_PATH);
    assert.equal(result.BROWSER_USE_ACCESS_EXECUTOR_ID,fresh.env.BROWSER_USE_ACCESS_EXECUTOR_ID);
    assert.equal(result.UNRELATED,'kept');
    assert.equal(result.PATH,'unchanged');
    // A gateway process carrying dead inherited values cannot replace the fresh record.
    assert.equal(await rememberDesktopEnvironment(directory,old.env),false);
    assert.equal((await sharedBackendEnvironment(directory,old.env)).CODEX_APP_TOOLS_PIPE_PATH,fresh.env.CODEX_APP_TOOLS_PIPE_PATH);
    await new Promise(resolve=>fresh.server.close(resolve));
    assert.equal((await sharedBackendEnvironment(directory,old.env)).CODEX_APP_TOOLS_PIPE_PATH,undefined);
  }finally{
    await Promise.all(servers.filter(server=>server.listening).map(server=>new Promise(resolve=>server.close(resolve))));
    await fs.rm(directory,{recursive:true,force:true});
  }
});

test('Desktop attaching after backend startup refreshes only after all threads become idle',{timeout:30000},async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-desktop-late-'));
  const originalHome=process.env.CODEX_HOME;
  const keys=['CODEX_APP_TOOLS_PIPE_PATH','BROWSER_USE_ACCESS_PIPE_PATH','BROWSER_USE_ACCESS_EXECUTOR_ID','BROWSER_USE_ACCESS_VERIFYING_IDENTITY'];
  const original=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  process.env.CODEX_HOME=path.join(directory,'home');for(const key of keys)delete process.env[key];
  const pipe=process.platform==='win32'?`\\\\.\\pipe\\codex-app-tools-${crypto.randomUUID()}`:path.join(directory,'desktop.sock');
  const native=net.createServer(socket=>socket.end());
  let endpoint,socket;
  const readEndpoint=async()=>JSON.parse(await fs.readFile(path.join(directory,'endpoint.json'),'utf8'));
  const wait=async predicate=>{const deadline=Date.now()+12000;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,100));}throw Error('Desktop refresh fixture timed out');};
  try{
    await fs.copyFile(fileURLToPath(new URL('./shared-backend.mjs',import.meta.url)),path.join(directory,'shared-backend.mjs'));
    await fs.writeFile(path.join(directory,'desktop-cli-resolver.mjs'),'export async function resolveDesktopCli(value){return value}');
    const packageFile=fileURLToPath(new URL('../package.json',import.meta.url));
    const fake=path.join(directory,'fixture.mjs');
    await fs.writeFile(fake,`import fs from 'node:fs/promises';import {createRequire} from 'node:module';
      const {WebSocketServer}=createRequire(${JSON.stringify(packageFile)})('ws');
      const args=process.argv.slice(2),url=new URL(args[args.indexOf('--listen')+1]);
      const token=await fs.readFile(args[args.indexOf('--ws-token-file')+1],'utf8');
      let active=true;
      const server=new WebSocketServer({host:url.hostname,port:Number(url.port),verifyClient:({req})=>req.headers.authorization==='Bearer '+token});
      server.on('connection',socket=>socket.on('message',raw=>{
        const m=JSON.parse(raw.toString());let result;
        if(m.method==='initialize')result={};
        else if(m.method==='thread/loaded/list')result={data:['fixture-thread'],nextCursor:null};
        else if(m.method==='thread/read')result={thread:{status:{type:active?'active':'idle'}}};
        else if(m.method==='fixture/state'){active=m.params.active;result={pipe:process.env.CODEX_APP_TOOLS_PIPE_PATH||null}};
        if(m.id!==undefined)socket.send(JSON.stringify({id:m.id,result:result||{}}));
      }));`);
    const config=path.join(directory,'config.json');
    await fs.writeFile(config,JSON.stringify({realCli:process.execPath,gatewayRoot:path.dirname(packageFile)}));
    await fs.writeFile(path.join(directory,'startup-args.json'),JSON.stringify([fake,'app-server']));
    const bridge=await import(pathToFileURL(path.join(directory,'shared-backend.mjs')).href);
    endpoint=await bridge.ensureSharedBackend(config);
    socket=new WebSocket(endpoint.url,{headers:{Authorization:'Bearer '+endpoint.token}});await once(socket,'open');
    let id=0;const pending=new Map();
    socket.on('message',raw=>{const m=JSON.parse(raw.toString());if(pending.has(m.id)){pending.get(m.id)(m.result);pending.delete(m.id);}});
    const call=(method,params)=>new Promise(resolve=>{const next=++id;pending.set(next,resolve);socket.send(JSON.stringify({id:next,method,params}));});
    assert.equal((await call('fixture/state',{active:true})).pipe,null);
    await new Promise((resolve,reject)=>{native.once('error',reject);native.listen(pipe,resolve);});
    Object.assign(process.env,{CODEX_APP_TOOLS_PIPE_PATH:pipe,BROWSER_USE_ACCESS_PIPE_PATH:pipe,BROWSER_USE_ACCESS_EXECUTOR_ID:'fixture-executor',BROWSER_USE_ACCESS_VERIFYING_IDENTITY:'fixture-public-identity'});
    const reused=await bridge.ensureSharedBackend(config);
    assert.equal(reused.serverPid,endpoint.serverPid);
    await new Promise(resolve=>setTimeout(resolve,2500));
    assert.equal((await readEndpoint()).serverPid,endpoint.serverPid,'active thread must keep its backend');
    await call('fixture/state',{active:false});
    await wait(async()=>{try{return (await readEndpoint()).serverPid!==endpoint.serverPid;}catch{return false;}});
    const next=await readEndpoint();
    assert.equal(next.bridgePid,endpoint.bridgePid);
    const replacement=new WebSocket(next.url,{headers:{Authorization:'Bearer '+next.token}});
    await once(replacement,'open');
    replacement.send(JSON.stringify({id:1,method:'fixture/state',params:{active:true}}));
    const [raw]=await once(replacement,'message');
    assert.equal(JSON.parse(raw.toString()).result.pipe,pipe);
    replacement.terminate();endpoint=next;
  }finally{
    socket?.terminate();
    let last;try{last=await readEndpoint();}catch{}
    const pids=new Set([endpoint?.bridgePid,endpoint?.serverPid,last?.bridgePid,last?.serverPid]);
    try{pids.add(Number(await fs.readFile(path.join(directory,'owner.lock'),'utf8')));}catch{}
    for(const pid of pids)if(Number.isInteger(pid)&&pid>0)try{process.kill(pid);}catch{}
    if(native.listening)await new Promise(resolve=>native.close(resolve));
    if(originalHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=originalHome;
    for(const key of keys)if(original[key]===undefined)delete process.env[key];else process.env[key]=original[key];
    await fs.rm(directory,{recursive:true,force:true});
  }
});
