// End-to-end HTTP check of the lazy-subagent sidebar contract against an
// isolated gateway process (temporary home, own port, own sqlite fixtures).
// The installed gateway is never touched.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';

const root=path.resolve(import.meta.dirname,'..');
const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-lazy-subagents-'));
const port=await freePort();
const base=`http://127.0.0.1:${port}`;
const token='lazy-subagent-token';
await fs.writeFile(path.join(home,'server.json'),JSON.stringify({host:'127.0.0.1',port,token,projectRoots:[],https:{enabled:false}},null,2));

// Seed: 6 ordinary conversations, 2 live children, 284 finished children split
// across two families (mirrors the measured 302-row production payload).
// Rows live in the desktop index because that is where real Codex subagent
// families come from; the stored gateway table is left empty.
const now=Date.parse('2026-12-01T12:00:00.000Z');
const rows=[];
const add=(id,title,status,updated,sub)=>{
  rows.push({id,project_path:'F:/Workspace/Alpha',title,status,created_at:updated,updated_at:updated,...(sub?{subagent:sub}:{})});
};
for(let i=0;i<6;i++)add(`main-${i}`,`Main conversation ${i}`,'idle',now-i*60_000);
add('main-0-run-a','Running child A','running',now-1000,{parentThreadId:'main-0',nickname:'RunA'});
add('main-0-run-b','Running child B','running',now-2000,{parentThreadId:'main-0-run-a',nickname:'RunB'});
add('main-1-goal','Goal child','idle',now-3000,{parentThreadId:'main-1',nickname:'Goal'});
let seeded=0;
for(let i=0;i<284;i++){
  const parent=i%3===0?'main-0':`main-${1+i%5}`;
  add(`done-${String(i).padStart(3,'0')}`,`Finished agent ${i}`,i%7===0?'error':'completed',now-10_000-i*1000,{parentThreadId:parent,nickname:`Done${i}`});
  seeded++;
}
const codexHome=path.join(home,'codex');
await fs.mkdir(codexHome,{recursive:true});
const db=new DatabaseSync(path.join(codexHome,'state_5.sqlite'));
db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,name TEXT,title TEXT,recency_at_ms INTEGER,updated_at_ms INTEGER,created_at_ms INTEGER,is_pinned INTEGER,section_position INTEGER,archived INTEGER,source TEXT,agent_nickname TEXT,agent_role TEXT,agent_path TEXT,thread_source TEXT,has_user_event INTEGER,first_user_message TEXT,tokens_used INTEGER);`);
const insert=db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
for(const row of rows){
  const sub=row.subagent;
  insert.run(
    row.id,'F:/Workspace/Alpha',row.title,row.title,
    row.updated_at,row.updated_at,row.updated_at-1,0,0,0,
    sub?JSON.stringify({subagent:{thread_spawn:{parent_thread_id:sub.parentThreadId,agent_nickname:sub.nickname}}}):'vscode',
    sub?.nickname??null,sub?'worker':null,sub?`/root/${sub.nickname}`:null,
    sub?'subagent':'user',1,sub?'':row.title,0,
  );
}
db.close();
// Liveness for the cold fixture comes from active goals, the same authoritative
// signal a real running child has (its session owner also reports running).
const goals=new DatabaseSync(path.join(codexHome,'goals_1.sqlite'));
goals.exec('CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY,objective TEXT,status TEXT,token_budget INTEGER,tokens_used INTEGER)');
const addGoal=goals.prepare('INSERT INTO thread_goals VALUES(?,?,?,?,?)');
for(const id of ['main-0-run-a','main-0-run-b','main-1-goal'])addGoal.run(id,'live child','active',null,0);
goals.close();

const tsx=path.join(root,'node_modules','tsx','dist','cli.mjs');
const child=spawn(process.execPath,[tsx,'src/index.ts'],{
  cwd:root,
  env:{...process.env,CODEX_MOBILE_CONTROL_HOME:home,CODEX_HOME:path.join(home,'codex'),PATH:process.env.PATH??''},
  stdio:['ignore','pipe','pipe'],
});
let stdout='',stderr='';
child.stdout.on('data',chunk=>{stdout+=chunk;});
child.stderr.on('data',chunk=>{stderr+=chunk;});
const headers={Authorization:`Bearer ${token}`};
const get=async route=>{
  const response=await fetch(base+route,{headers});
  const text=await response.text();
  return {status:response.status,text,json:()=>JSON.parse(text)};
};
try{
  const deadline=Date.now()+40_000;
  let healthy=false;
  while(Date.now()<deadline){
    try{healthy=(await fetch(base+'/health')).ok;}catch{}
    if(healthy)break;
    await new Promise(done=>setTimeout(done,300));
  }
  assert.ok(healthy,'isolated gateway did not become healthy');

  // The desktop index and goal snapshot warm independently. The fixture's
  // active goals must be visible before measuring the running-only response.
  const warmDeadline=Date.now()+20_000;
  let warmed=false;
  while(Date.now()<warmDeadline){
    const probe=await get('/api/threads?limit=1&agent=codex&subagents=running');
    const body=probe.json();
    if(body.sourceStates?.codex?.status==='fresh'&&body.threads?.some(row=>row.id==='main-1-goal'&&row.goal?.status==='active')){warmed=true;break;}
    await new Promise(done=>setTimeout(done,400));
  }
  assert.ok(warmed,'Codex desktop index or active goal snapshot never became ready');

  const legacy=await get('/api/threads?limit=10&agent=codex');
  assert.equal(legacy.status,200);
  const legacyBody=legacy.json();
  const legacyRows=legacyBody.threads;

  const live=await get('/api/threads?limit=10&agent=codex&subagents=running');
  assert.equal(live.status,200);
  const liveBody=live.json();
  const liveRows=liveBody.threads;
  assert.equal(liveBody.subagentHistory.count,seeded+0,'summary counts the finished archive');
  const liveChildren=liveRows.filter(row=>row.subagent);
  assert.ok(liveChildren.every(row=>row.status==='running'||row.goal?.status==='active'),'first screen only carries live children');
  assert.ok(liveRows.some(row=>row.id==='main-0-run-b'),'nested live child retained with ancestors');
  assert.equal(liveBody.subagentHistory.count,seeded,'no live child is counted as history');

  // Cursor pagination over the whole archive: 20 per page, no repeats.
  const pages=[];
  let cursor;
  for(let page=0;page<20;page++){
    const res=await get('/api/threads?subagents=history&agent=codex&limit=20'+(cursor?`&cursor=${encodeURIComponent(cursor)}`:''));
    assert.equal(res.status,200);
    const body=res.json();
    pages.push({ids:body.threads.map(row=>row.id),hasMore:body.hasMore,nextCursor:body.nextCursor});
    if(!body.hasMore)break;
    assert.ok(body.nextCursor,'a page with hasMore must return a cursor');
    cursor=body.nextCursor;
  }
  const allIds=pages.flatMap(page=>page.ids);
  assert.equal(new Set(allIds).size,allIds.length,'history pages never repeat');
  assert.equal(allIds.length,seeded,'history pages cover every finished child');
  assert.ok(pages.every(page=>page.ids.length<=20),'history page size fixed at 20');

  // A family-scoped page keeps only that conversation's subtree.
  const family=await get('/api/threads?subagents=history&parent=main-0&limit=100');
  const familyBody=family.json();
  assert.ok(familyBody.threads.length>0&&familyBody.threads.every(row=>row.id.startsWith('done-')||row.id.startsWith('main-0')),'parent scope stays in its subtree');
  const expectedFamily=rows.filter(row=>row.subagent&&row.subagent.parentThreadId==='main-0'&&!row.id.includes('-run-')).length;
  assert.ok(familyBody.threads.length>=expectedFamily,'direct children of the parent are all present');

  // Unread/delta path still works and the lazy scope is stable across polls.
  const delta=await get('/api/threads?limit=10&agent=codex&subagents=running&delta=1');
  assert.equal(delta.status,200);
  const deltaBody=delta.json();
  assert.ok(deltaBody.sidebarRevision,'delta reply carries a revision');
  assert.ok(deltaBody.threads.length<=liveRows.length+1,'delta payload does not grow');

  // Opening a finished child directly keeps it and its ancestors reachable.
  const include=await get('/api/threads?limit=2&agent=codex&subagents=running&include=done-000');
  const includeRows=include.json().threads;
  assert.ok(includeRows.some(row=>row.id==='done-000'),'deep-linked finished child is retained');
  assert.ok(includeRows.some(row=>row.id==='main-0'),'its ancestor is retained');
  assert.ok(!includeRows.some(row=>row.id==='done-001'),'siblings stay out of the first screen');

  const legacyBytes=Buffer.byteLength(legacy.text),liveBytes=Buffer.byteLength(live.text);
  console.log(JSON.stringify({
    legacy:{rows:legacyRows.length,children:legacyRows.filter(row=>row.subagent).length,bytes:legacyBytes},
    lazy:{rows:liveRows.length,children:liveRows.filter(row=>row.subagent).length,bytes:liveBytes},
    history:{pages:pages.length,rows:allIds.length,firstPageBytes:Buffer.byteLength(JSON.stringify(pages[0].ids))},
    includeRows:includeRows.map(row=>row.id),
  }));
  assert.ok(liveBytes<legacyBytes/2,'lazy first screen is at least twice as small');

  // The legacy payload must still be produced for clients without the flag.
  const legacyAgain=await get('/api/threads?limit=10&agent=codex');
  assert.equal(legacyAgain.json().subagentHistory,undefined,'old clients see no new field');
  console.log('Lazy subagent sidebar E2E: running scope, cursor history, deep links and legacy payload passed');
}catch(error){
  console.error('FAILED',error.message);
  console.error('stderr:',stderr.slice(-3000));
  process.exitCode=1;
}finally{
  child.kill();
  await new Promise(done=>setTimeout(done,1500));
  await fs.rm(home,{recursive:true,force:true}).catch(()=>{});
}

async function freePort(){
  return new Promise((resolve,reject)=>{
    const server=net.createServer();
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{const {port}=server.address();server.close(()=>resolve(port));});
  });
}
