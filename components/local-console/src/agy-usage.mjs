import {usageModelKey} from './harness-usage.mjs';
import {createHash} from 'node:crypto';
import {localHour} from './usage-dates.mjs';
import {readRetentionDays,retentionCutoff} from './request-retention.mjs';

import fs from 'node:fs';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';import {generationUsage,stepTime} from './agy-protobuf.mjs';import {calendarRange} from './analytics-core.mjs';
import {GEMINI_PRICE_SOURCE,GEMINI_PRICE_SCHEDULES,PRICE_DATE,matchRateByModelId,pricingVersion,resolveScheduledRate} from './token-pricing.mjs';
const BASE_AGY_RATES={'gemini-3.5-flash':{input:1.5,cached:.15,output:9},'gemini-3.6-flash':{input:.75,cached:.075,output:3.75},'gemini-3.1-pro':{input:2,cached:.2,output:12,long:{input:4,cached:.4,output:18}},'claude-opus-4-6':{input:5,cached:.5,output:25,write:6.25},'claude-sonnet-4-6':{input:3,cached:.3,output:15,write:3.75},'claude-sonnet-4-5':{input:3,cached:.3,output:15,write:3.75}};
export function agyRates(at=Date.now()){
  const scheduled={};
  for(const [model,schedule] of Object.entries(GEMINI_PRICE_SCHEDULES)){
    const {input,cached,output}=resolveScheduledRate(schedule,at);
    scheduled[model]={input,cached,output};
  }
  return {...scheduled,...BASE_AGY_RATES};
}
export const AGY_RATES=agyRates();
export function agyPrice(r,at=Date.now()){
  if(!r)return null;
  return agyPriceWithRate(r,agyRateFor(r.model,r.displayModel,agyRates(at)));
}
function agyRateFor(model,display,rates){
  const rawModel=String(model||'').trim(),rawDisplay=String(display||'').trim();
  if(/\borchestrator\b/i.test(rawModel)||/\borchestrator\b/i.test(rawDisplay))return null;
  let matched=matchRateByModelId(rates,rawModel)||matchRateByModelId(rates,rawDisplay);
  if(!matched){
    const stripped=rawModel.split('::').at(-1);
    if(/gemini.?3\.1.?pro/i.test(rawDisplay)||/^gemini-3\.1-pro/i.test(stripped))matched={model:'gemini-3.1-pro',rate:rates['gemini-3.1-pro']};
    else if(/Gemini\s+3\.[568]\s+Flash/i.test(rawDisplay)){
      const version=rawDisplay.match(/Gemini\s+(3\.[568])\s+Flash/i)[1];
      const key=`gemini-${version}-flash`;
      matched={model:key,rate:rates[key]};
    }
  }
  return matched;
}
function agyPriceWithRate(r,matched,large){
  if(!matched?.rate)return null;
  const input=Number(r.input),output=Number(r.output),cached=Number(r.cached??0),cacheWrite=Number(r.cacheWrite??0);
  if(!Number.isFinite(input)||input<0||!Number.isFinite(output)||output<0||!Number.isFinite(cached)||cached<0||!Number.isFinite(cacheWrite)||cacheWrite<0)return null;
  let rate=matched.rate;
  const long=!!rate.long&&(large??(input+cached+cacheWrite>200000));
  if(long)rate=rate.long;
  const writeUnknown=cacheWrite>0&&!rate.write;
  return {usd:(input*rate.input+cached*rate.cached+output*rate.output+cacheWrite*(rate.write||0))/1e6,partial:writeUnknown,model:matched.model,long,writeAssumption:cacheWrite>0&&!!rate.write};
}
function open(file){
 const db=new DatabaseSync(file);
 db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA cache_size=-32768; CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,signature TEXT); CREATE TABLE IF NOT EXISTS usage(file TEXT,idx INTEGER,time REAL,data TEXT,PRIMARY KEY(file,idx)); CREATE INDEX IF NOT EXISTS usage_time ON usage(time); CREATE TABLE IF NOT EXISTS generation_rows(file TEXT,idx INTEGER,digest TEXT,PRIMARY KEY(file,idx));');
 db.exec(`CREATE INDEX IF NOT EXISTS usage_identity_page ON usage(('agy:'||json_extract(data,'$.model')||':'||COALESCE(NULLIF(json_extract(data,'$.messageId'),''),file||':'||idx)),time DESC,file DESC,idx DESC)`);
 db.exec(`CREATE TABLE IF NOT EXISTS agy_hourly(
   time INTEGER,model TEXT,displayModel TEXT,large INTEGER,writing INTEGER,
   input INTEGER,cached INTEGER,cacheWrite INTEGER,output INTEGER,reasoning INTEGER,requests INTEGER,duplicates INTEGER,
   PRIMARY KEY(time,model,displayModel,large,writing)) WITHOUT ROWID;
   CREATE TABLE IF NOT EXISTS agy_archived_files(file TEXT PRIMARY KEY,ranges TEXT) WITHOUT ROWID;
   CREATE TABLE IF NOT EXISTS agy_session_totals(file TEXT PRIMARY KEY COLLATE NOCASE,
    input INTEGER,cached INTEGER,output INTEGER,reasoning INTEGER,maxContext INTEGER) WITHOUT ROWID;
   CREATE TABLE IF NOT EXISTS agy_archived_ids(id BLOB PRIMARY KEY) WITHOUT ROWID;
   CREATE TABLE IF NOT EXISTS agy_mutations(rev INTEGER PRIMARY KEY AUTOINCREMENT,min_time REAL,max_time REAL);`);
 return db;
}
function messageKey(r){
 return createHash('sha256').update(JSON.stringify([r.model,r.messageId])).digest().subarray(0,16);
}
function rotateAgy(db,cutoff,touch=()=>{}){
 if(!db.prepare('SELECT 1 FROM usage WHERE time<? LIMIT 1').get(cutoff))return;
 const remember=db.prepare('INSERT OR IGNORE INTO agy_archived_ids VALUES(?)');
 const add=db.prepare(`INSERT INTO agy_hourly VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT DO UPDATE SET input=input+excluded.input,cached=cached+excluded.cached,cacheWrite=cacheWrite+excluded.cacheWrite,
  output=output+excluded.output,reasoning=reasoning+excluded.reasoning,requests=requests+excluded.requests,duplicates=duplicates+excluded.duplicates`);
 // Keep price thresholds per generation; a sum of short prompts is not a long prompt.
 const session=db.prepare(`INSERT INTO agy_session_totals VALUES(?,?,?,?,?,?)
  ON CONFLICT DO UPDATE SET input=input+excluded.input,cached=cached+excluded.cached,output=output+excluded.output,
  reasoning=reasoning+excluded.reasoning,maxContext=max(maxContext,excluded.maxContext)`);
 function archive(row){
  touch(row.time);
  const r=JSON.parse(row.data),count=r.messageId?remember.run(messageKey(r)).changes:1;
  const input=r.input||0,cached=r.cached||0,write=r.cacheWrite||0;
  if(count)session.run(row.file,input+cached+write,cached,r.output||0,r.reasoning||0,input+cached+write+(r.output||0));
  add.run(new Date(row.time).setMinutes(0,0,0),r.model||'',r.displayModel||'',Number(input+cached+write>200000),Number(write>0),
   count*input,count*cached,count*write,count*(r.output||0),count*(r.reasoning||0),count,1-count);
 }
 for(const row of db.prepare('SELECT file,time,data FROM usage WHERE time<? ORDER BY time,rowid').iterate(cutoff))archive(row);
 // A native mirror can straddle midnight. Drop its hot copy in the same commit.
 db.function('agy_message_key',data=>{
  const r=JSON.parse(data);
  return r.messageId?messageKey(r):null;
 });
 db.exec('CREATE TEMP TABLE IF NOT EXISTS agy_mirrors(id INTEGER PRIMARY KEY); DELETE FROM agy_mirrors');
 db.prepare('INSERT INTO agy_mirrors SELECT rowid FROM usage WHERE time>=? AND agy_message_key(data) IN agy_archived_ids').run(cutoff);
 for(const row of db.prepare('SELECT file,time,data FROM usage WHERE rowid IN agy_mirrors').iterate())archive(row);
 // Coalesce only consumed indices, leaving every gap available for a later retry.
 const saved=db.prepare('SELECT ranges FROM agy_archived_files WHERE file=?');
 const save=db.prepare('INSERT OR REPLACE INTO agy_archived_files VALUES(?,?)');
 const drop=db.prepare('DELETE FROM generation_rows WHERE file=? AND idx=?');
 let file,ranges;
 function flush(){
  const merged=[];
  for(const range of ranges.sort((a,b)=>a[0]-b[0])){
   const last=merged.at(-1);
   if(last&&range[0]<=last[1]+1)last[1]=Math.max(last[1],range[1]);
   else merged.push(range);
  }
  save.run(file,JSON.stringify(merged));
 }
 for(const row of db.prepare('SELECT file,idx FROM usage WHERE time<? OR rowid IN agy_mirrors ORDER BY file,idx').iterate(cutoff)){
  if(file!==row.file){
   if(ranges)flush();
   file=row.file;ranges=JSON.parse(saved.get(file)?.ranges||'[]');
  }
  ranges.push([row.idx,row.idx]);
  drop.run(file,row.idx);
 }
 if(ranges)flush();
 db.prepare('DELETE FROM usage WHERE time<? OR rowid IN agy_mirrors').run(cutoff);
}
export function indexAgy(file,roots){
 const db=open(file);let scanned=0,errors=0,skipped=0,decoded=0,unchanged=0,changed=0;
 try{
  const stored=db.prepare('SELECT signature FROM files WHERE path=?'),putFile=db.prepare('INSERT OR REPLACE INTO files VALUES(?,?)');
  const put=db.prepare('INSERT INTO usage VALUES(?,?,?,?) ON CONFLICT(file,idx) DO UPDATE SET time=excluded.time,data=excluded.data WHERE usage.time IS NOT excluded.time OR usage.data IS NOT excluded.data');
  const putDigest=db.prepare('INSERT OR REPLACE INTO generation_rows VALUES(?,?,?)'),drop=db.prepare('DELETE FROM usage WHERE file=? AND idx=?'),dropDigest=db.prepare('DELETE FROM generation_rows WHERE file=? AND idx=?');
  const cutoff=retentionCutoff(readRetentionDays(path.dirname(path.dirname(file))));
  const archived=db.prepare('SELECT ranges FROM agy_archived_files WHERE file=?');
  const known=db.prepare('SELECT 1 FROM agy_archived_ids WHERE id=?');
  const usageTime=db.prepare('SELECT time FROM usage WHERE file=? AND idx=?');
  // Mutations record the time span of every committed usage change so readers
  // can keep their cached summaries when a commit touched another range.
  let mutationMin=Infinity,mutationMax=-Infinity;
  const touch=time=>{const value=Number(time);if(!Number.isFinite(value))return;if(value<mutationMin)mutationMin=value;if(value>mutationMax)mutationMax=value;};
  db.exec('BEGIN IMMEDIATE');
  rotateAgy(db,cutoff,touch);
  for(const root of roots){
   if(!fs.existsSync(root))continue;
   for(const name of fs.readdirSync(root)){
    if(!name.endsWith('.db'))continue;
    const target=path.join(root,name);let source,saving=false;
    try{
     const st=fs.statSync(target,{bigint:true}),wal=(()=>{try{return fs.statSync(target+'-wal',{bigint:true});}catch(e){if(e.code==='ENOENT')return null;throw e;}})();
     const signature=['v4',st.ino,st.size,st.mtimeNs,st.ctimeNs,wal?.size,wal?.mtimeNs,wal?.ctimeNs].join(':');
     if(stored.get(target)?.signature===signature)continue;
     source=new DatabaseSync(target,{readOnly:true});source.exec('PRAGMA busy_timeout=100; BEGIN');db.exec('SAVEPOINT conversation');saving=true;
     const previous=new Map(db.prepare('SELECT idx,digest FROM generation_rows WHERE file=?').all(target).map(row=>[row.idx,row.digest]));
     const missing=new Set([...previous.keys(),...db.prepare('SELECT idx FROM usage WHERE file=?').all(target).map(row=>row.idx)]);
     const ranges=JSON.parse(archived.get(target)?.ranges||'[]');
     let pending=false,range=0;
     // Only changed conversations are read. Row digests also catch same-size
     // corrections to older records; unchanged generations are never decoded again.
     for(const row of source.prepare('SELECT idx,data FROM gen_metadata WHERE idx>? AND length(data)<=16777216 ORDER BY idx').iterate(ranges[0]?.[0]===0?ranges[0][1]:-1)){
      while(range<ranges.length&&ranges[range][1]<row.idx)range++;
      if(range<ranges.length&&ranges[range][0]<=row.idx)continue;
      missing.delete(row.idx);
      const digest=createHash('sha256').update(row.data).digest('base64');
      if(previous.get(row.idx)===digest){unchanged++;continue;}
      decoded++;
      try{
       const value=generationUsage(row.data);
       if(value&&!value.time){for(const idx of value.indices){const step=source.prepare('SELECT metadata FROM steps WHERE idx=?').get(idx);if(step?.metadata){value.time=stepTime(step.metadata);if(value.time)break;}}}
       if(value&&!(value.time>0)){skipped++;pending=true;continue;}
       const mirror=value?.messageId&&known.get(messageKey(value));
       const oldTime=usageTime.get(target,row.idx)?.time;
       let moved;
       if(value&&!mirror){moved=put.run(target,row.idx,value.time,JSON.stringify(value)).changes;if(moved){touch(value.time);if(oldTime!=null)touch(oldTime);}}
       else {moved=drop.run(target,row.idx).changes;if(moved&&oldTime!=null)touch(oldTime);}
       changed+=moved;
       putDigest.run(target,row.idx,digest);
      }catch{skipped++;pending=true;}
     }
     for(const idx of missing){
      const oldTime=usageTime.get(target,idx)?.time;
      const moved=drop.run(target,idx).changes;
      if(moved){changed+=moved;if(oldTime!=null)touch(oldTime);}
      dropDigest.run(target,idx);
     }
     putFile.run(target,pending?'pending:'+signature:signature);db.exec('RELEASE conversation');saving=false;scanned++;
    }catch{if(saving)db.exec('ROLLBACK TO conversation; RELEASE conversation');errors++;}
    finally{source?.close();}
   }
  }
  rotateAgy(db,cutoff,touch);
  if(mutationMin<=mutationMax)db.prepare('INSERT INTO agy_mutations(min_time,max_time) VALUES(?,?)').run(mutationMin,mutationMax);
  db.exec('COMMIT');return {scanned,errors,skipped,decoded,unchanged,changed};
 }finally{db.close();}
}
export class AgyUsage{constructor(dir,{roots,now=()=>Date.now()}={}){fs.mkdirSync(dir,{recursive:true});this.file=path.join(dir,'agy-usage.sqlite');this.db=open(this.file);this.roots=roots||['antigravity-cli','antigravity'].map(n=>path.join(process.env.USERPROFILE||'', '.gemini',n,'conversations'));this.now=now;this.summaryCache=new Map();this.last=0;this.progress={running:false};}refresh(){if(this.worker||Date.now()-this.last<60000)return;this.last=Date.now();this.progress={running:true};this.worker=new Worker(new URL(import.meta.url),{workerData:{file:this.file,roots:this.roots},resourceLimits:{maxOldGenerationSizeMb:96}});this.worker.on('message',m=>this.progress={...m,running:false,at:Date.now()});this.worker.on('error',()=>this.progress={running:false,error:'AGY 用量索引失败，请稍后重试'});this.worker.on('exit',()=>{this.worker=null;this.progress.running=false;});}summary(range='week',bounds={}){this.refresh();return this.readSummary(range,bounds);}
readSummary(range='week',bounds={},at=this.now()){
 this.summaryCache??=new Map();
 const {since,until}=calendarRange(range,at,bounds);
 const key=JSON.stringify([range,bounds,new Date(at).setHours(0,0,0,0),pricingVersion(at)]);
 const version=this.db.prepare('PRAGMA data_version').get().data_version;
 const hit=this.summaryCache.get(key);
 const revision=()=>this.db.prepare('SELECT COALESCE(MAX(rev),0) v FROM agy_mutations').get().v;
 if(hit&&this.now()-hit.at<300000){
  if(hit.version===version)return {...hit.result,progress:this.progress};
  const rev=revision();
  if(hit.rev===rev){hit.version=version;return {...hit.result,progress:this.progress};}
  const changed=this.db.prepare('SELECT min_time,max_time FROM agy_mutations WHERE rev>?').all(hit.rev);
  if(!changed.some(row=>row.max_time>=since&&row.min_time<=until)){
   hit.version=version;hit.rev=rev;
   return {...hit.result,progress:this.progress};
  }
 }
 const baseRev=revision();
 const groups=new Map(),daily=new Map(),seen=new Set(),models=new Map(),hours=new Map();
 const rates=agyRates(at);
 let duplicates=0;
 const add=(r,rowRequests,rowDuplicates,rowLarge)=>{
  duplicates+=rowDuplicates;
  if(!rowRequests)return;
  // Length-prefixed keys avoid per-row JSON.stringify allocation while
  // staying collision-free for arbitrary model/messageId strings.
  if(r.messageId){
   const id=(r.model||'').length+':'+r.model+r.messageId;
   if(seen.has(id)){duplicates++;return;}
   seen.add(id);
  }
  const modelKey=(r.model||'').length+':'+r.model+r.displayModel;
  let model=models.get(modelKey);
  if(!model){
   model={label:usageModelKey(r.displayModel||r.model),rate:agyRateFor(r.model,r.displayModel,rates)};
   models.set(modelKey,model);
  }
  const label=model.label,hourBucket=Math.floor((r.time-new Date(r.time).getTimezoneOffset()*60000)/3600000);
  let hour=hours.get(hourBucket);
  if(hour===undefined){hour=localHour(r.time);hours.set(hourBucket,hour);}
  const dayKey=hour+'\0'+label;
  const day=daily.get(dayKey)||{date:hour.slice(0,-3),hour,model:label,input:0,cached:0,cacheWrite:0,output:0,reasoning:0,requests:0};
  const group=groups.get(label)||{model:label,input:0,cached:0,cacheWrite:0,output:0,reasoning:0,requests:0,usd:0,unpriced:0,partial:0,long:0,writeAssumptions:0};
  const input=Number(r.input)||0,rowCached=Number(r.cached)||0,cacheWrite=Number(r.cacheWrite)||0,output=Number(r.output)||0,reasoning=Number(r.reasoning)||0;
  day.input+=input;day.cached+=rowCached;day.cacheWrite+=cacheWrite;day.output+=output;day.reasoning+=reasoning;
  group.input+=input;group.cached+=rowCached;group.cacheWrite+=cacheWrite;group.output+=output;group.reasoning+=reasoning;
  day.requests+=rowRequests;group.requests+=rowRequests;
  const price=agyPriceWithRate(r,model.rate,rowLarge===null?undefined:!!rowLarge);
  if(price){group.usd+=price.usd;group.partial+=Number(price.partial)*rowRequests;group.long+=Number(price.long)*rowRequests;group.writeAssumptions+=Number(price.writeAssumption)*rowRequests;}
  else group.unpriced+=rowRequests;
  daily.set(dayKey,day);groups.set(label,group);
 };
 // Read archived rows as columns (no JSON round trip) and live rows from their
 // stored payload, in the archive-to-live order the previous UNION kept.
 // Both reads share one transaction snapshot so rotation cannot move a row
 // between them and count it twice or drop it.
 this.db.exec('BEGIN');
 try{
  for(const row of this.db.prepare(`SELECT time,model,displayModel,input,cached,cacheWrite,output,reasoning,requests,duplicates,large FROM agy_hourly WHERE time>=? AND time<=?`).iterate(since,until))add(row,row.requests,row.duplicates,row.large);
  for(const row of this.db.prepare(`SELECT data FROM usage WHERE time>=? AND time<=?`).iterate(since,until))add(JSON.parse(row.data),1,0,null);
  this.db.exec('COMMIT');
 }catch(error){try{this.db.exec('ROLLBACK');}catch{}throw error;}
 const rows=[...groups.values()],totals={input:0,cached:0,cacheWrite:0,output:0,reasoning:0,requests:0,usd:0,unpriced:0,partial:0};
 for(const row of rows)for(const field of Object.keys(totals))totals[field]+=row[field];
 const result={range,since,until,totals,modelSeries:[...daily.values()],groups:rows.sort((a,b)=>b.input+b.cached+b.output-a.input-a.cached-a.output),duplicates,progress:this.progress,rates,date:PRICE_DATE,sources:[GEMINI_PRICE_SOURCE,'https://platform.claude.com/docs/en/about-claude/pricing']};
 this.summaryCache.delete(key);this.summaryCache.set(key,{at:this.now(),result,version,rev:baseRev});
 if(this.summaryCache.size>12)this.summaryCache.delete(this.summaryCache.keys().next().value);
 return result;
}
close(){this.worker?.terminate();this.db.close();}}
if(!isMainThread&&workerData?.roots)parentPort.postMessage(indexAgy(workerData.file,workerData.roots));
