import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {RequestJournal} from '../../components/local-console/src/request-journal.mjs';
import {writeRetentionDays} from '../../components/local-console/src/request-retention.mjs';
import {RequestRecords,protocolFor,requestRecord} from '../../components/local-console/src/request-records.mjs';
import http from 'node:http';
import {WebSocket} from 'ws';
import {attachResponsesWebSocket} from '../../components/local-console/src/responses-websocket.mjs';
import {GEMINI_PRICE_SOURCE,PRICE_DATE,estimateTokenCost,tokenCosts,tokenPrices} from '../../components/local-console/src/token-pricing.mjs';
import {AgyUsage,agyPrice,agyRates} from '../../components/local-console/src/agy-usage.mjs';
import {Analytics} from '../../components/local-console/src/analytics.mjs';

function fixture(t){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'request-records-'));fs.mkdirSync(path.join(directory,'analytics'));
  const now=new Date(2026,9,20,12).getTime();
  const journal=new RequestJournal(directory,path.join(directory,'legacy.jsonl'),now);
  const records=new RequestRecords({directory,usage:{journal:()=>journal},now:()=>now,refresh:async()=>{}});
  t.after(()=>{journal.close();fs.rmSync(directory,{recursive:true,force:true});});return {directory,journal,now,records};
}

test('request pages reuse unchanged indexes and immediately reflect new journal writes',t=>{
 const f=fixture(t);f.journal.record({id:'a',timestampMs:f.now-1000,model:'m',status:200,inputTokens:10,outputTokens:1});
 const first=f.records.read({source:'router'});assert.equal(f.records.read({source:'router'}).rows,first.rows);
 f.journal.record({id:'b',timestampMs:f.now-500,model:'m',status:200,inputTokens:10,outputTokens:2});
 const updated=f.records.read({source:'router'});assert.deepEqual(updated.rows.map(r=>r.id),['router:b','router:a']);
 assert.notEqual(updated.rows,first.rows);
});

test('conversation pages scope native and relay records before pagination and model choices',t=>{
 const f=fixture(t),native=new DatabaseSync(path.join(f.directory,'analytics','external-history.sqlite'));
 try{
  native.exec('CREATE TABLE usage(source TEXT,id TEXT,time INTEGER,data TEXT,PRIMARY KEY(source,id))');
  const put=native.prepare('INSERT INTO usage VALUES(?,?,?,?)');
  const past=new Date(f.now).setFullYear(2025);
  const record=(source,id,time,sessionId,model,api)=>put.run(source,id,time,JSON.stringify({sessionId,time,model,api,input:10,output:1,requests:1}));
  record('pi','recent',f.now-1000,'native-a','request-model','anthropic');
  record('pi','older',past,'native-a','old-model','response');
  record('pi','different',f.now-10,'native-b','other-thread','response');
  record('zcode','same-native-id',f.now-5,'native-a','other-harness','response');
  f.journal.record({id:'relay-a',timestampMs:f.now-2000,model:'relay-model',status:200,sessionId:'pi-thread-a'});
  f.journal.record({id:'relay-b',timestampMs:f.now-2,model:'relay-other',status:200,sessionId:'pi-thread-b'});
  const scope={range:'all',threadId:'pi-thread-a',sessionSource:'pi',nativeSessionId:'native-a',limit:1};
  const retained=f.records.read(scope);
  assert.equal(retained.rangeSummary.requestCount,2);
  assert.deepEqual(retained.modelOptions.map(row=>row.value),['relay-model','request-model']);
  writeRetentionDays(f.directory,400);
  const first=f.records.read(scope);
  assert.deepEqual(first.rows.map(row=>row.id),['pi:recent']);
  assert.deepEqual(first.modelOptions.map(row=>row.value),['old-model','relay-model','request-model']);
  assert.equal(first.rangeSummary.requestCount,3);
  assert.equal(first.rangeSummary.totalTokens,22);
  assert.equal(first.rangeSummary.cachedTokens,null);
  assert.ok(first.rangeSummary.partialFields.includes('totalTokens'));
  const second=f.records.read({...scope,cursor:first.nextCursor});
  assert.deepEqual(second.rows.map(row=>row.id),['router:relay-a']);
  assert.equal(second.rangeSummary,first.rangeSummary);
  const third=f.records.read({...scope,cursor:second.nextCursor});
  assert.deepEqual(third.rows.map(row=>row.id),['pi:older']);
  assert.equal(third.hasMore,false);
  assert.equal(third.rangeSummary,first.rangeSummary);
  assert.equal(f.records.read({...scope,range:'today'}).rangeSummary.totalTokens,11);
  assert.equal(f.records.read({source:'pi',range:'today'}).rangeSummary,undefined);
  assert.deepEqual(f.records.read({...scope,source:'pi',protocol:'response'}).rows.map(row=>row.id),['pi:older']);
  assert.throws(()=>f.records.read({...scope,threadId:'pi-thread-b',cursor:first.nextCursor}),/分页无效/);
  assert.throws(()=>f.records.read({range:'all'}),/筛选无效/);
 }finally{native.close();}
});

test('a relay observation can mark only one native request in the range total',t=>{
 const f=fixture(t),db=new DatabaseSync(path.join(f.directory,'analytics','external-history.sqlite'));
 const sessionId='pi-request-totals';
 try{
  db.exec('CREATE TABLE usage(source TEXT,id TEXT,time INTEGER,data TEXT,PRIMARY KEY(source,id))');
  const put=db.prepare('INSERT INTO usage VALUES(?,?,?,?)');
  for(const [id,time,input,cached] of [['near',f.now-3500,103,40],['exact',f.now-1500,100,50]]){
   put.run('pi',id,time,JSON.stringify({sessionId,time,model:'m',input,cached,output:20,requests:1}));
  }
 }finally{db.close();}
 f.journal.record({id:'one-relay',timestampMs:f.now-2500,sessionId,model:'m',inputTokens:100,cachedTokens:50,outputTokens:20,status:503});
 const {rangeSummary}=f.records.read({range:'today',threadId:sessionId,sessionSource:'pi'});
 assert.equal(rangeSummary.requestCount,2);
 assert.equal(rangeSummary.failedCount,1);
 assert.equal(rangeSummary.totalTokens,243);
 assert.equal(rangeSummary.cacheHitRate,90/203);
});

test('conversation pages read resumed Codex segments and AGY files by exact session',t=>{
 const f=fixture(t),root=path.join(f.directory,'codex-home');fs.mkdirSync(root);
 f.records.home=root;
 const main='01a07e7c-8f28-7a53-9825-0152b461a685',resumed='01a195f5-9a4d-70b3-842c-7745d1e6e69d';
 const state=new DatabaseSync(path.join(root,'state_5.sqlite'));
 state.exec('CREATE TABLE threads(id TEXT,rollout_path TEXT)');
 state.prepare('INSERT INTO threads VALUES(?,?)').run(main,`rollout-2026-10-20T12-00-00-${main}_${resumed}.jsonl`);state.close();
 const activity=new DatabaseSync(path.join(f.directory,'analytics','activity.sqlite'));
 activity.exec('CREATE TABLE events(key TEXT,kind TEXT,time REAL,session TEXT,model TEXT,input INTEGER,output INTEGER)');
 const event=activity.prepare("INSERT INTO events VALUES(?,'token',?,?,?,?,1)");
 for(const [key,session]of [['old',main],['resumed',resumed],['other','different']])event.run(key,f.now-1000,session,key,10);
 activity.close();
 assert.deepEqual(f.records.read({threadId:main,sessionSource:'codex',range:'all'}).rows.map(row=>row.id),['codex:resumed','codex:old']);
 const agy=new AgyUsage(path.join(f.directory,'analytics'),{roots:[]});
 const put=agy.db.prepare('INSERT INTO usage VALUES(?,?,?,?)');
 for(const [idx,file]of ['C:\\app\\native-a.db','C:\\app\\other-native-a.db'].entries()){
  agy.db.prepare('INSERT INTO files VALUES(?,?)').run(file,'f');
  put.run(file,1,f.now-1000+idx,JSON.stringify({time:f.now-1000+idx,messageId:'shared-id',model:'gemini',input:1,cached:0,output:idx+1}));
 }
 const page=f.records.read({threadId:'antigravity-thread-a',nativeSessionId:'native-a',sessionSource:'agy',range:'all'});
 assert.equal(page.rows.length,1);assert.equal(page.rows[0].outputTokens,1);
 agy.close();
});

test('single-source pages cache only the indexes they read and all-source pages still watch every index',t=>{
 const f=fixture(t),activity=new DatabaseSync(path.join(f.directory,'analytics','activity.sqlite')),external=new DatabaseSync(path.join(f.directory,'analytics','external-history.sqlite'));
 const prepare=f.journal.db.prepare.bind(f.journal.db);let journalModelScans=0;
 f.journal.db.prepare=sql=>{if(sql.startsWith('SELECT DISTINCT model FROM requests'))journalModelScans++;return prepare(sql);};
 try{
  activity.exec('CREATE TABLE events(key TEXT,kind TEXT,time REAL,session TEXT,input INTEGER,cached INTEGER,output INTEGER,reasoning INTEGER,model TEXT,effort TEXT,tier TEXT,dim_version INTEGER)');
  const event=activity.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  external.exec('CREATE TABLE usage(source TEXT,id TEXT,time REAL,data TEXT,PRIMARY KEY(source,id))');
  const usage=external.prepare('INSERT INTO usage VALUES(?,?,?,?)');
  usage.run('pi','p1',f.now-1000,JSON.stringify({time:f.now-1000,model:'gpt-6.1-sol',input:10,output:1,requests:1}));
  const first=f.records.read({range:'today',source:'pi'});
  assert.deepEqual(first.rows.map(row=>row.id),['pi:p1']);
  // The Pi page never reads the Codex index; its write must not evict the page.
  event.run('k1','token',f.now-500,'s1',10,0,2,0,'gpt-6.1-sol',null,'fast',3);
  assert.equal(f.records.read({range:'today',source:'pi'}).rows,first.rows);
  usage.run('pi','p2',f.now-2000,JSON.stringify({time:f.now-2000,model:'gpt-6.1-sol',input:10,output:1,requests:1}));
  const updated=f.records.read({range:'today',source:'pi'});
  assert.notEqual(updated.rows,first.rows);
  assert.deepEqual(updated.rows.map(row=>row.id),['pi:p1','pi:p2']);
  const allFirst=f.records.read({range:'today',source:'all'});
  event.run('k2','token',f.now-300,'s2',10,0,3,0,'new-codex-model',null,'fast',3);
  const allUpdated=f.records.read({range:'today',source:'all'});
  assert.notEqual(allUpdated.rows,allFirst.rows);
  assert(allUpdated.rows.some(row=>row.id==='codex:k2'));
  assert(allUpdated.modelOptions.some(option=>option.value==='new-codex-model'));
  assert.equal(journalModelScans,1,'a Codex update must reuse unchanged router model options');
  f.journal.record({id:'new-router',timestampMs:f.now-200,model:'new-router-model',status:200,inputTokens:3,outputTokens:1});
  assert(f.records.read({range:'today',source:'all'}).modelOptions.some(option=>option.value==='new-router-model'));
  assert.equal(journalModelScans,2,'a router update must invalidate its own model options');
 }finally{activity.close();external.close();}
});
test('model choices reuse the same indexed range while paging as the live clock advances',t=>{
 const f=fixture(t);
 for(let i=0;i<3;i++)f.journal.record({id:String(i),timestampMs:f.now-i*1000,model:'m'+i,status:200,inputTokens:10,outputTokens:1});
 const first=f.records.read({source:'router',limit:1});
 f.records.now=()=>f.now+1000;
 const second=f.records.read({source:'router',limit:1,cursor:first.nextCursor});
 assert.equal(second.modelOptions,first.modelOptions,'a changing live end timestamp must not force a new DISTINCT scan for every page');
 assert.equal(f.records.modelOptionCache.size,1);
});

test('Pi summary purpose is filtered before pagination and remains separate from normal requests',t=>{
  const f=fixture(t),native=new DatabaseSync(path.join(f.directory,'analytics','external-history.sqlite'));
  try{
    native.exec('CREATE TABLE usage(source TEXT,id TEXT,time INTEGER,data TEXT)');
    const insert=native.prepare('INSERT INTO usage VALUES(?,?,?,?)');
    for(let i=0;i<8;i++)insert.run('pi',String(i),f.now-i,JSON.stringify({time:f.now-i,model:'m',input:10,output:1,requests:1,purpose:i===5?'compact':i===7?'branch-summary':'normal'}));
    const compact=f.records.read({source:'pi',purpose:'compact',limit:1});
    assert.equal(compact.rows.length,1);assert.equal(compact.rows[0].purpose,'compact');assert.equal(compact.hasMore,false);
    assert.equal(f.records.read({source:'pi',purpose:'branch-summary',limit:1}).rows[0].purpose,'branch-summary');
    let cursor='',normal=[];do{const page=f.records.read({source:'pi',purpose:'normal',limit:2,cursor});normal.push(...page.rows);cursor=page.nextCursor;}while(cursor);
    assert.equal(normal.length,6);assert(normal.every(row=>row.purpose==='normal'));
  }finally{native.close();}
});
test('model options cover the selected range, keep raw values and honor purpose filters',t=>{
  const f=fixture(t);
  for(let i=0;i<40;i++)f.journal.record({id:String(i).padStart(2,'0'),timestampMs:f.now-i*60000,model:i===0?'antigravity::gemini-3.8-flash':i===39?'only-oldest':'gpt-6.1-sol',status:200,inputTokens:10,outputTokens:1});
  f.journal.record({id:'warm',timestampMs:f.now-1000,model:'warmup-only',purpose:'warmup',status:200,inputTokens:1,outputTokens:1});
  const page=f.records.read({range:'today',source:'router',limit:5});
  assert.equal(page.rows.length,5);
  assert(!page.rows.some(row=>row.model==='only-oldest'));
  assert.deepEqual(page.modelOptions.map(option=>option.value).sort(),['antigravity::gemini-3.8-flash','gpt-6.1-sol','only-oldest','warmup-only'].sort());
  assert.equal(page.modelOptions.find(option=>option.value==='antigravity::gemini-3.8-flash').label,'gemini-3.8-flash');
  assert.equal(page.modelOptionsTruncated,false);
  assert(!f.records.read({range:'today',source:'router',purpose:'normal',limit:5}).modelOptions.some(option=>option.value==='warmup-only'));
  assert.deepEqual(f.records.read({range:'today',source:'router',purpose:'warmup',limit:5}).modelOptions.map(option=>option.value),['warmup-only']);
});
test('model options dedupe the same raw model across sources without merging request rows',t=>{
  const f=fixture(t),external=new DatabaseSync(path.join(f.directory,'analytics','external-history.sqlite'));
  try{
    external.exec('CREATE TABLE usage(source TEXT,id TEXT,time REAL,data TEXT,PRIMARY KEY(source,id))');
    external.prepare('INSERT INTO usage VALUES(?,?,?,?)').run('pi','p1',f.now-1000,JSON.stringify({time:f.now-1000,model:'gpt-6.1-sol',input:10,output:1,requests:1,sessionId:'pi-session'}));
    for(let i=0;i<3;i++)f.journal.record({id:'j'+i,timestampMs:f.now-2000-i,model:i===0?'gpt-6.1-sol':'router-only',status:200,inputTokens:10,outputTokens:1,sessionId:'router-session-'+i});
    const page=f.records.read({range:'today',source:'all',limit:20});
    assert.equal(page.modelOptions.filter(option=>option.value==='gpt-6.1-sol').length,1);
    assert(page.rows.some(row=>row.source==='pi'&&row.model==='gpt-6.1-sol'));
    assert(page.rows.some(row=>row.source==='router'&&row.model==='gpt-6.1-sol'));
  }finally{external.close();}
});
test('protocol filters pass through and keep only the selected wire family',t=>{
  const f=fixture(t),external=new DatabaseSync(path.join(f.directory,'analytics','external-history.sqlite'));
  try{
    external.exec('CREATE TABLE usage(source TEXT,id TEXT,time REAL,data TEXT,PRIMARY KEY(source,id))');
    const insert=external.prepare('INSERT INTO usage VALUES(?,?,?,?)');
    [['response','openai-responses'],['anthropic','anthropic-messages'],['completion','chat_completions'],['gemini','gemini']].forEach(([id,api],index)=>
      insert.run('pi',id,f.now-1000-index,JSON.stringify({time:f.now-1000-index,model:'model-'+id,input:10,output:1,requests:1,api})));
    for(const protocol of ['response','anthropic','completion','gemini']){
      const page=f.records.read({range:'today',source:'pi',protocol});
      assert.equal(page.protocol,protocol);
      assert(page.rows.length>0);
      assert(page.rows.every(row=>row.protocol===protocol));
    }
    assert.equal(f.records.read({range:'today',source:'pi',protocol:'all'}).rows.length,4);
    assert.throws(()=>f.records.read({protocol:'invalid'}),/筛选/);
  }finally{external.close();}
});

test('indexed request pages keep identical timestamps, types, filters and missing timing',t=>{
  const f=fixture(t);
  for(let i=0;i<121;i++)f.journal.record({id:String(i).padStart(3,'0'),timestampMs:f.now-1000,model:i%2?'gpt-6.1-sol':'other',purpose:i===120?'warmup':'normal',status:200,inputTokens:100,outputTokens:20,cachedTokens:50,durationMs:i?1000:null});
  const rows=[];let cursor='';do{const page=f.records.read({range:'today',source:'router',cursor,limit:17});rows.push(...page.rows);cursor=page.nextCursor;}while(cursor);
  assert.equal(rows.length,121);assert.equal(new Set(rows.map(row=>row.id)).size,121);
  assert.equal(rows.find(row=>row.id==='router:000').averageTPS,null);
  assert.equal(rows.find(row=>row.id==='router:001').averageTPS,20);
  assert.equal(f.records.read({range:'today',purpose:'warmup'}).rows.length,1);
  assert(f.records.read({range:'today',model:'gpt-6.1-sol'}).rows.every(row=>row.model==='gpt-6.1-sol'));
  assert.throws(()=>f.records.read({cursor:'broken'}),/分页/);
  assert.throws(()=>f.records.read({url:'file:///secret'}),/参数/);
});
test('native and router overlap merges only a unique pair; AGY duplicates do not break pagination',t=>{
  const f=fixture(t),file=path.join(f.directory,'analytics','activity.sqlite'),native=new DatabaseSync(file);
  native.exec('CREATE TABLE events(key TEXT,kind TEXT,time REAL,session TEXT,input INTEGER,cached INTEGER,output INTEGER,reasoning INTEGER,model TEXT,effort TEXT,tier TEXT,dim_version INTEGER)');
  const put=native.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  for(let i=0;i<80;i++){
    put.run('n'+i,'token',f.now-1000-i*10000,'s'+i,100,50,20,0,'gpt-6.1-sol',null,'fast',3);
    f.journal.record({id:'r'+i,timestampMs:f.now-1000-i*10000,sessionId:'s'+i,model:'gpt-6.1-sol',inputTokens:100,cachedTokens:50,outputTokens:20,status:200});
  }
  put.run('only','token',f.now-900000,'single',1,0,1,0,'gpt-6.1-sol',null,'standard',3);native.close();
  const agy=new DatabaseSync(path.join(f.directory,'analytics','agy-usage.sqlite'));
  agy.exec('CREATE TABLE usage(file TEXT,idx INTEGER,time REAL,data TEXT)');
  agy.exec(`CREATE INDEX usage_identity_page ON usage(('agy:'||json_extract(data,'$.model')||':'||COALESCE(NULLIF(json_extract(data,'$.messageId'),''),file||':'||idx)),time DESC,file DESC,idx DESC)`);
  for(let i=0;i<70;i++)for(const copy of ['a','b','c'])agy.prepare('INSERT INTO usage VALUES(?,?,?,?)').run(copy,i,f.now-100-i,JSON.stringify({time:f.now-100-i,model:'gemini-3.8-flash',messageId:'m'+i,input:10,cached:2,cacheWrite:0,output:3}));agy.close();
  let cursor='',collected=[];do{const page=f.records.read({range:'today',cursor,limit:10});collected.push(...page.rows);cursor=page.nextCursor;}while(cursor);
  assert.equal(collected.filter(row=>row.source==='codex').length,81);assert.equal(collected.filter(row=>row.source==='router').length,0);assert.equal(collected.filter(row=>row.source==='agy').length,70);
  assert.equal(f.records.read({range:'today',source:'codex',limit:100}).rows.length,81);
});
test('metering preserves source semantics, small quotes and aggregate records',()=>{
  const row=requestRecord({time:1,model:'claude-sonnet-4-5',input:100,cacheRead:50,cacheWrite:25,output:10,requests:1},{id:'x',source:'claude'});
  assert.equal(row.inputTokens,175);assert.equal(row.totalTokens,185);assert.equal(row.durationMs,null);assert.equal(row.averageTPS,null);assert(row.cost.usd>0);
  assert.equal(requestRecord({requests:8,input:100,output:50},{id:'y',source:'hermes'}).kind,'aggregate');
  assert.equal(requestRecord({cost:{basis:'subscription_included',usd:null}},{id:'z',source:'hermes'}).cost.basis,'subscription_included');
});

test('request diagnostics distinguish native settings, measured stages and aggregate-only history',()=>{
  const row=requestRecord({inputTokens:100,cachedTokens:40,outputTokens:20,durationMs:2000,firstByteMs:80,firstOutputMs:1000,firstTextMs:1500,tier:'priority'},{id:'x',source:'router',router:true});
  assert.equal(row.cacheHitRate,.4);assert.equal(row.firstByteMs,80);assert.equal(row.afterFirstOutputMs,1000);assert.equal(row.averageTPS,10);assert.equal(row.tierBasis,'response');
  assert.equal(requestRecord({tier:'fast',durationMs:1000,input:10,output:5},{source:'codex'}).tierBasis,'native-setting');
  assert.equal(requestRecord({input:10,output:5},{source:'codex'}).tierBasis,'unknown');
  const aggregate=requestRecord({requests:4,durationMs:1000,firstTextMs:100,input:100,output:50},{source:'hermes'});
  assert.equal(aggregate.durationMs,null);assert.equal(aggregate.averageTPS,null);assert.equal(aggregate.firstTextMs,null);
});

test('protocol labels follow the recorded wire API before any per-source default',()=>{
  assert.equal(protocolFor({api:'openai-responses'}),'response');
  assert.equal(protocolFor({api:'codex_responses'}),'response');
  assert.equal(protocolFor({api:'openai-completions'}),'completion');
  assert.equal(protocolFor({api:'chat_completions'}),'completion');
  assert.equal(protocolFor({api:'anthropic-messages'}),'anthropic');
  assert.equal(protocolFor({api:'anthropic_messages'}),'anthropic');
  assert.equal(protocolFor({api:'gemini'}),'gemini');
  assert.equal(protocolFor({resource:'responses/compact'}),'response');
  assert.equal(protocolFor({resource:'anthropic-messages'}),'anthropic');
  assert.equal(protocolFor({endpoint:'https://opencode.ai/zen/go/v1/chat/completions'}),'completion');
  assert.equal(protocolFor({endpoint:'https://api.openai.com/v1/responses'}),'response');
  assert.equal(protocolFor({endpoint:'https://chat.ecnu.edu.cn/open/api/anthropic'}),'anthropic');
  assert.equal(protocolFor({api:'deepseek-messages'}),'anthropic');
  assert.equal(protocolFor({source:'claude'}),'anthropic');
  assert.equal(protocolFor({source:'agy'}),'gemini');
  assert.equal(protocolFor({source:'codex'}),'response');
  assert.equal(protocolFor({source:'hermes'}),'unknown');
  assert.equal(protocolFor({endpoint:'https://opencode.ai/zen/go/v1',source:'hermes'}),'unknown');
  assert.equal(protocolFor({source:'zcode',provider:'zhipu'}),'unknown');
  assert.equal(protocolFor({api:'pi-ai',source:'deepseek'}),'unknown');
  // A harness row keeps the protocol its own session recorded, even if the provider name says otherwise.
  assert.equal(protocolFor({api:'openai-completions',provider:'opencode1',source:'deepseek'}),'completion');
  assert.equal(requestRecord({api:'openai-responses',input:10,output:5},{id:'a',source:'deepseek'}).protocol,'response');
  assert.equal(requestRecord({input:10,output:5},{id:'b',source:'deepseek'}).protocol,'unknown');
  assert.equal(requestRecord({resource:'responses',inputTokens:10,outputTokens:5},{id:'c',source:'router',router:true}).protocol,'response');
});
test('WebSocket forwarding records metering, actual and requested tier and relay source',async t=>{
  const server=http.createServer();let result;
  const finished=new Promise(resolve=>{attachResponsesWebSocket(server,{authorize:()=>200,onFinish:value=>{result=value;resolve();},request:async(body,signal,headers,onRoute)=>{
    onRoute({provider:{id:'relay-test'}});
    return new Response(['data: '+JSON.stringify({type:'response.output_text.delta',delta:'ok'})+'\n\n',
      'data: '+JSON.stringify({type:'response.completed',response:{id:'r',service_tier:'default',output:[],usage:{input_tokens:100,output_tokens:10,input_tokens_details:{cached_tokens:50}}}})+'\n\n'].join(''),{headers:{'content-type':'text/event-stream'}});
  }});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const peer=new WebSocket('ws://127.0.0.1:'+server.address().port+'/v1/responses',{headers:{'session-id':'s'}});
  t.after(async()=>{peer.terminate();await new Promise(resolve=>server.close(resolve));});
  await new Promise((resolve,reject)=>{peer.once('open',resolve);peer.once('error',reject);});
  peer.send(JSON.stringify({type:'response.create',model:'gpt-6.1-sol',service_tier:'priority',reasoning:{effort:'high'},input:[]}));
  await finished;
  assert.equal(result.usage.input_tokens,100);assert.equal(result.tier,'default');assert.equal(result.requestedTier,'priority');assert.equal(result.provider,'relay-test');assert.equal(result.sessionId,'s');assert.equal(result.effort,'high');assert(result.timings.firstTextMs>=0);assert(result.durationMs>0);
});

test('Gemini pricing unifies token-pricing and AGY rates, handles prefixes/efforts/cache semantics, rejects orchestrator/unknown and rolls over at UTC boundaries',t=>{
  const closeTo=(actual,expected)=>assert(Math.abs(actual-expected)<1e-12,`expected ${actual} ~= ${expected}`);
  const nov30='2026-11-30T23:59:59Z',dec01='2026-12-01T00:00:00Z',dec31='2026-12-31T23:59:59Z',jan01='2027-01-01T00:00:00Z';

  assert.equal(PRICE_DATE,'2026-11-13');
  assert.equal(GEMINI_PRICE_SOURCE,'https://aistudio.google.com/docs/pricing');

  // 1. Both token-pricing and AGY share exact rates and UTC boundary transitions, while preserving other models.
  for(const [when,argon,flash38] of [
    [nov30,{input:2,cached:.1,output:10},{input:.75,cached:.075,output:3.75}],
    [dec01,{input:4,cached:.2,output:20},{input:.75,cached:.075,output:3.75}],
    [dec31,{input:4,cached:.2,output:20},{input:.75,cached:.075,output:3.75}],
    [jan01,{input:4,cached:.2,output:20},{input:1.5,cached:.15,output:7.5}],
  ]){
    const tp=tokenPrices(when),ar=agyRates(when);
    assert.deepEqual({input:tp['gemini-4-hydrogen'].input,cached:tp['gemini-4-hydrogen'].cached,output:tp['gemini-4-hydrogen'].output},{input:1.5,cached:.075,output:7.5});
    assert.deepEqual(ar['gemini-4-hydrogen'],{input:1.5,cached:.075,output:7.5});
    assert.deepEqual({input:tp['gemini-4-argon'].input,cached:tp['gemini-4-argon'].cached,output:tp['gemini-4-argon'].output},argon);
    assert.deepEqual(ar['gemini-4-argon'],argon);
    assert.deepEqual({input:tp['gemini-3.8-flash'].input,cached:tp['gemini-3.8-flash'].cached,output:tp['gemini-3.8-flash'].output},flash38);
    assert.deepEqual(ar['gemini-3.8-flash'],flash38);
    assert.equal(tp['gpt-6.1-sol'].input,2);assert.equal(tp['deepseek-v4.1-flash'].output,1.2);
    assert.equal(ar['gemini-3.5-flash'].output,9);assert.equal(ar['claude-opus-4-6'].write,6.25);
  }

  // 2. Prefix/effort normalization, cache-miss vs inclusive input, and reasoning already in output.
  for(const model of ['gemini-4-hydrogen','antigravity::gemini-4-hydrogen','antigravity::gemini-4-hydrogen-high','antigravity::gemini-4-hydrogen-low','gemini-4-hydrogen-xhigh','gemini-4-hydrogen-thinking']){
    const tp=estimateTokenCost({model,input:1_000_000,cached:200_000,output:100_000,reasoning:40_000},'codex',nov30);
    const ag=agyPrice({model,input:800_000,cached:200_000,cacheWrite:0,output:100_000,reasoning:40_000},nov30);
    // 0.8M * 1.50 + 0.2M * 0.075 + 0.1M * 7.50 = 1.2 + 0.015 + 0.75 = 1.965 USD (reasoning not double-counted)
    closeTo(tp.usd,1.965);closeTo(ag.usd,1.965);
    assert.equal(tp.pricingModel,'gemini-4-hydrogen');assert.equal(ag.model,'gemini-4-hydrogen');
  }
  closeTo(agyPrice({model:'model-internal',displayModel:'Gemini 4 Argon (High)',input:800_000,cached:200_000,output:100_000},nov30).usd,2.62);
  closeTo(agyPrice({model:'model-internal',displayModel:'Gemini 4 Argon (High)',input:800_000,cached:200_000,output:100_000},dec01).usd,5.24);
  closeTo(estimateTokenCost({model:'antigravity::gemini-3.8-flash-medium',input:1_000_000,cached:200_000,output:100_000},'api',dec31).usd,0.99);
  closeTo(estimateTokenCost({model:'antigravity::gemini-3.8-flash-medium',input:1_000_000,cached:200_000,output:100_000},'api',jan01).usd,1.98);

  // RequestRecord routes AGY (cache-miss input) and router (inclusive input) to identical USD totals.
  const agyRow=requestRecord({time:Date.parse(nov30),model:'antigravity::gemini-4-argon-high',input:800_000,cached:200_000,cacheWrite:0,output:100_000,reasoning:30_000},{id:'a1',source:'agy',now:Date.parse(nov30)});
  const routerRow=requestRecord({timestampMs:Date.parse(nov30),model:'antigravity::gemini-4-argon-high',inputTokens:1_000_000,cachedTokens:200_000,outputTokens:100_000,status:200},{id:'r1',source:'router',router:true,now:Date.parse(nov30)});
  closeTo(agyRow.cost.usd,2.62);closeTo(routerRow.cost.usd,2.62);

  // 3. Unknown, default, and orchestrator mixed models remain unpriced.
  for(const bad of ['unknown','未知模型','default','antigravity::default','orchestrator','antigravity::orchestrator','orchestrator-gemini-4-hydrogen','gemini-4-unknown']){
    assert.equal(estimateTokenCost({model:bad,input:1000,cached:0,output:100},'api',nov30),null,`${bad} must stay unpriced in token-pricing`);
    assert.equal(agyPrice({model:bad,displayModel:bad,input:1000,cached:0,cacheWrite:0,output:100},nov30),null,`${bad} must stay unpriced in agyPrice`);
    assert.equal(requestRecord({time:Date.parse(nov30),model:bad,input:1000,cached:0,output:100},{id:'u',source:'agy',now:Date.parse(nov30)}).cost,null);
    assert.equal(requestRecord({timestampMs:Date.parse(nov30),model:bad,inputTokens:1000,cachedTokens:0,outputTokens:100,status:200},{id:'ur',source:'router',router:true,now:Date.parse(nov30)}).cost,null);
  }
  assert.equal(agyPrice({model:'gemini-4-hydrogen',displayModel:'Orchestrator (Gemini 4 Hydrogen)',input:1000,cached:0,cacheWrite:0,output:100},nov30),null);

  // 4. Public rates output and summary/page caches invalidate immediately at UTC rollover even within the same local calendar day.
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pricing-rollover-'));
  let nowMs=Date.parse('2026-11-30T23:59:59Z');
  const agy=new AgyUsage(path.join(dir,'agy'),{roots:[],now:()=>nowMs});
  const analytics=new Analytics(dir,path.join(dir,'analytics'),{now:()=>nowMs});
  const journal=new RequestJournal(dir,path.join(dir,'legacy.jsonl'),nowMs);
  const records=new RequestRecords({directory:dir,usage:{journal:()=>journal},now:()=>nowMs,refresh:async()=>{}});
  t.after(()=>{agy.close();analytics.close();journal.close();fs.rmSync(dir,{recursive:true,force:true});});

  agy.db.prepare('INSERT INTO usage VALUES(?,?,?,?)').run('c.db',0,nowMs-1000,JSON.stringify({time:nowMs-1000,model:'antigravity::gemini-4-argon-high',messageId:'m1',input:800_000,cached:200_000,cacheWrite:0,output:100_000,reasoning:20_000}));
  analytics.db.prepare('INSERT INTO events(key,kind,time,session,input,cached,output,reasoning,model,tier,effort,dim_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('k1','token',nowMs-1000,'s1',1_000_000,200_000,100_000,20_000,'antigravity::gemini-4-argon-high','standard','high',3);
  journal.record({id:'j1',timestampMs:nowMs-1000,model:'antigravity::gemini-4-argon-high',status:200,inputTokens:1_000_000,cachedTokens:200_000,outputTokens:100_000});

  const beforeAgy=agy.readSummary('week');
  const beforeAnalytics=analytics.summary('week',{view:'tokens',pricing:'codex'});
  const beforeRec=records.read({range:'week',source:'router'});
  assert.equal(beforeAgy.date,'2026-11-13');
  assert.equal(beforeAgy.sources[0],'https://aistudio.google.com/docs/pricing');
  assert.equal(beforeAgy.rates['gemini-4-argon'].input,2);
  assert.equal(beforeAnalytics.tokens.cost.rates.find(r=>r.model==='gemini-4-argon').input,2);
  closeTo(beforeAgy.totals.usd,2.62);
  closeTo(beforeAnalytics.tokens.cost.usd,2.62);
  closeTo(beforeRec.rows[0].cost.usd,2.62);

  // Advance 2 seconds across 2026-12-01T00:00:00Z (same local morning in UTC+8): caches must not return stale November rates.
  nowMs=Date.parse('2026-12-01T00:00:01Z');
  const afterAgy=agy.readSummary('week');
  const afterAnalytics=analytics.summary('week',{view:'tokens',pricing:'codex'});
  const afterRec=records.read({range:'week',source:'router'});
  assert.equal(afterAgy.rates['gemini-4-argon'].input,4);
  assert.equal(afterAnalytics.tokens.cost.rates.find(r=>r.model==='gemini-4-argon').input,4);
  closeTo(afterAgy.totals.usd,5.24);
  closeTo(afterAnalytics.tokens.cost.usd,5.24);
  closeTo(afterRec.rows[0].cost.usd,5.24);

  // Also verify tokenCosts rates match the second boundary (2027-01-01 UTC).
  const janCosts=tokenCosts(analytics.db,"kind='token'",[],'api',jan01);
  assert.equal(janCosts.rates.find(r=>r.model==='gemini-3.8-flash').input,1.5);
  assert.equal(janCosts.rates.find(r=>r.model==='gemini-3.8-flash').output,7.5);
});
