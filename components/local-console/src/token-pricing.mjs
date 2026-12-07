export const PRICE_DATE='2026-11-13';
export const PRICE_SOURCE='https://developers.openai.com/api/docs/pricing';
export const DEEPSEEK_PRICE_SOURCE='https://api-docs.deepseek.com/quick_start/pricing/';
export const GROK_PRICE_SOURCE='https://docs.x.ai/docs/models';
export const GEMINI_PRICE_SOURCE='https://aistudio.google.com/docs/pricing';
// USD per million tokens; current list prices, not historical billing or reseller charges.
// Output rates include thinking/reasoning tokens.
const BASE_TOKEN_PRICES={
  'gpt-6-astra':{input:10,cached:1,output:50,fast:2},
  'gpt-6.1-sol':{input:2,cached:.1,output:10,fast:2},
  'gpt-6.1-terra':{input:1,cached:.05,output:5,fast:2},
  'gpt-6-sol':{input:2,cached:.2,output:10,fast:2},
  'gpt-6-luna':{input:.1,cached:.01,output:.5,fast:2},
  'gpt-5.6-sol':{input:4,cached:.4,output:20,fast:2},
  'gpt-5.6-terra':{input:2,cached:.2,output:12,fast:2},
  'gpt-5.6-luna':{input:.2,cached:.02,output:1.2,fast:2},
  'gpt-5.5':{input:5,cached:.5,output:30,sessionLong:true},
  'gpt-5.4':{input:2.5,cached:.25,output:15,sessionLong:true},
  // DeepSeek 官方价（高峰价；北京时间 00:30-08:30 按 50% 计，这里按列表价估算）。
  'deepseek-v4.1-flash':{input:.3,cached:.006,output:1.2,source:DEEPSEEK_PRICE_SOURCE},
  'deepseek-v4.1-flash-1017':{input:.3,cached:.006,output:1.2,source:DEEPSEEK_PRICE_SOURCE},
  'deepseek-v4-flash':{input:.3,cached:.006,output:1.2,source:DEEPSEEK_PRICE_SOURCE},
  'deepseek-v4-pro':{input:1.32,cached:.044,output:3.96,source:DEEPSEEK_PRICE_SOURCE},
  // ECNU 中转把 ecnu-max 映射到 DeepSeek flash 价格（见 harness-usage.mjs）。
  'ecnu-max':{input:.3,cached:.006,output:1.2,source:DEEPSEEK_PRICE_SOURCE},
  // xAI 参考价；中转实际结算价可能不同。
  'grok-4.7':{input:3,cached:.75,output:15,source:GROK_PRICE_SOURCE},
  'grok-4.6':{input:3,cached:.75,output:15,source:GROK_PRICE_SOURCE},
  'grok-4.5':{input:3,cached:.75,output:15,source:GROK_PRICE_SOURCE},
};
// Scheduled Gemini price transitions take effect at 00:00:00 UTC on `from`.
export const GEMINI_PRICE_SCHEDULES={
  'gemini-4-hydrogen':[
    {from:'0000-01-01',rate:{input:1.5,cached:.075,output:7.5,source:GEMINI_PRICE_SOURCE}},
  ],
  'gemini-4-argon':[
    {from:'0000-01-01',rate:{input:2,cached:.1,output:10,source:GEMINI_PRICE_SOURCE}},
    {from:'2026-12-01',rate:{input:4,cached:.2,output:20,source:GEMINI_PRICE_SOURCE}},
  ],
  'gemini-3.8-flash':[
    {from:'0000-01-01',rate:{input:.75,cached:.075,output:3.75,source:GEMINI_PRICE_SOURCE}},
    {from:'2027-01-01',rate:{input:1.5,cached:.15,output:7.5,source:GEMINI_PRICE_SOURCE}},
  ],
};
export function priceEffectiveDate(at=Date.now()){
  if(typeof at==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(at))return at;
  const ms=typeof at==='number'?at:Date.parse(at);
  return new Date(Number.isFinite(ms)?ms:Date.now()).toISOString().slice(0,10);
}
export function resolveScheduledRate(schedule,at=Date.now()){
  const day=priceEffectiveDate(at);
  let chosen=schedule[0].rate;
  for(const stage of schedule)if(day>=stage.from)chosen=stage.rate;
  return {...chosen};
}
export function pricingVersion(at=Date.now()){
  const day=priceEffectiveDate(at);
  return Object.entries(GEMINI_PRICE_SCHEDULES).map(([model,schedule])=>{
    let active=schedule[0].from;
    for(const stage of schedule)if(day>=stage.from)active=stage.from;
    return `${model}@${active}`;
  }).join('|');
}
export function tokenPrices(at=Date.now()){
  const scheduled=Object.fromEntries(Object.entries(GEMINI_PRICE_SCHEDULES).map(([model,schedule])=>[model,resolveScheduledRate(schedule,at)]));
  return {...BASE_TOKEN_PRICES,...scheduled};
}
export const TOKEN_PRICES=tokenPrices();
const EFFORT_OR_THINKING=/-(?:low|medium|high|xhigh|max|minimal|thinking)$/i;
const DATE_SUFFIX=/-\d{4,8}$/;
export function matchRateByModelId(rates,rawModel){
  const base=String(rawModel||'').trim().split('::').at(-1);
  if(!base||/\borchestrator\b/i.test(base)||/^(?:unknown|未知模型|default)$/i.test(base))return null;
  const canonical=base==='gpt-5.6'?'gpt-5.6-sol':base;
  if(rates[canonical])return {model:canonical,rate:rates[canonical]};
  const lower=canonical.toLowerCase();
  if(rates[lower])return {model:lower,rate:rates[lower]};
  // Strip explicit effort/thinking suffixes or snapshot dates iteratively without guessing unknown or orchestrator models.
  let candidate=lower;
  for(let i=0;i<3;i++){
    const next=candidate.replace(EFFORT_OR_THINKING,'').replace(DATE_SUFFIX,'');
    if(next===candidate)break;
    candidate=next;
    if(rates[candidate])return {model:candidate,rate:rates[candidate]};
  }
  const displayMatch=/^gemini\s+(?:(4)\s+(hydrogen|argon)|(3\.[568])\s+(flash)|(3\.1)\s+(pro))(?:\s*\((?:low|medium|high|xhigh|max|thinking)\))?$/i.exec(base);
  if(displayMatch){
    const key=displayMatch[1]?`gemini-4-${displayMatch[2].toLowerCase()}`:displayMatch[3]?`gemini-${displayMatch[3]}-flash`:`gemini-${displayMatch[5]}-pro`;
    if(rates[key])return {model:key,rate:rates[key]};
  }
  return null;
}
export function priceModel(model){const id=String(model||'').trim().split('::').at(-1);return id==='gpt-5.6'?'gpt-5.6-sol':id;}
// 带日期后缀的快照名（如 deepseek-v4.1-flash-1017）以及 provider::model-effort 变体回落到基础模型价。
export function priceRate(model,at=Date.now()){return matchRateByModelId(tokenPrices(at),model);}
export const priceGroupKey=r=>JSON.stringify([r.model,r.tier,r.effort,Number(r.pending)||0]);
export const CODEX_PRICE_SOURCE='https://help.openai.com/en/articles/20001415-chatgpt-rate-card-enterprise-token-based-pricing';
// User-specified subscription estimate: GPT-6 cache reads cost twice the API rate.
const codexCacheMultiplier=model=>/^gpt-6(?:[.-]|$)/.test(model)?2:1;
const NO_LONG_GEMINI_MODELS=new Set(Object.keys(GEMINI_PRICE_SCHEDULES));
export function estimateTokenCost(row,basis='api',at=Date.now()){
  const priced=priceRate(row.model,at),model=priced?.model??priceModel(row.model),rate=priced?.rate;
  const cachedTokens=row.cached??0;
  if(!rate||row.pending||row.invalid||cachedTokens>row.input)return null;
  const codex=basis==='codex'&&!String(row.model).includes('::');const tier=row.tier;let multiplier=1;
  if(tier==='fast'||tier==='priority'){if(codex)multiplier=model==='gpt-5.4'?2:2.5;else {if(!rate.fast)return null;multiplier=rate.fast;}}
  else if(tier==='flex'||tier==='batch'){if(codex)return null;multiplier=.5;}
  else if(tier&&!['standard','default','auto'].includes(tier))return null;
  const exemption=codex&&['gpt-6-astra','gpt-6.1-sol'].includes(model)&&!!row.longContext;const long=!!row.longContext&&!exemption&&!NO_LONG_GEMINI_MODELS.has(model),im=long?2:1,om=long?1.5:1;
  const input=(row.input-cachedTokens)*rate.input*im*multiplier/1e6;
  const cached=cachedTokens*rate.cached*(codex?codexCacheMultiplier(model):1)*im*multiplier/1e6;
  const output=row.output*rate.output*om*multiplier/1e6;
  return {usd:input+cached+output,inputUsd:input,cachedUsd:cached,outputUsd:output,assumedStandard:!tier||tier==='auto',longContext:long,pricingModel:model,codex,exemption};
}
export function tokenCosts(db,where,params,basis='api',at=Date.now()){
  const oldLong=new Set(db.prepare("SELECT session,model FROM events WHERE kind='token' AND input>272000 AND (model LIKE '%gpt-5.4' OR model LIKE '%gpt-5.5') GROUP BY session,model").all().map(r=>JSON.stringify([r.session,r.model])));
  const rows=db.prepare(`SELECT session,model,tier,effort,CASE WHEN dim_version<2 THEN 1 ELSE 0 END pending,CASE WHEN input>272000 THEN 1 ELSE 0 END longContext,CASE WHEN cached>input THEN 1 ELSE 0 END invalid,COUNT(*) samples,SUM(input) input,SUM(cached) cached,SUM(output) output FROM events WHERE ${where} GROUP BY session,model,tier,effort,pending,longContext,invalid`).all(...params);
  const empty=()=>({usd:0,inputUsd:0,cachedUsd:0,outputUsd:0,pricedSamples:0,unpricedSamples:0,pricedTokens:0,unpricedTokens:0,assumedStandardSamples:0,longContextSamples:0,astraExemptSamples:0,solExemptSamples:0,codexSamples:0,apiSamples:0});
  const total=empty(),groups=new Map(),prices=tokenPrices(at);
  for(const row of rows){if(priceRate(row.model,at)?.rate.sessionLong)row.longContext=oldLong.has(JSON.stringify([row.session,row.model]));const key=priceGroupKey(row),group=groups.get(key)||empty();groups.set(key,group);const price=estimateTokenCost(row,basis,at),tokens=row.input+row.output;
    for(const target of [total,group]){if(!price){target.unpricedSamples+=row.samples;target.unpricedTokens+=tokens;continue;}for(const k of ['usd','inputUsd','cachedUsd','outputUsd'])target[k]+=price[k];target.pricedSamples+=row.samples;target.pricedTokens+=tokens;if(price.assumedStandard)target.assumedStandardSamples+=row.samples;if(price.longContext)target.longContextSamples+=row.samples;if(price.exemption){if(price.pricingModel==='gpt-6-astra')target.astraExemptSamples+=row.samples;else if(price.pricingModel==='gpt-6.1-sol')target.solExemptSamples+=row.samples;}if(price.codex)target.codexSamples+=row.samples;else target.apiSamples+=row.samples;}
  }
  for(const r of [total,...groups.values()])if(!r.pricedSamples)r.usd=null;
  return {total,groups,basis,date:PRICE_DATE,source:basis==='codex'?CODEX_PRICE_SOURCE:PRICE_SOURCE,rates:Object.entries(prices).map(([model,rate])=>({model,...rate,cached:rate.cached*(basis==='codex'?codexCacheMultiplier(model):1)})),currency:'USD'};
}
