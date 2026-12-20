import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {z} from 'zod';
import {LocalConsoleClient,consoleState,consoleStatistics,mergeUsagePartsAsync,registerLocalConsole} from '../src/services/localConsole.ts';
import {registerMobileStatistics} from '../src/services/mobileStatistics.ts';

const token='a'.repeat(64);
const state={version:'0.12.0',config:{model:'example',provider:'openai',nativeCatalog:true},catalogRefresh:{automatic:true,intervalHours:6,added:['new-model']},models:[{id:'example',name:'Example',context:128000,official:true,enabled:true}],metrics:{requests:4,errors:1,activeRequests:0},accounts:{access_token:'private-account'},providers:[{key:'private-provider'}],home:'private-home',events:[{message:'private-event'}]};
const json=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
const usageModel=(id,provider,overrides={})=>({id,provider,billingMode:null,input:100,cached:0,cacheWrite:0,output:20,reasoning:null,total:120,records:1,usd:null,cny:null,credits:null,peakCredits:null,offPeakCredits:null,includedRecords:0,actualUsd:null,estimatedUsd:null,unpricedRecords:0,...overrides});
const usagePoint=(model,overrides={})=>({date:'2026-11-15',hour:'2026-11-15T08',model,input:100,cached:0,cacheWrite:0,output:20,reasoning:null,total:120,records:1,...overrides});
const usagePart=(source,models,{series=[{date:'2026-11-15',input:100,cached:0,cacheWrite:0,output:20,reasoning:null,total:120,records:1,activeMinutes:null}],modelSeries=models.map(row=>usagePoint(row.id)),totals={input:100,output:20,total:120,records:1},...overrides}={})=>({source,range:'week',since:1,until:2,totals,series,models,modelSeries,index:{},coverage:{available:true},cost:{},...overrides});

test('mobile request records resolve their native scope inside the gateway',async()=>{
 const app=Fastify(),calls=[];
 registerMobileStatistics(app,{managementRequest:async route=>{calls.push(route);return {rows:[]};}},async id=>{
  assert.equal(id,'zcode-mobile-a');return {source:'zcode',nativeSessionId:'native-a'};
 });
 try{
  const endpoint='/api/mobile-management/statistics/requests';
  assert.equal((await app.inject(endpoint+'?threadId=zcode-mobile-a&limit=17')).statusCode,200);
  const params=new URL(calls[0],'http://test').searchParams;
  assert.equal(params.get('range'),'all');assert.equal(params.get('limit'),'17');
  assert.equal(params.get('threadId'),'zcode-mobile-a');assert.equal(params.get('sessionSource'),'zcode');
  assert.equal(params.get('nativeSessionId'),'native-a');
  assert.equal((await app.inject(endpoint+'?threadId=zcode-mobile-a&nativeSessionId=forged')).statusCode,400);
  assert.equal((await app.inject(endpoint+'?range=all')).statusCode,400);
  assert.equal(calls.length,1);
 }finally{await app.close();}
});

test('mobile token details combine effort variants before applying the row limit and retain tiers',async()=>{
 const app=Fastify();
 const group=(effort,tier,input,cached,output)=>({model:'gemini-4-hydrogen',effort,tier,input,cached,output,total:input+output,samples:1,cost:{usd:.5,pricedSamples:1}});
 registerMobileStatistics(app,{managementRequest:async()=>({totals:{},tokens:{totals:{},groups:[group('high','standard',100,60,20),group('medium','standard',200,100,30),group('high','fast',20,10,5)]}})});
 try{
  const response=await app.inject('/api/mobile-management/statistics/tokens?source=codex');assert.equal(response.statusCode,200);
  const {dimensions}=response.json();assert.equal(dimensions.length,2);
  const standard=dimensions.find(row=>row.tier==='standard');assert.equal(standard.total,350);assert.equal(standard.samples,2);assert.equal(standard.cached,160);assert.equal(standard.cacheHitRate,160/300);assert.equal(standard.cost.usd,1);assert.equal(standard.effort,undefined);
 }finally{await app.close();}
});

test('simultaneous mobile token reads share one query only when all filters match',async()=>{
 const app=Fastify(),calls=[];
 let finish;const wait=new Promise(resolve=>{finish=resolve;});
 registerMobileStatistics(app,{managementRequest:async route=>{
  calls.push(route);await wait;return {totals:{},tokens:{totals:{}}};
 }});
 try{
  const endpoint='/api/mobile-management/statistics/tokens?source=codex&range=';
  const reads=Promise.all([app.inject(endpoint+'today'),app.inject(endpoint+'today'),app.inject(endpoint+'week')]);
  await new Promise(resolve=>setTimeout(resolve,35));
  assert.equal(calls.filter(route=>route.includes('range=today')).length,1);
  assert.equal(calls.filter(route=>route.includes('range=week')).length,1);
  finish();assert((await reads).every(response=>response.statusCode===200));
  assert.equal((await app.inject(endpoint+'today')).statusCode,200);
  assert.equal(calls.length,3);
 }finally{finish();await app.close();}
});

test('live all-source usage returns a complete snapshot while one slow refresh runs',async t=>{
 const app=Fastify(),at=new Date(2026,11,8,5).getTime();
 t.mock.timers.enable({apis:['Date'],now:at});
 let calls=0,finish,wait,opencodeStale=false;
 registerMobileStatistics(app,{managementRequest:async route=>{
  calls++;
  const isOpenCode=route.includes('source=opencode');
  if(isOpenCode&&wait)await wait;
  return {totals:{input:10,output:2},tokens:{totals:{input:10,output:2}},...(isOpenCode?{freshness:{stale:opencodeStale}}:{})};
 }});
 try{
  const endpoint='/api/mobile-management/statistics/tokens?range=today';
  const complete=(await app.inject(endpoint)).json();
  const count=calls;
  assert.deepEqual(complete.failedSources,[]);
  assert.deepEqual((await app.inject(endpoint)).json(),complete);
  assert.equal(calls,count);
  t.mock.timers.setTime(at+6000);
  wait=new Promise(resolve=>{finish=resolve;});
  opencodeStale=true;
  const responses=await Promise.all([app.inject(endpoint),app.inject(endpoint)]);
  assert(responses.every(response=>response.json().refreshing===true));
  assert(responses.every(response=>response.json().updatedAt===complete.updatedAt));
  assert.equal(calls,count*2);
  finish();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await app.inject(endpoint)).json().updatedAt,complete.updatedAt);
  t.mock.timers.setTime(at+121000);
  assert.deepEqual((await app.inject(endpoint)).json().staleSources,['opencode']);
 }finally{finish?.();await app.close();}
});

test('yesterday survives a gateway restart and serves its complete snapshot during a failed refresh',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'yesterday-tokens-'));
 const previous=process.env.CODEX_MOBILE_CONTROL_HOME;
 process.env.CODEX_MOBILE_CONTROL_HOME=directory;
 t.mock.timers.enable({apis:['Date'],now:new Date(2026,11,5,12)});
 const endpoint='/api/mobile-management/statistics/tokens?range=yesterday';
 let calls=0,failPi=true,pausePi;
 const client={managementRequest:async route=>{
  calls++;
  if(route.includes('source=pi')){
   if(pausePi)await pausePi;
   if(failPi)throw Object.assign(new Error('Pi unavailable'),{status:503});
  }
  return {totals:{input:10,output:2},tokens:{totals:{input:10,output:2}}};
 }};
 let app=Fastify();
 registerMobileStatistics(app,client);
 try{
  assert.deepEqual((await app.inject(endpoint)).json().failedSources,['pi']);
  failPi=false;
  const saved=(await app.inject(endpoint)).json();
  assert.deepEqual(saved.failedSources,[]);
  assert.equal(calls,20);
  assert.deepEqual((await app.inject(endpoint)).json(),saved);
  assert.equal(calls,20);
  await app.close();
  app=Fastify();
  registerMobileStatistics(app,client);
  assert.deepEqual((await app.inject(endpoint)).json(),saved);
  assert.equal(calls,20);
  assert.equal((await app.inject(endpoint+'&pricing=api')).statusCode,200);
  assert.equal(calls,30);

  t.mock.timers.setTime(new Date(2026,11,5,13,1).getTime());
  let finish;
  pausePi=new Promise(resolve=>{finish=resolve;});
  failPi=true;
  try{
   assert.deepEqual((await app.inject(endpoint)).json(),saved);
   assert.deepEqual((await app.inject(endpoint)).json(),saved);
   assert.equal(calls,40,'a stale hit starts a single background read');
  }finally{finish();}
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual((await app.inject(endpoint)).json(),saved,'partial data cannot overwrite the snapshot');
  assert.equal(calls,40);
  t.mock.timers.setTime(new Date(2026,11,6,0,1).getTime());
  assert.deepEqual((await app.inject(endpoint)).json().failedSources,['pi']);
  assert.equal(calls,50,'a new local day cannot reuse the preceding yesterday');
 }finally{
  await app.close();
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;
  else process.env.CODEX_MOBILE_CONTROL_HOME=previous;
  fs.rmSync(directory,{recursive:true,force:true});
 }
});

test('mobile token-page speed summaries omit the separate speed page details',async()=>{
 const app=Fastify(),calls=[];
 registerMobileStatistics(app,{managementRequest:async route=>{
  calls.push(route);return {groups:[{model:'m',provider:'p',outputTokens:200,durationMs:1000,sessions:[{id:'session'}]}],recent:[{model:'m'}]};
 }});
 try{
  const endpoint='/api/mobile-management/statistics/speed?source=native&range=today';
  const response=await app.inject(endpoint+'&detail=summary');
  assert.equal(response.statusCode,200);assert.match(calls[0],/detail=summary/);
  assert.deepEqual(response.json(),{groups:[{model:'m',provider:'p',outputTokens:200,durationMs:1000}]});
  const detail=await app.inject(endpoint);
  assert.equal(detail.statusCode,200);assert.equal(detail.json().groups[0].sessions[0].id,'session');
 }finally{await app.close();}
});

test('model totals and hourly points merge providers and Gemini efforts with separate currencies',async()=>{
 const parts=[usagePart('agy',[usageModel('Gemini 4 Hydrogen (High)','agy',{usd:1})]),usagePart('pi',[usageModel('vendor::gemini-4-hydrogen-medium','pi',{cny:2})]),usagePart('zcode',[usageModel('gemini-4-argon','zcode',{usd:3})])];
 const sourceNames={agy:'Antigravity',pi:'Pi',zcode:'ZCode'};
 const result=await mergeUsagePartsAsync(parts,sourceNames);
 assert.equal(result.source,'all');assert.equal(result.range,'week');
 assert.equal(result.models.length,2);
 const hydrogen=result.models.find(row=>row.id==='gemini-4-hydrogen');
 assert.equal(hydrogen.total,240);assert.equal(hydrogen.records,2);assert.equal(hydrogen.usd,1);assert.equal(hydrogen.cny,2);
 assert.deepEqual(hydrogen.sources,['agy','pi']);assert.equal(hydrogen.sourceCount,2);assert.deepEqual(hydrogen.partialCostFields,['usd','cny']);
 const details=result.modelDetails.filter(row=>row.id==='gemini-4-hydrogen');
 assert.deepEqual(details.map(row=>[row.sources,row.total,row.records,row.usd,row.cny]),[[['agy'],120,1,1,null],[['pi'],120,1,null,2]]);
 const series=result.modelSeries.filter(row=>row.model==='gemini-4-hydrogen');
 assert.equal(series.length,1);assert.equal(series[0].total,240);assert.equal(series[0].records,2);assert.equal(series[0].reasoning,null);
 assert.equal(result.modelSeries.find(row=>row.model==='gemini-4-argon').total,120);
 assert.equal(result.totals.total,360);assert.equal(result.series[0].total,360);
 assert.equal(result.sourceTotals.length,3);
 assert.deepEqual(result.sourceTotals.map(row=>[row.source,row.label]),[['agy','Antigravity'],['pi','Pi'],['zcode','ZCode']]);
 assert.equal(parts[0].modelSeries[0].total,120,'hourly projection must not mutate a cached input point');
});

test('all-source merge retains empty sources and deduplicates repeated sources in one model',async()=>{
 const measures={input:10,cached:1,output:5,reasoning:1,total:15};
 const rows=Array.from({length:2},()=>usageModel('glm-5.3',null,{...measures,unpricedRecords:1}));
 const duplicate=usagePart('zcode',rows,{modelSeries:rows.map(row=>usagePoint(row.id,measures)),since:1,until:2,totals:{input:20,cached:2,cacheWrite:0,output:10,reasoning:2,total:30,records:2},series:[{date:'2026-11-15',input:20,cached:2,cacheWrite:0,output:10,reasoning:2,total:30,records:2,activeMinutes:null}]});
 const empty=usagePart('grok',[],{series:[],modelSeries:[],since:5,until:6,totals:{input:0,cached:0,cacheWrite:0,output:0,reasoning:0,total:0,records:0}});
 const result=await mergeUsagePartsAsync([duplicate,empty],{zcode:'ZCode',grok:'Grok'});
 assert.equal(result.models.length,1);
 const model=result.models[0];
 assert.equal(model.id,'glm-5.3');assert.equal(model.total,30);assert.equal(model.records,2);
 assert.equal(model.usd,null);assert.equal(model.cny,null);assert.equal(model.partialCostFields,undefined);assert.equal(model.unpricedRecords,2);
 assert.deepEqual(model.sources,['zcode']);assert.equal(model.sourceCount,1);
 assert.deepEqual(result.modelDetails.map(row=>[row.id,row.sources,row.total]),[['glm-5.3',['zcode'],15],['glm-5.3',['zcode'],15]]);
 assert.equal(result.modelSeries.length,1);assert.equal(result.modelSeries[0].total,30);assert.equal(result.modelSeries[0].records,2);
 assert.equal(duplicate.modelSeries[0].total,15,'duplicate hourly input stays intact');
 assert.equal(result.sourceTotals.length,2);
 assert.deepEqual(result.sourceTotals.map(row=>[row.source,row.label]),[['zcode','ZCode'],['grok','Grok']]);
 assert.deepEqual(result.sourceTotals[1].totals,empty.totals);
 assert.equal(result.totals.records,2);assert.equal(result.since,1);assert.equal(result.until,6);
});

test('usage merge rejects invalid inputs instead of dropping a source or returning an empty snapshot',async()=>{
 await assert.rejects(()=>mergeUsagePartsAsync([],{}),error=>error instanceof Error&&/用量合并/.test(error.message));
 const valid=usagePart('agy',[usageModel('model-a','agy',{usd:1})]);
 const broken=usagePart('pi',[usageModel('model-b','pi')]);delete broken.totals;
 await assert.rejects(()=>mergeUsagePartsAsync([valid,broken],{}),error=>error instanceof Error&&/用量合并/.test(error.message),'one invalid source must fail instead of merging only the rest');
});

test('phone workflow routes forward bounded reads through the authenticated console client',async()=>{
 const calls=[],app=Fastify();
 app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof z.ZodError?400:500).send({error:'invalid'}));
 app.addHook('preHandler',async(request,reply)=>{if(request.headers.authorization!=='Bearer paired')return reply.code(401).send({error:'unauthorized'});});
 registerLocalConsole(app,{managementRequest:async route=>{calls.push(route);return route.includes('?')?{runs:[]}:{id:'run-123'};}});
 try{
  assert.equal((await app.inject('/api/workflows')).statusCode,401);
  const headers={authorization:'Bearer paired'};
  assert.equal((await app.inject({url:'/api/workflows?limit=40',headers})).statusCode,200);
  assert.equal((await app.inject({url:'/api/workflows/run-123',headers})).json().id,'run-123');
  assert.deepEqual(calls,['/api/workflows?limit=40','/api/workflows/run-123']);
  for(const url of ['/api/workflows?limit=10000','/api/workflows?url=https://external.invalid','/api/workflows/run-123?extra=1'])assert.equal((await app.inject({url,headers})).statusCode,400);
  assert.equal((await app.inject({method:'POST',url:'/api/workflows',headers,payload:{}})).statusCode,404);
  assert.equal(calls.length,2);
 }finally{await app.close();}
});
const home=fs.mkdtempSync(path.join(os.tmpdir(),'console-client-'));
const previousHome=process.env.CODEX_HOME;
process.env.CODEX_HOME=home;
after(()=>{if(previousHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previousHome;fs.rmSync(home,{recursive:true,force:true});});

test('missing token file bootstraps a running console once for concurrent statistics reads',async()=>{
 let bootstrap=0,requests=0;
 const client=new LocalConsoleClient(async(url,init)=>{
  if(url.endsWith('/')){bootstrap++;await new Promise(resolve=>setTimeout(resolve,5));return new Response(`<meta name="local-token" content="${token}">`);}
  requests++;assert.equal(init.headers['x-local-token'],token);return json({totals:{input:1}});
 });
 const results=await Promise.all(Array.from({length:10},()=>client.managementRequest('/api/analytics?view=tokens')));
 assert.equal(results.length,10);assert.equal(bootstrap,1);assert.equal(requests,10);
});

test('token file avoids bootstrap and a stale file recovers from the live console after 403',async()=>{
 const file=path.join(home,'process-token');fs.writeFileSync(file,token);
 let bootstrap=0,requests=0;
 const current='b'.repeat(64);
 const client=new LocalConsoleClient(async(url,init)=>{
  if(url.endsWith('/')){bootstrap++;return new Response(`<meta name="local-token" content="${current}">`);}
  requests++;
  if(init.headers['x-local-token']!==current)return new Response('{}',{status:403});
  return json(state);
 },25818,file);
 assert.equal((await client.state()).available,true);
 assert.equal(requests,2);assert.equal(bootstrap,1);
 assert.equal((await client.state()).available,true);assert.equal(bootstrap,1);
 const fromFile=new LocalConsoleClient(async url=>{assert(!url.endsWith('/'));return json(state);},25818,file);
 assert.equal((await fromFile.state()).available,true);
});

test('console bridge uses the configured loopback management port for token and API reads',async()=>{
 const calls=[];
 const client=new LocalConsoleClient(async url=>{
  calls.push(url);
  return url.endsWith('/')?new Response(`<meta name="local-token" content="${token}">`):json(state);
 },28419);
 assert.equal((await client.state()).available,true);
 assert.deepEqual(calls,['http://127.0.0.1:28419/','http://127.0.0.1:28419/api/state']);
 for(const port of [0,1023,65536,NaN])assert.throws(()=>new LocalConsoleClient(fetch,port),/管理端口无效/);
});

test('console bridge keeps credentials and administrative state on the computer',async()=>{
 const calls=[];
 const client=new LocalConsoleClient(async(url,init)=>{
  calls.push({url,init});
  assert(url.startsWith('http://127.0.0.1:25818/'));
  if(url.endsWith('/'))return new Response(`<meta name="local-token" content="${token}">`);
  assert.equal(init.headers['x-local-token'],token);return json(state);
 });
 const result=await client.state();
 assert.equal(result.config.model,'example');assert.equal(result.models[0].isDefault,true);
 assert.deepEqual(result.catalog.added,['new-model']);
 const serialized=JSON.stringify(result);
 for(const secret of [token,'private-account','private-provider','private-home','private-event'])assert(!serialized.includes(secret));
 assert.equal(calls.length,2);
});

test('console restart refreshes the process token once before retrying',async()=>{
 let rootReads=0,apiReads=0;
 const client=new LocalConsoleClient(async(url,init)=>{
  if(url.endsWith('/'))return new Response(`<meta name="local-token" content="${++rootReads===1?token:'b'.repeat(64)}">`);
  apiReads++;if(apiReads===1)return new Response('{}',{status:403});
  assert.equal(init.headers['x-local-token'],'b'.repeat(64));return json(state);
 });
 assert.equal((await client.state()).available,true);assert.equal(rootReads,2);assert.equal(apiReads,2);
});

test('Codex statistics preserve cache inclusion, price gaps, activity and daily series',()=>{
 const result=consoleStatistics({since:1,until:2,totals:{activeMinutes:30,activeDays:2,activeSessions:3,toolCalls:6},series:[{date:'2026-09-29',activeMinutes:30}],tokens:{totals:{input:100,cached:40,output:20,reasoning:10,samples:2},cost:{usd:0.002,unpricedSamples:1,date:'2026-09-29'},modelGroups:[{model:'example',input:100,cached:40,output:20,samples:2,cost:{usd:0.002,unpricedSamples:1}}],series:[{date:'2026-09-29',input:100,cached:40,output:20,samples:2}]}},'codex','week');
 assert.equal(result.totals.total,120);assert.equal(result.totals.cached,40);
 assert.equal(result.cost.unpricedRecords,1);assert.equal(result.activity.minutes,30);
 assert.equal(result.series[0].total,120);assert.equal(result.series[0].activeMinutes,30);
 assert.equal(result.models[0].usd,0.002);
});

test('other harness statistics use their actual cache and billing semantics',()=>{
 const raw={totals:{input:100,cached:40,cacheRead:40,cacheWrite:10,output:20,reasoning:5,requests:2,usd:0.01,unpriced:1,partial:1},groups:[{model:'example',input:100,cached:40,cacheRead:40,cacheWrite:10,output:20,requests:2}],modelSeries:[{date:'2026-09-29',input:50,cached:20,cacheRead:20,cacheWrite:5,output:10,requests:1},{date:'2026-09-29',input:50,cached:20,cacheRead:20,cacheWrite:5,output:10,requests:1}],coverage:{activityOnlySessions:3}};
 for(const source of ['agy','claude','zcode','grok']){
  const result=consoleStatistics(raw,source,'week');
  assert.equal(result.totals.total,['agy','claude'].includes(source)?170:120);
  assert.equal(result.series.length,1);assert.equal(result.series[0].total,result.totals.total);
  assert.equal(result.cost.usd,source==='agy'?0.01:null);
  assert.equal(result.totals.reasoning,source==='claude'?null:5);
  assert.equal(result.activity,null);assert.equal(result.coverage.activityOnlySessions,3);
 }
});

test('hourly model points retain time and cache semantics without flattening into daily totals',()=>{
 const points=[{date:'2026-10-14',hour:'2026-10-14T08',model:'first',input:80,cached:50,output:20,samples:1},{date:'2026-10-14',hour:'2026-10-14T09',model:'second',input:40,cached:10,output:10,samples:1}];
 const result=consoleStatistics({tokens:{modelSeries:points,series:points}},'codex','today');
 assert.deepEqual(result.modelSeries.map(p=>[p.hour,p.model,p.total]),[['2026-10-14T08','first',100],['2026-10-14T09','second',50]]);
 assert.equal(result.series.length,1);assert.equal(result.series[0].total,150);
 const fallback=consoleStatistics({modelSeries:[{...points[0],hour:'2026-10-13T08',requests:1}]},'agy','today');
 assert.equal(fallback.modelSeries[0].hour,null);assert.equal(fallback.modelSeries[0].total,150);
});

test('paired endpoints validate actions and statistics without exposing a general proxy',async()=>{
 const calls=[];
 const client=new LocalConsoleClient(async(url,init)=>{
  if(url.endsWith('/'))return new Response(`<meta name="local-token" content="${token}">`);
  calls.push({url,init});return json(state);
 });
 const app=Fastify();app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof z.ZodError?400:500).send({error:'invalid'}));
 app.addHook('preHandler',async(req,reply)=>{if(req.headers.authorization!=='Bearer paired')return reply.code(401).send({error:'unauthorized'});});
 registerLocalConsole(app,client);
 try{
  assert.equal((await app.inject('/api/local-console/state')).statusCode,401);
  const headers={authorization:'Bearer paired'};
  for(const payload of [{action:'restore',id:'backup'},{action:'toggle',id:'example',enabled:'false'},{action:'refresh',url:'https://external.invalid'}, {action:'default',id:''}]){
   assert.equal((await app.inject({method:'POST',url:'/api/local-console/actions',headers,payload})).statusCode,400);
  }
  assert.equal((await app.inject({url:'/api/local-console/statistics?source=unknown',headers})).statusCode,400);
  assert.equal((await app.inject({url:'/api/local-console/statistics?range=week&url=https://external.invalid',headers})).statusCode,400);
  assert.equal(calls.length,0);
  const response=await app.inject({method:'POST',url:'/api/local-console/actions',headers,payload:{action:'toggle',id:'example',enabled:false}});
  assert.equal(response.statusCode,200);
  assert.equal(calls[0].url,'http://127.0.0.1:25818/api/model/toggle');
  assert.deepEqual(JSON.parse(calls[0].init.body),{id:'example',enabled:false});
  assert.equal(calls[1].url,'http://127.0.0.1:25818/api/state');
 }finally{await app.close();}
});

test('backend restart proxies only a validated preview plan and filters process details',async()=>{
 const calls=[],planId='123e4567-e89b-42d3-a456-426614174000';
 const client=new LocalConsoleClient(async(url,init)=>{
  if(url.endsWith('/'))return new Response(`<meta name="local-token" content="${token}">`);
  calls.push({url,body:JSON.parse(init.body)});
  return json({planId,canRestart:true,blockingThreads:[{id:'private-thread',title:'private-title'}],running:true,token:'private-token',restarted:url.endsWith('/restart')});
 });
 const app=Fastify();app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof z.ZodError?400:500).send({error:'invalid'}));registerLocalConsole(app,client);
 try{
  const preview=await app.inject({method:'POST',url:'/api/local-console/backend/restart-preview',payload:{}});
  assert.equal(preview.statusCode,200);assert.equal(preview.json().blockingCount,1);assert.equal(preview.json().canRestart,true);assert(!preview.body.includes('private'));
  assert.equal((await app.inject({method:'POST',url:'/api/local-console/backend/restart',payload:{planId:'bad'}})).statusCode,400);
  const restarted=await app.inject({method:'POST',url:'/api/local-console/backend/restart',payload:{planId}});
  assert.equal(restarted.json().restarted,true);
  assert.deepEqual(calls.map(c=>c.url),['http://127.0.0.1:25818/api/backend/restart-preview','http://127.0.0.1:25818/api/backend/restart']);
  assert.deepEqual(calls[1].body,{planId});
 }finally{await app.close();}
});
test('offline and incomplete console data return an error instead of a zero summary',async()=>{
 for(const fetchImpl of [async()=>{throw Error('secret credential in low-level error');},async url=>url.endsWith('/')?new Response(`<meta name="local-token" content="${token}">`):json({})]){
  const app=Fastify();registerLocalConsole(app,new LocalConsoleClient(fetchImpl));
  try{const response=await app.inject('/api/local-console/statistics');assert([502,503].includes(response.statusCode));assert(!response.body.includes('secret credential'));assert(!response.body.includes('"total":0'));}finally{await app.close();}
 }
});

test('local console client distinguishes connection 503, query timeout and 403 auth failure',async()=>{
 const connClient=new LocalConsoleClient(async url=>url.endsWith('/')?new Response(`<meta name="local-token" content="${token}">`):Promise.reject(Object.assign(new Error('socket closed'),{cause:{code:'ECONNRESET'}})),25818,null);
 await assert.rejects(()=>connClient.managementRequest('/api/usage/requests?range=all'),err=>err.status===503&&err.reason==='connection'&&err.code==='ECONNRESET');

 const timeoutClient=new LocalConsoleClient(async url=>url.endsWith('/')?new Response(`<meta name="local-token" content="${token}">`):Promise.reject(new DOMException('The operation was aborted due to timeout','TimeoutError')),25818,null);
 await assert.rejects(()=>timeoutClient.managementRequest('/api/usage/requests?range=all'),err=>err.status===502&&err.reason==='timeout');

 const authClient=new LocalConsoleClient(async url=>url.endsWith('/')?new Response(`<meta name="local-token" content="${token}">`):new Response('{}',{status:403}),25818,null);
 await assert.rejects(()=>authClient.managementRequest('/api/usage/requests?range=all'),err=>err.status===503&&err.reason==='auth');
});

test('mobile request records recover once from a short 503 without retrying timeouts, 403 or errors',async t=>{
 t.mock.timers.enable({apis:['Date'],now:new Date(2026,11,8,5,40,0).getTime()});
 let mode='transient503';
 const calls=[];
 const app=Fastify();
 registerMobileStatistics(app,{managementRequest:async(route,_body,timeout)=>{
  calls.push({route,timeout});
  if(mode==='transient503'){
   t.mock.timers.tick(86);
   if(calls.length===1)throw Object.assign(new Error('socket closed'),{status:503,reason:'connection'});
   return {range:'all',rows:[{id:'req-ok'}]};
  }
  if(mode==='persistent503'){
   t.mock.timers.tick(50);
   throw Object.assign(new Error('console down'),{status:503,reason:'connection'});
  }
  if(mode==='timeout'){
   t.mock.timers.tick(15000);
   throw Object.assign(new Error('timed out'),{status:502,reason:'timeout'});
  }
  if(mode==='slow503'){
   t.mock.timers.tick(5000);
   throw Object.assign(new Error('slow 503'),{status:503,reason:'connection'});
  }
  if(mode==='auth'){
   throw Object.assign(new Error('auth failed'),{status:503,reason:'auth'});
  }
  throw Object.assign(new Error('upstream failed'),{status:502,reason:'upstream'});
 }},async id=>{
  assert.equal(id,'zcode-mobile-a');
  return {source:'zcode',nativeSessionId:'native-a'};
 });
 const endpoint='/api/mobile-management/statistics/requests?range=all&threadId=zcode-mobile-a';
 try{
  const ok=await app.inject(endpoint);
  assert.equal(ok.statusCode,200);
  assert.equal(ok.json().rows[0].id,'req-ok');
  assert.equal(calls.length,2);
  assert.equal(calls[0].route,calls[1].route);
  assert.match(calls[1].route,/sessionSource=zcode/);
  assert.match(calls[1].route,/nativeSessionId=native-a/);
  assert.equal(calls[1].timeout,15000-86);

  calls.length=0;mode='persistent503';
  const failed=await app.inject(endpoint);
  assert.equal(failed.statusCode,503);
  assert.equal(calls.length,2);

  for(const [nextMode,expectedStatus] of [['timeout',502],['slow503',503],['auth',503],['upstream',502]]){
   calls.length=0;mode=nextMode;
   const res=await app.inject(endpoint);
   assert.equal(res.statusCode,expectedStatus);
   assert.equal(calls.length,1,`${nextMode} must not retry`);
  }
 }finally{await app.close();}
});
