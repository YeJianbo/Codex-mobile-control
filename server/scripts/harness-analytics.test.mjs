import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {zstdCompressSync} from 'node:zlib';
import {HarnessAnalytics,harnessSpeed} from '../../components/local-console/src/harness-analytics.mjs';
import {renderHarnessStatistics} from '../../components/local-console/dist/harness-statistics.js';

test('native tools and Skills are isolated by harness and mirrored calls count once',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-analytics-')),dir=path.join(home,'index');
  const index=new HarnessAnalytics(dir,{home,environment:{}}),at=new Date().toISOString();
  try{
    const root=path.join(home,'.claude','projects','fixture');await fs.mkdir(root,{recursive:true});
    const message={type:'assistant',sessionId:'s1',timestamp:at,message:{content:[{type:'tool_use',id:'read1',name:'Read',input:{file_path:'/skills/frontend/SKILL.md'}},{type:'tool_use',id:'write1',name:'Write',input:{file_path:'/file.ts'}}]}};
    for(const name of ['native','mirror'])await fs.writeFile(path.join(root,name+'.jsonl'),JSON.stringify(message)+'\n');
    const pi=path.join(home,'.pi','agent','sessions');await fs.mkdir(pi,{recursive:true});
    await fs.writeFile(path.join(pi,'s.jsonl'),JSON.stringify({type:'message',id:'m1',timestamp:at,message:{role:'assistant',content:[{type:'toolCall',id:'call1',name:'bash',arguments:{command:'echo hello'}}]}})+'\n');
    const claude=await index.activity('claude','today',{}),other=await index.activity('pi','today',{});
    assert.equal(claude.totals.toolCalls,2);assert.equal(claude.totals.reads,1);assert.equal(claude.totals.writes,1);assert.equal(claude.skills.ranking[0].name,'frontend');
    assert.equal(other.totals.toolCalls,1);assert.equal(other.totals.commands,1);assert.equal(other.skills.totals.reads,0);
    assert.equal((await index.activity('claude','today',{})).totals.toolCalls,2,'refresh never accumulates existing calls');
    await index.startScan('claude');assert.equal(index.checked.get('claude').coverage.readableFiles,2,'background scanner shares the persisted index');
    const stored=new DatabaseSync(path.join(dir,'harness-activity.sqlite'),{readOnly:true});try{const data=JSON.stringify(stored.prepare('SELECT * FROM calls').all());assert(!data.includes('/file.ts'));assert(!data.includes('echo hello'));}finally{stored.close();}
    const html=renderHarnessStatistics({source:'harness-only',harnesses:{pi:other}},'tools',{names:{pi:'Pi'},cards:()=>'',chart:()=>''});assert(html.includes('Pi'));assert(!html.includes('Codex'));assert(html.includes('bash'));
  }finally{index.close();await fs.rm(home,{recursive:true,force:true});}
});

test('ZCode tool metadata skips fork inheritance and survives a part update',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-zcode-')),root=path.join(home,'.zcode','cli','db');await fs.mkdir(root,{recursive:true});
  const db=new DatabaseSync(path.join(root,'db.sqlite')),now=Date.now();
  db.exec('CREATE TABLE session(id TEXT,time_created INTEGER);CREATE TABLE part(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);');
  db.prepare('INSERT INTO session VALUES(?,?)').run('s',now-10000);db.prepare('INSERT INTO session VALUES(?,?)').run('fork',now);
  const value=JSON.stringify({type:'tool',tool:'read',state:{input:{filePath:'/skills/test/SKILL.md'},time:{start:now-5000}}});
  const put=db.prepare('INSERT INTO part VALUES(?,?,?,?)');put.run('native','s',now-5000,value);put.run('copy','fork',now,value);db.close();
  const index=new HarnessAnalytics(path.join(home,'index'),{home,environment:{}});
  try{const result=await index.activity('zcode','today',{});assert.equal(result.totals.toolCalls,1);assert.equal(result.coverage.failedFiles,0);assert.equal(result.totals.reads,1);}finally{index.close();await fs.rm(home,{recursive:true,force:true});}
});

test('OpenCode v2 tools and skills survive schema migration and upgrade the persisted parser stamp',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-opencode-v2-')),root=path.join(home,'.local','share','opencode');await fs.mkdir(root,{recursive:true});
  const file=path.join(root,'opencode.db'),db=new DatabaseSync(file),at=Date.now();
  db.exec('CREATE TABLE session_v2(id TEXT,time_created INTEGER);CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT);CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,time_created INTEGER,time_updated INTEGER,data TEXT)');
  db.prepare('INSERT INTO session_v2 VALUES(?,?)').run('s',at-1000);
  const tool={type:'tool',id:'read1',name:'read',time:{created:at},state:{input:{path:'/skills/frontend/SKILL.md'},content:[{text:'secret output'}]}};
  db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run('m','s','assistant',0,at,at,JSON.stringify({content:[tool,{type:'tool',id:'shell1',name:'shell',time:{created:at},state:{input:{command:'echo secret'}}}]}));
  db.prepare('INSERT INTO session_part VALUES(?,?,?,?,?,?)').run('m','s',0,at,at,JSON.stringify(tool));db.close();
  const index=new HarnessAnalytics(path.join(home,'index'),{home,environment:{}});
  try{
    const result=await index.activity('opencode','today',{});
    assert.equal(result.coverage.failedFiles,0);assert.equal(result.totals.toolCalls,2);assert.equal(result.totals.commands,1);assert.equal(result.skills.ranking[0].name,'frontend');
    const stored=index.database();assert(!JSON.stringify(stored.prepare('SELECT * FROM calls').all()).includes('secret'));
    // Simulate an unchanged file indexed by the pre-v2 reader; no file write is needed to upgrade.
    stored.prepare('UPDATE files SET signature=? WHERE source=?').run('legacy-file-stamp','opencode');stored.prepare('DELETE FROM calls WHERE source=?').run('opencode');
    await index.scan('opencode');assert.equal((await index.activity('opencode','today',{})).totals.toolCalls,2);
    assert.match(stored.prepare('SELECT signature FROM files WHERE source=?').get('opencode').signature,/v2-content-1/);
  }finally{index.close();await fs.rm(home,{recursive:true,force:true});}
});

test('native speed uses matching completed request timings and excludes aggregates and failed calls',()=>{
  const time=Date.now(),rows=[{time,model:'m',requests:1,input:20,output:100,durationMs:2000,status:200},{time,model:'m',requests:1,output:999,durationMs:0,status:200},{time,model:'m',requests:2,output:800,durationMs:1000,status:200},{time,model:'m',requests:1,output:1000,durationMs:100,status:500,errorCode:'failed'}];
  const result=harnessSpeed('zcode',rows);assert.equal(result.totals.samples,1);assert.equal(result.totals.averageTPS,50);assert.equal(result.coverage.failed,1);assert.equal(result.coverage.unmeasured,2);
});

test('persisted tool indexes remain readable during background rescans',async()=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-background-read-')),dir=path.join(home,'index'),root=path.join(home,'.claude','projects');await fs.mkdir(root,{recursive:true});
 await fs.writeFile(path.join(root,'a.jsonl'),JSON.stringify({type:'assistant',sessionId:'s',timestamp:new Date().toISOString(),message:{content:[{type:'tool_use',id:'a',name:'Read',input:{file_path:'/a'}}]}})+'\n');
 const first=new HarnessAnalytics(dir,{home,environment:{}});await first.activity('claude','today',{});first.close();
 const restored=new HarnessAnalytics(dir,{home,environment:{}});let finish;restored.startScan=()=>new Promise(resolve=>{finish=resolve;});
 try{
  assert.equal((await restored.activity('claude','today',{})).totals.toolCalls,1);
  await new Promise(resolve=>setImmediate(resolve));
  const result=await Promise.race([restored.activity('claude','today',{}),new Promise((_,reject)=>setTimeout(()=>reject(Error('cached read blocked on scan')),1000).unref())]);assert.equal(result.totals.toolCalls,1);
 }finally{finish?.();await new Promise(resolve=>setImmediate(resolve));restored.close();await fs.rm(home,{recursive:true,force:true});}
});

test('DSH concatenated native zstd frames and concurrent reads keep every tool call once',async()=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-dsh-zstd-')),root=path.join(home,'.dsh','sessions','workspace','session');
  await fs.mkdir(root,{recursive:true});const at=Date.now();
  const frame=rows=>zstdCompressSync(Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n'));
  await fs.writeFile(path.join(root,'session.v4.jsonl.zstd'),Buffer.concat([
    frame([{type:'session',version:4,id:'session'},{type:'tool/call',seq:1,time:at,data:{callId:'read1',name:'read_file',arguments:JSON.stringify({path:'/skills/design/SKILL.md'})}}]),
    frame([{type:'tool/call',seq:2,time:at+1,data:{callId:'write1',name:'write_file',arguments:'{}'}}]),
  ]));
  const index=new HarnessAnalytics(path.join(home,'index'),{home,environment:{}});let scans=0;
  const parse=index.parse.bind(index);index.parse=(...args)=>{scans++;return parse(...args);};
  try{
    const results=await Promise.all([index.activity('deepseek','today',{}),index.activity('deepseek','today',{})]);
    assert.equal(scans,1);assert.equal(results[0].coverage.failedFiles,0);
    assert.equal(results[0].totals.toolCalls,2);assert.deepEqual(results[0].totals,results[1].totals);
    assert.equal(results[0].skills.ranking[0].name,'design');
  }finally{index.close();await fs.rm(home,{recursive:true,force:true});}
});
