import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {CodexLiveHistory} from '../src/services/codexLiveHistory.ts';
import {EventEmitter} from 'node:events';
import {SessionManager} from '../src/services/sessionManager.ts';

test('streaming polls parse only committed additions and leave earlier snapshots unchanged',()=>{
  const db=new DatabaseSync(':memory:');let payloadRows=0;
  const measured=new Proxy(db,{get(target,key){
    if(key==='prepare')return sql=>{
      const statement=target.prepare(sql);
      if(!/^SELECT (?:seq,\s*)?payload FROM codex_live_events WHERE thread_id=/.test(sql))return statement;
      return new Proxy(statement,{get(stmt,property){
        if(property==='iterate')return function*(...args){for(const row of stmt.iterate(...args)){payloadRows++;yield row;}};
        const value=Reflect.get(stmt,property,stmt);return typeof value==='function'?value.bind(stmt):value;
      }});
    };
    const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
  }});
  const history=new CodexLiveHistory(measured);
  const append=(id)=>history.append({threadId:'stream',type:'message.delta',eventId:`chunk-${id}`,text:`${id}|`});
  try{
    for(let i=0;i<1000;i++)append(i);
    const original=history.read('stream');
    for(let i=1000;i<1020;i++){append(i);assert.equal(history.read('stream').length,i+1);}
    assert.equal(payloadRows,1020,'polls should read the initial window once, then only new rows');
    assert.equal(original.length,1000,'an earlier read remains a stable snapshot');
    append(1019);assert.equal(history.read('stream').length,1020,'duplicate events are ignored');
    assert.equal(payloadRows,1020);
    db.exec('BEGIN');append('rolled-back');db.exec('ROLLBACK');
    assert.equal(history.read('stream').length,1020,'rolled-back writes never enter the parsed cache');
    db.exec('BEGIN');append('transaction-read');
    assert.equal(history.read('stream').length,1021);
    db.exec('ROLLBACK');
    assert.equal(history.read('stream').length,1020,'reads inside a transaction cannot cache uncommitted data');
    append('committed');assert.equal(history.read('stream').at(-1).eventId,'chunk-committed');
    history.remove('stream');assert.deepEqual(history.read('stream'),[]);
    append('replacement');assert.deepEqual(history.read('stream').map(e=>e.eventId),['chunk-replacement']);
  }finally{db.close();}
});

test('real turn notifications preserve the reply across status and name refreshes',()=>{
  const db=new DatabaseSync(':memory:'),history=new CodexLiveHistory(db),codex=new EventEmitter();
  const threads=[{id:'t',status:'idle'}];let sequence=0;
  new SessionManager(codex,{publish:event=>history.append({eventId:`event-${++sequence}`,...event})},
    {threads,approvals:[],upsertThread:async value=>{Object.assign(threads[0],value);return threads[0]}});
  const notify=(method,params)=>codex.emit('notification',{method,params:{threadId:'t',...params}});
  try{
    notify('turn/started',{turn:{id:'turn-1'}});
    for(let i=0;i<8;i++){
      notify('item/agentMessage/delta',{itemId:'answer',delta:`paragraph-${i}|`});
      notify('thread/status/changed',{status:{type:'active'}});
      notify('thread/name/updated',{threadName:'Updated title'});
    }
    notify('turn/started',{turn:{id:'turn-1'}});
    notify('turn/completed',{turn:{id:'turn-1',status:'completed'}});
    notify('thread/status/changed',{status:{type:'idle'}});
    const events=history.read('t');
    assert.equal(events.filter(e=>e.type==='message.delta').map(e=>e.text).join(''),Array.from({length:8},(_,i)=>`paragraph-${i}|`).join(''));
    assert.equal(events.filter(e=>e.type==='turn.started').length,1);
    assert.equal(events.find(e=>e.type==='turn.started').turnId,'turn-1');
    assert.equal(db.prepare('SELECT active FROM codex_live_windows WHERE thread_id=?').get('t').active,0);
  }finally{db.close();}
});

test('diff snapshots replace only their own turn and leave original detail IDs readable',()=>{
  const db=new DatabaseSync(':memory:'),history=new CodexLiveHistory(db);
  const diff=(id,turnId,text)=>history.append({threadId:'t',type:'diff.updated',eventId:id,turnId,diff:text});
  try{
    diff('old','one','first patch');
    const before=history.read('t');
    history.append({threadId:'t',type:'message.delta',eventId:'answer',text:'whole answer'});
    diff('other','two','other turn');diff('latest','one','updated patch');
    assert.deepEqual(history.read('t').map(event=>event.eventId),['answer','other','latest']);
    assert.equal(before[0].diff,'first patch','a previous response must stay unchanged');
    assert.equal(JSON.parse(db.prepare('SELECT payload FROM codex_live_events WHERE event_key=?').get('old').payload).diff,'first patch');
    db.exec('BEGIN');diff('rollback','one','uncommitted');assert.equal(history.read('t').at(-1).diff,'uncommitted');db.exec('ROLLBACK');
    assert.equal(history.read('t').at(-1).diff,'updated patch');
  }finally{db.close();}
});

test('Codex history keeps a whole long reply across other threads, saves and restart',async()=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'codex-live-'));
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const {StateStore}=await import('../dist/services/stateStore.js');
  const {mergeMobileThreadEvents}=await import('../dist/services/mobileHistory.js');
  const {selectConversationWindow,selectConversationPage,selectConversationTurns}=await import('../dist/services/codexSessions.js');
  let store=new StateStore();
  try{
    await store.load();
    const chunks=Array.from({length:1300},(_,i)=>`段${i}🙂|`);
    await store.appendEvent({type:'user.message',threadId:'t',eventId:'user',text:'graph做了什么？',createdAt:'2026-10-04T06:25:00Z'});
    await store.appendEvent({type:'thread.started',threadId:'t',eventId:'start',thread:{id:'t',status:'running'}});
    for(const [i,text] of chunks.entries())await store.appendEvent({type:'message.delta',threadId:'t',itemId:'answer',eventId:`delta-${i}`,text,createdAt:'2026-10-04T06:26:00Z'});
    for(let i=0;i<1500;i++)await store.appendEvent({type:'message.delta',threadId:'other',itemId:'other-answer',eventId:`other-${i}`,text:'x'});
    assert.equal(store.events.length,1000);
    assert.equal(store.eventsForThread('t').filter(e=>e.type==='message.delta').map(e=>e.text).join(''),chunks.join(''));
    await store.createPairing();store.close();store=new StateStore();await store.load();
    const events=store.eventsForThread('t');
    assert.equal(events.filter(e=>e.type==='message.delta').map(e=>e.text).join(''),chunks.join(''));
    for(const selected of [selectConversationWindow(events),selectConversationPage(events,200),selectConversationTurns(events,10)]){
      assert.equal(selected.filter(e=>e.type==='message.delta').map(e=>e.text).join(''),chunks.join(''),'default, counted and turn-based API windows all retain whole replies');
    }
    const saved={type:'message.delta',threadId:'t',itemId:'answer',eventId:'history:full',text:chunks.join(''),createdAt:'2026-10-04T06:27:00Z'};
    assert.deepEqual(mergeMobileThreadEvents([saved],events).filter(e=>e.type==='message.delta'),[saved],'saved full response replaces deltas without duplicate text');
    const upload={type:'user.message',threadId:'attachments',eventId:'old-upload',text:'保留附件',images:[{id:'picture.png',name:'图'}],files:[{id:'video.mp4',name:'视频',mime:'video/mp4',size:10}]};
    await store.appendEvent(upload);
    await store.appendEvent({type:'tool.completed',threadId:'attachments',eventId:'old-operation',itemId:'operation',title:'先前操作',detail:'original output'});
    for(let i=0;i<4;i++)await store.appendEvent({type:'user.message',threadId:'attachments',eventId:`followup-${i}`,text:`followup ${i}`});
    assert.deepEqual(store.eventsForThread('attachments').find(e=>e.eventId==='old-upload'),upload,'a short disk window must not lose still-retained upload metadata');
    assert.equal(store.eventsForThread('attachments').find(e=>e.eventId==='old-operation')?.detail,'original output','cached operation IDs remain readable');
    await store.appendEvent({type:'diff.updated',threadId:'attachments',eventId:'old-diff',turnId:'turn',diff:'old patch'});
    await store.appendEvent({type:'diff.updated',threadId:'attachments',eventId:'new-diff',turnId:'turn',diff:'new patch'});
    assert.deepEqual(store.eventsForThread('attachments').filter(e=>e.type==='diff.updated').map(e=>e.eventId),['new-diff'],'the replay ring cannot restore superseded snapshots');
    assert.equal((await store.eventsForIds('attachments',['old-diff']))[0].diff,'old patch');
  }finally{store.close();await rm(home,{recursive:true,force:true});}
});

test('live disk windows prune at turn boundaries and keep active threads outside the idle budget',()=>{
  const db=new DatabaseSync(':memory:'),history=new CodexLiveHistory(db);
  const put=(threadId,type,eventId,text='')=>history.append({threadId,type,eventId,text});
  try{
    put('active','thread.started','active-start');put('active','message.delta','active-head','前文');
    for(let i=0;i<75;i++){put(`idle-${i}`,'user.message',`u-${i}`);put(`idle-${i}`,'message.delta',`d-${i}`,'complete');put(`idle-${i}`,'turn.completed',`end-${i}`);}
    assert.equal(history.read('active').at(-1).text,'前文');assert.deepEqual(history.read('idle-0'),[]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM codex_live_windows WHERE active=0').get().n,64);
    for(let i=0;i<4;i++){put('t','user.message',`user-${i}`,`${i}`);put('t','thread.started',`start-${i}`);put('t','message.delta',`answer-${i}`,`answer${i}`);put('t','turn.completed',`end-t-${i}`);}
    assert.deepEqual(history.read('t').filter(e=>e.type==='user.message').map(e=>e.text),['2','3']);
    assert.equal(history.read('t').filter(e=>e.type==='message.delta').map(e=>e.text).join(''),'answer2answer3');
    put('t','message.delta','answer-3','duplicate notification');
    assert.equal(history.read('t').filter(e=>e.eventId==='answer-3').length,1);
  }finally{db.close();}
});

test('desktop-only turns without gateway user messages still have a complete two-turn window',()=>{
  const db=new DatabaseSync(':memory:'),history=new CodexLiveHistory(db);
  try{
    for(let turn=0;turn<4;turn++){
      history.append({threadId:'desktop',type:'turn.started',eventId:`start-${turn}`,turnId:`turn-${turn}`});
      for(let i=0;i<250;i++)history.append({threadId:'desktop',type:'message.delta',itemId:`item-${turn}`,eventId:`${turn}-${i}`,text:`${i},`});
      history.append({threadId:'desktop',type:'turn.completed',eventId:`end-${turn}`});
    }
    assert.equal(history.read('desktop').filter(e=>e.type==='message.delta').length,500);
    assert.equal(history.read('desktop')[0].eventId,'start-2');
  }finally{db.close();}
});

test('restart seeding only rebuilds missing Codex windows and preserves pruned turns',async()=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'codex-window-restart-'));
  const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  const {StateStore}=await import('../dist/services/stateStore.js');
  let store=StateStore.forGateway(),db;
  try{
    await store.load();
    db=new DatabaseSync(path.join(home,'state.sqlite'));
    const rows=id=>db.prepare('SELECT event_key,payload FROM codex_live_events WHERE thread_id=? ORDER BY seq').all(id);
    const existing=new CodexLiveHistory(db);
    const insert=db.prepare('INSERT INTO events(type,thread_id,payload) VALUES(?,?,?)');
    for(const threadId of ['kept','missing','pi-other']){
      for(let i=0;i<3;i++){
        for(const event of [
          {type:'user.message',threadId,eventId:threadId+'-u'+i,text:'question'+i},
          {type:'message.delta',threadId,eventId:threadId+'-a'+i,text:'answer'+i},
        ]){
          insert.run(event.type,threadId,JSON.stringify(event));
          if(threadId==='kept')existing.append(event);
        }
      }
    }
    const tail={type:'message.delta',threadId:'missing',text:'正文🙂'};
    insert.run(tail.type,tail.threadId,JSON.stringify(tail));
    // A replay ring may retain fragments which were already trimmed from live history.
    const before=rows('kept');
    assert.deepEqual(before.map(r=>r.event_key),['kept-u1','kept-a1','kept-u2','kept-a2']);
    for(let pass=0;pass<2;pass++){
      store.close();store=StateStore.forGateway();await store.load();
      assert.deepEqual(rows('kept'),before);
      const rebuilt=rows('missing');
      assert.deepEqual(rebuilt.map(r=>r.event_key),['missing-u1','missing-a1','missing-u2','missing-a2',JSON.stringify(tail)]);
      assert.equal(db.prepare("SELECT bytes FROM codex_live_windows WHERE thread_id='missing'").get().bytes,
        rebuilt.reduce((n,r)=>n+Buffer.byteLength(r.payload),0));
      assert.deepEqual(rows('pi-other'),[]);
      assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n,19);
    }
  }finally{
    db?.close();store.close();
    if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
    await rm(home,{recursive:true,force:true,maxRetries:4});
  }
});

test('automatic goal turns do not keep every prior reply just because they share one initial prompt',()=>{
  const db=new DatabaseSync(':memory:'),history=new CodexLiveHistory(db);
  try{
    history.append({threadId:'goal',type:'user.message',eventId:'initial',text:'继续推进课题'});
    for(let i=0;i<8;i++){
      history.append({threadId:'goal',type:'turn.started',eventId:`s${i}`,turnId:`turn-${i}`});
      history.append({threadId:'goal',type:'message.delta',eventId:`a${i}`,itemId:`item${i}`,text:`answer${i}`});
      history.append({threadId:'goal',type:'turn.completed',eventId:`e${i}`});
    }
    assert.deepEqual(history.read('goal').filter(e=>e.type==='message.delta').map(e=>e.text),['answer6','answer7']);
    assert.equal(history.read('goal').length,6);
  }finally{db.close();}
});
