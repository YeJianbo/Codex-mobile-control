import {Worker} from 'node:worker_threads';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

const tsxLoader=(()=>{try{return pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;}catch{return 'tsx';}})();

type ReadPriority='interactive'|'background';
type Job={id:number;key:string;affinity:string;method:string;args:unknown[];env:Record<string,string|undefined>;priority:ReadPriority;waiters:number;retained:boolean;createdAt:number;startedAt?:number;resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:NodeJS.Timeout};
type Lane={worker?:Worker;current?:Job;queue:Job[];lastInteractive?:boolean;idleTimer?:NodeJS.Timeout;keepWarm:boolean};
type Assignment={lane:Lane;pending:number;revision:number};
type PoolOptions={idleReclaimMs?:number;keepWarmLanes?:number};

// A resident worker retains its V8 isolate plus every module-level history and
// metadata cache. Reclaim slots that stay idle so a gateway left running only
// keeps the lanes that stay warm. A connected client polls history every 10s
// (30s in the background), so a one-minute window releases idle slots promptly
// without retiring a worker between polls.
const DEFAULT_IDLE_RECLAIM_MS=60_000;

export class HistoryWorkerPool {
private readonly lanes:Lane[];
private readonly assignments=new Map<string,Assignment>();
private readonly pending=new Map<string,Promise<any>>();
private readonly pendingJobs=new Map<string,Job>();
private readonly idleReclaimMs:number;
private readonly keepWarmLanes:number;
private sequence=0;
private closed=false;
private completed=0;
private failed=0;
private deduplicated=0;
private discarded=0;
private timeouts=0;
private reclaimed=0;
private residentWorkers=0;
private maxQueueMs=0;
private maxRunMs=0;
private readonly methods=new Map<string,{completed:number;failed:number;maxQueueMs:number;maxRunMs:number}>();

status(){
  const now=performance.now();
  return {completed:this.completed,failed:this.failed,deduplicated:this.deduplicated,discarded:this.discarded,timeouts:this.timeouts,
    reclaimed:this.reclaimed,residentWorkers:this.residentWorkers,idleReclaimMs:this.idleReclaimMs,keepWarmLanes:this.keepWarmLanes,
    maxQueueMs:Math.round(this.maxQueueMs),maxRunMs:Math.round(this.maxRunMs),methods:Object.fromEntries(this.methods),
    lanes:this.lanes.map(lane=>({running:Boolean(lane.current),queued:lane.queue.length,resident:Boolean(lane.worker),keepWarm:lane.keepWarm,
      method:lane.current?.method,runningMs:lane.current?.startedAt===undefined?0:Math.round(now-lane.current.startedAt),
      oldestQueueMs:lane.queue.length?Math.round(now-lane.queue[0]!.createdAt):0}))};
}

constructor(private readonly workerUrl=new URL(`./historyWorker.${import.meta.url.endsWith('.ts')?'ts':'js'}`,import.meta.url),laneCount=2,options:PoolOptions={}){
  this.idleReclaimMs=options.idleReclaimMs??DEFAULT_IDLE_RECLAIM_MS;
  this.keepWarmLanes=Math.min(options.keepWarmLanes??0,laneCount);
  this.lanes=Array.from({length:laneCount},(_,index)=>({queue:[],keepWarm:index<this.keepWarmLanes}));
}

private laneFor(key:string):Assignment{
  const existing=this.assignments.get(key);
  if(existing){this.assignments.delete(key);this.assignments.set(key,existing);return existing;}
  // Balance new conversations by outstanding work, rather than hashing IDs.
  // Preserve affinity so reads and invalidations share the same append cursor.
  // A warm lane with no outstanding work wins ties so an idle gateway still
  // serves the next conversation-open read from a resident worker.
  const assigned=(lane:Lane)=>[...this.assignments.values()].filter(value=>value.lane===lane).length;
  const load=(lane:Lane)=>lane.queue.length+Number(Boolean(lane.current));
  const lane=this.lanes.reduce((best,lane)=>{
    const current=load(lane),chosen=load(best);
    if(current!==chosen)return current<chosen?lane:best;
    if(lane.keepWarm!==best.keepWarm)return lane.keepWarm?lane:best;
    return assigned(lane)<assigned(best)?lane:best;
  });
  const assignment={lane,pending:0,revision:0};this.assignments.set(key,assignment);
  return assignment;
}
private finish(lane:Lane,error?:Error,value?:unknown){
  const job=lane.current;if(!job)return;
  clearTimeout(job.timer);lane.current=undefined;
  if(error)this.failed++;else this.completed++;
  if(job.startedAt!==undefined)this.maxRunMs=Math.max(this.maxRunMs,performance.now()-job.startedAt);
  const timing=this.methods.get(job.method)??{completed:0,failed:0,maxQueueMs:0,maxRunMs:0};
  if(error)timing.failed++;else timing.completed++;
  if(job.startedAt!==undefined){timing.maxQueueMs=Math.max(timing.maxQueueMs,Math.round(job.startedAt-job.createdAt));timing.maxRunMs=Math.max(timing.maxRunMs,Math.round(performance.now()-job.startedAt));}
  this.methods.set(job.method,timing);
  const assignment=this.assignments.get(job.affinity);if(assignment)assignment.pending--;
  // Keep affinities warm without retaining every conversation ever opened.
  for(const [key,value]of this.assignments){
    if(this.assignments.size<=128)break;
    if(!value.pending)this.assignments.delete(key);
  }
  error?job.reject(error):job.resolve(value);
  this.dispatch(lane);
}
private dispatch(lane:Lane){
  if(this.closed||lane.current)return;
  let next=0;
  // Alternate interactive work with the oldest queued call. A conversation's
  // own reads and invalidations must still run in their original order.
  if(!lane.lastInteractive){
    const seen=new Set<string>();
    const interactive=lane.queue.findIndex(job=>{
      if(seen.has(job.affinity))return false;
      seen.add(job.affinity);
      return job.priority==='interactive';
    });
    if(interactive>=0)next=interactive;
  }
  const job=lane.queue.splice(next,1)[0];if(!job){lane.worker?.unref();this.scheduleIdleReclaim(lane);return;}
  this.clearIdleTimer(lane);
  lane.lastInteractive=job.priority==='interactive';
  job.startedAt=performance.now();this.maxQueueMs=Math.max(this.maxQueueMs,job.startedAt-job.createdAt);
  if(!lane.worker)this.spawnWorker(lane);
  const worker=lane.worker!;
  lane.current=job;worker.ref();
  job.timer=setTimeout(()=>{
    if(lane.current!==job)return;
    this.timeouts++;
    this.retireWorker(lane,worker);
    this.finish(lane,new Error('历史读取超时，请稍后重试'));
  },30000);
  worker.postMessage({id:job.id,method:job.method,args:job.args,env:job.env});
}

private spawnWorker(lane:Lane):void{
  const worker=new Worker(this.workerUrl,{
    // Test loaders may expand execArgv with process-only V8 flags. A worker
    // needs only the TS loader in source runs, and no flags after compilation.
    execArgv:this.workerUrl.pathname.endsWith('.ts')?['--import',tsxLoader]:[],
    resourceLimits:{maxOldGenerationSizeMb:384},
  });
  lane.worker=worker;this.residentWorkers++;
  worker.on('message',(message:{id:number;value?:unknown;error?:string})=>{
    if(lane.worker===worker&&lane.current?.id===message.id)this.finish(lane,message.error?new Error(message.error):undefined,message.value);
  });
  const failed=()=>{
    if(lane.worker!==worker)return;
    this.retireWorker(lane,worker);
    this.finish(lane,new Error('历史读取工作线程已退出，请重试'));
  };
  worker.on('error',failed);worker.on('exit',failed);
}
/** Drop the worker and the V8 isolate plus caches it accumulated. The lane
 * rebuilds the worker on its next job, so only an idle slot may be retired. */
private retireWorker(lane:Lane,worker:Worker):void{
  if(lane.worker!==worker)return;
  lane.worker=undefined;this.residentWorkers--;
  this.clearIdleTimer(lane);
  void worker.terminate();
}
private clearIdleTimer(lane:Lane):void{
  if(lane.idleTimer){clearTimeout(lane.idleTimer);lane.idleTimer=undefined;}
}
private scheduleIdleReclaim(lane:Lane):void{
  this.clearIdleTimer(lane);
  const worker=lane.worker;
  if(this.closed||lane.keepWarm||!worker||lane.current||lane.queue.length)return;
  const timer=setTimeout(()=>{
    if(lane.idleTimer!==timer)return;
    lane.idleTimer=undefined;
    // A request after the timer was armed may have reused the worker. The lane
    // identity check also protects a slot whose worker failed and was replaced.
    if(lane.worker!==worker||lane.current||lane.queue.length)return;
    this.reclaimed++;this.retireWorker(lane,worker);
    // The retired worker owned this conversation's read cursor. Releasing the
    // affinity lets the next read reuse the warm slot and rebuild from disk;
    // the replacement worker never sees the stale cache.
    for(const [key,value]of this.assignments)if(value.lane===lane&&!value.pending)this.assignments.delete(key);
  },this.idleReclaimMs);
  timer.unref();
  lane.idleTimer=timer;
}
private discardUnobserved(job:Job){
  if(job.retained||job.waiters)return;
  const assignment=this.assignments.get(job.affinity);
  const queue=assignment?.lane.queue;
  const index=queue?.indexOf(job)??-1;
  // Running work keeps its worker/cache; only an unneeded queued read is removed.
  if(index<0)return;
  queue!.splice(index,1);assignment!.pending--;
  this.discarded++;
  if(this.assignments.size>128&&!assignment!.pending)this.assignments.delete(job.affinity);
  if(this.pendingJobs.get(job.key)===job){this.pending.delete(job.key);this.pendingJobs.delete(job.key);}
  job.reject(new DOMException('历史读取已取消','AbortError'));
}
private observe<T>(job:Job,result:Promise<T>,signal?:AbortSignal):Promise<T>{
  if(!signal){job.retained=true;return result;}
  job.waiters++;
  return new Promise<T>((resolve,reject)=>{
    let settled=false;
    const finish=(callback:(value:any)=>void,value:unknown)=>{
      if(settled)return;
      settled=true;signal.removeEventListener('abort',aborted);job.waiters--;callback(value);
    };
    const aborted=()=>{finish(reject,new DOMException('历史读取已取消','AbortError'));this.discardUnobserved(job);};
    signal.addEventListener('abort',aborted,{once:true});
    result.then(value=>finish(resolve,value),error=>finish(reject,error));
    if(signal.aborted)aborted();
  });
}
call<T>(method:string,args:unknown[],priority:ReadPriority='interactive',signal?:AbortSignal):Promise<T>{
  if(signal?.aborted)return Promise.reject(new DOMException('历史读取已取消','AbortError'));
  if(this.closed)return Promise.reject(new Error('历史读取工作线程池已关闭'));
  const env={CODEX_HOME:process.env.CODEX_HOME,CODEX_MOBILE_CONTROL_HOME:process.env.CODEX_MOBILE_CONTROL_HOME,DSH_HOME:process.env.DSH_HOME,ZCODE_STORAGE_DIR:process.env.ZCODE_STORAGE_DIR,ZCODE_DATA_BASE_DIR:process.env.ZCODE_DATA_BASE_DIR};
  const affinity=JSON.stringify([env,String(args[0]||'')]);
  const assignment=this.laneFor(affinity),lane=assignment.lane;
  // A read requested after an invalidation must run behind it, even when an
  // identical earlier read is still pending. Keep deduplication within each revision.
  const revision=assignment.revision+Number(method==='invalidateCodexHistory');
  const key=JSON.stringify([env,method,args,revision]);
  const existing=this.pending.get(key);
  if(existing){
    this.deduplicated++;
    if(priority==='interactive'){const job=this.pendingJobs.get(key);if(job)job.priority='interactive';}
    return this.observe(this.pendingJobs.get(key)!,existing,signal);
  }
  if(lane.queue.length>=64)return Promise.reject(new Error('历史读取请求较多，请稍后重试'));
  assignment.revision=revision;assignment.pending++;
  let job!:Job;
  const result=new Promise<T>((resolve,reject)=>{
    job={id:++this.sequence,key,affinity,method,args,env,priority,waiters:0,retained:false,createdAt:performance.now(),resolve,reject};
    this.pendingJobs.set(key,job);lane.queue.push(job);this.dispatch(lane);
  }).finally(()=>{if(this.pendingJobs.get(key)===job){this.pending.delete(key);this.pendingJobs.delete(key);}});
  this.pending.set(key,result);return this.observe(job,result,signal);
}

/** Boot the lanes that stay resident before the first read. Spawning a worker
 * and loading the history module measured ~320-740ms, which the first
 * conversation open paid on top of its own read. Only the keep-warm lane is
 * worth that cost: every other slot rebuilds on demand and is reclaimed again
 * when idle, so prewarming it would only delay its eventual release. */
async warm():Promise<void>{
  if(this.closed)return;
  const lanes=this.lanes.slice(0,this.keepWarmLanes);
  await Promise.all(lanes.map((_,index)=>this.call('ping',[`warm-${index}`],'background').catch(()=>{})));
}
async close():Promise<void>{
  this.closed=true;
  const workers:Promise<number>[]=[];
  for(const lane of this.lanes){
    this.clearIdleTimer(lane);
    if(lane.worker){workers.push(lane.worker.terminate());lane.worker=undefined;this.residentWorkers--;}
    if(lane.current){clearTimeout(lane.current.timer);lane.current.reject(new Error('历史读取工作线程池已关闭'));lane.current=undefined;}
    for(const job of lane.queue.splice(0))job.reject(new Error('历史读取工作线程池已关闭'));
  }
  this.assignments.clear();await Promise.all(workers);
}
}

// The main pool serves conversation opens, so one lane stays warm; the other
// lane starts on demand and is reclaimed once its work drains.
const pool=new HistoryWorkerPool(undefined,2,{keepWarmLanes:1});
// Token snapshots and sidebar metadata must not queue behind transcript parsing.
// Neither is needed to open a conversation, so both start lazily and rebuild
// only when their own read arrives.
const metadataPool=new HistoryWorkerPool(undefined,1);
// Directory/sidebar reads cannot queue behind a compressed usage snapshot.
// This worker never decodes transcripts or archived rollouts. It stays resident
// because a cold spawn costs over 400ms, and the sidebar's first-paint budget is
// 400ms: rebuilding it returns an empty thread list on reconnect. Keeping one
// sidebar lane holds the first screen's data at a measured 31ms per read.
const sidebarPool=new HistoryWorkerPool(undefined,1,{keepWarmLanes:1});
// Native ZCode discovery can cold-read hundreds of session revisions. It must
// never occupy Codex usage/completion capacity while its index warms up, and
// its source read is likewise budgeted per sidebar refresh.
const nativeMetadataPool=new HistoryWorkerPool(undefined,1);
export function historyWorkerStatus(){
  const main=pool.status(),metadata=metadataPool.status(),sidebar=sidebarPool.status(),nativeMetadata=nativeMetadataPool.status();
  return {...main,residentWorkers:main.residentWorkers+metadata.residentWorkers+sidebar.residentWorkers+nativeMetadata.residentWorkers,
    metadata,sidebar,nativeMetadata};
}
export async function warmHistoryWorkers(){await Promise.all([pool.warm(),metadataPool.warm(),sidebarPool.warm(),nativeMetadataPool.warm()]);}
export async function closeHistoryWorkers(){await Promise.all([pool.close(),metadataPool.close(),sidebarPool.close(),nativeMetadataPool.close()]);}
export function historyWorkerCall<T>(method:string,args:unknown[],priority:ReadPriority='interactive',signal?:AbortSignal):Promise<T>{return pool.call<T>(method,args,priority,signal);}
export function metadataWorkerCall<T>(method:string,args:unknown[]):Promise<T>{return (method==='readDesktopSidebar'?sidebarPool:method==='readZcodeNativeMetadata'?nativeMetadataPool:metadataPool).call<T>(method,args);}
