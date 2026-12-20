import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {QuotaOverview,quotaWindow,agyOverviewWindows} from '../../components/local-console/src/quota-overview.mjs';
import {ecnuWindowEstimate,ecnuCreditsFor} from '../../components/local-console/src/ecnu-pricing.mjs';
import {quotaWindows,normalizeEcnuQuota} from '../../components/local-console/src/ecnu-quota.mjs';

test('AGY shared pools combine model aliases while independent or legacy quotas remain separate',()=>{
 const shared={poolId:'gemini-5h',group:'Gemini Models',description:'Shared Gemini pool',window:'5h',remainingPercent:80,resetsAt:'2026-10-27T04:00:00Z'};
 const rows=agyOverviewWindows([{...shared,name:'Gemini Flash'},{...shared,name:'Gemini Pro'},
  {...shared,poolId:'gemini-weekly',window:'weekly'},
  {...shared,poolId:'gemini-argon-wtu-weekly',group:'Gemini 4 Argon',description:'Argon weekly quota',window:'weekly'},
  {...shared,poolId:'gemini-future-daily',group:'Gemini Future',description:'Future pool',window:'daily'},
  {name:'Legacy A',remainingPercent:100},{name:'Legacy B',remainingPercent:100}]);
 assert.equal(rows.length,6);assert.equal(rows[0].name,'Gemini · 5h');assert.equal(rows[0].group,'Gemini Models');assert.equal(rows[0].description,'Shared Gemini pool');
 assert.equal(rows[1].name,'Gemini · 7d');assert.equal(rows[2].poolId,'gemini-argon-wtu-weekly');assert.equal(rows[2].group,'Gemini 4 Argon');
 assert.equal(rows[3].poolId,'gemini-future-daily');assert.equal(rows[3].group,'Gemini Future');assert.equal(rows[3].description,'Future pool');
 assert.equal(agyOverviewWindows([shared,{...shared,remainingPercent:70}]).length,2);
});

test('AGY overview keeps an independent Argon pool and hides old per-model caches from current balances',async()=>{
 const windows=[
  {name:'Gemini',group:'Gemini Models',poolId:'gemini-5h',window:'5h',remainingPercent:90},
  {name:'Gemini',group:'Gemini Models',poolId:'gemini-weekly',window:'weekly',remainingPercent:80},
  {name:'Argon',group:'Gemini 4 Argon',poolId:'gemini-argon-wtu-weekly',window:'weekly',remainingPercent:60},
 ];
 const state={items:[{id:'legacy',email:'saved@example.test',active:false}],current:{configured:true,quotaAccountId:'current'}};
 const points=[
  {accountId:'current',at:'2026-11-13T05:08:00Z',windows},
  {accountId:'legacy',source:'tools-cache',at:'2026-10-12T10:00:00Z',windows:Array.from({length:20},()=>({name:'Gemini 3.5 Flash Lite',remainingPercent:100,resetsAt:'2026-10-12T15:00:00Z'}))},
 ];
 const service=fixture({agy:{list:async()=>state,history:()=>({points})}});
 const rows=(await service.read('agy')).sources[0].accounts;
 assert.deepEqual(rows.find(row=>row.active).windows.map(w=>w.poolId),windows.map(w=>w.poolId));
 const old=rows.find(row=>row.id==='legacy');assert.equal(old.stale,true);assert.equal(old.windows.length,0);assert.match(old.reason,/旧版逐模型/);
 assert.equal(points[1].windows.length,20,'raw historical evidence is preserved');
});

test('AGY expired provider snapshots are marked stale until refreshed',async()=>{
 const point={accountId:'google:user-a',at:'2026-11-12T00:00:00Z',windows:[{name:'Gemini',poolId:'gemini-5h',window:'5h',remainingPercent:100,resetsAt:'2026-11-12T05:00:00Z'}]};
 const service=fixture({now:()=>Date.parse('2026-11-13T05:00:00Z'),agy:{list:async()=>({items:[],current:{configured:true,quotaAccountId:point.accountId}}),history:()=>({points:[point]})}});
 const row=(await service.read('agy')).sources[0].accounts[0];assert.equal(row.stale,true);assert.match(row.reason,/过期/);
});

test('a missing AGY CLI login and an unknown reset time do not mark desktop quota stale',async()=>{
 const now=Date.parse('2026-12-03T00:00:00Z');
 const windows=[{name:'Gemini',poolId:'gemini-5h',window:'5h',remainingPercent:80,resetsAt:'2026-12-03T03:00:00Z'},
  {name:'Claude / GPT',poolId:'3p-5h',window:'5h',remainingPercent:0,resetsAt:'1970-01-01T00:00:00Z'}];
 const service=fixture({now:()=>now,refreshAgy:async()=>({cli:'CLI 尚未登录'}),agy:{
  list:async()=>({items:[],current:{configured:false,error:'CLI 尚未登录'},desktop:{configured:true,quotaAccountId:'desktop'}}),
  history:()=>({points:[{accountId:'desktop',at:new Date(now).toISOString(),windows}]}),
 }});
 service.refresh('agy');await new Promise(resolve=>setImmediate(resolve));
 const source=(await service.read('agy')).sources[0];
 assert.equal(source.error,null);assert.equal(source.targetErrors.cli,'CLI 尚未登录');
 const desktop=source.accounts[0];assert.deepEqual(desktop.targets,['desktop']);
 assert.equal(desktop.stale,false);assert.equal(desktop.reason,null);
 assert.equal(desktop.windows.find(row=>row.poolId==='3p-5h').resetsAt,null);
});

function fixture(overrides={}){
  return new QuotaOverview({store:{accounts:()=>({hasLogin:true,email:'current@example.test',items:[],liveUsage:{at:'2026-10-25T00:00:00Z',primary:{used_percent:35,reset_at:1792893600},secondary:null}})},
    usage:{refresh:async()=>{}},agy:{list:async()=>({items:[],current:{configured:true,quotaAccountId:'google:user-a',email:'a@example.test'}}),history:()=>({points:[]})},
    claude:{list:async()=>({items:[],current:{configured:false},currentAccountId:null}),history:()=>[],refresh:async()=>({sample:{status:'ok'}})},refreshAgy:async()=>{},...overrides});
}

test('Pi quota sources follow configured endpoints and deduplicate shared account pools',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'harness-quotas-'));
  const previous=process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR=path.join(home,'.pi','agent');
  try{
    fs.mkdirSync(process.env.PI_CODING_AGENT_DIR,{recursive:true});
    fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR,'models.json'),JSON.stringify({providers:{
      school:{baseUrl:'https://chat.ecnu.edu.cn/open/api/v1',apiKey:'secret'},
      alias:{baseUrl:'https://chat.ecnu.edu.cn/open/api/anthropic'},
      go:{baseUrl:'https://opencode.ai/zen/go/v1'},
      spoof:{baseUrl:'https://ecnu.edu.cn.evil.test/v1'},
    }}));
    const service=fixture({home,ecnu:{accounts:async()=>[{id:'school',windows:[]}]},opencode:{accounts:async()=>[{id:'go',windows:[]}]}});
    const result=await service.forHarness('pi');
    assert.deepEqual(result.sources.map(row=>row.source),['ecnu','opencode']);
    assert.equal(JSON.stringify(result).includes('secret'),false);
    assert.equal(result.sources[0].accounts.length,1);
    await assert.rejects(()=>service.forHarness('unknown'),/执行器/);
  }finally{
    if(previous===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=previous;
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('quota projection preserves missing windows and exposes only account metadata',async()=>{
  const service=fixture(),result=await service.read('codex'),row=result.sources[0].accounts[0];
  assert.equal(row.active,true);assert.equal(row.windows.length,1);assert.equal(row.windows[0].name,'5h');assert.equal(row.windows[0].remainingPercent,65);
  assert.equal(quotaWindow({used_percent:120},'7d'),null);
  assert.equal(quotaWindow({remainingPercent:0},'7d').remainingPercent,0);
  assert(!JSON.stringify(result).includes('access_token'));
  assert.equal((await service.read('grok')).sources[0].supported,false);
});

test('AGY never attaches unowned or another login history to the current account',async()=>{
  const service=fixture({agy:{list:async()=>({items:[],current:{configured:true,quotaAccountId:'google:user-a',email:'a@example.test'}}),history:()=>({points:[
    {accountId:null,at:'2026-10-25T00:00:00Z',windows:[{name:'old',remainingPercent:90}]},
    {accountId:'google:user-b',at:'2026-10-25T00:00:01Z',windows:[{name:'other',remainingPercent:80}]},
    {accountId:'google:user-a',at:'2026-10-25T00:00:02Z',windows:[{name:'current',poolId:'gemini-5h',window:'5h',remainingPercent:70}]},
  ]})}});
  const rows=(await service.read('agy')).sources[0].accounts;
  assert.equal(rows.find(row=>row.active).windows[0].remainingPercent,70);
  assert.equal(rows.find(row=>row.id==='unassigned').windows.length,0);
  assert.equal(rows.find(row=>row.id==='unassigned').stale,true);
  assert(!JSON.stringify(rows).includes('other'));
});

test('AGY overview exposes a local model-pool estimate after matching samples',async()=>{
  const start=Date.parse('2026-10-25T00:00:00Z'),reset='2026-10-26T00:00:00.000Z';
  const point=(minutes,remainingPercent)=>({accountId:'google:user-a',source:'cli-live',at:new Date(start+minutes*60000).toISOString(),windows:[{name:'Gemini',group:'Gemini Models',poolId:'gemini',window:'weekly',remainingPercent,resetsAt:reset}]});
  const usage={time:start+60000,model:'gemini-3.8-flash',displayModel:'Gemini 3.8 Flash',input:1000,output:100,cached:0,cacheWrite:0,messageId:'1'};
  const service=fixture({now:()=>start+12*60000,agy:{list:async()=>({items:[],current:{configured:true,quotaAccountId:'google:user-a'}}),history:()=>({points:[point(0,80),point(10,75)]})},
    agyUsage:()=>({refresh(){},db:{prepare:()=>({all:()=>[{data:JSON.stringify(usage)}]})}})});
  const row=(await service.read('agy')).sources[0].accounts[0].windows[0];
  assert.equal(row.estimate.state,'estimated');assert.equal(row.estimate.tokens,22000);assert(row.estimate.usd>0);
  // 剩余容量按最新样本的剩余百分比折算；单价与样本口径一并输出。
  assert.equal(row.estimate.remainingTokens,16500);
  assert.equal(row.estimate.sampleTokens,1100);
  assert.equal(row.estimate.requests,1);
  assert.equal(row.estimate.intervals,1);
  assert(row.estimate.usdPerMillion>0);
  assert.equal(row.estimate.partial,false);
});

test('Claude overview uses each account history instead of the account selected on another page',async()=>{
  const service=fixture({claude:{list:async()=>({items:[{id:'saved',name:'Saved',active:false}],current:{name:'Native',configured:true},currentAccountId:'native-owner',selectedId:'saved'}),history:()=>[
    {accountId:'saved',at:'2026-10-25T00:00:00Z',status:'ok',windows:[{name:'7d',remainingPercent:10}]},
    {accountId:'native-owner',at:'2026-10-25T00:00:00Z',status:'ok',windows:[{name:'5h',remainingPercent:60}]},
    {accountId:'native-owner',at:'2026-10-25T00:01:00Z',status:'unavailable',reason:'rate limited',windows:[]},
  ]}});
  const rows=(await service.read('claude')).sources[0].accounts,current=rows.find(row=>row.active);
  assert.equal(current.windows[0].remainingPercent,60);assert.equal(current.stale,true);assert.equal(current.reason,'rate limited');
  assert.equal(rows.find(row=>row.id==='saved').windows[0].remainingPercent,10);
});

test('refresh jobs deduplicate; source polling shares native credential reads without refreshing again',async()=>{
  let finish,refreshes=0,reads=0;
  const waiting=new Promise(resolve=>{finish=resolve;});
  const service=fixture({refreshAgy:()=>{refreshes++;return waiting;},agy:{list:async()=>{reads++;return {items:[],current:{configured:false}};},history:()=>({points:[]})}});
  service.refresh('agy');service.refresh('agy');await new Promise(resolve=>setImmediate(resolve));
  const results=await Promise.all([service.read('agy'),service.read('agy'),service.read('codex')]);
  assert.equal(refreshes,1);assert.equal(reads,1);assert.equal(results[0].sources[0].refreshing,true);assert.equal(results[2].sources[0].accounts.length,1);
  finish();await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await service.read('agy')).sources[0].refreshing,false);assert.equal(reads,2);assert.equal(refreshes,1);
  assert.throws(()=>service.refresh('grok'),/不支持/);
});

test('AGY refresh failure marks the last successful sample and a later success clears it',async()=>{
  let fail=true;
  const point={accountId:'google:user-a',at:'2026-10-25T00:00:00Z',windows:[{name:'Gemini',poolId:'gemini-weekly',window:'weekly',remainingPercent:70}]};
  const service=fixture({refreshAgy:async()=>{if(fail)throw Error('quota unavailable');},agy:{
    list:async()=>({items:[],current:{configured:true,quotaAccountId:point.accountId}}),history:()=>({points:[point]}),
  }});
  service.refresh('agy');await new Promise(resolve=>setImmediate(resolve));
  const row=(await service.read('agy')).sources[0].accounts[0];
  assert.equal(row.stale,true);assert.equal(row.reason,'quota unavailable');assert.equal(Date.parse(row.updatedAt),Date.parse(point.at));assert.equal(row.windows[0].remainingPercent,70);
  fail=false;service.refresh('agy');await new Promise(resolve=>setImmediate(resolve));
  const recovered=(await service.read('agy')).sources[0].accounts[0];
  assert.equal(recovered.stale,false);assert.equal(recovered.reason,null);
});

test('source catalog exposes refresh capabilities without reading accounts or querying providers',()=>{
  const service=fixture({store:{accounts:()=>{throw Error('must not read credentials');}}});
  const sources=service.catalog().sources;
  assert.equal(sources.find(source=>source.source==='codex').supported,true);
  assert.equal(sources.find(source=>source.source==='grok').refreshable,false);
  service.refreshers.grok=async()=>{};
  assert.equal(service.catalog().sources.find(source=>source.source==='grok').supported,true);
});

test('expired quota snapshots return immediately while a single native read updates them',async()=>{
  let now=0,reads=0,finish;
  const service=fixture({now:()=>now});
  service.accounts=async()=>{reads++;if(reads===1)return [{id:'first'}];return new Promise(resolve=>{finish=resolve;});};
  assert.equal((await service.snapshot('agy'))[0].id,'first');
  now=16000;
  assert.equal((await service.snapshot('agy'))[0].id,'first');
  assert.equal((await service.snapshot('agy'))[0].id,'first');
  assert.equal(reads,2);
  finish([{id:'updated'}]);await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await service.snapshot('agy'))[0].id,'updated');
});

test('manual refresh keeps the previous window until the replacement is ready',async()=>{
  let balance=63,finish;
  const service=fixture({refreshAgy:()=>new Promise(resolve=>{finish=resolve;})});
  service.accounts=async()=>[{id:'agy-a',updatedAt:'2026-12-05T00:00:00Z',windows:[{remainingPercent:balance}]}];
  await service.read('agy');
  service.refresh('agy');
  const pending=(await service.read('agy')).sources[0];
  assert.equal(pending.refreshing,true);
  assert.equal(pending.accounts[0].stale,true);
  assert.equal(pending.accounts[0].windows[0].remainingPercent,63);
  assert.equal(pending.accounts[0].updatedAt,'2026-12-05T00:00:00Z');
  balance=41;finish();await new Promise(resolve=>setImmediate(resolve));
  const complete=(await service.read('agy')).sources[0];
  assert.equal(complete.refreshing,false);
  assert.equal(complete.accounts[0].windows[0].remainingPercent,41);
  assert.notEqual(complete.accounts[0].stale,true);
});

test('a cold slow source returns a pending row without blocking other balances or restarting its read',async()=>{
  let finish,reads=0;
  const service=fixture({readTimeoutMs:10});
  service.accounts=async source=>source==='agy'?(reads++,new Promise(resolve=>{finish=resolve;})):[{id:source,windows:[{remainingPercent:85}]}];
  const result=await service.read('all');
  const agy=result.sources.find(row=>row.source==='agy');
  assert.equal(agy.refreshing,true);
  assert.equal(agy.error,null);
  assert.equal(result.sources.find(row=>row.source==='codex').accounts[0].windows[0].remainingPercent,85);
  assert.equal((await service.read('agy')).sources[0].refreshing,true);
  assert.equal(reads,1);
  finish([{id:'agy-a',windows:[{remainingPercent:37}]}]);
  await new Promise(resolve=>setImmediate(resolve));
  const ready=(await service.read('agy')).sources[0];
  assert.equal(ready.refreshing,false);
  assert.equal(ready.accounts[0].windows[0].remainingPercent,37);
});

test('background account read failures preserve the last quota and retry after backoff',async()=>{
  let now=0,reads=0;
  const service=fixture({now:()=>now});
  service.accounts=async()=>{if(++reads===2)throw Error('credential unavailable');return [{id:'account',windows:[{remainingPercent:70}]}];};
  await service.snapshot('agy');now=16000;
  await service.snapshot('agy');await new Promise(resolve=>setImmediate(resolve));
  const stale=(await service.snapshot('agy'))[0];assert.equal(stale.stale,true);assert.equal(stale.windows[0].remainingPercent,70);assert.equal(reads,2);
  now=22000;await service.snapshot('agy');await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await service.snapshot('agy'))[0].stale,undefined);assert.equal(reads,3);
});

// 学校按 credits 计费，窗口内挪多少只能取决于索引保留了多少调用。
// 2026-11-13 10:00 北京是周五（峰时），2026-11-14 20:00 是周六（谷时）。
const PEAK_AT=Date.parse('2026-11-13T10:00:00+08:00'),OFF_PEAK_AT=Date.parse('2026-11-14T20:00:00+08:00');
const WINDOW_SINCE=Date.parse('2026-11-08T04:00:00Z'),WINDOW_UNTIL=Date.parse('2026-11-15T04:00:00Z');
const round=value=>Math.round(value*100)/100;
const ecnuRow=(source,time,model,usage)=>({source,time,model,input:0,cacheRead:0,cacheWrite:0,output:0,partialUsage:false,...usage});
const retainedCalls=[
  // ZCode 存的是含缓存的总输入；缓存命中只扣未命中价的十分之一。
  ecnuRow('zcode',OFF_PEAK_AT,'ecnu-max',{input:1e6,cacheRead:1e5}),
  ecnuRow('zcode',PEAK_AT,'ecnu-max',{output:1e4}),
  ecnuRow('pi',OFF_PEAK_AT,'ecnu-plus',{input:1e6,output:1000}),
  // Claude Code 会话把未命中输入单独记，缓存桶在旁边。
  ecnuRow('claude',OFF_PEAK_AT,'ecnu-plus',{input:1e4,cacheRead:9e4}),
  ecnuRow('deepseek',OFF_PEAK_AT,'ecnu-max',{input:2e5,cacheRead:1e5}),
  ecnuRow('opencode',OFF_PEAK_AT,'ecnu-plus',{input:5e4}),
  // Auto-academic agent：reader 存总输入。
  ecnuRow('research',OFF_PEAK_AT,'ecnu-plus',{input:2e5,cacheRead:1e5}),
  // Hermes 存的也是含缓存的总输入。
  ecnuRow('hermes',OFF_PEAK_AT,'ecnu-plus',{input:2e5,cacheRead:1e5}),
];
// Codex 经本机中转打 ECNU，落在 analytics 的 events 里，模型名带 relay 前缀。
const relayCalls=[{time:OFF_PEAK_AT,model:'aimami_relay_0d1ff62750::ecnu-plus',input:5e4,cached:4e4,output:1000}];
function ecnuHistory(home,rows,{events=[]}={}){
  const dir=path.join(home,'codexmate','local-console','analytics');
  fs.mkdirSync(dir,{recursive:true});
  const db=new DatabaseSync(path.join(dir,'external-history.sqlite'));
  try{
    db.exec("CREATE TABLE usage(source TEXT,id TEXT,time REAL,data TEXT,PRIMARY KEY(source,id));CREATE TABLE usage_source_state(source TEXT PRIMARY KEY,version INTEGER NOT NULL,at INTEGER);");
    const put=db.prepare('INSERT OR REPLACE INTO usage VALUES(?,?,?,?)'),mark=db.prepare('INSERT OR REPLACE INTO usage_source_state VALUES(?,1,?)');
    let index=0;
    for(const row of rows){put.run(row.source,String(++index),row.time,JSON.stringify(row));mark.run(row.source,Date.now());}
  }finally{db.close();}
  const activity=new DatabaseSync(path.join(dir,'activity.sqlite'));
  try{
    activity.exec("CREATE TABLE events(key TEXT PRIMARY KEY,kind TEXT,time INTEGER,session TEXT,input INTEGER DEFAULT 0,cached INTEGER DEFAULT 0,output INTEGER DEFAULT 0,reasoning INTEGER DEFAULT 0,tool TEXT,category TEXT,model TEXT);");
    const put=activity.prepare('INSERT OR REPLACE INTO events(key,kind,time,input,cached,output,model) VALUES(?,?,?,?,?,?,?)');
    let index=0;
    for(const row of events)put.run('token:'+(++index),'token',row.time,row.input||0,row.cached||0,row.output||0,row.model);
  }finally{activity.close();}
}
async function withHistory(rows,body,options){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'ecnu-window-'));
  try{ecnuHistory(home,rows,options);return await body(home);}finally{fs.rmSync(home,{recursive:true,force:true});}
}

test('ECNU window estimate prices every retained harness inside the school window',async()=>{
  await withHistory(retainedCalls,home=>{
    const estimate=ecnuWindowEstimate(home,WINDOW_SINCE,{until:WINDOW_UNTIL});
    // zcode 273 + 24(峰), pi 80.32, claude 1.52, deepseek 33, opencode 4, research 8.8, hermes 8.8
    assert.equal(round(estimate.credits),433.44);
    assert.equal(round(estimate.peakCredits),24);
    assert.equal(round(estimate.offPeakCredits),409.44);
    assert.equal(estimate.requests,8);
    assert.equal(estimate.peakRequests,1);
    assert.equal(estimate.offPeakRequests,7);
    assert.equal(estimate.partial,false);
    assert.deepEqual(estimate.missingSources,[]);
    // 三情景重报价：同一批已计价样本只改计价时段，模型/缓存/IO 构成不变。
    // 仅 zcode 峰时一行带 2 倍价，基础成本 = 433.44 - 24 + 12。
    assert.equal(round(estimate.scenarioOffPeakCredits),421.44);
    assert.equal(round(estimate.scenarioPeakCredits),842.88);
    assert.deepEqual(Object.keys(estimate.sources).sort(),['claude','deepseek','hermes','opencode','pi','research','zcode']);
    // research 已纳入：8.8 credits
    assert.equal(round(estimate.sources.research.credits),8.8);
    // 缓存计入输入后 claude 这一行仍是 1.52；按「input 已含缓存」读只会得到 0.08。
    assert.equal(round(estimate.sources.claude.credits),1.52);
    // 样本 Token = 总输入（含缓存）+ 输出；峰谷各自成段。
    assert.equal(estimate.sampleTokens,2761000);
    assert.equal(estimate.peakTokens,10000);
    assert.equal(estimate.offPeakTokens,2751000);
    assert.equal(estimate.inputTokens,2750000);
    assert.equal(estimate.cacheTokens,490000);
    assert.equal(estimate.outputTokens,11000);
    assert.deepEqual(estimate.models['ecnu-max'],{tokens:1210000,requests:3,credits:330});
    const plus=estimate.models['ecnu-plus'];
    assert.deepEqual({...plus,credits:round(plus.credits)},{tokens:1551000,requests:5,credits:103.44});
  });
});

test('ECNU window estimate prices Codex calls relayed to the school',async()=>{
  await withHistory(retainedCalls,home=>{
    const estimate=ecnuWindowEstimate(home,WINDOW_SINCE,{until:WINDOW_UNTIL});
    // zcode 297(含峰 24), pi 80.32, claude 1.52, deepseek 33, opencode 4, research 8.8, hermes 8.8, codex 1.44
    assert.equal(round(estimate.credits),434.88);
    assert.equal(round(estimate.peakCredits),24);
    assert.equal(round(estimate.offPeakCredits),410.88);
    assert.equal(estimate.requests,9);
    assert.equal(estimate.partial,false);
    assert.deepEqual(estimate.missingSources,[]);
    assert.deepEqual(Object.keys(estimate.sources).sort(),['claude','codex','deepseek','hermes','opencode','pi','research','zcode']);
    assert.equal(round(estimate.sources.codex.credits),1.44);
    assert.equal(estimate.sampleTokens,2812000);
  },{events:relayCalls});
});

test('ECNU window estimate ignores calls outside the window and other harness usage',async()=>{
  await withHistory([...retainedCalls,
    ecnuRow('zcode',WINDOW_SINCE-86400000,'ecnu-max',{input:1e6}),
    ecnuRow('zcode',WINDOW_UNTIL+60000,'ecnu-max',{input:1e6}),
    ecnuRow('grok',OFF_PEAK_AT,'ecnu-plus',{input:1e6}),
    ecnuRow('deepseek',OFF_PEAK_AT,'deepseek-v4-pro',{input:1e6}),
  ],home=>{
    const estimate=ecnuWindowEstimate(home,WINDOW_SINCE,{until:WINDOW_UNTIL});
    assert.equal(estimate.requests,9);
    assert.equal(round(estimate.credits),434.88);
  },{events:[...relayCalls,{time:WINDOW_UNTIL+60000,model:'aimami_relay_0d1ff62750::ecnu-max',input:1e6,cached:0,output:0}]});
});

test('ECNU window estimate keeps an unready index unknown and a thin index partial',async()=>{
  assert.equal(ecnuWindowEstimate(path.join(os.tmpdir(),'ecnu-missing-'+Date.now()),WINDOW_SINCE,{until:WINDOW_UNTIL}),null);
  await withHistory(retainedCalls.filter(row=>row.source==='zcode'),home=>{
    const partial=ecnuWindowEstimate(home,WINDOW_SINCE,{until:WINDOW_UNTIL});
    assert.equal(partial.partial,true);
    assert.deepEqual(partial.missingSources,['pi','deepseek','claude','opencode','research','hermes']);
    assert.equal(round(partial.credits),297);
  });
  // 没有公开价目表的 ECNU 模型留作未计价，不按 0 计入。
  await withHistory([...retainedCalls,ecnuRow('opencode',OFF_PEAK_AT,'ecnu-turbo',{input:1e6})],home=>{
    const estimate=ecnuWindowEstimate(home,WINDOW_SINCE,{until:WINDOW_UNTIL});
    assert.equal(estimate.partial,true);
    assert.equal(estimate.unpriced,1);
    assert.equal(estimate.requests,9);
  },{events:relayCalls});
  await withHistory(retainedCalls,home=>assert.equal(ecnuWindowEstimate(home,WINDOW_UNTIL,{until:WINDOW_SINCE}),null));
});

test('ECNU sample tokens count input plus output once, never reasoning twice',async()=>{
  await withHistory([ecnuRow('zcode',OFF_PEAK_AT,'ecnu-plus',{input:1000,output:500,reasoning:99999})],home=>{
    const estimate=ecnuWindowEstimate(home,WINDOW_SINCE,{until:WINDOW_UNTIL});
    assert.equal(estimate.requests,1);
    // 1000*80/1e6 + 500*320/1e6 = 0.24 credits；Token 只算输入+输出。
    assert.equal(round(estimate.credits),0.24);
    assert.equal(estimate.sampleTokens,1500);
    assert.equal(estimate.inputTokens,1000);
    assert.equal(estimate.outputTokens,500);
    assert.equal(estimate.cacheTokens,0);
  });
});

test('ECNU scenario re-pricing keeps the timestamp and only moves the billing window',()=>{
  // 同一行同一时间戳：情景只覆盖峰谷倍率，不伪造时间。
  const row={time:PEAK_AT,model:'ecnu-plus',input:1e6,cacheRead:0,cacheWrite:0,output:0,partialUsage:false};
  const actual=ecnuCreditsFor(row),offPeak=ecnuCreditsFor(row,'off_peak'),peak=ecnuCreditsFor(row,'peak');
  assert.equal(actual.peak,true);assert.equal(round(actual.credits),160);
  assert.equal(offPeak.peak,false);assert.equal(round(offPeak.credits),80);
  assert.equal(peak.peak,true);assert.equal(round(peak.credits),160);
  const offRow={...row,time:OFF_PEAK_AT};
  assert.equal(round(ecnuCreditsFor(offRow).credits),80);
  assert.equal(round(ecnuCreditsFor(offRow,'peak').credits),160);
  assert.equal(ecnuCreditsFor(offRow,'peak').peak,true);
});

test('ECNU overview pairs machine-priced credits with the school charge without a difference',async()=>{
  const now=Date.parse('2026-11-15T04:00:00Z');
  const windows=[{name:'7天额度',remainingPercent:9,resetsAt:new Date(now+3600000).toISOString(),startedAt:new Date(now-7*86400000).toISOString(),
    used:22825.83,limit:25000,remaining:2174.17,unit:'credits',detail:'剩余 2,174.17 credits / 25,000 credits'}];
  const account={id:'ecnu',label:'华东师范大学',plan:'学校额度',active:true,configured:true,updatedAt:'2026-11-15T03:00:00.000Z',stale:false,reason:'',windows};
  await withHistory(retainedCalls,async home=>{
    const service=fixture({home,now:()=>now,ecnu:{accounts:async()=>[account],refresh:async()=>{}}});
    const window=(await service.read('ecnu')).sources[0].accounts[0].windows[0];
    const estimate=window.estimate;
    assert.equal(estimate.state,'estimated');
    assert.equal(estimate.basis,'observed-mix');
    assert.equal(estimate.credits,433.44);
    assert.equal(estimate.requests,8);
    assert.equal(estimate.actual,22825.83);
    assert.equal('delta' in estimate,false);
    assert.equal('usd' in estimate,false,'ECNU estimates never carry a USD figure');
    assert.equal(estimate.sampleTokens,2761000);
    assert.equal(estimate.effectiveCreditsPerMillion,Math.round(433.44/2761000*1e6*100)/100);
    // 剩余侧用学校原始 remaining credits，不用四舍五入的百分比反推。
    assert.equal(estimate.tokens,Math.round(25000*2761000/433.44));
    assert.equal(estimate.remainingTokens,Math.round(2174.17*2761000/433.44));
    // 三情景：当前比例=顶层字段；同一批样本只改计价时段（433.44=421.44 基础 + 峰时翻倍）。
    assert.equal(estimate.scenarioOffPeak.creditsPerMillion,Math.round(421.44/2761000*1e6*100)/100);
    assert.equal(estimate.scenarioPeak.creditsPerMillion,Math.round(842.88/2761000*1e6*100)/100);
    assert.equal(estimate.scenarioOffPeak.remainingTokens,Math.round(2174.17*2761000/421.44));
    assert.equal(estimate.scenarioPeak.remainingTokens,Math.round(2174.17*2761000/842.88));
    assert.equal(estimate.scenarioOffPeak.tokens,Math.round(25000*2761000/421.44));
    assert(estimate.scenarioOffPeak.remainingTokens>estimate.remainingTokens);
    assert(estimate.scenarioPeak.remainingTokens<estimate.remainingTokens);
    assert.equal(estimate.peakCredits,24);
    assert.equal(estimate.offPeakCredits,409.44);
    assert.equal(estimate.peakTokens,10000);
    assert.equal(estimate.peakRequests,1);
    assert.deepEqual(Object.keys(estimate.models).sort(),['ecnu-max','ecnu-plus']);
  });
  await withHistory(retainedCalls,async home=>{
    const service=fixture({home,now:()=>now,ecnu:{accounts:async()=>[account],refresh:async()=>{}}});
    const estimate=(await service.read('ecnu')).sources[0].accounts[0].windows[0].estimate;
    assert.equal(estimate.credits,434.88);
    assert.equal(estimate.requests,9);
    assert.equal(estimate.partial,false);
  },{events:relayCalls});
  // 索引缺失时保留学校原值，不补一个 0。
  const service=fixture({home:path.join(os.tmpdir(),'ecnu-missing-'+Date.now()),now:()=>now,ecnu:{accounts:async()=>[account],refresh:async()=>{}}});
  assert.equal((await service.read('ecnu')).sources[0].accounts[0].windows[0].estimate,undefined);
});

test('ECNU estimate stays collecting without priced samples and reports a real zero remaining',async()=>{
  const now=Date.parse('2026-11-15T04:00:00Z');
  const startedAt=new Date(now-7*86400000).toISOString(),resetsAt=new Date(now+3600000).toISOString();
  // 每个来源都在索引里但没有 ECNU 调用：state=collecting，未知一律 null。
  const noEcnuWindow={name:'7天额度',remainingPercent:9,resetsAt,startedAt,used:22825.83,limit:25000,remaining:2174.17,unit:'credits'};
  await withHistory(['zcode','pi','deepseek','claude','opencode','research','hermes'].map(source=>ecnuRow(source,OFF_PEAK_AT,'deepseek-v4-pro',{input:100})),async home=>{
    const service=fixture({home,now:()=>now,ecnu:{accounts:async()=>[{id:'ecnu',active:true,windows:[noEcnuWindow]}],refresh:async()=>{}}});
    const estimate=(await service.read('ecnu')).sources[0].accounts[0].windows[0].estimate;
    assert.equal(estimate.state,'collecting');
    assert.equal(estimate.tokens,null);
    assert.equal(estimate.remainingTokens,null);
    assert.equal(estimate.credits,null);
    assert.equal(estimate.sampleTokens,null);
    assert.equal(estimate.requests,0);
    assert.equal(estimate.partial,false);
  });
  // 学校报真实剩余 0：collecting 也显示 0，不冒充未知；有已计价样本时
  // 同一个窗口是 estimated 且剩余 0。
  const empty={name:'24小时额度',remainingPercent:0,resetsAt,startedAt,used:25000,limit:25000,remaining:0,unit:'credits'};
  await withHistory(['zcode','pi','deepseek','claude','opencode','research','hermes'].map(source=>ecnuRow(source,OFF_PEAK_AT,'deepseek-v4-pro',{input:100})),async home=>{
    const service=fixture({home,now:()=>now,ecnu:{accounts:async()=>[{id:'ecnu',active:true,windows:[empty]}],refresh:async()=>{}}});
    const estimate=(await service.read('ecnu')).sources[0].accounts[0].windows[0].estimate;
    assert.equal(estimate.state,'collecting');
    assert.equal(estimate.remainingTokens,0);
    assert.equal(estimate.tokens,null);
  });
  await withHistory([ecnuRow('zcode',OFF_PEAK_AT,'ecnu-plus',{input:1e6})],async home=>{
    const service=fixture({home,now:()=>now,ecnu:{accounts:async()=>[{id:'ecnu',active:true,windows:[empty]}],refresh:async()=>{}}});
    const estimate=(await service.read('ecnu')).sources[0].accounts[0].windows[0].estimate;
    assert.equal(estimate.state,'estimated');
    assert.equal(estimate.remainingTokens,0);
    assert(estimate.tokens>0);
  });
  // remaining 缺失时回退 limit-used，仍然不用百分比反推。
  await withHistory([ecnuRow('zcode',OFF_PEAK_AT,'ecnu-plus',{input:1e6})],async home=>{
    const raw={name:'7天额度',remainingPercent:9,resetsAt,startedAt,used:22825.83,limit:25000,unit:'credits'};
    const service=fixture({home,now:()=>now,ecnu:{accounts:async()=>[{id:'ecnu',active:true,windows:[raw]}],refresh:async()=>{}}});
    const estimate=(await service.read('ecnu')).sources[0].accounts[0].windows[0].estimate;
    assert.equal(estimate.state,'estimated');
    assert.equal(estimate.remainingTokens,Math.round((25000-22825.83)*estimate.sampleTokens/estimate.credits));
  });
});

test('ECNU quota rows keep the school raw remaining for the estimate',()=>{
  const quota=normalizeEcnuQuota({unit:'credits',windows:[
    {type:'fixed_168h',limit:25000,used:22825.83,remaining:2174.17,reset_at:'2026-11-15T05:00:00Z',window_started_at:'2026-11-08T04:00:00Z'},
  ],resource_packs:[{id:'p1',name:'加餐包',total_credits:100,used_credits:40,remaining_credits:60,expires_at:new Date(Date.now()+86400000).toISOString(),status:'active'}]});
  const rows=quotaWindows(quota);
  assert.equal(rows[0].remaining,2174.17);
  assert.equal(rows[0].limit,25000);
  assert.equal(rows[0].used,22825.83);
  assert.equal(rows[1].remaining,60);
  assert.equal(rows[1].limit,100);
});

test('source quota history persists zcode/ecnu/opencode samples, deduplicates within 5 minutes, and trims >90d rows',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-src-hist-'));
  const historyFile=path.join(dir,'quota-source-history.jsonl');
  try{
    const baseNow=Date.parse('2026-12-01T06:00:00Z');
    let currentNow=baseNow;
    let zcodeRemaining=88;
    const oldAt=new Date(baseNow-95*86400000).toISOString();
    fs.writeFileSync(historyFile,JSON.stringify({sourceId:'zcode',accountId:'z1',at:oldAt,windows:[{key:'5h',label:'5h 额度',remainingPercent:50}],status:'fresh',error:null})+'\n');
    const service=fixture({
      historyFile,
      now:()=>currentNow,
      zcode:{accounts:async()=>[{id:'z1',label:'Z1',active:true,updatedAt:new Date(currentNow).toISOString(),windows:[{name:'5h 额度',poolId:'z-5h',remainingPercent:zcodeRemaining}]}],refresh:async()=>{}},
      ecnu:{accounts:async()=>[{id:'e1',label:'E1',active:true,updatedAt:new Date(currentNow).toISOString(),windows:[{name:'周额度',poolId:'e-7d',remainingPercent:72}]}],refresh:async()=>{}},
      opencode:{accounts:async()=>[{id:'o1',label:'O1',active:true,updatedAt:new Date(currentNow).toISOString(),windows:[{name:'5h 额度',poolId:'o-5h',remainingPercent:95}]}],refresh:async()=>{}},
    });
    await service.read('zcode');
    service.snapshots.delete('zcode');
    currentNow=baseNow+60*1000; // <5 min and unchanged remainingPercent -> deduplicated
    await service.read('zcode');
    service.snapshots.delete('zcode');
    currentNow=baseNow+2*60*1000;
    zcodeRemaining=82; // changed remainingPercent -> recorded immediately
    await service.read('zcode');
    await service.read('ecnu');
    await service.read('opencode');

    const zHist=await service.history({source:'zcode',days:30});
    assert.equal(zHist.points.length,2,'unchanged sample within 5 min deduplicates and >90d row is trimmed');
    assert.deepEqual(zHist.points.map(p=>p.windows[0].remainingPercent),[88,82]);

    const allHist=await service.history({source:'all',days:30});
    assert(allHist.sources.some(s=>s.sourceId==='ecnu'&&s.samples===1));
    assert(allHist.sources.some(s=>s.sourceId==='opencode'&&s.samples===1));
    const lines=fs.readFileSync(historyFile,'utf8').trim().split('\n');
    assert.equal(lines.some(l=>l.includes(oldAt)),false,'>90d sample pruned on rewrite');
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
