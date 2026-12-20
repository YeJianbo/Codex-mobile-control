import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {AgyDesktopSessions,agySessionHarness} from '../dist/services/agyDesktopSessions.js';
import {ZcodeUsageQuota} from '../dist/services/zcodeUsageQuota.js';
import {AgyUsageQuota} from '../dist/services/agyUsageQuota.js';
import {zcodeConfigStamp} from '../dist/services/zcodeRefreshPolicy.js';

test('AGY history reads share bounded cache and invalidate on owner, sample, range and explicit refresh',async()=>{
 let owner='a',updatedAt='2026-11-05T03:00:00Z',historyReads=0;
 const windows=[{name:'Gemini',poolId:'gemini-5h',window:'5h',remainingPercent:80}];
 const service=new AgyUsageQuota({managementRequest:async route=>{
  if(route.includes('/history?')){historyReads++;await new Promise(resolve=>setImmediate(resolve));return {points:[{at:updatedAt,accountId:owner,windows}]};}
  return {sources:[{source:'agy',accounts:[{id:owner,active:true,updatedAt,windows}]}]};
 }});
 const [a,b]=await Promise.all([service.read(7),service.read(7)]);assert.equal(historyReads,1);assert.deepEqual(a,b);
 await service.read(7);assert.equal(historyReads,1);
 owner='b';assert.equal((await service.read(7)).quota.accountId,'b');assert.equal(historyReads,2);
 updatedAt='2026-11-05T03:01:00Z';await service.read(7);assert.equal(historyReads,3);
 await service.read(1);assert.equal(historyReads,4);
 await service.read(1,true);assert.equal(historyReads,5);
});

test('mobile AGY keeps independent Gemini pools, group metadata, future pools, account label and excludes legacy model balances',async()=>{
 const windows=[
  {name:'Gemini · 5h',poolId:'gemini-5h',group:'Gemini Models',description:'General Gemini models',window:'5h',remainingPercent:90},
  {name:'Gemini · 7d',poolId:'gemini-weekly',group:'Gemini Models',description:'General Gemini models',window:'weekly',remainingPercent:80},
  {name:'Gemini 4 Argon · 7d',poolId:'gemini-argon-wtu-weekly',group:'Gemini 4 Argon',description:'Argon weekly quota',window:'weekly',remainingPercent:60},
  {name:'Gemini Future · daily',poolId:'future-pool-daily',group:'Gemini Future',description:'Experimental Gemini pool',window:'daily',remainingPercent:60},
  {name:'Claude / GPT · 5h',poolId:'3p-5h',group:'Claude / GPT',window:'5h',remainingPercent:40},
  {name:'Gemini 3.5 Flash Lite',remainingPercent:100},
 ];
 let legacy=false;
 const service=new AgyUsageQuota({managementRequest:async route=>route.includes('/history?')?{points:[]}:{sources:[{source:'agy',accounts:[{id:'current',label:'current@example.test',active:true,updatedAt:'2026-11-13T05:08:00Z',windows:legacy?[windows.at(-1)]:windows}]}]}});
 const live=(await service.read()).quota;
 assert.equal(live.accountLabel,'current@example.test');
 assert.deepEqual(live.windows.map(w=>w.poolId),['gemini-5h','gemini-weekly','gemini-argon-wtu-weekly','future-pool-daily']);
 assert.equal(live.windows[0].group,'Gemini Models');assert.equal(live.windows[0].description,'General Gemini models');
 assert.equal(live.windows[2].group,'Gemini 4 Argon');assert.equal(live.windows[2].description,'Argon weekly quota');
 assert.equal(live.windows[3].group,'Gemini Future');assert.equal(live.windows[3].description,'Experimental Gemini pool');
 legacy=true;const old=(await service.read()).quota;assert.equal(old.windows.length,0);assert.equal(old.stale,true);assert.match(old.reason,/旧版逐模型/);
});

test('AGY reads the requested desktop summary and identifies pruned mirrors without hiding CLI histories',async()=>{
 assert.equal(agySessionHarness({session:'native-id-different-from-gateway-id'}),'antigravity');
 assert.equal(agySessionHarness({transport:'cli'}),'antigravity');
 assert.equal(agySessionHarness({transport:'acp'}),'antigravity');
 assert.equal(agySessionHarness(),'agy-desktop');
 assert.equal(agySessionHarness({}),'agy-desktop');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agy-mirrors-')),previous=process.env.USERPROFILE;
 process.env.USERPROFILE=dir;
 try{
  const root=path.join(dir,'.gemini','antigravity');fs.mkdirSync(path.join(root,'conversations'),{recursive:true});
  const db=new DatabaseSync(path.join(root,'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,preview TEXT,step_count INTEGER,last_modified_time TEXT,last_user_input_time TEXT,workspace_uris TEXT,status TEXT,source TEXT,killed INTEGER,not_fully_idle INTEGER,winning_conversation_id TEXT,nesting_depth INTEGER,parent_conversation_id TEXT)`);
  for(const [id,title] of [['aaaaaaaa-aaaa','newest'],['bbbbbbbb-bbbb','requested'],['cccccccc-cccc','pruned'],['dddddddd-dddd','CLI']]){
   db.prepare("INSERT INTO conversation_summaries(conversation_id,title,step_count,last_modified_time,source) VALUES (?,?,1,'2026-11-05 01:00:00+00:00','DESKTOP')").run(id,title);
  }
  db.close();
  for(const id of ['aaaaaaaa-aaaa','bbbbbbbb-bbbb'])new DatabaseSync(path.join(root,'conversations',id+'.db')).close();
  const cli=path.join(dir,'.gemini','antigravity-cli','conversations');fs.mkdirSync(cli,{recursive:true});fs.writeFileSync(path.join(cli,'dddddddd-dddd.db'),'');
  const service=new AgyDesktopSessions();assert.equal(service.list().length,2);
  assert.equal((await service.readAsync('antigravity-bbbbbbbb-bbbb')).thread.title,'requested');
  assert.equal(service.isUnavailableMirror('antigravity-cccccccc-cccc'),true);
  assert.equal(service.isUnavailableMirror('antigravity-dddddddd-dddd'),false);
  assert.equal(service.isUnavailableMirror('antigravity-new-session'),false);
  const existsSync=fs.existsSync;let probes=0;
  fs.existsSync=(...args)=>{probes++;return existsSync(...args);};
  try{
   assert.equal(service.list().length,2);
   for(let i=0;i<1000;i++)assert.equal(service.isUnavailableMirror('antigravity-cccccccc-cccc'),true);
   assert.equal(probes,1,'one summary check per snapshot; mirror membership never probes the disk');
  }finally{fs.existsSync=existsSync;}
 }finally{if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;fs.rmSync(dir,{recursive:true,force:true});}
});

test('mobile ZCode usage includes both native subscription lanes and keeps quota failure separate from tokens',async()=>{
 const calls=[],accounts=[{id:'coding',plan:'Coding Plan',windows:[{name:'5h',remainingPercent:90}]},{id:'start',plan:'Start Plan',windows:[],reason:'额度尚未生效'}];
 const service=new ZcodeUsageQuota({managementRequest:async route=>{calls.push(route);return {sources:[{source:'zcode',accounts}]};}});
 // The adapter now emits the unified account shape; the provider-specific
 // fields the phone still reads (id/plan/windows[].remainingPercent) survive.
 const rows=(await service.read()).accounts;
 assert.deepEqual(rows.map(row=>row.id),['coding','start']);
 assert.equal(rows[0].plan,'Coding Plan');
 assert.equal(rows[0].windows[0].remainingPercent,90);
 assert.equal(rows[1].reason,'额度尚未生效');
 assert.deepEqual(calls,['/api/quota-overview?source=zcode']);
 const failed=new ZcodeUsageQuota({managementRequest:async()=>{throw Error('offline');}});
 assert.equal((await failed.read()).reason,'offline');
 const boundary=Date.parse('2026-11-05T23:00:00+08:00');assert.notEqual(zcodeConfigStamp(boundary-1),zcodeConfigStamp(boundary));
});

test('mobile AGY shares Web Gemini samples and history without starting a model or mixing account owners',async()=>{
 const calls=[],at='2026-11-05T03:12:48.269Z';
 const windows=[{name:'Gemini · 7d',poolId:'gemini-weekly',window:'weekly',remainingPercent:69.99,resetsAt:'2026-11-07T05:00:41Z'},
  {name:'Gemini · 5h',poolId:'gemini-5h',window:'5h',remainingPercent:90.48},
  {name:'Claude / GPT · 5h',poolId:'3p-5h',window:'5h',remainingPercent:100}];
 const service=new AgyUsageQuota({managementRequest:async route=>{
  calls.push(route);
  if(route.startsWith('/api/agy/history?'))return {points:[{at,accountId:'current',windows},{at,accountId:'other',windows},{at,accountId:null,windows}]};
  return {sources:[{source:'agy',accounts:[{id:'other',active:false,windows:[]},{id:'current',active:true,configured:true,updatedAt:at,windows}]}]};
 }});
 const result=await service.read(7);
 assert.equal(result.quota.accountId,'current');assert.equal(result.quota.updatedAt,at);
 assert.deepEqual(result.quota.windows.map(row=>row.remainingPercent),[69.99,90.48]);
 assert.deepEqual(result.quota.windows.map(row=>row.durationMins),[10080,300]);
 assert.equal(result.quota.windows[0].resetsAt,Date.parse(windows[0].resetsAt)/1000);
 assert.equal(result.quotaTrend.length,2);assert.equal(new Set(result.quotaTrend.map(row=>row.seriesId)).size,2);
 assert.equal(result.quotaTrend[0].at,Date.parse(at));assert.equal(result.quota.stale,false);
 assert.deepEqual(calls,['/api/quota-overview?source=agy','/api/agy/history?accountId=current&days=7']);
});

test('mobile AGY explicit refresh uses the console job and history failure preserves current quota',async()=>{
 const calls=[];
 const service=new AgyUsageQuota({managementRequest:async(route,body)=>{
  calls.push([route,body]);
  if(route.includes('/refresh'))return {accepted:true};
  if(route.includes('/history?'))throw Error('history offline');
  return {sources:[{source:'agy',accounts:[{id:'current',active:true,updatedAt:'2026-11-05T03:00:00Z',windows:[{name:'Gemini · 5h',poolId:'gemini-5h',window:'5h',remainingPercent:90}]}]}]};
 }});
 const result=await service.read(1,true);
 assert.deepEqual(calls[0],['/api/quota-overview/refresh',{source:'agy'}]);
 assert.equal(result.quota.windows[0].remainingPercent,90);assert.equal(result.quota.stale,false);
 assert.ok(result.quotaTrendError);
});

test('mobile AGY reads desktop Gemini quota separately from the CLI refresh error',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'agy-target-quota-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 try{
  fs.writeFileSync(path.join(home,'agy-cli-profile.json'),JSON.stringify({enabled:true}));
  const windows=[{name:'Gemini · 5h',poolId:'gemini-5h',window:'5h',remainingPercent:90}];
  const service=new AgyUsageQuota({managementRequest:async route=>route.includes('/history?')?{points:[]}:{sources:[
   {source:'agy',targetErrors:{cli:'CLI 尚未登录'},accounts:[{id:'desktop',targets:['desktop'],windows}]},
  ]}});
  const desktop=(await service.read(7,false,'antigravity::desktop/')).quota;
  assert.equal(desktop.accountTarget,'desktop');assert.equal(desktop.stale,false);assert.equal(desktop.reason,null);
  assert.equal(desktop.windows[0].remainingPercent,90);
  const cli=(await service.read()).quota;
  assert.equal(cli.accountTarget,'cli');assert.equal(cli.reason,'CLI 尚未登录');assert.deepEqual(cli.windows,[]);
 }finally{
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  fs.rmSync(home,{recursive:true,force:true});
 }
});

test('AGY desktop history separates PlannerResponse thinking into reasoning.summary while keeping answer and tools intact across reloads',async()=>{
 const varint=n=>{const out=[];let v=n;while(v>=0x80){out.push((v&0x7f)|0x80);v>>>=7;}out.push(v);return Buffer.from(out);};
 const bytes=(field,value)=>{const buf=Buffer.isBuffer(value)?value:Buffer.from(value,'utf8');return Buffer.concat([varint((field<<3)|2),varint(buf.length),buf]);};
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agy-desktop-thinking-')),previous=process.env.USERPROFILE;
 process.env.USERPROFILE=dir;
 try{
  const root=path.join(dir,'.gemini','antigravity');fs.mkdirSync(path.join(root,'conversations'),{recursive:true});
  const sdb=new DatabaseSync(path.join(root,'conversation_summaries.db'));
  sdb.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,preview TEXT,step_count INTEGER,last_modified_time TEXT,last_user_input_time TEXT,workspace_uris TEXT,status TEXT,source TEXT,killed INTEGER,not_fully_idle INTEGER,winning_conversation_id TEXT,nesting_depth INTEGER,parent_conversation_id TEXT)`);
  sdb.prepare("INSERT INTO conversation_summaries(conversation_id,title,step_count,last_modified_time,source) VALUES ('11111111-1111','think test',2,'2026-11-13 05:00:00+00:00','DESKTOP')").run();
  sdb.close();
  const cdb=new DatabaseSync(path.join(root,'conversations','11111111-1111.db'));
  cdb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_payload BLOB);');
  cdb.prepare('INSERT INTO steps VALUES(0,14,3,?)').run(bytes(19,bytes(2,'问题')));
  cdb.prepare('INSERT INTO steps VALUES(1,15,3,?)').run(bytes(20,Buffer.concat([bytes(1,'桌面公开答案'),bytes(3,'桌面内部思考'),bytes(7,Buffer.concat([bytes(2,'view_file'),bytes(3,'{"path":"a.ts"}')]))])));
  cdb.close();
  const service=new AgyDesktopSessions();
  const first=(await service.readAsync('antigravity-11111111-1111')).events;
  const second=(await service.readAsync('antigravity-11111111-1111')).events;
  assert.deepEqual(second,first);
  assert.equal(first.find(e=>e.type==='user.message').text,'问题');
  const reasoning=first.filter(e=>e.type==='reasoning.summary');
  const messages=first.filter(e=>e.type==='message.delta');
  const tools=first.filter(e=>e.type==='tool.started');
  assert.equal(reasoning.length,1);assert.equal(reasoning[0].text,'桌面内部思考');assert.equal(reasoning[0].textComplete,true);
  assert.equal(messages.length,1);assert.equal(messages[0].text,'桌面公开答案');
  assert.equal(tools.length,1);assert.equal(tools[0].title,'查看文件 · a.ts');
 }finally{if(previous===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previous;fs.rmSync(dir,{recursive:true,force:true});}
});
