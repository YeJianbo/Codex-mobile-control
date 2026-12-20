import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {QuotaWarmup,sendQuotaWarmup} from '../../components/local-console/src/quota-warmup.mjs';
import {SourceWarmup} from '../../components/local-console/src/quota-warmup-sources.mjs';
import {UsageService} from '../../components/local-console/src/usage.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-warmup-'));
  t.after(()=>{if(path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir()))throw Error('Unexpected fixture directory');fs.rmSync(dir,{recursive:true,force:true});});
  let account='A',time=2_000_000_000_000,record,available=true,sends=0,refreshes=0;
  const store={dir,data:{quotaWarmupEnabled:true},save(){}};
  const snapshot=(used,reset,primaryUsed=40,primaryReset=1000)=>({accountKey:account,at:new Date(time).toISOString(),
    secondary:{used_percent:used,reset_at:time/1000+reset,limit_window_seconds:604800},
    primary:{used_percent:primaryUsed,reset_at:time/1000+primaryReset,limit_window_seconds:18000}});
  record=snapshot(40,100);
  const usage={async refresh(){refreshes++;return record;}};
  const options={now:()=>time,identity:()=>account,idle:async()=>available,send:async()=>{sends++;return {model:'gpt-6.1-sol'};}};
  const service=new QuotaWarmup(store,usage,options);t.after(()=>service.stop());
  return {store,usage,service,options,snapshot,set record(v){record=v;},set idle(v){available=v;},set account(v){account=v;},
    advance(ms){time+=ms;},at(ms){time=ms;},get sends(){return sends;},get refreshes(){return refreshes;}};
}

test('official reset triggers once, including after process restart; a timer alone does not',async t=>{
  const f=fixture(t);await f.service.tick();assert.equal(f.sends,0);
  f.advance(101000);await f.service.tick();assert.equal(f.sends,0,'expired timestamp with unchanged official usage is not confirmation');
  f.record=f.snapshot(0,604800);await f.service.tick();assert.equal(f.sends,1);
  await f.service.tick();assert.equal(f.sends,1);
  f.record=f.snapshot(0,608400);await f.service.tick();assert.equal(f.sends,2,'an early official deadline reset is recognized even with prior zero usage');
  const restarted=new QuotaWarmup(f.store,f.usage,f.options);t.after(()=>restarted.stop());
  await restarted.tick();assert.equal(f.sends,2);
});

test('busy work postpones warming and a natural request covers the reset',async t=>{
  const f=fixture(t);await f.service.tick();f.idle=false;f.record=f.snapshot(0,604800);await f.service.tick();
  assert.equal(f.service.state().status,'waiting-idle');assert.equal(f.sends,0);
  f.record=f.snapshot(1,604800);f.idle=true;await f.service.tick();assert.equal(f.service.state().status,'covered');assert.equal(f.sends,0);
});

test('5h is optional and simultaneous selected resets share one request',async t=>{
  const f=fixture(t);await f.service.tick();f.record=f.snapshot(40,100,0,-1);await f.service.tick();assert.equal(f.sends,0);
  f.store.data.quotaWarmupWindows=['weekly','fiveHour'];f.record=f.snapshot(0,604800,0,-1);await f.service.tick();
  assert.equal(f.sends,1);assert.deepEqual(new Set(f.service.state().lastAttempt.windows),new Set(['weekly','fiveHour']));
});

test('scheduled 5h warmup starts an empty bucket and persists its slot',async t=>{
  const f=fixture(t);f.store.data.quotaWarmupWindows=['fiveHour'];
  f.store.data.quotaWarmupFiveHourSchedule={enabled:true,times:['08:00','13:00','18:00'],timeZone:'UTC'};
  f.at(Date.parse('2026-10-22T07:59:00Z'));f.record=f.snapshot(40,100,0,-1);
  await f.service.tick();assert.equal(f.sends,0);assert.equal(f.service.state().status,'waiting-time');
  f.advance(60000);await f.service.tick();assert.equal(f.sends,1);
  f.record=f.snapshot(40,100,0,18000);await f.service.tick();assert.equal(f.sends,1,'the request moving reset_at is not another reset');
  const restarted=new QuotaWarmup(f.store,f.usage,f.options);t.after(()=>restarted.stop());
  await restarted.tick();assert.equal(f.sends,1,'unchanged official bucket is not warmed again');
  f.advance(18000000);await restarted.tick();assert.equal(f.sends,2,'an elapsed zero-usage window can restart before the API moves its deadline');
  f.at(Date.parse('2026-10-22T23:00:00Z'));f.record=f.snapshot(40,100,0,-1);
  await restarted.tick();assert.equal(f.sends,2,'the end boundary is excluded');
  f.at(Date.parse('2026-10-23T08:00:00Z'));await restarted.tick();assert.equal(f.sends,3);
});

test('overnight slots use their saved timezone; dispatch crossing expiry is postponed',async t=>{
  const f=fixture(t);f.store.data.quotaWarmupWindows=['fiveHour'];
  f.store.data.quotaWarmupFiveHourSchedule={enabled:true,times:['22:00','01:00'],timeZone:'Asia/Singapore'};
  f.at(Date.parse('2026-10-22T13:59:00Z'));f.record=f.snapshot(40,100,0,-1);await f.service.tick();assert.equal(f.sends,0);
  f.advance(60000);await f.service.tick();assert.equal(f.sends,1);
  f.at(Date.parse('2026-10-22T21:59:00Z'));f.record=f.snapshot(40,100,0,-1);
  let admissions=0;f.service.idle=async()=>{if(++admissions===2)f.advance(60000);return true;};
  await f.service.tick();assert.equal(f.sends,1);assert.equal(f.service.state().status,'waiting-time');
});

test('invalid hours cannot partially change settings and old clients retain hours',t=>{
  const f=fixture(t),hours={enabled:true,start:'08:00',end:'23:00',timeZone:'UTC'};
  f.service.configure({enabled:false,windows:['fiveHour'],activeHours:hours});
  assert.throws(()=>f.service.configure({enabled:true,activeHours:{...hours,end:'08:00'}}),/有效/);
  assert.equal(f.service.state().enabled,false);
  f.service.configure({enabled:false,windows:['weekly']});assert.deepEqual(f.service.state().activeHours,hours);
});

test('account changes, stale quota and disabling during admission cannot send',async t=>{
  const f=fixture(t);await f.service.tick();f.record=f.snapshot(0,604800);
  f.options.idle=async()=>{f.account='B';return true;};
  const service=new QuotaWarmup(f.store,f.usage,f.options);t.after(()=>service.stop());
  await service.tick();assert.equal(f.sends,0);
  f.account='A';service.idle=async()=>{service.configure({enabled:false});return true;};
  await service.tick();assert.equal(f.sends,0);const reads=f.refreshes;await service.tick();assert.equal(f.refreshes,reads);
});

test('unknown send outcome is persisted before dispatch and never replayed',async t=>{
  const f=fixture(t);await f.service.tick();f.record=f.snapshot(0,604800);let attempts=0;
  f.service.send=async()=>{attempts++;throw Error('Connection lost');};await f.service.tick();await f.service.tick();
  assert.equal(f.service.state().status,'uncertain');assert.equal(attempts,1);
  const restarted=new QuotaWarmup(f.store,f.usage,{...f.options,send:f.service.send});t.after(()=>restarted.stop());
  await restarted.tick();assert.equal(attempts,1);
});

test('warming uses only the official account endpoint with no tools and verifies stream completion',async()=>{
  const rows=[],store={auth:()=>({tokens:{account_id:'A',access_token:'fixture'}}),models:()=>[{slug:'gpt-6.1-sol'}]};
  const usage={recordRequest:row=>rows.push(row)};
  const complete='data: '+JSON.stringify({type:'response.completed',response:{service_tier:'default',usage:{input_tokens:4,output_tokens:1}}})+'\n\n';
  await sendQuotaWarmup(store,usage,'A',new AbortController().signal,{fetchImpl:async(url,init)=>{
    assert.equal(url,'https://chatgpt.com/backend-api/codex/responses');assert.equal(init.headers['ChatGPT-Account-Id'],'A');
    const body=JSON.parse(init.body);assert.deepEqual(body.tools,[]);assert.equal(body.tool_choice,'none');assert.equal(body.store,false);assert.equal(body.model,'gpt-6.1-sol');
    return new Response(complete,{headers:{'content-type':'text/event-stream'}});
  }});
  assert.equal(rows[0].outputTokens,undefined);assert.equal(rows[0].usage.output_tokens,1);assert.equal(rows[0].errorCode,null);
  await assert.rejects(()=>sendQuotaWarmup(store,usage,'A',new AbortController().signal,{fetchImpl:async()=>new Response('data: {}\n\n',{headers:{'content-type':'text/event-stream'}})}));
  await assert.rejects(()=>sendQuotaWarmup(store,usage,'B',new AbortController().signal),/账号已变化/);
});

test('warmup probes do not flood quota history and a concurrent normal refresh retains its sample',async t=>{
  const f=fixture(t);f.store.home=f.store.dir;
  const auth={tokens:{account_id:'A',access_token:'fixture'}};f.store.auth=()=>auth;
  fs.writeFileSync(path.join(f.store.home,'auth.json'),JSON.stringify(auth));
  const response=()=>new Response(JSON.stringify({rate_limit:{secondary_window:{used_percent:20,reset_at:2_000_600_000,limit_window_seconds:604800}}}));
  const usage=new UsageService(f.store,{fetchImpl:async()=>response()});
  await usage.refresh({recordHistory:false});assert.equal(fs.existsSync(usage.historyFile),false);
  let release;usage.fetch=()=>new Promise(resolve=>{release=resolve;});
  const probe=usage.refresh({recordHistory:false}),normal=usage.refresh();release(response());
  await Promise.all([probe,normal]);
  assert.equal(fs.readFileSync(usage.historyFile,'utf8').trim().split('\n').length,1);
});

test('04/09/14/19 daily plan skips midnight; restart does not replay',async t=>{
  const f=fixture(t);f.store.data.quotaWarmupWindows=['fiveHour'];
  f.store.data.quotaWarmupFiveHourSchedule={enabled:true,times:['04:00','09:00','14:00','19:00'],timeZone:'UTC'};
  f.at(Date.parse('2026-10-22T03:59:00Z'));f.record=f.snapshot(40,100,0,-1);await f.service.tick();assert.equal(f.sends,0);
  for(const [index,hour] of ['04','09','14','19'].entries()){
    f.at(Date.parse('2026-10-22T'+hour+':00:00Z'));f.record=f.snapshot(40,100,0,-1);await f.service.tick();assert.equal(f.sends,index+1);
    f.record=f.snapshot(40,100,0,18000);await f.service.tick();assert.equal(f.sends,index+1);
  }
  const restarted=new QuotaWarmup(f.store,f.usage,f.options);t.after(()=>restarted.stop());await restarted.tick();assert.equal(f.sends,4);
  f.at(Date.parse('2026-10-23T00:00:00Z'));f.record=f.snapshot(40,100,0,-1);await restarted.tick();assert.equal(f.sends,4);
  f.at(Date.parse('2026-10-23T04:00:00Z'));await restarted.tick();assert.equal(f.sends,5);
});

test('plan waits for actual reset; a normal request covers a due slot',async t=>{
  const f=fixture(t);f.store.data.quotaWarmupWindows=['fiveHour'];
  f.store.data.quotaWarmupFiveHourSchedule={enabled:true,times:['04:00','09:00','14:00','19:00'],timeZone:'Asia/Singapore'};
  f.at(Date.parse('2026-10-22T01:00:00Z'));f.record=f.snapshot(40,100,20,600);await f.service.tick();assert.equal(f.sends,0);assert.equal(f.service.state().status,'waiting-reset');
  f.advance(600000);f.record=f.snapshot(40,100,0,-1);await f.service.tick();assert.equal(f.sends,1);
  f.at(Date.parse('2026-10-22T06:00:00Z'));f.record=f.snapshot(40,100,5,18000);await f.service.tick();assert.equal(f.sends,1);assert.equal(f.service.state().lastAttempt.state,'covered');
});

test('invalid plan/model never partially saves; older clients retain the new fields',t=>{
  const f=fixture(t),plan={enabled:true,times:['04:00','09:00','14:00','19:00'],timeZone:'UTC'};
  f.store.models=()=>[{slug:'gpt-6.1-sol'},{slug:'gpt-6-astra'},{slug:'relay::gpt-6-astra'}];
  f.service.configure({enabled:false,windows:['fiveHour'],fiveHourSchedule:plan,model:'gpt-6-astra'});
  assert.throws(()=>f.service.configure({enabled:true,fiveHourSchedule:{...plan,times:['25:00']}}),/有效/);
  assert.throws(()=>f.service.configure({enabled:true,model:'relay::gpt-6-astra'}),/官方/);assert.equal(f.service.state().enabled,false);
  f.service.configure({enabled:false,windows:['weekly']});assert.deepEqual(f.service.state().fiveHourSchedule,plan);assert.equal(f.service.state().model,'gpt-6-astra');
});

function agyFixture(t,{account='acct-a',at='2026-10-22T07:00:00Z'}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-warmup-agy-'));
  t.after(()=>{if(path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir()))throw Error('Unexpected fixture directory');fs.rmSync(dir,{recursive:true,force:true});});
  let points=[],sends=0,idle=true,time=Date.parse(at),currentAccount=account,accountHook=null;
  const history={history:async({accountId})=>({points:points.filter(point=>!accountId||point.accountId===accountId)})};
  const make=()=>new SourceWarmup({sourceId:'agy',directory:dir,history,idle:async()=>idle,send:async()=>{sends++;},defaultModel:'Gemini Helium (Low)',now:()=>time,timedWindows:true,accountId:async()=>{if(accountHook)await accountHook();return currentAccount;}});
  const warmup=make();t.after(()=>warmup.stop());
  // Real quotaOverview.history AGY shape: only key/poolId/label/remainingPercent/resetsAt.
  const win=(poolId,window,remainingPercent,resetsAt)=>({key:`${poolId}:${window}`,label:'Gemini Models',poolId,remainingPercent,resetsAt});
  const pt=(when,accountId,windows)=>({sourceId:'agy',accountId,at:new Date(when).toISOString(),windows});
  return {warmup,win,pt,restart:()=>{const next=make();t.after(()=>next.stop());return next;},set points(v){points=v;},set idle(v){idle=v;},set account(v){currentAccount=v;},set accountHook(v){accountHook=v;},at(ms){time=ms;},get sends(){return sends;}};
}

test('AGY legacy config keeps dual-window reset logic and does not replay after restart',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true});
  assert.deepEqual(f.warmup.state().windows,['fiveHour','weekly']);
  const base=[f.win('gemini-5h','5h',10,'2026-10-22T09:00:00Z'),f.win('gemini-weekly','weekly',20,'2026-10-28T09:00:00Z')];
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',base)];await f.warmup.tick();assert.equal(f.sends,0);
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[f.win('gemini-5h','5h',100,'2026-10-22T14:00:00Z'),base[1]])];
  await f.warmup.tick();assert.equal(f.sends,1);
  await f.warmup.tick();assert.equal(f.sends,1);
  const restarted=f.restart();await restarted.tick();assert.equal(f.sends,1,'restart does not replay the same reset');
});

test('AGY closed windows cannot trigger; open window reset still works',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['weekly']});
  const base=[f.win('gemini-5h','5h',10,'2026-10-22T09:00:00Z'),f.win('gemini-weekly','weekly',20,'2026-10-28T09:00:00Z')];
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',base)];await f.warmup.tick();
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[f.win('gemini-5h','5h',100,'2026-10-22T14:00:00Z'),base[1]])];
  await f.warmup.tick();assert.equal(f.sends,0,'closed fiveHour reset is ignored');
  f.points=[f.pt('2026-10-22T07:10:00Z','acct-a',[f.win('gemini-5h','5h',100,'2026-10-22T14:00:00Z'),f.win('gemini-weekly','weekly',100,'2026-11-04T09:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,1,'selected weekly reset triggers');
});

test('AGY untimed fiveHour uses reset detection and ignores closed weekly',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['fiveHour']});
  assert.equal(f.warmup.state().fiveHourSchedule.enabled,false);
  const base=[f.win('gemini-5h','5h',10,'2026-10-22T09:00:00Z'),f.win('gemini-weekly','weekly',20,'2026-10-28T09:00:00Z')];
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',base)];await f.warmup.tick();
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[base[0],f.win('gemini-weekly','weekly',100,'2026-11-04T09:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,0,'closed weekly reset is ignored');
  f.points=[f.pt('2026-10-22T07:10:00Z','acct-a',[f.win('gemini-5h','5h',100,'2026-10-22T14:00:00Z'),f.win('gemini-weekly','weekly',100,'2026-11-04T09:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,1);
});

test('AGY timed fiveHour sends once per slot, covers naturally-opened windows, survives restart',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['fiveHour','weekly'],fiveHourSchedule:{enabled:true,times:['08:00'],timeZone:'UTC'}});
  const five=(remaining,resetsAt)=>f.win('gemini-5h','5h',remaining,resetsAt);
  const weekly=f.win('gemini-weekly','weekly',50,'2026-10-28T09:00:00Z');
  f.at(Date.parse('2026-10-22T07:59:00Z'));f.points=[f.pt('2026-10-22T07:59:00Z','acct-a',[five(100,'2026-10-22T09:00:00Z'),weekly])];
  await f.warmup.tick();assert.equal(f.sends,0,'no slot due yet');
  f.at(Date.parse('2026-10-22T08:00:00Z'));await f.warmup.tick();assert.equal(f.sends,1);
  await f.warmup.tick();assert.equal(f.sends,1,'same slot is not resent');
  const restarted=f.restart();await restarted.tick();assert.equal(f.sends,1,'restart does not replay the slot');
  f.at(Date.parse('2026-10-23T08:05:00Z'));f.points=[f.pt('2026-10-23T08:05:00Z','acct-a',[five(90,'2026-10-23T13:00:00Z'),weekly])];
  await restarted.tick();assert.equal(f.sends,1,'naturally opened window covers the slot');
  assert.equal(restarted.state().lastAttempt.state,'covered');
  f.at(Date.parse('2026-10-24T08:00:00Z'));f.points=[f.pt('2026-10-24T08:00:00Z','acct-a',[five(100,'2026-10-24T10:00:00Z'),weekly])];
  await restarted.tick();assert.equal(f.sends,2,'next day slot sends again');
});

test('AGY timed slot and weekly reset in the same tick share one send',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['fiveHour','weekly'],fiveHourSchedule:{enabled:true,times:['08:00'],timeZone:'UTC'}});
  const five=(remaining,resetsAt)=>f.win('gemini-5h','5h',remaining,resetsAt);
  f.at(Date.parse('2026-10-22T07:00:00Z'));
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',[five(100,'2026-10-22T09:00:00Z'),f.win('gemini-weekly','weekly',20,'2026-10-28T09:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,0);
  f.at(Date.parse('2026-10-22T08:00:00Z'));
  f.points=[f.pt('2026-10-22T08:00:00Z','acct-a',[five(100,'2026-10-22T09:00:00Z'),f.win('gemini-weekly','weekly',100,'2026-11-04T09:00:00Z')])];
  await Promise.all([f.warmup.tick(),f.warmup.tick(),f.warmup.tick()]);
  assert.equal(f.sends,1);
  assert.deepEqual(new Set(f.warmup.state().lastAttempt.windows),new Set(['fiveHour','weekly']));
});

test('AGY account ownership isolates resets and account switch during admission aborts',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['weekly']});
  const weekly=(remaining,resetsAt)=>f.win('gemini-weekly','weekly',remaining,resetsAt);
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z')]),f.pt('2026-10-22T07:00:00Z','acct-b',[weekly(20,'2026-10-28T09:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,0);
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z')]),f.pt('2026-10-22T07:05:00Z','acct-b',[weekly(100,'2026-11-04T09:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,0,'another account reset must not trigger');
  f.points=[f.pt('2026-10-22T07:10:00Z','acct-a',[weekly(100,'2026-11-04T09:00:00Z')]),f.pt('2026-10-22T07:10:00Z','acct-b',[weekly(100,'2026-11-04T09:00:00Z')])];
  const originalIdle=f.warmup.idle;f.warmup.idle=async()=>{f.account='acct-b';return true;};
  await f.warmup.tick();assert.equal(f.sends,0,'account change during admission aborts');
  f.warmup.idle=originalIdle;f.account='acct-a';await f.warmup.tick();assert.equal(f.sends,1);
});

test('AGY configure validates windows and schedule without partial saves',async t=>{
  const f=agyFixture(t);const plan={enabled:true,times:['08:00'],timeZone:'UTC'};
  f.warmup.configure({enabled:true,windows:['fiveHour'],fiveHourSchedule:plan});
  assert.throws(()=>f.warmup.configure({enabled:false,windows:['daily']}),/窗口/);
  assert.throws(()=>f.warmup.configure({enabled:false,windows:[]}),/窗口/);
  assert.throws(()=>f.warmup.configure({enabled:false,fiveHourSchedule:{...plan,times:['25:00']}}),/有效/);
  assert.equal(f.warmup.state().enabled,true);
  assert.deepEqual(f.warmup.state().windows,['fiveHour']);
  assert.deepEqual(f.warmup.state().fiveHourSchedule,plan);
  f.warmup.configure({enabled:false});
  assert.deepEqual(f.warmup.state().windows,['fiveHour'],'older clients retain window selection');
  assert.deepEqual(f.warmup.state().fiveHourSchedule,plan,'older clients retain the plan');
});

test('OpenCode warmup keeps legacy reset-only behavior',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-warmup-oc-'));
  t.after(()=>{if(path.dirname(path.resolve(dir))!==path.resolve(os.tmpdir()))throw Error('Unexpected fixture directory');fs.rmSync(dir,{recursive:true,force:true});});
  let points=[],sends=0;
  const warmup=new SourceWarmup({sourceId:'opencode',directory:dir,history:{history:async()=>({points})},idle:async()=>true,send:async()=>{sends++;},defaultModel:'deepseek-v4.1-flash'});
  t.after(()=>warmup.stop());
  warmup.configure({enabled:true});
  assert.equal(warmup.state().windows,undefined);
  const pt=(remainingPercent)=>({sourceId:'opencode',at:new Date(Date.now()).toISOString(),windows:[{key:'go',label:'Go',remainingPercent,resetsAt:null}]});
  points=[pt(10)];await warmup.tick();assert.equal(sends,0);
  points=[pt(100)];await warmup.tick();assert.equal(sends,1);
  await warmup.tick();assert.equal(sends,1);
});

test('AGY unknown account skips the round entirely until identity appears',async t=>{
  const f=agyFixture(t,{account:null});f.warmup.configure({enabled:true,windows:['weekly']});
  const weekly=(remaining,resetsAt)=>f.win('gemini-weekly','weekly',remaining,resetsAt);
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,0,'unidentified account never triggers');
  f.account='acct-a';await f.warmup.tick();assert.equal(f.sends,0,'first identified read only baselines');
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[weekly(100,'2026-11-04T09:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,1);
});

test('AGY settings changed while waiting for idle abort this round',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['weekly']});
  const weekly=(remaining,resetsAt)=>f.win('gemini-weekly','weekly',remaining,resetsAt);
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z')])];
  await f.warmup.tick();
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[weekly(100,'2026-11-04T09:00:00Z')])];
  const originalIdle=f.warmup.idle;f.warmup.idle=async()=>{f.warmup.configure({windows:['fiveHour']});return true;};
  await f.warmup.tick();assert.equal(f.sends,0,'window selection changed during admission');
  f.warmup.idle=originalIdle;await f.warmup.tick();assert.equal(f.sends,0,'weekly stays closed under the new selection');
});

test('AGY failed readings and non-Gemini pools never trigger in configured mode',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['weekly']});
  const weekly=(remaining,resetsAt)=>f.win('gemini-weekly','weekly',remaining,resetsAt);
  const stale={...f.pt('2026-10-22T07:00:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z')]),status:'stale'};
  f.points=[stale];await f.warmup.tick();assert.equal(f.sends,0,'stale failed readings are excluded');
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z')])];await f.warmup.tick();assert.equal(f.sends,0);
  const other={key:'3p-5h:5h',label:'Claude and GPT models',poolId:'3p-5h',remainingPercent:100,resetsAt:'2026-10-22T14:00:00Z'};
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z'),other])];
  await f.warmup.tick();assert.equal(f.sends,0,'non-Gemini pool reset is excluded');
  f.points=[f.pt('2026-10-22T07:10:00Z','acct-a',[weekly(100,'2026-11-04T09:00:00Z'),other])];
  await f.warmup.tick();assert.equal(f.sends,1,'Gemini weekly reset still triggers');
});

test('AGY schedule-only config defaults to Gemini dual windows and excludes other pools',async t=>{
  const f=agyFixture(t);
  f.warmup.configure({enabled:true,fiveHourSchedule:{enabled:false,times:['08:00'],timeZone:'UTC'}});
  assert.deepEqual(f.warmup.state().windows,['fiveHour','weekly'],'absent windows defaults to both');
  const weekly=(remaining,resetsAt)=>f.win('gemini-weekly','weekly',remaining,resetsAt);
  const other=(remaining,resetsAt)=>({key:'3p-5h:5h',label:'Claude and GPT models',poolId:'3p-5h',remainingPercent:remaining,resetsAt});
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z'),other(10,'2026-10-22T09:00:00Z')])];
  await f.warmup.tick();
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z'),other(100,'2026-10-22T14:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,0,'non-Gemini pool reset does not trigger under default windows');
  f.points=[f.pt('2026-10-22T07:10:00Z','acct-a',[weekly(100,'2026-11-04T09:00:00Z'),other(100,'2026-10-22T14:00:00Z')])];
  await f.warmup.tick();assert.equal(f.sends,1,'Gemini weekly reset still triggers under defaults');
});

test('AGY fiveHour backlog from before timed mode is cleared, not sent off-slot',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['fiveHour','weekly']});
  const five=(remaining,resetsAt)=>f.win('gemini-5h','5h',remaining,resetsAt);
  const weekly=f.win('gemini-weekly','weekly',50,'2026-10-28T09:00:00Z');
  f.at(Date.parse('2026-10-22T07:00:00Z'));
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',[five(10,'2026-10-22T09:00:00Z'),weekly])];await f.warmup.tick();
  f.idle=false;f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[five(100,'2026-10-22T14:00:00Z'),weekly])];
  await f.warmup.tick();assert.equal(f.sends,0,'busy postpones the reset');
  f.warmup.configure({fiveHourSchedule:{enabled:true,times:['08:00'],timeZone:'UTC'}});f.idle=true;
  f.at(Date.parse('2026-10-22T07:30:00Z'));await f.warmup.tick();assert.equal(f.sends,0,'backlog cleared instead of sending off-slot');
  f.at(Date.parse('2026-10-22T08:00:00Z'));await f.warmup.tick();assert.equal(f.sends,1,'timed slot sends');
});

test('AGY nextFiveHourAt only appears when enabled, fiveHour selected and timed on',async t=>{
  const f=agyFixture(t);
  assert.equal(f.warmup.state().nextFiveHourAt,null);
  f.warmup.configure({enabled:true,windows:['fiveHour'],fiveHourSchedule:{enabled:true,times:['08:00'],timeZone:'UTC'}});
  assert.equal(typeof f.warmup.state().nextFiveHourAt,'number');
  f.warmup.configure({windows:['weekly']});assert.equal(f.warmup.state().nextFiveHourAt,null);
  f.warmup.configure({windows:['fiveHour'],fiveHourSchedule:{enabled:false,times:['08:00'],timeZone:'UTC'}});
  assert.equal(f.warmup.state().nextFiveHourAt,null);
  f.warmup.configure({enabled:false});assert.equal(f.warmup.state().nextFiveHourAt,null);
});

test('AGY config change during post-idle account recheck aborts the round',async t=>{
  const f=agyFixture(t);f.warmup.configure({enabled:true,windows:['weekly']});
  const weekly=(remaining,resetsAt)=>f.win('gemini-weekly','weekly',remaining,resetsAt);
  f.points=[f.pt('2026-10-22T07:00:00Z','acct-a',[weekly(20,'2026-10-28T09:00:00Z')])];await f.warmup.tick();
  f.points=[f.pt('2026-10-22T07:05:00Z','acct-a',[weekly(100,'2026-11-04T09:00:00Z')])];
  let calls=0;f.accountHook=async()=>{if(++calls===2)f.warmup.configure({windows:['fiveHour']});};
  await f.warmup.tick();assert.equal(f.sends,0,'revision checked after the await catches the change');
  f.accountHook=null;await f.warmup.tick();assert.equal(f.sends,0,'weekly closed under new selection next round too');
});

test('selected model is used exactly, recorded and never silently replaced',async()=>{
  const rows=[],store={data:{quotaWarmupModel:'gpt-6-astra'},auth:()=>({tokens:{account_id:'A',access_token:'fixture'}}),models:()=>[{slug:'gpt-6.1-sol'},{slug:'gpt-6-astra'}]};
  const usage={recordRequest:row=>rows.push(row)};
  await sendQuotaWarmup(store,usage,'A',new AbortController().signal,{fetchImpl:async(_,init)=>{
    assert.equal(JSON.parse(init.body).model,'gpt-6-astra');
    return new Response('data: '+JSON.stringify({type:'response.completed',response:{usage:{input_tokens:4,output_tokens:1}}})+'\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  assert.equal(rows[0].model,'gpt-6-astra');store.models=()=>[{slug:'gpt-6.1-sol'}];
  await assert.rejects(()=>sendQuotaWarmup(store,usage,'A',new AbortController().signal,{fetchImpl:()=>{throw Error('must not dispatch');}}),/已不可用/);
});
