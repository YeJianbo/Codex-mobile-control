import fs from 'node:fs';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';import {Worker} from 'node:worker_threads';
import {calendarRange,normalizeAnalyticsTier} from './analytics-core.mjs';import {tokenSpeedStats} from './token-speed.mjs';import {groupSpeedByModel} from './speed-groups.mjs';
import {readRetentionDays,retentionCutoff} from './request-retention.mjs';
import {readUsageProjection,usageReaderInstalled} from './usage-reader.mjs';

export function nativeSpeedDb(file){const db=new DatabaseSync(file);db.exec(`PRAGMA journal_mode=WAL;PRAGMA journal_size_limit=16777216;PRAGMA busy_timeout=1000;
CREATE TABLE IF NOT EXISTS items(session TEXT,item TEXT,turn_id TEXT,model TEXT,start_ms INTEGER,end_ms INTEGER,tokens INTEGER,characters INTEGER,reason TEXT,PRIMARY KEY(session,item));
CREATE INDEX IF NOT EXISTS items_end ON items(end_ms);
CREATE TABLE IF NOT EXISTS cursors(session TEXT PRIMARY KEY,ordinal INTEGER);
CREATE TABLE IF NOT EXISTS reasoning_cursors(session TEXT PRIMARY KEY,ordinal INTEGER);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,provider TEXT);`);
const columns=new Set(db.prepare('PRAGMA table_info(items)').all().map(c=>c.name));let reindex=false;
for(const name of ['tier','effort','phase'])if(!columns.has(name)){db.exec('ALTER TABLE items ADD COLUMN '+name+' TEXT');if(name!=='tier')reindex=true;}
if(reindex)db.exec('DELETE FROM cursors');
db.exec('CREATE INDEX IF NOT EXISTS items_timestamp ON items(COALESCE(end_ms,start_ms))');
db.exec('CREATE INDEX IF NOT EXISTS items_request ON items(session,turn_id,model,end_ms)');
return db;}
export function nativeSpeedRow(row,model,encode,tier=null,effort=null){
  const start=row.started_at_ms,end=row.completed_at_ms;let reason=null,tokens=null,characters=null,phase=row.item_type==='reasoning'?'reasoning':null;
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)reason='missing-stream-time';
  else if(row.item_type==='reasoning'){reason='reasoning-timing';phase='reasoning';}
  else {try{const item=JSON.parse(row.item_json),text=item.text;phase=typeof item.phase==='string'?item.phase:null;if(typeof text!=='string'||!text.length)reason='empty-text';else if(text.length>262144)reason='oversized-text';else{tokens=encode(text);characters=Array.from(text).length;}}catch{reason='invalid-item';}}
  return {session:row.thread_id,item:row.item_id,turn:row.turn_id,model,tier:normalizeAnalyticsTier(tier),effort:typeof effort==='string'?effort:null,phase,start,end,tokens,characters,reason};
}
export function nativeDimensionsAt(events,turn,end){
  const rows=events.get(turn)||[];
  // A short final message can finish after the turn's last token-count event.
  // Stay within this turn; never infer its model or tier from current settings.
  const row=rows.find(r=>r.time>=end-1000)??rows.at(-1);
  return {model:row?.model||null,tier:normalizeAnalyticsTier(row?.tier),effort:row?.effort||null};
}
export function nativeModelAt(events,turn,end){return nativeDimensionsAt(events,turn,end).model;}
export function nativeSessionTitle(thread){
  const clean=value=>{
    let text=String(value||'').trim();
    const request=text.match(/(?:^|\n)#{1,6}\s*My request:\s*\n([\s\S]*)/i);
    if(request)text=request[1];
    else if(/^<heartbeat[\s>]/i.test(text))text=text.match(/<instructions>\s*([\s\S]*?)\s*<\/instructions>/i)?.[1]||'';
    text=text.replace(/<in-app-browser-context\b[^>]*>[\s\S]*?<\/in-app-browser-context>/gi,'')
      .split(/(?:^|\n)(?:#{1,6}\s*)?(?:Files (?:pasted|mentioned) by the user:|Referenced pasted text files:)/i)[0]
      .replace(/^\s*\/goal\s+/i,'').replace(/^\s*#{1,6}\s+/,'').replace(/\s+/g,' ').trim();
    return text.length>100?text.slice(0,99)+'…':text;
  };
  for(const value of [thread.name,thread.preview,thread.title,thread.first_user_message]){const title=clean(value);if(title)return title;}
  if(thread.agent_nickname||thread.agent_path){const task=thread.agent_path?.split('/').filter(Boolean).at(-1);return ['子代理 '+(thread.agent_nickname||thread.agent_role||'任务'),task&&task!=='root'?task:null].filter(Boolean).join(' · ');}
  const project=thread.cwd?.replace(/[\\/]+$/,'').split(/[\\/]/).at(-1);
  return project?'未命名会话 · '+project:'未命名会话';
}
function sourceStamp(home,analyticsFile){
  const files=fs.readdirSync(home).filter(name=>/^(thread_history|state)_\d+\.sqlite$/.test(name)).flatMap(name=>[path.join(home,name),path.join(home,name+'-wal')]);
  files.push(analyticsFile,analyticsFile+'-wal');
  return JSON.stringify(files.sort().map(file=>{try{const stat=fs.statSync(file);return stat.size===0&&file.endsWith('-wal')?[file,null]:[file,stat.size,stat.mtimeMs];}catch(e){if(e.code==='ENOENT')return [file,null];throw e;}}));
}
export function nativeSessionGroups(home){
  const groups=new Map(),uuid=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const name=fs.readdirSync(home).filter(n=>/^state_\d+\.sqlite$/.test(n)).sort((a,b)=>Number(b.match(/_(\d+)\.sqlite$/)[1])-Number(a.match(/_(\d+)\.sqlite$/)[1]))[0];
  if(!name)return groups;
  const db=new DatabaseSync(path.join(home,name),{readOnly:true});
  try{
    for(const row of db.prepare('SELECT id,rollout_path FROM threads').iterate()){
      if(typeof row.rollout_path!=='string')continue;
      const ids=[...new Set(path.basename(row.rollout_path).match(uuid)||[])];
      if(ids.length<2||!ids.includes(row.id))continue;
      const merged=new Set(ids);
      for(const id of ids)for(const other of groups.get(id)||[])merged.add(other);
      for(const id of merged)groups.set(id,merged);
    }
  }finally{db.close();}
  return groups;
}
export function modelSpeedGroups(result){
  return {groups:result.groups.map(({model,provider,outputTokens,durationMs})=>({model,provider,outputTokens,durationMs}))};
}
export class NativeSpeedService{
  constructor(home,dir){this.home=home;this.dir=dir;fs.mkdirSync(dir,{recursive:true});this.file=path.join(dir,'native-speed.sqlite');this.db=nativeSpeedDb(this.file);this.worker=null;this.progress={running:false};this.lastStarted=0;this.closed=false;this.summaryCache=new Map();this.segmentCache=null;}
  start(force=false,sessionId=null){
    const checks=this.sessionChecks??=new Map(),key=sessionId||'',previous=checks.get(key),now=Date.now();
    if(this.closed||this.worker||!force&&now-(previous?.at??0)<30000)return;
    this.lastStarted=now;
    const analyticsFile=path.join(this.dir,'analytics','activity.sqlite'),stamp=sourceStamp(this.home,analyticsFile);
    checks.delete(key);checks.set(key,{at:now,stamp:previous?.stamp});while(checks.size>64)checks.delete(checks.keys().next().value);
    if(!force&&stamp===(sessionId?previous?.stamp:this.lastSourceStamp))return;
    this.progress={running:true,completedThreads:0,items:0};
    this.worker=new Worker(new URL('./native-speed-worker.mjs',import.meta.url),{workerData:{home:this.home,file:this.file,analyticsFile,sessionId},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:128}});
    this.worker.on('message',m=>{this.progress={...this.progress,...m};});
    this.worker.on('error',e=>{this.progress={...this.progress,running:false,error:e.message};});
    this.worker.on('exit',code=>{
      if(code===0&&!this.progress.error&&!this.progress.cancelled&&this.progress.available===true){checks.set(key,{at:now,stamp});if(!sessionId)this.lastSourceStamp=stamp;}
      this.worker=null;this.progress.running=false;
    });
  }
  // A resumed Codex thread continues under a second uuid: the rollout file is
  // named `rollout-<ts>-<original>_<resumed>.jsonl` and the tail items are stored
  // under the resumed id. Speed queries for either id must cover both segments.
  segments(sessionId){
    try{
      if(!this.segmentCache||Date.now()-this.segmentCache.at>=30000){
        this.segmentCache={at:Date.now(),groups:nativeSessionGroups(this.home)};
      }
      return [...(this.segmentCache.groups.get(sessionId)||new Set([sessionId]))];
    }catch{return [sessionId];}
  }
  session(sessionId){
    const ids=this.segments(sessionId),marks=ids.map(()=>'?').join(',');
    const row=this.db.prepare(`SELECT COUNT(*) samples,COALESCE(SUM(tokens),0) outputTokens,COALESCE(SUM(end_ms-start_ms),0) durationMs,MAX(end_ms) updatedAt FROM items WHERE session IN (${marks}) AND reason IS NULL AND tokens>0 AND (end_ms-start_ms)>=1000 AND COALESCE(phase,'')<>'reasoning'`).get(...ids);
    return {...row,averageTPS:row.durationMs>0?row.outputTokens/row.durationMs*1000:null,definition:'visible-text-estimate',unit:'output-token/s'};
  }
  summary(range='week',bounds={},filters={},compact=false){
    const now=Date.now(),{since,until}=calendarRange(range,now,bounds);
    // Concurrent polls share numeric aggregates; worker commits invalidate them immediately.
    const version=this.db.prepare('PRAGMA data_version').get().data_version,changes=this.db.prepare('SELECT total_changes() n').get().n;
    const cutoff=retentionCutoff(readRetentionDays(this.dir),now);
    const key=JSON.stringify([range,bounds,since,filters.model||'all',cutoff]),revision=version+':'+changes;
    const cached=this.summaryCache.get(key);
    if(cached?.revision===revision&&now-cached.at<300000)return compact?modelSpeedGroups(cached.result):{...cached.result,coverage:{...cached.result.coverage,available:this.progress.available!==false},progress:this.progress};
    const compactKey=key+':summary';
    const compactCached=compact?this.summaryCache.get(compactKey):null;
    if(compactCached?.revision===revision&&now-compactCached.at<300000)return compactCached.result;
    const remember=(cacheKey,result)=>{
      if(!this.summaryCache.has(cacheKey)&&this.summaryCache.size>=16)this.summaryCache.delete(this.summaryCache.keys().next().value);
      this.summaryCache.set(cacheKey,{at:now,revision,result});
      return result;
    };
    const rows=this.db.prepare("SELECT * FROM items WHERE COALESCE(end_ms,start_ms)>=? AND COALESCE(end_ms,start_ms)<=? AND COALESCE(phase,'')<>'reasoning'").all(since,until);
    // 短于一秒的「回复」不是一次完整回复：Codex 会把流式片段切成多条
    // item 落库，这些片段的 tokens/duration 比值极高（实测有 1.4 万 Token/s），
    // 混进平均速度会把整张表带偏。整段写入的旧日志里零时长记录同理。
    // 统计口径要求「可见回复的开始至完成」，所以用 1s 作为下限。
    const MIN_MS=1000;
    // 会话记录的 model 字段里，第三方供应商的模型写成 `local_<hash>::<模型名>`。
    // 这个前缀以前被原样带到分组里，于是同一个 deepseek-v4.1-flash 在
    // OpenCode 直连和本地中转下会显示成两个不同的名字。这里拆成
    // 供应商 + 模型两列，分组和筛选都按拆分后的值走。
    // 前缀不只有 `local_`，还有 `aimami_relay_` 这类；统一按 `::` 前面
    // 最后一段下划线之后的部分当供应商 ID，不写死长度。
    const splitModel=r=>{
      const raw=String(r.model??'');
      const at=raw.indexOf('::');
      if(at<0)return {provider:null,model:raw||null};
      const vendor=raw.slice(0,at);
      return {provider:vendor||null,model:raw.slice(at+2)||null};
    };
    const stats=tokenSpeedStats(rows.map(r=>{const {provider,model}=splitModel(r);return {timestamp:(r.end_ms||r.start_ms)/1000,model,tier:r.tier,effort:r.effort,phase:r.phase,provider,status:200,outputTokens:r.reason?null:r.tokens,durationMs:r.reason||!(r.end_ms-r.start_ms>=MIN_MS)?null:r.end_ms-r.start_ms,session:r.session};}),{model:filters.model||'all'});
    if(compact)return remember(compactKey,modelSpeedGroups(stats));
    stats.recent=stats.recent.filter(row=>row.timestamp*1000>=cutoff);
    const titles=new Map(this.db.prepare('SELECT * FROM sessions').all().map(r=>[r.id,r]));
    const measured=rows.filter(r=>!r.reason&&r.tokens>0&&(r.end_ms-r.start_ms)>=MIN_MS&&(!filters.model||filters.model==='all'||filters.model==='v:'+splitModel(r).model||filters.model==='missing'&&splitModel(r).model==null));
    const grouped=new Map();
    for(const row of measured){const {provider,model}=splitModel(row);const key=JSON.stringify([model,provider,normalizeAnalyticsTier(row.tier),row.effort,row.phase]);let sessions=grouped.get(key);if(!sessions){sessions=new Map();grouped.set(key,sessions);}if(!sessions.has(row.session))sessions.set(row.session,[]);sessions.get(row.session).push({timestamp:row.end_ms/1000,status:200,outputTokens:row.tokens,durationMs:row.end_ms-row.start_ms});}
    for(const group of stats.groups){const sessions=grouped.get(JSON.stringify([group.model,group.provider,group.tier,group.effort,group.phase]))||new Map();group.sessions=[...sessions].map(([id,items])=>({id,title:titles.get(id)?.title||'会话 '+id.slice(0,8),cwd:titles.get(id)?.cwd||'',lastAt:items.reduce((at,row)=>Math.max(at,row.timestamp),0),...tokenSpeedStats(items).totals})).sort((a,b)=>b.lastAt-a.lastAt);group.sessionCount=group.sessions.length;}
    // 界面上按「模型 + 供应商」一行一个模型，档位与强度收进行内标签。
    // 原来的五元组分组只在展开明细时才有意义，所以两层都保留：
    // groups 给会话明细挂载用，modelGroups 给列表渲染用。
    const modelGroups=groupSpeedByModel(stats.groups);
    const result={...stats,modelGroups,scope:'codex-native-history',definition:'visible-text-estimate',encoding:'o200k_base',source:'native',coverage:{...stats.coverage,available:this.progress.available!==false},progress:this.progress,filters:{...stats.filters,source:'native'}};
    return remember(key,result);
  }
  async summaryAsync(range='week',bounds={},filters={},compact=false){
    const now=Date.now(),{since,until}=calendarRange(range,now,bounds);
    const version=this.db.prepare('PRAGMA data_version').get().data_version,changes=this.db.prepare('SELECT total_changes() n').get().n;
    const cutoff=retentionCutoff(readRetentionDays(this.dir),now);
    const key=JSON.stringify([range,bounds,since,filters.model||'all',cutoff]),revision=version+':'+changes;
    const cached=this.summaryCache.get(key);
    if(cached?.revision===revision&&now-cached.at<300000)return compact?modelSpeedGroups(cached.result):{...cached.result,coverage:{...cached.result.coverage,available:this.progress.available!==false},progress:this.progress};
    const compactKey=key+':summary';
    const compactCached=compact?this.summaryCache.get(compactKey):null;
    if(compactCached?.revision===revision&&now-compactCached.at<300000)return compactCached.result;
    if(usageReaderInstalled&&fs.existsSync(this.file)){
      try{
        const reply=await readUsageProjection('external_usage_speed',{
          mode:'native',file:this.file,since,until,cutoff,model:filters.model||'all',compact,
        });
        const valid=reply&&typeof reply==='object'&&(compact?Array.isArray(reply.groups):(reply.totals&&Array.isArray(reply.modelGroups)&&Array.isArray(reply.groups)));
        if(valid){
          const remember=(cacheKey,result)=>{
            if(!this.summaryCache.has(cacheKey)&&this.summaryCache.size>=16)this.summaryCache.delete(this.summaryCache.keys().next().value);
            this.summaryCache.set(cacheKey,{at:now,revision,result});
            return result;
          };
          if(compact)return remember(compactKey,reply);
          const result={...reply,coverage:{...reply.coverage,available:this.progress.available!==false},progress:this.progress};
          return remember(key,result);
        }
      }catch{}
    }
    return this.summary(range,bounds,filters,compact);
  }
  close(){this.closed=true;this.worker?.postMessage('cancel');this.db.close();}
}


