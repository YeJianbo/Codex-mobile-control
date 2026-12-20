import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readAgyTranscriptCursorAsync,reconcileAgyTurnResultAsync,recoverCompletedAgyTurnResultAsync,
} from '../src/services/agyTurnResult.ts';

const line=(type,content,extra={})=>JSON.stringify({type,content,...extra})+'\n';
const planner=(content,extra={})=>line('PLANNER_RESPONSE',content,{thinking:'long internal thinking that must never become the answer',...extra});
function transcriptFile(home,session,lines,name='transcript_full.jsonl'){
  const dir=path.join(home,'.gemini','antigravity-cli','brain',session,'.system_generated','logs');
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,name);
  fs.writeFileSync(file,lines.join(''));
  return file;
}
function tempHome(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agy-transcript-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return home;
}
const integer=value=>{const out=[];do{const byte=value%128;value=Math.floor(value/128);out.push(byte|(value?128:0));}while(value);return Buffer.from(out);};
const number=(key,value)=>Buffer.concat([integer(key*8),integer(value)]);
const bytes=(key,value)=>{const data=Buffer.from(value);return Buffer.concat([integer(key*8+2),integer(data.length),data]);};
const historicalError='There was a network issue connecting to the server, please try again.';
// Native SQLite fixture whose executor evidence is deliberately inconclusive
// (executorIdx == before.executor) unless a test opts into a contradiction,
// so transcript-assisted paths are exercised in isolation.
function nativeDb(t,{executorIdx=4,term=4,turnError}={}){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'agy-transcript-db-'));
  const file=path.join(directory,'native.db');
  const db=new DatabaseSync(file);
  t.after(()=>{db.close();fs.rmSync(directory,{recursive:true,force:true});});
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_payload BLOB); CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
  const insert=(idx,type,payload=Buffer.alloc(0))=>db.prepare('INSERT INTO steps VALUES(?,?,3,?)').run(idx,type,payload);
  insert(2,17,bytes(24,bytes(3,bytes(1,historicalError))));
  insert(10,14);
  insert(11,15,bytes(20,bytes(1,'第二轮新答案完整版')));
  if(turnError)insert(12,17,bytes(24,bytes(3,bytes(1,turnError))));
  const executorData=term===4?Buffer.concat([number(1,4),number(3,11)]):Buffer.concat([number(1,term),number(3,11),bytes(12,'execution failed')]);
  db.prepare('INSERT INTO executor_metadata VALUES(?,?)').run(executorIdx,executorData);
  return {file,before:{session:'sid',file,step:9,executor:4}};
}
async function cursorOn(before,file,session='sid'){
  const captured=await readAgyTranscriptCursorAsync(session,file);
  return {...before,transcriptFile:file,transcriptOffset:captured.offset,transcriptPrevText:captured.prevText,transcriptLastUserOffset:captured.lastUserOffset,transcriptUserCount:captured.userCount};
}

test('AGY transcript discovery ignores SYSTEM_MESSAGE delegates and matches only USER_INPUT',async t=>{
  const home=tempHome(t);
  const marker='delegate-isolation-marker-7f3a';
  const delegate=transcriptFile(home,'delegate-conv',[
    line('SYSTEM_MESSAGE',`delegated ${marker}`),
    planner('DELEGATE-WRONG'),
  ]);
  const main=transcriptFile(home,'main-conv',[
    line('USER_INPUT',`/boost ${marker} count files`),
    planner('intermediate narration'),
    planner('AGY-FINAL'),
  ]);
  // Delegate isolation rests on USER_INPUT-only boundaries in the Rust
  // cursor: the delegate's SYSTEM_MESSAGE marker never counts as a user
  // turn, while the main file's USER_INPUT marker sets lastUserOffset.
  const mainCursor=await readAgyTranscriptCursorAsync('main-conv',main);
  assert.equal(mainCursor.userCount,1);
  assert.equal(mainCursor.prevText,'AGY-FINAL');
  assert.equal(mainCursor.offset,Buffer.byteLength(fs.readFileSync(main,'utf8')));
  assert.equal(mainCursor.lastUserOffset,Buffer.byteLength(line('USER_INPUT',`/boost ${marker} count files`),'utf8'));
  const delegateCursorFile=await readAgyTranscriptCursorAsync('delegate-conv',delegate);
  assert.equal(delegateCursorFile.userCount,0);
  assert.equal(delegateCursorFile.lastUserOffset,-1);
  // A transcript cursor on a delegate file yields no candidate at reconcile time.
  const {before}=nativeDb(t);
  const delegateCursor=await cursorOn(before,delegate,'delegate-conv');
  const result={conversation_id:'sid',status:'SUCCESS',response:'',usage:{total_tokens:1}};
  assert.equal(await reconcileAgyTurnResultAsync(result,delegateCursor),result);
});

test('AGY transcript USER_INPUT boundaries isolate multi-turn PLANNER_RESPONSE answers',async t=>{
  const home=tempHome(t);
  const old='第一轮旧答案🙂';
  const turnTwoUser=line('USER_INPUT','turn two prompt 定位标记');
  const part1=[line('USER_INPUT','turn one prompt'),planner(old)];
  const part2=[turnTwoUser,planner('working on it'),line('GENERIC','tool output that looks like an answer'),planner('   '),planner('第二轮新答案完整版')];
  const file=transcriptFile(home,'sid',part1);
  const first=await readAgyTranscriptCursorAsync('sid',file);
  assert.equal(first.userCount,1);
  assert.equal(first.prevText,old);
  assert.equal(first.offset,Buffer.byteLength(part1.join(''),'utf8'));
  assert.equal(first.lastUserOffset,Buffer.byteLength(part1[0],'utf8'));
  // Capture-time anti-replay: with no new USER_INPUT since capture, the old
  // streamed answer alone synthesizes nothing.
  const before=await cursorOn(nativeDb(t).before,file);
  assert.equal(await recoverCompletedAgyTurnResultAsync(before,new Map([['11',old]])),undefined);
  fs.appendFileSync(file,part2.join(''));
  const boundary=await readAgyTranscriptCursorAsync('sid',file);
  assert.equal(boundary.userCount,2);
  assert.equal(boundary.prevText,'第二轮新答案完整版');
  assert.equal(boundary.offset,Buffer.byteLength(part1.join('')+part2.join(''),'utf8'));
  assert.equal(boundary.lastUserOffset,Buffer.byteLength(part1.join('')+turnTwoUser,'utf8'));
  // The new turn recovers only from the new streamed agreement.
  assert.deepEqual(await recoverCompletedAgyTurnResultAsync(before,new Map([['11','第二轮新答案完整版']])),{
    conversation_id:'sid',status:'SUCCESS',response:'第二轮新答案完整版',
  });
});

test('AGY transcript thinking-only and tool steps never become the final answer',async t=>{
  const home=tempHome(t);
  const file=transcriptFile(home,'sid',[
    line('USER_INPUT','prompt'),
    planner('',{thinking:'a very long chain of thought'}),
    line('GENERIC','Created At: ...\nCommand output: looks complete'),
    planner('  \n\t '),
  ]);
  const empty=await readAgyTranscriptCursorAsync('sid',file);
  assert.equal(empty.prevText,'');
  assert.equal(empty.userCount,1);
  fs.appendFileSync(file,planner('真正的最终答案'));
  assert.equal((await readAgyTranscriptCursorAsync('sid',file)).prevText,'真正的最终答案');
});

test('AGY transcript cursor advances incrementally by byte offset without replaying the prior turn',async t=>{
  const home=tempHome(t);
  const file=transcriptFile(home,'sid',[
    line('USER_INPUT','first prompt'),
    planner('第一轮旧答案'),
  ]);
  const captured=await readAgyTranscriptCursorAsync('sid',file);
  assert.equal(captured.userCount,1);
  assert.equal(captured.prevText,'第一轮旧答案');
  assert.equal(captured.offset,Buffer.byteLength(fs.readFileSync(file,'utf8')));
  // Nothing appended yet: recovery from the capture cursor synthesizes
  // nothing (no replay of turn one).
  const before=await cursorOn(nativeDb(t).before,file);
  assert.equal(await recoverCompletedAgyTurnResultAsync(before,new Map([['11','第一轮旧答案']])),undefined);
  fs.appendFileSync(file,line('USER_INPUT','second prompt')+planner('增量答案前半'));
  assert.deepEqual(await recoverCompletedAgyTurnResultAsync(before,new Map([['11','增量答案前半']])),{
    conversation_id:'sid',status:'SUCCESS',response:'增量答案前半',
  });
  fs.appendFileSync(file,planner('增量答案完整版🙂'));
  assert.equal((await recoverCompletedAgyTurnResultAsync(before,new Map([['11','增量答案完整版🙂']]))).response,'增量答案完整版🙂');
  const after=await readAgyTranscriptCursorAsync('sid',file);
  assert.equal(after.prevText,'增量答案完整版🙂');
  assert.equal(after.userCount,2);
  assert.equal(after.offset,Buffer.byteLength(fs.readFileSync(file,'utf8')));
  assert.equal(after.lastUserOffset,captured.offset+Buffer.byteLength(line('USER_INPUT','second prompt'),'utf8'));
});

test('AGY SUCCESS reconciliation repairs truncated responses from the transcript cursor but never replays the prior turn',async t=>{
  const home=tempHome(t);
  const file=transcriptFile(home,'sid',[
    line('USER_INPUT','first prompt'),
    planner('第一轮旧答案'),
  ]);
  const {before:dbBefore}=nativeDb(t);
  const before=await cursorOn(dbBefore,file);
  fs.appendFileSync(file,line('USER_INPUT','second prompt')+planner('第二轮新答案完整版'));
  const truncated={conversation_id:'sid',status:'SUCCESS',response:'第二轮新',usage:{total_tokens:3}};
  const repaired=await reconcileAgyTurnResultAsync(truncated,before);
  assert.equal(repaired.response,'第二轮新答案完整版');
  assert.equal(repaired.usage.total_tokens,3);
  const empty={conversation_id:'sid',status:'SUCCESS',response:''};
  assert.equal((await reconcileAgyTurnResultAsync(empty,before)).response,'第二轮新答案完整版');
  // A disjoint previous-turn answer is not overwritten by guessing.
  const stale={conversation_id:'sid',status:'SUCCESS',response:'第一轮旧答案'};
  assert.equal(await reconcileAgyTurnResultAsync(stale,before),stale);
  assert.equal((await reconcileAgyTurnResultAsync({conversation_id:'other',status:'SUCCESS',response:''},before)).response,'');
});

test('AGY ERROR reconciliation falls back to the transcript only for stale/recovered errors with agreement',async t=>{
  const home=tempHome(t);
  const file=transcriptFile(home,'sid',[
    line('USER_INPUT','first prompt'),
    planner('第一轮旧答案'),
  ]);
  // Stale historical error + result agreement -> SUCCESS via transcript.
  const staleFixture=nativeDb(t);
  const staleBefore=await cursorOn(staleFixture.before,file);
  fs.appendFileSync(file,line('USER_INPUT','second prompt')+planner('第二轮新答案完整版'));
  const staleResult={conversation_id:'sid',status:'ERROR',error:historicalError,response:'第二轮新答案完整版',usage:{total_tokens:7}};
  const fixed=await reconcileAgyTurnResultAsync(staleResult,staleBefore);
  assert.equal(fixed.status,'SUCCESS');
  assert.equal(fixed.error,undefined);
  assert.equal(fixed.response,'第二轮新答案完整版');
  // Recovered transport error + streamed agreement -> SUCCESS via transcript.
  const eofError='API error (attempt 1): request failed: Post "https://example.invalid": EOF';
  const eofResult={conversation_id:'sid',status:'ERROR',error:eofError,response:''};
  const eofFixed=await reconcileAgyTurnResultAsync(eofResult,staleBefore,new Map([['11','第二轮新答案完整版']]));
  assert.equal(eofFixed.status,'SUCCESS');
  assert.equal(eofFixed.response,'第二轮新答案完整版');
  // No agreement -> stays ERROR.
  const disagreeResult={conversation_id:'sid',status:'ERROR',error:eofError,response:'无关文本'};
  assert.equal(await reconcileAgyTurnResultAsync(disagreeResult,staleBefore,new Map([['11','无关']])),disagreeResult);
});

test('AGY transcript fallback never overrides a contradicting executor or a new business error',async t=>{
  const home=tempHome(t);
  const file=transcriptFile(home,'sid',[
    line('USER_INPUT','first prompt'),
    planner('第一轮旧答案'),
  ]);
  fs.appendFileSync(file,line('USER_INPUT','second prompt')+planner('第二轮新答案完整版'));
  const contradicting=nativeDb(t,{executorIdx:5,term:1});
  const contradictBefore=await cursorOn(contradicting.before,file);
  const result={conversation_id:'sid',status:'ERROR',error:historicalError,response:'第二轮新答案完整版'};
  assert.equal(await reconcileAgyTurnResultAsync(result,contradictBefore),result);
  const business=nativeDb(t,{turnError:'business rule failed'});
  const businessBefore=await cursorOn(business.before,file);
  const businessResult={conversation_id:'sid',status:'ERROR',error:'business rule failed',response:'第二轮新答案完整版'};
  assert.equal(await reconcileAgyTurnResultAsync(businessResult,businessBefore),businessResult);
});

test('AGY missing-result recovery synthesizes SUCCESS only from verified native completion',async t=>{
  const home=tempHome(t);
  const file=transcriptFile(home,'sid',[
    line('USER_INPUT','first prompt'),
    planner('第一轮旧答案'),
  ]);
  // SQLite executor confirms completion even though no result event arrived.
  const sqliteFixture=nativeDb(t,{executorIdx:5});
  assert.deepEqual(await recoverCompletedAgyTurnResultAsync(sqliteFixture.before),{
    conversation_id:'sid',status:'SUCCESS',response:'第二轮新答案完整版',
  });
  // No new USER_INPUT since capture: the previous answer is never recovered.
  const before=await cursorOn(nativeDb(t).before,file);
  assert.equal(await recoverCompletedAgyTurnResultAsync(before,new Map([['11','第一轮旧答案']])),undefined);
  // New turn in transcript + streamed agreement -> recovered from transcript.
  fs.appendFileSync(file,line('USER_INPUT','second prompt')+planner('第二轮新答案完整版'));
  assert.deepEqual(await recoverCompletedAgyTurnResultAsync(before,new Map([['11','第二轮新答案完整版']])),{
    conversation_id:'sid',status:'SUCCESS',response:'第二轮新答案完整版',
  });
  assert.equal(await recoverCompletedAgyTurnResultAsync(before,new Map([['11','不完整']])),undefined);
  assert.equal(await recoverCompletedAgyTurnResultAsync(before),undefined);
});

test('AGY transcript exotic PLANNER content stringifies exactly like JSON.stringify in the Rust reader',async t=>{
  const home=tempHome(t);
  const file=transcriptFile(home,'sid',[
    line('USER_INPUT','prompt'),
    line('PLANNER_RESPONSE',{z:1,a:'x',n:1e21}),
  ]);
  const captured=await readAgyTranscriptCursorAsync('sid',file);
  assert.equal(captured.prevText,'{"z":1,"a":"x","n":1e+21}');
  fs.appendFileSync(file,line('PLANNER_RESPONSE',[{type:'text',text:'hi'},{other:1}]));
  assert.equal((await readAgyTranscriptCursorAsync('sid',file)).prevText,'hi');
  fs.appendFileSync(file,line('PLANNER_RESPONSE',1e21));
  assert.equal((await readAgyTranscriptCursorAsync('sid',file)).prevText,'1e+21');
});
