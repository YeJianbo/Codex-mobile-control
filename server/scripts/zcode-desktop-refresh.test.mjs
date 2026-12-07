import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {zcodeRefreshBoundary,ZcodeDesktopDailyRefresh} from '../../components/local-console/src/zcode-desktop-refresh.mjs';
import {refreshWorkspaceKey} from '../dist/services/zcodeDesktopRefreshProtocol.js';
import {zcodeEntitlementBoundary} from '../dist/services/zcodeDesktopRefreshState.js';
import {refreshZcodeLocalAccount} from '../dist/services/zcodeDesktopRefresh.js';
import {WebSocketServer} from 'ws';

const at=value=>Date.parse(value+'+08:00');
test('23:00 boundary and overnight catch-up use the same grant day',()=>{
 const boundary=at('2026-11-05T23:00:00');
 assert.equal(zcodeRefreshBoundary(boundary-1),null);
 assert.equal(zcodeRefreshBoundary(boundary),boundary);
 assert.equal(zcodeRefreshBoundary(at('2026-11-06T02:00:00')),boundary);
 assert.equal(zcodeRefreshBoundary(at('2026-11-06T07:00:00')),null);
 assert.equal(zcodeRefreshBoundary(at('2026-11-06T23:00:00')),boundary+86400000);
 assert.equal(zcodeEntitlementBoundary(at('2026-11-06T02:00:00')),boundary);
 assert.equal(zcodeEntitlementBoundary(at('2026-11-06T23:00:00')),boundary+86400000);
});

test('refresh uses a live local workspace identity and never resumes a remote task',()=>{
 const workspaces=[{kind:'remote',workspaceIdentity:'remote:1',workspacePath:'/project',connectionState:'connected'},
  {kind:'local',workspaceIdentity:' local:current ',workspacePath:'F:\\project'}];
 assert.equal(refreshWorkspaceKey({workspaces,initialViewState:{activeWorkspaceKey:'remote:1'}}),'local:current');
 assert.throws(()=>refreshWorkspaceKey({workspaces:workspaces.slice(0,1)}),/没有可附加/);
});

test('supervisor observes completion written by a manual native refresh',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'zcode-refresh-'));
 try{
  let calls=0;const now=at('2026-11-05T23:00:00'),file=path.join(dir,'state.json');
  const daily=new ZcodeDesktopDailyRefresh({file,now:()=>now,refresh:async()=>{calls++;throw Error('offline');}});
  await daily.tick();
  await fs.writeFile(file,JSON.stringify({boundary:now,completedAt:now+1,result:{startPlanSelectable:true}}));
  await daily.tick();assert.equal(calls,1);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('daily native refresh persists verified success and deduplicates after restart',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'zcode-refresh-'));
 try{
  const file=path.join(dir,'state.json');let calls=0,clock=at('2026-11-05T23:00:00');
  const options={file,now:()=>clock,refresh:async()=>{calls++;return{startPlanSelectable:true};}};
  const first=new ZcodeDesktopDailyRefresh(options);
  await Promise.all([first.tick(),first.tick()]);assert.equal(calls,1);
  clock+=3600000;await new ZcodeDesktopDailyRefresh(options).tick();assert.equal(calls,1);
  clock=at('2026-11-06T23:00:00');await first.tick();assert.equal(calls,2);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('offline or unconfirmed refresh retries without recording success',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'zcode-refresh-'));
 try{
  let calls=0,clock=at('2026-11-05T23:00:00');const events=[];
  const file=path.join(dir,'state.json');
  const daily=new ZcodeDesktopDailyRefresh({file,now:()=>clock,log:(...value)=>events.push(value),refresh:async()=>{calls++;if(calls<3)throw Error('offline');return{startPlanSelectable:false};}});
  await daily.tick();assert.equal(calls,1);assert.equal(daily.state.completedAt,undefined);
  await daily.tick();assert.equal(calls,1);
  clock+=30000;await daily.tick();assert.equal(calls,2);assert.equal(events.length,1);
  clock+=60000;await daily.tick();assert.equal(calls,3);assert.equal(daily.state.completedAt,undefined);
  assert.match(JSON.parse(await fs.readFile(file,'utf8')).error,/未确认/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('official account refresh verifies local catalogs without remote control or model execution',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'zcode-local-refresh-'));
 const keys=['CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG','ZCODE_DATA_BASE_DIR','ZCODE_APP_VERSION'];
 const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
 const home=path.join(dir,'.zcode','v2'),builtin=path.join(dir,'builtin.json'),config=path.join(dir,'config.json');
 const platform=({win32:'windows',darwin:'macos',linux:'linux'})[process.platform]||process.platform;
 const active=path.join(home,'runtime','provider',platform+'-'+(process.arch==='x64'?'x86_64':process.arch),'3.17.2','endpoint-'+createHash('sha256').update('https://zcode.z.ai').digest('hex').slice(0,32),'zcode-builtin.json');
 const providerId='account:bigmodel-start-plan',modelId='GLM-5.3-Flash',cwd=path.join(dir,'project');
 await fs.mkdir(home,{recursive:true});
 await fs.writeFile(builtin,JSON.stringify({revision:1,config:{providerConfigRules:{providerRules:[{providerId,config:{access:{type:'zhipu-account',accountType:'bigmodel',mode:'start-plan'},builtinModelIds:[modelId]}}]}}}));
 await fs.mkdir(path.dirname(active),{recursive:true});await fs.copyFile(builtin,active);
 await fs.writeFile(path.join(home,'setting.json'),JSON.stringify({providerFamilyDomain:'bigmodel'}));
 await fs.writeFile(path.join(home,'credentials.json'),JSON.stringify({'oauth:active_provider':'bigmodel','oauth:bigmodel:user_info':JSON.stringify({id:'fixture'}),zcodejwttoken:'fixture-local-refresh'}));
 await fs.writeFile(config,JSON.stringify({enabled:true,env:{ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:builtin}}));
 process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=config;process.env.ZCODE_DATA_BASE_DIR=dir;process.env.ZCODE_APP_VERSION='3.17.2';
 let entitled=true,selectable=true,revisionMatches=true,running=true,advertiseConfig=true,updateStatus='received';
 const urls=[],calls=[],server=new WebSocketServer({host:'127.0.0.1',port:0});
 await new Promise(resolve=>server.once('listening',resolve));
 await fs.writeFile(path.join(dir,'endpoint.json'),JSON.stringify({url:`ws://127.0.0.1:${server.address().port}`,token:'fixture-local-refresh-token-1234567890'}));
 t.mock.method(globalThis,'fetch',async url=>{
  urls.push(String(url));
  assert(String(url).startsWith('https://zcode.z.ai/api/v1/zcode-plan/billing/balance?'));
  return {ok:true,json:async()=>({code:0,data:{server_time:Date.now()/1000,plans:entitled?[{plan_id:'start-plan',status:'active'}]:[],balances:entitled?[{plan_id:'start-plan',capabilities:['model:'+modelId]}]:[]}})};
 });
 server.on('connection',socket=>{
  let creating;
  socket.on('message',raw=>{
   const value=JSON.parse(raw);
   if(value.type==='status')return socket.send(JSON.stringify({type:'status',runtimes:[{cwd,providerConfigFile:advertiseConfig?active:undefined,pid:running?123:null},{cwd:path.join(dir,'sleeping'),pid:null}]}));
   if(value.type==='attach'){calls.push(value);return socket.send(JSON.stringify({type:'attached',pid:123}));}
   if(value.id==='refresh-preferences'){
    calls.push({method:'preferences-response',result:value.result});
    return socket.send(JSON.stringify({id:creating.id,result:{settings:{model:{available:selectable?[{ref:{providerId,modelId}}]:[]}}}}));
   }
   calls.push(value);
   if(value.method==='provider/updateAccountConfig'){
    assert.equal(value.params.basedOnZCodeBuiltinRevision,'zcode-builtin:1:'+createHash('sha256').update(path.resolve(active)).digest('hex'),'account revision must use the runtime active config path, even when bundled content matches');
    return socket.send(JSON.stringify({id:value.id,result:{status:updateStatus,receivedRevision:revisionMatches?value.params.revision:'stale'}}));
   }
   if(value.method==='session/create'){creating=value;return socket.send(JSON.stringify({id:'refresh-preferences',method:'session/requestRuntimePreferences',params:{sessionId:value.params.sessionId}}));}
   if(value.method==='session/close')return socket.send(JSON.stringify({id:value.id,result:{closed:true}}));
   socket.send(JSON.stringify({id:value.id,error:{code:-32601,message:'unexpected method'}}));
  });
 });
 try{
  const result=await refreshZcodeLocalAccount();
  assert.equal(result.source,'official-account-api');assert.equal(result.target,'local-runtime');assert.equal(result.startPlanSelectable,true);assert.equal(result.runtimes.length,1);
  assert.equal(result.nativeSchedulerVerified,false,'shared-runtime verification does not verify the Desktop Host scheduler');
  assert.deepEqual(calls.filter(row=>row.method).map(row=>row.method),['provider/updateAccountConfig','session/create','preferences-response','session/close']);
  assert.equal(calls.find(row=>row.method==='session/create').params.persistence,'deferred');
  assert(calls.filter(row=>row.type==='attach').every(row=>row.cwd===cwd));
  updateStatus='unchanged';
  assert.equal((await refreshZcodeLocalAccount()).startPlanSelectable,true,'an unchanged acknowledged revision still requires catalog verification');
  advertiseConfig=false;
  assert.equal((await refreshZcodeLocalAccount()).runtimes[0].providerConfigFile,active,'already-running bridges use the official version/endpoint active cache, not the bundled template');
  advertiseConfig=true;
  selectable=false;
  await assert.rejects(refreshZcodeLocalAccount(),/目录尚未确认/);
  assert.equal(calls.at(-1).method,'session/close','failed catalog checks release their deferred session');
  revisionMatches=false;const before=calls.length;
  await assert.rejects(refreshZcodeLocalAccount(),/未确认账号配置版本/);
  assert(!calls.slice(before).some(row=>row.method==='session/create'));
  running=false;
  await assert.rejects(refreshZcodeLocalAccount(),/等待本地运行时/);
  running=true;entitled=false;const attachments=calls.filter(row=>row.type==='attach').length;
  await assert.rejects(refreshZcodeLocalAccount(),/官方账号接口尚未确认/);
  assert.equal(calls.filter(row=>row.type==='attach').length,attachments);
  assert.equal(urls.length,6,'every live refresh bypasses the previous entitlement cache; offline status does not query account APIs');
 }finally{
  for(const socket of server.clients)socket.terminate();
  await new Promise(resolve=>server.close(resolve));
  for(const key of keys)if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];
  await fs.rm(dir,{recursive:true,force:true});
 }
});
