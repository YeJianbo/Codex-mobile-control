import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {AgentHostServer,AgentHostClient} from '../src/services/agentHostProtocol.ts';
import {SubmissionFailure} from '../src/services/submissionErrors.ts';
import {RemoteAgentSessions} from '../src/services/remoteAgentSessions.ts';
import {agyDesktopSessions} from '../src/services/agyDesktopSessions.ts';

test('refused stale host endpoint recovers even when its PID has been reused',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-host-stale-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const host=new AgentHostServer('fixture-token','fixture',async()=> 'recovered',()=>[],()=>{});
  const probe=net.createServer();let client;
  try{
    await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
    const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
    await fs.writeFile(path.join(home,'agent-host.json'),JSON.stringify({port,token:'stale',pid:process.pid,version:'old',startedAt:'2026-11-11T00:00:00Z'}));
    client=new AgentHostClient(()=>{},()=>{},()=>{});let starts=0;
    client.start=async()=>{starts++;return host.listen();};
    assert.equal(await client.request('echo'),'recovered');assert.equal(starts,1);
    assert.equal(await client.request('echo'),'recovered');assert.equal(starts,1);
  }finally{
    client?.close();host.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('agent host preserves fragmented long UTF-8 requests and tracks live turn ownership',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-host-framing-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const version=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version;
  const requests=[],host=new AgentHostServer('fixture-token',version,async(method,params)=>{requests.push([method,params]);return params[0];},()=>[],()=>{});
  let socket,client;
  try{
    const info=await host.listen();
    socket=net.createConnection({host:'127.0.0.1',port:info.port});
    await new Promise((resolve,reject)=>{socket.once('connect',resolve);socket.once('error',reject);});
    const received=[];let buffer='';socket.setEncoding('utf8');socket.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\n'))>=0){received.push(JSON.parse(buffer.slice(0,end)));buffer=buffer.slice(end+1);}});
    const wait=async condition=>{const until=Date.now()+5000;while(!condition()){assert(Date.now()<until,'host response timed out');await new Promise(resolve=>setTimeout(resolve,5));}};
    socket.write(JSON.stringify({type:'hello',token:'fixture-token'})+'\n');await wait(()=>received.some(message=>message.type==='ready'));
    const text='长消息'.repeat(25000)+'🙂中文';
    const wire=Buffer.from(JSON.stringify({type:'request',id:'fragmented',method:'echo',params:[text]})+'\n');
    const split=wire.indexOf(Buffer.from('🙂'))+1;
    socket.write(wire.subarray(0,split));await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(requests.length,0);socket.write(wire.subarray(split));
    await wait(()=>received.some(message=>message.id==='fragmented'));
    assert.equal(requests[0][1][0],text);assert.equal(received.find(message=>message.id==='fragmented').result,text);
    client=new AgentHostClient(()=>{},()=>{},()=>{});await client.connect();
    assert.equal(client.outdated,false,'the exact loaded build is current');
    host.publish({type:'turn.started',threadId:'antigravity-fixture'});await wait(()=>client.runningIds.has('antigravity-fixture'));
    host.publish({type:'turn.completed',threadId:'antigravity-fixture',status:'completed'});await wait(()=>!client.runningIds.has('antigravity-fixture'));
  }finally{
    client?.close();socket?.destroy();host.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('agent host RPC restores SubmissionFailure kinds only for known errorKind values',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-host-kind-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const version=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version;
  let failure;
  const host=new AgentHostServer('fixture-token',version,async()=>{throw failure;},()=>[],()=>{});
  let client;
  try{
    await host.listen();
    client=new AgentHostClient(()=>{},()=>{},()=>{});await client.connect();
    for(const kind of ['writer_occupied','not_started','uncertain','failed']){
      failure=new SubmissionFailure(kind,'原始错误消息');
      await assert.rejects(client.request('submit',[]),error=>{
        assert(error instanceof SubmissionFailure);assert.equal(error.kind,kind);assert.equal(error.message,'原始错误消息');return true;
      });
    }
    failure=Error('普通失败');
    await assert.rejects(client.request('submit',[]),error=>{
      assert(!(error instanceof SubmissionFailure));assert.equal(error.message,'普通失败');return true;
    });
  }finally{
    client?.close();host.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('agent host client keeps plain errors when a legacy host omits errorKind',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-host-legacy-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const version=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version;
  const raw=net.createServer(socket=>{
    let buffer='';
    socket.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
      const message=JSON.parse(line);
      if(message.type==='hello')socket.write(JSON.stringify({type:'ready',version,pid:process.pid,running:[],seq:0})+'\n');
      else if(message.type==='request')socket.write(JSON.stringify({type:'response',id:message.id,ok:false,error:'旧执行器的 writer_occupied 样式错误'})+'\n');
    }});
  });
  let client;
  try{
    await new Promise((resolve,reject)=>{raw.once('error',reject);raw.listen(0,'127.0.0.1',()=>resolve());});
    const port=raw.address().port;
    await fs.writeFile(path.join(home,'agent-host.json'),JSON.stringify({port,token:'fixture-token',pid:process.pid,version,startedAt:new Date().toISOString()}));
    client=new AgentHostClient(()=>{},()=>{},()=>{});await client.connect();
    await assert.rejects(client.request('submit',[]),error=>{
      assert(!(error instanceof SubmissionFailure));assert.equal(error.message,'旧执行器的 writer_occupied 样式错误');return true;
    });
    assert.equal(client.outdated,true,'same-version legacy host without a build revision needs an upgrade');
  }finally{
    client?.close();raw.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('opening an idle or finished harness conversation does not start a task',async()=>{
  const remote=new RemoteAgentSessions(()=>{});
  for(const status of ['idle','completed','error']){
    remote.track({type:'thread.started',threadId:'antigravity-fixture',thread:{status}});
    assert.equal(remote.owns('antigravity-fixture'),false);
  }
  remote.track({type:'turn.started',threadId:'antigravity-fixture'});assert(remote.owns('antigravity-fixture'));
  remote.track({type:'turn.completed',threadId:'antigravity-fixture',status:'completed'});assert(!remote.owns('antigravity-fixture'));
  await remote.close();
});

test('an outdated host is not terminated while a submission is still in preflight',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-host-preflight-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const version=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version;
  let release,started;
  const entered=new Promise(resolve=>{started=resolve;});
  const host=new AgentHostServer('fixture-token',version,async()=>{started();return await new Promise(resolve=>{release=resolve;});},()=>[],()=>{});
  let client;
  const realKill=process.kill;let signals=0;
  try{
    await host.listen();client=new AgentHostClient(()=>{},()=>{},()=>{});await client.connect();
    const pending=client.request('handle',[]);await entered;
    client.version='outdated-fixture';
    process.kill=(pid,signal)=>{if(signal==='SIGTERM'){signals++;return true;}return realKill(pid,signal);};
    await client.restartIfIdle();
    assert.equal(signals,0);release('completed');assert.equal(await pending,'completed');
  }finally{
    process.kill=realKill;client?.close();host.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('gateway reconnects and receives the result of a task completed while disconnected',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-host-reconnect-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const version=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version;
  let running=true;const received=[];
  const host=new AgentHostServer('fixture-token',version,async()=>{},()=>running?['claude-fixture']:[],()=>{});
  const remote=new RemoteAgentSessions(event=>received.push(event));
  try{
    await host.listen();await remote.ready();
    assert(remote.owns('claude-fixture'));
    for(const socket of host.sockets)socket.destroy();
    const wait=async predicate=>{const until=Date.now()+6000;while(!predicate()){assert(Date.now()<until,'reconnection timed out');await new Promise(resolve=>setTimeout(resolve,20));}};
    await wait(()=>!remote.client.connected);
    running=false;host.publish({type:'turn.completed',threadId:'claude-fixture',status:'completed'});
    await wait(()=>received.some(event=>event.type==='turn.completed'));
    assert(remote.client.connected);assert(!remote.owns('claude-fixture'));
  }finally{
    await remote.close();host.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('a desktop-owned AGY turn is not claimed by the host that merely sent it',async()=>{
  // The desktop executes these turns; this host never sees their end, so owning
  // one pinned the conversation at "running" for good (stop did nothing, 引导
  // stayed hidden). Only the native summaries index may report their status.
  const desktopId='antigravity-1c2d3e4f-1111-2222-3333-444455556666';
  const cliId='antigravity-00000000-1111-2222-3333-444455556666';
  const lateCliId='antigravity-22222222-1111-2222-3333-444455556666';
  const lateDesktopId='antigravity-33333333-1111-2222-3333-444455556666';
  const lateDoneId='antigravity-44444444-1111-2222-3333-444455556666';
  const lateAgainId='antigravity-55555555-1111-2222-3333-444455556666';
  // Ownership seam: the fresh watcher snapshot answers synchronously; with
  // no snapshot the Rust verdict arrives asynchronously (deferred here).
  const previousKnown=agyDesktopSessions.knownDesktopState;
  const previousRust=agyDesktopSessions.isDesktopSessionRustAsync;
  agyDesktopSessions.knownDesktopState=id=>id===desktopId?true:id===cliId?false:undefined;
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  try{
    let emit=()=>{},snapshot=()=>{};
    const value=new RemoteAgentSessions(()=>{},(events,running)=>{
      emit=events;
      const client={runningIds:new Set(),connected:true,outdated:false,request:async()=>{},restartIfIdle:async()=>{},close(){},connect:async()=>{}};
      snapshot=ids=>{client.runningIds=new Set(ids);running(ids);};
      return client;
    });
    emit({type:'turn.started',threadId:desktopId});
    assert.equal(value.owns(desktopId),false,'a desktop turn must not be owned by the sending host');
    // A gateway-run CLI turn still is: its end arrives in this process.
    emit({type:'turn.started',threadId:cliId});
    assert.equal(value.owns(cliId),true);
    emit({type:'turn.completed',threadId:cliId,status:'completed'});
    assert.equal(value.owns(cliId),false);
    // No snapshot: not owned while Rust is pending; a late CLI verdict
    // claims the still-current turn.
    let resolveLateCli;agyDesktopSessions.isDesktopSessionRustAsync=()=>new Promise(resolve=>resolveLateCli=resolve);
    emit({type:'turn.started',threadId:lateCliId});
    assert.equal(value.owns(lateCliId),false);
    resolveLateCli(false);await flush();
    assert.equal(value.owns(lateCliId),true);
    emit({type:'turn.completed',threadId:lateCliId,status:'completed'});
    assert.equal(value.owns(lateCliId),false);
    // A late desktop verdict never claims the turn.
    let resolveLateDesktop;agyDesktopSessions.isDesktopSessionRustAsync=()=>new Promise(resolve=>resolveLateDesktop=resolve);
    emit({type:'turn.started',threadId:lateDesktopId});
    resolveLateDesktop(true);await flush();
    assert.equal(value.owns(lateDesktopId),false);
    emit({type:'turn.completed',threadId:lateDesktopId,status:'completed'});
    // Completed before the late verdict: the turn must not be resurrected.
    let resolveLateDone;agyDesktopSessions.isDesktopSessionRustAsync=()=>new Promise(resolve=>resolveLateDone=resolve);
    emit({type:'turn.started',threadId:lateDoneId});
    emit({type:'turn.completed',threadId:lateDoneId,status:'completed'});
    resolveLateDone(false);await flush();
    assert.equal(value.owns(lateDoneId),false);
    let resolveOldHost;
    agyDesktopSessions.isDesktopSessionRustAsync=()=>new Promise(resolve=>resolveOldHost=resolve);
    emit({type:'turn.started',threadId:lateDoneId});
    snapshot([]);
    resolveOldHost(false);await flush();
    assert.equal(value.owns(lateDoneId),false,'reconnected host snapshot supersedes pending ownership');
    // Superseded by a newer turn.started: only the latest verdict claims.
    let resolveFirst;const first=new Promise(resolve=>resolveFirst=resolve);
    agyDesktopSessions.isDesktopSessionRustAsync=()=>first;
    emit({type:'turn.started',threadId:lateAgainId});
    let resolveSecond;const second=new Promise(resolve=>resolveSecond=resolve);
    agyDesktopSessions.isDesktopSessionRustAsync=()=>second;
    emit({type:'turn.started',threadId:lateAgainId});
    resolveFirst(false);await flush();
    assert.equal(value.owns(lateAgainId),false);
    resolveSecond(false);await flush();
    assert.equal(value.owns(lateAgainId),true);
    emit({type:'turn.completed',threadId:lateAgainId,status:'completed'});
    assert.equal(value.owns(lateAgainId),false);
  }finally{
    agyDesktopSessions.knownDesktopState=previousKnown;
    agyDesktopSessions.isDesktopSessionRustAsync=previousRust;
  }
});
