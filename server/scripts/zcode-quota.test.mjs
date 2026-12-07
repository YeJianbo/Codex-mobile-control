import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {readZcodeQuotas,zcodeQuotaWindows} from '../src/services/zcodeAccount.ts';
import {ZcodeQuota} from '../../components/local-console/src/zcode-quota.mjs';
import {QuotaOverview} from '../../components/local-console/src/quota-overview.mjs';
import {ZcodeDailyClaim,zcodeClaimWindow,zcodeClaimPlans,zcodeClaimConfirmation} from '../../components/local-console/src/zcode-daily-claim.mjs';

const claimAt=Date.parse('2026-11-11T19:00:00+08:00');
const claimOffer={deliveries:[{banner:{buttons:[{action:{type:'claim_zcode_plan',args:{plan_id:'official-plan'}}}]}}]};
const claimBalance={server_time:claimAt/1000,balances:[],plans:[{plan_id:'official-plan',starts_at:claimAt/1000+14400,ends_at:claimAt/1000+50400,
 entitlements:[{entitlement_id:'grant',grant_units:300000000,unit_type:'token',effective_at:claimAt/1000+14400}]}]};
async function claimFixture(t,options={}){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'zcode-claim-'));
 t.after(async()=>{assert(path.resolve(directory).startsWith(path.resolve(os.tmpdir())+path.sep));await fs.rm(directory,{recursive:true,force:true});});
 let now=claimAt,granted=false,posts=0,offered=true,revision='one',accountId='1'.repeat(64);
 const calls=[];
 const client=async()=>({accountId,version:'3.17.2',credentialRevision:revision,...options,
  async request(route,input={}){
   calls.push({route,...input});
   if(options.request){const result=await options.request(route,input);if(result)return result;}
   const ok=data=>({status:200,value:{code:0,data}});
   if(route.includes('marketing/touch'))return ok(offered?claimOffer:{deliveries:[]});
   if(route.includes('billing/balance'))return ok(granted?claimBalance:{plans:[],balances:[]});
   if(route.includes('client/configs'))return ok({configs:{captcha:options.captcha??{enabled:false}}});
   if(input.method==='POST'){posts++;granted=true;return ok({plan:{plan_id:input.body.plan_id}});}
   throw Error('Unexpected route '+route);
  }});
 const file=path.join(directory,'state.json'),make=()=>new ZcodeDailyClaim({file,client,now:()=>now});
 return {file,calls,make,get posts(){return posts;},advance:ms=>{now+=ms;},grant:()=>{granted=true;},hide:()=>{offered=false;},token:()=>{revision='two';},account:()=>{accountId='2'.repeat(64);}};
}

test('daily claim uses the 19:00 entitlement day, including midnight catch-up, and requires server actions',()=>{
 assert.equal(zcodeClaimWindow(Date.parse('2026-11-11T18:59:59+08:00')),null);
 assert.equal(zcodeClaimWindow(claimAt).day,'2026-11-11');
 assert.equal(zcodeClaimWindow(Date.parse('2026-11-12T08:59:59+08:00')).day,'2026-11-11');
 assert.equal(zcodeClaimWindow(Date.parse('2026-11-12T09:00:00+08:00')),null);
 assert.deepEqual(zcodeClaimPlans({deliveries:[...claimOffer.deliveries,...claimOffer.deliveries]}),['official-plan']);
 assert.throws(()=>zcodeClaimPlans({}),/deliveries/);
 assert.equal(zcodeClaimConfirmation({...claimBalance,plans:[{plan_id:'official-plan'}]},'official-plan',claimAt),null);
 assert.equal(zcodeClaimConfirmation(claimBalance,'other-plan',claimAt),null);
 assert.equal(zcodeClaimConfirmation(claimBalance,'official-plan',claimAt).status,'pending_activation');
});

test('empty marketing is not success; retry survives a supervisor restart and is bounded',async t=>{
 const f=await claimFixture(t);f.hide();
 assert.equal((await f.make().tick()).status,'not_offered');assert.equal(f.posts,0);
 const calls=f.calls.length;await f.make().tick();assert.equal(f.calls.length,calls);
 for(let i=0;i<20;i++){f.advance(3600000);await f.make().tick();}
 const state=JSON.parse(await fs.readFile(f.file,'utf8')),entry=Object.values(state.entries)[0];
 assert(!entry.completedAt);assert(entry.attempts<=16);assert.equal(f.posts,0);
});

test('confirmed future grants deduplicate concurrent ticks and process restarts; accounts stay separate',async t=>{
 const f=await claimFixture(t),service=f.make();
 const [first,second]=await Promise.all([service.tick(),service.tick()]);
 assert.equal(first.status,'confirmed');assert.equal(second.status,'confirmed');assert.equal(first.plans['plan:official-plan'].status,'pending_activation');assert.equal(f.posts,1);
 await f.make().tick();assert.equal(f.posts,1);
 f.account();assert.equal((await f.make().tick()).status,'confirmed');assert.equal(Object.keys(JSON.parse(await fs.readFile(f.file,'utf8')).entries).length,2);
});

test('captcha enabled never uses skip_model_request to bypass proof, and a manual native claim can reconcile',async t=>{
 const f=await claimFixture(t,{captcha:{enabled:true,skip_model_request:true}});
 assert.equal((await f.make().tick()).status,'verification_required');assert.equal(f.posts,0);
 f.grant();f.hide();f.advance(60001);
 assert.equal((await f.make().tick()).status,'confirmed');assert.equal(f.posts,0);
});

test('a lost claim response is reconciled from balance without a second POST, even after the offer disappears',async t=>{
 let f,posts=0;
 f=await claimFixture(t,{request:async(route,input)=>{if(input.method==='POST'){posts++;throw Error('response lost');}}});
 assert.equal((await f.make().tick()).status,'pending');f.grant();f.hide();f.advance(60001);
 assert.equal((await f.make().tick()).status,'confirmed');assert.equal(posts,1);
});

test('captcha error and actual grant are recorded independently, including delayed grants after restart',async t=>{
 let posts=0;
 const f=await claimFixture(t,{captcha:{enabled:true},verificationHeaders:async()=>({'X-Aliyun-Captcha-Verify-Param':'native-once-proof'}),
  request:async(route,input)=>{if(input.method==='POST'){posts++;return {status:400,value:{code:3007,msg:'captcha verify failed'}};}}});
 const first=await f.make().tick();assert.equal(first.status,'verification_required');assert.equal(posts,1);
 assert.equal(f.calls.filter(call=>call.route.includes('billing/balance')).length,2);
 assert.deepEqual(first.plans['plan:official-plan'].claimResponse,{httpStatus:400,code:3007,at:claimAt});
 f.grant();f.hide();f.advance(60001);
 const confirmed=await f.make().tick();assert.equal(confirmed.status,'confirmed');assert.equal(posts,1);
 assert.equal(confirmed.plans['plan:official-plan'].status,'pending_activation');
 assert.equal(confirmed.plans['plan:official-plan'].error,undefined);
 assert.equal(confirmed.plans['plan:official-plan'].claimResponse.code,3007);
 assert(!String(await fs.readFile(f.file)).includes('native-once-proof'));
});

test('an immediate grant wins over a captcha error without another claim attempt',async t=>{
 let f,posts=0;
 f=await claimFixture(t,{request:async(route,input)=>{if(input.method==='POST'){posts++;f.grant();return {status:400,value:{code:3007,msg:'captcha verify failed'}};}}});
 const result=await f.make().tick();assert.equal(result.status,'confirmed');assert.equal(posts,1);
 assert.equal(result.plans['plan:official-plan'].error,undefined);
 await f.make().tick();assert.equal(posts,1);
});

test('unknown submission without a matching grant is never blindly submitted again',async t=>{
 let posts=0;const f=await claimFixture(t,{request:async(route,input)=>{if(input.method==='POST'){posts++;throw Error('timeout');}}});
 await f.make().tick();f.advance(60001);assert.equal((await f.make().tick()).status,'pending');assert.equal(posts,1);
});

test('server rate limits retain offered plans and persist Retry-After across restarts',async t=>{
 let posts=0;const f=await claimFixture(t,{request:async(route,input)=>{if(input.method==='POST'&&++posts===1)return {status:429,retryAt:claimAt+120000,value:{code:1302}};}});
 const first=await f.make().tick();assert.equal(first.status,'error');assert.equal(first.retryAt,claimAt+120000);
 f.advance(60001);await f.make().tick();assert.equal(posts,1);
 f.advance(60000);assert.equal((await f.make().tick()).status,'confirmed');assert.equal(posts,2);
});

test('OS lease rejects a concurrent service instance before it can duplicate submission',async t=>{
 let entered,release;const started=new Promise(r=>{entered=r;}),gate=new Promise(r=>{release=r;});
 const f=await claimFixture(t,{request:async route=>{if(route.includes('marketing/touch')){entered();await gate;}}});
 const first=f.make().tick();await started;
 assert.equal((await f.make().tick()).status,'busy');release();assert.equal((await first).status,'confirmed');assert.equal(f.posts,1);
});

test('credential changes recover authentication, and verification proof never reaches the ledger',async t=>{
 let denied=true;const f=await claimFixture(t,{captcha:{enabled:true},verificationHeaders:async()=>({'X-Aliyun-Captcha-Verify-Param':'native-once-proof'}),
  request:async route=>{if(denied&&route.includes('marketing/touch'))return {status:401,value:{code:401}};}});
 assert.equal((await f.make().tick()).status,'auth_required');const calls=f.calls.length;await f.make().tick();assert.equal(f.calls.length,calls);
 denied=false;f.token();assert.equal((await f.make().tick()).status,'confirmed');
 assert(!String(await fs.readFile(f.file)).includes('native-once-proof'));
 assert(f.calls.some(call=>call.method==='POST'&&call.headers['X-Aliyun-Captcha-Verify-Param']==='native-once-proof'));
});

test('native Coding Plan window length is separate from its credit ceiling; zero remaining stays zero',()=>{
 const rows=zcodeQuotaWindows({limits:[{type:'CREDIT_LIMIT',unit:3,number:5,usage:5000,currentValue:29,remaining:4970,percentage:1,nextResetTime:1793811926306},
  {type:'CREDIT_LIMIT',unit:6,number:1,usage:5000,currentValue:5000,remaining:0,percentage:100}]});
 assert.equal(rows[0].name,'5 小时额度');assert.equal(rows[0].remainingPercent,99.4);assert.equal(rows[0].total,5000);
 assert.equal(rows[1].name,'每周额度');assert.equal(rows[1].remainingPercent,0);
 assert.equal(zcodeQuotaWindows({balances:[{show_name:'GLM',total_units:'300000000',remaining_units:'240000000',expires_at:1793811926}]},true)[0].remainingPercent,80);
 assert.deepEqual(zcodeQuotaWindows({balances:[]},true),[]);
});

test('both native plans are read independently; upcoming grants show their effective time without inventing balance',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'zcode-quota-')),previous=process.env.ZCODE_DATA_BASE_DIR,nativeFetch=globalThis.fetch;
 try{
  process.env.ZCODE_DATA_BASE_DIR=directory;
  const dir=path.join(directory,'.zcode','v2');await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,'setting.json'),JSON.stringify({providerFamilyDomain:'bigmodel',providerFamilyConnectionSelections:{bigmodel:{kind:'individual-coding-plan'}}}));
  await fs.writeFile(path.join(dir,'credentials.json'),JSON.stringify({'oauth:bigmodel:user_info':JSON.stringify({id:'fixture'}),'oauth:active_provider':'bigmodel',zcodejwttoken:'fixture-start-secret','account-provider:coding-plan:account:bigmodel-individual-coding-plan:account:fixture:api-key':'fixture-coding-secret'}));
  const urls=[];
  globalThis.fetch=async url=>{urls.push(url);return {ok:true,json:async()=>String(url).includes('billing/balance')?{code:0,data:{server_time:1793790000,balances:[],plans:[{status:'active',entitlements:[{show_name:'GLM-5.3-Flash',grant_units:300000000,unit_type:'token',effective_at:1793804400}]}]}}:{code:200,data:{limits:[{type:'CREDIT_LIMIT',unit:3,number:5,usage:5000,remaining:4000}]}}};};
  const rows=await readZcodeQuotas(path.join(directory,'provider.json'));
  assert.equal(rows.length,2);assert.equal(urls.length,2);assert.equal(rows.find(row=>row.plan==='Coding Plan').windows[0].remainingPercent,80);
  const start=rows.find(row=>row.plan==='Start Plan');assert.equal(start.pending,true);assert.equal(start.windows.length,0);assert.match(start.reason,/GLM-5.3-Flash.*生效/);
  assert(!JSON.stringify(rows).includes('fixture'));
  globalThis.fetch=async url=>String(url).includes('billing/balance')?{ok:false,status:503}:{ok:true,json:async()=>({data:{limits:[{type:'CREDIT_LIMIT',unit:3,number:5,usage:5000,remaining:3000}]}})};
  const partial=await readZcodeQuotas(path.join(directory,'provider.json'));assert.equal(partial.find(row=>row.plan==='Coding Plan').windows[0].remainingPercent,60);assert.match(partial.find(row=>row.plan==='Start Plan').reason,/503/);
 }finally{globalThis.fetch=nativeFetch;if(previous===undefined)delete process.env.ZCODE_DATA_BASE_DIR;else process.env.ZCODE_DATA_BASE_DIR=previous;await fs.rm(directory,{recursive:true,force:true});}
});

test('overview exposes ZCode; quota reads share refreshes and retain only the matching lane on failure',async()=>{
 let reads=0;const zcode=new ZcodeQuota({read:async()=>{reads++;return [{id:'coding',label:'Coding Plan',windows:reads===1?[{remainingPercent:80}]:[],reason:reads===1?null:'HTTP 503'}];}});
 const overview=new QuotaOverview({zcode});assert.equal(overview.catalog().sources.find(row=>row.source==='zcode').supported,true);
 const results=await Promise.all([overview.read('zcode'),overview.read('zcode')]);assert.equal(reads,1);assert.equal(results[0].sources[0].accounts[0].label,'Coding Plan');
 await zcode.refresh();assert.equal((await zcode.accounts())[0].stale,true);assert.equal((await zcode.accounts())[0].windows[0].remainingPercent,80);assert.equal(reads,2);
});

test('quota cache crosses entitlement slots, retries failures, and never carries an expired Start Plan balance',async()=>{
 let now=Date.parse('2026-11-05T22:59:59+08:00'),reads=0,revision='one';
 const zcode=new ZcodeQuota({now:()=>now,stamp:()=>revision,read:async()=>{reads++;return [{id:'start',plan:'Start Plan',windows:reads===1?[{remainingPercent:80,resetsAt:new Date(now+1000).toISOString()}]:[],reason:reads===1?null:'HTTP 503'}];}});
 await zcode.accounts();await zcode.accounts();assert.equal(reads,1);
 now+=2000;assert.deepEqual((await zcode.accounts())[0].windows,[]);assert.equal(reads,2);
 now+=30001;await zcode.accounts();assert.equal(reads,3);
 revision='two';await zcode.accounts();assert.equal(reads,4);
});
