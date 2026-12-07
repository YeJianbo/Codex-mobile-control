import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';

// Aggregation and index initialization must not share the HTTP/relay event loop.
export class AnalyticsQueries{
  // `timeoutMs` is injectable so regression tests can accelerate the deadline.
  constructor(home,directory,{timeoutMs=60000}={}){this.home=home;this.directory=directory;this.timeoutMs=timeoutMs;this.requests=new Map();this.orphaned=new Map();this.inflight=new Map();this.sequence=0;this.progress={running:false};this.paused=false;this.closed=false;}
  ensure(sessionOnly=false){
    if(this.closed)throw Error('统计线程已关闭');
    const lane=sessionOnly?'sessionWorker':'worker';
    if(this[lane])return this[lane];
    const worker=new Worker(new URL(import.meta.url),{execArgv:[],workerData:{home:this.home,directory:this.directory,sessionOnly},resourceLimits:{maxOldGenerationSizeMb:192}});
    this[lane]=worker;
    worker.on('message',message=>this.handle(message));
    worker.on('error',error=>this.workerError(worker,error));
    worker.on('exit',code=>this.workerError(worker,Error('统计线程已退出 ('+code+')')));
    return worker;
  }
  handle(message){
    if(message.progress)this.progress=message.progress;
    if(message.paused!==undefined)this.paused=message.paused;
    if(message.id===undefined)return;
    const request=this.requests.get(message.id);
    if(request){
      this.requests.delete(message.id);clearTimeout(request.timer);
      if(message.error)request.reject(Error(message.error));else request.resolve(message.result);
      return;
    }
    // A reply for work whose caller already timed out: the worker really did
    // finish it, so the capacity slot is released and the stale result is
    // discarded. Never touches newer requests — ids are never reused.
    this.orphaned.delete(message.id);
  }
  workerError(worker,error){
    if(this.worker!==worker&&this.sessionWorker!==worker)return;
    if(this.worker===worker){this.worker=null;this.progress={running:false,...(this.closed?{}:{error:error.message})};}
    if(this.sessionWorker===worker)this.sessionWorker=null;
    for(const [id,request]of this.requests)if(request.worker===worker){clearTimeout(request.timer);request.reject(error);this.requests.delete(id);}
    for(const [id,owner]of this.orphaned)if(owner===worker)this.orphaned.delete(id);
  }
  call(method,args=[]){
    if(this.closed)throw Error('统计线程已关闭');
    const key=['summary','agySummary','requestPage','nativeSpeedSummary','nativeSpeedSession','sessionSpeed'].includes(method)?JSON.stringify([method,args]):null;
    if(key&&this.inflight.has(key))return this.inflight.get(key);
    // Interactive chat metrics must not wait behind year-wide aggregation.
    const worker=this.ensure(method==='nativeSpeedSession'||method==='sessionSpeed'),id=++this.sequence;
    // Timed-out work may still be queued or executing inside the worker, so it
    // keeps occupying capacity until the worker confirms it finished or
    // cancelled it; it is not re-dispatched for free and duplicates cannot
    // grow without bound.
    if(this.requests.size+this.orphaned.size>=64)return Promise.reject(Error('统计请求过多，请稍后重试'));
    const read=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        this.requests.delete(id);
        this.orphaned.set(id,worker);
        try{worker.postMessage({type:'cancel',id});}catch{}
        reject(Error('统计查询超时'));
      },this.timeoutMs);
      this.requests.set(id,{resolve,reject,timer,worker});
      try{worker.postMessage({id,method,args});}catch(error){this.requests.delete(id);clearTimeout(timer);reject(error);}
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
  startSchedule(){return this.call('startSchedule');}
  async close(){this.closed=true;await Promise.all([this.worker,this.sessionWorker].filter(Boolean).map(worker=>worker.terminate()));this.worker=null;this.sessionWorker=null;this.requests.clear();this.orphaned.clear();}
}

if(!isMainThread&&workerData?.directory){
  const analytics=workerData.sessionOnly?{}:new (await import('./analytics.mjs')).Analytics(workerData.home,workerData.directory);
  const {AgyUsage}=await import('./agy-usage.mjs');let agy;
  analytics.agySummary=(...args)=>(agy??=new AgyUsage(workerData.directory)).readSummary(...args);
  const {RequestRecords}=await import('./request-records.mjs'),{RequestJournal}=await import('./request-journal.mjs'),{dirname,join}=await import('node:path');let requests;
  const requestRecords=()=>{
    if(!requests){const directory=dirname(workerData.directory),journal=new RequestJournal(directory,join(directory,'request-usage.jsonl'));requests=new RequestRecords({directory,usage:{journal:()=>journal},refresh:async()=>{}});}
    return requests;
  };
  const {NativeSpeedService}=await import('./native-speed.mjs');let speed;
  const native=()=>speed??=new NativeSpeedService(workerData.home,dirname(workerData.directory));
  analytics.nativeSpeedSummary=(range,bounds,filters,compact)=>native().summary(range,bounds,filters,compact);
  analytics.nativeSpeedSession=id=>native().session(id);
  analytics.requestPage=query=>requestRecords().read(query);
  analytics.sessionSpeed=(source,sessionId)=>requestRecords().sessionSpeed(source,sessionId);
  const sendProgress=()=>parentPort.postMessage({progress:analytics.progress,paused:analytics.paused});
  if(!workerData.sessionOnly){const timer=setInterval(sendProgress,500);timer.unref();}
  // Commands run through a worker-owned queue so a caller that already timed
  // out can have its queued work skipped: cancel messages interleave between
  // items instead of landing behind every previously posted query.
  const queue=[],cancelled=new Set();let draining=false;
  const run=async()=>{
    draining=true;
    while(queue.length){
      const command=queue.shift();
      if(command?.type==='cancel'){if(command.id!==undefined)cancelled.add(command.id);continue;}
      if(command?.id===undefined)continue;
      if(cancelled.delete(command.id)){parentPort.postMessage({id:command.id,cancelled:true});continue;}
      try{const result=analytics[command.method](...command.args);parentPort.postMessage({id:command.id,result,progress:analytics.progress,paused:analytics.paused});}
      catch(error){parentPort.postMessage({id:command.id,error:error.message});}
      await new Promise(resolve=>setImmediate(resolve));
    }
    draining=false;
  };
  parentPort.on('message',command=>{queue.push(command);if(!draining)void run();});
}
