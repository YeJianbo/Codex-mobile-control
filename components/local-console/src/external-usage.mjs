import {localDate,localHour,UsageDays} from './usage-dates.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {isDeepStrictEqual} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {calendarRange} from './analytics-core.mjs';
import {readRetentionDays,retentionCutoff} from './request-retention.mjs';
import {usageModelKey,readHermesUsage,readDeepSeekUsage,collectHarnessUsage,harnessSummary} from './harness-usage.mjs';
import {readZcodeUsage,readZcodeUsageFast} from './zcode-usage.mjs';
import {readUsageProjection,usageReaderInstalled,usageFallback} from './usage-reader.mjs';
import {projectOpenCodeV2,readOpenCodeUsage,collectOpenCodeActivity,openCodeActivitySummary} from './opencode-usage.mjs';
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
// Local natural-day boundaries for the two-day active window: today and
// yesterday stay mutable (incremental), everything older is sealed in the
// persisted history and is never re-derived from raw transcripts again.
const localDayStart=(offset=0)=>{const d=new Date();d.setDate(d.getDate()+offset);d.setHours(0,0,0,0);return d.getTime();};
const activeWindowStart=()=>localDayStart(-1);
async function* jsonl(file){const stream=fs.createReadStream(file,{encoding:'utf8'});const lines=readline.createInterface({input:stream,crlfDelay:Infinity});try{for await(const line of lines){if(line.length>1024*1024)continue;try{yield JSON.parse(line);}catch{}}}finally{lines.close();stream.destroy();}}
const usageFields=Object.keys(empty());
/**
 * Claude Code records one `api-request` line per outbound call (with its own
 * timestamp) and then one assistant line per content block of the response.
 * `requestRef` links them, so a call's duration is start → last block, and the
 * first `text` block marks the first visible output. Blocks whose timestamps
 * are absent leave the field null; nothing is inferred from neighbouring turns.
 */
function claudeFile(file){
 const starts=new Map(),blocks=new Map(),rows=[];
 function add(record){
  if(record?.type!=='assistant'&&record?.type!=='api-request')return;
  const time=Date.parse(record.timestamp);
  if(!Number.isFinite(time))return;
  if(record.type==='api-request'){
   if(record.id)starts.set(record.id,time);
   return;
  }
  const {requestRef,message}=record;
  if(requestRef){
   const visible=usageReaderInstalled?record.visible===true:(Array.isArray(message?.content)&&message.content.some(item=>item?.type==='text'&&typeof item.text==='string'&&item.text.trim()));
   const entry=blocks.get(requestRef)??{last:time,firstText:null};
   if(time>entry.last)entry.last=time;
   if(visible&&(entry.firstText===null||time<entry.firstText))entry.firstText=time;
   blocks.set(requestRef,entry);
  }
  if(!message?.usage||message.model==='<synthetic>')return;
  const usage=message.usage;
  rows.push({usageId:message.id||record.uuid||file+':'+time,time,model:message.model||'????',sessionId:record.sessionId||file,
   input:claudeUncachedInput(message.model,usage),output:number(usage.output_tokens),cacheRead:number(usage.cache_read_input_tokens),
   cacheWrite:number(usage.cache_creation_input_tokens),reasoning:0,requests:1,turns:0,requestRef,
   ...(record.effort?{effort:String(record.effort).slice(0,40)}:{})});
 }
 function finish(){
  return rows.map(({requestRef,...row})=>{
   const start=starts.get(requestRef),block=blocks.get(requestRef);
   if(start!==undefined&&block&&block.last>=start){
    row.durationMs=block.last-start;row.timingBasis='native-recorded';
    if(block.firstText!==null&&block.firstText>=start)row.firstTextMs=block.firstText-start;
   }
   return row;
  });
 }
 return {add,finish};
}

async function rustScanRows(input){
 if(!usageReaderInstalled)return null;
 const rows=[];
 let reply;
 try{
  reply=await readUsageProjection('external_usage_scan',input,chunk=>{
   if(Array.isArray(chunk))for(const row of chunk)rows.push(row);
  });
 }catch{return null;}
 if(!reply||typeof reply!=='object'||!reply.coverage)return null;
 // Fallback non-streaming response carries rows directly.
 if(rows.length===0&&Array.isArray(reply.rows)&&reply.rows.length>0)return {rows:reply.rows,coverage:reply.coverage};
 return {rows,coverage:reply.coverage};
}
function piSessionsRoot(home,environment=process.env){
 const agentDir=environment.PI_CODING_AGENT_DIR||path.join(home,'.pi','agent');
 let configured;try{configured=JSON.parse(fs.readFileSync(path.join(agentDir,'settings.json'),'utf8')).sessionDir;}catch{}
 return typeof configured==='string'&&configured.trim()?path.resolve(agentDir,configured):path.join(agentDir,'sessions');
}
async function claudeBatch(files){
 const readers=files.map(claudeFile);
 if(!usageReaderInstalled){
  for(const [i,file] of files.entries())for await(const record of jsonl(file))readers[i].add(record);
 }else{
  const seen=files.map(()=>0);
  const page=await readUsageProjection('claude',{files},chunk=>{
   for(const [i,record] of chunk){
    readers[i].add(record);seen[i]++;
   }
  });
  if(!Array.isArray(page?.counts)||page.counts.length!==files.length||seen.some((n,i)=>n!==page.counts[i]))
   throw Error('Claude 用量读取未完成');
 }
 return readers.map(reader=>reader.finish());
}
function collectRecords(rows){
 const groups=new Map(),hourly=new Map();
 for(const row of rows){
  const date=localDate(row.time),hour=localHour(row.time),key=JSON.stringify([hour,row.model]);
  const day=hourly.get(key)||{date,hour,model:row.model,...empty()};
  const label=String(row.model||'未知模型').slice(0,120),group=groups.get(label)||{model:label,...empty(),sessionIds:new Set()};
  for(const field of usageFields){day[field]+=number(row[field]);if(field!=='sessions')group[field]+=number(row[field]);}
  if(row.daily)group.sessions+=row.sessions;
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
 const list=[...groups.values()].map(({sessionIds,...group})=>({...group,sessions:group.sessions+sessionIds.size})).sort((a,b)=>(b.input+b.output+b.turns)-(a.input+a.output+a.turns)),totals=empty();
 for(const group of list)for(const field of usageFields)totals[field]+=group[field];
 return {source,range,since:window.since,until:window.until,totals,groups:list,modelSeries,coverage};
}
function openCodeSourceStamp(home){
 const file=path.join(home,'opencode.db');
 return JSON.stringify([file,file+'-wal'].map(target=>{
  try{
   const stat=fs.statSync(target,{bigint:true});
   if(!target.endsWith('-wal'))return [target,...['ino','size','mtimeNs','ctimeNs'].map(key=>String(stat[key]))];
   // A WAL's mtime also moves on checkpoint/close touches that add no frames.
   // Size plus the header salts change whenever frames are appended or the
   // WAL is reset, so metadata touches no longer force a full projection.
   let fd,head='';
   try{fd=fs.openSync(target,'r');const buffer=Buffer.alloc(32);const read=fs.readSync(fd,buffer,0,buffer.length,0);head=buffer.subarray(0,read).toString('base64');}
   finally{if(fd!==undefined)fs.closeSync(fd);}
   return [target,String(stat.ino),String(stat.size),head];
  }
  catch(error){if(error.code==='ENOENT')return [target,null];throw error;}
 }));
}

/**
 * Merge rows loaded from a neighbouring retained range into a snapshot.
 * Identity is usageId when present (all native readers except grok emit
 * one); rows without it fall back to full-content equality with
 * multiplicity, so an identical reloaded row is never double-counted and
 * a changed row replaces its stale copy in place.
 */
function mergeRetainedRows(existing,incoming){
 if(!incoming?.length)return existing;
 const keyOf=row=>row&&typeof row==='object'&&row.usageId!=null?'id:'+row.usageId:'json:'+JSON.stringify(row);
 const positions=new Map(),counts=new Map();
 for(let i=0;i<existing.length;i++){const key=keyOf(existing[i]);counts.set(key,(counts.get(key)||0)+1);if(key.startsWith('id:')&&!positions.has(key))positions.set(key,i);}
 let result=null;
 for(const row of incoming){
  const key=keyOf(row);
  if(key.startsWith('id:')){
   const position=positions.get(key);
   if(position!==undefined){if(JSON.stringify((result||existing)[position])!==JSON.stringify(row)){(result??=existing.slice())[position]=row;}continue;}
  }else{
   const count=counts.get(key)||0;
   if(count>0){counts.set(key,count-1);continue;}
  }
  result??=existing.slice();
  if(key.startsWith('id:'))positions.set(key,result.length);
  result.push(row);
 }
 return result||existing;
}

// WAL recovery and last-reader checkpoints can briefly lock the history file.
const historyReadOptions={readOnly:true,timeout:1000};

// Query usage and usage_daily separately so SQLite streams straight from
// usage_source_page without a UNION ALL co-routine + TEMP B-TREE sort.
function readHistoryRows(db,source,{since=null,sinceExclusive=false,until=null,untilExclusive=false}={}){
 const where=[],params=[source];
 if(since!=null){where.push(`time${sinceExclusive?'>':'>='}?`);params.push(since);}
 if(until!=null){where.push(`time${untilExclusive?'<':'<='}?`);params.push(until);}
 const filter=where.length?' AND '+where.join(' AND '):'';
 const rows=[];
 for(const row of db.prepare(`SELECT data FROM usage WHERE source=?${filter} ORDER BY time,id`).iterate(...params))rows.push(JSON.parse(row.data));
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_daily'").get()){
  for(const row of db.prepare(`SELECT data FROM usage_daily WHERE source=?${filter} ORDER BY time,model`).iterate(...params))rows.push(JSON.parse(row.data));
 }
 return rows;
}
function usageHistory(db){
 return db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_daily'").get()
  ? '(SELECT source,id,time,data FROM usage UNION ALL SELECT source,model AS id,time,data FROM usage_daily)'
  : 'usage';
}

// Consume one local day at a time. Never carry identifiers, native payloads
// or individual timestamps into the long-lived model totals.
function archiveExpired(db,source,cutoff){
 const expired=db.prepare('SELECT time,data FROM usage WHERE source=? AND time<? ORDER BY time');
 const save=db.prepare('INSERT INTO usage_daily(source,date,model,time,data) VALUES(?,?,?,?,?)');
 let time,date,rows=[];
 const flush=()=>{
  const put=row=>save.run(source,date,row.model,time,JSON.stringify({daily:true,time,...row}));
  if(source==='opencode:activity'){
   const {metrics,tools}=collectOpenCodeActivity(rows);
   put({model:'',metrics,tools:[...tools],sessions:new Set(rows.map(r=>r.sessionId)).size});
   return;
  }
  const simple=source==='claude'||source==='grok';
  const part=simple?collectRecords(rows):collectHarnessUsage(source,rows);
  const samples=new Map(),ecnu=new Map();
  for(const row of rows){
   const key=simple?String(row.model||'\u672a\u77e5\u6a21\u578b').slice(0,120):usageModelKey(row.model);
   samples.set(key,(samples.get(key)||0)+1);
   // ECNU quota windows can span the detail boundary and use peak rates.
   if(usageModelKey(key).startsWith('ecnu')){
    const buckets=ecnu.get(key)??new Map(),hour=new Date(row.time).setMinutes(0,0,0);
    const id=hour+':'+!!row.partialUsage;
    const bucket=buckets.get(id)??{time:hour,partial:!!row.partialUsage,input:0,cached:0,output:0,samples:0};
    bucket.input+=number(row.input);bucket.cached+=number(row.cacheRead)+number(row.cacheWrite);
    bucket.output+=number(row.output);bucket.samples++;
    buckets.set(id,bucket);ecnu.set(key,buckets);
   }
  }
  let daySessions=part.sessions?.size;
  for(const {sessionIds,cost,...group} of part.groups.values()){
   put({...group,ecnu:ecnu.has(group.model)?[...ecnu.get(group.model).values()]:undefined,samples:samples.get(group.model),sessions:sessionIds.size,daySessions,dailyCost:cost,hasGlm:part.hasGlm});
   daySessions=0;
  }
 };
 for(const item of expired.iterate(source,cutoff)){
  const start=new Date(item.time).setHours(0,0,0,0);
  if(start!==time){
   if(rows.length)flush();
   time=start;date=localDate(start);rows=[];
  }
  rows.push(JSON.parse(item.data));
 }
 if(!rows.length)return false;
 flush();
 db.prepare('DELETE FROM usage WHERE source=? AND time<?').run(source,cutoff);
 return true;
}

function openCodeScope(db){
 const scope={source:'opencode-native-sqlite',
  sessions:db.prepare("SELECT count(DISTINCT json_extract(data,'$.sessionId')) n FROM usage WHERE source='opencode:activity'").get().n,
  usageRecords:db.prepare("SELECT count(*) n FROM usage WHERE source='opencode'").get().n};
 if(usageHistory(db)!=='usage'){
  scope.sessions+=db.prepare("SELECT sum(json_extract(data,'$.sessions')) n FROM usage_daily WHERE source='opencode:activity'").get().n??0;
  scope.usageRecords+=db.prepare("SELECT sum(json_extract(data,'$.samples')) n FROM usage_daily WHERE source='opencode'").get().n??0;
 }
 return scope;
}

function archivedBefore(db,source){
 const last=db.prepare('SELECT time FROM usage_daily WHERE source=? ORDER BY time DESC LIMIT 1').get(source);
 if(!last)return -Infinity;
 const day=new Date(last.time);
 return day.setDate(day.getDate()+1);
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
 async records(source){
  this.rotate();
  const recent=this.cache.get(source);
  if(recent&&Date.now()-recent.checkedAt<this.refreshMs)return recent;
  const root=source==='claude'?path.join(this.home,'.claude','projects'):path.join(this.home,'.grok','sessions');
  const windowStart=this.sealedWindowStart(source),stamps=new Map();
  for(const file of files(root,source==='claude'?n=>n.endsWith('.jsonl'):n=>n==='events.jsonl'||n==='usage.json')){
   let stat;
   try{stat=fs.statSync(file,{bigint:true});}catch(error){if(error.code==='ENOENT')continue;throw error;}
   if(windowStart!=null&&stat.mtimeMs<BigInt(windowStart))continue;
   stamps.set(file,[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':'));
  }
  const selected=[...stamps.keys()],signature=selected.map(file=>file+':'+stamps.get(file)).join('|');
  if(recent?.signature===signature){recent.checkedAt=Date.now();return recent;}
  const rows=[];let meteredSessions=0,activityOnlySessions=0;
  if(source==='claude'){
   const messages=new Map(),parsed=this.claudeFiles??=new Map();
   // Keep the original traversal order for equal metering records. Only
   // changed transcripts cross the reader pipe, in bounded groups.
   const pending=selected.filter(file=>parsed.get(file)?.signature!==stamps.get(file));
   let next=0;
   const projected=new Map();
   for(const file of selected){
    const stamp=stamps.get(file);
    let entries=parsed.get(file)?.signature===stamp?parsed.get(file).rows:null;
    if(!entries){
     if(!projected.has(file)){
      const batch=pending.slice(next,next+16);
      next+=batch.length;
      const page=await claudeBatch(batch);
      batch.forEach((key,i)=>projected.set(key,page[i]));
     }
     entries=projected.get(file);
     projected.delete(file);
     parsed.delete(file);const bytes=Buffer.byteLength(JSON.stringify(entries));if(bytes<=8*1024*1024)parsed.set(file,{signature:stamp,rows:entries,bytes});
    }
    for(const row of entries){const key=row.model+':'+row.usageId,old=messages.get(key);if(!old||row.output+row.input+row.cacheRead+row.cacheWrite>old.output+old.input+old.cacheRead+old.cacheWrite)messages.set(key,row);}
   }
   const active=new Set(selected);let budget=0;for(const [file,item] of [...parsed].reverse()){budget+=item.bytes;if(!active.has(file)||budget>8*1024*1024)parsed.delete(file);}
   for(const row of messages.values())rows.push(row);
  }
  else {
   const scanned=await rustScanRows({source:'grok',root,...(windowStart!=null?{sinceMs:windowStart}:{})});
   if(scanned){
    rows.push(...scanned.rows);
    meteredSessions=Number(scanned.coverage.meteredSessions)||0;
    activityOnlySessions=Number(scanned.coverage.activityOnlySessions)||0;
   }else{
    const metered=new Set();for(const file of selected.filter(f=>path.basename(f)==='usage.json')){try{if(fs.statSync(file).size>4*1024*1024)continue;const usage=JSON.parse(fs.readFileSync(file,'utf8')),id=usage.sessionId||path.basename(path.dirname(file));if(!Array.isArray(usage.turns))continue;metered.add(id);for(const turn of usage.turns){const time=Date.parse(turn.endedAt||usage.updatedAt);if(!Number.isFinite(time))continue;const models=turn.modelUsage&&Object.keys(turn.modelUsage).length?Object.entries(turn.modelUsage):[[turn.primaryModelId||'未知模型',turn]];for(const [model,v] of models)rows.push({time,model,sessionId:id,input:number(v.inputTokens),output:number(v.outputTokens),cacheRead:number(v.cachedReadTokens),cacheWrite:number(v.cacheCreationTokens),reasoning:number(v.reasoningTokens),requests:number(v.modelCalls),turns:model===turn.primaryModelId?1:0});}}catch{}}meteredSessions=metered.size;const activity=new Set();for(const file of selected.filter(f=>path.basename(f)==='events.jsonl')){let model='未知模型';for await(const record of jsonl(file)){if(record.type!=='turn_started')continue;const time=Date.parse(record.ts),id=record.session_id||path.basename(path.dirname(file));if(!Number.isFinite(time)||metered.has(id))continue;if(record.model_id)model=record.model_id;activity.add(id);rows.push({time,model,sessionId:id,turns:1});}}activityOnlySessions=activity.size;
   }
  }
  const result={signature,rows:this.retain(source,windowStart==null?rows:rows.filter(r=>r.time>=windowStart),{activeStart:windowStart}),meteredSessions,activityOnlySessions,checkedAt:Date.now()};this.cache.set(source,result);return result;
 }
 rotate(){
  const cutoff=retentionCutoff(readRetentionDays(path.dirname(this.historyDir)));
  if(cutoff===this.lastCutoff)return;
  const file=path.join(this.historyDir,'external-history.sqlite');
  if(fs.existsSync(file)){
   const db=new DatabaseSync(file,historyReadOptions);
   let sources=[];
   try{
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage'").get())
     sources=db.prepare('SELECT DISTINCT source FROM usage WHERE time<?').all(cutoff);
   }finally{db.close();}
   for(const {source} of sources)this.retain(source,[],{readback:false});
  }
  // Another worker can already have compacted these rows.
  if(this.lastCutoff!==undefined){
   this.cache.clear();this.summaries.clear();this.rustSummaries?.clear();this.dailyUsage?.clear();
   this.openCodeActivityDays=null;this.claudeFiles?.clear();this.deepseekFiles?.clear();
   clearTimeout(this.openCodeRefreshTimer);this.openCodeRefreshTimer=null;this.openCodeRefreshAt=0;this.openCodeMeta=null;
  }
  this.lastCutoff=cutoff;
 }
 retain(source,rows,{readback=true,activeStart=null}={}){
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
   const put=db.prepare('INSERT INTO usage VALUES(?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET time=excluded.time,data=excluded.data WHERE usage.time IS NOT excluded.time OR usage.data IS NOT excluded.data');
   const bump=db.prepare('INSERT INTO usage_source_state(source,version,at) VALUES(?,1,?) ON CONFLICT(source) DO UPDATE SET version=usage_source_state.version+1,at=excluded.at');
   db.exec('CREATE TABLE IF NOT EXISTS usage_daily(source TEXT,date TEXT,model TEXT,time REAL,data TEXT,PRIMARY KEY(source,date,model));CREATE INDEX IF NOT EXISTS usage_daily_time ON usage_daily(source,time)');
   const cutoff=retentionCutoff(readRetentionDays(path.dirname(this.historyDir)));
   db.exec('BEGIN IMMEDIATE');
   const sealed=archivedBefore(db,source);
   if(sealed!==-Infinity)rows=rows.filter(row=>row.time>=sealed);
   let changed=false;
   const occurrences=new Map();
   for(const row of rows){const base=JSON.stringify([row.model,row.sessionId,row.time]),n=occurrences.get(base)||0;occurrences.set(base,n+1);const id=row.usageId||base+':'+n;if(put.run(source,id,row.time,JSON.stringify(row)).changes>0)changed=true;}
   if(source==='grok'&&rows.length){
    const metered=new Set(rows.filter(r=>r.requests>0).map(r=>r.sessionId));
    for(const item of db.prepare(activeStart!=null?'SELECT id,data FROM usage WHERE source=? AND time>=?':'SELECT id,data FROM usage WHERE source=?').all(...(activeStart!=null?[source,activeStart]:[source]))){const r=JSON.parse(item.data);if(!r.requests&&metered.has(r.sessionId)&&db.prepare('DELETE FROM usage WHERE source=? AND id=?').run(source,item.id).changes>0)changed=true;}
   }
   if(source==='opencode'&&rows.length){
    // A later native step record replaces the legacy message fallback for that call.
    const retained=db.prepare('SELECT id,data FROM usage WHERE source=?').all(source).map(item=>({...item,row:JSON.parse(item.data)}));
    const measured=new Set(retained.filter(item=>item.row.measurement==='step').map(item=>item.row.nativeMessageId));
    for(const item of retained){if(item.row.measurement==='message'&&measured.has(item.row.nativeMessageId)&&db.prepare('DELETE FROM usage WHERE source=? AND id=?').run(source,item.id).changes>0)changed=true;}
   }
   // Only real additions, updates or deletions of this source's rows advance
   // its version; an idempotent refresh leaves the marker (and every cache
   // keyed on it) untouched, and other sources never see this write.
   if(archiveExpired(db,source,cutoff))changed=true;
   if(changed)bump.run(source,Date.now());
   db.exec('COMMIT');
   // Delta callers already hold the stored rows in memory; skipping the full
   // readback (tens of thousands of JSON.parse calls) is the point of the delta.
   if(!readback)return [];
   return db.prepare('SELECT data FROM '+usageHistory(db)+' WHERE source=?').all(source).map(r=>JSON.parse(r.data));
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
   const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'),historyReadOptions);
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
  const job=new Promise(resolve=>{resolveDone=resolve;}),cutoff=this.lastCutoff;
  // Give an immediate follow-up request time to be served from the in-memory
  // snapshot before a synchronous scan occupies this worker lane.
  const delay=this.refreshMs>0?300:0;
  setTimeout(()=>{
    Promise.resolve().then(scan)
     .then(data=>{if(data&&cutoff===this.lastCutoff)this.cache.set(source,data);})
     .catch(()=>{})
     .finally(()=>{this.backgroundRefreshes.delete(source);resolveDone();});
  },delay);
  this.backgroundRefreshes.set(source,job);job.catch(()=>{});
 }
 scanSource(source){
  if(source==='zcode')return this.scanZcode(readZcodeUsageFast);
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
 scanZcode(read=readZcodeUsage){
  this.rotate();
  const recent=this.cache.get('zcode');
  const start=this.sealedWindowStart('zcode');
  const cursor=recent?.nativeCursor??this.loadNativeCursor('zcode');
  const native=read(this.home,{environment:this.environment,cursor,sinceMs:start},readUsageProjection);
  return native instanceof Promise?native.then(result=>this.applyZcodeScan(result,recent,start)):this.applyZcodeScan(native,recent,start);
 }
 applyZcodeScan(native,recent,start){
  const pass=rows=>start==null?rows:rows.filter(r=>r.time>=start);
  const activeRows=pass(native.rows);
  let rows,bounds={};
  // A window-bounded restored snapshot keeps its bounds through every
  // branch that reuses or merges its rows; only a full retain readback
  // (sealed + active) clears them.
  const carryRecent=recentRows=>{if(recent?.historySince!=null)bounds={historySince:recentRows===recent.rows?recent.historySince:Math.min(recent.historySince,start??recent.historySince),historyUntil:recent.historyUntil};};
  // Every write branch is window-filtered when sealed history exists: a full
  // native read must never overwrite already-sealed days with re-derived
  // (or deleted-away) old rows. Retain readback returns sealed + active.
  if(!recent||activeRows.some(row=>row.time<this.lastCutoff))rows=this.retain('zcode',activeRows);
  else if(native.full||!native.cursor){rows=isDeepStrictEqual(pass(recent.nativeRows||[]),activeRows)&&isDeepStrictEqual(recent.nativeCoverage,native.coverage)?recent.rows:this.retain('zcode',activeRows);if(rows===recent.rows)carryRecent(rows);}
  else if(activeRows.length===0){rows=recent.rows;carryRecent(rows);}
  else{
   const merged=this.mergeStored(recent.rows,activeRows);
   if(merged!==recent.rows)this.retain('zcode',activeRows,{readback:false});
   rows=merged;carryRecent(rows);
  }
  this.saveNativeCursor('zcode',native.cursor);
  return {rows,...bounds,coverage:{...native.coverage,available:native.coverage.available||rows.length>0,historyOnly:!native.coverage.available&&rows.length>0},nativeRows:native.full?activeRows:pass(recent?.nativeRows||[]),nativeCursor:native.cursor,checkedAt:Date.now()};
 }
 /**
  * Retain one source's active-window rows onto its previous snapshot.
  * Merging locally (instead of re-parsing the whole retained table on
  * readback) keeps unchanged row objects identical, so UsageDays can
  * reuse their day rollups by reference instead of deep-comparing every
  * row; the write itself is still the same upserts retain() performs.
  * A bounded previous snapshot keeps its bounds for ensureCoverage.
  */
 retainActive(source,recent,activeRows){
  if(recent&&Array.isArray(recent.rows)&&!activeRows.some(row=>row.time<this.lastCutoff)){
   const saved=this.mergeStored(recent.rows,activeRows);
   if(saved!==recent.rows)this.retain(source,activeRows,{readback:false});
   return {saved,bounds:recent.historySince!=null?{historySince:recent.historySince,historyUntil:recent.historyUntil}:{}};
  }
  return {saved:this.retain(source,activeRows),bounds:{}};
 }
 async scanPiResearch(source){
  this.rotate();
  const researchDir=this.environment.AA_DATA_DIR||'D:\\codex\\project\\2026-10-08\\task\\autoacademic-rewrite\\data-v07-scientific';
  // Active window first: when sealed history exists the native reader is
  // told the window start up front, so old files/rows are never parsed or
  // returned — only first backfill (no sealed rows yet) reads everything.
  const windowStart=this.sealedWindowStart(source);
  const native=source==='pi'
   ?((await rustScanRows({source:'pi',root:piSessionsRoot(this.home,this.environment),...(windowStart!=null?{sinceMs:windowStart}:{})}))??await readPiUsage(this.home,this.environment,windowStart!=null?{sinceMs:windowStart}:{}))
   :((await (async()=>{
    if(!usageReaderInstalled)return null;
    try{
     const reply=await readUsageProjection('research_and_opencode_activity',{mode:'research',dataDir:researchDir,...(windowStart!=null?{sinceMs:windowStart}:{})});
     return reply&&Array.isArray(reply.rows)&&reply.coverage?reply:null;
    }catch{return null;}
   })())??readResearchAgentUsage(researchDir,windowStart!=null?{sinceMs:windowStart}:{}));
  const recent=this.cache.get(source);
  if(recent&&isDeepStrictEqual(recent.nativeRows,native.rows)&&isDeepStrictEqual(recent.nativeCoverage,native.coverage)){recent.checkedAt=Date.now();return recent;}
  const {saved,bounds}=this.retainActive(source,recent,windowStart==null?native.rows:native.rows.filter(r=>r.time>=windowStart));
  return {rows:saved,...bounds,nativeRows:native.rows,nativeCoverage:native.coverage,coverage:{...native.coverage,available:native.coverage.available||saved.length>0,historyOnly:!native.coverage.available&&saved.length>0},checkedAt:Date.now()};
 }
  async scanDeepseekHermes(source){
  this.rotate();
  const home=source==='deepseek'?process.env.DSH_HOME||path.join(this.home,'.dsh'):process.env.HERMES_HOME||path.join(process.env.LOCALAPPDATA||path.join(this.home,'AppData','Local'),'hermes');
  const recent=this.cache.get(source);
  const windowStart=this.sealedWindowStart(source);
   const native=(await rustScanRows({source,home,...(windowStart!=null?{sinceMs:windowStart}:{})}))
    ??(source==='hermes'?readHermesUsage(home,windowStart!=null?{sinceMs:windowStart}:{}):await readDeepSeekUsage(home,{cache:this.deepseekFiles??=new Map(),...(windowStart!=null?{sinceMs:windowStart}:{})}));
  if(recent&&isDeepStrictEqual(recent.nativeRows,native.rows)&&isDeepStrictEqual(recent.nativeCoverage,native.coverage)){recent.checkedAt=Date.now();return recent;}
  const {saved,bounds}=this.retainActive(source,recent,windowStart==null?native.rows:native.rows.filter(r=>r.time>=windowStart));
  return {rows:saved,...bounds,nativeRows:native.rows,nativeCoverage:native.coverage,coverage:{...native.coverage,available:native.coverage.available||saved.length>0,historyOnly:!native.coverage.available&&saved.length>0},checkedAt:Date.now()};
 }
 /**
  * Start of the two-day active window when this source already has sealed
  * (pre-window) rows in the persisted history; null on first backfill, when
  * a full scan is the only way to build the history. Sealed rows are never
  * re-derived: refreshes only retain rows inside the window and read the
  * sealed days back from the retained table, so deleting or archiving the
  * raw transcripts of old days cannot deduct them.
  */
 sealedWindowStart(source,{archivedOnly=false}={}){
  try{
   const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'),historyReadOptions);
   try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get())return null;
    const start=activeWindowStart();
    if(usageHistory(db)!=='usage'){
     const sealed=archivedBefore(db,source);
     if(archivedOnly)return Number.isFinite(sealed)?sealed:null;
     if(sealed!==-Infinity)return Math.max(sealed,start);
    }
    if(archivedOnly)return null;
    return db.prepare('SELECT 1 FROM usage WHERE source=? AND time<? LIMIT 1').get(source,start)?start:null;
   }finally{db.close();}
  }catch{return null;}
 }
 /** Rows of one source inside a time range, straight from the retained
  * table. Returns null when the database is unavailable so callers keep
  * their previous snapshot instead of claiming empty coverage. */
 loadRetainedRange(sources,{since=null,sinceExclusive=false,until=null,untilExclusive=false}={}){
  const file=path.join(this.historyDir,'external-history.sqlite');
  if(!fs.existsSync(file))return null;
  const db=new DatabaseSync(file,historyReadOptions);
  try{
   // Read usage and activity from one snapshot when widening an OpenCode window.
   db.exec('BEGIN');
   if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get())return null;
   return sources.map(source=>readHistoryRows(db,source,{since,sinceExclusive,until,untilExclusive}));
  }finally{db.close();}
 }
 /** Ranges a bounded snapshot still lacks for the requested window. */
 missingRetainedRanges(data,window){
  if(!data||data.historySince==null||!window)return [];
  const ranges=[];
  if(window.since<data.historySince)ranges.push({since:window.since,sinceExclusive:false,until:data.historySince,untilExclusive:true});
  if(data.historyUntil!=null&&window.until>data.historyUntil)ranges.push({since:data.historyUntil,sinceExclusive:true,until:window.until,untilExclusive:false});
  return ranges;
 }
 /**
  * Expand a window-bounded restored snapshot by exactly the missing time
  * ranges. The loaded ranges are disjoint from what is already held, so
  * merging cannot duplicate rows; rows a previous native merge already
  * brought in are deduped by mergeRetainedRows. Bounds advance only
  * after a successful load.
  */
 ensureCoverage(data,source,window){
  const ranges=this.missingRetainedRanges(data,window);
  if(!ranges.length)return data;
  for(const range of ranges){
   const loaded=this.loadRetainedRange([source],range)?.[0];
   if(loaded==null)return data;
   data.rows=mergeRetainedRows(data.rows||[],loaded);
  }
  if(window.since<data.historySince)data.historySince=window.since;
  if(data.historyUntil!=null&&window.until>data.historyUntil)data.historyUntil=window.until;
  return data;
 }
 ensureOpenCodeCoverage(data,window){
  const ranges=this.missingRetainedRanges(data,window);
  if(!ranges.length)return data;
  for(const range of ranges){
   const loaded=this.loadRetainedRange(['opencode','opencode:activity'],range);
   if(!loaded)return data;
   const [loadedRows,loadedEvents]=loaded;
   data.rows=mergeRetainedRows(data.rows||[],loadedRows);
   data.events=mergeRetainedRows(data.events||[],loadedEvents);
  }
  if(window.since<data.historySince)data.historySince=window.since;
  if(data.historyUntil!=null&&window.until>data.historyUntil)data.historyUntil=window.until;
  return data;
 }
 /**
  * Cold-start snapshot for every source: the retained rows themselves.
  * checkedAt stays 0 so the caller treats it as stale and refreshes in the
  * background instead of blocking on a native scan. With a window, only
  * rows inside it are parsed (the common first paint asks for a week
  * while the table holds a year of history); the snapshot then records
  * its bounds and ensureCoverage loads older ranges on demand, so a
  * later wider query still sees the complete history.
  */
 restorePersistedUsage(source,window){
  const file=path.join(this.historyDir,'external-history.sqlite');
  if(!fs.existsSync(file))return null;
  try{
   const db=new DatabaseSync(file,historyReadOptions);
   try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get())return null;
    const at=db.prepare('SELECT at FROM usage_source_state WHERE source=?').get(source)?.at;
    const hasDaily=!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_daily'").get();
    const hasRows=!!db.prepare('SELECT 1 FROM usage WHERE source=? LIMIT 1').get(source)||(hasDaily&&!!db.prepare('SELECT 1 FROM usage_daily WHERE source=? LIMIT 1').get(source));
    if(window){
     if(!hasRows)return null;
     const rows=readHistoryRows(db,source,{since:window.since,until:window.until});
     return {rows,coverage:{available:true,historyOnly:true},checkedAt:0,readAt:at?Number(at):0,restored:true,historySince:window.since,historyUntil:window.until};
    }
    if(!hasRows)return null;
    const rows=readHistoryRows(db,source);
    if(!rows.length)return null;
    return {rows,coverage:{available:true,historyOnly:true},checkedAt:0,readAt:at?Number(at):0,restored:true};
   }finally{db.close();}
  }catch{return null;}
 }
  restoreDeepSeekUsage(window){
   const file=path.join(this.historyDir,'external-history.sqlite');
   if(!fs.existsSync(file))return null;
   const db=new DatabaseSync(file,historyReadOptions);
   try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get())return null;
    const hasDaily=!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='usage_daily'").get();
    const hasRows=!!db.prepare("SELECT 1 FROM usage WHERE source='deepseek' LIMIT 1").get()||(hasDaily&&!!db.prepare("SELECT 1 FROM usage_daily WHERE source='deepseek' LIMIT 1").get());
    if(window){
     if(!hasRows)return null;
     const rows=readHistoryRows(db,'deepseek',{since:window.since,until:window.until});
     return {rows,coverage:{available:true,historyOnly:true,periodBasis:'native_events'},checkedAt:0,historySince:window.since,historyUntil:window.until};
    }
    if(!hasRows)return null;
    const rows=readHistoryRows(db,'deepseek');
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
    const db=new DatabaseSync(file,historyReadOptions);
    try{
     if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_source_state'").get())return 'v'+(db.prepare('SELECT version FROM usage_source_state WHERE source=?').get(source)?.version??0);
    }finally{db.close();}
   }catch{/* unreadable or missing table: fall back to the whole-file stamp */}
  }
  return JSON.stringify([file,file+'-wal'].map(f=>{try{const s=fs.statSync(f,{bigint:true});return [String(s.ino),String(s.size),String(s.mtimeNs),String(s.ctimeNs)];}catch{return null;}}));
 }

 async readOpenCodeSnapshot(home,signature){
   const projection=await projectOpenCodeV2(home);
   if(!projection&&fs.existsSync(path.join(home,'opencode.db')))usageFallback('opencode');
   const data=this.cache.get('opencode');
   const native=readOpenCodeUsage(home,projection),readAt=Date.now(),sourceChangedDuringRead=signature!==openCodeSourceStamp(home);
   for(const [key,source] of [['rows','opencode'],['events','opencode:activity']]){
    const start=this.sealedWindowStart(source,{archivedOnly:true});
    if(Number.isFinite(start))native[key]=native[key].filter(row=>row.time>=start);
   }
   // Metadata-only writes and WAL checkpoints do not require saving the same metering rows again.
   // Changed snapshots merge onto the cached rows instead of re-parsing
   // both retained tables on readback: unchanged row objects keep their
   // identity (and their UsageDays rollups), and retain() still performs
   // the same upserts plus the step-over-message fallback deletion. The
   // local filter mirrors that deletion for the merged copy.
   let rows,events;
   if(data&&isDeepStrictEqual(data.nativeRows,native.rows))rows=data.rows;
   else if(data&&Array.isArray(data.rows)&&!native.rows.some(row=>row.time<this.lastCutoff)){
    this.retain('opencode',native.rows,{readback:false});
    const merged=this.mergeStored(data.rows,native.rows);
    const measured=new Set(merged.filter(row=>row.measurement==='step').map(row=>row.nativeMessageId));
    rows=merged.filter(row=>!(row.measurement==='message'&&measured.has(row.nativeMessageId)));
   }else rows=this.retain('opencode',native.rows);
   if(data&&isDeepStrictEqual(data.nativeEvents,native.events))events=data.events;
   else if(data&&Array.isArray(data.events)&&!native.events.some(row=>row.time<this.lastCutoff)){
    this.retain('opencode:activity',native.events,{readback:false});
    events=this.mergeStored(data.events,native.events);
   }else events=this.retain('opencode:activity',native.events);
   const retained=rows.length>0||events.length>0;
   const carried=data?.historySince!=null&&(Array.isArray(data.rows)||Array.isArray(data.events))?{historySince:data.historySince,historyUntil:data.historyUntil}:{};
   // Merging from a bounded snapshot can miss retained-only sessions
   // outside its window, so the all-time scope counts come from the
   // retained tables (covering indexes) instead of the merged arrays.
   let activityScope;
   if(carried.historySince!=null){
    try{
     const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'),historyReadOptions);
     try{
      activityScope=openCodeScope(db);
     }finally{db.close();}
    }catch{activityScope=undefined;}
   }
   // Keep the pre-read stamp so a concurrent commit is checked again by the next request.
   const result={signature,rows,events,...carried,...(activityScope?{activityScope}:{}),nativeRows:native.rows,nativeEvents:native.events,readAt,sourceChangedDuringRead,coverage:{...native.coverage,available:native.coverage.available||retained,historyOnly:!native.coverage.available&&retained}};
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
 restoreOpenCodeSnapshot(window){
  try{
   const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'),historyReadOptions);
   try{
    db.exec('BEGIN');
    const stored=db.prepare('SELECT data FROM opencode_snapshot WHERE id=1').get();
    if(!stored)return null;
    const {schema,signature,readAt,coverage}=JSON.parse(stored.data);
    // The retained rows are read live below; a version bump only means newer
    // rows were retained since this snapshot, not that its stamp/coverage is unusable.
    if(schema!==1||typeof signature!=='string'||!Number.isFinite(readAt)||!coverage)return null;
    const rows=[],events=[];
    if(window){
     // Only the requested window is parsed; the snapshot bounds let
     // ensureOpenCodeCoverage pull older ranges from the same retained
     // tables when a wider query arrives. Scope counts stay all-time
     // (the usage_session index serves the distinct-session count).
     for(const row of db.prepare(`SELECT data FROM ${usageHistory(db)} WHERE source='opencode' AND time>=? AND time<=? ORDER BY time,id`).iterate(window.since,window.until))rows.push(JSON.parse(row.data));
     for(const row of db.prepare(`SELECT data FROM ${usageHistory(db)} WHERE source='opencode:activity' AND time>=? AND time<=? ORDER BY time,id`).iterate(window.since,window.until))events.push(JSON.parse(row.data));
     return {signature,readAt,coverage,rows,events,sourceChangedDuringRead:false,historySince:window.since,historyUntil:window.until,activityScope:openCodeScope(db)};
    }
    for(const row of db.prepare(`SELECT source,data FROM ${usageHistory(db)} WHERE source IN ('opencode','opencode:activity')`).iterate()){
      (row.source==='opencode'?rows:events).push(JSON.parse(row.data));
    }
    return {signature,readAt,coverage,rows,events,sourceChangedDuringRead:false};
   }finally{db.close();}
  }catch{return null;}
 }
 readOpenCodeSnapshotMeta(){
  try{
   const db=new DatabaseSync(path.join(this.historyDir,'external-history.sqlite'),historyReadOptions);
   try{
    db.exec('BEGIN');
    const stored=db.prepare('SELECT data FROM opencode_snapshot WHERE id=1').get();
    if(!stored)return null;
    const {schema,signature,readAt,coverage}=JSON.parse(stored.data);
    if(schema!==1||typeof signature!=='string'||!Number.isFinite(readAt)||!coverage)return null;
    return {signature,readAt,coverage,sourceChangedDuringRead:false};
   }finally{db.close();}
  }catch{return null;}
 }
 async tryRustOpenCodeActivity(range,bounds,window,coverage){
  if(!usageReaderInstalled||this.skipRustSummary)return null;
  const file=path.join(this.historyDir,'external-history.sqlite');
  if(!fs.existsSync(file))return null;
  const buckets=this.rustWindowBuckets(window);
  if(!buckets.dayStarts.length)return null;
  const store=this.rustOpenCodeActivities??=new Map();
  const key=JSON.stringify([range,window.since,bounds]);
  const prev=store.get(key);
  const cached=this.cache.get('opencode'),stamp=cached?.checkedAt??null,rows=cached?.rows??null;
  if(prev?.result&&cached&&prev.stamp===stamp&&prev.rows===rows&&isDeepStrictEqual(prev.coverage,coverage))return prev.result;
  if(prev?.result&&!cached&&prev.stamp===null&&prev.rows===null&&isDeepStrictEqual(prev.coverage,coverage))return prev.result;
  let reply;
  try{
   reply=await readUsageProjection('research_and_opencode_activity',{
    mode:'opencode_activity',file,since:window.since,until:window.until,
    dayStarts:buckets.dayStarts,localDates:buckets.localDates,
    ...(prev?.version!=null?{version:prev.version}:{}),
    ...(coverage?{coverage}:{}),
   });
  }catch{return null;}
  if(!reply||typeof reply!=='object')return null;
  if(reply.unchanged===true&&prev?.result&&reply.version===prev.version){
   const result=isDeepStrictEqual(prev.coverage,coverage)?prev.result:{...prev.result,coverage};
   store.delete(key);store.set(key,{version:prev.version,coverage,result,stamp,rows});
   return result;
  }
  if(!reply.totals||!Array.isArray(reply.series)||!Array.isArray(reply.tools))return null;
  const {version,...result}=reply;
  if(version!=null){
   store.delete(key);store.set(key,{version,coverage,result,stamp,rows});
   if(store.size>24)store.delete(store.keys().next().value);
  }
  return result;
 }
 // Defer heavy projection scans so an immediate follow-up poll is served by
 // the retained snapshot before the same worker thread starts the rescan.
 scheduleOpenCodeRefresh(home,signature,base){
  if(this.openCodeRefreshTimer||this.backgroundRefreshes?.has('opencode'))return;
  const last=Math.max(base?.readAt||0,this.openCodeRefreshAt||0);
  if(Date.now()-last<15000)return;
  this.openCodeRefreshTimer=setTimeout(()=>{
   this.openCodeRefreshTimer=null;
   if(this.backgroundRefreshes?.has('opencode'))return;
   if(Date.now()-(this.openCodeRefreshAt||0)<15000)return;
   this.openCodeRefreshAt=Date.now();
   this.kickRefresh('opencode',()=>this.readOpenCodeSnapshot(home,signature));
  },1000);
  this.openCodeRefreshTimer.unref?.();
 }
 async opencode(range,bounds,{allowRetained=false}={}){
  this.rotate();
  const home=path.join(this.environment.XDG_DATA_HOME||path.join(this.home,'.local','share'),'opencode'),signature=openCodeSourceStamp(home);
  const window=calendarRange(range,Date.now(),bounds);
  if(allowRetained&&usageReaderInstalled&&!this.skipRustSummary){
   const base=this.cache.get('opencode')??this.openCodeMeta??(this.openCodeMeta=this.readOpenCodeSnapshotMeta());
   if(base){
    const [rustSummary,rustActivity]=await Promise.all([
     this.tryRustSummary('opencode',range,bounds,window),
     this.tryRustOpenCodeActivity(range,bounds,window,base.coverage),
    ]);
    if(rustSummary&&rustActivity){
     const cached=base.signature===signature;
     if(!cached)this.scheduleOpenCodeRefresh(home,signature,base);
     return {...rustSummary,range,activity:rustActivity,freshness:{readAt:base.readAt,checkedAt:Date.now(),cached,sourceChangedDuringRead:!!base.sourceChangedDuringRead,stale:!cached}};
    }
   }
  }
  let data=this.cache.get('opencode')??(allowRetained?this.restoreOpenCodeSnapshot(window):null);
  const cached=data?.signature===signature;
  if(!cached){
   if(data&&allowRetained)this.scheduleOpenCodeRefresh(home,signature,data);
   else data=await this.readOpenCodeSnapshot(home,signature);
  }
  this.cache.set('opencode',data);
  data.checkedAt=Date.now();
  this.ensureOpenCodeCoverage(data,window);
  const result=this.aggregate('opencode',range,bounds,data,()=>{
   const summary=harnessSummary('opencode',data.rows,window,data.coverage,this.daysFor('opencode'));
   this.openCodeActivityDays??=new UsageDays(collectOpenCodeActivity);
   if(!data.activityScope){
    const sessions=new Set();let archived=0;
    for(const event of data.events)if(event.daily)archived+=event.sessions;else sessions.add(event.sessionId);
    data.activityScope={source:'opencode-native-sqlite',sessions:sessions.size+archived,usageRecords:data.rows.reduce((n,row)=>n+(row.daily?row.samples:1),0)};
   }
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
 /**
  * No snapshot anywhere yet: answer "building" instead of a fake zero or a
  * synchronous full scan. coverage.available=false (and freshness.state)
  * is what separates this from a real empty history.
  */
 buildingSummary(source,range,bounds){
  const coverage={available:false,building:true};
  const result=['claude','grok'].includes(source)
   ? finish(source,range,bounds,[],{kind:'tokens',...coverage,reasoningIncludedInOutput:true},this.daysFor(source))
   : {...harnessSummary(source,[],calendarRange(range,Date.now(),bounds),coverage,this.daysFor(source)),range};
  return {...result,coverage,freshness:{state:'building',readAt:0,stale:true}};
 }
 // DST-safe local day/hour bucket tables passed to Rust so date/hour labels
 // match JS localDate/localHour across spring-forward and fall-back days.
 rustWindowBuckets(window){
  const dayStarts=[],localDates=[],hourStarts=[],hourLabels=[];
  const d=new Date(window.since);d.setHours(0,0,0,0);
  while(d.getTime()<=window.until&&dayStarts.length<400){
   const start=d.getTime();dayStarts.push(start);localDates.push(localDate(start));
   const next=new Date(start);next.setDate(next.getDate()+1);
   const h=new Date(start);
   while(h.getTime()<next.getTime()){
    const ht=h.getTime();
    if(ht<=window.until){hourStarts.push(ht);hourLabels.push(localHour(ht));}
    h.setTime(ht+3600000);
   }
   d.setTime(next.getTime());
  }
  return {dayStarts,localDates,hourStarts,hourLabels};
 }
 async tryRustSummary(source,range,bounds,window){
  if(!usageReaderInstalled||this.skipRustSummary)return null;
  const file=path.join(this.historyDir,'external-history.sqlite');
  if(!fs.existsSync(file))return null;
  const store=this.rustSummaries??=new Map();
  const key=JSON.stringify([source,range,window.since,bounds]);
  const prev=store.get(key);
  const buckets=this.rustWindowBuckets(window);
  if(!buckets.dayStarts.length)return null;
  const cached=this.cache.get(source);
  const simple=source==='claude'||source==='grok';
  const coverage=cached?{...(simple?{kind:'tokens',available:true,reasoningIncludedInOutput:true,meteredSessions:cached.meteredSessions,activityOnlySessions:cached.activityOnlySessions}:cached.coverage)}:{available:true,historyOnly:true,...(simple?{kind:'tokens',reasoningIncludedInOutput:true}:{})};
  if(prev?.result&&prev.checkedAt!=null&&cached&&cached.checkedAt===prev.checkedAt&&cached.rows===prev.rows&&isDeepStrictEqual(prev.coverage,coverage))return prev.result;
  // Before any scan has retained rows in this worker the table cannot move
  // underneath the previous result, so skip the per-request Rust round trip.
  if(prev?.result&&!cached&&prev.checkedAt===null&&prev.rows===null&&isDeepStrictEqual(prev.coverage,coverage))return prev.result;
  let reply;
  try{
   reply=await readUsageProjection('external_usage_summary',{
    file,source,range,since:window.since,until:window.until,
    ...buckets,
    ...(prev?.version!=null?{version:prev.version}:{}),
    coverage,
   });
  }catch{return null;}
  if(!reply||typeof reply!=='object')return null;
  if(reply.unchanged===true&&prev?.result&&reply.version===prev.version){
   // Coverage can change after a refresh without touching the metered rows.
   // Keep the unchanged totals and return them with the new coverage.
   const result=isDeepStrictEqual(prev.coverage,coverage)?prev.result:{...prev.result,coverage};
   store.delete(key);store.set(key,{version:prev.version,result,coverage,checkedAt:cached?.checkedAt??null,rows:cached?.rows??null});
   return result;
  }
  if(!reply.totals||!Array.isArray(reply.groups)||!Array.isArray(reply.modelSeries))return null;
  if(Number(reply.meta?.usageRows||0)===0&&Number(reply.meta?.dailyRows||0)===0&&!cached)return null;
  const {meta:_meta,version,...result}=reply;
  if(version!=null){
   store.delete(key);store.set(key,{version,result,coverage,checkedAt:cached?.checkedAt??null,rows:cached?.rows??null});
   if(store.size>48)store.delete(store.keys().next().value);
  }
  return result;
 }
 async summary(source,range='week',bounds={}){
  this.rotate();
  if(!['zcode','claude','grok','deepseek','hermes','opencode','pi','research'].includes(source))throw new Error('统计来源无效');
  if(source==='opencode')return this.opencode(range,bounds,{allowRetained:true});
  const window=calendarRange(range,Date.now(),bounds);
  const simple=source==='claude'||source==='grok';
  const rust=await this.tryRustSummary(source,range,bounds,window);
  if(rust){
   const data=this.cache.get(source);
   const ttl=simple?this.refreshMs:this.refreshMsFor(source);
   if(!data||Date.now()-(data.checkedAt||0)>=ttl)this.kickRefresh(source,simple?()=>this.records(source):undefined);
   return rust;
  }
  if(['zcode','pi','research','deepseek','hermes'].includes(source)){
   let data=this.cache.get(source);
   if(!data){
    data=this.restorePersistedUsage(source,window)??(source==='deepseek'?this.restoreDeepSeekUsage(window):null);
    if(!data){this.kickRefresh(source);return this.buildingSummary(source,range,bounds);}
    this.cache.set(source,data);
   }else this.ensureCoverage(data,source,window);
   if(Date.now()-data.checkedAt>=this.refreshMsFor(source))this.kickRefresh(source);
   return this.aggregate(source,range,bounds,data,()=>({...harnessSummary(source,data.rows,window,data.coverage,this.daysFor(source)),range}));
  }
  // claude/grok: persisted snapshot first, transcript scan in the background.
  // Awaiting records() here used to walk and stat every history file on the
  // request path once the 60s window expired.
  let data=this.cache.get(source);
  if(!data){
   data=this.restorePersistedUsage(source,window);
   if(!data){this.kickRefresh(source,()=>this.records(source));return this.buildingSummary(source,range,bounds);}
   this.cache.set(source,data);
  }else this.ensureCoverage(data,source,window);
  if(Date.now()-(data.checkedAt||0)>=this.refreshMs)this.kickRefresh(source,()=>this.records(source));
  return this.aggregate(source,range,bounds,data,()=>finish(source,range,bounds,data.rows,{kind:'tokens',available:true,reasoningIncludedInOutput:true,meteredSessions:data.meteredSessions,activityOnlySessions:data.activityOnlySessions},this.daysFor(source)));
 }
}
