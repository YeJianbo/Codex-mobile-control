import {localDate,localHour,UsageDays} from './usage-dates.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {isDeepStrictEqual} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {calendarRange} from './analytics-core.mjs';
import {readHermesUsage,readDeepSeekUsage,collectHarnessUsage,harnessSummary} from './harness-usage.mjs';
import {readZcodeUsage} from './zcode-usage.mjs';
import {readOpenCodeUsage,collectOpenCodeActivity,openCodeActivitySummary} from './opencode-usage.mjs';
import {readPiUsage,readResearchAgentUsage} from './agent-native-usage.mjs';

const number=value=>Number.isFinite(Number(value))?Math.max(0,Number(value)):0;
// ECNU's Anthropic-compatible API reports total input including cached tokens.
// Claude's native API reports the uncached input separately.
export function claudeUncachedInput(model,usage){
 const input=number(usage.input_tokens),cached=number(usage.cache_read_input_tokens)+number(usage.cache_creation_input_tokens);
 return /^ecnu-(?:plus|max)$/i.test(String(model).split('/').at(-1))&&cached<=input?input-cached:input;
}
const empty=()=>({input:0,output:0,cacheRead:0,cacheWrite:0,reasoning:0,requests:0,sessions:0,turns:0});
function files(root,name,depth=0){if(depth>8||!fs.existsSync(root))return [];const result=[];for(const item of fs.readdirSync(root,{withFileTypes:true})){const target=path.join(root,item.name);if(item.isDirectory())result.push(...files(target,name,depth+1));else if(item.isFile()&&name(item.name))result.push(target);}return result;}
async function* jsonl(file){const stream=fs.createReadStream(file,{encoding:'utf8'});const lines=readline.createInterface({input:stream,crlfDelay:Infinity});try{for await(const line of lines){if(line.length>1024*1024)continue;try{yield JSON.parse(line);}catch{}}}finally{lines.close();stream.destroy();}}
const usageFields=Object.keys(empty());
/**
 * Claude Code records one `api-request` line per outbound call (with its own
 * timestamp) and then one assistant line per content block of the response.
 * `requestRef` links them, so a call's duration is start → last block, and the
 * first `text` block marks the first visible output. Blocks whose timestamps
 * are absent leave the field null; nothing is inferred from neighbouring turns.
 */
function claudeTiming(records){
  const starts=new Map(),blocks=new Map();
  for(const record of records){
    if(record.type==='api-request'&&record.id){
      const at=Date.parse(record.timestamp);
      if(Number.isFinite(at))starts.set(record.id,at);
      continue;
    }
    if(record.type!=='assistant'||!record.requestRef)continue;
    const at=Date.parse(record.timestamp);
    if(!Number.isFinite(at))continue;
    const content=Array.isArray(record.message?.content)?record.message.content:[];
    const hasText=content.some(item=>item?.type==='text'&&typeof item.text==='string'&&item.text.trim());
    const entry=blocks.get(record.requestRef)||{first:at,last:at,firstText:null};
    if(at<entry.first)entry.first=at;
    if(at>entry.last)entry.last=at;
    if(hasText&&(entry.firstText===null||at<entry.firstText))entry.firstText=at;
    blocks.set(record.requestRef,entry);
  }
  const timing=new Map();
  for(const [ref,entry] of blocks){
    const start=starts.get(ref);
    if(start===undefined)continue;
    const durationMs=entry.last>=start?entry.last-start:null;
    const firstTextMs=durationMs!==null&&entry.firstText!==null&&entry.firstText>=start?entry.firstText-start:null;
    timing.set(ref,{durationMs,firstTextMs,startedAt:start});
  }
  return timing;
}
function collectRecords(rows){
 const groups=new Map(),hourly=new Map();
 for(const row of rows){
  const date=localDate(row.time),hour=localHour(row.time),key=JSON.stringify([hour,row.model]);
  const day=hourly.get(key)||{date,hour,model:row.model,...empty()};
  const label=String(row.model||'未知模型').slice(0,120),group=groups.get(label)||{model:label,...empty(),sessionIds:new Set()};
  for(const field of usageFields){day[field]+=number(row[field]);if(field!=='sessions')group[field]+=number(row[field]);}
  if(row.sessionId)group.sessionIds.add(row.model+':'+row.sessionId);
  hourly.set(key,day);groups.set(label,group);
 }
 return {groups,hourly};
}

function finish(source,range,bounds,rows,coverage,days){
 const window=calendarRange(range,Date.now(),bounds),groups=new Map(),modelSeries=[];
 for(const part of days.read(rows,window)){
  for(const item of part.hourly.values())modelSeries.push(item);
  for(const item of part.groups.values()){
   const group=groups.get(item.model)||{model:item.model,...empty(),sessionIds:new Set()};
   for(const field of usageFields)group[field]+=item[field];
   for(const id of item.sessionIds)group.sessionIds.add(id);
   groups.set(item.model,group);
  }
 }
 const list=[...groups.values()].map(({sessionIds,...group})=>({...group,sessions:sessionIds.size})).sort((a,b)=>(b.input+b.output+b.turns)-(a.input+a.output+a.turns)),totals=empty();
 for(const group of list)for(const field of usageFields)totals[field]+=group[field];
 return {source,range,since:window.since,until:window.until,totals,groups:list,modelSeries,coverage};
}
function openCodeSourceStamp(home){
 const file=path.join(home,'opencode.db');
 return JSON.stringify([file,file+'-wal'].map(target=>{
  try{const stat=fs.statSync(target,{bigint:true});return [target,...['ino','size','mtimeNs','ctimeNs'].map(key=>String(stat[key]))];}
  catch(error){if(error.code==='ENOENT')return [target,null];throw error;}
 }));
}

export class ExternalUsage{
 daysFor(source){
  this.dailyUsage??=new Map();
  if(!this.dailyUsage.has(source))this.dailyUsage.set(source,new UsageDays(source==='claude'||source==='grok'?collectRecords:rows=>collectHarnessUsage(source,rows)));
  return this.dailyUsage.get(source);
 }
 constructor(home=process.env.USERPROFILE||'',{dir,refreshMs=0,environment=process.env,busyTimeoutMs=5000}={}){this.home=home;this.environment=environment;this.cache=new Map();this.summaries=new Map();this.refreshMs=refreshMs;this.busyTimeoutMs=busyTimeoutMs;this.historyDir=dir||path.join(home,'.codex','codexmate','local-console','analytics');}
 aggregate(source,range,bounds,data,build){
  this.summaries??=new Map();
  const key=JSON.stringify([source,range,bounds,new Date().setHours(0,0,0,0)]),cached=this.summaries.get(key);
  // ZCode increments hand back a new wrapper (checkedAt, native cursor) even
  // when the retained snapshot is untouched, so its summary keys on the rows
  // and coverage themselves. Other sources keep the snapshot-identity contract.
  const same=item=>item&&(source==='zcode'?item.rows===data.rows&&isDeepStrictEqual(item.coverage,data.coverage):item.data===data);
  if(same(cached)&&Date.now()-cached.at<300000)return cached.result;
  // A completed refresh replaces the snapshot for all ranges of this source.
  // Cached ranges must not keep copies of superseded metering rows alive.
  for(const [name,item] of this.summaries)if(item.source===source&&!same(item))this.summaries.delete(name);
  const result=build();this.summaries.set(key,{source,data,rows:data.rows,coverage:data.coverage,at:Date.now(),result});
  if(this.summaries.size>24)this.summaries.delete(this.summaries.keys().next().value);
  return result;
 }
 async records(source){const recent=this.cache.get(source);if(recent&&Date.now()-recent.checkedAt<this.refreshMs)return recent;const root=source==='claude'?path.join(this.home,'.claude','projects'):path.join(this.home,'.grok','sessions');const selected=files(root,source==='claude'?n=>n.endsWith('.jsonl'):n=>n==='events.jsonl'||n==='usage.json');const signature=selected.map(file=>{const stat=fs.statSync(file,{bigint:true});return [file,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');}).join('|');const previous=this.cache.get(source);if(previous?.signature===signature){previous.checkedAt=Date.now();return previous;}const rows=[];let meteredSessions=0,activityOnlySessions=0;
  if(source==='claude'){
   const messages=new Map(),parsed=this.claudeFiles??=new Map();
   for(const file of selected){
    const stat=fs.statSync(file,{bigint:true}),stamp=[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');let entries=parsed.get(file)?.signature===stamp?parsed.get(file).rows:null;
    if(!entries){
     const timingRecords=[],rows=[];
     // Keep only timing metadata while streaming; full prompts/tool results
     // must not remain resident until the entire transcript has been read.
     for await(const record of jsonl(file)){
      if(record.type==='api-request')timingRecords.push({type:record.type,id:record.id,timestamp:record.timestamp});
      else if(record.type==='assistant'&&record.requestRef)timingRecords.push({type:record.type,requestRef:record.requestRef,timestamp:record.timestamp,message:{content:Array.isArray(record.message?.content)?record.message.content.map(block=>({type:block?.type,text:typeof block?.text==='string'&&block.text.trim()?'text':''})):[]}});
      if(record.type!=='assistant'||!record.message?.usage||record.message.model==='<synthetic>')continue;
      const usage=record.message.usage,time=Date.parse(record.timestamp);if(!Number.isFinite(time))continue;
      rows.push({usageId:record.message.id||record.uuid||file+':'+time,time,model:record.message.model||'????',sessionId:record.sessionId||file,input:claudeUncachedInput(record.message.model,usage),output:number(usage.output_tokens),cacheRead:number(usage.cache_read_input_tokens),cacheWrite:number(usage.cache_creation_input_tokens),reasoning:0,requests:1,turns:0,requestRef:record.requestRef,...(record.effort?{effort:String(record.effort).slice(0,40)}:{})});
     }
     const timing=claudeTiming(timingRecords);entries=rows.map(({requestRef,...row})=>{const measured=timing.get(requestRef);return {...row,...(measured?.durationMs!=null?{durationMs:measured.durationMs,timingBasis:'native-recorded'}:{}),...(measured?.firstTextMs!=null?{firstTextMs:measured.firstTextMs}:{})};});
     parsed.delete(file);const bytes=Buffer.byteLength(JSON.stringify(entries));if(bytes<=8*1024*1024)parsed.set(file,{signature:stamp,rows:entries,bytes});
    }
    for(const row of entries){const key=row.model+':'+row.usageId,old=messages.get(key);if(!old||row.output+row.input+row.cacheRead+row.cacheWrite>old.output+old.input+old.cacheRead+old.cacheWrite)messages.set(key,row);}
   }
   const active=new Set(selected);let budget=0;for(const [file,item] of [...parsed].reverse()){budget+=item.bytes;if(!active.has(file)||budget>8*1024*1024)parsed.delete(file);}
   rows.push(...messages.values());
  }
  else {const metered=new Set();for(const file of selected.filter(f=>path.basename(f)==='usage.json')){try{if(fs.statSync(file).size>4*1024*1024)continue;const usage=JSON.parse(fs.readFileSync(file,'utf8')),id=usage.sessionId||path.basename(path.dirname(file));if(!Array.isArray(usage.turns))continue;metered.add(id);for(const turn of usage.turns){const time=Date.parse(turn.endedAt||usage.updatedAt);if(!Number.isFinite(time))continue;const models=turn.modelUsage&&Object.keys(turn.modelUsage).length?Object.entries(turn.modelUsage):[[turn.primaryModelId||'未知模型',turn]];for(const [model,v] of models)rows.push({time,model,sessionId:id,input:number(v.inputTokens),output:number(v.outputTokens),cacheRead:number(v.cachedReadTokens),cacheWrite:number(v.cacheCreationTokens),reasoning:number(v.reasoningTokens),requests:number(v.modelCalls),turns:model===turn.primaryModelId?1:0});}}catch{}}meteredSessions=metered.size;const activity=new Set();for(const file of selected.filter(f=>path.basename(f)==='events.jsonl')){let model='未知模型';for await(const record of jsonl(file)){if(record.type!=='turn_started')continue;const time=Date.parse(record.ts),id=record.session_id||path.basename(path.dirname(file));if(!Number.isFinite(time)||metered.has(id))continue;if(record.model_id)model=record.model_id;activity.add(id);rows.push({time,model,sessionId:id,turns:1});}}activityOnlySessions=activity.size;}
  const result={signature,rows:this.retain(source,rows),meteredSessions,activityOnlySessions,checkedAt:Date.now()};this.cache.set(source,result);return result;
 }
 retain(source,rows,{readback=true}={}){
  fs.mkdirSync(this.historyDir,{recursive:true});const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'));
  try{
   // A statistics worker reads this database concurrently; in the default
   // rollback-journal mode one open read transaction failed every write with
   // SQLITE_BUSY within milliseconds. WAL lets readers and the writer proceed
   // in parallel; the busy timeout bounds how long a write waits behind a
   // checkpoint or another writer. The mode persists, so after deployment the
   // first retain() switches the database and later connections inherit it.
   db.exec(`PRAGMA busy_timeout=${Math.max(0,Math.min(60000,Number(this.busyTimeoutMs)||5000))}`);
   db.exec('PRAGMA journal_mode=WAL');
   db.exec("CREATE TABLE IF NOT EXISTS usage(source TEXT,id TEXT,time REAL,data TEXT,PRIMARY KEY(source,id));CREATE INDEX IF NOT EXISTS usage_time ON usage(time);CREATE INDEX IF NOT EXISTS usage_source_page ON usage(source,time DESC,id DESC);CREATE INDEX IF NOT EXISTS usage_session ON usage(source,json_extract(data,'$.sessionId'));CREATE TABLE IF NOT EXISTS usage_source_state(source TEXT PRIMARY KEY,version INTEGER NOT NULL,at INTEGER);CREATE TABLE IF NOT EXISTS usage_native_cursor(source TEXT PRIMARY KEY,stamp TEXT,last_rowid INTEGER NOT NULL,count INTEGER NOT NULL,at INTEGER NOT NULL);");
   db.exec(`CREATE INDEX IF NOT EXISTS usage_request_model_page ON usage(source,json_extract(data,'$.model'),time,COALESCE(json_extract(data,'$.purpose'),'normal'))
     WHERE json_extract(data,'$.model') IS NOT NULL AND json_extract(data,'$.model')<>'' AND COALESCE(json_extract(data,'$.requests'),0)>0`);
   // Sources whose rows are re-derived from native records on every read must
   // overwrite the stored copy, otherwise a newly parsed field (durationMs,
   // firstTextMs, effort) would never reach history written by an older build.
   const incremental=['opencode','opencode:activity','zcode','deepseek','claude','hermes'].includes(source);
   const put=db.prepare(incremental?'INSERT INTO usage VALUES(?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET time=excluded.time,data=excluded.data WHERE usage.time IS NOT excluded.time OR usage.data IS NOT excluded.data':'INSERT OR REPLACE INTO usage VALUES(?,?,?,?)');
   const bump=db.prepare('INSERT INTO usage_source_state(source,version,at) VALUES(?,1,?) ON CONFLICT(source) DO UPDATE SET version=usage_source_state.version+1,at=excluded.at');
   db.exec('BEGIN');
   let changed=false;
   const occurrences=new Map();
   for(const row of rows){const base=JSON.stringify([row.model,row.sessionId,row.time]),n=occurrences.get(base)||0;occurrences.set(base,n+1);const id=row.usageId||base+':'+n;if(put.run(source,id,row.time,JSON.stringify(row)).changes>0)changed=true;}
   if(source==='grok'){
    const metered=new Set(rows.filter(r=>r.requests>0).map(r=>r.sessionId));
    for(const item of db.prepare('SELECT id,data FROM usage WHERE source=?').all(source)){const r=JSON.parse(item.data);if(!r.requests&&metered.has(r.sessionId)&&db.prepare('DELETE FROM usage WHERE source=? AND id=?').run(source,item.id).changes>0)changed=true;}
   }
   if(source==='opencode'){
    // A later native step record replaces the legacy message fallback for that call.
    const retained=db.prepare('SELECT id,data FROM usage WHERE source=?').all(source).map(item=>({...item,row:JSON.parse(item.data)}));
    const measured=new Set(retained.filter(item=>item.row.measurement==='step').map(item=>item.row.nativeMessageId));
    for(const item of retained){if(item.row.measurement==='message'&&measured.has(item.row.nativeMessageId)&&db.prepare('DELETE FROM usage WHERE source=? AND id=?').run(source,item.id).changes>0)changed=true;}
   }
   // Only real additions, updates or deletions of this source's rows advance
   // its version; an idempotent refresh leaves the marker (and every cache
   // keyed on it) untouched, and other sources never see this write.
   if(changed)bump.run(source,Date.now());
   db.exec('COMMIT');
   // Delta callers already hold the stored rows in memory; skipping the full
   // readback (tens of thousands of JSON.parse calls) is the point of the delta.
   if(!readback)return [];
   return db.prepare('SELECT data FROM usage WHERE source=?').all(source).map(r=>JSON.parse(r.data));
  }finally{db.close();}
 }
 /**
  * Positions by usageId for one retained snapshot, computed once and reused.
  * Rebuilding it for every refresh would scan the whole 46k-row table again —
  * exactly the cost the delta path exists to avoid.
  */
 storedPositions(stored){
  this.rowPositions??=new WeakMap();
  let positions=this.rowPositions.get(stored);
  if(!positions){positions=new Map();for(let i=0;i<stored.length;i++)positions.set(stored[i].usageId,i);this.rowPositions.set(stored,positions);}
  return positions;
 }
 /**
  * Apply delta rows onto the in-memory copy of the retained table. Ids are
  * stable per native row, so a re-read row replaces its stale copy in place
  * and genuinely new rows append in native order. A re-read row whose content
  * did not change is not a change: when the whole delta is identical the
  * stored snapshot itself comes back, so downstream aggregates keyed on the
  * rows survive an idle refresh without cloning the history.
  */
 mergeStored(stored,delta){
  if(!delta.length)return stored;
  let positions=this.storedPositions(stored),result=null;
  for(const row of delta){
   const position=positions.get(row.usageId);
   // Stored rows were serialized to JSON, so keys with an `undefined` value
   // vanished while the freshly built row still carries them. Compare the JSON
   // text the retain write would store: equal text means the row is unchanged.
   if(position!==undefined&&JSON.stringify((result||stored)[position])===JSON.stringify(row))continue;
   // Copy lazily: an all-identical re-read of the recent window must not clone
   // the history or replace rows the summary cache already points at.
   if(!result){result=stored.slice();positions=new Map(positions);}
   if(position===undefined){positions.set(row.usageId,result.length);result.push(row);}
   else result[position]=row;
  }
  if(!result)return stored;
  this.rowPositions.set(result,positions);
  return result;
 }
 /** The incremental cursor survives restarts; losing it only costs one full read. */
 loadNativeCursor(source){
  try{
   const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'),{readOnly:true});
   try{
    const row=db.prepare('SELECT stamp,last_rowid,count,at FROM usage_native_cursor WHERE source=?').get(source);
    return row?{stamp:row.stamp,lastRowid:Number(row.last_rowid),count:Number(row.count),scannedAt:Number(row.at)}:undefined;
   }finally{db.close();}
  }catch{return undefined;}
 }
 saveNativeCursor(source,cursor){
  if(!cursor)return;
  try{
   fs.mkdirSync(this.historyDir,{recursive:true});
   const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'));
   try{
    db.exec(`PRAGMA busy_timeout=${Math.max(0,Math.min(60000,Number(this.busyTimeoutMs)||5000))}`);
    db.exec('PRAGMA journal_mode=WAL');
    db.prepare('INSERT INTO usage_native_cursor(source,stamp,last_rowid,count,at) VALUES(?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET stamp=excluded.stamp,last_rowid=excluded.last_rowid,count=excluded.count,at=excluded.at').run(source,cursor.stamp,cursor.lastRowid,cursor.count,cursor.scannedAt);
   }finally{db.close();}
  }catch{/* a lost cursor is retried as a full read, never an error */}
 }
 /**
  * Heavy transcript scanners (claude ~6s, opencode ~6s of CPU per cycle) must
  * not run every 60s in the background — that churn froze the desktop. They
  * refresh at most every 5 minutes; the SWR stale answer keeps requests fast
  * in between.
  */
 refreshMsFor(source){
  return ['claude','opencode','pi','research','deepseek'].includes(source)?Math.max(this.refreshMs,300000):this.refreshMs;
 }
 kickRefresh(source,scan=()=>this.scanSource(source)){
  this.backgroundRefreshes??=new Map();
  if(this.backgroundRefreshes.has(source))return;
   // Macrotask, not microtask: a synchronous scan (e.g. ZCode) queued on a
  // microtask would run before the awaiting caller resumes and the "stale"
  // answer would wait for the full scan — the exact latency SWR exists to
  // remove. Deferring to a macrotask lets the caller finish first; the job is
  // registered synchronously so concurrent requests still single-flight.
  let resolveDone;
  const job=new Promise(resolve=>{resolveDone=resolve;});
  setTimeout(()=>{
    Promise.resolve().then(scan)
     .then(data=>{if(data)this.cache.set(source,data);})
     .catch(()=>{})
     .finally(()=>{this.backgroundRefreshes.delete(source);resolveDone();});
  },0);
  this.backgroundRefreshes.set(source,job);job.catch(()=>{});
 }
 scanSource(source){
  if(source==='zcode')return this.scanZcode();
  if(source==='pi'||source==='research')return this.scanPiResearch(source);
  if(source==='deepseek'||source==='hermes')return this.scanDeepseekHermes(source);
  // A misrouted scan would retain one source's rows under another source's
  // name and silently corrupt the shared history; fail loudly instead.
  throw Error(`来源 ${source} 不支持后台扫描`);
 }
 /**
  * ZCode: full scan only on cold start or cursor invalidation. Steady state
  * reads the rowid delta plus a recent window and skips retain entirely when
  * nothing changed — the 46k-row table never leaves the database.
  */
 scanZcode(){
  const recent=this.cache.get('zcode');
  const cursor=recent?.nativeCursor??this.loadNativeCursor('zcode');
  const native=readZcodeUsage(this.home,{environment:this.environment,cursor});
  let rows;
  if(!recent)rows=this.retain('zcode',native.rows);
  else if(native.full||!native.cursor)rows=isDeepStrictEqual(recent.nativeRows,native.rows)&&isDeepStrictEqual(recent.nativeCoverage,native.coverage)?recent.rows:this.retain('zcode',native.rows);
  else if(native.rows.length===0)rows=recent.rows;
  else{
   // Compare by usageId before writing: the recent window re-reads unchanged
   // rows on every refresh, and an all-identical delta must neither open a
   // write transaction nor produce a new rows array.
   const merged=this.mergeStored(recent.rows,native.rows);
   if(merged!==recent.rows)this.retain('zcode',native.rows,{readback:false});
   rows=merged;
  }
  this.saveNativeCursor('zcode',native.cursor);
  return {rows,coverage:{...native.coverage,available:native.coverage.available||rows.length>0,historyOnly:!native.coverage.available&&rows.length>0},nativeRows:native.full?native.rows:recent?.nativeRows,nativeCursor:native.cursor,checkedAt:Date.now()};
 }
 async scanPiResearch(source){
  const researchDir=this.environment.AA_DATA_DIR;
  const native=source==='pi'?await readPiUsage(this.home,this.environment):readResearchAgentUsage(researchDir);
  const recent=this.cache.get(source);
  if(recent&&isDeepStrictEqual(recent.nativeRows,native.rows)&&isDeepStrictEqual(recent.nativeCoverage,native.coverage)){recent.checkedAt=Date.now();return recent;}
  const saved=this.retain(source,native.rows);
  return {rows:saved,nativeRows:native.rows,nativeCoverage:native.coverage,coverage:{...native.coverage,available:native.coverage.available||saved.length>0,historyOnly:!native.coverage.available&&saved.length>0},checkedAt:Date.now()};
 }
  async scanDeepseekHermes(source){
  const home=source==='deepseek'?process.env.DSH_HOME||path.join(this.home,'.dsh'):process.env.HERMES_HOME||path.join(process.env.LOCALAPPDATA||path.join(this.home,'AppData','Local'),'hermes');
  const recent=this.cache.get(source);
   const native=source==='hermes'?readHermesUsage(home):await readDeepSeekUsage(home,{cache:this.deepseekFiles??=new Map()});
  if(recent&&isDeepStrictEqual(recent.nativeRows,native.rows)&&isDeepStrictEqual(recent.nativeCoverage,native.coverage)){recent.checkedAt=Date.now();return recent;}
  const saved=this.retain(source,native.rows);
  return {rows:saved,nativeRows:native.rows,nativeCoverage:native.coverage,coverage:{...native.coverage,available:native.coverage.available||saved.length>0,historyOnly:!native.coverage.available&&saved.length>0},checkedAt:Date.now()};
 }
  restoreDeepSeekUsage(){
   const file=path.join(this.historyDir,'external-history.sqlite');
   if(!fs.existsSync(file))return null;
   const db=new DatabaseSync(file,{readOnly:true});
   try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get())return null;
    const rows=[];
    for(const row of db.prepare("SELECT data FROM usage WHERE source='deepseek'").iterate())rows.push(JSON.parse(row.data));
    return rows.length?{rows,coverage:{available:true,historyOnly:true,periodBasis:'native_events'},checkedAt:0}:null;
   }finally{db.close();}
  }
 /**
  * Per-source change marker for caches over the shared history database.
  * retain() bumps `usage_source_state` only when that source's rows really
  * changed, so refreshing one harness no longer invalidates another's speed
  * aggregates (the previous whole-file stamp keyed on both). Sources with a
  * dedicated database (agy) and readers facing an older database without the
  * state table fall back to a whole-file stamp — per-source for a dedicated
  * file, and only until the first retain() creates the table.
  */
 static sourceMarker(file,source){
  if(source!=='agy'){
   try{
    const db=new DatabaseSync(file,{readOnly:true});
    try{
     if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_source_state'").get())return 'v'+(db.prepare('SELECT version FROM usage_source_state WHERE source=?').get(source)?.version??0);
    }finally{db.close();}
   }catch{/* unreadable or missing table: fall back to the whole-file stamp */}
  }
  return JSON.stringify([file,file+'-wal'].map(f=>{try{const s=fs.statSync(f,{bigint:true});return [String(s.ino),String(s.size),String(s.mtimeNs),String(s.ctimeNs)];}catch{return null;}}));
 }

 readOpenCodeSnapshot(home,signature){
   const data=this.cache.get('opencode');
   const native=readOpenCodeUsage(home),readAt=Date.now(),sourceChangedDuringRead=signature!==openCodeSourceStamp(home);
   // Metadata-only writes and WAL checkpoints do not require saving the same metering rows again.
   const rows=data&&isDeepStrictEqual(data.nativeRows,native.rows)?data.rows:this.retain('opencode',native.rows);
   const events=data&&isDeepStrictEqual(data.nativeEvents,native.events)?data.events:this.retain('opencode:activity',native.events);
   const retained=rows.length>0||events.length>0;
   // Keep the pre-read stamp so a concurrent commit is checked again by the next request.
   const result={signature,rows,events,nativeRows:native.rows,nativeEvents:native.events,readAt,sourceChangedDuringRead,coverage:{...native.coverage,available:native.coverage.available||retained,historyOnly:!native.coverage.available&&retained}};
   if(!sourceChangedDuringRead)this.saveOpenCodeSnapshot(result);
   return result;
 }
 openCodeSnapshotVersions(db){
  return db.prepare("SELECT source,version FROM usage_source_state WHERE source IN ('opencode','opencode:activity') ORDER BY source").all().map(row=>[row.source,row.version]);
 }
 saveOpenCodeSnapshot({signature,readAt,coverage}){
  try{
   const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'));
   try{
    db.exec('PRAGMA busy_timeout=250; CREATE TABLE IF NOT EXISTS opencode_snapshot(id INTEGER PRIMARY KEY,data TEXT NOT NULL)');
    db.prepare('INSERT OR REPLACE INTO opencode_snapshot VALUES(1,?)').run(JSON.stringify({schema:1,signature,readAt,coverage,versions:this.openCodeSnapshotVersions(db)}));
   }finally{db.close();}
  }catch{/* The live summary is still usable; an incomplete checkpoint is not restored. */}
 }
 restoreOpenCodeSnapshot(){
  try{
   const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'),{readOnly:true});
   try{
    db.exec('PRAGMA busy_timeout=250; BEGIN');
    const stored=db.prepare('SELECT data FROM opencode_snapshot WHERE id=1').get();
    if(!stored)return null;
    const {schema,signature,readAt,coverage,versions}=JSON.parse(stored.data);
    if(schema!==1||typeof signature!=='string'||!Number.isFinite(readAt)||!coverage||!isDeepStrictEqual(versions,this.openCodeSnapshotVersions(db)))return null;
    const rows=[],events=[];
    for(const row of db.prepare("SELECT source,data FROM usage WHERE source IN ('opencode','opencode:activity')").iterate()){
      (row.source==='opencode'?rows:events).push(JSON.parse(row.data));
    }
    return {signature,readAt,coverage,rows,events,sourceChangedDuringRead:false};
   }finally{db.close();}
  }catch{return null;}
 }
 opencode(range,bounds,{allowRetained=false}={}){
  const home=path.join(this.environment.XDG_DATA_HOME||path.join(this.home,'.local','share'),'opencode'),signature=openCodeSourceStamp(home);
  let data=this.cache.get('opencode')??(allowRetained?this.restoreOpenCodeSnapshot():null);
  const cached=data?.signature===signature;
  if(!cached){
   if(data&&allowRetained)this.kickRefresh('opencode',()=>this.readOpenCodeSnapshot(home,signature));
   else data=this.readOpenCodeSnapshot(home,signature);
  }
  this.cache.set('opencode',data);
  data.checkedAt=Date.now();
  const window=calendarRange(range,Date.now(),bounds);
  const result=this.aggregate('opencode',range,bounds,data,()=>{
   const summary=harnessSummary('opencode',data.rows,window,data.coverage,this.daysFor('opencode'));
   this.openCodeActivityDays??=new UsageDays(collectOpenCodeActivity);
   data.activityScope??={source:'opencode-native-sqlite',sessions:new Set(data.events.map(row=>row.sessionId)).size,usageRecords:data.rows.length};
   const activity=openCodeActivitySummary(this.openCodeActivityDays.read(data.events,window),summary.modelSeries,window,data.coverage,data.activityScope);
   return {...summary,range,activity};
  });
  return {...result,freshness:{readAt:data.readAt,checkedAt:data.checkedAt,cached,sourceChangedDuringRead:data.sourceChangedDuringRead,stale:data.signature!==signature}};
 }
 zcode(range,bounds){return this.summary('zcode',range,bounds);}
 /**
  * Cached sources answer from the in-memory rows and refresh off the request
  * path: a stale cache returns immediately (stale-while-revalidate) while a
  * single-flight background scan updates it for the next request. Only a cold
  * cache pays the synchronous scan.
  */
 async summary(source,range='week',bounds={}){
  if(!['zcode','claude','grok','deepseek','hermes','opencode','pi','research'].includes(source))throw new Error('统计来源无效');
  if(source==='opencode')return this.opencode(range,bounds,{allowRetained:true});
  if(['zcode','pi','research','deepseek','hermes'].includes(source)){
   let data=this.cache.get(source);
    if(!data){
     data=(source==='deepseek'?this.restoreDeepSeekUsage():null)??await this.scanSource(source);
     this.cache.set(source,data);
    }
    if(Date.now()-data.checkedAt>=this.refreshMsFor(source))this.kickRefresh(source);
   return this.aggregate(source,range,bounds,data,()=>({...harnessSummary(source,data.rows,calendarRange(range,Date.now(),bounds),data.coverage,this.daysFor(source)),range}));
  }
  const data=await this.records(source);return this.aggregate(source,range,bounds,data,()=>finish(source,range,bounds,data.rows,{kind:'tokens',available:true,reasoningIncludedInOutput:true,meteredSessions:data.meteredSessions,activityOnlySessions:data.activityOnlySessions},this.daysFor(source)));
 }
}
