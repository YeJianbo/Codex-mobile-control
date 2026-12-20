import {tokenCosts,priceGroupKey} from './token-pricing.mjs';
const dimensionColumns=['model','tier','effort'];
const sumColumns=['samples','input','cached','output','reasoning'];
// 中继模型以 `provider::model` 记录；展示时把前缀拆出来单独给出。
export function splitModelSlug(value){
  const raw=typeof value==='string'?value:'';
  const at=raw.indexOf('::');
  if(at<=0||at+2>=raw.length)return {model:raw||null,provider:null};
  return {model:raw.slice(at+2),provider:raw.slice(0,at)};
}
const emptySums=()=>({samples:0,input:0,cached:0,output:0,reasoning:0});
const addSums=(target,row)=>{for(const key of sumColumns)target[key]+=row[key];};
// 复现 SQLite 的 NULL 优先、数字先于文本、文本按 UTF-8 字节的排序，供推导出的结果沿用原有顺序。
const compareValues=(a,b)=>{
  if(a==null||b==null)return a==null?(b==null?0:-1):1;
  if(typeof a==='number'||typeof b==='number')return typeof a!=='number'?1:typeof b!=='number'?-1:a-b;
  return Buffer.compare(Buffer.from(String(a)),Buffer.from(String(b)));
};
const compareTuples=(a,b)=>{for(let i=0;i<a.length;i++){const order=compareValues(a[i],b[i]);if(order)return order;}return 0;};
export function tokenAnalytics(db,since,until,filters={},now=Date.now()){
  const params=[since,until];let where="kind='token' AND time>=? AND time<=?",filtered=false;
  for(const column of dimensionColumns){const value=filters[column];if(value==null||value==='all'||value==='')continue;filtered=true;if(typeof value!=='string'||value.length>500)throw new Error('Token 筛选值无效');if(value==='missing')where+=` AND dim_version>=2 AND ${column} IS NULL`;else if(value==='pending')where+=' AND dim_version<2';else if(value.startsWith('v:')){where+=` AND dim_version>=2 AND ${column}=?`;params.push(value.slice(2));}else throw new Error('Token 筛选值无效');}
  const sums='COALESCE(SUM(samples),0) samples,COALESCE(SUM(input),0) input,COALESCE(SUM(cached),0) cached,COALESCE(SUM(output),0) output,COALESCE(SUM(reasoning),0) reasoning';
  const enrich=r=>({...r,total:r.input+r.output,uncached:r.cached<=r.input?r.input-r.cached:null,cacheHitRate:r.input>0&&r.cached<=r.input?r.cached/r.input:null,reasoningShare:r.output>0&&r.reasoning<=r.output?r.reasoning/r.output:null,cacheAnomaly:r.cached>r.input});
  // 一次按本地小时和全部维度聚合，小时字符串前 10 位即本地日期；总量、按日、按小时模型和两类分组
  // 都由这批分组行汇总，同一过滤范围不再重复全表扫描。dimState 区分已回填和待回填（含 dim_version
  // 为 NULL 时 CASE 落到 ELSE 的情况），countInput/countOutput 记录原始列是否全为 NULL，用来复现
  // ORDER BY SUM(input)+SUM(output) 对 NULL 的排序。
  const rows=db.prepare(`SELECT strftime('%Y-%m-%dT%H',time/1000,'unixepoch','localtime') hour,model,tier,effort,CASE WHEN dim_version>=2 THEN 2 WHEN dim_version<2 THEN 1 ELSE 0 END dimState,COUNT(input) countInput,COUNT(output) countOutput,${sums} FROM token_usage WHERE ${where} GROUP BY hour,model,tier,effort,dimState`).all(...params);
  const totals=emptySums(),dates=new Map(),hours=new Map(),groupsMap=new Map(),modelsMap=new Map(),optionSets={model:new Set(),tier:new Set(),effort:new Set()};let enrichedSamples=0;
  const store=(map,key,fields,row)=>{
    let item=map.get(key);
    if(!item){item={...fields,...emptySums(),countInput:0,countOutput:0,orderTokens:null};map.set(key,item);}
    addSums(item,row);item.countInput+=row.countInput;item.countOutput+=row.countOutput;
    item.orderTokens=item.countInput&&item.countOutput?item.input+item.output:null;
  };
  for(const row of rows){
    const date=row.hour==null?null:row.hour.slice(0,10),pending=row.dimState===1?1:0,enriched=row.dimState===2;
    addSums(totals,row);if(enriched)enrichedSamples+=row.samples;
    store(dates,JSON.stringify([date]),{date},row);
    store(hours,JSON.stringify([row.hour,row.model]),{date,hour:row.hour,model:row.model},row);
    store(groupsMap,JSON.stringify([row.model,row.tier,row.effort,pending]),{model:row.model,tier:row.tier,effort:row.effort,pending},row);
    store(modelsMap,JSON.stringify([row.model,pending]),{model:row.model,pending},row);
    if(enriched)for(const column of dimensionColumns)optionSets[column].add(row[column]);
  }
  const clean=r=>{const {countInput,countOutput,orderTokens,...rest}=r;return rest;};
  const totalsResult=enrich(totals);
  const series=[...dates.values()].sort((a,b)=>compareValues(a.date,b.date)).map(r=>enrich(clean(r)));
  const modelSeries=[...hours.values()].sort((a,b)=>compareValues(a.hour,b.hour)||compareValues(a.model,b.model)).map(r=>enrich(clean(r)));
  // ORDER BY SUM(input)+SUM(output) DESC：该表达式为 NULL 的组排在最后，并列时沿用分组键升序。
  const byTokens=(a,b)=>a.orderTokens==null?(b.orderTokens==null?0:1):b.orderTokens==null?-1:b.orderTokens-a.orderTokens;
  const groups=[...groupsMap.values()].sort((a,b)=>byTokens(a,b)||compareTuples([a.model,a.tier,a.effort,a.pending],[b.model,b.tier,b.effort,b.pending])).map(r=>enrich(clean(r)));
  const modelGroups=[...modelsMap.values()].sort((a,b)=>byTokens(a,b)||compareTuples([a.model,a.pending],[b.model,b.pending])).map(r=>enrich(clean(r)));
  // 筛选后的明细行只覆盖筛选子集，覆盖率与筛选项始终按整个时间范围统计。
  let coverage;
  if(filtered){
    const meta=db.prepare("SELECT model,tier,effort,COALESCE(SUM(samples),0) samples,SUM(CASE WHEN dim_version>=2 THEN samples ELSE 0 END) enriched FROM token_usage WHERE kind='token' AND time>=? AND time<=? GROUP BY model,tier,effort").all(since,until);
    coverage={samples:0,enriched:0};
    for(const row of meta){
      coverage.samples+=row.samples;coverage.enriched+=row.enriched||0;
      if(row.enriched>0)for(const column of dimensionColumns)optionSets[column].add(row[column]);
    }
  }else coverage={samples:totals.samples,enriched:enrichedSamples};
  const options={};for(const column of dimensionColumns){const values=[...optionSets[column]].sort(compareValues);options[column]=values.map(value=>({value:value==null?'missing':'v:'+value,label:value==null?'未记录':splitModelSlug(value).model??value}));if(coverage.enriched<coverage.samples)options[column].push({value:'pending',label:'待回填'});}
  const basis=filters.pricing||'codex';if(!['codex','api'].includes(basis))throw new Error('计价口径无效');const costs=tokenCosts(db,where,params,basis,now);for(const r of groups)r.cost=costs.groups.get(priceGroupKey(r));
  const modelCosts=new Map();for(const [key,cost] of costs.groups){const [model,,,pending]=JSON.parse(key),id=JSON.stringify([model,pending]);const sum=modelCosts.get(id)||{usd:0,pricedSamples:0,unpricedSamples:0};sum.usd+=(cost.usd||0);sum.pricedSamples+=cost.pricedSamples;sum.unpricedSamples+=cost.unpricedSamples;modelCosts.set(id,sum);}
  for(const r of modelGroups){const cost=modelCosts.get(JSON.stringify([r.model,r.pending]));r.cost=cost?{...cost,usd:cost.pricedSamples?cost.usd:null}:null;}
  const present=rows=>rows.map(row=>({...row,...splitModelSlug(row.model)}));
  return {cost:{...costs.total,basis:costs.basis,date:costs.date,source:costs.source,currency:costs.currency,rates:costs.rates},totals:totalsResult,series,modelSeries:present(modelSeries),groups:present(groups.slice(0,100)),groupsTruncated:groups.length>100,modelGroups:present(modelGroups),options,coverage:{samples:coverage.samples,enriched:coverage.enriched||0},filters};
}
