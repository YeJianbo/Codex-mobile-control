import {usageModelKey} from './harness-usage.mjs';
import {createHash} from 'node:crypto';
import {localHour} from './usage-dates.mjs';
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
function agyPriceWithRate(r,matched){
  if(!matched?.rate)return null;
  const input=Number(r.input),output=Number(r.output),cached=Number(r.cached??0),cacheWrite=Number(r.cacheWrite??0);
  if(!Number.isFinite(input)||input<0||!Number.isFinite(output)||output<0||!Number.isFinite(cached)||cached<0||!Number.isFinite(cacheWrite)||cacheWrite<0)return null;
  let rate=matched.rate;
  const long=!!rate.long&&input+cached+cacheWrite>200000;
  if(long)rate=rate.long;
  const writeUnknown=cacheWrite>0&&!rate.write;
  return {usd:(input*rate.input+cached*rate.cached+output*rate.output+cacheWrite*(rate.write||0))/1e6,partial:writeUnknown,model:matched.model,long,writeAssumption:cacheWrite>0&&!!rate.write};
}
function open(file){
 const db=new DatabaseSync(file);
 db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,signature TEXT); CREATE TABLE IF NOT EXISTS usage(file TEXT,idx INTEGER,time REAL,data TEXT,PRIMARY KEY(file,idx)); CREATE INDEX IF NOT EXISTS usage_time ON usage(time); CREATE TABLE IF NOT EXISTS generation_rows(file TEXT,idx INTEGER,digest TEXT,PRIMARY KEY(file,idx));');
 db.exec(`CREATE INDEX IF NOT EXISTS usage_identity_page ON usage(('agy:'||json_extract(data,'$.model')||':'||COALESCE(NULLIF(json_extract(data,'$.messageId'),''),file||':'||idx)),time DESC,file DESC,idx DESC)`);
 return db;
}
export function indexAgy(file,roots){
 const db=open(file);let scanned=0,errors=0,skipped=0,decoded=0,unchanged=0,changed=0;
 try{
  const stored=db.prepare('SELECT signature FROM files WHERE path=?'),putFile=db.prepare('INSERT OR REPLACE INTO files VALUES(?,?)');
  const put=db.prepare('INSERT INTO usage VALUES(?,?,?,?) ON CONFLICT(file,idx) DO UPDATE SET time=excluded.time,data=excluded.data WHERE usage.time IS NOT excluded.time OR usage.data IS NOT excluded.data');
  const putDigest=db.prepare('INSERT OR REPLACE INTO generation_rows VALUES(?,?,?)'),drop=db.prepare('DELETE FROM usage WHERE file=? AND idx=?'),dropDigest=db.prepare('DELETE FROM generation_rows WHERE file=? AND idx=?');
  db.exec('BEGIN');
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
     let pending=false;
     // Only changed conversations are read. Row digests also catch same-size
     // corrections to older records; unchanged generations are never decoded again.
     for(const row of source.prepare('SELECT idx,data FROM gen_metadata WHERE length(data)<=16777216').iterate()){
      missing.delete(row.idx);
      const digest=createHash('sha256').update(row.data).digest('base64');
      if(previous.get(row.idx)===digest){unchanged++;continue;}
      decoded++;
      try{
       const value=generationUsage(row.data);
       if(value&&!value.time){for(const idx of value.indices){const step=source.prepare('SELECT metadata FROM steps WHERE idx=?').get(idx);if(step?.metadata){value.time=stepTime(step.metadata);if(value.time)break;}}}
       if(value&&!(value.time>0)){skipped++;pending=true;continue;}
       changed+=value?put.run(target,row.idx,value.time,JSON.stringify(value)).changes:drop.run(target,row.idx).changes;
       putDigest.run(target,row.idx,digest);
      }catch{skipped++;pending=true;}
     }
     for(const idx of missing){changed+=drop.run(target,idx).changes;dropDigest.run(target,idx);}
     putFile.run(target,pending?'pending:'+signature:signature);db.exec('RELEASE conversation');saving=false;scanned++;
    }catch{if(saving)db.exec('ROLLBACK TO conversation; RELEASE conversation');errors++;}
    finally{source?.close();}
   }
  }
  db.exec('COMMIT');return {scanned,errors,skipped,decoded,unchanged,changed};
 }finally{db.close();}
}
export class AgyUsage{constructor(dir,{roots,now=()=>Date.now()}={}){fs.mkdirSync(dir,{recursive:true});this.file=path.join(dir,'agy-usage.sqlite');this.db=open(this.file);this.roots=roots||['antigravity-cli','antigravity'].map(n=>path.join(process.env.USERPROFILE||'', '.gemini',n,'conversations'));this.now=now;this.summaryCache=new Map();this.last=0;this.progress={running:false};}refresh(){if(this.worker||Date.now()-this.last<60000)return;this.last=Date.now();this.progress={running:true};this.worker=new Worker(new URL(import.meta.url),{workerData:{file:this.file,roots:this.roots},resourceLimits:{maxOldGenerationSizeMb:96}});this.worker.on('message',m=>this.progress={...m,running:false,at:Date.now()});this.worker.on('error',()=>this.progress={running:false,error:'AGY 用量索引失败，请稍后重试'});this.worker.on('exit',()=>{this.worker=null;this.progress.running=false;});}summary(range='week',bounds={}){this.refresh();return this.readSummary(range,bounds);}
readSummary(range='week',bounds={},at=this.now()){
 this.summaryCache??=new Map();
 const version=this.db.prepare('PRAGMA data_version').get().data_version;
 const key=JSON.stringify([range,bounds,version,new Date(at).setHours(0,0,0,0),pricingVersion(at)]),cached=this.summaryCache.get(key);
 if(cached&&this.now()-cached.at<300000)return {...cached.result,progress:this.progress};
 const {since,until}=calendarRange(range,at,bounds),groups=new Map(),daily=new Map(),seen=new Set(),models=new Map();
 const rates=agyRates(at),fields=['input','cached','cacheWrite','output','reasoning'];
 let duplicates=0;
 for(const row of this.db.prepare('SELECT data FROM usage WHERE time>=? AND time<=?').iterate(since,until)){
  const r=JSON.parse(row.data),id=r.messageId?JSON.stringify([r.model,r.messageId]):null;
  if(id&&seen.has(id)){duplicates++;continue;}
  if(id)seen.add(id);
  const modelKey=JSON.stringify([r.model,r.displayModel]);
  let model=models.get(modelKey);
  if(!model){
   model={label:usageModelKey(r.displayModel||r.model),rate:agyRateFor(r.model,r.displayModel,rates)};
   models.set(modelKey,model);
  }
  const label=model.label,hour=localHour(r.time),dayKey=JSON.stringify([hour,label]);
  const day=daily.get(dayKey)||{date:hour.slice(0,-3),hour,model:label,input:0,cached:0,cacheWrite:0,output:0,reasoning:0,requests:0};
  const group=groups.get(label)||{model:label,input:0,cached:0,cacheWrite:0,output:0,reasoning:0,requests:0,usd:0,unpriced:0,partial:0,long:0,writeAssumptions:0};
  for(const field of fields){const value=Number(r[field])||0;day[field]+=value;group[field]+=value;}
  day.requests++;group.requests++;
  const price=agyPriceWithRate(r,model.rate);
  if(price){group.usd+=price.usd;group.partial+=Number(price.partial);group.long+=Number(price.long);group.writeAssumptions+=Number(price.writeAssumption);}
  else group.unpriced++;
  daily.set(dayKey,day);groups.set(label,group);
 }
 const rows=[...groups.values()],totals={input:0,cached:0,cacheWrite:0,output:0,reasoning:0,requests:0,usd:0,unpriced:0,partial:0};
 for(const row of rows)for(const field of Object.keys(totals))totals[field]+=row[field];
 const result={range,since,until,totals,modelSeries:[...daily.values()],groups:rows.sort((a,b)=>b.input+b.cached+b.output-a.input-a.cached-a.output),duplicates,progress:this.progress,rates,date:PRICE_DATE,sources:[GEMINI_PRICE_SOURCE,'https://platform.claude.com/docs/en/about-claude/pricing']};
 this.summaryCache.set(key,{at:this.now(),result});
 if(this.summaryCache.size>12)this.summaryCache.delete(this.summaryCache.keys().next().value);
 return result;
}
close(){this.worker?.terminate();this.db.close();}}
if(!isMainThread&&workerData?.roots)parentPort.postMessage(indexAgy(workerData.file,workerData.roots));
