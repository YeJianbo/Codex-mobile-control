import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {constants,createZstdDecompress} from 'node:zlib';

export function usageModelKey(value){
  let key=String(value??'').split('::').at(-1).split('/').at(-1).trim().toLowerCase();
  if(/^gemini(?:[-\s]|$)/.test(key))key=key.replace(/\s*\((?:minimal|low|medium|high|xhigh|max|ultra|off|none|disabled)\)\s*$/,'').replace(/[-_\s](?:minimal|low|medium|high|xhigh|max|ultra|off|none|disabled)$/,'').replace(/\s+/g,'-');
  return key;
}

export const HARNESS_PRICE_DATE='2026-10-13';
export const DEEPSEEK_PRICE_SOURCE='https://api-docs.deepseek.com/quick_start/pricing/';
export const QWEN_PRICE_SOURCE='https://www.qwencloud.com/models/qwen3.8-flash';
export const GLM_PRICE_SOURCE='https://docs.z.ai/guides/overview/pricing';
export const GLM_PRICE_DATE='2026-10-24';
const glmRates={'glm-5.3':{input:1.4,cached:.26,output:4.4},'glm-5.3-flash':{input:.15,cached:.03,output:.5},'glm-5.3-flashx':{input:.37,cached:.075,output:1.25}};
// USD / million tokens. Cache reads are part of input, not additional input.
export function glmQuote(row){
  const model=String(row.model||'').split('::').at(-1).split('/').at(-1).toLowerCase(),rate=glmRates[model];
  if(!rate||row.partialUsage||![row.input,row.cacheRead??0,row.output].every(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0)||(row.cacheRead??0)>row.input)return null;
  return {usd:((row.input-(row.cacheRead??0))*rate.input+(row.cacheRead??0)*rate.cached+row.output*rate.output)/1e6,basis:'official_reference',date:GLM_PRICE_DATE,priceModel:model};
}
const holidaySource='https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html';
const holidays2026=[['01-01','01-03'],['02-15','02-23'],['04-04','04-06'],['05-01','05-05'],['06-19','06-21'],['09-25','09-27'],['10-01','10-07']];
const validCount=value=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const count=value=>validCount(value)?value:0;
const amount=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const time=value=>{const n=typeof value==='string'?Date.parse(value):Number(value);return Number.isFinite(n)&&n>0?(n<1e11?n*1000:n):null;};
const text=value=>typeof value==='string'?value.replace(/[\u0000-\u001f]/g,'').slice(0,256):'';
const endpoint=value=>{try{const url=new URL(value);return url.protocol+'//'+url.host+url.pathname.replace(/\/+$/,'');}catch{return '';}};

export function deepseekQuote(row){
  const model=String(row.model||'').split('::').at(-1).split('/').at(-1).toLowerCase().replace(/-\d{4,8}$/,'');
  const flash=['deepseek-flash','deepseek-v4.1-flash','deepseek-v4-flash','deepseek-v4-flash-vision-exp','ecnu-max'].includes(model);
  const pro=model==='deepseek-v4-pro';
  if((!flash&&!pro)||row.partialUsage||!Number.isFinite(row.time))return null;
  // The provider's schedule is UTC; Chinese holiday dates are local calendar dates.
  const d=new Date(row.time),chinaDate=new Date(row.time+8*3600000).toISOString().slice(0,10);
  if(!chinaDate.startsWith('2026-'))return null;
  const holiday=holidays2026.some(([from,to])=>chinaDate.slice(5)>=from&&chinaDate.slice(5)<=to);
  const hour=d.getUTCHours()+d.getUTCMinutes()/60;
  const peak=!holiday&&d.getUTCDay()>=1&&d.getUTCDay()<=5&&(hour>=1&&hour<4||hour>=6&&hour<10);
  const rate=flash?{input:.3,cached:.006,output:1.2}:{input:1.32,cached:.044,output:3.96};
  const multiplier=peak?1:.5;
  // 有的 harness 把 input 记成「未命中缓存」的 token，此时 cacheRead 会大于 input。
  const input=Math.max(0,Number(row.input)||0),cacheRead=Math.max(0,Number(row.cacheRead)||0),miss=cacheRead>input?input:input-cacheRead;
  return {usd:(miss*rate.input+cacheRead*rate.cached+row.output*rate.output)*multiplier/1e6,window:peak?'peak':'off_peak',basis:'official_reference',date:HARNESS_PRICE_DATE};
}

// ECNU bills credits, not dollars: peak is weekday 08:00–18:00 Beijing time at
// twice the off-peak rate and a cache hit costs one tenth of a miss. The school
// publishes these per model, so estimate in its own unit rather than borrowing
// another provider's dollar table.
export const ECNU_PRICE_SOURCE='https://developer.ecnu.edu.cn/vitepress/llm/limit.html';
const ecnuRates={'ecnu-max':{miss:300,hit:30,output:1200},'ecnu-plus':{miss:100,hit:10,output:400}};
export function ecnuPeak(time){
  const beijing=new Date(time+8*3600000);
  const day=beijing.getUTCDay(),hour=beijing.getUTCHours()+beijing.getUTCMinutes()/60;
  return day>=1&&day<=5&&!holidays2026.some(([from,to])=>beijing.toISOString().slice(5,10)>=from&&beijing.toISOString().slice(5,10)<=to)&&hour>=8&&hour<18;
}
export function ecnuQuote(row,source){
  const model=String(row.model||'').split('::').at(-1).split('/').at(-1).toLowerCase(),rate=ecnuRates[model];
  if(!rate||row.partialUsage||!Number.isFinite(row.time))return null;
  const input=Math.max(0,Number(row.input)||0),cached=Math.max(0,Number(row.cacheRead)||0)+Math.max(0,Number(row.cacheWrite)||0),output=Math.max(0,Number(row.output)||0);
  // Claude Code transcripts keep the uncached input next to the cache buckets
  // while every other harness (and the request records) already counted the
  // hits into `input`. A call whose hits exceed that number can only be the
  // first kind, whichever caller handed the row over.
  const total=source==='claude'||cached>input?input+cached:input;
  const hit=Math.min(total,cached);
  const peak=ecnuPeak(row.time);
  return {credits:((total-hit)*rate.miss+hit*rate.hit+output*rate.output)/1e6*(peak?2:1),window:peak?'peak':'off_peak',basis:'official_reference',date:HARNESS_PRICE_DATE,priceModel:model,currency:'credits',source:ECNU_PRICE_SOURCE};
}
// DeepSeek's own API is priced in USD with a 50% off-peak discount; kept apart
// from ECNU because the two providers use different units and peak windows.
export function deepseekReference(row){
  const quote=deepseekQuote(row);
  return quote?{...quote,currency:'USD',source:DEEPSEEK_PRICE_SOURCE}:null;
}
// LongCat (Meituan) publishes list prices too, and the -free variants are
// genuinely zero-cost rather than merely unpriced. Quoting them at 0 keeps
// "免费" distinguishable from "no price known".
export const LONGCAT_PRICE_SOURCE='https://models.dev/?provider=longcat';
const longcatRates={'longcat-2.5-free':{miss:0,hit:0,output:0},'longcat-2.5-preview-free':{miss:0,hit:0,output:0},'longcat-2.0-free':{miss:0,hit:0,output:0},
  'longcat-2.5-preview':{miss:.3,hit:.006,output:1.2},'longcat-2.0':{miss:.3,hit:.006,output:1.2}};
export function longcatQuote(row){
  const model=String(row.model||'').split('::').at(-1).split('/').at(-1).toLowerCase(),rate=longcatRates[model];
  if(!rate||row.partialUsage||![row.input,row.cacheRead??0,row.output].every(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0))return null;
  const input=Math.max(0,Number(row.input)||0),hit=Math.min(input,Math.max(0,Number(row.cacheRead)||0)),miss=input-hit,output=Math.max(0,Number(row.output)||0);
  const free=rate.miss===0&&rate.output===0;
  return {usd:(miss*rate.miss+hit*rate.hit+output*rate.output)/1e6,free,basis:'official_reference',date:HARNESS_PRICE_DATE,priceModel:model,currency:'USD',source:LONGCAT_PRICE_SOURCE};
}
// Muse (Meta) publishes list prices per family. The contributor variants are a
// discounted tier and the opencode "-free" mirrors are genuinely zero-cost, so
// quoting them at 0 keeps "免费" distinguishable from "no price known". Ember's
// over-200k-context tier is ignored: a request record carries no context size.
export const MUSE_PRICE_SOURCE='https://models.dev/?provider=meta';
const museRates={'muse-spark-1.1':{miss:1.25,hit:.15,output:4.25},'muse-spark-1.2':{miss:1.25,hit:.15,output:4.25},'muse-spark-1.3':{miss:1.25,hit:.15,output:4.25},
  'muse-spark-open':{miss:1.25,hit:.15,output:4.25},
  'muse-spark-1.2-contributor':{miss:.1,hit:.002,output:.2},'muse-spark-1.3-contributor':{miss:.1,hit:.002,output:.2},
  'muse-spark-1.2-contributor-free':{miss:0,hit:0,output:0},'muse-spark-1.3-contributor-free':{miss:0,hit:0,output:0},
  'muse-ember-1.0':{miss:.1,hit:.004,output:.5},'muse-wonder-1.0':{miss:4,hit:.2,output:20}};
export function museQuote(row){
  const model=String(row.model||'').split('::').at(-1).split('/').at(-1).toLowerCase(),rate=museRates[model];
  if(!rate||row.partialUsage||![row.input,row.cacheRead??0,row.output].every(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0))return null;
  const input=Math.max(0,Number(row.input)||0),hit=Math.min(input,Math.max(0,Number(row.cacheRead)||0)),miss=input-hit,output=Math.max(0,Number(row.output)||0);
  const free=rate.miss===0&&rate.output===0;
  return {usd:(miss*rate.miss+hit*rate.hit+output*rate.output)/1e6,free,basis:'official_reference',date:HARNESS_PRICE_DATE,priceModel:model,currency:'USD',source:MUSE_PRICE_SOURCE};
}
// Qwen-compatible floors remain as a fallback for ZCode aliases with no
// published ECNU rate.
function qwenQuote(row){
  const model=String(row.model||'').split('::').at(-1).split('/').at(-1).toLowerCase();
  if(!['qwen3.8-flash','qwen3.8-flash-next'].includes(model)||row.partialUsage||row.cacheRead+row.cacheWrite>row.input)return null;
  const usd=((row.input-row.cacheRead-row.cacheWrite)*.15+row.cacheRead*.016+row.cacheWrite*.2+row.output*.47)/1e6;
  return {usd,basis:'official_reference',date:HARNESS_PRICE_DATE,priceModel:'Qwen3.8-Flash-Next',currency:'USD',source:QWEN_PRICE_SOURCE};
}

function walk(root,depth=0){
  if(depth>8||!fs.existsSync(root))return [];
  return fs.readdirSync(root,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(path.join(root,entry.name),depth+1):entry.isFile()?[path.join(root,entry.name)]:[]);
}

export function readHermesUsage(home){
  const file=path.join(home,'state.db');
  if(!fs.existsSync(file))return {rows:[],coverage:{available:false,periodBasis:'session_last_seen'}};
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
    const columns=table=>new Set(db.prepare('PRAGMA table_info('+table+')').all().map(row=>row.name));
    const select=(table,fields)=>fields.map(field=>columns(table).has(field)?field:'NULL AS '+field).join(',');
    const fields=['model','billing_provider','billing_base_url','billing_mode','input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','reasoning_tokens','api_call_count','estimated_cost_usd','actual_cost_usd','cost_status','cost_source'];
    const items=tables.has('session_model_usage')?db.prepare('SELECT rowid AS native_id,session_id,first_seen,last_seen,'+select('session_model_usage',[...fields,'task'])+' FROM session_model_usage').all():[];
    const attributed=new Set(items.map(item=>item.session_id));
    // Old Hermes versions may have only session totals. Never add both representations.
    if(tables.has('sessions'))for(const item of db.prepare('SELECT id,started_at,last_activity_at,ended_at,'+select('sessions',fields)+' FROM sessions').all())if(!attributed.has(item.id))items.push({...item,session_id:item.id,first_seen:item.started_at,last_seen:item.ended_at||item.last_activity_at||item.started_at});
    const rows=[];let activityOnlySessions=0;
    for(const item of items){
      if(!count(item.api_call_count)&&!count(item.input_tokens)&&!count(item.output_tokens)){activityOnlySessions++;continue;}
      const at=time(item.last_seen),first=time(item.first_seen);if(!at)continue;
      const cacheRead=count(item.cache_read_tokens),cacheWrite=count(item.cache_write_tokens),provider=text(item.billing_provider),billingMode=text(item.billing_mode),status=text(item.cost_status);
      // Hermes stores canonical non-cache input separately from read/write cache buckets.
      const row={usageId:JSON.stringify(['hermes',file,item.session_id,item.native_id??'legacy',first]),time:at,firstTime:first,model:text(item.model)||'未知模型',provider,billingMode,sessionId:text(item.session_id),input:count(item.input_tokens)+cacheRead+cacheWrite,cacheRead,cacheWrite,output:count(item.output_tokens),reasoning:count(item.reasoning_tokens),requests:count(item.api_call_count),turns:0};
      if(status==='included'||billingMode==='subscription_included')row.cost={basis:'subscription_included',usd:null};
      else if(status==='actual'&&amount(item.actual_cost_usd)!==null)row.cost={basis:'provider_reported',usd:item.actual_cost_usd};
      else if(status==='estimated'&&amount(item.estimated_cost_usd)!==null)row.cost={basis:'native_estimate',usd:item.estimated_cost_usd};
      else row.cost={basis:'unknown',usd:null};
      row.costSource=text(item.cost_source);row.endpoint=endpoint(item.billing_base_url);rows.push(row);
    }
    return {rows,coverage:{available:true,periodBasis:'session_last_seen',activityOnlySessions}};
  }finally{db.close();}
}

function streamUsage(stream){
  if(Array.isArray(stream))for(let i=stream.length-1;i>=0;i--){
    const record=stream[i];if(record?.type==='chunk'&&record.chunk?.type==='usage')return record.chunk.usage;
  }
  return null;
}
// Stream chunks carry their own clock: batch records use `time0` (the first
// delta of the batch), single chunks use `time`. Only the earliest is kept;
// absent timestamps stay null rather than being inferred from step boundaries.
function streamTiming(stream){
  if(!Array.isArray(stream))return {firstChunk:null,firstText:null};
  let firstChunk=null,firstText=null;
  for(const record of stream){
    const at=time(record?.time)??time(record?.time0);if(!at)continue;
    if(firstChunk===null||at<firstChunk)firstChunk=at;
    const kind=record?.type||record?.chunk?.type;
    if(kind==='text-chunks'&&(firstText===null||at<firstText))firstText=at;
  }
  return {firstChunk,firstText};
}

// DSH writes a separate Zstandard frame for its header and each event batch.
// Node stops at the first frame. Reset one decoder at each boundary to avoid
// allocating thousands of native decompression contexts during a scan.
async function decodeDeepSeekFrames(raw,consume){
  const decoder=createZstdDecompress({chunkSize:64*1024,params:{[constants.ZSTD_d_windowLogMax]:27}});
  let offset=0,total=0,torn=false,failure;
  decoder.on('error',error=>{failure??=error;});
  decoder.on('data',chunk=>{
    if(failure)return;
    try{
      total+=chunk.length;
      if(total>128*1024*1024)throw new Error('Session too large');
      consume(chunk);
    }catch(error){failure=error;}
  });
  try{
    while(offset<raw.length){
      const start=offset;
      if(raw.length-offset<5){torn=true;break;}
      if(raw.readUInt32LE(offset)!==0xfd2fb528)throw new Error('Invalid Zstandard frame');
      offset+=4;const descriptor=raw[offset++];
      if(descriptor&24)throw new Error('Invalid Zstandard descriptor');
      const flag=descriptor>>>6,single=!!(descriptor&32),dict=descriptor&3;
      offset+=(single?0:1)+(dict===3?4:dict)+(flag===0?(single?1:0):1<<flag);
      if(offset>raw.length){torn=true;break;}
      let complete=false;
      while(offset+3<=raw.length){
        const block=raw.readUIntLE(offset,3);offset+=3;
        const type=(block>>>1)&3;if(type===3)throw new Error('Invalid Zstandard block');
        offset+=type===1?1:block>>>3;
        if(offset>raw.length)break;
        if(block&1){complete=true;break;}
      }
      if(!complete){torn=true;break;}
      if(descriptor&4)offset+=4;
      if(offset>raw.length){torn=true;break;}
      await new Promise((resolve,reject)=>decoder.write(raw.subarray(start,offset),error=>error?reject(error):resolve()));
      if(failure)throw failure;
      decoder.reset();
    }
    return torn;
  }finally{decoder.destroy();}
}

export async function scanDeepSeekLines(file,visit){
  let parts=[],size=0;
  const flush=()=>{
    if(size)visit((parts.length===1?parts[0]:Buffer.concat(parts,size)).toString('utf8'));
    parts=[];size=0;
  };
  const consume=chunk=>{
    for(let at=0;at<chunk.length;){
      const newline=chunk.indexOf(10,at),end=newline<0?chunk.length:newline;
      if(end>at){parts.push(chunk.subarray(at,end));size+=end-at;}
      if(newline<0)break;
      flush();at=newline+1;
    }
  };
  let torn=false;
  if(file.endsWith('.zstd'))torn=await decodeDeepSeekFrames(await fs.promises.readFile(file),consume);
  else for await(const chunk of fs.createReadStream(file))consume(chunk);
  flush();
  return torn;
}

// The final step boundary and the extent of an inherited prefix may arrive
// later. Keep only metering fields until the session has been read.
function deepseekMeterEvent({type,seq,time,data}){
  const event={type,seq,time};
  if(typeof type!=='string'||!data)return event;
  if(type==='request/context')return {...event,data:{model:data.model,provider:data.provider}};
  if(type==='request/header'){
    const {model,provider,reasoningEffort}=data.header?.config||{};
    return {...event,data:{header:{config:{model,provider,reasoningEffort}}}};
  }
  if(type==='session/end-seed')return {...event,data:{inherited:data.inherited}};
  if(type==='assistant/message'||type==='assistant/attempt'){
    const source=data.message?.source,replay=source?.replayState?.response;
    const api=replay?.api?text(replay.api):replay?.kind==='deepseek-messages'?'anthropic-messages':'';
    const usage=data.usage??streamUsage(data.stream);
    const metering=usage?Object.fromEntries(['inputTokens','outputTokens','totalTokens','cacheReadTokens','cacheWriteTokens','reasoningTokens'].map(key=>[key,usage[key]])):null;
    return {...event,data:{turn:data.turn,step:data.step,source:source?{model:source.model,provider:source.provider,api}:null,usage:metering,timing:streamTiming(data.stream)}};
  }
  return {...event,data:{turn:data.turn,step:data.step}};
}

export function deepseekRows(records,sessionId){
  const [header,...events]=records;
  return deepseekMeterRows(header,events.map(deepseekMeterEvent),sessionId);
}

function deepseekMeterRows(header,events,sessionId){
  if(header?.type!=='session'||header.version!==4)return {rows:[],unsupported:true};
  const slots=new Map(),attempts=new Map(),stepStarts=new Map(),stepEnds=new Map();let at=time(header.createdAt),model='',provider='',effort='';
  let inherited=-1;
  if(header.isSeeded)for(const event of events)if(event.type==='session/end-seed'&&event.data?.inherited===true)inherited=Math.max(inherited,event.seq);
  if(header.isSeeded&&inherited<0)return {rows:[],unsupported:true};
  for(const event of events){
    if(typeof event.type!=='string'||!event.data)continue;
    if(Number.isFinite(event.seq)&&event.seq<=inherited)continue;
    const data=event.data;at=time(event.time)||at;
    if(event.type==='request/context'){model=text(data.model);provider=text(data.provider);continue;}
    if(event.type==='request/header'){
      const config=data.header?.config||{};
      model=text(config.model)||model;provider=text(config.provider)||provider;
      // Reasoning effort is only knowable from the request body; history cannot be back-filled.
      effort=text(config.reasoningEffort)||effort;
      continue;
    }
    const step=JSON.stringify([data.turn,data.step]);
    // Wall-clock boundaries recorded by the harness: the only honest duration source.
    if(event.type==='step/start'){const t=time(event.time);if(t)stepStarts.set(step,t);continue;}
    if(event.type==='step/end'){const t=time(event.time);if(t)stepEnds.set(step,t);continue;}
    if(event.type==='llm/retry-started'){attempts.set(step,(attempts.get(step)||0)+1);continue;}
    if(!['assistant/message','assistant/attempt'].includes(event.type))continue;
    const source=data.source,api=source?.api;
    if(source){
      model=text(source.model);provider=text(source.provider);
    }
    const usage=data.usage;if(!usage||!validCount(usage.inputTokens)||!validCount(usage.outputTokens))continue;
    if(!Number.isSafeInteger(data.turn)||!Number.isSafeInteger(data.step))continue;
    const cacheRead=count(usage.cacheReadTokens),cacheWrite=count(usage.cacheWriteTokens),known=usage.inputTokens+cacheRead+cacheWrite;
    const exact=validCount(usage.totalTokens)?usage.totalTokens-usage.outputTokens:null;
    if(exact!==null&&exact<known)continue;
    const partialUsage=exact!==null&&exact!==known;
    const id=JSON.stringify(['deepseek',sessionId,data.turn,data.step,attempts.get(step)||0]);
    const row={usageId:id,sessionId,time:at,model:model||'未知模型',provider:provider||'未知供应商',...(api?{api}:{}),...(effort?{effort}:{}),billingMode:'api',input:exact??known,cacheRead,cacheWrite,output:usage.outputTokens,reasoning:count(usage.reasoningTokens),requests:1,turns:0,partialUsage};
    // Step boundaries arrive *after* the assistant/message that closes the step,
    // so timing is attached once the whole record list has been scanned.
    const quote=ecnuQuote(row)||((provider==='deepseek-official'||row.model&&/deepseek/i.test(String(row.model)))?deepseekReference(row):null);row.cost=quote||{usd:null,basis:'unknown'};
    const timing=data.timing;
    row.stepKey=step;row.firstChunkAt=timing.firstChunk;row.firstTextAt=timing.firstText;
    slots.set(id,row);
  }
  const rows=[];
  for(const row of slots.values()){
    if(!Number.isFinite(row.time))continue;
    const started=stepStarts.get(row.stepKey)??null,ended=stepEnds.get(row.stepKey)??null;
    const durationMs=started!==null&&ended!==null&&ended>=started?ended-started:null;
    const offset=value=>durationMs!==null&&value!==null&&value>=started&&value<=ended?value-started:null;
    const firstOutputMs=offset(row.firstChunkAt),firstTextMs=offset(row.firstTextAt);
    const {stepKey,firstChunkAt,firstTextAt,...rest}=row;
    rows.push({...rest,
      ...(durationMs!==null?{durationMs,timingBasis:'native-recorded'}:{}),
      ...(firstOutputMs!==null?{firstOutputMs}:{}),
      ...(firstTextMs!==null?{firstTextMs}:{})});
  }
  return {rows};
}

export async function readDeepSeekUsage(home,{cache=new Map()}={}){
  const root=path.join(home,'sessions'),selected=new Map();let skippedFiles=0;
  for(const file of walk(root)){
    const match=path.basename(file).match(/^session\.v(\d+)\.jsonl(?:\.zstd)?$/);if(!match)continue;
    const key=path.dirname(file),previous=selected.get(key),version=Number(match[1]);
    if(!previous||version>previous.version||version===previous.version&&fs.statSync(file).mtimeMs>fs.statSync(previous.file).mtimeMs)selected.set(key,{file,version});
  }
  const rows=[];
  for(const {file} of selected.values()){
    try{
      const stat=fs.statSync(file,{bigint:true}),signature=[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
      const cached=cache.get(file);
      if(cached?.signature===signature){rows.push(...cached.rows);continue;}
      cache.delete(file);
      if(stat.size>64n*1024n*1024n){skippedFiles++;continue;}
      const skipped=skippedFiles;
      const events=[];let header,invalid=false;
      const torn=await scanDeepSeekLines(file,line=>{
        if(invalid||!line.trim())return;
        try{
          const record=JSON.parse(line);
          if(!header)header={type:record.type,version:record.version,createdAt:record.createdAt,isSeeded:record.isSeeded};
          else events.push(deepseekMeterEvent(record));
        }catch{skippedFiles++;invalid=true;}
      });
      if(torn)skippedFiles++;
      const result=deepseekMeterRows(header,events,path.basename(path.dirname(file)));if(result.unsupported)skippedFiles++;else{
        rows.push(...result.rows);
        // Cache metering rows only, never conversation text or tool payloads.
        if(skippedFiles===skipped){const bytes=Buffer.byteLength(JSON.stringify(result.rows));if(bytes<=8*1024*1024)cache.set(file,{signature,rows:result.rows,bytes});}
      }
    }catch{skippedFiles++;}
  }
  const active=new Set([...selected.values()].map(value=>value.file));let budget=0;
  for(const [file,item] of [...cache].reverse()){budget+=item.bytes;if(!active.has(file)||budget>8*1024*1024)cache.delete(file);}
  return {rows,coverage:{available:fs.existsSync(root),periodBasis:'native_events',skippedFiles}};
}

const usageFields=['input','output','cacheRead','cacheWrite','reasoning','requests'];
const emptyUsage=()=>({input:0,output:0,cacheRead:0,cacheWrite:0,reasoning:0,requests:0,sessions:0,turns:0});
const emptyCost=()=>({usd:0,actualUsd:0,estimatedUsd:0,credits:0,peakCredits:0,offPeakCredits:0,pricedRecords:0,freeRecords:0,creditRecords:0,actualRecords:0,estimatedRecords:0,includedRecords:0,unpricedRecords:0,partialRecords:0});
const emptyRollup=()=>({groups:new Map(),hourly:[],cost:emptyCost(),summed:emptyUsage(),sessions:new Set(),aliases:new Set(),hasGlm:false});

export function collectHarnessUsage(source,rows){
  const rollup=emptyRollup(),{groups,cost,summed,sessions,aliases}=rollup,hourly=new Map();
  const addCost=(target,row)=>{
    const n=row.requests||1,basis=row.cost?.basis,usd=amount(row.cost?.usd),credits=amount(row.cost?.credits);
    if(row.partialUsage)target.partialRecords+=n;
    if(basis==='subscription_included'){target.includedRecords+=n;return;}
    // ECNU reports its own unit; adding it into a USD total would invent money.
    if(credits!==null&&row.cost?.currency==='credits'){
      target.credits+=credits;target.creditRecords+=n;target.pricedRecords+=n;
      if(row.cost.window==='peak')target.peakCredits+=credits;else target.offPeakCredits+=credits;
      return;
    }
    if(usd===null){target.unpricedRecords+=n;return;}
    target.usd+=usd;target.pricedRecords+=n;
    if(usd===0&&row.cost?.free)target.freeRecords+=n;
    if(basis==='provider_reported'){target.actualUsd+=usd;target.actualRecords+=n;}else{target.estimatedUsd+=usd;target.estimatedRecords+=n;}
  };
  for(const original of rows){
    const glm=glmQuote(original);
    rollup.hasGlm||=!!glm;
    aliases.add(String(original.model||'').split('::').at(-1).split('/').at(-1).toLowerCase());
    const reference=source==='opencode'?null:ecnuQuote(original,source)||deepseekReference(original)||longcatQuote(original)||museQuote(original)||(!original.cost||original.cost.usd==null||original.cost.basis==='official_reference'?glm:null);
    const row=reference&&!['provider_reported','subscription_included'].includes(original.cost?.basis)?{...original,cost:reference}:original;
    const key=usageModelKey(row.model),group=groups.get(key)||{model:key,provider:row.provider,billingMode:row.billingMode,...emptyUsage(),cost:emptyCost(),sessionIds:new Set()};
    if(row.provider&&!String(group.provider||'').split('、').includes(row.provider))group.provider=[group.provider,row.provider].filter(Boolean).join('、');
    if(group.billingMode!==row.billingMode)group.billingMode=null;
    for(const k of usageFields){group[k]+=count(row[k]);summed[k]+=count(row[k]);}
    group.turns+=count(row.turns);summed.turns+=count(row.turns);
    sessions.add(row.sessionId);group.sessionIds.add(String(row.sessionId));
    addCost(group.cost,row);addCost(cost,row);groups.set(key,group);
    const d=new Date(row.time),date=[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-'),hour=date+'T'+String(d.getHours()).padStart(2,'0'),dayKey=JSON.stringify([hour,key]);
    const day=hourly.get(dayKey)||{date,hour,model:key,...emptyUsage()};for(const k of usageFields)day[k]+=count(row[k]);hourly.set(dayKey,day);
  }
  rollup.hourly=[...hourly.values()];
  return rollup;
}

export function harnessSummary(source,rows,window,coverage,days){
  const {since,until}=window;
  const rollup=emptyRollup(),{groups,hourly,summed:totals,cost,sessions,aliases}=rollup;
  const parts=days?days.read(rows,window):[collectHarnessUsage(source,rows.filter(row=>row.time>=since&&row.time<=until))];
  for(const part of parts){
    rollup.hasGlm||=part.hasGlm;
    for(const id of part.sessions)sessions.add(id);
    for(const alias of part.aliases)aliases.add(alias);
    for(const item of part.hourly)hourly.push(item);
    for(const field of Object.keys(totals))totals[field]+=part.summed[field];
    for(const field of Object.keys(cost))cost[field]+=part.cost[field];
    for(const item of part.groups.values()){
      const group=groups.get(item.model);
      if(!group){groups.set(item.model,{...item,cost:{...item.cost},sessionIds:new Set(item.sessionIds)});continue;}
      for(const provider of (item.provider||'').split('、'))if(provider&&!String(group.provider||'').split('、').includes(provider))group.provider=[group.provider,provider].filter(Boolean).join('、');
      if(group.billingMode!==item.billingMode)group.billingMode=null;
      for(const field of usageFields)group[field]+=item[field];
      group.turns+=item.turns;
      for(const field of Object.keys(group.cost))group.cost[field]+=item.cost[field];
      for(const id of item.sessionIds)group.sessionIds.add(id);
    }
  }
  totals.sessions=sessions.size;
  const finishCost=c=>({...c,usd:c.pricedRecords&&c.usd>0||c.actualRecords||c.estimatedRecords?c.usd:null,actualUsd:c.actualRecords?c.actualUsd:null,estimatedUsd:c.estimatedRecords?c.estimatedUsd:null,
    credits:c.creditRecords?c.credits:null,peakCredits:c.creditRecords?c.peakCredits:null,offPeakCredits:c.creditRecords?c.offPeakCredits:null});
  const {hasGlm}=rollup;
  const hasEcnu=[...aliases].some(model=>model in ecnuRates);
  const priceSources=source==='opencode'?[]:[...(hasEcnu?[ECNU_PRICE_SOURCE]:[]),...(source==='deepseek'||[...aliases].some(model=>model.startsWith('deepseek'))?[DEEPSEEK_PRICE_SOURCE,holidaySource]:[]),...([...aliases].some(model=>['qwen3.8-flash','qwen3.8-flash-next'].includes(model))?[QWEN_PRICE_SOURCE]:[]),...(hasGlm?[GLM_PRICE_SOURCE]:[])];
  return {source,since,until,totals,groups:[...groups.values()].map(({sessionIds,...group})=>({...group,sessions:sessionIds.size,cost:finishCost(group.cost),usd:group.cost.pricedRecords?group.cost.usd:null})).sort((a,b)=>b.input+b.output-a.input-a.output),modelSeries:hourly,cost:{...finishCost(cost),basis:source==='opencode'?'native_recorded':'native_and_reference',date:hasGlm?GLM_PRICE_DATE:priceSources.length?HARNESS_PRICE_DATE:null,currency:hasEcnu?(cost.creditRecords&&(cost.actualRecords||cost.estimatedRecords)?'mixed':'credits'):'USD',sources:priceSources},coverage};
}
