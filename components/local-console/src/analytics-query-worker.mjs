import {usageWorkerOptions} from './usage-reader.mjs';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';

// Aggregation and index initialization must not share the HTTP/relay event loop.
export class AnalyticsQueries{
  // `timeoutMs` is injectable so regression tests can accelerate the deadline.
  constructor(home,directory,{timeoutMs=60000,idleMs=600000}={}){this.home=home;this.directory=directory;this.timeoutMs=timeoutMs;this.requests=new Map();this.orphaned=new Map();this.inflight=new Map();this.sequence=0;this.progress={running:false};this.paused=false;this.idleMs=idleMs;this.idleTimers=new Map();this.closed=false;}
  // Each lane retires independently. An orphan still owns its worker until
  // the late result or cancellation acknowledgement arrives.
  scheduleIdle(){
    if(this.closed)return;
    const busy=new Set();
    for(const request of this.requests.values())busy.add(request.worker);
    for(const orphan of this.orphaned.values())busy.add(orphan);
    // A start() reply only acknowledges launch. Keep the owner until the
    // nested indexer has exited and persisted its final status.
    if(this.progress.running)busy.add(this.worker);
    for(const lane of ['worker','sessionWorker','agyWorker']){
      const worker=this[lane];
      if(!worker||busy.has(worker)||this.idleTimers.has(lane))continue;
      const timer=setTimeout(()=>{
        this.idleTimers.delete(lane);
        if(this.closed||this[lane]!==worker)return;
        this[lane]=null;
        void worker.terminate().catch(()=>{});
      },this.idleMs);
      timer.unref();
      this.idleTimers.set(lane,timer);
    }
  }
  ensure(sessionOnly=false,agyOnly=false){
    if(this.closed)throw Error('统计线程已关闭');
    const lane=agyOnly?'agyWorker':sessionOnly?'sessionWorker':'worker';
    clearTimeout(this.idleTimers.get(lane));this.idleTimers.delete(lane);
    if(this[lane])return this[lane];
    const worker=new Worker(new URL(import.meta.url),{execArgv:[],...usageWorkerOptions({home:this.home,directory:this.directory,sessionOnly,agyOnly}),resourceLimits:{maxOldGenerationSizeMb:192}});
    this[lane]=worker;
    worker.on('message',message=>{if(this[lane]===worker)this.handle(message);});
    worker.on('error',error=>this.workerError(worker,error));
    worker.on('exit',code=>this.workerError(worker,Error('统计线程已退出 ('+code+')')));
    return worker;
  }
  handle(message){
    if(message.progress)this.progress=message.progress;
    if(message.paused!==undefined)this.paused=message.paused;
    if(message.id===undefined){this.scheduleIdle();return;}
    const request=this.requests.get(message.id);
    if(request){
      this.requests.delete(message.id);clearTimeout(request.timer);
      if(message.error)request.reject(Error(message.error));else request.resolve(message.result);
      this.scheduleIdle();
      return;
    }
    // A reply for work whose caller already timed out: the worker really did
    // finish it, so the capacity slot is released and the stale result is
    // discarded. Never touches newer requests — ids are never reused.
    this.orphaned.delete(message.id);
    this.scheduleIdle();
  }
  workerError(worker,error){
    if(this.worker!==worker&&this.sessionWorker!==worker&&this.agyWorker!==worker)return;
    if(this.worker===worker){this.worker=null;this.progress={running:false,...(this.closed?{}:{error:error.message})};}
    if(this.sessionWorker===worker)this.sessionWorker=null;
    if(this.agyWorker===worker)this.agyWorker=null;
    for(const [id,request]of this.requests)if(request.worker===worker){clearTimeout(request.timer);request.reject(error);this.requests.delete(id);}
    for(const [id,owner]of this.orphaned)if(owner===worker)this.orphaned.delete(id);
    this.scheduleIdle();
  }
  call(method,args=[]){
    if(this.closed)throw Error('统计线程已关闭');
    const key=['summary','agySummary','requestPage','nativeSpeedSummary','nativeSpeedSession','sessionSpeed'].includes(method)?JSON.stringify([method,args]):null;
    if(key&&this.inflight.has(key))return this.inflight.get(key);
    // These databases are independent. A Codex calendar must not queue AGY or chat reads.
    // Timed-out work may still be queued or executing inside the worker, so it
    // keeps occupying capacity until the worker confirms it finished or
    // cancelled it; it is not re-dispatched for free and duplicates cannot
    // grow without bound.
    if(this.requests.size+this.orphaned.size>=64)return Promise.reject(Error('统计请求过多，请稍后重试'));
    const worker=this.ensure(method==='nativeSpeedSession'||method==='sessionSpeed',method==='agySummary'),id=++this.sequence;
    const read=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        this.requests.delete(id);
        this.orphaned.set(id,worker);
        try{worker.postMessage({type:'cancel',id});}catch{}
        reject(Error('统计查询超时'));
      },this.timeoutMs);
      this.requests.set(id,{resolve,reject,timer,worker});
      try{worker.postMessage({id,method,args});}catch(error){this.requests.delete(id);clearTimeout(timer);reject(error);this.scheduleIdle();}
    });
    if(key){this.inflight.set(key,read);read.finally(()=>{if(this.inflight.get(key)===read)this.inflight.delete(key);}).catch(()=>{});}
    return read;
  }
  summary(...args){return this.call('summary',args);}
  agySummary(...args){return this.call('agySummary',args);}
  requestPage(query){return this.call('requestPage',[query]);}
  nativeSpeedSummary(...args){return this.call('nativeSpeedSummary',args);}
  nativeSpeedSession(id){return this.call('nativeSpeedSession',[id]);}
  sessionSpeed(source,sessionId){return this.call('sessionSpeed',[source,sessionId]);}
  start(rebuild=false){return this.call('start',[rebuild]);}
  pause(){this.paused=true;return this.call('pause');}
  async startSchedule(){
    // Keep the cadence here so idle SQLite and V8 state can be released.
    await this.call('startUnlessPaused');
    if(this.closed||this.interval)return;
    this.interval=setInterval(()=>{
      if(!this.paused&&!this.progress.running)void this.start().catch(error=>{this.progress={running:false,error:error.message};});
    },300000);
    this.interval.unref();
  }
  async close(){this.closed=true;clearInterval(this.interval);for(const timer of this.idleTimers.values())clearTimeout(timer);this.idleTimers.clear();await Promise.all([this.worker,this.sessionWorker,this.agyWorker].filter(Boolean).map(worker=>worker.terminate()));this.worker=null;this.sessionWorker=null;this.agyWorker=null;this.requests.clear();this.orphaned.clear();}
}

if(!isMainThread&&workerData?.directory){
  const bulk=!workerData.sessionOnly&&!workerData.agyOnly;
  const analytics=bulk?new (await import('./analytics.mjs')).Analytics(workerData.home,workerData.directory):{};
  if(workerData.agyOnly){
    const {AgyUsage}=await import('./agy-usage.mjs');
    const agy=new AgyUsage(workerData.directory);
    analytics.agySummary=(...args)=>agy.readSummary(...args);
  }else{
    const {RequestRecords}=await import('./request-records.mjs'),{RequestJournal}=await import('./request-journal.mjs'),{dirname,join}=await import('node:path');let requests;
    const requestRecords=()=>{
      if(!requests){const directory=dirname(workerData.directory);let journal;requests=new RequestRecords({directory,usage:{journal:()=>journal??=new RequestJournal(directory,join(directory,'request-usage.jsonl'))},refresh:async()=>{}});}
      return requests;
    };
    const {NativeSpeedService}=await import('./native-speed.mjs');let speed;
    const native=()=>speed??=new NativeSpeedService(workerData.home,dirname(workerData.directory));
    analytics.nativeSpeedSummary=(range,bounds,filters,compact)=>native().summaryAsync(range,bounds,filters,compact);
    analytics.nativeSpeedSession=id=>native().session(id);
    analytics.requestPage=query=>requestRecords().read(query);
    analytics.sessionSpeed=(source,sessionId)=>requestRecords().sessionSpeed(source,sessionId);
  }
  const status=()=>({progress:analytics.worker?{...analytics.progress,running:true}:analytics.progress,paused:analytics.paused});
  const sendProgress=()=>parentPort.postMessage(status());
  // Commands run through a worker-owned queue so a caller that already timed
  // out can have its queued work skipped: cancel messages interleave between
  // items instead of landing behind every previously posted query.
  const queue=[];let draining=false;
  const run=async()=>{
    draining=true;
    while(queue.length){
      const command=queue.shift();
      if(command?.id===undefined)continue;
      try{
        const previous=analytics.worker;
        const result=await (command.method==='summary'&&typeof analytics.summaryAsync==='function'?analytics.summaryAsync(...command.args):analytics[command.method](...command.args));
        if(analytics.worker&&!previous){
          const timer=setInterval(sendProgress,500);
          timer.unref();
          analytics.worker.once('exit',()=>{clearInterval(timer);sendProgress();});
        }
        parentPort.postMessage({id:command.id,result,...status()});
      }
      catch(error){parentPort.postMessage({id:command.id,error:error.message});}
      await new Promise(resolve=>setImmediate(resolve));
    }
    draining=false;
  };
  parentPort.on('message',command=>{
    if(command.type==='cancel'){
      const index=queue.findIndex(entry=>entry.id===command.id);
      if(index>=0){queue.splice(index,1);parentPort.postMessage({id:command.id,cancelled:true});}
      return;
    }
    queue.push(command);if(!draining)void run();
  });
}
