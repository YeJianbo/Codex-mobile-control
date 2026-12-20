import assert from 'node:assert/strict';
import test from 'node:test';

import {deepseekRows,readDeepSeekUsage,harnessSummary} from '../../components/local-console/src/harness-usage.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {protocolFor} from '../../components/local-console/src/request-records.mjs';
import {ExternalUsage} from '../../components/local-console/src/external-usage.mjs';

test('native model summaries merge provider and Gemini effort variants without merging raw records',()=>{
 const time=Date.now(),rows=[
  {time,model:'a/gemini-4-hydrogen-high',provider:'a',sessionId:'s',input:100,cacheRead:60,output:10,requests:1,cost:{usd:1,basis:'provider_reported'}},
  {time,model:'b/gemini-4-hydrogen (Medium)',provider:'b',sessionId:'s',input:200,cacheRead:100,output:20,requests:1,cost:{usd:2,basis:'provider_reported'}},
  {time,model:'gemini-4-argon-high',provider:'a',sessionId:'s',input:40,output:5,requests:1,cost:{usd:1,basis:'provider_reported'}},
 ];
 const result=harnessSummary('opencode',rows,{since:time-1000,until:time+1000},{});
 assert.equal(rows.length,3);assert.equal(result.groups.length,2);assert.equal(result.modelSeries.length,2);
 const hydrogen=result.groups.find(row=>row.model==='gemini-4-hydrogen');assert.equal(hydrogen.input,300);assert.equal(hydrogen.output,30);assert.equal(hydrogen.requests,2);assert.equal(hydrogen.sessions,1);assert.equal(hydrogen.cost.usd,3);
 assert.equal(result.modelSeries.find(row=>row.model==='gemini-4-hydrogen').input,300);
 assert.equal(result.totals.input,340);assert.equal(result.cost.usd,4);
});

test('external token summaries reuse only the current dataset and keep date ranges separate',async()=>{
 const usage=new ExternalUsage();
 let data={rows:[{time:Date.now()-1000,model:'grok-build',input:100,output:10,requests:1,sessionId:'s'}],meteredSessions:1};
 // Grok summaries consume the current snapshot while records refreshes in the background.
 data.checkedAt=Date.now();
 usage.cache.set('grok',data);
 const first=await usage.summary('grok','week');assert.equal(await usage.summary('grok','week'),first);
 assert.notEqual(await usage.summary('grok','year'),first);
 data={...data,rows:[{...data.rows[0],input:200}]};
 usage.cache.set('grok',data);
 const changed=await usage.summary('grok','week');assert.equal(changed.totals.input,200);assert.notEqual(changed,first);
 assert.equal(usage.summaries.size,1,'old datasets are released rather than retained in every range cache');
});

const session=(events=[])=>({type:'session',version:4,createdAt:'2026-11-08T08:00:00.000Z'});
const message=(seq,time,source,extra={})=>({
 type:'assistant/message',seq,time,
 data:{
  turn:1,step:seq-1,
  message:{source},
  usage:{inputTokens:100,outputTokens:20,cacheReadTokens:0,cacheWriteTokens:0},
  ...extra,
 },
});

test('DSH metering refresh reads only changed files while append and correction replace cached totals',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-meter-increment-')),cache=new Map(),at=new Date().toISOString();
 const file=name=>path.join(home,'sessions',name,'session.v4.jsonl');
 const write=(name,input)=>{fs.mkdirSync(path.dirname(file(name)),{recursive:true});fs.writeFileSync(file(name),[session(),message(1,at,{model:'deepseek-v4.1-flash'},{usage:{inputTokens:input,outputTokens:20}})].map(JSON.stringify).join('\n')+'\n');};
 write('a',100);write('b',200);
 const read=fs.createReadStream;let reads=0;
 fs.createReadStream=(target,...args)=>{if(String(target).endsWith('session.v4.jsonl'))reads++;return read(target,...args);};
 try{
  assert.equal((await readDeepSeekUsage(home,{cache})).rows.reduce((n,row)=>n+row.input,0),300);assert.equal(reads,2);
  await readDeepSeekUsage(home,{cache});assert.equal(reads,2,'unchanged files are not parsed again');
  write('a',101);assert.equal((await readDeepSeekUsage(home,{cache})).rows.reduce((n,row)=>n+row.input,0),301);assert.equal(reads,3);
  fs.appendFileSync(file('a'),JSON.stringify(message(2,at,{model:'deepseek-v4.1-flash'}))+'\n');
  assert.equal((await readDeepSeekUsage(home,{cache})).rows.length,3);assert.equal(reads,4);
  fs.rmSync(path.dirname(file('b')),{recursive:true});assert.equal((await readDeepSeekUsage(home,{cache})).rows.length,2);assert.equal(cache.size,1);
 }finally{fs.createReadStream=read;fs.rmSync(home,{recursive:true,force:true});}
});

test('DSH compressed usage keeps metering across frame boundaries and retries a torn tail',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-meter-frames-')),dir=path.join(home,'sessions','fixture'),cache=new Map();
 try{
  fs.mkdirSync(dir,{recursive:true});
  const records=[{...session(),isSeeded:true},message(1,'2026-11-08T08:01:00Z',{model:'old'}),
    {type:'session/end-seed',seq:2,data:{inherited:true}},
    {type:'step/start',seq:3,time:'2026-11-08T08:02:00Z',data:{turn:1,step:3}},
    message(4,'2026-11-08T08:02:01Z',{model:'deepseek-v4.1-flash'},{usage:null,stream:[{type:'text-chunks',time0:'2026-11-08T08:02:00.500Z',text:'汉'.repeat(40000)},{type:'chunk',chunk:{type:'usage',usage:{inputTokens:90,outputTokens:12}}}]}),
    {type:'step/end',seq:5,time:'2026-11-08T08:02:02Z',data:{turn:1,step:3}}];
  const bytes=Buffer.from(records.map(JSON.stringify).join('\n')+'\n');
  const boundary=bytes.indexOf(Buffer.from('汉'))+1;
  const frame=zstdCompressSync(Buffer.from('{}\n'));
  fs.writeFileSync(path.join(dir,'session.v4.jsonl.zstd'),Buffer.concat([zstdCompressSync(bytes.subarray(0,boundary)),zstdCompressSync(bytes.subarray(boundary)),frame.subarray(0,-1)]));
  const result=await readDeepSeekUsage(home,{cache});
  assert.equal(result.coverage.skippedFiles,1);assert.equal(cache.size,0);
  assert.equal(result.rows.length,1);assert.equal(result.rows[0].input,90);
  assert.equal(result.rows[0].durationMs,2000);assert.equal(result.rows[0].firstTextMs,500);
 }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('DSH serves retained usage on restart and refreshes the native log once in the background',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-meter-restore-')),usage=new ExternalUsage(home,{dir:home});
 const row={time:Date.now()-1000,model:'deepseek-v4.1-flash',sessionId:'s',input:90,output:12,requests:1};
 usage.retain('deepseek',[row]);
 let finish,scans=0,started;
 const scanning=new Promise(resolve=>{started=resolve;});
 usage.scanSource=()=>{scans++;started();return new Promise(resolve=>{finish=resolve;});};
 try{
  const [first,second]=await Promise.all([usage.summary('deepseek','year'),usage.summary('deepseek','week')]);
  assert.equal(first.totals.input,90);assert.equal(second.totals.input,90);assert.equal(first.coverage.historyOnly,true);
  const pending=usage.backgroundRefreshes.get('deepseek');
  await scanning;
  assert.equal(scans,1);
  finish({rows:[{...row,input:100}],coverage:{available:true},checkedAt:Date.now()});
  await pending;
  assert.equal((await usage.summary('deepseek','year')).totals.input,100);
 }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('deepseek rows keep the wire API recorded by the harness',()=>{
 const records=[
  session(),
  // One session can switch providers and wire APIs between requests.
  message(1,'2026-11-08T08:01:00.000Z',{model:'deepseek-v4.1-flash',provider:'opencode1',replayState:{response:{kind:'pi-ai',api:'openai-responses'}}}),
  message(2,'2026-11-08T08:02:00.000Z',{model:'deepseek-v4.1-flash',provider:'opencode-go',replayState:{response:{kind:'pi-ai',api:'openai-completions'}}}),
  message(3,'2026-11-08T08:03:00.000Z',{model:'ecnu-max',provider:'ecnu',replayState:{response:{kind:'pi-ai',api:'anthropic-messages'}}}),
  message(4,'2026-11-08T08:04:00.000Z',{model:'ecnu-max',provider:'deepseek-official',replayState:{response:{kind:'deepseek-messages',version:1}}}),
  message(5,'2026-11-08T08:05:00.000Z',{model:'mystery',provider:'custom'}),
 ];
 const {rows}=deepseekRows(records,'session-fixture');
 assert.deepEqual(rows.map(row=>row.api),['openai-responses','openai-completions','anthropic-messages','anthropic-messages',undefined]);
 assert.deepEqual(rows.map(row=>protocolFor({api:row.api,provider:row.provider,source:'deepseek'})),['response','completion','anthropic','anthropic','unknown']);
});

test('scripts split a single step into one row per attempt',()=>{
 const records=[
  session(),
  message(1,'2026-11-08T08:01:00.000Z',{model:'deepseek-v4.1-flash',provider:'opencode1',replayState:{response:{kind:'pi-ai',api:'openai-responses'}}}),
  {type:'llm/retry-started',seq:2,time:'2026-11-08T08:01:10.000Z',data:{turn:1,step:1}},
  message(3,'2026-11-08T08:01:20.000Z',{model:'deepseek-v4.1-flash',provider:'opencode1',replayState:{response:{kind:'pi-ai',api:'openai-responses'}}},{turn:1,step:1}),
 ];
 const {rows}=deepseekRows(records,'session-retry');
 assert.equal(rows.length,2);
 assert.equal(new Set(rows.map(row=>row.usageId)).size,2);
});
