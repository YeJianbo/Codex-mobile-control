import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import path from 'node:path';
import {ZcodeWorkspaceBridge,attachSharedZcodeSocket} from './zcode-shared-backend.mjs';

function fixture(t,options={}){
  const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{};
  const written=[];child.stdin.on('data',data=>written.push(...data.toString().trim().split('\n').map(JSON.parse)));
  const bridge=new ZcodeWorkspaceBridge({child,cwd:process.cwd(),...options});t.after(()=>bridge.dispose(false));
  const peer=role=>{const rows=[];const peer={role,rows,send:row=>rows.push(row),close:()=>{}};bridge.attach(peer);return peer;};
  const reply=(request,result={})=>bridge.receive({id:request.id,result});
  const call=(peer,method,params={},id=1)=>{bridge.request(peer,{id,method,params});return written.at(-1);};
  return {bridge,child,written,peer,call,reply};
}

test('shared runtime separates RPC ids and sends approvals only to the task owner',t=>{
  const {bridge,peer,call,reply,written}=fixture(t),gateway=peer('gateway'),desktop=peer('desktop');
  const a=call(gateway,'session/create',{sessionId:'same'}),b=call(desktop,'session/resume',{sessionId:'same'});
  assert.notEqual(a.id,b.id);reply(a,{session:{sessionId:'same'}});reply(b,{session:{sessionId:'same'}});
  assert(gateway.rows.some(row=>row.id===1&&row.result.session.sessionId==='same'));
  assert(desktop.rows.some(row=>row.id===1&&row.result.session.sessionId==='same'));
  reply(call(gateway,'session/send',{sessionId:'same'},2),{accepted:true});
  bridge.receive({id:'native-permission',method:'interaction/requestPermission',params:{sessionId:'same'}});
  const approval=gateway.rows.find(row=>row.method==='interaction/requestPermission');assert(approval);
  assert(!desktop.rows.some(row=>row.method==='interaction/requestPermission'));
  const before=written.length;bridge.request(desktop,{id:approval.id,result:{decision:'allow'}});assert.equal(written.length,before);
  bridge.request(gateway,{id:approval.id,result:{decision:'allow'}});assert.equal(written.at(-1).id,'native-permission');
  assert.equal(written.filter(row=>row.method==='session/subscribe').length,0);
  assert.equal(written.filter(row=>row.method==='session/read'&&row.params.deliveryKind==='desktop-continuous').length,0);
});

test('provider verification uses the native desktop while permissions keep their owner and detach falls back',t=>{
  const {bridge,peer,call,reply,written}=fixture(t),gateway=peer('gateway'),desktop=peer('desktop');
  reply(call(gateway,'session/send',{sessionId:'same'}),{accepted:true});
  bridge.receive({id:'auth',method:'interaction/requestProviderRuntimeHeaders',params:{sessionId:'same'}});
  assert.equal(desktop.rows.at(-1).method,'interaction/requestProviderRuntimeHeaders');
  assert(!gateway.rows.some(row=>row.method==='interaction/requestProviderRuntimeHeaders'));
  bridge.receive({id:'permission',method:'interaction/requestPermission',params:{sessionId:'same'}});
  assert.equal(gateway.rows.at(-1).method,'interaction/requestPermission');
  const authId=desktop.rows.at(-1).id;bridge.detach(desktop);
  assert.equal(gateway.rows.at(-1).method,'interaction/requestProviderRuntimeHeaders');
  const before=written.length;bridge.request(desktop,{id:authId,result:{headers:{}}});assert.equal(written.length,before);
  bridge.request(gateway,{id:authId,result:{headers:{}}});assert.equal(written.at(-1).id,'auth');
});

test('owner disconnect hands a pending question to an attached observer without duplicate answers',t=>{
  const {bridge,peer,call,reply,written}=fixture(t),gateway=peer('gateway'),desktop=peer('desktop');
  reply(call(gateway,'session/send',{sessionId:'same'}),{accepted:true});reply(call(desktop,'session/resume',{sessionId:'same'}));
  bridge.receive({id:7,method:'interaction/requestUserInput',params:{sessionId:'same'}});
  const id=gateway.rows.at(-1).id;bridge.detach(gateway);
  assert.equal(desktop.rows.at(-1).method,'interaction/requestUserInput');
  bridge.request(desktop,{id,result:{action:'cancel'}});const count=written.length;
  bridge.request(gateway,{id,result:{action:'accept'}});assert.equal(written.length,count);assert.equal(written.at(-1).id,7);
});

test('startup state is replayed and active turns survive every observer disconnect',async t=>{
  let reclaimed=false;
  const {bridge,peer,call,reply,child}=fixture(t,{idleMs:10,onIdle:()=>reclaimed=true});
  child.stdin.on('data',data=>{for(const row of data.toString().trim().split('\n').map(JSON.parse))if(row.method==='session/read')bridge.receive({id:row.id,result:{projection:{status:'idle',backgroundJobs:[]}}});});
  bridge.receive({method:'startup/storageState',params:{databaseId:'session',phase:'ready'}});
  const gateway=peer('gateway');bridge.replayStartup(gateway);assert.equal(gateway.rows.at(-1).params.phase,'ready');
  reply(call(gateway,'session/create',{sessionId:'same'}));
  bridge.receive({method:'session/event',params:{sessionId:'same',type:'turn.started'}});
  bridge.detach(gateway);await new Promise(resolve=>setTimeout(resolve,25));assert.equal(bridge.closed,false);
  bridge.receive({method:'session/event',params:{sessionId:'same',type:'turn.completed'}});
  await new Promise(resolve=>setTimeout(resolve,25));assert.equal(reclaimed,true);assert.equal(child.stdin.writableEnded,true);
});

test('rejected competing sends retain the original owner; a legacy active session cannot be adopted',t=>{
  const {bridge,peer,call,reply}=fixture(t,{legacyBlocked:message=>message.params?.sessionId==='legacy'}),gateway=peer('gateway'),desktop=peer('desktop');
  reply(call(gateway,'session/send',{sessionId:'same'}),{accepted:true});
  const rejected=call(desktop,'session/send',{sessionId:'same'});bridge.receive({id:rejected.id,error:{code:-32010,message:'busy'}});
  bridge.receive({id:'auth',method:'interaction/requestPermission',params:{sessionId:'same'}});
  assert(gateway.rows.at(-1).method==='interaction/requestPermission');assert(desktop.rows.at(-1).error);
  bridge.request(desktop,{id:99,method:'session/resume',params:{sessionId:'legacy'}});
  assert.equal(desktop.rows.at(-1).error.code,-32010);
});

test('V4 new sessions route runtime preferences to their creator, including concurrent creates',t=>{
  const {bridge,peer,call,written}=fixture(t),desktop=peer('desktop'),gateway=peer('gateway');
  const first=call(desktop,'v4/command',{type:'createSession',sessionId:null},1);
  const before=written.length;call(gateway,'v4/command',{type:'createSession',sessionId:null},2);
  assert.equal(written.length,before);
  bridge.receive({id:'preferences-1',method:'session/requestRuntimePreferences',params:{sessionId:'new-1',scope:'runtime-materialization'}});
  const preferences=desktop.rows.at(-1);assert.equal(preferences.method,'session/requestRuntimePreferences');assert.equal(gateway.rows.length,0);
  bridge.request(desktop,{id:preferences.id,result:{nativeSearchEnhancementsEnabled:true}});
  assert.equal(written.at(-1).id,'preferences-1');
  bridge.receive({id:'subagents-1',method:'subagents/readRuntimeConfig',params:{sessionId:'new-1'}});
  assert.equal(desktop.rows.at(-1).method,'subagents/readRuntimeConfig');assert.equal(gateway.rows.length,0);
  bridge.request(desktop,{id:desktop.rows.at(-1).id,result:{}});
  bridge.receive({id:first.id,result:{status:'accepted',result:{type:'createSession',sessionId:'new-1'}}});
  const second=written.findLast(row=>row.method==='v4/command');assert.notEqual(second.id,first.id);
  bridge.receive({id:'preferences-2',method:'session/requestRuntimePreferences',params:{sessionId:'new-2',scope:'runtime-materialization'}});
  assert.equal(gateway.rows.at(-1).method,'session/requestRuntimePreferences');
  assert.equal(desktop.rows.filter(row=>row.method==='session/requestRuntimePreferences').length,1);
  bridge.request(gateway,{id:gateway.rows.at(-1).id,result:{}});
  bridge.receive({id:second.id,result:{status:'accepted',result:{type:'createSession',sessionId:'new-2'}}});
  bridge.receive({id:'permission',method:'interaction/requestPermission',params:{sessionId:'new-1'}});
  assert.equal(desktop.rows.at(-1).method,'interaction/requestPermission');
});

test('a queued create is discarded when its originating client disconnects',t=>{
  const {bridge,peer,call,written}=fixture(t),first=peer('desktop'),second=peer('gateway');
  const active=call(first,'v4/command',{type:'createSession',sessionId:null});
  call(second,'v4/command',{type:'createSession',sessionId:null});
  bridge.detach(second);const count=written.length;
  bridge.receive({id:active.id,result:{status:'accepted',result:{type:'createSession',sessionId:'created'}}});
  assert.equal(written.filter(row=>row.method==='v4/command').length,1);
  assert.equal(written.length,count+1);assert.equal(written.at(-1).method,'session/read');
});

test('scratch workspaces under the runtime cwd are accepted while foreign workspaces stay rejected',t=>{
  const {bridge,peer,written}=fixture(t),desktop=peer('desktop');
  const workspace=workspacePath=>({workspacePath,workspaceKey:workspacePath});
  bridge.request(desktop,{id:1,method:'session/resume',params:{sessionId:'scratch',workspace:workspace(path.join(process.cwd(),'workspace','1794188613077-f96e4ac8'))}});
  assert.equal(written.at(-1).method,'session/resume');assert(!desktop.rows.some(row=>row.error));
  bridge.request(desktop,{id:2,method:'session/resume',params:{sessionId:'foreign',workspace:workspace(path.join(path.dirname(process.cwd()),'elsewhere'))}});
  assert.equal(desktop.rows.at(-1).error.code,-32602);
  assert(!desktop.sessions.has('foreign'));
});

test('workspace settings use their explicit workspace without changing session ownership or creating a runtime',t=>{
  const cwd=path.resolve('plugin-workspace');
  const {bridge,peer,call,reply,written}=fixture(t,{cwd}),desktop=peer('desktop'),other=peer('gateway');
  const workspace=workspacePath=>({workspacePath,workspaceKey:workspacePath,workspaceIdentity:'project-identity'});
  const first=workspace(path.resolve('project-a')),second=workspace(path.resolve('project-b'));
  const methods=['plugins/list','plugins/setEnabled','plugins/overview','plugins/configure','skills/referenceCatalog','mcp/list','workspace/mcp/trust','workspace/hooks/trustGrant','workspace/readPresentation','workflows/list'];
  for(const method of methods){
    const a=call(desktop,method,{workspace:first,pluginId:'browser-use',enabled:true},42);
    const b=call(other,method,{workspace:second,pluginId:'browser-use',enabled:false},42);
    assert.equal(a.method,method);assert.deepEqual(a.params.workspace,first);
    assert.equal(b.method,method);assert.deepEqual(b.params.workspace,second);
    assert.notEqual(a.id,b.id);
    reply(b,{workspace:second});reply(a,{workspace:first});
    assert.deepEqual(desktop.rows.at(-1),{id:42,result:{workspace:first}});
    assert.deepEqual(other.rows.at(-1),{id:42,result:{workspace:second}});
  }
  assert.equal(written.length,methods.length*2);
  assert.equal(bridge.owners.size,0);assert.equal(bridge.requests.size,0);assert.equal(bridge.reverse.size,0);
  assert.equal(desktop.sessions.size,0);assert.equal(other.sessions.size,0);
});

test('cross-workspace session and V4 operations remain rejected, including session-scoped settings',t=>{
  const {bridge,peer,written}=fixture(t),desktop=peer('desktop');
  const workspace={workspacePath:path.resolve('../foreign'),workspaceKey:'foreign'};
  for(const method of ['session/create','session/resume','session/send','v4/command','skills/referenceCatalog']){
    bridge.request(desktop,{id:1,method,params:{workspace,sessionId:'foreign',type:'createSession'}});
    assert.equal(desktop.rows.at(-1).error.code,-32602);
  }
  assert.equal(written.length,0);assert.equal(desktop.sessions.size,0);assert.equal(bridge.owners.size,0);
  bridge.request(desktop,{id:2,method:'session/resume',params:{sessionId:'own',workspace:{workspacePath:path.join(process.cwd(),'..notes')}}});
  assert.equal(written.at(-1).method,'session/resume');
});

function lazyFixture(t){
  const children=[],written=[];
  const startChild=()=>{
    const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{};
    child.stdin.on('data',data=>{for(const message of data.toString().trim().split('\n').map(JSON.parse)){
      written.push({child,message});
      queueMicrotask(()=>child.stdout.write(JSON.stringify({id:message.id,result:{method:message.method}})+'\n'));
    }});
    child.stdin.on('finish',()=>child.emit('exit',0));children.push(child);return child;
  };
  const bridge=new ZcodeWorkspaceBridge({startChild,cwd:process.cwd(),idleMs:100});
  const rows=[],peer={role:'desktop',send:row=>rows.push(row),close:()=>assert.fail('A sleeping runtime must preserve its client')};bridge.attach(peer);
  t.after(()=>{peer.close=()=>{};bridge.dispose();});
  const request=async(method,params={},id=rows.length+1)=>{
    bridge.request(peer,{id,method,params});
    for(let n=0;n<100;n++){const row=rows.find(row=>row.id===id);if(row)return row;await new Promise(resolve=>setImmediate(resolve));}
    assert.fail('RPC did not complete');
  };
  return {bridge,children,written,peer,rows,request};
}

test('desktop attachment is lightweight; settings-only native hosts sleep and restore config before the next RPC',async t=>{
  const {bridge,children,written,request,peer}=lazyFixture(t);
  assert.equal(children.length,0);assert.equal(bridge.child,null);
  await request('provider/updateAccountConfig',{revision:'account-A'});
  await request('runtime/capabilities',{hostCapabilities:{sessionWorkspaceRouting:true}});
  await request('plugins/list',{workspace:{workspacePath:process.cwd(),workspaceKey:process.cwd()}});
  assert.equal(children.length,1);
  await bridge.reclaim();assert.equal(bridge.child,null);assert.equal(bridge.closed,false);assert(bridge.peers.has(peer));
  bridge.lastUsedAt=0;
  await request('skills/referenceCatalog',{},99);
  assert(bridge.lastUsedAt>0,'A restored host starts a fresh idle deadline');
  assert.equal(children.length,2);
  assert.deepEqual(written.filter(row=>row.child===children[1]).map(row=>row.message.method),['provider/updateAccountConfig','runtime/capabilities','skills/referenceCatalog']);
  assert(!written.some(row=>row.message.method==='session/send'));
  // The old child's eventual exit must not close the replacement.
  children[0].emit('exit',0);assert.equal(bridge.closed,false);assert.equal(bridge.child,children[1]);
});

test('V4 streams and open sessions retain native state while their UI remains attached',async t=>{
  const {bridge,children,request}=lazyFixture(t);
  await request('v4/conversation/subscribe',{sessionId:'open',subscriptionId:'sub',connectionId:'desktop'});
  await bridge.reclaim();assert.equal(bridge.child,children[0]);
  assert(bridge.watched.has('open'));assert.equal(bridge.streams.size,1);
});

test('unsubscribing one index topic keeps the other live publisher resident',async t=>{
  const {bridge,children,request}=lazyFixture(t);
  for(const topic of ['sessions-index/a','workspace-config/a'])await request('v4/controller/subscribe',{topic,subscriptionId:'shared-id',connectionId:'desktop'});
  assert.equal(bridge.streams.size,2);
  await request('v4/controller/unsubscribe',{topic:'workspace-config/a',subscriptionId:'shared-id',connectionId:'desktop'});
  assert.equal(bridge.streams.size,1);await bridge.reclaim();assert.equal(bridge.child,children[0]);
});

test('an attachment that never starts a native host is removed when its last peer leaves',t=>{
  const {bridge,children,peer}=lazyFixture(t);bridge.detach(peer);
  assert.equal(bridge.closed,true);assert.equal(children.length,0);
});

test('readonly polling does not extend the native idle deadline',async t=>{
  const {bridge,request,peer}=lazyFixture(t);
  await request('plugins/list');const before=bridge.lastUsedAt;
  await new Promise(resolve=>setTimeout(resolve,5));await request('session/list',{},55);
  assert.equal(bridge.lastUsedAt,before);
  await bridge.reclaim();assert.equal(bridge.child,null);assert(bridge.peers.has(peer));
});

test('reclaim keeps active goals, permissions, queued input and background work alive without observers',async t=>{
  for(const projection of [
    {status:'running'},{status:'waiting'},{status:'blocked'},
    {status:'idle',target:{status:'active'}},
    {status:'idle',pendingPermissions:[{}]},
    {status:'idle',pendingSteerInputs:[{}]},
    {status:'idle',activeToolCalls:[{status:'running'}]},
    {status:'idle',backgroundJobs:[{state:'running'}]},
  ]){
    const {bridge,child}=fixture(t);bridge.watched.add('busy');
    child.stdin.on('data',data=>{const row=JSON.parse(data.toString());queueMicrotask(()=>bridge.receive({id:row.id,result:{projection}}));});
    await bridge.reclaim();assert.equal(bridge.closed,false,JSON.stringify(projection));
    bridge.dispose(false);
  }
});

test('a command arriving during the final idle snapshot prevents reclamation',async t=>{
  const {bridge,child,peer,call}=fixture(t);bridge.watched.add('idle');
  let complete;
  child.stdin.on('data',data=>{const row=JSON.parse(data.toString());if(row.method==='session/read')complete=()=>bridge.receive({id:row.id,result:{projection:{status:'idle'}}});});
  const reclaim=bridge.reclaim();const gateway=peer('gateway');call(gateway,'session/send',{sessionId:'idle'});complete();
  await reclaim;assert.equal(bridge.closed,false);assert.equal(child.stdin.writableEnded,false);
});

test('socket status and attachments never spawn hosts; gateway scratch directories reuse the closest existing owner',t=>{
  const runtimes=new Map(),ctx={WebSocket:{OPEN:1},config:{env:{},legacySessions:[]}};
  const socket=()=>{
    const socket=new EventEmitter();socket.readyState=1;socket.bufferedAmount=0;socket.rows=[];
    socket.send=value=>socket.rows.push(JSON.parse(value));socket.close=()=>{socket.readyState=3;socket.emit('close');};
    attachSharedZcodeSocket(ctx,runtimes,socket);t.after(()=>socket.close());return socket;
  };
  const status=socket();status.emit('message',JSON.stringify({type:'status'}));assert.equal(runtimes.size,0);
  const root=socket();root.emit('message',JSON.stringify({type:'attach',role:'desktop',cwd:process.cwd()}));
  assert.equal(root.rows[0].pid,null);assert.equal(runtimes.size,1);
  const nested=socket();nested.emit('message',JSON.stringify({type:'attach',role:'gateway',cwd:path.join(process.cwd(),'workspace','scratch')}));
  assert.equal(runtimes.size,1);assert.equal([...runtimes.values()][0].peers.size,2);
  const unrelated=socket();unrelated.emit('message',JSON.stringify({type:'attach',role:'gateway',cwd:path.resolve('../unrelated')}));
  assert.equal(runtimes.size,2);assert([...runtimes.values()].every(row=>row.child===null));
  nested.close();root.close();assert.equal(runtimes.size,1);unrelated.close();assert.equal(runtimes.size,0);
});
