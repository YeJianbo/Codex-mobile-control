import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';

test('metadata leaves replay untouched while migration and history replacements still persist',async()=>{
  const root=path.resolve(os.tmpdir()),home=await fs.mkdtemp(path.join(root,'state-metadata-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const {StateStore}=await import('../dist/services/stateStore.js');
  const store=new StateStore();let inspect;
  try{
    const legacy=[
      {type:'user.message',threadId:'codex-fixture',turnId:'prior',eventId:'prior',text:'keep',createdAt:'2026-10-15T00:00:00Z'},
      {type:'user.message',threadId:'codex-fixture',turnId:'last',eventId:'edit',text:'replace',createdAt:'2026-10-15T00:01:00Z'},
      {type:'message.delta',threadId:'codex-fixture',turnId:'last',eventId:'answer',text:'old answer',createdAt:'2026-10-15T00:01:01Z'},
      {type:'terminal.output',threadId:'terminal:fixture',commandId:'fixture',eventId:'terminal',stream:'stdout',status:'running',command:'fixture',text:'started',createdAt:'2026-10-15T00:02:00Z'},
      {type:'user.message',threadId:'opencode-fixture',eventId:'external',text:'external',createdAt:'2026-10-15T00:03:00Z'},
    ];
    await fs.writeFile(path.join(home,'state.json'),JSON.stringify({devices:[],pairings:[],threads:[],approvals:[],events:legacy}));
    await store.load();inspect=new DatabaseSync(path.join(home,'state.sqlite'));
    const replay=()=>inspect.prepare('SELECT seq,payload FROM events ORDER BY seq').all();
    const initial=replay();assert.equal(initial.length,legacy.length);
    inspect.exec("CREATE TRIGGER forbid_metadata_event_insert BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'metadata rewrote replay'); END; CREATE TRIGGER forbid_metadata_event_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'metadata deleted replay'); END");
    const device=await store.rememberDevice({name:'fixture',token:'fixture-token'});
    assert(await store.touchDeviceToken('fixture-token',{name:'updated fixture'}));
    const rotated=await store.rotateDeviceToken('fixture-token');assert(rotated);
    assert(await store.touchDeviceToken(rotated.token));await store.revokeDevice(device.id);
    await store.upsertThread({id:'codex-fixture',status:'running',title:'before'});
    await store.updateThread('codex-fixture',{title:'after'});await store.createPairing();
    for(let i=0;i<3;i++)await store.addApproval({id:`approval-${i}`,rpcId:i,method:'fixture',threadId:'codex-fixture',approvalType:'command',title:'fixture'});
    await store.resolveApproval('approval-0','accept');await store.expireApproval('approval-1');await store.expirePendingApprovals();
    assert.deepEqual(replay(),initial);assert.deepEqual(store.events,legacy);
    inspect.exec('DROP TRIGGER forbid_metadata_event_insert; DROP TRIGGER forbid_metadata_event_delete');
    store.close();await store.load();assert.deepEqual(store.events,legacy);
    assert.equal(store.threads.find(row=>row.id==='codex-fixture').title,'after');
    // The persistent-thread point index follows every sync update point.
    await store.upsertThread({id:'idx-a',title:'A',status:'idle'});
    await store.upsertThread({id:'idx-b',title:'B',status:'running'});
    assert.equal(store.cachedThread('idx-b')?.title,'B');
    assert.equal(store.cachedThread('missing'),undefined);
    await store.updateThread('idx-b',{title:'B2'});
    assert.equal(store.cachedThread('idx-b')?.title,'B2');
    assert.equal(store.refreshThreadProjection('idx-a')?.title,'A');
    await store.deleteThread('idx-a');
    assert.equal(store.cachedThread('idx-a'),undefined);
    await store.upsertThread({id:'idx-a',title:'A2',status:'idle'});
    assert.equal(store.cachedThread('idx-a')?.title,'A2');
    assert.equal(store.isValidDeviceToken(rotated.token),false);
    assert.equal(store.approvals.find(row=>row.id==='approval-0').status,'accepted');
    assert.equal(store.approvals.filter(row=>row.status==='expired').length,2);
    await store.removeTurnEvents('codex-fixture','last');await store.deleteThread('opencode-fixture');
    assert.equal(await store.closeDanglingTerminalCommands(),1);
    const remaining=JSON.parse(JSON.stringify(store.events));store.close();await store.load();
    assert.deepEqual(store.events,remaining);
    assert(!store.events.some(event=>['edit','answer','external'].includes(event.eventId)));
    assert(store.events.some(event=>event.eventId==='prior'));
    assert.equal(store.cachedThread('idx-a')?.title,'A2','the point index is rebuilt on load');
    await store.forgetNativeMirror('idx-a');
    assert.equal(store.cachedThread('idx-a'),undefined);
    const [model,history,empty]=['antigravity-model','antigravity-history','antigravity-empty'];
    await Promise.all([model,history,empty].map(id=>store.upsertThread({id,title:id,status:'idle'})));
    store.writeAgentMeta(model,{session:'original',extra:{keep:1}});
    await store.mergeAgentMetaBatch([{id:model,model:'current',effort:'high'}]);
    assert.deepEqual(store.readAgentMeta(model),{session:'original',extra:{keep:1},model:'current',effort:'high'});
    // History can arrive after the watcher's batch read, before the delete transaction.
    assert.equal((await store.hasAgentHistoryBatch([history])).size,0);
    inspect.prepare('INSERT INTO agent_history(event_key,thread_id,payload) VALUES(?,?,?)').run('late-event',history,'{}');
    const removed=await store.forgetNativeMirrorsIfUnused([history,model,empty,empty]);
    assert.deepEqual([...removed],[empty]);
    assert(store.cachedThread(history)&&store.cachedThread(model));
    assert.equal(store.cachedThread(empty),undefined);
    assert.equal(store.isThreadHidden(empty),false);
    assert.equal((await store.terminalCommands()).find(row=>row.commandId==='fixture').status,'stopped');
  }finally{inspect?.close();store.close();if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;assert(path.resolve(home).startsWith(root+path.sep));await fs.rm(home,{recursive:true,force:true})}
});

test('terminal recovery commits stop and ring trim together, including a lost acknowledgement',async t=>{
  const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'state-terminal-trim-'));
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const {StateStore}=await import('../dist/services/stateStore.js');
  const {RustChannel}=await import('../dist/services/rustTransport.js');
  const store=StateStore.forGateway();
  let db;
  try{
    await store.load();
    db=new DatabaseSync(path.join(home,'state.sqlite'));
    db.exec("WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<999) INSERT INTO events(type,thread_id,payload) SELECT 'user.message','t',json_object('type','user.message','threadId','t','eventId',n) FROM numbers");
    const event={type:'terminal.output',threadId:'terminal:one',commandId:'one',stream:'stdout',text:'started',status:'running'};
    db.prepare('INSERT INTO events(type,thread_id,payload) VALUES(?,?,?)').run(event.type,event.threadId,JSON.stringify(event));
    await store.reloadRecentEventsFromSqlite();
    const rows=()=>db.prepare('SELECT payload FROM events ORDER BY seq').all().map(row=>JSON.parse(row.payload));
    db.exec("CREATE TRIGGER fail_trim BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'reject trim'); END");
    await assert.rejects(store.closeDanglingTerminalCommands(),{statusCode:503});
    assert.equal(rows().length,1000);
    assert.deepEqual(rows(),store.events);
    assert.equal(store.events.at(-1).status,'running');
    db.exec('DROP TRIGGER fail_trim');
    const receive=RustChannel.prototype.receive;
    let dropped=false;
    t.mock.method(RustChannel.prototype,'receive',function(line){
      const packet=JSON.parse(line);
      if(!dropped&&packet.value?.status==='ok'){
        dropped=true;
        line=JSON.stringify({id:packet.id,error:'lost'});
      }
      return receive.call(this,line);
    });
    await assert.rejects(store.closeDanglingTerminalCommands(),{statusCode:503});
    assert(dropped);
    assert.equal(await store.closeDanglingTerminalCommands(),0);
    assert.equal(rows().length,1000);
    assert.equal(rows().filter(row=>row.status==='stopped').length,1);
    assert.deepEqual(rows(),store.events);
  }finally{
    db?.close();store.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await fs.rm(home,{recursive:true,force:true,maxRetries:5});
  }
});
