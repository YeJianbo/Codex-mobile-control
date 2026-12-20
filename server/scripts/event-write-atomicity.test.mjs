import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';

test('a rejected event leaves neither history nor replay and can be retried',async()=>{
 const root=path.resolve(os.tmpdir()),home=await fs.mkdtemp(path.join(root,'event-atomicity-'));
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const store=new StateStore();let inspect;
 try{
  await store.load();inspect=new DatabaseSync(path.join(home,'state.sqlite'));
  for(const [threadId,id,table] of [['codex-fixture','codex-event','codex_live_events'],['opencode-fixture','opencode-event','agent_history']]){
   const event={type:'message.delta',threadId,eventId:id,text:'retained only after commit'};
   inspect.exec("CREATE TRIGGER reject_fixture BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'isolated write failure'); END");
   await assert.rejects(store.appendEvent(event),/isolated write failure/);
   assert(!store.events.some(row=>row.eventId===id));
   assert.equal(inspect.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE event_key=?`).get(id).n,0);
   assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM codex_live_windows WHERE thread_id=?').get(threadId).n,0);
   assert.deepEqual(store.eventsForThread(threadId),[]);
   inspect.exec('DROP TRIGGER reject_fixture');
   await store.appendEvent(event);
   assert.deepEqual(store.eventsForThread(threadId),[event]);
   assert.equal(store.events.filter(row=>row.eventId===id).length,1);
  }
  store.close();await store.load();
  assert.equal(store.events.length,2);
  await store.appendEvent({type:'message.delta',threadId:'codex-fixture',eventId:'after-reopen',text:'still writable'});
  assert.equal(store.events.at(-1).eventId,'after-reopen');
  const db=store.db,exec=db.exec.bind(db);let commits=0;
  db.exec=sql=>{if(sql==='COMMIT')commits++;return exec(sql);};
  const burst=Array.from({length:64},(_,index)=>({type:'message.delta',threadId:'codex-burst',eventId:`burst-${index}`,text:`${index}|`}));
  await Promise.all(burst.map(event=>store.appendEvent(event)));
  assert(commits>1&&commits<=4,`a burst commits in bounded chunks, not one main-thread transaction and not per event (got ${commits})`);
  assert.deepEqual(store.eventsForThread('codex-burst').map(event=>event.eventId),burst.map(event=>event.eventId));
  inspect.exec("CREATE TRIGGER reject_batch BEFORE INSERT ON events WHEN json_extract(NEW.payload,'$.eventId')='batch-bad' BEGIN SELECT RAISE(ABORT,'batch failure'); END");
  const batch=await Promise.allSettled(['batch-first','batch-bad','batch-last'].map(eventId=>store.appendEvent({type:'message.delta',threadId:'codex-rollback',eventId,text:'rollback'})));
  assert(batch.every(result=>result.status==='rejected'));
  assert.deepEqual(store.eventsForThread('codex-rollback'),[]);
  assert(!store.events.some(event=>event.threadId==='codex-rollback'));
  inspect.exec('DROP TRIGGER reject_batch');
  const tail=store.appendEvent({type:'message.delta',threadId:'codex-burst',eventId:'shutdown-tail',text:'end'});
  store.close();await tail;await store.load();
  assert.equal(store.eventsForThread('codex-burst').at(-1).eventId,'shutdown-tail');
 }finally{inspect?.close();store.close();assert(home.startsWith(root+path.sep));await fs.rm(home,{recursive:true,force:true})}
});

test('gateway event contention stays on the native FIFO and a rollback never replays locally',async()=>{
 const root=path.resolve(os.tmpdir()),home=await fs.mkdtemp(path.join(root,'event-native-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const {rustDiagnostics}=await import('../dist/services/rustTransport.js');
 const store=StateStore.forGateway();
 const counts=()=>rustDiagnostics().operations.event_commit??{};
 const before=counts();
 let db,release;
 try{
  await store.load();db=new DatabaseSync(path.join(home,'state.sqlite'));
  const send=seq=>store.appendEvent({type:'user.message',threadId:'pi-fixture',eventId:'event-'+seq,text:'test'},{scope:'fixture',hostId:'test',seq});
  db.exec('BEGIN IMMEDIATE');
  release=setTimeout(()=>db.exec('ROLLBACK'),350);
  await Promise.all([send(1),send(2)]);
  assert.equal(store.hostCursor('fixture').seq,2);
  db.exec("CREATE TRIGGER reject_write BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fixture'); END");
  await assert.rejects(send(3),/事务被拒绝/);
  assert.equal(store.hostCursor('fixture').seq,2);
  db.exec('DROP TRIGGER reject_write');
  await send(3);
  assert.equal(store.hostCursor('fixture').seq,3);
  assert.deepEqual(db.prepare('SELECT payload FROM events ORDER BY seq').all().map(row=>JSON.parse(row.payload).eventId),['event-1','event-2','event-3']);
  assert.equal(counts().fallback??0,before.fallback??0);
  assert.equal(counts().rejected,(before.rejected??0)+1);
  assert(counts().success>=(before.success??0)+2);
 }finally{
  clearTimeout(release);db?.close();store.close();
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  assert(home.startsWith(root+path.sep));await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 }
});

test('a lost commit acknowledgement and an incomplete native ring recover in order without replay',async t=>{
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'event-recovery-'));
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const {RustChannel,rustDiagnostics}=await import('../dist/services/rustTransport.js');
 const store=StateStore.forGateway();
 let db;
 try{
  await store.load();
  db=new DatabaseSync(path.join(home,'state.sqlite'));
  const send=eventId=>store.appendEvent({type:'user.message',threadId:'target',text:eventId,eventId});
  const ids=()=>db.prepare("SELECT json_extract(payload,'$.eventId') AS id FROM events ORDER BY seq").all().map(row=>row.id);
  await send('first');
  const receive=RustChannel.prototype.receive;
  const before=rustDiagnostics();
  let lost=false,incomplete=false;
  t.mock.method(RustChannel.prototype,'receive',function(line){
   const reply=JSON.parse(line);
   if(!lost&&reply.ok&&Array.isArray(reply.evicted)){
    lost=true;
    this.close('exit');
    return;
   }
   if(!incomplete&&reply.value?.recentEvents){
    incomplete=true;
    reply.value.rows++;
    line=JSON.stringify(reply);
   }
   return receive.call(this,line);
  });
  await assert.rejects(send('uncertain'),error=>{
   assert.match(error.message,/未确认/);
   assert.match(error.cause.message,/完整读取/);
   return true;
  });
  assert(lost&&incomplete);
  assert.deepEqual(ids(),['first','uncertain']);
  assert.deepEqual(store.events.map(e=>e.eventId),['first']);
  await send('next');
  const after=rustDiagnostics();
  assert.equal(after.launches.write,before.launches.write);
  assert.equal(after.operations.event_commit.fallback??0,before.operations.event_commit.fallback??0);
  assert.equal(after.operations.event_commit.success,before.operations.event_commit.success+1);
  assert.deepEqual(ids(),['first','uncertain','next']);
  assert.deepEqual(store.events.map(e=>e.eventId),ids());
 }finally{
  db?.close();store.close();
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 }
});

test('reconnecting a host repairs a failed cursor without displaying its events twice',async()=>{
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'event-reconnect-'));
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const {AgentHostServer,AgentHostClient}=await import('../dist/services/agentHostProtocol.js');
 const {EventHub}=await import('../dist/services/eventHub.js');
 const {RemoteAgentSessions,projectHostedLifecycleEvent}=await import('../dist/services/remoteAgentSessions.js');
 const store=StateStore.forGateway(),hub=new EventHub(store);
 const version=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8')).version;
 const scope='subagents',displayed=[];
 hub.subscribe(event=>{if(event.threadId==='pi-fixture')displayed.push([event.eventId,event.createdAt]);});
 const server=new AgentHostServer('fixture',version,async()=>{},()=>[],()=>{});
 let refreshes=0;
 store.refreshThreadProjection=()=>{refreshes++;};
 const sessions=new RemoteAgentSessions((event,meta)=>{
  const {suppressBroadcast}=projectHostedLifecycleEvent(store,event,meta);
  if(!suppressBroadcast||meta?.historyOnly)hub.publish(event,true,meta);
 },(events,running,created,key)=>new AgentHostClient(events,running,created,undefined,key||scope,undefined,null));
 const client=sessions.client;
 const wait=async predicate=>{
  const deadline=Date.now()+6000;
  while(!predicate()){
   assert(Date.now()<deadline,'host state failed to converge');
   await new Promise(resolve=>setTimeout(resolve,25));
  }
 };
 const send=seq=>server.publish({type:seq===2?'turn.completed':'turn.started',threadId:'pi-fixture',turnId:seq===3?'next':'old',status:seq===2?'completed':'running'});
 const cursor=()=>store.hostCursor(scope)?.seq;
 let db;
 try{
  await store.load();
  db=new DatabaseSync(path.join(home,'state.sqlite'));
  await server.listen(scope);
  await client.connectExisting();
  send(1);
  await wait(()=>cursor()===1);
  db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON events WHEN json_extract(NEW.payload,'$.type')='turn.completed' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  send(2);
  await wait(()=>!hub.persistenceStatus().ok);
  db.exec('DROP TRIGGER reject_second');
  send(3);
  await wait(()=>displayed.length===3&&!store.hasPendingEvents());
  assert.equal(cursor(),1);
  assert.equal(client.lastAck,1);
  for(const socket of server.sockets)socket.destroy();
  await wait(()=>!client.connected);
  await client.connectExisting();
  await wait(()=>cursor()===3&&client.lastAck===3);
  const saved=db.prepare("SELECT payload FROM events WHERE thread_id='pi-fixture' ORDER BY seq").all().map(row=>JSON.parse(row.payload));
  assert.deepEqual(saved.map(e=>e.turnId),['old','old','next']);
  assert.equal(refreshes,3);
  assert.deepEqual(saved.map(e=>[e.eventId,e.createdAt]),displayed);
 }finally{
  client.close();server.close();db?.close();store.close();
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 }
});

test('replacing a turn commits replay and the live window together, keeping prefix sequence numbers',async()=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'event-replace-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const store=StateStore.forGateway(),threadId='codex-replace';
 let db;
 try{
  await store.load();
  db=new DatabaseSync(path.join(home,'state.sqlite'));
  const events=['user.message','message.delta','turn.completed','user.message','message.delta'].map((type,i)=>({
   threadId,type,turnId:i<3?'first':'last',eventId:'replace-'+i,
   createdAt:new Date(1766400000000+i*1000).toISOString(),text:'保留 '+i,
   ...(type==='turn.completed'?{status:'completed'}:{})
  }));
  await Promise.all(events.map(event=>store.appendEvent(event)));
  const live=()=>db.prepare('SELECT seq,payload FROM codex_live_events WHERE thread_id=? ORDER BY seq').all(threadId);
  const replay=()=>db.prepare('SELECT payload FROM events WHERE thread_id=? ORDER BY seq').all(threadId).map(row=>JSON.parse(row.payload));
  const before=live();
  assert.equal(before.length,events.length);
  assert.deepEqual(store.eventsForThread(threadId),events);
  db.exec("CREATE TRIGGER reject_cut BEFORE DELETE ON codex_live_events BEGIN SELECT RAISE(ABORT,'reject cut'); END");
  await assert.rejects(store.removeTurnEvents(threadId,'last'));
  assert.deepEqual(replay(),events);
  assert.deepEqual(live(),before);
  assert.deepEqual(store.events.filter(e=>e.threadId===threadId),events);
  db.exec('DROP TRIGGER reject_cut');
  await store.removeTurnEvents(threadId,'last');
  assert.deepEqual(live(),before.slice(0,3));
  assert.deepEqual(replay(),events.slice(0,3));
  assert.deepEqual(store.eventsForThread(threadId),events.slice(0,3));
  const window=db.prepare('SELECT active,updated_seq,bytes FROM codex_live_windows WHERE thread_id=?').get(threadId);
  assert.equal(window.active,0);
  assert.equal(window.updated_seq,before[2].seq);
  assert.equal(window.bytes,live().reduce((total,row)=>total+Buffer.byteLength(row.payload),0));
 }finally{
  db?.close();store.close();
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 }
});

test('large event fragments preserve the original payload and never replay an uncertain commit',async t=>{
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'event-fragments-'));
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const {RustChannel,rustDiagnostics}=await import('../dist/services/rustTransport.js');
 const store=StateStore.forGateway();
 let db;
 try{
  await store.load();
  db=new DatabaseSync(path.join(home,'state.sqlite'));
  const cursor=seq=>({scope:'large',hostId:'fixture',seq});
  const small={type:'user.message',threadId:'pi-fixture',text:'small'};
  await store.appendEvent({...small,eventId:'start'},cursor(1));
  const big={...small,text:'中😀"\\\n\t'.repeat(100000)};
  const read=RustChannel.prototype.receive;
  const before=rustDiagnostics().operations.event_commit;
  let cut='part',parts=0;
  t.mock.method(RustChannel.prototype,'receive',function(line){
   if(this===store.streamWriter.child){
    const reply=JSON.parse(line);
    const final=reply.ok===true&&Array.isArray(reply.evicted);
    if(!final)parts++;
    if((cut==='part'&&!final)||(cut==='final'&&final)){
     cut='';
     this.close('exit');
     return;
    }
   }
   return read.call(this,line);
  });
  await assert.rejects(store.appendEvent(big,cursor(2)),{code:'EVENT_WRITE_UNCERTAIN'});
  assert(parts>0);
  assert.equal(store.hostCursor('large').seq,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM agent_history').get().n,1);
  await assert.rejects(store.appendEvent(small,cursor(3)),{code:'HOST_CURSOR_GAP'});
  cut='final';
  await assert.rejects(store.appendEvent(big,cursor(2)),{code:'EVENT_WRITE_UNCERTAIN'});
  assert.equal(store.hostCursor('large').seq,2);
  assert.equal(store.events.length,2);
  assert(store.events.at(-1).text===big.text);
  await store.appendEvent({...small,eventId:'next'},cursor(3));
  const rows=db.prepare('SELECT payload FROM events ORDER BY seq').all();
  assert.equal(rows.length,3);
  assert(rows[1].payload===JSON.stringify(big));
  assert.equal(db.prepare('SELECT count(*) AS n FROM agent_history WHERE event_key=payload').get().n,1);
  const after=rustDiagnostics().operations.event_commit;
  assert.equal(after.fallback??0,before.fallback??0);
  assert.equal(after.sent-before.sent,3);
  assert.equal(after.settled-before.settled,3);
 }finally{
  db?.close();store.close();
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 }
});

test('gateway shutdown drains the queued tail after one unsent handshake failure',async t=>{
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'event-shutdown-'));
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const {RustChannel,rustDiagnostics}=await import('../dist/services/rustTransport.js');
 const store=StateStore.forGateway();
 let db;
 try{
  await store.load();
  db=new DatabaseSync(path.join(home,'state.sqlite'));
  const writer=store.streamWriter;
  writer.close();
  let starts=0;
  const receive=RustChannel.prototype.receive;
  t.mock.method(RustChannel.prototype,'receive',function(line){
   if(this===writer.child&&JSON.parse(line).ready&&++starts===1){this.close('exit');return;}
   return receive.call(this,line);
  });
  const before=rustDiagnostics().operations.event_commit??{};
  const event={type:'message.delta',threadId:'pi-tail',eventId:'tail',text:'last'};
  const write=store.appendEvent(event,{hostId:'fixture',scope:'tail',seq:1});
  const closing=store.shutdown();
  assert.equal(store.shutdown(),closing);
  await assert.rejects(store.appendEvent({...event,eventId:'late'}),{statusCode:503});
  await Promise.all([write,closing]);
  assert.equal(starts,2);
  assert.equal(rustDiagnostics().operations.event_commit.fallback??0,before.fallback??0);
  assert.deepEqual(db.prepare('SELECT payload FROM events').all().map(row=>JSON.parse(row.payload)),[event]);
  assert.equal(db.prepare("SELECT seq FROM host_event_cursors WHERE scope='tail'").get().seq,1);
 }finally{
  db?.close();store.close();
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  await fs.rm(home,{recursive:true,force:true,maxRetries:5});
 }
});
