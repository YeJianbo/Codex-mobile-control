import {usageWorkerOptions,usageReaderInstalled,readUsageProjection} from './usage-reader.mjs';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {isDeepStrictEqual} from 'node:util';

const summaryLimit=40;
const summaryByteLimit=8*1024*1024;

/** Retain native metering off the HTTP thread; repeated refreshes share its caches. */
export class ExternalUsageIndexer{
  // `timeoutMs` is injectable so regression tests can accelerate the deadline.
  // `now` is injectable for the same reason: the summary cache windows are
  // wall-clock based.
  constructor(directory,{timeoutMs=60000,now=Date.now,freshMs=15000,staleMs=120000,idleMs=600000}={}){this.directory=directory;this.worker=null;this.activityWorker=null;this.openCodeWorker=null;this.piWorker=null;this.lightWorker=null;this.pending=null;this.progress={running:false};this.requests=new Map();this.orphaned=new Map();this.inflight=new Map();this.summaries=new Map();this.summaryBytes=0;this.summaryRefreshing=new Set();this.nextRequest=0;this.timeoutMs=timeoutMs;this.now=now;this.freshMs=freshMs;this.staleMs=staleMs;this.idleMs=idleMs;this.idleTimers=new Map();this.closed=false;}
  // Isolate heavy sources (opencode, pi) and keep fast sources (claude/grok/
  // hermes/deepseek/research) off the zcode lane so one large rebuild cannot
  // head-of-line block unrelated statistics cards.
  summaryLane(source){
    if(source==='opencode')return 'openCodeWorker';
    if(source==='pi')return 'piWorker';
    if(source==='zcode')return 'worker';
    return 'lightWorker';
  }
  // Each lane retires independently. An orphan still owns its worker until
  // the late result or cancellation acknowledgement arrives.
  scheduleIdle(){
    if(this.closed)return;
    const busy=new Set();
    for(const request of this.requests.values())busy.add(request.worker);
    for(const orphan of this.orphaned.values())busy.add(orphan.worker);
    if(this.pending)busy.add(this.worker);
    for(const lane of ['worker','activityWorker','openCodeWorker','piWorker','lightWorker']){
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
  ensureWorker(lane='worker'){
    if(this.closed)throw Error('用量扫描线程已关闭');
    clearTimeout(this.idleTimers.get(lane));this.idleTimers.delete(lane);
    if(!this[lane]){
      // OpenCode v2 expands inline message content while reading SQLite. Its
      // peak heap must not share the budget used by ZCode and other indexes.
      const maxOldGenerationSizeMb=lane==='openCodeWorker'||lane==='piWorker'?256:192;
      const worker=new Worker(new URL(import.meta.url),{...usageWorkerOptions({directory:this.directory,lane}),execArgv:[],resourceLimits:{maxOldGenerationSizeMb}});
      this[lane]=worker;
      worker.on('message',message=>this.handle(message));
      worker.on('error',error=>this.workerError(lane,worker,error));
      worker.on('exit',code=>this.workerError(lane,worker,Error('原生用量扫描线程已退出 ('+code+')')));
    }
    return this[lane];
  }
  handle(message){
    if(message.type==='summary'){
      if(message.id===undefined)return;
      const request=this.requests.get(message.id);
      if(request){
        this.requests.delete(message.id);clearTimeout(request.timer);
        if(message.error)request.reject(Error(message.error));else{
          if(request.summaryKey!==undefined)this.rememberSummary(request.summaryKey,message.result);
          request.resolve(message.result);
        }
        this.scheduleIdle();
        return;
      }
      // Late reply or cancellation acknowledgement for work whose caller
      // already timed out: free the capacity slot, discard the stale result.
      // Ids are never reused, so newer requests are untouched.
      this.orphaned.delete(message.id);
      this.scheduleIdle();
      return;
    }
    const result=message.result;
    this.invalidateSummaries(result.changedSources??Object.keys(result.sources??{}));
    this.resolve?.(result);
  }
  workerError(lane,worker,error){
    if(this[lane]!==worker)return;
    this[lane]=null;
    if(lane==='worker')this.reject?.(error);
    for(const [id,request] of this.requests)if(request.worker===worker){clearTimeout(request.timer);request.reject(error);this.requests.delete(id);}
    for(const [id,orphan] of this.orphaned)if(orphan.worker===worker)this.orphaned.delete(id);
    this.scheduleIdle();
  }
  start(){
    if(this.pending)return this.pending;
    let worker;
    try{
      worker=this.ensureWorker();
      this.lastRefreshStarted=this.now();
      this.progress={running:true};
      const shared=new Promise((resolve,reject)=>{this.resolve=resolve;this.reject=reject;});
      const openCode=this.refreshQuery('opencode').then(
        result=>({ok:true,changed:result.changed}),
        error=>({ok:false,changed:false,error:error?.message||'OpenCode 用量索引刷新失败'})
      );
      this.pending=Promise.all([shared,openCode]).then(([result,code])=>{
        if(this.closed)throw Error('用量扫描线程已关闭');
        const changedSources=code.changed?[...result.changedSources,'opencode']:result.changedSources;
        const combined={...result,sources:{...result.sources,opencode:code.ok},changedSources};
        this.progress={...combined,running:false,...(!code.ok?{error:code.error}:{})};
        return combined;
      },error=>{
        this.progress={running:false,...(this.closed?{}:{error:error.message})};
        throw error;
      }).finally(()=>this.clear());
      worker.postMessage('refresh');return this.pending;
    }catch(error){
      this.clear();
      this.progress={running:false,...(this.closed?{}:{error:error.message})};
      throw error;
    }
  }
  refreshQuery(source){
    return this.query(this.summaryLane(source),{type:'summary',operation:'refresh-source',source,range:'year',bounds:{}}).then(result=>{
      if(result.changed)this.invalidateSummaries([source]);
      return result;
    });
  }
  refreshSource(source){return this.refreshQuery(source).then(()=>true);}
  summary(source,range='week',bounds={}){
    if(this.closed)throw Error('用量扫描线程已关闭');
    // Only this endpoint gets a short response cache: the summary is what the
    // statistics page polls, while analytics/refresh keep their own paths.
    // The local day is part of the key because every range is relative to it.
    const command={type:'summary',source,range,bounds};
    const lane=this.summaryLane(source);
    const key=JSON.stringify([source,range,bounds,new Date(this.now()).setHours(0,0,0,0)]);
    const cached=this.summaries.get(key),age=cached===undefined?Infinity:this.now()-cached.at;
    if(cached&&age<this.staleMs){
      this.summaries.delete(key);this.summaries.set(key,cached);
      // Stale-while-revalidate: answer immediately and refresh at most once
      // per key in the background. A failed refresh keeps the previous result
      // until the stale window ends; the next caller then waits as before.
      if(age>=this.freshMs&&!this.summaryRefreshing.has(key)){
        this.summaryRefreshing.add(key);
        Promise.resolve().then(()=>this.query(lane,command,key))
          .catch(()=>{})
          .finally(()=>this.summaryRefreshing.delete(key));
      }
      return Promise.resolve(cached.result);
    }
    return this.query(lane,command,key);
  }
  rememberSummary(key,result){
    if(this.closed||result?.freshness?.stale)return;
    // Keep only summary.result payloads (never the scanned rows) and bound the
    // map so browsing many sources cannot pin main-thread memory.
    const bytes=Buffer.byteLength(JSON.stringify(result));
    this.removeSummary(key);
    if(bytes>summaryByteLimit)return;
    this.summaries.set(key,{at:this.now(),source:JSON.parse(key)[0],result,bytes});
    this.summaryBytes+=bytes;
    while(this.summaries.size>summaryLimit||this.summaryBytes>summaryByteLimit)this.removeSummary(this.summaries.keys().next().value);
  }
  removeSummary(key){
    const cached=this.summaries.get(key);
    if(cached){this.summaryBytes-=cached.bytes;this.summaries.delete(key);}
  }
  invalidateSummaries(sources){
    const changed=new Set(sources);
    for(const [key,summary] of this.summaries)if(changed.has(summary.source))this.removeSummary(key);
  }
  analytics(source,range='week',bounds={},view='tools',filters={}){
    // A large tool/skill transcript scan must not sit ahead of quota/calendar reads.
    if(view==='speed'&&this.now()-(this.lastRefreshStarted??-Infinity)>=60000)void this.start().catch(()=>{});
    const activity=this.query('activityWorker',{type:'summary',operation:'analytics',source,range,bounds,view,filters});
    if(view!=='refresh'||!['all','opencode'].includes(source))return activity;
    return Promise.all([activity,this.refreshSource('opencode').catch(()=>false)]).then(([result,refreshed])=>{
      if(refreshed)return result;
      const {opencode,...harnesses}=result.harnesses;
      return {...result,harnesses,failedSources:[...new Set([...result.failedSources,'opencode'])]};
    });
  }
  query(lane,command,summaryKey){
    if(this.closed)throw Error('用量扫描线程已关闭');
    const key=JSON.stringify([lane,command,summaryKey]),existing=this.inflight.get(key);if(existing)return existing;
    // Timed-out work may still be queued or executing inside the worker, so it
    // keeps occupying capacity until the worker confirms it finished or was
    // cancelled; a stalled worker therefore hits this bound instead of
    // accumulating unhandled work for free.
    if(this.requests.size+this.orphaned.size>=64)return Promise.reject(Error('统计请求过多，请稍后重试'));
    const worker=this.ensureWorker(lane),id=++this.nextRequest;
    const result=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        this.requests.delete(id);
        this.orphaned.set(id,{worker,key});
        try{worker.postMessage({type:'cancel',id});}catch{}
        reject(Error('原生统计查询超时'));
      },this.timeoutMs);
      this.requests.set(id,{resolve,reject,timer,worker,summaryKey});
      try{worker.postMessage({...command,id});}
      catch(error){this.requests.delete(id);clearTimeout(timer);reject(error);this.scheduleIdle();}
    });
    this.inflight.set(key,result);
    result.finally(()=>{if(this.inflight.get(key)===result)this.inflight.delete(key);}).catch(()=>{});
    return result;
  }
  clear(){this.pending=null;this.resolve=null;this.reject=null;this.scheduleIdle();}
  async close(){
    this.closed=true;for(const timer of this.idleTimers.values())clearTimeout(timer);this.idleTimers.clear();
    this.summaries.clear();this.summaryBytes=0;this.summaryRefreshing.clear();
    const closed=Error('用量扫描线程已关闭');
    this.reject?.(closed);
    for(const [id,request] of this.requests){clearTimeout(request.timer);request.reject(closed);this.requests.delete(id);}
    await Promise.all([this.worker?.terminate(),this.activityWorker?.terminate(),this.openCodeWorker?.terminate(),this.piWorker?.terminate(),this.lightWorker?.terminate()]);
    this.requests.clear();this.orphaned.clear();this.worker=null;this.activityWorker=null;this.openCodeWorker=null;this.piWorker=null;this.lightWorker=null;
  }
}

/**
 * Speed aggregation for one harness source, shared by the worker's `speed`
 * view. Cache validity is decided by the per-source marker retained() bumps —
 * a refresh of another source (or an idempotent re-retain of this one) must
 * not recompute, while a real addition/change/deletion of this source's rows
 * must invalidate immediately.
 */
export async function speedAnalytics({directory,source,range,bounds,filters,since,until,cache}){
  const {DatabaseSync}=await import('node:sqlite'),{existsSync}=await import('node:fs'),{join}=await import('node:path');
  const {ExternalUsage}=await import('./external-usage.mjs'),{harnessSpeed}=await import('./harness-analytics.mjs');
  const file=join(directory,source==='agy'?'agy-usage.sqlite':'external-history.sqlite');
  const marker=ExternalUsage.sourceMarker(file,source);
  const key=JSON.stringify([source,range,bounds,filters,new Date().setHours(0,0,0,0)]),cached=cache.get(key);
  if(cached?.marker===marker&&Date.now()-cached.at<300000)return cached.result;
  let result=null,rustVersion=null;
  if(usageReaderInstalled&&existsSync(file)){
    try{
      const reply=await readUsageProjection('external_usage_speed',{
        mode:'harness',file,source,since,until,filters,
        ...(source!=='agy'&&cached?.source===source&&cached?.version!=null?{version:cached.version}:{}),
      });
      if(reply&&typeof reply==='object'){
        if(reply.unchanged===true&&cached?.result&&reply.version===cached.version){
          cached.marker=marker;cached.at=Date.now();
          return cached.result;
        }
        if(reply.totals&&Array.isArray(reply.groups)&&Array.isArray(reply.recent)){
          const {meta:_meta,version,...rest}=reply;
          result=rest;
          if(version!=null)rustVersion=version;
        }
      }
    }catch{result=null;}
  }
  if(!result){
    const readRows=()=>{
      const rows=[];
      if(existsSync(file)){
        const db=new DatabaseSync(file,{readOnly:true});
        try{
          db.exec('PRAGMA busy_timeout=250');
          if(source==='agy'){
            const seen=new Set();
            for(const r of db.prepare('SELECT file,idx,data FROM usage WHERE time>=? AND time<=?').iterate(since,until)){
              const v=JSON.parse(r.data),identity=v.messageId?JSON.stringify([v.model,v.messageId]):r.file+':'+r.idx;
              if(!seen.has(identity)){seen.add(identity);rows.push(v);}
            }
          }else for(const r of db.prepare('SELECT data FROM usage WHERE source=? AND time>=? AND time<=?').iterate(source,since,until))rows.push(JSON.parse(r.data));
        }finally{db.close();}
      }
      return rows;
    };
    result=harnessSpeed(source,readRows(),filters);
  }
  for(const [name,item] of cache)if(item.source===source&&item.marker!==marker)cache.delete(name);
  cache.set(key,{source,marker,version:rustVersion,at:Date.now(),result});
  if(cache.size>24)cache.delete(cache.keys().next().value);
  return result;
}

if(!isMainThread&&workerData?.directory){
  const {ExternalUsage}=await import('./external-usage.mjs');
  const {calendarRange}=await import('./analytics-core.mjs');
  const usage=new ExternalUsage(undefined,{dir:workerData.directory,refreshMs:60000});
  const {HarnessAnalytics,ACTIVITY_SOURCES}=await import('./harness-analytics.mjs');
  const activity=new HarnessAnalytics(workerData.directory);
  const reading=new Map();
  const reportedSnapshots=new Map();
  const refreshSource=async(source,range='year',bounds={},dropped)=>{
    const previous=reportedSnapshots.get(source);
    await summary(source,range,bounds,dropped,true);
    const current=usage.cache.get(source);
    if(current)reportedSnapshots.set(source,current);
    return previous?.rows!==current?.rows||previous?.events!==current?.events||!isDeepStrictEqual(previous?.coverage,current?.coverage);
  };
  function summary(source,range,bounds,dropped,force){
    // Refresh jobs and HTTP queries share the same source cache. Serialize only
    // the same source so simultaneous cold reads cannot scan it twice.
    const previous=reading.get(source)||Promise.resolve();
    const result=previous.catch(()=>{}).then(async()=>{
      // The caller already timed out; skip the queued scan instead of
      // repeating work nobody is waiting for.
      if(dropped&&dropped())throw Error('统计查询已取消');
      // Maintenance callers (refresh command) must complete the scan before
      // reporting progress; HTTP queries take the stale-while-revalidate path.
      // Each source refreshes through its own real read path — routing every
      // source through scanSource would retain one source's rows under
      // another's name (claude/grok/opencode are not scanSource sources).
      if(force){
        usage.rotate();
        if(source==='opencode'){
          await usage.backgroundRefreshes?.get(source);
          return usage.opencode('year',bounds);
        }
        if(source==='claude'||source==='grok'){
          const scan=()=>usage.records(source);
          let cached=usage.cache.get(source)??usage.restorePersistedUsage?.(source,calendarRange(range,Date.now(),bounds));
          if(cached){usage.cache.set(source,cached);if(Date.now()-(cached.checkedAt||0)>=usage.refreshMs)usage.kickRefresh(source,scan);return cached;}
          usage.kickRefresh(source,scan);
          return {rows:[],coverage:{available:false,building:true},checkedAt:0};
        }
        // Refresh means "bring stale sources up to date", not "rescan the
        // world": a source scanned inside its refresh window is returned as
        // is. With a snapshot (memory or persisted) a refresh now only kicks
        // the single-flight background scan and returns the snapshot — a
        // normal refresh must never rebuild synchronously on this lane.
        const restoreWindow=calendarRange(range,Date.now(),bounds);
        let cached=usage.cache.get(source)??usage.restorePersistedUsage?.(source,restoreWindow)??(source==='deepseek'?usage.restoreDeepSeekUsage(restoreWindow):null);
        if(cached){
          usage.cache.set(source,cached);
          if(Date.now()-cached.checkedAt>=usage.refreshMsFor(source))usage.kickRefresh(source);
          return cached;
        }
        usage.kickRefresh(source);
        return {rows:[],coverage:{available:false,building:true},checkedAt:0};
      }
      return usage.summary(source,range,bounds);
    });
    reading.set(source,result);
    result.finally(()=>{if(reading.get(source)===result)reading.delete(source);}).catch(()=>{});
    return result;
  }
  const cancelled=new Set();
  parentPort.on('message',async command=>{
    if(command?.type==='cancel'){if(command.id!==undefined)cancelled.add(command.id);return;}
    if(command?.type==='summary'){
      try{
        let result;
        if(command.operation==='analytics'){
          if(!['tools','skills','changes','speed','refresh'].includes(command.view))throw Error('统计类型无效');
          const {calendarRange}=await import('./analytics-core.mjs'),{since,until}=calendarRange(command.range,Date.now(),command.bounds);
          // Reject invalid speed filters before scanning anything, as before.
          if(command.view==='speed'){const {harnessSpeed}=await import('./harness-analytics.mjs');harnessSpeed('claude',[],command.filters);}
          const sources=command.source==='all'?ACTIVITY_SOURCES:[command.source];
          if(sources.some(source=>!ACTIVITY_SOURCES.includes(source)))throw Error('统计来源无效');
          const items={},failedSources=[];
          // Batch non-agy speed sources through a single SQLite scan and one IPC
          // round trip when viewing all harnesses together.
          const speedCache=command.view==='speed'?(usage.speedSummaries??=new Map()):null;
          let batchHandled=new Set();
          if(command.view==='speed'&&usageReaderInstalled&&sources.length>1){
            const {existsSync}=await import('node:fs'),{join}=await import('node:path');
            const {ExternalUsage}=await import('./external-usage.mjs');
            const file=join(workerData.directory,'external-history.sqlite');
            if(existsSync(file)){
              const day=new Date().setHours(0,0,0,0);
              const pending=[],versions={},markers={};
              let markerMap=null;
              try{
                const {DatabaseSync}=await import('node:sqlite');
                const db=new DatabaseSync(file,{readOnly:true});
                try{
                  db.exec('PRAGMA busy_timeout=250');
                  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_source_state'").get()){
                    markerMap=new Map();
                    for(const row of db.prepare('SELECT source,version FROM usage_source_state').all())markerMap.set(row.source,'v'+(row.version??0));
                  }
                }finally{db.close();}
              }catch{markerMap=null;}
              for(const s of sources){
                if(s==='agy')continue;
                const marker=markerMap?(markerMap.get(s)??'v0'):ExternalUsage.sourceMarker(file,s);
                const key=JSON.stringify([s,command.range,command.bounds,command.filters,day]);
                const cached=speedCache.get(key);
                if(cached?.marker===marker&&Date.now()-cached.at<300000){
                  items[s]=cached.result;batchHandled.add(s);continue;
                }
                pending.push(s);markers[s]=marker;
                if(cached?.source===s&&cached?.version!=null)versions[s]=cached.version;
              }
              if(pending.length){
                try{
                  const reply=await readUsageProjection('external_usage_speed',{
                    mode:'harness_batch',file,sources:pending,since,until,filters:command.filters,versions,
                  });
                  if(reply&&reply.sources&&typeof reply.sources==='object'){
                    for(const s of pending){
                      const entry=reply.sources[s];
                      if(!entry||typeof entry!=='object')continue;
                      const key=JSON.stringify([s,command.range,command.bounds,command.filters,day]);
                      const cached=speedCache.get(key);
                      if(entry.unchanged===true&&cached?.result&&entry.version===cached.version){
                        cached.marker=markers[s];cached.at=Date.now();
                        items[s]=cached.result;batchHandled.add(s);continue;
                      }
                      if(entry.totals&&Array.isArray(entry.groups)&&Array.isArray(entry.recent)){
                        const {meta:_meta,version,...rest}=entry;
                        for(const [name,item] of speedCache)if(item.source===s&&item.marker!==markers[s])speedCache.delete(name);
                        speedCache.set(key,{source:s,marker:markers[s],version:version??null,at:Date.now(),result:rest});
                        if(speedCache.size>24)speedCache.delete(speedCache.keys().next().value);
                        items[s]=rest;batchHandled.add(s);
                      }
                    }
                  }
                }catch{}
              }
            }
          }
          // Sources are independent transcript trees, so they scan concurrently.
          // Serially this is 10 × full-history walks and blocks the first paint
          // for >10s on every cold cache.
          const one=async source=>{
            if(batchHandled.has(source))return;
            try{
              if(command.view==='refresh'){
                activity.refreshRequested.add(source);
                items[source]={refreshed:true};
              }else if(command.view==='speed'){
                items[source]=await speedAnalytics({directory:workerData.directory,source,range:command.range,bounds:command.bounds,filters:command.filters,since,until,cache:speedCache});
              }else items[source]=await activity.activity(source,command.range,command.bounds);
            }catch{failedSources.push(source);}
          };
          await Promise.all(sources.map(one));
          // Keep a stable payload order even though the scans finished out of order.
          const ordered={};for(const source of sources)if(items[source]!==undefined)ordered[source]=items[source];
          result={harnesses:ordered,failedSources};
        }else if(command.operation==='refresh-source'){
          result={changed:await refreshSource(command.source,command.range,command.bounds,()=>cancelled.delete(command.id))};
        }else result=await summary(command.source,command.range,command.bounds,()=>cancelled.delete(command.id));
        parentPort.postMessage({type:'summary',id:command.id,result});
      }
      catch(error){parentPort.postMessage({type:'summary',id:command.id,error:error.message});}
      return;
    }
    if(command!=='refresh')return;
    const sources={},changedSources=[];
    // A full-refresh cycle used to saturate a core for 15-20 seconds straight
    // (claude alone ~6s), freezing the whole desktop on every console boot.
    // Breathe between sources so the scans stay background work.
    for(const source of ['zcode','hermes','grok','deepseek','pi','research','claude']){
      try{if(await refreshSource(source))changedSources.push(source);sources[source]=true;}catch{sources[source]=false;}
      await new Promise(resolve=>setTimeout(resolve,1500));
    }
    parentPort.postMessage({type:'refresh',result:{sources,changedSources,at:Date.now()}});
  });
  // Only the metering worker owns this cache. Opening the Tools tab must not
  // start a second DSH/ZCode scan in the activity worker.
  if(workerData.lane==='worker')for(const source of ['zcode','deepseek']){
    setTimeout(()=>{void summary(source,'week',{from:null,to:null}).catch(()=>{});},source==='zcode'?800:2600);
  }
}
