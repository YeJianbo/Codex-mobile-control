import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {z} from 'zod';
import {LocalConsoleClient,consoleState,consoleStatistics,mergeUsageParts,registerLocalConsole} from '../src/services/localConsole.ts';
import {registerMobileStatistics} from '../src/services/mobileStatistics.ts';

const token='a'.repeat(64);
const state={version:'0.12.0',config:{model:'example',provider:'openai',nativeCatalog:true},catalogRefresh:{automatic:true,intervalHours:6,added:['new-model']},models:[{id:'example',name:'Example',context:128000,official:true,enabled:true}],metrics:{requests:4,errors:1,activeRequests:0},accounts:{access_token:'private-account'},providers:[{key:'private-provider'}],home:'private-home',events:[{message:'private-event'}]};
const json=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});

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

test('model totals and hourly points merge providers and Gemini efforts with separate currencies',()=>{
 const part=(source,id,usd,cny)=>({source,range:'week',since:1,until:2,totals:{input:100,output:20,total:120,records:1},series:[{date:'2026-11-15',input:100,output:20,total:120,records:1}],models:[{id,provider:source,input:100,output:20,total:120,records:1,usd,cny}],modelSeries:[{model:id,date:'2026-11-15',hour:'2026-11-15T08',input:100,output:20,total:120,records:1}],index:{},coverage:{available:true}});
 const result=mergeUsageParts([part('agy','Gemini 4 Hydrogen (High)',1,null),part('pi','vendor::gemini-4-hydrogen-medium',null,2),part('zcode','gemini-4-argon',3,null)],{});
 assert.equal(result.models.length,2);
 const hydrogen=result.models.find(row=>row.id==='gemini-4-hydrogen');
 assert.equal(hydrogen.total,240);assert.equal(hydrogen.records,2);assert.equal(hydrogen.usd,1);assert.equal(hydrogen.cny,2);
 assert.deepEqual(hydrogen.sources,['agy','pi']);assert.deepEqual(hydrogen.partialCostFields,['usd','cny']);
 const details=result.modelDetails.filter(row=>row.id==='gemini-4-hydrogen');
 assert.deepEqual(details.map(row=>[row.sources,row.total,row.records,row.usd,row.cny]),[[['agy'],120,1,1,null],[['pi'],120,1,null,2]]);
 assert.equal(result.modelSeries.find(row=>row.model==='gemini-4-hydrogen').total,240);
 assert.equal(result.totals.total,360);assert.equal(result.sourceTotals.length,3);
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
  return json({planId,canRestart:false,blockingThreads:[{id:'private-thread',title:'private-title'}],running:true,token:'private-token',restarted:url.endsWith('/restart')});
 });
 const app=Fastify();app.setErrorHandler((error,_req,reply)=>reply.code(error instanceof z.ZodError?400:500).send({error:'invalid'}));registerLocalConsole(app,client);
 try{
  const preview=await app.inject({method:'POST',url:'/api/local-console/backend/restart-preview',payload:{}});
  assert.equal(preview.statusCode,200);assert.equal(preview.json().blockingCount,1);assert(!preview.body.includes('private'));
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
