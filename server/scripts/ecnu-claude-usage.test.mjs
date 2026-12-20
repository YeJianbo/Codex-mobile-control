import test from 'node:test';
import assert from 'node:assert/strict';
import {claudeUncachedInput,ExternalUsage} from '../../components/local-console/src/external-usage.mjs';
import {usageReaderInstalled,usageCalendar} from '../../components/local-console/src/usage-reader.mjs';
import {DatabaseSync} from 'node:sqlite';
import {ECNU_CREDIT_RATES} from '../../components/local-console/src/model-prices.mjs';
import {ecnuQuote,harnessSummary} from '../../components/local-console/src/harness-usage.mjs';
import {requestRecord} from '../../components/local-console/src/request-records.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('Claude analytics stream timing metadata and reparse only modified files',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'claude-meter-increment-')),root=path.join(home,'.claude','projects');fs.mkdirSync(root,{recursive:true});
 const at=Date.now()-10000,stamp=n=>new Date(at+n).toISOString();
 const write=(name,input)=>fs.writeFileSync(path.join(root,name+'.jsonl'),[
  {type:'api-request',id:name,timestamp:stamp(0)},
  {type:'assistant',timestamp:stamp(1000),requestRef:name,message:{content:[{type:'text',text:'visible'}]}},
  {type:'assistant',sessionId:name,timestamp:stamp(2000),requestRef:name,message:{id:name,model:'ecnu-plus',content:[{type:'thinking'}],usage:{input_tokens:input,cache_read_input_tokens:90,output_tokens:10}}},
 ].map(JSON.stringify).join('\n')+'\n');
 write('a',100);write('b',200);
 const usage=new ExternalUsage(home,{dir:path.join(home,'index')}),stream=fs.createReadStream;let reads=0;
 fs.createReadStream=(...args)=>{reads++;return stream(...args);};
 try{
  const first=await usage.records('claude');assert.equal(reads,usageReaderInstalled?0:2);assert.equal(first.rows.reduce((n,r)=>n+r.input,0),120);
  assert(first.rows.every(r=>r.durationMs===2000&&r.firstTextMs===1000));
  assert.equal(await usage.records('claude'),first);assert.equal(reads,usageReaderInstalled?0:2);
  write('a',101);const beforeB=usage.claudeFiles.get(path.join(root,'b.jsonl'));
  const changed=await usage.records('claude');assert.equal(usage.claudeFiles.get(path.join(root,'b.jsonl')),beforeB);assert.equal(reads,usageReaderInstalled?0:3);assert.equal(changed.rows.reduce((n,r)=>n+r.input,0),121);
 }finally{fs.createReadStream=stream;fs.rmSync(home,{recursive:true,force:true});}
});

test('ECNU Claude-compatible usage counts cache within input once',()=>{
  const usage={input_tokens:4948,cache_read_input_tokens:4928,cache_creation_input_tokens:0};
  const input=claudeUncachedInput('ecnu-plus',usage);
  const row=requestRecord({time:Date.UTC(2026,10,1),model:'ecnu-plus',input,cacheRead:4928,cacheWrite:0,output:2},{source:'claude'});
  assert.equal(row.inputTokens,4948);
  assert.equal(row.cacheHitRate,4928/4948);
  const rate=ECNU_CREDIT_RATES['ecnu-plus'];
  assert.equal(row.cost?.currency,'credits');
  assert.equal(row.cost?.credits,(20*rate.miss+4928*rate.hit+2*rate.output)/1e6);
  assert.equal(claudeUncachedInput('claude-sonnet-5-5',usage),4948);
});

test('Claude Code ECNU rows price their cache buckets as hits instead of misses',()=>{
  // 2026-11-14T12:00Z 是周六 20:00 北京，谷时。
  const at=Date.parse('2026-11-14T12:00:00Z');
  // 会话里 input_tokens 含缓存，落盘时只留未命中部分，缓存桶单独记。
  const usage={input_tokens:100000,cache_read_input_tokens:90000,cache_creation_input_tokens:0};
  const row={usageId:'m1',sessionId:'s',time:at,model:'ecnu-plus',input:claudeUncachedInput('ecnu-plus',usage),cacheRead:90000,cacheWrite:0,output:0,requests:1};
  assert.equal(row.input,10000);
  const rate=ECNU_CREDIT_RATES['ecnu-plus'];
  const expected=(10000*rate.miss+90000*rate.hit)/1e6;
  assert.equal(ecnuQuote(row,'claude').credits,expected);
  // 其它 harness 与请求记录传的是含缓存的总输入，同一个函数不能再加一次。
  assert.equal(ecnuQuote({...row,input:100000}).credits,expected);
  const summary=harnessSummary('claude',[row],{since:at-1,until:at+1},{available:true});
  assert.equal(summary.cost.currency,'credits');
  assert.equal(summary.cost.credits,expected);
  assert.equal(summary.cost.peakCredits,0);
  assert.equal(summary.groups[0].cost.credits,expected);
});

test('Claude calendar reads old databases, daily rollups and versions without a full-year rescan',{skip:!usageReaderInstalled},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'claude-calendar-'));
 const file=path.join(root,'external-history.sqlite');
 const db=new DatabaseSync(file);
 t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:4});});
 const read=usageCalendar(root),since=new Date(2026,0,1).getTime(),bounds={since,until:since+10000};
 db.exec('CREATE TABLE usage(source TEXT,time REAL,data TEXT)');
 const put=db.prepare('INSERT INTO usage VALUES(?,?,?)');
 put.run('claude',since,JSON.stringify({input:2,output:3,cacheRead:5,cacheWrite:7}));
 assert.deepEqual(await read('claude',bounds),[{date:'2026-01-01',total:17}]);
 db.exec('CREATE TABLE usage_source_state(source TEXT PRIMARY KEY,version INTEGER); CREATE TABLE usage_daily(source TEXT,time REAL,data TEXT)');
 db.prepare('INSERT INTO usage_daily VALUES(?,?,?)').run('claude',since,JSON.stringify({input:10}));
 assert.deepEqual(await read('claude',bounds),[{date:'2026-01-01',total:27}]);
 db.exec("INSERT INTO usage_source_state VALUES('claude',1)");
 const saved=await read('claude',bounds);
 assert.strictEqual(await read('claude',bounds),saved);
 put.run('claude',since+1,JSON.stringify({input:5}));
 db.exec('UPDATE usage_source_state SET version=2');
 assert.deepEqual(await read('claude',bounds),[{date:'2026-01-01',total:32}]);
 put.run('claude',since+2,'invalid');
 db.exec('UPDATE usage_source_state SET version=3');
 await assert.rejects(read('claude',bounds),/日历/);
});
