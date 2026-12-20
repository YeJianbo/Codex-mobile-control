import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

const count=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:0;
const measured=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const timestamp=value=>typeof value==='number'?value:typeof value==='string'?Date.parse(value):NaN;
// Rows completed after their initial insert (status, tokens, duration) keep
// their rowid, so the incremental path re-reads this window on every refresh.
const RECENT_WINDOW_MS=24*60*60*1000;

// Bump when the row mapping below changes: the stamp carries the version, so
// every persisted cursor invalidates and a full read re-derives history that
// was parsed under the old rules.
const ROW_BUILDER_VERSION=2;

// Fixed column order shared with the Rust fast reader
// (components/cmc-gateway/src/zcode.rs): compact rows are
// [rowid, ...ZCODE_FIELDS] positional arrays.
const ZCODE_FIELDS=['id','logical_request_id','attempt_index','provider_id','variant','turn_id','status','completed_at','duration_ms','time_to_first_token_ms','first_token_at','finish_reason','error_code','error_type','cancelled_by_user','query_source','input_tokens','output_tokens','reasoning_tokens','cache_creation_input_tokens','cache_read_input_tokens','session_id','started_at','model_id'];

// Single row conversion for both readers. Returns null for rows the
// native reader drops: unparseable start time, or before `sinceMs`.
function toUsageRow(item,sinceMs){
 const time=timestamp(item.started_at);if(!Number.isFinite(time)||(sinceMs!=null&&time<sinceMs))return null;
 const end=timestamp(item.completed_at),first=timestamp(item.first_token_at);
 const nativeStatus=String(item.status||'').toLowerCase(),cancelled=!!item.cancelled_by_user||nativeStatus==='cancelled';
 const complete=['success','completed','succeeded','ok'].includes(nativeStatus);
 // Successful native rows can retain the error of an earlier internal retry.
 // The final status wins, otherwise recovered requests appear as failures.
 const failed=!complete&&(!!item.error_code||!!item.error_type||['failed','error'].includes(nativeStatus));
 return {
  // Preserve the pre-integration identity so refreshing cannot duplicate retained history.
  usageId:JSON.stringify([item.usage_id,item.session_id,item.started_at]),
  nativeRequestId:item.id||null,logicalRequestId:item.logical_request_id||null,attempt:measured(item.attempt_index),
  time,model:item.model_id,sessionId:item.session_id,turnId:item.turn_id,provider:item.provider_id,effort:item.variant,
  input:count(item.input_tokens),output:count(item.output_tokens),reasoning:count(item.reasoning_tokens),
  cacheRead:count(item.cache_read_input_tokens),cacheWrite:count(item.cache_creation_input_tokens),requests:1,
  durationMs:measured(item.duration_ms)??(Number.isFinite(end)&&end>=time?end-time:null),
  // ZCode records first token, which can be reasoning; do not call it first visible text.
  firstOutputMs:measured(item.time_to_first_token_ms)??(Number.isFinite(first)&&first>=time?first-time:null),
  status:cancelled?499:failed?500:complete?200:null,
  errorCode:complete?null:item.error_code||item.error_type||(cancelled?'cancelled':failed?'request_failed':null),
  nativeStatus:item.status||null,finishReason:item.finish_reason||null,
 };
}

function fileStamp(file){
 // Identity only: ino + birth time stay stable across ordinary writes (append,
 // status update, checkpoint) but change when the database file is replaced.
 // Size/mtime would invalidate the cursor on every refresh; on filesystems
 // without a real birth time the cursor simply degrades to full reads.
 try{const stat=fs.statSync(file,{bigint:true});return JSON.stringify([String(stat.ino),String(stat.birthtimeNs),ROW_BUILDER_VERSION]);}
 catch{return null;}
}

/**
 * Native model_usage is one row per attempt, including failed and cancelled
 * requests. Pass a previously returned `cursor` to read only rows appended
 * since (plus the recent window above): a 46k-row table drops from a full
 * ~660ms scan to a few ms when nothing changed. `full` reports which path ran;
 * a replaced or truncated table (count/max-rowid regress) forces the full one.
 */
export function readZcodeUsage(home,{environment=process.env,cursor,recentWindowMs=RECENT_WINDOW_MS,sinceMs=null}={}){
 const file=path.join(environment.ZCODE_STORAGE_DIR||path.join(environment.ZCODE_DATA_BASE_DIR||home,'.zcode','cli'),'db','db.sqlite');
 if(!fs.existsSync(file))return {rows:[],coverage:{kind:'tokens',available:false,reasoningIncludedInOutput:true},cursor:undefined,full:true};
 const db=new DatabaseSync(file,{readOnly:true});
 try{
  db.exec('PRAGMA busy_timeout=250');
  const columns=new Set(db.prepare('PRAGMA table_info(model_usage)').all().map(column=>column.name));
  if(!columns.has('started_at')||!columns.has('model_id'))throw Error('ZCode model_usage 表缺少必要字段');
  const selected=ZCODE_FIELDS.map(field=>columns.has(field)?field:`NULL AS ${field}`);
  const head=db.prepare('SELECT COUNT(*) AS c,MAX(rowid) AS m FROM model_usage').get();
  const stamp=fileStamp(file);
  // Append-only tables: count must grow together with max rowid, or stay put
  // together. Any other combination means rows were deleted and/or their ids
  // reused under an identical head — only a full read can reconcile that.
  // A cursor older than the recent window (long downtime) must also go full so
  // rows completed while the console was off are still picked up.
  const incremental=!!(cursor&&stamp===cursor.stamp&&cursor.lastRowid>0&&cursor.scannedAt!==undefined
    &&Date.now()-cursor.scannedAt<=recentWindowMs
    &&((head.c>cursor.count&&head.m>cursor.lastRowid)||(head.c===cursor.count&&head.m===cursor.lastRowid)));
  const rows=[],seen=new Set();
  const where=incremental?'rowid>? OR started_at>=? OR completed_at>=?':(sinceMs!=null?'started_at>=?':'1');
  const args=incremental?[cursor.lastRowid,Date.now()-recentWindowMs,Date.now()-recentWindowMs]:(sinceMs!=null?[sinceMs]:[]);
  for(const item of db.prepare(`SELECT rowid AS usage_id,${selected.join(',')} FROM model_usage WHERE ${where}`).iterate(...args)){
   if(incremental&&seen.has(item.usage_id))continue;
   const mapped=toUsageRow(item,sinceMs);if(!mapped)continue;
   if(incremental)seen.add(item.usage_id);
   rows.push(mapped);
  }
  const next=stamp?{stamp,lastRowid:Math.max(Number(head.m)||0,cursor?.lastRowid||0),count:Number(head.c)||0,scannedAt:Date.now()}:undefined;
  return {rows,coverage:{kind:'tokens',available:true,reasoningIncludedInOutput:true},cursor:next,full:!incremental};
 }finally{db.close();}
}

/**
 * Fast path: the Rust `zcode` reader applies the native WHERE filter
 * (incremental delta / time window / full) inside one read-only
 * transaction and returns compact positional rows. Conversion happens
 * once, via `toUsageRow` above — the same code the synchronous reader
 * uses, so there is no second scan and no duplicated mapping. Any
 * missing/invalid Rust result (no reader, IPC budget exceeded,
 * malformed page) falls back to the synchronous reader untouched.
 */
export async function readZcodeUsageFast(home,options={},rustRead){
 const opts=options??{};
 if(typeof rustRead!=='function')return readZcodeUsage(home,opts);
 const {environment=process.env,cursor,recentWindowMs=RECENT_WINDOW_MS,sinceMs=null}=opts;
 const file=path.join(environment.ZCODE_STORAGE_DIR||path.join(environment.ZCODE_DATA_BASE_DIR||home,'.zcode','cli'),'db','db.sqlite');
 if(!fs.existsSync(file))return {rows:[],coverage:{kind:'tokens',available:false,reasoningIncludedInOutput:true},cursor:undefined,full:true};
 const stamp=fileStamp(file);
 const rows=[],item={};
 const accept=chunk=>{
  for(const compact of chunk){
   if(!Array.isArray(compact)||compact.length!==ZCODE_FIELDS.length+1)throw Error('ZCode 计量列不完整');
   item.usage_id=compact[0];
   for(let index=0;index<ZCODE_FIELDS.length;index++)item[ZCODE_FIELDS[index]]=compact[index+1];
   const mapped=toUsageRow(item,sinceMs);
   if(mapped)rows.push(mapped);
  }
 };
 let page;
 try{
  page=await rustRead('zcode',{file,stamp,cursor,recentWindowMs,sinceMs,nowMs:Date.now()},accept);
 }catch{return readZcodeUsage(home,opts);}
 // No chunk is published until the reader commits the complete snapshot.
 const next=page?.cursor;
 if(typeof page?.full!=='boolean'||!page.coverage?.available||
    (stamp!=null&&(next?.stamp!==stamp||!Number.isSafeInteger(next.count)||!Number.isSafeInteger(next.lastRowid)||!Number.isFinite(next.scannedAt)))){
  return readZcodeUsage(home,opts);
 }
 return {rows,coverage:page.coverage,cursor:next??undefined,full:page.full};
}
