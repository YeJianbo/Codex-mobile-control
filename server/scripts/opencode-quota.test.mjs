import test from 'node:test';
import assert from 'node:assert/strict';
import {OpenCodeQuota,openCodeGoWindows} from '../../components/local-console/src/opencode-quota.mjs';
import {QuotaOverview} from '../../components/local-console/src/quota-overview.mjs';
const sample={usage:Object.fromEntries([['rolling',7],['weekly',2],['monthly',100]].map(([id,percent])=>[id,{status:percent===100?'rate-limited':'ok',percent,resetsAt:'2026-12-01T00:00:00Z'}]))};
test('native Go percentages, reset times and shared pools reach the unified Web/mobile source',async()=>{
  assert.deepEqual(openCodeGoWindows(sample).map(w=>w.remainingPercent),[93,98,0]);
  assert.throws(()=>openCodeGoWindows({usage:{}}),/格式无效/);
  const quota=new OpenCodeQuota({read:async()=>({key:'test-private-key'}),fetch:async(url,options)=>{assert.equal(url,'https://opencode.ai/zen/go/v1/usage');assert.equal(options.redirect,'error');return Response.json(sample);}});
  const overview=new QuotaOverview({store:{},usage:{},agy:{},claude:{},opencode:quota});
  assert.equal(overview.catalog().sources.find(s=>s.source==='opencode').supported,true);
  const r=await overview.read('opencode');assert.equal(r.sources[0].accounts[0].windows.length,3);assert(!JSON.stringify(r).includes('test-private-key'));
});
test('polling deduplicates; failed reads preserve stale samples only for the same native key',async()=>{
  let key='account-a',calls=0,fail=false,time=100000;
  const quota=new OpenCodeQuota({read:async()=>({key}),now:()=>time,fetch:async()=>{calls++;await new Promise(r=>setImmediate(r));return fail?new Response('',{status:503}):Response.json(sample);}});
  const [a,b]=await Promise.all([quota.accounts(),quota.accounts()]);assert.equal(calls,1);assert.deepEqual(a,b);
  await quota.accounts();assert.equal(calls,1);fail=true;time+=200000;
  const stale=(await quota.refresh())[0];assert.equal(stale.stale,true);assert.equal(stale.windows.length,3);assert.equal(stale.updatedAt,a[0].updatedAt);
  key='account-b';const changed=(await quota.accounts())[0];assert.notEqual(changed.id,stale.id);assert.equal(changed.windows.length,0);assert.equal(changed.updatedAt,null);
});
