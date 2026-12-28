import {skillAnalytics} from './skill-analytics.mjs';
import fs from 'node:fs';import path from 'node:path';import {Worker} from 'node:worker_threads';import {analyticsDb} from './analytics-db.mjs';import {calendarRange,classifyTool,ANALYTICS_CLASSIFIER_VERSION} from './analytics-core.mjs';
import {tokenAnalytics} from './token-analytics.mjs';
import {pricingVersion} from './token-pricing.mjs';
import {readUsageProjection,usageReaderInstalled} from './usage-reader.mjs';
import {localDate,localHour} from './usage-dates.mjs';

// Local-day buckets partition [since,until] at local midnights so callers
// can assign rows to days without evaluating strftime on every row. Bounds
// are trimmed to [since,until]; setDate keeps local midnights across DST.
function localDayBuckets(since,until){
  const buckets=[];let cursor=new Date(since);cursor.setHours(0,0,0,0);
  while(cursor.getTime()<=until){
    const next=new Date(cursor);next.setDate(next.getDate()+1);
    const start=Math.max(cursor.getTime(),since),end=Math.min(next.getTime()-1,until);
    if(start<=end)buckets.push({date:[cursor.getFullYear(),String(cursor.getMonth()+1).padStart(2,'0'),String(cursor.getDate()).padStart(2,'0')].join('-'),start,end});
    cursor=next;
  }
  return buckets;
}

// Run reads on one snapshot. Only open/commit a transaction when the caller
// has none active; a nested caller keeps its own snapshot untouched.
function withReadSnapshot(db,read){
  if(db.isTransaction)return read();
  db.exec('BEGIN');
  try{const result=read();db.exec('COMMIT');return result;}
  catch(error){try{db.exec('ROLLBACK');}catch{}throw error;}
}

// A completed local day can be reused across restarts. The event triggers
// invalidate affected dates; partial boundary days are always computed live.
function calendarDays(db,kind,since,until,now,collect){
  const pending=[];
  let revision;
  const days=withReadSnapshot(db,()=>{
    revision=db.prepare('SELECT revision FROM event_revisions WHERE kind=?').get(kind).revision;
    const cached=new Map(db.prepare('SELECT start,end,data FROM closed_usage_days WHERE kind=? AND start>=? AND end<=?').all(kind,since,until).map(r=>[r.start,r]));
    return localDayBuckets(since,until).map(bucket=>{
      const {start,end}=bucket,hit=cached.get(start);
      if(hit?.end===end)return {bucket,value:JSON.parse(hit.data)};
      const value=collect(bucket);
      if(start===new Date(start).setHours(0,0,0,0)&&end===new Date(start).setHours(23,59,59,999)&&end<now)pending.push([kind,start,end,JSON.stringify(value)]);
      return {bucket,value};
    });
  });
  if(pending.length&&!db.isTransaction){
    // Never upgrade the read snapshot or publish a result across a concurrent backfill.
    const timeout=db.prepare('PRAGMA busy_timeout').get().timeout;
    try{
      db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      if(db.prepare('SELECT revision FROM event_revisions WHERE kind=?').get(kind).revision===revision){
        const put=db.prepare('INSERT OR REPLACE INTO closed_usage_days VALUES(?,?,?,?)');
        for(const row of pending)put.run(...row);
      }
      db.exec('COMMIT');
    }catch(error){
      if(db.isTransaction)db.exec('ROLLBACK');
      if(error.errcode!==5&&error.errcode!==6)throw error;
    }finally{db.exec('PRAGMA busy_timeout='+timeout);}
  }
  return days;
}

function activitySummary(db,since,until,now){
  // The activity page loads its token calendar separately. Restrict this query
  // to activity records so opening it never scans tool calls or prices tokens.
  const dayStmt=db.prepare("SELECT COUNT(DISTINCT time) minutes,json_group_array(DISTINCT session) FILTER(WHERE session IS NOT NULL) sessions FROM events INDEXED BY events_token_summary WHERE kind='activity' AND time>=? AND time<=?");
  const days=calendarDays(db,'activity',since,until,now,({start,end})=>{
    const row=dayStmt.get(start,end);
    return {minutes:row.minutes,sessions:JSON.parse(row.sessions)};
  });
  const daily=[],sessions=new Set();
  for(const {bucket,value} of days){
    if(value.minutes)daily.push({date:bucket.date,activeMinutes:value.minutes,activeSessions:value.sessions.length});
    for(const session of value.sessions)sessions.add(session);
  }
  const activeSessions=sessions.size;
  const byDay=new Map(daily.map(row=>[row.date,row]));
  const series=[];
  for(let date=new Date(since);date.getTime()<=until;date.setDate(date.getDate()+1)){
    const key=[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
    series.push({date:key,activeSessions:0,activeMinutes:0,...byDay.get(key)});
  }
  const scope=db.prepare('SELECT COUNT(*) files,COUNT(DISTINCT session) sessions,COALESCE(SUM(size),0) bytes,COALESCE(SUM(skipped),0) skippedRecords,COALESCE(SUM(size-offset),0) pendingBytes,SUM(CASE WHEN session IS NULL THEN 1 ELSE 0 END) unknownFiles FROM files').get();
  return {series,totals:{activeMinutes:daily.reduce((sum,row)=>sum+row.activeMinutes,0),activeDays:daily.filter(row=>row.activeMinutes>0).length,activeSessions},scope,tools:[]};
}

export class Analytics {
  constructor(home,dir,{now=()=>Date.now()}={}){this.home=home;this.dir=dir;this.now=now;fs.mkdirSync(dir,{recursive:true});this.file=path.join(dir,'activity.sqlite');this.db=analyticsDb(this.file);if(this.db.prepare("SELECT value FROM analytics_meta WHERE key='toolClassifierVersion'").get()?.value!==String(ANALYTICS_CLASSIFIER_VERSION)){for(const r of this.db.prepare("SELECT DISTINCT tool,category FROM events INDEXED BY events_tool_summary WHERE kind='tool'").all()){const category=classifyTool(r.tool||'');if(category!==r.category)this.db.prepare("UPDATE events SET category=? WHERE kind='tool' AND tool=?").run(category,r.tool);}this.db.prepare("INSERT INTO analytics_meta(key,value) VALUES('toolClassifierVersion',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(ANALYTICS_CLASSIFIER_VERSION));}this.summaryCache=new Map();this.worker=null;this.progress={running:false};try{this.progress={...JSON.parse(fs.readFileSync(path.join(dir,'status.json'),'utf8')),running:false};}catch{}}
  start(rebuild=false){if(this.worker)return {...this.progress,running:true};this.paused=false;this.progress={running:true,totalBytes:0,doneBytes:0,readBytes:0,completedFiles:0};this.worker=new Worker(new URL('./analytics-worker.mjs',import.meta.url),{workerData:{home:this.home,db:this.file,rebuild,now:this.now()},resourceLimits:{maxOldGenerationSizeMb:128}});this.worker.on('message',m=>{if(m.type==='progress')this.progress={...this.progress,...m};else if(m.type==='done')this.progress={...this.progress,running:false,cancelled:m.cancelled,at:m.at};else if(m.type==='failure')this.progress={...this.progress,running:false,error:m.message};});this.worker.on('error',e=>{this.progress={...this.progress,running:false,error:e.message};});this.worker.on('exit',()=>{this.worker=null;this.progress.running=false;fs.writeFileSync(path.join(this.dir,'status.json'),JSON.stringify(this.progress));});return this.progress;}
  pause(){this.paused=true;this.worker?.postMessage('cancel');return {...this.progress,cancelling:!!this.worker};}
  close(){this.worker?.postMessage('cancel');this.db.close();}
  startUnlessPaused(){this.paused=!!this.progress.cancelled;if(!this.paused)this.start();}
  summary(range='week',filters={},bounds={}){
    const now=(this.now??Date.now)(),view=filters.view==='changes'?'tools':filters.view;
    const kinds=view==='activity'?['activity']:['tokens','calendar'].includes(view)?['token']:view==='tools'?['tool']:view==='skills'?['skill']:['activity','token','tool','skill'];
    // A newly indexed token must not invalidate an unchanged tools/skills page.
    // Revisions are updated transactionally for inserts, corrections and deletion.
    const revisions=this.db.prepare('SELECT kind,revision FROM event_revisions WHERE kind IN ('+kinds.map(()=>'?').join(',')+') ORDER BY kind').all(...kinds);
    const cacheDay=new Date(now).setHours(0,0,0,0),revision=JSON.stringify(revisions);
    const cacheKey=JSON.stringify([range,{...filters,view},bounds,cacheDay,pricingVersion(now)]),cached=this.summaryCache.get(cacheKey);
    if(cached?.revision===revision&&now-cached.at<300000){
      const scope=this.db.prepare('SELECT COUNT(*) files,COUNT(DISTINCT session) sessions,COALESCE(SUM(size),0) bytes,COALESCE(SUM(skipped),0) skippedRecords,COALESCE(SUM(size-offset),0) pendingBytes,SUM(CASE WHEN session IS NULL THEN 1 ELSE 0 END) unknownFiles FROM files').get();
      return {...cached.result,scope:Object.fromEntries(Object.keys(cached.result.scope).map(key=>[key,scope[key]])),progress:this.progress};
    }
    const remember=result=>{
      if(!cached&&this.summaryCache.size>=24)this.summaryCache.delete(this.summaryCache.keys().next().value);
      this.summaryCache.set(cacheKey,{at:now,revision,result});
      return result;
    };
    const {since,until}=calendarRange(range,now,bounds);const day="strftime('%Y-%m-%d',time/1000,'unixepoch','localtime')";
    if(filters.view==='activity'){
      const result={range,since,until,...activitySummary(this.db,since,until,now),progress:this.progress,retention:{enabled:true,refreshSeconds:300},scopeLabel:'本机已采集历史；删除会话后保留计量记录',activityDefinition:'含日志事件的分钟数（估算，不是连续工作时长）'};
      return remember(result);
    }
    if(filters.view==='calendar'||filters.view==='tokens'){
      let tokens;
      if(filters.view==='calendar'){
        const dayStmt=this.db.prepare("SELECT model,SUM(input) input,SUM(output) output FROM token_usage WHERE kind='token' AND time>=? AND time<=? GROUP BY model ORDER BY model");
        const days=calendarDays(this.db,'token',since,until,now,({start,end})=>dayStmt.all(start,end));
        tokens={modelSeries:days.flatMap(({bucket,value})=>value.map(row=>({date:bucket.date,...row})))};
      }else tokens=tokenAnalytics(this.db,since,until,filters,now);
      const scope=this.db.prepare('SELECT COUNT(*) files,COALESCE(SUM(skipped),0) skippedRecords FROM files').get();
      const result={range,since,until,tokens,series:[],totals:{},tools:[],scope,progress:this.progress,retention:{enabled:true,refreshSeconds:300}};
      return remember(result);
    }
    if(['tools','changes','skills'].includes(filters.view)){
      const scope=this.db.prepare('SELECT COUNT(*) files,COALESCE(SUM(skipped),0) skippedRecords FROM files').get();
      let tools=[],series=[],totals={};
      if(filters.view!=='skills'){
        tools=this.db.prepare("SELECT tool name,category,COUNT(*) count FROM events INDEXED BY events_tool_summary WHERE kind='tool' AND time>=? AND time<=? GROUP BY tool,category ORDER BY count DESC LIMIT 30").all(since,until);
        series=this.db.prepare(`SELECT ${day} date,SUM(category='write') writes,SUM(category='read') reads,SUM(category='command') commands,SUM(category='other') other,COUNT(*) toolCalls FROM events INDEXED BY events_tool_summary WHERE kind='tool' AND time>=? AND time<=? GROUP BY date ORDER BY date`).all(since,until);
        const days=new Map(series.map(row=>[row.date,row]));series=[];
        for(let date=new Date(since);date.getTime()<=until;date.setDate(date.getDate()+1)){const key=[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');series.push({date:key,reads:0,writes:0,commands:0,other:0,toolCalls:0,...days.get(key)});}
        totals=series.reduce((sum,row)=>{for(const key of ['reads','writes','commands','other','toolCalls'])sum[key]=(sum[key]||0)+row[key];return sum;},{reads:0,writes:0,commands:0,other:0,toolCalls:0});
      }
      const result={range,since,until,series,tools,totals,scope,skills:filters.view==='skills'?skillAnalytics(this.db,since,until):undefined,progress:this.progress,retention:{enabled:true,refreshSeconds:300},changeDefinition:'可识别读写与执行调用，不是 Git 变更行数'};
      return remember(result);
    }
    const daily=this.db.prepare(`SELECT ${day} date,COUNT(DISTINCT CASE WHEN kind='activity' THEN session END) activeSessions,COUNT(DISTINCT CASE WHEN kind='activity' THEN time END) activeMinutes,SUM(input) input,SUM(cached) cached,SUM(output) output,SUM(reasoning) reasoning,SUM(CASE WHEN kind='tool' AND category='write' THEN 1 ELSE 0 END) writes,SUM(CASE WHEN kind='tool' AND category='read' THEN 1 ELSE 0 END) reads,SUM(CASE WHEN kind='tool' AND category='command' THEN 1 ELSE 0 END) commands,SUM(CASE WHEN kind='tool' AND category='other' THEN 1 ELSE 0 END) other FROM (SELECT time,kind,session,input,cached,output,reasoning,category FROM events UNION ALL SELECT time,'token',session,input,cached,output,reasoning,NULL FROM token_rollups) WHERE time>=? AND time<=? GROUP BY date ORDER BY date`).all(since,until);
    const created=this.db.prepare("SELECT strftime('%Y-%m-%d',created/1000,'unixepoch','localtime') date,COUNT(DISTINCT session) count FROM files WHERE created>=? AND created<=? GROUP BY date").all(since,until);const newByDay=new Map(created.map(r=>[r.date,r.count]));const byDay=new Map(daily.map(r=>[r.date,r]));const series=[];for(let date=new Date(since);date.getTime()<=until;date.setDate(date.getDate()+1)){const key=[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');series.push({date:key,activeSessions:0,activeMinutes:0,input:0,cached:0,output:0,reasoning:0,writes:0,reads:0,commands:0,other:0,...byDay.get(key),newSessions:newByDay.get(key)||0});}
    const tools=this.db.prepare("SELECT tool name,category,COUNT(*) count FROM events INDEXED BY events_tool_summary WHERE kind='tool' AND time>=? AND time<=? GROUP BY tool,category ORDER BY count DESC LIMIT 30").all(since,until);
    const totals=series.reduce((o,r)=>{for(const k of ['activeMinutes','input','cached','output','reasoning','writes','reads','commands','other','newSessions'])o[k]=(o[k]||0)+r[k];return o;},{});totals.totalTokens=totals.input+totals.output;totals.toolCalls=totals.writes+totals.reads+totals.commands+totals.other;totals.activeDays=series.filter(r=>r.activeMinutes>0).length;totals.activeSessions=this.db.prepare("SELECT COUNT(DISTINCT session) n FROM events WHERE kind='activity' AND time>=? AND time<=?").get(since,until).n;
    const scope=this.db.prepare('SELECT COUNT(*) files,COUNT(DISTINCT session) sessions,COALESCE(SUM(size),0) bytes,COALESCE(SUM(skipped),0) skippedRecords,COALESCE(SUM(size-offset),0) pendingBytes,SUM(CASE WHEN session IS NULL THEN 1 ELSE 0 END) unknownFiles FROM files').get();const result={range,since,until,series,tools,totals,scope,skills:!filters.view||['all','skills'].includes(filters.view)?skillAnalytics(this.db,since,until):undefined,tokens:!filters.view||filters.view==='all'?tokenAnalytics(this.db,since,until,filters,now):undefined,progress:this.progress,retention:{enabled:true,refreshSeconds:300},scopeLabel:'本机已采集历史；删除会话后保留计量记录',activityDefinition:'含日志事件的分钟数（估算，不是连续工作时长）',changeDefinition:'可识别读写与执行调用，不是 Git 变更行数'};return remember(result);
  }
  async summaryAsync(range='week',filters={},bounds={}){
    if(!usageReaderInstalled||!fs.existsSync(this.file))return this.summary(range,filters,bounds);
    const now=(this.now??Date.now)(),{since,until}=calendarRange(range,now,bounds);
    const dayStarts=[],localDates=[],hourStarts=[],hourLabels=[];
    const d=new Date(since);d.setHours(0,0,0,0);
    while(d.getTime()<=until&&dayStarts.length<400){
      const start=d.getTime();dayStarts.push(start);localDates.push(localDate(start));
      const next=new Date(start);next.setDate(next.getDate()+1);
      const h=new Date(start);
      while(h.getTime()<next.getTime()){
        const ht=h.getTime();
        if(ht<=until){hourStarts.push(ht);hourLabels.push(localHour(ht));}
        h.setTime(ht+3600000);
      }
      d.setTime(next.getTime());
    }
    if(!dayStarts.length)return this.summary(range,filters,bounds);
    const store=this.rustSummaryCache??=new Map();
    const view=filters.view==='changes'?'tools':filters.view;
    const cacheDay=new Date(now).setHours(0,0,0,0);
    const key=JSON.stringify([range,{...filters,view},bounds,cacheDay,pricingVersion(now)]);
    const prev=store.get(key);
    try{
      const reply=await readUsageProjection('codex_analytics_summary',{
        file:this.file,range,since,until,
        rolling:range!=='custom'&&range!=='yesterday',
        ...(filters.view!==undefined?{view:filters.view}:{}),
        ...(filters.model!==undefined?{model:filters.model}:{}),
        ...(filters.tier!==undefined?{tier:filters.tier}:{}),
        ...(filters.effort!==undefined?{effort:filters.effort}:{}),
        ...(filters.pricing!==undefined?{pricing:filters.pricing}:{}),
        dayStarts,localDates,hourStarts,hourLabels,now,
        ...(prev?.version!=null?{version:prev.version}:{}),
      });
      if(reply&&typeof reply==='object'){
        if(reply.unchanged===true&&prev?.result&&reply.version===prev.version)return {...prev.result,progress:this.progress};
        if(reply.range!==undefined&&reply.scope&&typeof reply.scope==='object'){
          const {meta:_meta,version,...rest}=reply;
          if(version!=null){
            store.delete(key);store.set(key,{version,result:rest});
            if(store.size>24)store.delete(store.keys().next().value);
          }
          return {...rest,progress:this.progress};
        }
      }
    }catch{}
    return this.summary(range,filters,bounds);
  }
}
