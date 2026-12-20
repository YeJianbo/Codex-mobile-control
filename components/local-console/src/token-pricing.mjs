import {GEMINI_PRICE_SCHEDULES, PRICE_DATE, PRICE_SOURCES, TOKEN_RATES} from './model-prices.mjs';

export {GEMINI_PRICE_SCHEDULES, PRICE_DATE};
export const PRICE_SOURCE = PRICE_SOURCES.openai;
export const DEEPSEEK_PRICE_SOURCE = PRICE_SOURCES.deepseek;
export const GROK_PRICE_SOURCE = PRICE_SOURCES.xai;
export const GEMINI_PRICE_SOURCE = PRICE_SOURCES.gemini;

// 费率本身在 model-prices.mjs 统一定义，这里只负责「模型 ID → 费率」的匹配。
// 快照名（如 -1017）与 effort 后缀在 matchRateByModelId 里逐层剥掉回落。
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
  // ecnu-max 走 credits 计费，这里的美元值是统计面板的折算近似。
  return {...TOKEN_RATES, 'ecnu-max': TOKEN_RATES['deepseek-flash'], ...scheduled};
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
  const rows=db.prepare(`SELECT session,model,tier,effort,CASE WHEN dim_version<2 THEN 1 ELSE 0 END pending,long_context longContext,invalid,SUM(samples) samples,SUM(input) input,SUM(cached) cached,SUM(output) output FROM token_usage WHERE ${where} GROUP BY session,model,tier,effort,pending,longContext,invalid`).all(...params);
  let oldLong=null;
  const empty=()=>({usd:0,inputUsd:0,cachedUsd:0,outputUsd:0,pricedSamples:0,unpricedSamples:0,pricedTokens:0,unpricedTokens:0,assumedStandardSamples:0,longContextSamples:0,astraExemptSamples:0,solExemptSamples:0,codexSamples:0,apiSamples:0});
  const total=empty(),groups=new Map(),prices=tokenPrices(at);
  for(const row of rows){if(priceRate(row.model,at)?.rate.sessionLong){oldLong??=new Set(db.prepare("SELECT session,model FROM token_usage WHERE kind='token' AND long_context=1 AND (model LIKE '%gpt-5.4' OR model LIKE '%gpt-5.5') GROUP BY session,model").all().map(r=>JSON.stringify([r.session,r.model])));row.longContext=oldLong.has(JSON.stringify([row.session,row.model]));}const key=priceGroupKey(row),group=groups.get(key)||empty();groups.set(key,group);const price=estimateTokenCost(row,basis,at),tokens=row.input+row.output;
    for(const target of [total,group]){if(!price){target.unpricedSamples+=row.samples;target.unpricedTokens+=tokens;continue;}for(const k of ['usd','inputUsd','cachedUsd','outputUsd'])target[k]+=price[k];target.pricedSamples+=row.samples;target.pricedTokens+=tokens;if(price.assumedStandard)target.assumedStandardSamples+=row.samples;if(price.longContext)target.longContextSamples+=row.samples;if(price.exemption){if(price.pricingModel==='gpt-6-astra')target.astraExemptSamples+=row.samples;else if(price.pricingModel==='gpt-6.1-sol')target.solExemptSamples+=row.samples;}if(price.codex)target.codexSamples+=row.samples;else target.apiSamples+=row.samples;}
  }
  for(const r of [total,...groups.values()])if(!r.pricedSamples)r.usd=null;
  return {total,groups,basis,date:PRICE_DATE,source:basis==='codex'?CODEX_PRICE_SOURCE:PRICE_SOURCE,rates:Object.entries(prices).map(([model,rate])=>({model,...rate,cached:rate.cached*(basis==='codex'?codexCacheMultiplier(model):1)})),currency:'USD'};
}
