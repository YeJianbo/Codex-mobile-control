import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ExternalUsage} from '../src/external-usage.mjs';
import {RequestRecords,requestRecord} from '../src/request-records.mjs';
import {AnalyticsQueries} from '../src/analytics-query-worker.mjs';
import {readPiUsage} from '../src/agent-native-usage.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-session-speed-'));
const consoleDir=path.join(root,'console'),analyticsDir=path.join(consoleDir,'analytics');
const usage=new ExternalUsage(root,{dir:analyticsDir,environment:{}});
const now=Date.now()-1000;
const row=overrides=>({usageId:'z',model:'glm-4.6',sessionId:'big',time:now,input:100,output:200,durationMs:4000,status:200,...overrides});
const rows=[
  row({usageId:'z1',output:200,durationMs:4000}),
  row({usageId:'z2',output:999,durationMs:2000,speedOutputTokens:150}),
  row({usageId:'z3',status:404}),
  row({usageId:'z4',errorCode:'UPSTREAM_TIMEOUT',durationMs:1000,output:50}),
  row({usageId:'z5',requests:3,output:500,durationMs:9000}),
  row({usageId:'z6',durationMs:0}),
  row({usageId:'z7',time:now-5000}),
  {usageId:'c1',model:'claude-x',sessionId:'big',time:now,input:10,output:60,durationMs:3000},
  {usageId:'c2',model:'claude-x',sessionId:'other',time:now,input:10,output:30,durationMs:1500}
];
usage.retain('zcode',rows.filter(r=>r.usageId.startsWith('z')));
usage.retain('claude',rows.filter(r=>r.usageId.startsWith('c')));
// Session-speed reads only timing, tokens, status and failure. The full
// conversion additionally computes protocol and pricing; those must match on
// every field speed consumers actually read.
for(const raw of rows){
  const full=requestRecord(raw,{source:raw.usageId.startsWith('c')?'claude':'zcode'});
  const fast=requestRecord(raw,{source:full.source,speedOnly:true});
  for(const key of ['time','model','provider','tier','effort','failed','errorCode','status','kind','speedTokens','durationMs','firstOutputMs','firstTextMs'])
    assert.deepEqual(fast[key],full[key],`${raw.usageId}.${key}`);
}

test('Pi request records preserve the per-call protocol and historical thinking level',async()=>{
  const agent=path.join(root,'pi-agent'),sessions=path.join(agent,'sessions');fs.mkdirSync(sessions,{recursive:true});
  const message=(id,thinkingLevel)=>({type:'message',id,timestamp:new Date(now).toISOString(),message:{role:'assistant',model:'deepseek-v4.1-flash',provider:'opencode',api:'openai-responses',thinkingLevel,usage:{input:100,cacheRead:50,output:20}}});
  const first=message('first','max');Object.assign(first.message,{durationMs:1000,firstOutputMs:100,firstTextMs:400});
  const entries=[{type:'session',id:'pi-history'},{type:'thinking_level_change',thinkingLevel:'max'},first,{type:'thinking_level_change',thinkingLevel:'high'},message('second','high'),message('legacy'),{type:'model_change',modelId:'deepseek-v4.1-flash',provider:'opencode'},
    {type:'compaction',id:'compact',timestamp:new Date(now).toISOString(),usage:{input:200,cacheRead:50,output:30}},
    {type:'branch_summary',id:'branch',timestamp:new Date(now).toISOString(),usage:{input:80,output:10}}];
  fs.writeFileSync(path.join(sessions,'history.jsonl'),entries.map(e=>JSON.stringify(e)).join('\n'));
  const result=await readPiUsage(root,{PI_CODING_AGENT_DIR:agent});
  assert.deepEqual(result.rows.map(r=>r.effort),['max','high','high','high','high']);
  const records=result.rows.map(r=>requestRecord(r,{source:'pi'}));
  assert(records.every(r=>r.protocol==='response'));
  assert.deepEqual(records.map(r=>r.effort),['max','high','high','high','high']);
  assert.equal(records[0].firstOutputMs,100);assert.equal(records[0].firstTextMs,400);
  assert.equal(records[1].firstOutputMs,null);
  assert.deepEqual(records.slice(-2).map(r=>[r.purpose,r.totalTokens]),[['compact',280],['branch-summary',90]]);
});

test('session-speed keeps exclusion, dedupe and session isolation identical',()=>{
  const records=new RequestRecords({directory:consoleDir,usage:{},refresh:async()=>{}});
  const big=records.sessionSpeed('zcode','big');
  assert.deepEqual({samples:big.samples,outputTokens:big.outputTokens,durationMs:big.durationMs},{samples:3,outputTokens:550,durationMs:10000});
  assert.ok(Math.abs(big.averageTPS-550/10000*1000)<1e-9);
  assert.equal(big.updatedAt,now);
  assert.equal(big.definition,'end-to-end');
  const other=records.sessionSpeed('zcode','other');
  assert.deepEqual({samples:other.samples,outputTokens:other.outputTokens},{samples:0,outputTokens:0});
  const claude=records.sessionSpeed('claude','big');
  assert.deepEqual({samples:claude.samples,outputTokens:claude.outputTokens,durationMs:claude.durationMs},{samples:1,outputTokens:60,durationMs:3000});
  const missing=records.sessionSpeed('grok','big');
  assert.equal(missing.samples,0);
});

test('large session speed stays fast without per-row protocol discovery',()=>{
  const bulk=[];for(let i=0;i<4483;i++)bulk.push(row({usageId:'bulk'+i,model:'glm-4.6',sessionId:'huge',output:100,durationMs:2000}));
  usage.retain('zcode',bulk);
  const records=new RequestRecords({directory:consoleDir,usage:{},refresh:async()=>{}});
  const originalReaddir=fs.readdirSync;let directories=0;
  fs.readdirSync=function(...args){directories++;return originalReaddir.apply(this,args);};
  try{
    const first=records.sessionSpeed('zcode','huge');
    assert.equal(first.samples,4483);
    const at=performance.now();
    const repeated=records.sessionSpeed('zcode','huge');
    const ms=performance.now()-at;
    assert.equal(repeated.samples,4483);
    // The old path triggered the ZCode provider-template directory walk per
    // row (≈5103 reads for 4483 rows); speed aggregation must do none.
    assert.equal(directories,0,`expected no directory reads, saw ${directories}`);
    assert.ok(ms<1000,`repeated query took ${Math.round(ms)}ms`);
  }finally{fs.readdirSync=originalReaddir;}
});

test('all sources resolve session speed through the query worker',async()=>{
  const service=new AnalyticsQueries(consoleDir,analyticsDir);
  try{
    const [zcode,claude,other]=await Promise.all([
      service.sessionSpeed('zcode','big'),
      service.sessionSpeed('claude','big'),
      service.sessionSpeed('zcode','huge')
    ]);
    const records=new RequestRecords({directory:consoleDir,usage:{},refresh:async()=>{}});
    assert.deepEqual(zcode,records.sessionSpeed('zcode','big'));
    assert.deepEqual(claude,records.sessionSpeed('claude','big'));
    assert.equal(other.samples,4483);
    // Repeated queries dedupe on the caller while the first is in flight.
    const [a,b]=await Promise.all([service.sessionSpeed('zcode','big'),service.sessionSpeed('zcode','big')]);
    assert.deepEqual(a,b);
  }finally{await service.close();}
});

test('empty history still answers through the worker',async()=>{
  const emptyDir=path.join(root,'empty'),emptyAnalytics=path.join(emptyDir,'analytics');
  fs.mkdirSync(emptyAnalytics,{recursive:true});
  const service=new AnalyticsQueries(emptyDir,emptyAnalytics);
  try{
    const result=await service.sessionSpeed('zcode','nothing');
    assert.deepEqual({...result},{samples:0,outputTokens:0,durationMs:0,averageTPS:null,updatedAt:null,definition:'end-to-end',unit:'output-token/s'});
  }finally{await service.close();}
});

test('pi records its own request duration so session speed is measurable',async()=>{
  const piHome=path.join(root,'pi-home'),piConsole=path.join(root,'pi-console'),sessionDir=path.join(piHome,'.pi','agent','sessions','project');
  fs.mkdirSync(sessionDir,{recursive:true});
  const entries=[
    {type:'session',id:'pi-session',timestamp:new Date(now-8000).toISOString()},
    {type:'message',id:'u1',timestamp:new Date(now-7000).toISOString(),message:{role:'user',content:'hi'}},
    {type:'message',id:'a1',timestamp:new Date(now-4000).toISOString(),message:{role:'assistant',model:'deepseek-v4.1-flash',provider:'opencode',durationMs:3000,usage:{input:100,cacheRead:900,cacheWrite:0,output:200}}},
    {type:'message',id:'u2',timestamp:new Date(now-3000).toISOString(),message:{role:'user',content:'again'}},
    {type:'message',id:'a2',timestamp:new Date(now).toISOString(),message:{role:'assistant',model:'deepseek-v4.1-flash',provider:'opencode',durationMs:3000,usage:{input:50,cacheRead:950,cacheWrite:0,output:100}}},
  ];
  fs.writeFileSync(path.join(sessionDir,'session.jsonl'),entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
  const piUsage=new ExternalUsage(piHome,{dir:path.join(piConsole,'analytics'),environment:{PI_CODING_AGENT_DIR:path.join(piHome,'.pi','agent')}});
  await piUsage.summary('pi','week');
  // Cold summary answers building and scans in the background (single-flight);
  // the retained rows land when that job settles.
  await piUsage.backgroundRefreshes?.get('pi');
  const records=new RequestRecords({directory:piConsole,usage:{},refresh:async()=>{}});
  const speed=records.sessionSpeed('pi','pi-session');
  assert.deepEqual({samples:speed.samples,outputTokens:speed.outputTokens,durationMs:speed.durationMs},{samples:2,outputTokens:300,durationMs:6000});
  assert.ok(Math.abs(speed.averageTPS-50)<1e-9);
});
