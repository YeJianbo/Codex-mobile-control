import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeQuotaSource,QuotaService} from '../src/services/quotaService.ts';
import {ZcodeUsageQuota} from '../src/services/zcodeUsageQuota.ts';

const consoleSource={
  source:'codex',label:'Codex',supported:true,refreshable:true,refreshing:false,checkedAt:'2026-11-30T02:00:00.000Z',error:null,
  accounts:[
    {id:'saved',label:'saved@example.test',active:false,plan:'plus',updatedAt:'2026-11-30T01:00:00.000Z',windows:[{name:'会话额度',remainingPercent:40,resetsAt:'2026-11-30T06:00:00Z'}]},
    {id:'current',label:'current@example.test',active:true,plan:'pro',updatedAt:'2026-11-30T01:30:00.000Z',stale:true,reason:'上游暂不可读',
      windows:[{name:'每周额度',remainingPercent:80,resetsAt:1793000000}],credits:12.5,creditsUpdatedAt:'2026-11-30T01:30:00Z'},
  ],
};

test('every account and window is normalized to the published schema',()=>{
  const source=normalizeQuotaSource(consoleSource);
  assert.equal(source.sourceId,'codex');
  assert.equal(source.status,'fresh','a stale account must not make the whole source stale when another is fresh');
  assert.equal(source.accounts.length,2);
  // Active accounts sort first so callers can render the current one without guessing.
  assert.equal(source.accounts[0].accountId,'current');
  const current=source.accounts[0];
  assert.deepEqual(current.activeTargets,['current']);
  assert.equal(current.plan,'pro');
  assert.equal(current.status,'stale');
  assert.equal(current.error,'上游暂不可读');
  assert.equal(current.windows.length,1);
  const weekly=current.windows[0];
  assert.equal(weekly.label,'每周额度');
  assert.equal(weekly.remainingPercent,80);
  assert.equal(weekly.resetsAt,'2026-10-26T07:33:20.000Z','epoch seconds must become ISO, never a raw number');
  assert.deepEqual(current.balance,{amount:12.5,unit:'credits',unlimited:null,updatedAt:'2026-11-30T01:30:00.000Z'});
});

test('windows get stable unique keys, including providers that report pools',()=>{
  const source=normalizeQuotaSource({source:'agy',accounts:[{id:'a',windows:[
    {name:'Gemini',poolId:'gemini-5h',window:'5h',remainingPercent:90},
    {name:'Gemini',poolId:'gemini-weekly',window:'weekly',remainingPercent:80},
    {name:'Gemini',poolId:'gemini-5h',window:'5h',remainingPercent:70},
    {name:'额度',remainingPercent:50},
  ]}]});
  const keys=source.accounts[0].windows.map(window=>window.key);
  assert.equal(new Set(keys).size,keys.length,'duplicate keys would collapse two real windows');
  assert.equal(keys[0],'gemini-5h:5h');
  assert.equal(keys[1],'gemini-weekly:weekly');
  assert.equal(keys[2],'gemini-5h:5h#2');
  assert.equal(source.accounts[0].windows[1].durationMins,10080);
  assert.equal(source.accounts[0].windows[0].durationMins,300);
});

test('a disabled harness is reported as disabled instead of sampled',async()=>{
  const calls=[];
  const client={managementRequest:async route=>{calls.push(route);return {sources:[consoleSource]};}};
  const config={host:'0.0.0.0',port:38457,token:'t',projectRoots:[],harnesses:{codex:true,claude:false,zcode:false}};
  const service=new QuotaService(config,client,0);
  const disabled=await service.source('zcode');
  assert.equal(disabled.status,'disabled');
  assert.deepEqual(disabled.accounts,[]);
  assert.equal(calls.length,0,'a disabled harness must not trigger a console read');
});

test('reads are single-flight and shared inside the ttl',async()=>{
  let reads=0;
  const client={managementRequest:async route=>{reads++;return {sources:[{...consoleSource,source:'zcode'}]};}};
  const config={host:'0.0.0.0',port:38457,token:'t',projectRoots:[],harnesses:{}};
  const service=new QuotaService(config,client,60000);
  const [first,second]=await Promise.all([service.source('zcode'),service.source('zcode')]);
  assert.equal(reads,1);
  assert.equal(first,second,'concurrent callers share one normalized sample');
});

test('a failed read keeps the last sample but marks it stale',async()=>{
  let fail=false;
  const client={managementRequest:async()=>{if(fail)throw Error('console offline');return {sources:[{...consoleSource,source:'zcode'}]};}};
  const config={host:'0.0.0.0',port:38457,token:'t',projectRoots:[],harnesses:{}};
  const service=new QuotaService(config,client,0);
  const fresh=await service.source('zcode');
  assert.equal(fresh.status,'fresh');
  fail=true;
  const stale=await service.source('zcode');
  assert.equal(stale.status,'stale');
  assert.equal(stale.error,'console offline');
  assert.equal(stale.accounts.length,fresh.accounts.length,'a transient console failure must not erase the quota');
});

test('a single-source refresh serves the previous account balance before and after an upstream error',async()=>{
  let rejectRefresh;
  const client={managementRequest:async route=>route.endsWith('/refresh')
    ? new Promise((_,reject)=>{rejectRefresh=reject;})
    : {sources:[{...consoleSource,source:'zcode'}]}};
  const config={host:'127.0.0.1',port:38457,token:'t',projectRoots:[],harnesses:{}};
  const service=new QuotaService(config,client);
  const previous=await service.source('zcode');
  assert.deepEqual(service.refresh('zcode').accepted,['zcode']);
  const pending=await service.source('zcode');
  assert.equal(pending.refreshing,true);
  assert.equal(pending.accounts[0].status,'stale');
  assert.deepEqual(pending.accounts[0].windows,previous.accounts[0].windows);
  rejectRefresh(Error('provider unavailable'));
  await new Promise(resolve=>setImmediate(resolve));
  const failed=await service.source('zcode');
  assert.equal(failed.refreshing,false);
  assert.equal(failed.error,'provider unavailable');
  assert.equal(failed.accounts[0].updatedAt,previous.accounts[0].updatedAt);
});

test('ZCode adapter consumes the unified sample instead of polling the console twice',async()=>{
  const calls=[];
  const client={managementRequest:async route=>{
    calls.push(route);
    return {sources:[{source:'zcode',accounts:[
      {id:'z1',label:'BigModel · Coding Plan',active:true,plan:'Coding Plan',windows:[{name:'5 小时额度',remainingPercent:60,limit:5000,unit:'credits'}]},
    ]}]};
  }};
  const quota=await new ZcodeUsageQuota(client).read();
  assert.equal(quota.source,'zcode');
  assert.equal(quota.stale,false);
  assert.equal(quota.accounts[0].id,'z1');
  assert.equal(quota.accounts[0].windows[0].name,'5 小时额度');
  assert.equal(quota.accounts[0].windows[0].remaining,3000);
  assert.equal(quota.accounts[0].windows[0].total,5000);
  assert.equal(calls.length,1);
  const failed=await new ZcodeUsageQuota({managementRequest:async()=>{throw Error('offline');}}).read();
  assert.equal(failed.stale,true);
  assert.equal(failed.reason,'offline');
});
