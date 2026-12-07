// ECNU / DeepSeek reference pricing.
// ECNU publishes credits per million tokens on the developer platform; peak
// (weekday 08:00–18:00 Beijing) costs twice the off-peak rate, and a cache hit
// costs one tenth of a miss. DeepSeek charges USD with a 50% off-peak window.
// Both are used only to estimate local usage; the provider's own quota/billing
// stays authoritative.
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {Worker,parentPort,workerData} from 'node:worker_threads';

export const ECNU_PRICE_DATE='2026-11-10';
export const ECNU_PRICE_SOURCE='https://developer.ecnu.edu.cn/vitepress/llm/limit.html';
export const DEEPSEEK_PRICE_DATE='2026-11-10';
export const DEEPSEEK_PRICE_SOURCE='https://api-docs.deepseek.com/quick_start/pricing/';

// credits / 1M tokens
const ecnuRates={
  'ecnu-max':{miss:300,hit:30,output:1200},
  'ecnu-plus':{miss:100,hit:10,output:400},
};
// USD / 1M tokens, peak values; off-peak is half.
const deepseekRates={
  'deepseek-flash':{miss:.30,hit:.006,output:1.20},
  'deepseek-v4.1-flash':{miss:.30,hit:.006,output:1.20},
  'deepseek-v4-flash':{miss:.30,hit:.006,output:1.20},
  'deepseek-v4-pro':{miss:1.32,hit:.044,output:3.96},
};
const holidays2026=[['01-01','01-03'],['02-15','02-23'],['04-04','04-06'],['05-01','05-05'],['06-19','06-21'],['09-25','09-27'],['10-01','10-07']];
const modelKey=value=>String(value||'').split('::').at(-1).split('/').at(-1).toLowerCase().replace(/-\d{4,8}$/,'');
const isHoliday=chinaDate=>holidays2026.some(([from,to])=>chinaDate.slice(5)>=from&&chinaDate.slice(5)<=to);

/** Peak windows differ: ECNU 08–18 Beijing weekdays, DeepSeek 09–12 and 14–18. */
export function ecnuPeak(time){
  const beijing=new Date(time+8*3600000);
  const day=beijing.getUTCDay(),hour=beijing.getUTCHours()+beijing.getUTCMinutes()/60;
  const date=beijing.toISOString().slice(0,10);
  return day>=1&&day<=5&&!isHoliday(date)&&hour>=8&&hour<18;
}
export function deepseekPeak(time){
  const date=new Date(time+8*3600000).toISOString().slice(0,10);
  const utc=new Date(time),day=utc.getUTCDay(),hour=utc.getUTCHours()+utc.getUTCMinutes()/60;
  return day>=1&&day<=5&&!isHoliday(date)&&(hour>=1&&hour<4||hour>=6&&hour<10);
}

/**
 * `row.input` must be the total input of the call, cache hits included.
 * `scenario` re-prices the same call under a fixed billing window without
 * touching the timestamp: 'off_peak' and 'peak' force the school's off-peak
 * or peak multiplier for what-if budgets, and the default keeps the real
 * per-call window.
 */
export function ecnuCreditsFor(row,scenario){
  const model=modelKey(row.model),rate=ecnuRates[model];
  if(!rate||!Number.isFinite(row.time)||row.partialUsage)return null;
  const input=Math.max(0,Number(row.input)||0),hit=Math.min(input,Math.max(0,Number(row.cacheRead)||0)+Math.max(0,Number(row.cacheWrite)||0));
  const output=Math.max(0,Number(row.output)||0);
  const peak=scenario==='off_peak'?false:scenario==='peak'?true:ecnuPeak(row.time);
  const credits=((input-hit)*rate.miss+hit*rate.hit+output*rate.output)/1e6*(peak?2:1);
  return {credits,window:peak?'peak':'off_peak',priceModel:model,peak};
}
export function deepseekUsdFor(row){
  const model=modelKey(row.model),rate=deepseekRates[model];
  if(!rate||!Number.isFinite(row.time)||row.partialUsage)return null;
  const input=Math.max(0,Number(row.input)||0),hit=Math.min(input,Math.max(0,Number(row.cacheRead)||0));
  const output=Math.max(0,Number(row.output)||0);
  const peak=deepseekPeak(row.time);
  const usd=((input-hit)*rate.miss+hit*rate.hit+output*rate.output)/1e6*(peak?1:.5);
  return {usd,window:peak?'peak':'off_peak',priceModel:model,peak};
}

const count=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:0;
/**
 * Harnesses whose ECNU calls are retained in the console's history index.
 * `deepseek` is DSH (DeepSeek Harness) and `zcode` keeps an equivalent copy of
 * ZCode's own model_usage rows, so reading the index covers ZCode as well —
 * scanning model_usage.db next to it would count the same calls twice.
 * `research` is the auto-academic agent; its reader stores total input too.
 * `hermes` retains the same usage rows (its input already includes cache).
 */
export const ECNU_WINDOW_SOURCES=Object.freeze(['zcode','pi','deepseek','claude','opencode','research','hermes']);
// Codex's own requests are not a harness transcript: the console analytics
// index keeps one `events` row per request, including models relayed to ECNU.
const ECNU_ACTIVITY_SOURCE='codex';
/**
 * Claude Code transcripts store uncached input next to the cache buckets while
 * every other harness stores total input, so one row needs normalising before
 * the shared rate table can price it.
 */
const totalInput=(source,input,cached)=>source==='claude'?input+cached:input;
function analyticsDir(home){
  // `home` is the Codex home when the console server calls this (…/.codex); the
  // OS profile is accepted too because a caller may hand over either one.
  const roots=[home&&path.join(home,'codexmate','local-console','analytics'),home&&path.join(home,'.codex','codexmate','local-console','analytics')].filter(Boolean);
  return roots.find(root=>fs.existsSync(root))||null;
}
function openRead(file){
  if(!file||!fs.existsSync(file))return null;
  try{const db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=250');return db;}catch{return null;}
}
/**
 * Credits the school would have charged for this machine's ECNU calls inside a
 * quota window, priced from the retained history indexes.
 *
 * The window is [since, until]; `since` comes from the school's
 * window_started_at and `until` defaults to now, so a rolling 7-day window
 * never counts a call twice or leaves one outside.
 *
 * Nothing here identifies an account: retained rows carry the harness model,
 * not the bearer key, so the total is the machine's usage rather than the
 * reporting account's. Coverage is therefore reported explicitly — `partial`
 * when a harness has not been indexed yet or a call has no published rate —
 * and an unreadable or missing index returns null instead of a zero.
 */
export function ecnuWindowEstimate(home,since,{until=Date.now(),sources=ECNU_WINDOW_SOURCES}={}){
  const start=Number(since),end=Number(until);
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return null;
  const dir=analyticsDir(home);
  if(!dir)return null;
  const indexed=new Set(),bySource={};
  let credits=0,peakCredits=0,requests=0,unpriced=0,readable=false;
  let sampleTokens=0,peakTokens=0,peakRequests=0,inputTokens=0,cacheTokens=0,outputTokens=0;
  let scenarioOffPeakCredits=0,scenarioPeakCredits=0;
  const models=new Map();
  const add=(group,time,model,input,cached,output,partial)=>{
    const call={time,model,input,cacheRead:cached,output,partialUsage:partial};
    const quote=ecnuCreditsFor(call);
    // A published-rate miss (another ECNU model) or a partial token record
    // makes the sum a lower bound, so it is reported instead of hidden.
    if(!quote){unpriced++;return;}
    // The same priced rows re-quoted under one fixed billing window give the
    // all-off-peak and all-peak budgets; the timestamps themselves never move,
    // so the model, cache and input/output mix stay identical throughout.
    scenarioOffPeakCredits+=ecnuCreditsFor(call,'off_peak').credits;
    scenarioPeakCredits+=ecnuCreditsFor(call,'peak').credits;
    // Token capacity compares like with like: total input (cache included)
    // plus output. Reasoning already rides inside output, never added twice.
    const tokens=input+output;
    requests++;
    credits+=quote.credits;
    sampleTokens+=tokens;
    inputTokens+=input;cacheTokens+=Math.min(cached,input);outputTokens+=output;
    if(quote.peak){peakCredits+=quote.credits;peakTokens+=tokens;peakRequests++;}
    const own=bySource[group]||{credits:0,requests:0,tokens:0};
    own.credits+=quote.credits;own.requests++;own.tokens+=tokens;
    bySource[group]=own;
    const priced=models.get(quote.priceModel)||{tokens:0,requests:0,credits:0};
    priced.tokens+=tokens;priced.requests++;priced.credits+=quote.credits;
    models.set(quote.priceModel,priced);
  };
  // Retained harness calls.
  const history=openRead(path.join(dir,'external-history.sqlite'));
  if(history){
    try{
      try{for(const row of history.prepare('SELECT source FROM usage_source_state').all())indexed.add(row.source);}catch{/* older database without the markers */}
      for(const row of history.prepare('SELECT DISTINCT source FROM usage').all())indexed.add(row.source);
      readable=true;
      const placeholders=sources.map(()=>'?').join(',');
      for(const row of history.prepare(`SELECT source,json_extract(data,'$.model') AS model,time,json_extract(data,'$.input') AS input,
        json_extract(data,'$.cacheRead') AS cacheRead,json_extract(data,'$.cacheWrite') AS cacheWrite,
        json_extract(data,'$.output') AS output,json_extract(data,'$.partialUsage') AS partial
        FROM usage WHERE time>=? AND time<=? AND source IN (${placeholders})`).iterate(start,end,...sources)){
        if(!modelKey(row.model).startsWith('ecnu'))continue;
        const cached=count(row.cacheRead)+count(row.cacheWrite);
        add(row.source,row.time,row.model,totalInput(row.source,count(row.input),cached),cached,count(row.output),!!row.partial);
      }
    }catch{readable=false;}
    finally{try{history.close();}catch{}}
  }
  // Codex requests, which reach ECNU through the console relay rather than a
  // harness transcript. Its rows carry total input like the other harnesses.
  const activity=openRead(path.join(dir,'activity.sqlite'));
  if(activity){
    try{
      for(const row of activity.prepare("SELECT time,model,input,cached,output FROM events WHERE kind='token' AND time>=? AND time<=?").iterate(start,end)){
        if(!modelKey(row.model).startsWith('ecnu'))continue;
        add(ECNU_ACTIVITY_SOURCE,row.time,row.model,count(row.input),count(row.cached),count(row.output),false);
      }
      indexed.add(ECNU_ACTIVITY_SOURCE);readable=true;
    }catch{/* an unreadable analytics database only costs this one source */}
    finally{try{activity.close();}catch{}}
  }
  if(!readable)return null;
  const missingSources=[...sources,ECNU_ACTIVITY_SOURCE].filter(source=>!indexed.has(source));
  const partial=missingSources.length>0||unpriced>0;
  if(!requests&&partial)return null;
  return {basis:'local_index',since:start,until:end,credits,peakCredits,offPeakCredits:credits-peakCredits,
    scenarioOffPeakCredits,scenarioPeakCredits,
    peakRequests,offPeakRequests:requests-peakRequests,
    sampleTokens:Math.round(sampleTokens),peakTokens:Math.round(peakTokens),offPeakTokens:Math.round(sampleTokens-peakTokens),
    inputTokens:Math.round(inputTokens),cacheTokens:Math.round(cacheTokens),outputTokens:Math.round(outputTokens),
    models:Object.fromEntries(models),
    requests,unpriced,partial,missingSources,sources:bySource};
}

export function readEcnuWindowEstimate(home,since,until){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{execArgv:[],workerData:{ecnuQuotaWindow:{home,since,until}}});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',()=>reject(Error('ECNU 用量估算未返回结果')));
  });
}

if(workerData?.ecnuQuotaWindow){
  const {home,since,until}=workerData.ecnuQuotaWindow;
  parentPort.postMessage(ecnuWindowEstimate(home,since,{until}));
}
