// ECNU's school model API publishes the account's own quota at a fixed path.
// Querying it is read-only: it never starts a model request and never changes
// the ZCode login. The bearer key is the same one ZCode already uses for
// chat.ecnu.edu.cn, read here from its provider configuration.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const QUOTA_PATH='/open/api/v1/quota';
const CACHE_MS=60000;
const WINDOW_NAMES={fixed_168h:'7天额度',fixed_24h:'24小时额度',fixed_1h:'每小时额度'};
const WINDOW_ORDER=['fixed_168h','fixed_24h','fixed_1h'];

function providerConfigFiles(){
  return [...new Set([
    process.env.ZCODE_PROVIDER_CONFIG_FILE||path.join(process.env.ZCODE_DATA_BASE_DIR||os.homedir(),'.zcode','v2','provider_config.json'),
    // The CLI's env points at the vendor's built-in catalog; it is a fallback
    // only, because user providers live in the file above.
    process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,
  ].filter(Boolean).map(file=>path.resolve(file)))];
}
// ZCode stores each custom provider as a rule; the ECNU one points at the
// school's API base. Matching on the host keeps this working when the user
// renames the provider.
export function ecnuProvider(file){
  for(const candidate of file?[file]:providerConfigFiles()){
    const provider=providerIn(candidate);
    if(provider)return provider;
  }
  return null;
}
function providerIn(file){
  let raw;
  try{raw=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
  const rules=raw?.config?.providerConfigRules?.providerRules;
  if(!Array.isArray(rules))return null;
  for(const rule of rules){
    const key=rule?.config?.access?.apiKey;
    const base=[rule?.config?.api?.baseUrl,rule?.config?.api?.baseURL].find(value=>typeof value==='string'&&value);
    if(!base||typeof key!=='string'||!key)continue;
    let url;
    try{url=new URL(base);}catch{continue;}
    if(!/(^|\.)ecnu\.edu\.cn$/i.test(url.hostname))continue;
    return {origin:url.origin,key,providerId:typeof rule.providerId==='string'?rule.providerId:''};
  }
  return null;
}
const numberOrNull=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const label=value=>typeof value==='string'?value.slice(0,256):'';
const dateOrNull=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?value:null;
export function normalizeEcnuQuota(raw){
  if(!raw||typeof raw!=='object')throw Error('invalid quota');
  if(!Array.isArray(raw.windows)||raw.windows.length>64)throw Error('invalid quota windows');
  return {
    providerID:label(raw.provider_id),
    unit:label(raw.unit),
    windows:raw.windows.map(row=>({
      type:label(row?.type),
      limit:numberOrNull(row?.limit),
      used:numberOrNull(row?.used),
      remaining:numberOrNull(row?.remaining),
      resetAt:dateOrNull(row?.reset_at),
      startedAt:dateOrNull(row?.window_started_at),
    })),
    resourcePacks:Array.isArray(raw.resource_packs)?raw.resource_packs.slice(0,256).map(row=>({
      id:label(String(row?.id??'')),name:label(row?.name),
      total:numberOrNull(row?.total_credits),used:numberOrNull(row?.used_credits),remaining:numberOrNull(row?.remaining_credits),
      expiresAt:dateOrNull(row?.expires_at),status:label(row?.status),
    })):[],
  };
}
const finite=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;
export function remainingPercent(remaining,total){
  if(!finite(remaining)||!finite(total)||total<=0)return null;
  return Math.round(Math.max(0,Math.min(100,remaining/total*100)));
}
const amount=(value,unit)=>value===null?'未知':`${value.toLocaleString('zh-CN',{maximumFractionDigits:2})}${unit?' '+unit:''}`;
// Same display rules as the school console: percentages only with a positive
// denominator, amounts keep the server's unit, unknown stays unknown.
export function quotaWindows(quota){
  const rows=[];
  const types=[...WINDOW_ORDER,...quota.windows.map(row=>row.type).filter(type=>type&&!WINDOW_ORDER.includes(type))];
  for(const type of types){
    for(const window of quota.windows.filter(row=>row.type===type)){
      const percent=remainingPercent(window.remaining,window.limit);
      if(percent===null)continue;
      rows.push({windowType:type,name:WINDOW_NAMES[type]||'周期额度',remainingPercent:percent,resetsAt:window.resetAt,startedAt:window.startedAt,
        used:window.used,limit:window.limit,remaining:window.remaining,unit:quota.unit,
        detail:`剩余 ${amount(window.remaining,quota.unit)} / ${amount(window.limit,quota.unit)}`});
    }
  }
  // Resource packs are a separate pool; the school UI lists them apart from
  // the fixed window, so keep them as extra rows rather than summing them in.
  for(const pack of quota.resourcePacks){
    if(['expired','revoked','disabled','deleted'].includes(pack.status.toLowerCase()))continue;
    if(pack.expiresAt&&Date.parse(pack.expiresAt)<=Date.now())continue;
    const percent=remainingPercent(pack.remaining,pack.total);
    if(percent===null)continue;
    rows.push({name:pack.name||'资源包',remainingPercent:percent,resetsAt:pack.expiresAt,
      used:pack.used,limit:pack.total,remaining:pack.remaining,unit:quota.unit,
      detail:`剩余 ${amount(pack.remaining,quota.unit)} / ${amount(pack.total,quota.unit)}`});
  }
  return rows;
}

export class EcnuQuota{
  constructor({read,now=()=>Date.now(),cacheMs=CACHE_MS}={}){
    this.read=read||readNative;this.now=now;this.cacheMs=cacheMs;this.cached=[];this.until=0;this.pending=null;
  }
  // Only fixed quota windows block dispatch. Resource packs are separate.
  dispatchSample(){
    const account=this.cached[0],now=this.now();
    const windows=account?.windows.filter(w=>w.windowType)??[];
    let exhaustedUntil=0;
    let available=windows.length>0&&!account.stale&&!account.reason;
    for(const w of windows){
      const reset=Date.parse(w.resetsAt);
      if(!Number.isFinite(w.remaining)||w.remaining<=0||reset<=now)available=false;
      if(Number.isFinite(w.remaining)&&w.remaining<=0&&reset>now)exhaustedUntil=Math.max(exhaustedUntil,reset);
    }
    // A read already in flight at the time of a failure cannot clear it.
    const availableAt=available?Math.min(this.sampleStartedAt,Date.parse(account.updatedAt))||0:0;
    const weekly=windows.find(w=>w.windowType==='fixed_168h');
    const quota=weekly&&weekly.limit>0&&Number.isFinite(weekly.remaining)&&Date.parse(weekly.resetsAt)>now
      ?{used:weekly.limit-weekly.remaining,limit:weekly.limit,usedRate:1-weekly.remaining/weekly.limit,updatedAt:account.updatedAt}:null;
    return {exhaustedUntil,availableAt,quota};
  }
  async accounts(){if(this.pending)return this.pending;if(this.until>this.now())return this.cached;return this.refresh();}
  refresh(){
    if(this.pending)return this.pending;
    const startedAt=this.now();
    this.pending=Promise.resolve().then(()=>this.read()).then(rows=>{
      this.sampleStartedAt=startedAt;
      // A failed read keeps the last successful numbers visible and retries
      // sooner; the reason still rides along so the UI can say they are stale.
      const previous=this.cached;
      this.cached=rows.map(row=>{
        if(!row.reason||row.windows.length)return row;
        const old=previous.find(value=>value.id===row.id);
        return old?.windows.length?{...row,windows:old.windows,updatedAt:old.updatedAt}:row;
      });
      this.until=this.now()+(this.cached.some(row=>row.reason)?30000:this.cacheMs);
      return this.cached;
    }).finally(()=>{this.pending=null;});
    return this.pending;
  }
}
async function readNative(){
  const provider=ecnuProvider();
  if(!provider)return [{id:'ecnu',label:'华东师范大学',plan:'学校额度',active:true,configured:false,updatedAt:null,stale:true,reason:'未在 ZCode 中找到 ECNU 供应商配置',windows:[]}];
  let response;
  try{
    response=await fetch(provider.origin+QUOTA_PATH,{headers:{accept:'application/json',authorization:`Bearer ${provider.key}`},signal:AbortSignal.timeout(8000)});
  }catch(error){
    return [accountRow('额度暂时无法读取：'+(error?.message||String(error)))];
  }
  if(!response.ok){await response.body?.cancel().catch(()=>{});return [accountRow('额度暂时无法读取（HTTP '+response.status+'）')];}
  let raw;
  try{raw=await response.json();}catch{return [accountRow('额度响应格式无法解析')];}
  try{
    const quota=normalizeEcnuQuota(raw);
    return [accountRow('',quotaWindows(quota),new Date().toISOString())];
  }catch(error){
    return [accountRow('额度暂时无法读取：'+(error?.message||String(error)))];
  }
}
function accountRow(reason,windows=[],updatedAt=null){
  return {id:'ecnu',label:'华东师范大学',plan:'学校额度',active:true,configured:true,updatedAt,stale:!!reason,reason,windows};
}
