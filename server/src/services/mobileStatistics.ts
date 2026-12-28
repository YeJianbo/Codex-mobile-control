import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify';
import path from 'node:path';
import {z} from 'zod';
import {LocalConsoleClient, consoleStatistics, mergeUsagePartsAsync, usageModelKey} from './localConsole.js';
import {appHome} from './paths.js';
import {creditBalance} from './usage.js';
import {rustYesterdaySnapshot,warmStatisticsReader} from './rustRead.js';
import {gatewayPolicy} from './gatewayPolicy.js';

type Data=Record<string,any>;
const sourceIds=['codex','agy','claude','zcode','grok','hermes','deepseek','opencode','pi','research'] as const;
// Quota lanes are not token sources: ECNU's school balance has its own overview
// source but no token accounting of its own.
const quotaSourceIds=[...sourceIds,'ecnu'] as const;
type Source=typeof sourceIds[number];
const sourceNames:Record<Source,string>={codex:'Codex',agy:'Antigravity',claude:'Claude Code',zcode:'ZCode',grok:'Grok',hermes:'Hermes',deepseek:'DeepSeek Harness',opencode:'OpenCode',pi:'Pi',research:'自动科研 Agent'};
const object=(value:unknown):Data=>value&&typeof value==='object'&&!Array.isArray(value)?value as Data:{};
const rows=(value:unknown,max=500):Data[]=>Array.isArray(value)?value.slice(0,max).map(object):[];
const number=(value:unknown):number|null=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const count=(value:unknown)=>number(value)??0;
const text=(value:unknown,max=500):string|null=>typeof value==='string'?value.slice(0,max):null;
const scalar=(raw:Data,fields:readonly string[]):Data=>Object.fromEntries(fields.map(key=>[key,typeof raw[key]==='boolean'?raw[key]:typeof raw[key]==='string'?text(raw[key]):number(raw[key])]));
const dimension=z.string().max(500).refine(value=>['all','missing','pending'].includes(value)||value.startsWith('v:')&&value.length>2,'筛选值无效');
const speedDimension=z.string().max(500).refine(value=>['all','missing'].includes(value)||value.startsWith('v:')&&value.length>2,'筛选值无效');
const moment=z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/).refine(value=>{
  const [day,time='00:00']=value.split('T'),[year,month,date]=day!.split('-').map(Number),[hour,minute]=time.split(':').map(Number);
  const parsed=new Date(year!,month!-1,date!,hour!,minute!);
  return year!>=1970&&parsed.getFullYear()===year&&parsed.getMonth()===month!-1&&parsed.getDate()===date&&parsed.getHours()===hour&&parsed.getMinutes()===minute;
},'时间无效');
const rangeFields={range:z.enum(['today','yesterday','week','month','year','custom']).default('week'),from:moment.optional(),to:moment.optional()};
const requestThreadId=z.string().min(1).max(300).regex(/^[a-zA-Z0-9_.:-]+$/);
const validateBounds=(value:{range?:string;from?:string;to?:string},ctx:z.RefinementCtx)=>{
  if(value.range==='custom'){
    if(!value.from||!value.to)ctx.addIssue({code:'custom',message:'请选择开始与结束时间'});
    else{
      const start=new Date(value.from+(value.from.includes('T')?'': 'T00:00')).getTime();
      const end=new Date(value.to+(value.to.includes('T')?'': 'T23:59')).getTime()+59999;
      if(start>end||start>Date.now())ctx.addIssue({code:'custom',message:'开始时间不能晚于结束时间或当前时间'});
    }
  }else if(value.from!==undefined||value.to!==undefined)ctx.addIssue({code:'custom',message:'只有自定义时间段可以设置开始与结束时间'});
};
const tokenQuery=z.object({...rangeFields,source:z.enum(['all',...sourceIds]).default('all'),pricing:z.enum(['codex','api']).default('codex'),model:dimension.default('all'),tier:dimension.default('all'),effort:dimension.default('all')}).strict().superRefine((value,ctx)=>{
  validateBounds(value,ctx);
  if(value.source!=='codex'&&[value.model,value.tier,value.effort].some(item=>item!=='all'))ctx.addIssue({code:'custom',message:'模型、等级与推理强度筛选只适用于 Codex'});
});
const activityQuery=z.object({...rangeFields,view:z.enum(['activity','sessions','tools','skills','changes']).default('activity'),source:z.enum(['all',...sourceIds]).default('all')}).strict().superRefine(validateBounds);
const speedQuery=z.object({...rangeFields,source:z.enum(['native','router']).default('native'),model:speedDimension.default('all'),provider:speedDimension.default('all'),detail:z.literal('summary').optional()}).strict().superRefine((value,ctx)=>{
  validateBounds(value,ctx);
  if(value.source==='native'&&value.provider!=='all')ctx.addIssue({code:'custom',message:'原生回复不支持提供商筛选'});
});
const quotaQuery=z.object({...rangeFields,range:z.enum(['today','yesterday','week','month','year','custom']).optional(),account:z.string().trim().min(1).max(500).optional(),days:z.enum(['1','7','30','90']).default('7')}).strict().superRefine(validateBounds);
const queryParams=(query:{range:string;from?:string;to?:string},extra:Record<string,string>={})=>{
  const params=new URLSearchParams({range:query.range,...extra});
  if(query.range==='custom'){params.set('from',query.from!);params.set('to',query.to!);}
  return params;
};
const options=(value:unknown)=>rows(value,500).flatMap(row=>typeof row.value==='string'&&typeof row.label==='string'?[{value:text(row.value),label:text(row.label)}]:[]);
const indexState=(value:unknown)=>{
  const raw=object(value);
  return {...scalar(raw,['running','cancelling','cancelled','completedFiles','totalBytes','doneBytes','readBytes','completedThreads','totalThreads','items','at']),error:raw.error?'统计索引未完成，请重试或在电脑控制台检查':null};
};

// Same reference-price snapshot as the authoritative console's web/api-prices.js.
// Native reported costs and Codex server-side pricing remain authoritative.
const referenceRates:[RegExp,[number,number,number|null,number,('USD'|'CNY')?]][]=[
  [/^(?:.*::)?ecnu-plus$|qwen3[.-]8-flash(?:-next)?$/,[.15,.016,.2,.47]],
  [/^(?:.*::)?ecnu-max$/,[.30,.006,0,1.20]],
  // LongCat's free variants bill at zero; the paid preview/2.0 tiers use
  // Meituan's list price (USD per million tokens).
  [/longcat-2[.-]5-free$|longcat-2[.-]5-preview-free$|longcat-2[.-]0-free$/,[0,0,0,0]],
  [/longcat-2[.-]5-preview$|longcat-2[.-]0$/,[.3,.006,0,1.2]],
  // Muse ships one list price per family (USD per million tokens). The free
  // contributor mirrors bill at zero, so they must be matched before the paid
  // contributor tier and before the bare Spark prices.
  [/muse-spark-1[.-]\d(?:-contributor)?-free$/,[0,0,0,0]],
  [/muse-spark-1[.-]\d-contributor$/,[.1,.002,0,.2]],
  [/muse-spark-1[.-]\d$|muse-spark-open$/,[1.25,.15,0,4.25]],
  [/muse-ember-1[.-]1$/,[.07,.002,0,.35]],
  [/muse-ember-1[.-]0$/,[.1,.004,0,.5]],
  [/muse-wonder(?:-1[.-]0)?$/,[4,.2,0,20]],
  [/fable[- ]5[.-]1/,[10,.25,12.5,50]],[/fable[- ]5(?!\.1)/,[10,1,12.5,50]],
  [/opus[- ]5[.-]5/,[4,.2,5,20]],[/opus[- ]5(?!\.5)|opus[- ]4[.-][5-8]/,[5,.5,6.25,25]],
  [/sonnet[- ]5(?!\.\d)/,[2,.2,2.5,10]],[/sonnet[- ]4[.-][56]/,[3,.3,3.75,15]],[/haiku[- ]4[.-]5/,[1,.1,1.25,5]],
  [/grok-4\.[76]/,[2,.5,null,6]],[/grok-4\.5/,[2,.3,null,6]],[/grok-4\.3|grok-4\.20|grok-4-20/,[1.25,.2,null,2.5]],[/grok-build/,[1,.2,null,2]],
  [/gemini-3\.5[-\w.]*flash-lite/,[.3,.03,null,2.5]],[/gemini-3\.1[-\w.]*flash-lite/,[.25,.025,null,1.5]],
  [/gemini-3\.[678][-\w.]*flash(?!-lite)/,[.75,.075,null,3.75]],[/gemini-3\.5[-\w.]*flash(?!-lite)/,[1.5,.15,null,9]],
  [/gemini-3\.1[-\w.]*pro/,[2,.2,null,12]],[/gemini-3[-\w.]*flash(?!-lite)/,[.5,.05,null,3]],
  [/gemini-2\.5[-\w.]*flash-lite/,[.1,.01,null,.4]],[/gemini-2\.5[-\w.]*flash(?!-lite)/,[.3,.03,null,2.5]],[/gemini-2\.5[-\w.]*pro/,[1.25,.125,null,10]],
  [/glm-5\.3-flashx/,[.37,.075,0,1.25]],[/glm-5\.3-flash(?!x)/,[.15,.03,0,.5]],[/glm-5\.3(?!-flash)/,[1.4,.26,0,4.4]],
  [/glm-5\.2/,[8,2,0,28,'CNY']],[/glm-5\.1/,[6,1.3,0,24,'CNY']],[/glm-5-turbo/,[5,1.2,0,22,'CNY']],[/glm-5(?!\.|\d|-)/,[4,1,0,18,'CNY']],
  [/glm-4\.7-flashx/,[.5,.1,0,3,'CNY']],[/glm-4\.7-flash(?!x)/,[0,0,0,0,'CNY']],[/glm-4\.7(?!-flash)/,[2,.4,0,8,'CNY']],
  [/glm-4\.6v-flash/,[0,0,0,0,'CNY']],[/glm-4\.6v(?!-flash)/,[1,.2,0,3,'CNY']],[/glm-4\.5-air/,[.8,.16,0,2,'CNY']],
  [/glm-4-flashx/,[.1,.05,0,.1,'CNY']],[/glm-4-flash(?!x)/,[0,0,0,0,'CNY']],[/glm-z1-flash/,[0,0,0,0,'CNY']],
  [/glm-4-plus/,[5,2.5,0,5,'CNY']],[/glm-4-air/,[.5,.25,0,.5,'CNY']],[/glm-4-long/,[1,.5,0,1,'CNY']],
];
function referenceQuote(row:Data,folded:boolean){
  const rate=referenceRates.find(([pattern])=>pattern.test(String(row.id||'').toLowerCase()))?.[1];
  if(!rate)return null;
  const value=gatewayPolicy.reference_token_cost(count(row.input),count(row.cached),count(row.cacheWrite),
    count(row.output),+folded,rate[0],rate[1],rate[2]??NaN,rate[3]);
  return Number.isNaN(value)?null:{currency:rate[4]??'USD',value};
}

function referenceTotals(models:{usd:number|null;cny:number|null;records:number}[]){
  const size=gatewayPolicy.cost_page_len();
  const page=new Float64Array(gatewayPolicy.memory.buffer,gatewayPolicy.cost_page_ptr(),(size+1)*3);
  page.set([NaN,NaN,0]);
  for(let start=0;start<models.length;start+=size){
    const length=Math.min(size,models.length-start);
    for(let i=0;i<length;i++){
      const row=models[start+i],at=(i+1)*3;
      page[at]=row.usd??NaN;
      page[at+1]=row.cny??NaN;
      page[at+2]=row.records;
    }
    gatewayPolicy.cost_accumulate(length);
  }
  return {usd:Number.isNaN(page[0])?null:page[0],cny:Number.isNaN(page[1])?null:page[1],unpricedRecords:page[2]};
}

function tokenResult(raw:Data,source:Source,query:z.infer<typeof tokenQuery>){
  const result=consoleStatistics(raw,source,query.range,query.pricing),tokens=object(raw.tokens);
  const dimensionGroups=new Map<string,Data>();
  if(source==='codex')for(const row of rows(tokens.groups)){
    const model=usageModelKey(row.model),tier=text(row.tier),pending=row.pending===true||row.pending===1;
    const key=JSON.stringify([model,tier,pending]);
    const group=dimensionGroups.get(key)||{model,tier,pending,samples:0,input:0,cached:0,output:0,reasoning:0,total:0,cost:{usd:null,pricedSamples:0,unpricedSamples:0}};
    for(const field of ['samples','input','cached','output','reasoning','total'])group[field]+=count(row[field]);
    const cost=object(row.cost),usd=number(cost.usd);
    if(usd!==null)group.cost.usd=(group.cost.usd??0)+usd;
    for(const field of ['pricedSamples','unpricedSamples'])group.cost[field]+=count(cost[field]);
    group.cacheHitRate=group.input>0?group.cached/group.input:null;
    dimensionGroups.set(key,group);
  }
  const models=result.models.map(row=>{
    const quote=row.usd===null&&row.cny===null&&!['codex','hermes','deepseek','opencode','pi','research'].includes(source)?referenceQuote(row,source==='agy'||source==='claude'):null;
    return {...row,usd:row.usd??(quote?.currency==='USD'?quote.value:null),cny:row.cny??(quote?.currency==='CNY'?quote.value:null)};
  });
  const reference=!['codex','agy','hermes','deepseek','opencode','pi','research'].includes(source);
  // ECNU bills its own credits, not dollars: keep the source's own figure and
  // windows instead of folding it into a USD subtotal.
  const nativeCost=object(result.cost),credits=count(nativeCost.credits),peakCredits=count(nativeCost.peakCredits),offPeakCredits=count(nativeCost.offPeakCredits),creditRecords=count(nativeCost.creditRecords);
  const cost=reference?{...result.cost,...referenceTotals(models),basis:'api-reference',priceDate:models.some(row=>/glm-5[.]3/i.test(row.id))?'2026-10-24':result.cost.priceDate||'2026-09-24',
    ...(creditRecords?{credits,peakCredits,offPeakCredits,creditRecords,currency:nativeCost.currency||'credits'}:{})}:result.cost;
  return {...result,
    models,cost,
    costDetail:source==='codex'?{...scalar(object(tokens.cost),['basis','date','inputUsd','cachedUsd','outputUsd','pricedSamples','unpricedSamples','longContextSamples','unpricedTokens','astraExemptSamples','solExemptSamples','assumedStandardSamples']),rates:rows(object(tokens.cost).rates,500).map(row=>({model:text(row.model),...scalar(row,['input','cached','output'])}))}:null,
    options:source==='codex'?{model:options(object(tokens.options).model),tier:options(object(tokens.options).tier),effort:options(object(tokens.options).effort)}:{},
    dimensions:[...dimensionGroups.values()].sort((a,b)=>b.total-a.total).slice(0,100),
    dimensionsTruncated:tokens.groupsTruncated===true||dimensionGroups.size>100,tokenCoverage:scalar(object(tokens.coverage),['samples','enriched']),
    coverage:{...result.coverage,available:object(raw.coverage).available!==false,...(object(raw.freshness).stale===true?{stale:true}:{})},
  };
}

async function tokenSource(client:LocalConsoleClient,source:Source,query:z.infer<typeof tokenQuery>,calendar=false){
  const params=queryParams(query,source==='codex'?{view:calendar?'calendar':'tokens',pricing:query.pricing,...(query.source==='codex'?{model:query.model,tier:query.tier,effort:query.effort}:{})}:source==='agy'?{}:{source});
  const external=source!=='codex'&&source!=='agy';
  if(calendar&&source!=='codex')params.set('view','calendar');
  const route=(source==='codex'?'/api/analytics':source==='agy'?'/api/agy/usage':'/api/external/usage')+'?'+params;
  const deadline=Date.now()+15000;
  const raw=await client.managementRequest(route).catch(error=>{
    // A terminated metering worker rejects every outstanding source read.
    // Its next query starts a fresh worker. Keep both attempts within the
    // original read budget and leave persistent source errors visible.
    const remaining=deadline-Date.now();
    if(!external||object(error).status!==502||remaining<=0)throw error;
    return client.managementRequest(route,undefined,remaining);
  });
  if(calendar&&source!=='codex'&&Array.isArray(raw.calendar))return {source,points:rows(raw.calendar,366).map(row=>({date:text(row.date),total:count(row.total)})),available:object(raw.coverage).available!==false};
  if(calendar)return {source,points:rows(source==='codex'?object(raw.tokens).modelSeries:raw.modelSeries,50000).map(row=>({date:text(row.date),total:count(row.input)+count(row.output)+(source==='agy'?count(row.cached)+count(row.cacheWrite):source==='claude'?count(row.cacheRead)+count(row.cacheWrite):0)})),available:object(raw.coverage).available!==false};
  if(!raw.totals||source==='codex'&&!raw.tokens?.totals)throw new Error('统计数据尚未完整');
  return tokenResult(raw,source,query);
}

async function mergeTokenSources(range:string,results:Map<Source,Data>,pendingSources:Source[]=[]){
  const parts=sourceIds.flatMap(source=>results.has(source)?[results.get(source)!]:[]);
  if(!parts.length)throw new Error('统计数据暂不可用');
  const staleSources=parts.filter(part=>part.coverage?.stale===true).map(part=>part.source);
  // Snapshot the partial-response metadata before yielding to the Rust merge
  // so late source completions cannot change this response's pending/failed set.
  const pending=[...pendingSources];
  const failedSources=sourceIds.filter(source=>!results.has(source)&&!pending.includes(source));
  const merged=await mergeUsagePartsAsync(parts,sourceNames);
  return {...merged,range,
    ...(staleSources.length?{staleSources}:{}),
    failedSources,
    ...(pending.length?{pendingSources:pending,refreshing:true}:{}),
  };
}

async function tokens(client:LocalConsoleClient,query:z.infer<typeof tokenQuery>,results:Map<Source,Data>,unsettled:Set<Source>){
  if(query.source!=='all')return {...await tokenSource(client,query.source,query),failedSources:[]};
  warmStatisticsReader();
  await Promise.allSettled(sourceIds.map(async source=>{
    try{results.set(source,await tokenSource(client,source,query));}
    finally{unsettled.delete(source);}
  }));
  return await mergeTokenSources(query.range,results);
}

const yesterdayRecheckMs=60*60*1000;
const yesterdayRetryMs=60*1000;
const yesterdayMaxBytes=256*1024;
const liveTokensRefreshMs=5000;
const liveTokensFirstPaintMs=2000;
const liveTokensMaxAgeMs=120000;

const speedFields=['samples','outputTokens','durationMs','averageTPS','p50TPS','p95TPS','p50DurationMs','p95DurationMs','firstOutputSamples','p50FirstOutputMs','p95FirstOutputMs','firstTextSamples','p50FirstTextMs','p95FirstTextMs'] as const;
function speedResult(raw:Data,query:z.infer<typeof speedQuery>){
  return {source:query.source,range:query.range,definition:query.source==='native'?'visible-text-estimate':'end-to-end',encoding:text(raw.encoding),
    filters:{source:query.source,model:query.model,provider:query.provider},options:{model:options(object(raw.options).model),provider:query.source==='router'?options(object(raw.options).provider):[]},
    totals:scalar(object(raw.totals),speedFields),coverage:scalar(object(raw.coverage),['available','requests','failed','unmeasured','excludedTests','excludedCompact']),progress:indexState(raw.progress),
    groups:rows(raw.groups,500).map(row=>({model:text(row.model),tier:text(row.tier),effort:text(row.effort),phase:text(row.phase),provider:text(row.provider),providerName:text(row.providerName),sessionCount:number(row.sessionCount),...scalar(row,speedFields),
      sessions:rows(row.sessions,5000).map(session=>({id:text(session.id),title:text(session.title,200),lastAt:number(session.lastAt),...scalar(session,speedFields)})),
    })),
    recent:rows(raw.recent,30).map(row=>({model:text(row.model),tier:text(row.tier),effort:text(row.effort),phase:text(row.phase),provider:text(row.provider),providerName:text(row.providerName),...scalar(row,['timestamp','outputTokens','durationMs','firstOutputMs','firstTextMs','endToEndTPS'])})),updatedAt:new Date().toISOString(),
  };
}

const activityFields=['activeMinutes','activeDays','activeSessions','newSessions','toolCalls','reads','writes','commands','other','input','cached','output','reasoning','totalTokens'] as const;
type ActivityCalendar={calendar:{date:string;total:number}[];sourceTotals:Data[];failedSources:string[]};
async function activity(client:LocalConsoleClient,query:z.infer<typeof activityQuery>,cachedCalendar?:ActivityCalendar){
  const range=query.view==='activity'?'year':query.range;
  const selected=query.view==='activity'?(query.source==='all'?sourceIds:[query.source]):[];
  // The year summary and the per-source token calendar are independent reads
  // and each cold lane dominates on its own, so start the calendar batch before
  // awaiting /api/analytics instead of queuing both cold lanes in sequence.
  // allSettled never rejects: a failed primary keeps its original error and
  // the calendar results are simply dropped, exactly as before.
  const calendarReads=query.view==='activity'&&!cachedCalendar
    ? Promise.allSettled(selected.map(source=>tokenSource(client,source,{source:query.source,range:'year',pricing:'codex',model:'all',tier:'all',effort:'all'},true)))
    : undefined;
  const raw=await client.managementRequest('/api/analytics?'+queryParams({...query,range},{view:query.view}));
  const skills=object(raw.skills),scope=object(raw.scope);
  const result:Data={view:query.view,source:query.source,range,since:number(raw.since),until:number(raw.until),totals:scalar(object(raw.totals),activityFields),
    series:rows(raw.series,50000).map(row=>({date:text(row.date),...scalar(row,activityFields)})),tools:rows(raw.tools,30).map(row=>({name:text(row.name),category:text(row.category),count:number(row.count)})),
    skills:{totals:scalar(object(skills.totals),['reads','skills','sessions']),coverage:scalar(object(skills.coverage),['files','completed']),
      ranking:rows(skills.ranking,50).map(row=>({name:text(row.name),...scalar(row,['reads','sessions','lastRead'])})),recent:rows(skills.recent,100).map(row=>({name:text(row.name),session:text(row.session),time:number(row.time)})),
      definition:text(skills.definition,500)},
    scope:scalar(scope,['files','sessions','bytes','skippedRecords','pendingBytes','unknownFiles']),progress:indexState(raw.progress),
    activityDefinition:'含日志事件的分钟数（估算）',changeDefinition:'可识别的读写与执行调用',updatedAt:new Date().toISOString(),
  };
  if(query.view==='activity'){
    if(cachedCalendar){
      result.sourceTotals=cachedCalendar.sourceTotals;
      result.calendar=cachedCalendar.calendar;
      result.failedSources=cachedCalendar.failedSources;
    }else{
      const settled=await calendarReads!;
      const calendar=new Map<string,number>();
      result.sourceTotals=[];
      settled.forEach((item,index)=>{if(item.status!=='fulfilled')return;const part=object(item.value);let total=0;for(const point of part.points){if(typeof point.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(point.date))continue;total+=count(point.total);calendar.set(point.date,(calendar.get(point.date)??0)+count(point.total));}result.sourceTotals.push({source:selected[index],total,available:part.available});});
      result.calendar=[...calendar].sort(([a],[b])=>a.localeCompare(b)).map(([date,total])=>({date,total}));
      result.failedSources=settled.flatMap((item,index)=>item.status==='rejected'?[selected[index]]:[]);
    }
  }
  return result;
}

const errorLabels:Record<string,string>={quota:'上游额度不足',context:'上下文过长',image:'图片能力不兼容',auth:'认证失败',model:'模型不可用',permission:'权限不足',rate_limit:'上游限流',timeout:'上游响应超时',tls:'证书校验失败',dns:'域名解析失败',upstream:'上游故障',stream:'响应流中断',request:'请求失败'};
const redact=(value:unknown,max=800)=>text(value,max)?.replace(/Bearer\s+\S+/gi,'Bearer [已隐藏]').replace(/\bsk-[\w-]+/g,'[已隐藏]').replace(/(api[_-]?key|access_token|refresh_token|authorization)(["'\s:=]+)[^\s,;"'}]+/gi,'$1$2[已隐藏]').replace(/https?:\/\/\S+/g,'[上游地址]').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[邮箱]')??null;
const quotaWindow=(value:unknown)=>scalar(object(value),['used_percent','reset_at','limit_window_seconds']);
function quotaResult(raw:Data,query:z.infer<typeof quotaQuery>){
  const latest=object(raw.latest),routing=object(raw.routing);
  return {range:query.range??'rolling',account:text(raw.accountKey),days:number(raw.days),autoSample:raw.autoSample!==false,lastError:raw.lastError?'上次额度采样失败，请检查电脑上的账号授权':null,
    sampleCount:number(raw.sampleCount),displayedCount:number(raw.displayedCount),rawCount:number(raw.rawCount),
    points:rows(raw.points,2000).map(row=>({...scalar(row,['timestamp','primary','secondary']),credits:creditBalance(row.credits)})),
    latest:{at:text(latest.at),plan:text(latest.plan),credits:creditBalance(latest.credits),primary:quotaWindow(latest.primary),secondary:quotaWindow(latest.secondary)},
    routing:{...scalar(routing,['requests','failed','measuredRequests','inputTokens','outputTokens']),recent:rows(routing.recent,30).map(row=>{
      const error=object(row.errorSummary),category=typeof error.category==='string'&&error.category in errorLabels?error.category:'request';
      return {model:text(row.model),provider:text(row.provider),resource:text(row.resource),...scalar(row,['timestamp','status','durationMs','inputTokens','outputTokens','cachedTokens','firstOutputMs']),
        failed:count(row.status)<200||count(row.status)>=400||!!row.errorCode,errorCode:redact(row.errorCode,80),
        error:row.errorCode||row.errorSummary?{category,label:errorLabels[category],message:redact(error.message),hint:redact(error.hint),requestId:redact(error.requestId,100)}:null};
    })},updatedAt:new Date().toISOString(),
  };
}

/** Fixed paired-device statistics surface. The local process token and arbitrary routes stay server-side. */
export function registerMobileStatistics(app:FastifyInstance,client=new LocalConsoleClient(),
  requestThreadScope?:(threadId:string,request:FastifyRequest)=>Promise<{source:string;nativeSessionId?:string}>){
  const tokenReads=new Map<string,ReturnType<typeof tokens>>();
  const liveTokenSnapshots=new Map<string,{at:number;complete:boolean;value:Awaited<ReturnType<typeof tokens>>}>();
  const activityReads=new Map<string,Promise<Data>>();
  const activitySnapshots=new Map<string,{at:number;value:Data}>();
  const tokenKey=(query:z.infer<typeof tokenQuery>,now=new Date())=>{
    const utcDay=Math.floor(now.getTime()/86400000),day=now.setHours(0,0,0,0);
    return JSON.stringify([query,query.range==='yesterday'?day:utcDay,day]);
  };
  const yesterdayFile=()=>path.join(appHome(),'cache','yesterday-tokens-v1.sqlite');
  app.addHook('onClose',async()=>{
    liveTokenSnapshots.clear();
    activitySnapshots.clear();
  });
  function readTokens(query:z.infer<typeof tokenQuery>,key:string,day:number,file?:string){
    const existing=tokenReads.get(key);
    if(existing)return existing;
    const live=query.source==='all'&&query.range!=='yesterday';
    const results=new Map<Source,Data>();
    let timer:NodeJS.Timeout|undefined;
    const unsettled=new Set<Source>(sourceIds);
    const pending=tokens(client,query,results,unsettled).then(async value=>{
      const complete=!value.failedSources.length&&(!('staleSources' in value)||!value.staleSources?.length);
      const previous=liveTokenSnapshots.get(key);
      const keepFull=previous?.complete&&Date.now()-previous.at<liveTokensMaxAgeMs;
      if(live&&(complete||!keepFull)&&Buffer.byteLength(JSON.stringify(value))<=1024*1024){
        liveTokenSnapshots.delete(key);
        liveTokenSnapshots.set(key,{at:Date.now(),complete,value});
        if(liveTokenSnapshots.size>8)liveTokenSnapshots.delete(liveTokenSnapshots.keys().next().value!);
      }
      if(file&&complete&&new Date().setHours(0,0,0,0)===day){
        const body=JSON.stringify(value);
        if(Buffer.byteLength(body)<=yesterdayMaxBytes){
          const checkedAt=Date.now();
          // A completed statistics response does not depend on writing its
          // cache: failures are swallowed, the write itself is async.
          await rustYesterdaySnapshot({file,op:'put',key,day,checkedAt,nextCheckAt:checkedAt+yesterdayRecheckMs,body}).catch(()=>{});
        }
      }
      return value;
    }).finally(()=>{
      clearTimeout(timer);
      tokenReads.delete(key);
    });
    // Only the full read releases the single-flight slot. A slow index can
    // finish in the background without each refresh starting ten more reads.
    const response=live?Promise.race([pending,new Promise<void>(resolve=>{
      timer=setTimeout(resolve,liveTokensFirstPaintMs);
    }).then(()=>{
      // Only the first response may be partial. A follow-up joins the original
      // read instead of replaying the same partial response or starting new work.
      tokenReads.set(key,pending);
      if(!results.size||!unsettled.size)return pending;
      return mergeTokenSources(query.range,results,[...unsettled]);
    })]):pending;
    tokenReads.set(key,response);
    return response;
  }
  async function liveTokens(query:z.infer<typeof tokenQuery>,key:string,day:number){
    const snapshot=liveTokenSnapshots.get(key),age=snapshot?Date.now()-snapshot.at:Infinity;
    if(!snapshot||age>=(snapshot.complete?liveTokensMaxAgeMs:liveTokensRefreshMs))return readTokens(query,key,day);
    if(age<liveTokensRefreshMs)return snapshot.value;
    // Serve the most recent complete aggregate while slow sources refresh.
    // The existing in-flight map coalesces simultaneous clients.
    void readTokens(query,key,day).catch(()=>{});
    return {...snapshot.value,refreshing:true};
  }
  async function yesterdayTokens(query:z.infer<typeof tokenQuery>,key:string,day:number){
    let cached:Data|undefined,recheck=false;
    const now=Date.now(),file=yesterdayFile();
    try{
      const saved=await rustYesterdaySnapshot({file,op:'get',key,day}).catch(()=>undefined);
      if(saved?.status==='ok'&&typeof saved.body==='string'){
        const candidate=object(JSON.parse(saved.body));
        if(candidate.range==='yesterday'&&candidate.source===query.source&&Array.isArray(candidate.failedSources)&&!candidate.failedSources.length){
          cached=candidate;
          if(typeof saved.nextCheckAt==='number'&&saved.nextCheckAt<=now&&!tokenReads.has(key)){
            // One atomic conditional update: exactly one cross-process
            // caller wins the recheck; losers keep serving the snapshot.
            const claim=await rustYesterdaySnapshot({file,op:'claim',key,day,now,nextCheckAt:now+yesterdayRetryMs}).catch(()=>undefined);
            recheck=claim?.status==='ok'&&claim.claimed===true;
          }
        }
      }
    }catch{/* The live read is still available when the local cache cannot be opened. */}
    if(cached&&!recheck)return cached;
    const pending=readTokens(query,key,day,file);
    if(!cached)return pending;
    // Recheck old snapshots only in the background, for records backfilled
    // after their day closed. A partial response never replaces a full one.
    void pending.catch(()=>{});
    return cached;
  }
  function calendarFromLiveTokens(query:z.infer<typeof activityQuery>):ActivityCalendar|undefined{
    if(query.view!=='activity'||query.source!=='all')return undefined;
    const snapshot=liveTokenSnapshots.get(tokenKey({range:'year',source:'all',pricing:'codex',model:'all',tier:'all',effort:'all'}));
    if(!snapshot?.complete||Date.now()-snapshot.at>=liveTokensMaxAgeMs)return undefined;
    const value=object(snapshot.value);
    if(value.range!=='year'||!Array.isArray(value.failedSources)||value.failedSources.length)return undefined;
    const totalsBySource=new Map<string,Data>();
    for(const row of rows(value.sourceTotals,sourceIds.length))if(typeof row.source==='string')totalsBySource.set(row.source,row);
    if(totalsBySource.size!==sourceIds.length||sourceIds.some(source=>!totalsBySource.has(source)))return undefined;
    const calendar=new Map<string,number>();
    for(const point of rows(value.series,50000)){
      if(typeof point.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(point.date))continue;
      calendar.set(point.date,(calendar.get(point.date)??0)+count(point.total));
    }
    const sourceTotals=sourceIds.map(source=>{const row=totalsBySource.get(source)!;return {source,total:count(object(row.totals).total),available:object(row.coverage).available!==false};});
    // The merged token snapshot and the calendar lanes describe the same year
    // only when both projections account for the same token total. Otherwise
    // fall back to the dedicated calendar reads rather than serving a drifted
    // calendar; cached snapshots are only stored for complete token reads.
    let calendarTotal=0;for(const total of calendar.values())calendarTotal+=total;
    if(calendarTotal!==sourceTotals.reduce((sum,row)=>sum+row.total,0))return undefined;
    return {calendar:[...calendar].sort(([a],[b])=>a.localeCompare(b)).map(([date,total])=>({date,total})),sourceTotals,failedSources:[]};
  }
  function readActivity(query:z.infer<typeof activityQuery>,key:string){
    const existing=activityReads.get(key);
    if(existing)return existing;
    const pending=activity(client,query,calendarFromLiveTokens(query)).then(value=>{
      // Retain only a complete year calendar. A partial result is returned to
      // its callers but never cached, so the next request retries the failed
      // sources instead of serving the gap until expiry.
      if(query.view==='activity'&&Array.isArray(value.failedSources)&&!value.failedSources.length){
        activitySnapshots.delete(key);
        activitySnapshots.set(key,{at:Date.now(),value});
        if(activitySnapshots.size>8)activitySnapshots.delete(activitySnapshots.keys().next().value!);
      }
      return value;
    }).finally(()=>activityReads.delete(key));
    activityReads.set(key,pending);
    return pending;
  }
  async function liveActivity(query:z.infer<typeof activityQuery>,key:string){
    if(query.view!=='activity')return readActivity(query,key);
    const snapshot=activitySnapshots.get(key),age=snapshot?Date.now()-snapshot.at:Infinity;
    if(!snapshot||age>=liveTokensMaxAgeMs)return readActivity(query,key);
    if(age<liveTokensRefreshMs)return snapshot.value;
    // Mirror liveTokens: serve the last complete year while the single
    // coalesced refresh runs, so a cold upstream cannot stall client polls.
    // Past the max age the read is awaited, and a failed refresh clears the
    // in-flight entry so the next request retries from a clean state.
    void readActivity(query,key).catch(()=>{});
    return {...snapshot.value,refreshing:true};
  }
  app.get('/api/mobile-management/statistics/quotas',(request,reply)=>respond(reply,async()=>{
    const {source,catalog}=z.object({source:z.enum(['all',...quotaSourceIds]).default('all'),catalog:z.literal('1').optional()}).strict().parse(request.query);
    return client.managementRequest('/api/quota-overview?'+new URLSearchParams(catalog?{catalog}:{source}));
  }));
  app.get('/api/mobile-management/statistics/quotas/history',(request,reply)=>respond(reply,async()=>{
    const query=z.object({source:z.enum(['all',...quotaSourceIds]).default('all'),accountId:z.string().min(1).max(200).optional(),days:z.enum(['1','7','30','90']).default('7')}).strict().parse(request.query);
    const params=new URLSearchParams({source:query.source,days:query.days});
    if(query.accountId)params.set('accountId',query.accountId);
    return client.managementRequest('/api/quotas/history?'+params);
  }));
  app.post('/api/mobile-management/statistics/quotas/refresh',(request,reply)=>respond(reply,async()=>{
    const body=z.object({source:z.enum(['all',...quotaSourceIds]).default('all')}).strict().parse(request.body);
    return client.managementRequest('/api/quota-overview/refresh',body);
  }));
  app.get('/api/mobile-management/statistics/quota/warmup',(request,reply)=>respond(reply,async()=>{
    z.object({}).strict().parse(request.query);
    return client.managementRequest('/api/usage/warmup');
  }));
  app.post('/api/mobile-management/statistics/quota/warmup',(request,reply)=>respond(reply,async()=>{
    z.object({}).strict().parse(request.query);
    const body=z.object({enabled:z.boolean(),windows:z.array(z.enum(['fiveHour','weekly'])).min(1).max(2),model:z.string().max(200).optional(),
      fiveHourSchedule:z.object({enabled:z.boolean(),times:z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).min(1).max(24),timeZone:z.string().min(1).max(100)}).strict().optional(),
      activeHours:z.object({enabled:z.boolean(),start:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),end:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),timeZone:z.string().min(1).max(100)}).strict().optional()}).strict().parse(request.body);
    return client.managementRequest('/api/usage/warmup',body);
  }));
  const requestRetention=z.object({days:z.number().int().min(1).max(3650)}).strict();
  const requestRetentionResult=(raw:unknown)=>{const parsed=requestRetention.safeParse(raw);if(!parsed.success)throw new Error('请求保留设置无效');return parsed.data;};
  app.get('/api/mobile-management/statistics/request-retention',(request,reply)=>respond(reply,async()=>{
    z.object({}).strict().parse(request.query);
    return requestRetentionResult(await client.managementRequest('/api/request-retention'));
  }));
  app.post('/api/mobile-management/statistics/request-retention',(request,reply)=>respond(reply,async()=>{
    z.object({}).strict().parse(request.query);
    const body=requestRetention.parse(request.body);
    return requestRetentionResult(await client.managementRequest('/api/request-retention',body));
  }));
  const respond=async(reply:FastifyReply,operation:()=>Promise<unknown>)=>{
    try{return await operation();}catch(error){
      if(error instanceof z.ZodError)return reply.code(400).send({error:'统计参数无效，请检查时间段或筛选条件'});
      const detail=object(error),status=number(detail.status)===503?503:502;
      const message=status===503?'电脑控制台暂不可用，请检查电脑连接'
        :detail.reason==='timeout'?'统计查询超时，请缩小范围或稍后重试'
        :'统计读取或操作未完成，请重试或在电脑控制台检查';
      return reply.code(status).send({error:message});
    }
  };
  // A year of per-day/per-model token series is ~600KB of JSON that compresses
  // to ~130KB. Phones always send Accept-Encoding: gzip, so the transfer saving
  // is real while tiny answers stay uncompressed below the threshold.
  app.get('/api/mobile-management/statistics/tokens',{compress:{threshold:16*1024,syncThreshold:0,encodings:['gzip' as const]}},(request,reply)=>respond(reply,()=>{
    const query=tokenQuery.parse(request.query),now=new Date();
    const key=tokenKey(query,now),day=now.setHours(0,0,0,0);
    return query.range==='yesterday'?yesterdayTokens(query,key,day):liveTokens(query,key,day);
  }));
  app.get('/api/mobile-management/statistics/requests',(request,reply)=>respond(reply,async()=>{
    const query=z.object({...rangeFields,range:z.enum(['all','today','yesterday','week','month','year','custom']).optional(),threadId:requestThreadId.optional(),source:z.enum(['all','router',...sourceIds]).default('all'),model:z.string().max(300).default('all'),
      pricing:z.enum(['codex','api']).default('codex'),purpose:z.enum(['all','normal','warmup','test','compact','branch-summary']).default('all'),
      protocol:z.enum(['all','response','anthropic','completion','gemini']).default('all'),cursor:z.string().max(8192).default(''),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().superRefine((value,ctx)=>{
      validateBounds(value,ctx);
      if(value.range==='all'&&!value.threadId)ctx.addIssue({code:'custom',message:'全部时间仅适用于会话请求记录'});
    }).parse(request.query);
    const params=new URLSearchParams();for(const [key,value] of Object.entries(query))if(value!==undefined)params.set(key,String(value));
    params.set('range',query.range??(query.threadId?'all':'week'));
    if(query.threadId){
      if(!requestThreadScope)throw Error('网关暂不支持会话请求记录');
      const scope=await requestThreadScope(query.threadId,request);
      params.set('sessionSource',scope.source);
      if(scope.nativeSessionId)params.set('nativeSessionId',scope.nativeSessionId);
    }
    const route='/api/usage/requests?'+params;
    const startedAt=Date.now(),deadline=startedAt+15000;
    const raw=await client.managementRequest(route).catch(error=>{
      const detail=object(error),elapsed=Date.now()-startedAt,remaining=deadline-Date.now();
      const isTimeout=detail.reason==='timeout'||error instanceof Error&&(error.name==='TimeoutError'||error.name==='AbortError');
      // Recover once from a brief console socket drop or PID swap (short 503),
      // keeping the original 15s budget, scope and auth intact. Slow timeouts,
      // 403/auth failures and 4xx/502 business errors must fail directly.
      if(number(detail.status)!==503||isTimeout||detail.reason==='auth'||elapsed>=5000||remaining<=0)throw error;
      return client.managementRequest(route,undefined,remaining);
    });
    const summary=object(raw.rangeSummary);
    const summaryFields=['requestCount','failedCount','inputTokens','outputTokens','cachedTokens','totalTokens','reasoningTokens'];
    const cacheHitRate=number(summary.cacheHitRate);
    const rangeSummary=query.threadId&&number(summary.requestCount)!==null?{
      ...Object.fromEntries(summaryFields.map(key=>[key,number(summary[key])])),
      cacheHitRate:cacheHitRate!==null&&cacheHitRate<=1?cacheHitRate:null,
      partialFields:summaryFields.filter(key=>Array.isArray(summary.partialFields)&&summary.partialFields.includes(key)),
    }:undefined;
    return {...scalar(raw,['range','source','model','pricing','purpose','protocol','refreshing','updatedAt']),hasMore:raw.hasMore===true,nextCursor:text(raw.nextCursor,8192),
      ...(rangeSummary?{rangeSummary}:{}),
      modelOptions:options(raw.modelOptions),modelOptionsTruncated:raw.modelOptionsTruncated===true,
      coverage:rows(raw.coverage,20).map(row=>({source:text(row.source),available:row.available===true})),
      rows:rows(raw.rows,100).map(row=>({...scalar(row,['id','source','time','model','protocol','resource','provider','providerName','tier','requestedTier','tierBasis','effort','purpose','kind','requestCount','sessionId','status','failed','errorCode','inputTokens','cachedTokens','cacheWriteTokens','outputTokens','reasoningTokens','totalTokens','durationMs','firstByteMs','firstTextMs','firstOutputMs','afterFirstOutputMs','speedTokens','cacheHitRate','averageTPS','timingBasis','timingUnavailableReason','speedUnavailableReason']),cost:row.cost?{...scalar(row.cost as Data,['usd','credits','currency','window','referenceUsd','basis','pricing']),free:object(row.cost).free===true}:null}))};
  }));
  app.get('/api/mobile-management/statistics/activity',(request,reply)=>respond(reply,()=>{
    const query=activityQuery.parse(request.query),day=new Date().setHours(0,0,0,0);
    // The activity view always reads the year range upstream regardless of the
    // requested range, so week/year/custom spellings of it share one read.
    const key=JSON.stringify([query.view==='activity'?{view:query.view,source:query.source,range:'year'}:query,day]);
    return liveActivity(query,key);
  }));
  app.get('/api/mobile-management/statistics/speed',(request,reply)=>respond(reply,async()=>{
    const query=speedQuery.parse(request.query);
    const raw=await client.managementRequest('/api/usage/speed?'+queryParams(query,{source:query.source,model:query.model,provider:query.provider,...(query.detail?{detail:query.detail}:{})}));
    if(query.detail==='summary')return {groups:rows(raw.groups,500).map(row=>scalar(row,['model','provider','outputTokens','durationMs']))};
    return speedResult(raw,query);
  }));
  app.get('/api/mobile-management/statistics/accounts',(request,reply)=>respond(reply,async()=>{
    z.object({}).strict().parse(request.query);
    const raw=object((await client.managementRequest('/api/state')).accounts);
    return {items:rows(raw.items,500).flatMap(row=>typeof row.id==='string'?[{id:text(row.id),label:text(row.alias)||text(row.email)||'已保存账号',active:row.active===true}]:[])};
  }));
  app.get('/api/mobile-management/statistics/quota',(request,reply)=>respond(reply,async()=>{
    const query=quotaQuery.parse(request.query),params=query.range?queryParams({...query,range:query.range},{days:query.days}):new URLSearchParams({days:query.days});if(query.account)params.set('account',query.account);
    return quotaResult(await client.managementRequest('/api/usage/history?'+params),query);
  }));
  app.post('/api/mobile-management/statistics/index',(request,reply)=>respond(reply,async()=>{
    z.object({}).strict().parse(request.query);
    const body=z.object({action:z.enum(['refresh','pause'])}).strict().parse(request.body);
    return {progress:indexState(await client.managementRequest('/api/analytics/'+body.action,{}))};
  }));
  app.post('/api/mobile-management/statistics/quota/auto',(request,reply)=>respond(reply,async()=>{
    z.object({}).strict().parse(request.query);
    const body=z.object({enabled:z.boolean()}).strict().parse(request.body);
    const raw=await client.managementRequest('/api/usage/auto',body);
    if(raw.error||typeof raw.enabled!=='boolean'||raw.enabled!==body.enabled)throw new Error('采样设置未保存');
    return {enabled:raw.enabled===true};
  }));
  app.post('/api/mobile-management/statistics/quota/refresh',(request,reply)=>respond(reply,async()=>{
    z.object({}).strict().parse(request.query);z.object({}).strict().parse(request.body);
    const raw=await client.managementRequest('/api/usage',{},30000);
    if(raw.error||raw.ok===false)throw new Error('额度未刷新');
    return {refreshed:true};
  }));
}
