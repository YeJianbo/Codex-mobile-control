import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AgyCliPool,classifyAgyStderrError,formatAgyStderrError} from '../src/services/agyCli.ts';
import {AgyTurnThinkingReader,agyThinkingReaderStats} from '../src/services/agyTurnResult.ts';

function fixture(idleMs=300000,maxIdle=4){
  const runs=[];
  const launch=(_command,args)=>{
    const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough(),inputs=[];let resolve;
    const done=new Promise(r=>resolve=r);
    const finish=()=>{stdout.end();stderr.end();resolve({exitCode:0});};stdin.on('data',value=>inputs.push(value.toString()));stdin.on('finish',finish);
    const child={stdin,stdout,stderr,then:done.then.bind(done),kill(){finish();return true;}};
    runs.push({args,inputs,child,result(text='ok',usage){stdout.write(JSON.stringify({event:'result',result:{status:'SUCCESS',response:text,usage}})+'\n');}});return child;
  };
  const pool=new AgyCliPool(launch,undefined,idleMs,maxIdle);return {pool,runs};
}
const args=['--input-format','stream-json','--output-format','stream-json','--effort','low','--mode','accept-edits'];
const input='{"event":"user","message":{"content":"fixture"}}\n';
test('AGY live process survives terminal results, isolates turns and rebuilds changed permissions',async t=>{
  const f=fixture();t.after(()=>f.pool.close());
  const one=(await f.pool.run('one','agy',args,'workspace',input)).process;let first='';one.stdout.on('data',d=>first+=d);f.runs[0].result('first',{input_tokens:10,output_tokens:3,cache_read_tokens:5,total_tokens:13});await one;f.pool.release('one');
  const two=(await f.pool.run('one','agy',[...args,'--conversation','native-id'],'workspace',input)).process;let second='';two.stdout.on('data',d=>second+=d);assert.equal(f.runs.length,1);assert.equal(f.runs[0].inputs.length,2);f.runs[0].result('second',{input_tokens:30,output_tokens:8,cache_read_tokens:15,total_tokens:38});await two;f.pool.release('one');assert(!second.includes('first'));assert(first.includes('first'));assert.deepEqual(JSON.parse(second).result.usage,{input_tokens:30,output_tokens:8,cache_read_tokens:15,total_tokens:38});
  const changed=(await f.pool.run('one','agy',[...args.slice(0,6),'--dangerously-skip-permissions','--conversation','native-id'],'workspace',input)).process;assert.equal(f.runs.length,2);assert(f.runs[1].args.includes('native-id'));f.runs[1].result();await changed;f.pool.release('one');
  const other=(await f.pool.run('two','agy',args,'workspace',input)).process;assert.equal(f.runs.length,3);await other.interrupt();await other;
});
test('AGY idle connections are bounded and expire without keeping a turn running',async t=>{
  const f=fixture(40,1);t.after(()=>f.pool.close());
  for(const id of ['one','two']){const turn=(await f.pool.run(id,'agy',args,'workspace',input)).process;f.runs.at(-1).result();await turn;f.pool.release(id);}
  await new Promise(r=>setTimeout(r,10));assert.equal(f.pool.connections.size,1);
  await new Promise(r=>setTimeout(r,60));assert.equal(f.pool.connections.size,0);
});
test('AGY exit winning the race after a terminal result still ends the turn as success, missing results keep the exit code',async t=>{
  const launches=[];
  const launch=()=>{
    const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
    let resolveChild;const childPromise=new Promise(r=>{resolveChild=r;});
    const child={stdin,stdout,stderr,then:childPromise.then.bind(childPromise),kill(){return true;}};
    launches.push(stdout);
    stdout.on('close',()=>resolveChild({exitCode:1}));
    return child;
  };
  const pool=new AgyCliPool(launch,undefined,300000,4);t.after(()=>pool.close());
  const raced=(await pool.run('race','agy',args,'workspace',input)).process;let out='';raced.stdout.on('data',d=>out+=d);
  launches[0].write(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'done'}})+'\n');
  launches[0].end();
  assert.equal((await raced).exitCode,0);
  assert.deepEqual(JSON.parse(out).result,{status:'SUCCESS',response:'done'});
  const failed=(await pool.run('fail','agy',args,'workspace',input)).process;
  launches[1].end();
  assert.equal((await failed).exitCode,1);
});
const integer=value=>{const out=[];do{const byte=value%128;value=Math.floor(value/128);out.push(byte|(value?128:0));}while(value);return Buffer.from(out);};
const number=(key,value)=>Buffer.concat([integer(key*8),integer(value)]);
const bytes=(key,value)=>{const data=Buffer.from(value);return Buffer.concat([integer(key*8+2),integer(data.length),data]);};
const transportMessage='API error (attempt 1): request failed: fetch failed: unexpected EOF';
function nativeHome(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agy-cli-cursor-'));
  const file=path.join(home,'.gemini','antigravity-cli','conversations','nativeid.db');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_payload BLOB); CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
  db.prepare('INSERT INTO steps VALUES(9,14,3,?)').run(Buffer.alloc(0));
  db.close();
  const previous={USERPROFILE:process.env.USERPROFILE,HOME:process.env.HOME};
  process.env.USERPROFILE=home;process.env.HOME=home;
  t.after(()=>{process.env.USERPROFILE=previous.USERPROFILE;process.env.HOME=previous.HOME;fs.rmSync(home,{recursive:true,force:true});});
  return file;
}
function emittingLaunch(){
  const children=[];
  const launch=()=>{
    const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
    let resolveChild;const childPromise=new Promise(r=>{resolveChild=r;});
    let finished=false;
    const finish=()=>{if(finished)return;finished=true;stdout.end();stderr.end();resolveChild({exitCode:0});};
    stdin.on('finish',finish);
    const child={stdin,stdout,stderr,then:childPromise.then.bind(childPromise),kill(){finish();return true;}};
    children.push({stdin,stdout,emit:record=>stdout.write(JSON.stringify(record)+'\n')});
    return child;
  };
  return {children,launch};
}
// The forwarded stream carries every record; wait for the init line so the
// pool has finished processing it before the next step, without sleeping.
function forwarded(turn,marker){
  return new Promise(resolve=>{
    let text='';
    turn.stdout.on('data',function onData(chunk){
      text+=chunk.toString();
      if(text.includes(marker)){turn.stdout.off('data',onData);resolve(text);}
    });
  });
}
const lines=out=>out.trim().split('\n').map(line=>JSON.parse(line));
const resultRecord=out=>lines(out).find(record=>record.event==='result');
test('AGY init arriving before the user turn samples the native cursor and reconciles the stale error',async t=>{
  const file=nativeHome(t);
  const {children,launch}=emittingLaunch();
  const pool=new AgyCliPool(launch,undefined,300000,4);t.after(()=>pool.close());
  const turn=(await pool.run('cursor','agy',args,'workspace',input)).process;
  let out='';turn.stdout.on('data',d=>out+=d);
  const initForwarded=forwarded(turn,'"init"');
  children[0].emit({event:'init',conversation_id:'nativeid'});
  await initForwarded;
  const db=new DatabaseSync(file);
  db.prepare('INSERT INTO steps VALUES(10,14,3,?)').run(Buffer.alloc(0));
  db.prepare('INSERT INTO steps VALUES(11,15,3,?)').run(bytes(20,bytes(1,'本轮完整答复')));
  db.prepare('INSERT INTO executor_metadata VALUES(5,?)').run(Buffer.concat([number(1,4),number(3,11)]));
  db.close();
  children[0].emit({event:'result',result:{conversation_id:'nativeid',status:'ERROR',error:transportMessage,response:'本轮完整答复\n',usage:{total_tokens:100}}});
  await turn;
  assert.deepEqual(resultRecord(out).result,{conversation_id:'nativeid',status:'SUCCESS',response:'本轮完整答复\n',usage:{total_tokens:100}});
});
test('AGY late init after the user turn never recovers through a late cursor',async t=>{
  const file=nativeHome(t);
  const db=new DatabaseSync(file);
  db.prepare('INSERT INTO steps VALUES(10,14,3,?)').run(Buffer.alloc(0));
  db.prepare('INSERT INTO steps VALUES(11,15,3,?)').run(bytes(20,bytes(1,'本轮完整答复')));
  db.prepare('INSERT INTO executor_metadata VALUES(5,?)').run(Buffer.concat([number(1,4),number(3,11)]));
  db.close();
  const {children,launch}=emittingLaunch();
  const pool=new AgyCliPool(launch,undefined,300000,4);t.after(()=>pool.close());
  const turn=(await pool.run('late','agy',args,'workspace',input)).process;
  let out='';turn.stdout.on('data',d=>out+=d);
  // The cursor is sampled only when init arrives, after this turn's user step
  // and answer are already in the database, so it must never rewrite the turn.
  const initForwarded=forwarded(turn,'"init"');
  children[0].emit({event:'init',conversation_id:'nativeid'});
  await initForwarded;
  children[0].emit({event:'result',result:{conversation_id:'nativeid',status:'ERROR',error:transportMessage,response:'本轮完整答复\n',usage:{total_tokens:100}}});
  await turn;
  assert.deepEqual(resultRecord(out).result,{conversation_id:'nativeid',status:'ERROR',error:transportMessage,response:'本轮完整答复\n',usage:{total_tokens:100}});
});

test('AGY emits incremental native sqlite thinking before step/result without leaking answer or tool output',async t=>{
  const file=nativeHome(t);
  const {children,launch}=emittingLaunch();
  const pool=new AgyCliPool(launch,undefined,300000,4);t.after(()=>pool.close());
  const turn=(await pool.run('thinking','agy',args,'workspace',input)).process;
  let out='';turn.stdout.on('data',d=>out+=d);
  const initForwarded=forwarded(turn,'"init"');
  children[0].emit({event:'init',conversation_id:'nativeid'});
  await initForwarded;
  const db=new DatabaseSync(file);
  db.prepare('INSERT INTO steps VALUES(10,14,3,?)').run(Buffer.alloc(0));
  db.prepare('INSERT INTO steps VALUES(11,15,2,?)').run(bytes(20,Buffer.concat([bytes(1,'答案前缀'),bytes(3,'第一段思考'),bytes(7,bytes(2,'view_file'))])));
  const toolForwarded=forwarded(turn,'"tool"');
  children[0].emit({event:'step_update',step_update:{step_type:'tool',step_index:12,state:'DONE',tool_name:'view_file',tool_info:{output:'tool out'}}});
  await toolForwarded;
  db.prepare('UPDATE steps SET status=3, step_payload=? WHERE idx=11').run(bytes(20,Buffer.concat([bytes(1,'最终答复'),bytes(3,'第一段思考，补充第二段')])));
  db.close();
  children[0].emit({event:'result',result:{conversation_id:'nativeid',status:'SUCCESS',response:'最终答复'}});
  await turn;
  const thinkingEvents=lines(out).filter(r=>r.event==='step_update'&&r.step_update?.step_type==='thinking');
  assert.deepEqual(thinkingEvents.map(r=>r.step_update.thinking_delta),['第一段思考','，补充第二段']);
  assert.deepEqual(thinkingEvents.map(r=>r.step_update.step_index),[11,11]);
  assert.equal(resultRecord(out).result.response,'最终答复');
});

test('AGY high-frequency 1000-line stream reuses one SQLite connection, advances done cursor, and throttles DB queries',async t=>{
  const file=nativeHome(t);
  const db=new DatabaseSync(file);
  // Seed one already-finished step before the turn and one active thinking step inside the turn.
  db.prepare('INSERT INTO steps VALUES(10,14,3,?)').run(Buffer.alloc(0));
  db.prepare('INSERT INTO steps VALUES(11,15,3,?)').run(bytes(20,bytes(3,'已完成步骤')));
  db.prepare('INSERT INTO steps VALUES(12,15,2,?)').run(bytes(20,bytes(3,'流式思考中')));
  db.close();
  const {children,launch}=emittingLaunch();
  const pool=new AgyCliPool(launch,undefined,300000,4,500);t.after(()=>pool.close());
  const opensBefore=agyThinkingReaderStats.opens,queriesBefore=agyThinkingReaderStats.stepQueries;
  const turn=(await pool.run('perf','agy',[...args,'--conversation','nativeid'],'workspace',input)).process;
  let out='';turn.stdout.on('data',d=>out+=d);
  // Reset cursor so step 11 & 12 are both inspected once, then simulate 1000 rapid text_delta tokens.
  const connInit=async()=>{
    for(let i=0;i<1000;i++){
      children[0].emit({event:'step_update',step_update:{step_type:'agent_response',step_index:13,text_delta:'x'}});
    }
  };
  const db2=new DatabaseSync(file);
  // Pre-turn cursor was 12 (from nativeHome + inserts above), insert turn steps after run() sampled cursor:
  db2.prepare('INSERT INTO steps VALUES(20,14,3,?)').run(Buffer.alloc(0));
  db2.prepare('INSERT INTO steps VALUES(21,15,3,?)').run(bytes(20,bytes(3,'已完结思考')));
  db2.prepare('INSERT INTO steps VALUES(22,15,2,?)').run(bytes(20,bytes(3,'活动思考')));
  db2.close();
  await connInit();
  children[0].emit({event:'result',result:{conversation_id:'nativeid',status:'SUCCESS',response:'x'.repeat(1000)}});
  await turn;
  const opensUsed=agyThinkingReaderStats.opens-opensBefore;
  const queriesUsed=agyThinkingReaderStats.stepQueries-queriesBefore;
  assert.equal(opensUsed,1,'must reuse one SQLite connection across 1000 token updates');
  assert(queriesUsed<=4,`expected <=4 step queries for 1000 token updates, got ${queriesUsed}`);
  const thinkingEvents=lines(out).filter(r=>r.event==='step_update'&&r.step_update?.step_type==='thinking');
  assert.deepEqual(thinkingEvents.map(r=>[r.step_update.step_index,r.step_update.thinking_delta]),[[21,'已完结思考'],[22,'活动思考']]);
});

test('AGY pure thinking phase refreshes on timer without stdout lines and stops cleanly on interrupt with zero leakage',async t=>{
  const file=nativeHome(t);
  const {children,launch}=emittingLaunch();
  const pool=new AgyCliPool(launch,undefined,300000,4,25);t.after(()=>pool.close());
  const turn=(await pool.run('timer','agy',args,'workspace',input)).process;
  let out='';turn.stdout.on('data',d=>out+=d);
  const initForwarded=forwarded(turn,'"init"');
  children[0].emit({event:'init',conversation_id:'nativeid'});
  await initForwarded;
  const db=new DatabaseSync(file);
  db.prepare('INSERT INTO steps VALUES(10,14,3,?)').run(Buffer.alloc(0));
  db.prepare('INSERT INTO steps VALUES(11,15,2,?)').run(bytes(20,bytes(3,'纯思考阶段')));
  await new Promise(r=>setTimeout(r,60));
  assert(out.includes('纯思考阶段'),'timer poll must surface thinking even when no step_update arrives');
  // Calling interrupt/close must stop all timers and close SQLite handles with zero cross-turn leaks.
  const countBeforeStop=lines(out).length;
  await turn.interrupt();
  db.prepare('UPDATE steps SET step_payload=? WHERE idx=11').run(bytes(20,bytes(3,'纯思考阶段，停止后绝不泄露')));
  db.close();
  await new Promise(r=>setTimeout(r,60));
  assert.equal(lines(out).length,countBeforeStop,'stopped turn must emit nothing afterwards');
  assert(!out.includes('停止后绝不泄露'));
});

test('AGY CLI writes the next input only after the previous result has sealed',async t=>{
  const {children,launch}=emittingLaunch();
  const pool=new AgyCliPool(launch);t.after(()=>pool.close());
  const run=text=>pool.run('single-input','agy',args,'workspace',JSON.stringify({event:'user',message:{content:text}})+'\n');
  const first=(await run('first')).process;
  const writes=[];children[0].stdin.on('data',chunk=>writes.push(JSON.parse(chunk.toString()).message.content));
  await assert.rejects(run('second'),/仍有任务/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(writes,['first']);
  children[0].emit({event:'result',result:{status:'SUCCESS',response:'done'}});
  await first;
  const second=(await run('second')).process;
  children[0].emit({event:'result',result:{status:'SUCCESS',response:'done again'}});
  await second;
  assert.deepEqual(writes,['first','second']);
});

test('AgyTurnThinkingReader skips completed steps on later reads and skips unchanged data_version',async t=>{
  const file=nativeHome(t);
  const db=new DatabaseSync(file);
  const reader=new AgyTurnThinkingReader(file,9);
  try{
    db.prepare('INSERT INTO steps VALUES(10,15,3,?)').run(bytes(20,bytes(3,'完结一')));
    db.prepare('INSERT INTO steps VALUES(11,15,2,?)').run(bytes(20,bytes(3,'未完结')));
    assert.deepEqual((await reader.readAsync(false)).map(c=>c.text),['完结一','未完结']);
    const q1=agyThinkingReaderStats.stepQueries;
    // Unchanged DB version -> 0 step queries.
    assert.deepEqual(await reader.readAsync(false),[]);
    assert.equal(agyThinkingReaderStats.stepQueries,q1);
    // Updating only active step 11 -> queries only pending step 11 + scan > 11 (never re-queries finished step 10).
    db.prepare('UPDATE steps SET status=3, step_payload=? WHERE idx=11').run(bytes(20,bytes(3,'未完结-补充')));
    assert.deepEqual((await reader.readAsync(false)).map(c=>c.text),['-补充']);
    const q2=agyThinkingReaderStats.stepQueries;
    assert.equal(q2-q1,2,'only one pending step query + one incremental scan query');
    // Now step 11 is also finished (status=3); next DB change triggers only 1 incremental scan query, 0 pending queries.
    db.prepare('INSERT INTO steps VALUES(12,14,3,?)').run(Buffer.alloc(0));
    assert.deepEqual(await reader.readAsync(false),[]);
    assert.equal(agyThinkingReaderStats.stepQueries-q2,1,'finished steps are never queried again');
  }finally{
    reader.close();
    db.close();
  }
});

test('AGY duplicate buffered results and late step_update do not reopen thinking reader or duplicate thinking',async t=>{
  const file=nativeHome(t);
  const {children,launch}=emittingLaunch();
  const pool=new AgyCliPool(launch,undefined,300000,4,500);t.after(()=>pool.close());
  const opensBefore=agyThinkingReaderStats.opens;
  const turn=(await pool.run('dup-result','agy',args,'workspace',input)).process;
  let out='';turn.stdout.on('data',d=>out+=d);
  const initForwarded=forwarded(turn,'"init"');
  children[0].emit({event:'init',conversation_id:'nativeid'});
  await initForwarded;
  const db=new DatabaseSync(file);
  db.prepare('INSERT INTO steps VALUES(10,15,3,?)').run(bytes(20,bytes(3,'public thought')));
  db.close();
  const dupResult={event:'result',result:{conversation_id:'nativeid',status:'SUCCESS',response:'final ok'}};
  // Emit two identical results and a late step_update in the exact same stdout chunk before seal runs.
  children[0].stdout.write(
    JSON.stringify(dupResult)+'\n'+
    JSON.stringify({event:'step_update',step_update:{step_type:'agent_response',step_index:11,text_delta:'late'}})+'\n'+
    JSON.stringify(dupResult)+'\n'
  );
  await turn;
  assert.equal(agyThinkingReaderStats.opens-opensBefore,1,'only the first result opens the SQLite thinking reader');
  const thinkingEvents=lines(out).filter(r=>r.event==='step_update'&&r.step_update?.step_type==='thinking');
  assert.deepEqual(thinkingEvents.map(r=>r.step_update.thinking_delta),['public thought']);
  assert.equal(lines(out).filter(r=>r.event==='result').length,2,'duplicate results still forward for integrity verification');
});

test('AGY concurrent same-thread run rejects without spawning a second process or killing an active turn on signature change',async t=>{
  const f=fixture();t.after(()=>f.pool.close());
  const first=(await f.pool.run('busy','agy',args,'workspace',input)).process;
  let firstOut='';first.stdout.on('data',d=>firstOut+=d);
  await assert.rejects(
    f.pool.run('busy','agy',[...args.slice(0,6),'--dangerously-skip-permissions'],'workspace',input),
    /AGY 进程已退出或仍有任务/,
  );
  assert.equal(f.runs.length,1,'must not spawn a second process while turn is active');
  f.runs[0].result('still-alive');
  assert.equal((await first).exitCode,0);
  assert(firstOut.includes('still-alive'));
});

test('AGY bounded LRU evicts least-recently-used idle connection even within the same millisecond',async t=>{
  const f=fixture(300000,2);t.after(()=>f.pool.close());
  for(const id of ['one','two']){
    const turn=(await f.pool.run(id,'agy',args,'workspace',input)).process;
    f.runs.at(-1).result();await turn;f.pool.release(id);
  }
  // Reuse 'one' so 'two' becomes least-recently-used.
  const reused=(await f.pool.run('one','agy',args,'workspace',input)).process;
  f.runs[0].result();await reused;f.pool.release('one');
  const third=(await f.pool.run('three','agy',args,'workspace',input)).process;
  f.runs.at(-1).result();await third;f.pool.release('three');
  await new Promise(r=>setTimeout(r,10));
  assert.equal(f.pool.connections.size,2);
  assert(f.pool.connections.has('one'));
  assert(f.pool.connections.has('three'));
  assert(!f.pool.connections.has('two'));
});

test('AGY interrupt settles pending turn even if child stdout stays open after exit',async t=>{
  const launch=()=>{
    const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
    let resolveChild;const done=new Promise(r=>{resolveChild=r;});
    const child={stdin,stdout,stderr,then:done.then.bind(done),kill(){resolveChild({exitCode:1});return true;}};
    return child;
  };
  const pool=new AgyCliPool(launch,undefined,300000,4);t.after(()=>pool.close());
  const turn=(await pool.run('hung-pipe','agy',args,'workspace',input)).process;
  await turn.interrupt();
  const res=await Promise.race([turn,new Promise((_,rej)=>setTimeout(()=>rej(Error('turn hung')),500))]);
  assert.equal(res.exitCode,1);
});

test('AGY process exit without a result recovers the completed native turn instead of hanging in thinking',async t=>{
  const file=nativeHome(t);
  const {children,launch}=emittingLaunch();
  const pool=new AgyCliPool(launch,undefined,300000,4);t.after(()=>pool.close());
  const turn=(await pool.run('recover-missing','agy',[...args,'--conversation','nativeid'],'workspace',input)).process;
  let out='';turn.stdout.on('data',d=>out+=d);
  // The native turn completes (final step + NO_TOOL_CALL executor) but the
  // streamed result line never arrives; the process then exits cleanly.
  const db=new DatabaseSync(file);
  db.prepare('INSERT INTO steps VALUES(10,14,3,?)').run(Buffer.alloc(0));
  db.prepare('INSERT INTO steps VALUES(11,15,3,?)').run(bytes(20,Buffer.concat([bytes(1,'原生完整答复'),bytes(3,'收尾思考')])));
  db.prepare('INSERT INTO executor_metadata VALUES(5,?)').run(Buffer.concat([number(1,4),number(3,11)]));
  db.close();
  children[0].stdin.end();
  assert.equal((await turn).exitCode,0);
  const records=lines(out);
  assert.deepEqual(resultRecord(out).result,{conversation_id:'nativeid',status:'SUCCESS',response:'原生完整答复'});
  const thinkingIndex=records.findIndex(record=>record.step_update?.thinking_delta==='收尾思考');
  const resultIndex=records.findIndex(record=>record.event==='result');
  assert(thinkingIndex>=0&&resultIndex>thinkingIndex,'buffered thinking drains before the recovered result');
});
test('AGY stderr classifier distinguishes quota, busy, auth, and transient retry notices',()=>{
  assert.equal(classifyAgyStderrError('⚠ Individual quota reached. Resets in 48m.')?.kind,'quota');
  assert.equal(classifyAgyStderrError('API error: RESOURCE_EXHAUSTED (code 429): No capacity available')?.kind,'busy');
  assert.equal(classifyAgyStderrError('⚠ API error (attempt 1): transient 503 — retrying in 1s...')?.kind,'error');
  assert.equal(classifyAgyStderrError('UNAUTHENTICATED: please sign in')?.kind,'auth');
  assert(formatAgyStderrError('Individual quota reached').startsWith('AGY 配额已用尽'));
  assert(formatAgyStderrError('RESOURCE_EXHAUSTED (code 429)').startsWith('AGY 服务当前繁忙或限流'));
});
