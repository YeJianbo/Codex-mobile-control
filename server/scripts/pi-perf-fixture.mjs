// Pi experience performance fixture: the three scenarios the task book names.
//
//   1. 1000-message history     — first paint after a long conversation
//   2. 700-line growing reply   — stream ingest + persisted history size
//   3. 3 concurrent streams     — fan-out while other sessions keep streaming
//
// Everything runs in an isolated temp home on a loopback port: it seeds its own
// SQLite, starts its own fixture gateway, and never touches the running gateway,
// its database, or any real model. No network model request is made.
//
// Usage: node --import tsx scripts/pi-perf-fixture.mjs [--out=artifacts/...]
// Records median/P95 for history read, delta ingest and status, plus RSS.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {
  makeTempHome, seedHistory, startFixtureGateway, summarize, StressClient, sleep, loadRealServices,
} from './gateway-stress-fixture.mjs';

const outIndex=process.argv.findIndex(arg=>arg.startsWith('--out='));
const outDir=outIndex>=0?process.argv[outIndex].slice('--out='.length):path.join('artifacts','pi-perf-fixture');
await fs.mkdir(outDir,{recursive:true});

const temp=makeTempHome('cmc-pi-perf-'),home=temp.dir;
const token='perf-fixture-token';
const report={generatedAt:new Date().toISOString(),node:process.version,platform:`${process.platform} ${process.arch}`,scenarios:{},resources:{}};

function rss(){const usage=process.memoryUsage();return {rssMb:Math.round(usage.rss/1048576),heapUsedMb:Math.round(usage.heapUsed/1048576)};}

let gateway;
try{
  // ---------------------------------------------------------------- fixture 1
  // 1000 messages in ONE conversation: this is the "long history" case. The
  // seed also writes 200 sibling threads so the sidebar is not artificially empty.
  // The SQLite schema comes from StateStore itself; seeding before it exists
  // fails with "no such table: threads".
  const seedStart=performance.now();
  const bootstrapServices=await loadRealServices({home,heartbeatMs:25000});
  const bootstrap=new bootstrapServices.stateStoreModule.StateStore();
  await bootstrap.load();
  bootstrap.close();
  seedHistory(home,{threadPairs:200,eventsPerThread:8,chunkBytes:512,seed:11});
  report.scenarios.seed={ms:Math.round(performance.now()-seedStart)};

  gateway=await startFixtureGateway({home,token,heartbeatMs:25000});
  const base=gateway.base;

  // A dedicated long thread, written through the real store so its events are
  // exactly the records a client would page through.
  const longThread='pi-perf-long-history';
  await gateway.store.upsertThread({id:longThread,projectPath:'F:/stress/fixture-project',title:'Pi 长历史',status:'completed'});
  const historyStart=performance.now();
  for(let index=0;index<1000;index++){
    const type=index===0?'user.message':index===999?'turn.completed':'message.delta';
    await gateway.store.appendEvent({
      type,threadId:longThread,turnId:'turn-0',
      ...(type==='message.delta'?{itemId:'reply',text:`第 ${index} 行：这是用于长历史首屏测量的合成正文，长度接近真实回复。\n`}:{}),
      ...(type==='user.message'?{text:'请处理这个很长的会话'}:{}),
      ...(type==='turn.completed'?{status:'completed'}:{}),
      eventId:`perf-long-${index}`,createdAt:new Date().toISOString(),
    });
  }
  report.scenarios.historySeed={ms:Math.round(performance.now()-historyStart),events:1000};

  // First paint = the history read a client performs when opening the thread.
  // The first call is reported separately: it pays the worker-thread and cache
  // warm-up, and averaging it into the steady state would hide both numbers.
  const readOnce=async()=>{
    const started=performance.now();
    const response=await fetch(`${base}/api/threads/${longThread}/events`,{headers:{authorization:`Bearer ${token}`}});
    const body=await response.json();
    if(!body.events?.length)throw Error('long-history fixture returned no events');
    return {ms:performance.now()-started,bytes:JSON.stringify(body).length};
  };
  const cold=await readOnce();
  const historyLatencies=[];
  for(let attempt=0;attempt<12;attempt++){
    historyLatencies.push((await readOnce()).ms);
    await sleep(40);
  }
  report.scenarios.longHistory={events:1000,bytes:cold.bytes,coldMs:Math.round(cold.ms*100)/100,readMs:summarize(historyLatencies)};

  // ---------------------------------------------------------------- fixture 2
  // 700-line growing reply: one turn whose text grows line by line, measured
  // both as ingest (publish→persist) and as the size a client must page.
  const growingThread='pi-perf-growing-reply';
  await gateway.store.upsertThread({id:growingThread,projectPath:'F:/stress/fixture-project',title:'Pi 增长回复',status:'running'});
  const client=new StressClient({base,token,name:'perf-growing',focus:growingThread});
  await client.connect();
  await sleep(150);
  const ingest=[];
  const replyStart=performance.now();
  for(let line=1;line<=700;line++){
    const started=performance.now();
    gateway.hub.publish({type:'message.delta',threadId:growingThread,turnId:'turn-grow',itemId:'reply',text:`第 ${line} 行：流式增长回复的一行内容，用于测量事件到达与落盘延迟。\n`});
    ingest.push(performance.now()-started);
    if(line%50===0)await sleep(8);
  }
  gateway.hub.publish({type:'turn.completed',threadId:growingThread,turnId:'turn-grow',status:'completed'});
  await sleep(400);
  const replyTotal=performance.now()-replyStart;
  const growingRead=await (await fetch(`${base}/api/threads/${growingThread}/events`,{headers:{authorization:`Bearer ${token}`}})).json();
  report.scenarios.growingReply={lines:700,persistedEvents:growingRead.events.length,totalMs:Math.round(replyTotal),
    publishMs:summarize(ingest),clientEvents:client.stats.events};
  client.close?.();

  // ---------------------------------------------------------------- fixture 3
  // Three conversations streaming at once, with a fourth client reading history
  // concurrently: the fan-out case where one slow stream must not stall others.
  const threads=['pi-perf-concurrent-1','pi-perf-concurrent-2','pi-perf-concurrent-3'];
  for(const id of threads)await gateway.store.upsertThread({id,projectPath:'F:/stress/fixture-project',title:id,status:'running'});
  const clients=threads.map((id,index)=>new StressClient({base,token,name:`perf-concurrent-${index+1}`,focus:id}));
  for(const each of clients)await each.connect();
  await sleep(200);
  const fanout=[];
  const fanoutStart=performance.now();
  for(let round=0;round<300;round++){
    const started=performance.now();
    for(const id of threads)gateway.hub.publish({type:'message.delta',threadId:id,turnId:'turn-fan',itemId:'reply',text:`并发第 ${round} 行。\n`});
    fanout.push(performance.now()-started);
    if(round%40===0)await sleep(6);
  }
  for(const id of threads)gateway.hub.publish({type:'turn.completed',threadId:id,turnId:'turn-fan',status:'completed'});
  await sleep(400);
  report.scenarios.concurrentStreams={threads:3,rounds:300,events:900,totalMs:Math.round(performance.now()-fanoutStart),
    publishMs:summarize(fanout),perClient:clients.map(each=>({name:each.stats.name,events:each.stats.events,appRtt:summarize(each.stats.appRtt)}))};
  for(const each of clients)each.close?.();

  const status=await (await fetch(`${base}/internal/status`,{headers:{authorization:`Bearer ${token}`}})).json();
  report.resources={...rss(),gateway:status.hub,persistence:status.persistence,ring:status.ring,threads:status.threads};
  report.ok=true;
}catch(error){
  report.ok=false;report.error=String(error?.stack||error);
  process.exitCode=1;
}finally{
  try{await gateway?.stop?.();}catch{}
  await fs.writeFile(path.join(outDir,'result.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
  await temp.cleanup().catch(()=>{});
}
