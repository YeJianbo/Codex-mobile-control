import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {AgyUsageReader,agyQuotaWindows} from '../src/services/agyUsage.ts';
import {normalizeAgyAcpLegacyTokens} from '../src/routes/usage.ts';
const record={status:'SUCCESS',command:{name:'usage',data:{groups:[{name:'Gemini Models',buckets:[{window:'5h',remaining_fraction:.09,reset_time:'2026-10-18T03:45:27Z'},{window:'weekly',remaining_fraction:1}]},{name:'Claude and GPT models',buckets:[{window:'5h',remaining_fraction:.5}]}]}}};
test('AGY quota keeps exact fractions, reset times and model group; caches concurrent reads and stale failures',async()=>{
  const rows=agyQuotaWindows(record);assert.equal(rows[0].durationMins,300);assert.equal(rows[0].remainingPercent,9);assert.equal(rows[0].resetsAt,Date.parse('2026-10-18T03:45:27Z')/1000);assert.equal(rows[1].durationMins,10080);
  let calls=0,failed=false;const reader=new AgyUsageReader(async()=>'agy',async(_command,args)=>{calls++;assert.deepEqual(args,['-p','/usage','--output-format','json']);await new Promise(r=>setTimeout(r,5));if(failed)throw Error('timeout');return {exitCode:0,stdout:JSON.stringify(record)};});
  const [gemini,claude]=await Promise.all([reader.read('antigravity::gemini-next'),reader.read('claude-opus')]);assert.equal(calls,1);assert.equal(gemini.windows.length,2);assert.equal(claude.windows.length,1);assert.equal(claude.windows[0].remainingPercent,50);assert.equal(gemini.stale,false);
  assert.deepEqual(await reader.read('gemini-next'),gemini);assert.equal(calls,1);
  const clock=Date.now;Date.now=()=>clock()+120000;
  try{failed=true;await reader.read('gemini-next');await new Promise(r=>setTimeout(r,10));const stale=await reader.read('gemini-next');assert.equal(stale.stale,true);assert.deepEqual(stale.windows,gemini.windows);assert.equal(calls,2);}finally{Date.now=clock;}
  assert.throws(()=>agyQuotaWindows({status:'FAILED'}));assert.deepEqual(agyQuotaWindows({status:'SUCCESS',command:{name:'usage',data:{groups:[{buckets:[{remaining_fraction:2},{remaining_fraction:'0.2'}]}]}}}),[]);
});

test('AGY model routes keep paid and Flash quota caches and concurrent refreshes separate',async()=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'agy-quota-routing-'));
 const beforeHome=process.env.CODEX_MOBILE_CONTROL_HOME,beforeProfile=process.env.USERPROFILE;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;process.env.USERPROFILE=home;
 try{
  await fs.mkdir(path.join(home,'.gemini','antigravity-cli'),{recursive:true});
  await fs.writeFile(path.join(home,'.gemini','antigravity-cli','antigravity-oauth-token'),'{}');
  await fs.writeFile(path.join(home,'agy-cli-profile.json'),JSON.stringify({enabled:true,systemModels:['gemini-4-argon','gemini-4-hydrogen']}));
  const calls=[];
  const reader=new AgyUsageReader(async()=>'agy',async(_command,_args,options)=>{
   const paid=options.env.SSH_TTY==='';calls.push(paid?'paid':'flash');
   return {exitCode:0,stdout:JSON.stringify({status:'SUCCESS',command:{name:'usage',data:{groups:[{name:'Gemini Models',buckets:[{window:'5h',remaining_fraction:paid?.8:.2}]}]}}})};
  });
  const [paid,flash]=await Promise.all([reader.read('antigravity::gemini-4-argon'),reader.read('antigravity::gemini-3.8-flash')]);
  assert.equal(paid.windows[0].remainingPercent,80);assert.equal(flash.windows[0].remainingPercent,20);
  assert.equal((await reader.read('antigravity::gemini-4-hydrogen')).windows[0].remainingPercent,80);
  assert.deepEqual(calls.sort(),['flash','paid']);
 }finally{
  if(beforeHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=beforeHome;
  if(beforeProfile===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=beforeProfile;
  await fs.rm(home,{recursive:true,force:true});
 }
});

test('AGY-ACP legacy meta fallback folds cached reads into input and preserves cache-in-input snapshots',()=>{
 const legacy={input:5407545,cached:123186337,output:401965,total:5809510,context:396873,last:5016061,contextWindow:1048576};
 const repaired=normalizeAgyAcpLegacyTokens({transport:'acp'},legacy);
 assert.equal(repaired.input,128593882);
 assert.equal(repaired.cached,123186337);
 assert.equal(repaired.output,401965);
 assert.equal(repaired.total,128995847);
 assert.equal(repaired.last,396873);
 const alreadyMarked={input:128593882,cached:123186337,output:401965,total:128995847,context:396873,last:396873,contextWindow:1048576};
 assert.deepEqual(normalizeAgyAcpLegacyTokens({transport:'acp',tokensAccounting:'cache-in-input'},alreadyMarked),alreadyMarked);
 assert.deepEqual(normalizeAgyAcpLegacyTokens({transport:'cli'},legacy),legacy);
});
