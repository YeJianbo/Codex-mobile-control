import {LocalConsoleClient} from './localConsole.js';
import type {ServerConfig} from '../types.js';
import {harnessEnabled} from '../harnesses/switches.js';

/**
 * Unified quota reads.
 *
 * The console already owns the per-provider adapters (Codex HTTP usage, AGY,
 * Claude, ZCode, ECNU, OpenCode), their native credential handling and their
 * sampling intervals. What was missing is one contract: the gateway used to
 * re-read Codex through the app server, ZCode through three nested modules and
 * AGY through a fourth filter, so `/api/usage`, the web overview and the phone
 * each reported a different shape.
 *
 * This service reads the console overview once and normalizes it into the
 * documented schema (sourceId, accounts, windows with a stable window key,
 * balance, estimate, status). Disabled harnesses are filtered here, so every
 * caller sees the same enabled set.
 */
type EcnuQuotaUsage={used:number;limit:number;usedRate:number;updatedAt:string};
export type EcnuSample={exhausted:boolean;availableAt:number;quota?:EcnuQuotaUsage|null};
export type QuotaWindow={
  key:string;
  label:string;
  durationMins:number|null;
  remainingPercent:number|null;
  used:number|null;
  limit:number|null;
  unit:string|null;
  resetsAt:string|null;
  poolId:string|null;
  estimate?:unknown;
};
export type QuotaBalance={amount:number|null;unit:'credits'|'usd'|'cny'|null;unlimited:boolean|null;updatedAt:string|null};
export type QuotaStatus='fresh'|'stale'|'collecting'|'unsupported'|'disabled';
export type QuotaAccount={
  accountId:string|null;
  accountLabel:string|null;
  activeTargets:string[];
  plan:string|null;
  windows:QuotaWindow[];
  balance:QuotaBalance|null;
  estimate:unknown|null;
  status:QuotaStatus;
  updatedAt:string|null;
  error:string|null;
  active:boolean;
  configured:boolean;
};
export type QuotaSource={
  sourceId:string;
  label:string;
  supported:boolean;
  refreshable:boolean;
  refreshing:boolean;
  status:QuotaStatus;
  updatedAt:string|null;
  error:string|null;
  accounts:QuotaAccount[];
};
export type QuotaCatalogEntry={sourceId:string;label:string;enabled:boolean;supported:boolean;refreshable:boolean};

const percent=(value:unknown):number|null=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=100?value:null;
const amount=(value:unknown):number|null=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const text=(value:unknown,max=300):string|null=>typeof value==='string'&&value.trim()?value.trim().slice(0,max):null;
const iso=(value:unknown):string|null=>{
  if(value==null||value==='')return null;
  if(typeof value==='number'){const at=value<1e12?value*1000:value;return Number.isFinite(at)?new Date(at).toISOString():null;}
  if(typeof value!=='string')return null;
  // The console reports reset times in epoch seconds on some providers and ISO
  // strings on others; both collapse into one ISO string for every consumer.
  const numeric=Number(value);
  if(Number.isFinite(numeric)&&value.trim()!==''&&!/[-:T]/.test(value))return iso(numeric);
  const at=Date.parse(value);
  return Number.isFinite(at)?new Date(at).toISOString():null;
};
const durationMins=(value:unknown,windows:any):number|null=>{
  if(typeof value==='number'&&Number.isFinite(value)&&value>0)return value;
  if(typeof windows?.durationMins==='number'&&Number.isFinite(windows.durationMins))return windows.durationMins;
  const name=String(windows?.window??windows?.name??'');
  const match=/^(\d+)(m|h|d|w)$/i.exec(name);
  if(match)return Number(match[1])*({m:1,h:60,d:1440,w:10080}[match[2]!.toLowerCase()]??0)||null;
  if(/weekly|周/i.test(name))return 10080;
  return null;
};
/** Stable per-window key: the provider's pool when it has one, else the window. */
function windowKey(row:any,index:number){
  const pool=text(row.poolId,200);
  const period=text(row.window,50)||text(row.durationMins?.toString?.(),50)||(typeof row.durationMins==='number'?`${row.durationMins}m`:null);
  if(pool)return `${pool}:${period??index}`;
  const name=text(row.name,200)||'quota';
  // Two windows with the same display name are still distinct entries.
  return `${name}:${period??index}`;
}
function normalizeWindows(values:unknown):QuotaWindow[]{
  const list=Array.isArray(values)?values:[];
  const seen=new Map<string,number>();
  return list.flatMap((value,index)=>{
    const row=value&&typeof value==='object'?value as any:null;
    if(!row)return [];
    const remaining=percent(row.remainingPercent);
    const used=percent(row.usedPercent??row.used_percent);
    const remainingPercent=remaining??(used===null?null:100-used);
    if(remainingPercent===null&&amount(row.used)===null&&amount(row.limit)===null)return [];
    let key=windowKey(row,index);
    const count=seen.get(key);
    if(count!==undefined){key=`${key}#${count+1}`;}
    seen.set(key,(count??0)+1);
    return [{
      key,
      label:text(row.name)||text(row.label)||'额度',
      durationMins:durationMins(row.durationMins,row),
      remainingPercent,
      used:amount(row.used),
      limit:amount(row.limit),
      unit:text(row.unit,20),
      resetsAt:iso(row.resetsAt??row.reset_at??row.resets_at),
      poolId:text(row.poolId,200),
      ...(row.estimate!==undefined?{estimate:row.estimate}:{}),
    }];
  });
}
function normalizeBalance(row:any):QuotaBalance|null{
  const credits=amount(row?.credits);
  const explicit=row?.balance;
  const value=explicit&&typeof explicit==='object'?amount(explicit.amount):amount(explicit);
  if(credits===null&&value===null&&typeof row?.credits!=='number'&&explicit==null)return null;
  const unit=typeof explicit==='object'&&explicit?.unit?String(explicit.unit):credits!==null?'credits':null;
  if(unit!=='credits'&&unit!=='usd'&&unit!=='cny')return credits!==null?{amount:credits,unit:'credits',unlimited:null,updatedAt:iso(row?.creditsUpdatedAt)}:null;
  return {amount:credits??value,unit,unlimited:typeof explicit?.unlimited==='boolean'?explicit.unlimited:null,updatedAt:iso(row?.creditsUpdatedAt??explicit?.updatedAt)};
}
function accountStatus(row:any,source:any):QuotaStatus{
  if(source?.disabled)return 'disabled';
  if(row?.windows?.length)return row.stale?'stale':'fresh';
  if(row?.pending)return 'collecting';
  if(row?.reason||row?.error)return 'stale';
  if(row?.configured===false)return 'unsupported';
  return 'collecting';
}
export function normalizeQuotaSource(raw:any,disabled=false):QuotaSource{
  const sourceId=text(raw?.source,40)||'unknown';
  const accounts=(Array.isArray(raw?.accounts)?raw.accounts:[]).map((row:any):QuotaAccount=>({    accountId:text(row?.id,200),
    accountLabel:text(row?.label)||text(row?.email)||text(row?.name),
    activeTargets:Array.isArray(row?.targets)?row.targets.filter((value:unknown)=>typeof value==='string').slice(0,8):row?.active===true?['current']:[],
    plan:text(row?.plan,100),
    windows:normalizeWindows(row?.windows),
    balance:normalizeBalance(row),
    estimate:row?.estimate??null,
    status:accountStatus(row,raw),
    updatedAt:iso(row?.updatedAt),
    error:text(row?.reason)||text(row?.error),
    active:row?.active===true,
    configured:row?.configured!==false,
  })).sort((left:QuotaAccount,right:QuotaAccount)=>Number(right.active)-Number(left.active)||Number(right.windows.length)-Number(left.windows.length));
  const status:QuotaStatus=disabled||raw?.disabled?'disabled':accounts.some((row:QuotaAccount)=>row.status==='fresh')?'fresh':accounts.some((row:QuotaAccount)=>row.status==='stale')?'stale':accounts.length?'collecting':'unsupported';
  return {
    sourceId,
    label:text(raw?.label,40)||sourceId,
    supported:raw?.supported!==false,
    refreshable:raw?.refreshable===true,
    refreshing:raw?.refreshing===true,
    status,
    updatedAt:iso(raw?.checkedAt),
    error:disabled?'该 Harness 已关闭':text(raw?.error),
    accounts,
  };
}

type Job={pending:boolean;error:string|null;checkedAt:string|null;refreshAt:number;failures:number};
/**
 * Single reader over the console overview with a stale-while-revalidate cache
 * and single-flight refresh per source. All callers share one sample, so the
 * phone, the web console and `/api/usage` can never disagree within a tick.
 */
export class QuotaService{
  private cache:Map<string,{value:QuotaSource;at:number}> = new Map();
  private pending:Map<string,Promise<QuotaSource>> = new Map();
  private jobs:Map<string,Job>=new Map();
  private catalogCache:{at:number;value:QuotaCatalogEntry[]}|null=null;
  constructor(
    private readonly config:ServerConfig,
    private readonly client= new LocalConsoleClient(),
    private readonly ttlMs=30000,
    private readonly clock=()=>Date.now(),
  ){}
  private ecnuCached?:{until:number;value:EcnuSample};
  private ecnuSample?:Promise<EcnuSample>;
  async ecnuDispatchSample():Promise<EcnuSample>{
    if(this.ecnuCached&&this.clock()<this.ecnuCached.until)return this.ecnuCached.value;
    if(this.ecnuSample)return this.ecnuSample;
    // The local token handshake can outlast the HTTP timeout. Bound the whole
    // lookup, and never let a late response overwrite a newer sample.
    let timer:ReturnType<typeof setTimeout>;
    const deadline=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(Error('本机额度快照读取超时')),300);
    });
    this.ecnuSample=Promise.race([
      this.client.managementRequest('/api/quota-overview/ecnu-sample',undefined,300),deadline,
    ]).then(({exhaustedUntil,availableAt,quota})=>{
      const now=this.clock();
      const exhausted=typeof exhaustedUntil==='number'&&Number.isFinite(exhaustedUntil)&&exhaustedUntil>now;
      const value:EcnuSample={
        exhausted,availableAt:typeof availableAt==='number'&&availableAt>0&&availableAt<=now?availableAt:0,
        quota:Number.isFinite(quota?.used)&&Number.isFinite(quota?.limit)&&quota.limit>0&&typeof quota.updatedAt==='string'
          ?{used:quota.used,limit:quota.limit,usedRate:quota.used/quota.limit,updatedAt:quota.updatedAt}:null,
      };
      // At reset the new window can follow an empty snapshot immediately.
      if(exhausted||value.availableAt>0)this.ecnuCached={value,until:exhausted?exhaustedUntil:now+2000};
      return value;
    }).catch(()=>{
      const value={exhausted:false,availableAt:0};
      this.ecnuCached={value,until:this.clock()+2000};
      return value;
    }).finally(()=>{clearTimeout(timer);this.ecnuSample=undefined;});
    return this.ecnuSample;
  }
  private enabled(source:string){
    // `ecnu` is a billing account rather than a harness; it stays visible while
    // any harness that can route through it is on.
    const harness=source==='agy'?'antigravity':source==='ecnu'?null:source;
    if(!harness)return ['codex','claude','antigravity','grok','deepseek','hermes','opencode','zcode','pi','commandcode','acp'].some(id=>harnessEnabled(this.config,id as any));
    return harnessEnabled(this.config,harness as any);
  }
  async catalog():Promise<{sources:QuotaCatalogEntry[]}>{
    if(this.catalogCache&&this.clock()-this.catalogCache.at<this.ttlMs)return {sources:this.catalogCache.value};
    const raw=await this.client.managementRequest('/api/quota-overview?catalog=1');
    const sources=(Array.isArray(raw?.sources)?raw.sources:[]).flatMap((row:any)=>{
      const sourceId=text(row?.source,40);if(!sourceId)return [];
      return [{sourceId,label:text(row?.label,40)||sourceId,enabled:this.enabled(sourceId),supported:row?.supported===true,refreshable:row?.refreshable===true}];
    });
    this.catalogCache={at:this.clock(),value:sources};
    return {sources};
  }
  async source(sourceId:string):Promise<QuotaSource>{
    const cached=this.cache.get(sourceId);
    if(!this.enabled(sourceId))return {sourceId,label:cached?.value.label??sourceId,supported:false,refreshable:false,refreshing:false,status:'disabled',updatedAt:null,error:'该 Harness 已关闭',accounts:[]};
    const job=this.jobs.get(sourceId);
    if(cached&&job?.pending)return this.cachedValue(cached.value,true);
    if(cached){
      const ttl=cached.value.refreshing?Math.min(this.ttlMs,1500):cached.value.error?Math.min(this.ttlMs,5000):this.ttlMs;
      if(this.clock()-cached.at<ttl)return cached.value;
    }
    const pending=this.pending.get(sourceId)??this.pendingSource(sourceId);
    return cached&&this.ttlMs>0?this.cachedValue(cached.value,true):pending;
  }
  private cachedValue(previous:QuotaSource,refreshing:boolean,error=previous.error):QuotaSource{
    return {...previous,refreshing,error,status:previous.accounts.length?'stale':refreshing?'collecting':'unsupported',
      accounts:previous.accounts.map(row=>({...row,status:'stale',error:row.error||error}))};
  }
  private pendingSource(sourceId:string):Promise<QuotaSource>{
    const job=Promise.resolve().then(async()=>{
      const previous=this.cache.get(sourceId)?.value;
      try{
        const raw=await this.client.managementRequest('/api/quota-overview?source='+encodeURIComponent(sourceId));
        const row=(Array.isArray(raw?.sources)?raw.sources:[]).find((value:any)=>value?.source===sourceId);
        if(!row)throw Error('额度来源未返回数据');
        let value=normalizeQuotaSource(row);
        if(previous?.accounts.length&&!row.disabled&&!value.accounts.length&&(value.error||value.refreshing)){
          value=this.cachedValue(previous,value.refreshing,value.error);
        }
        this.cache.set(sourceId,{value,at:this.clock()});
        return value;
      }catch(error){
        const message=error instanceof Error?error.message:'额度暂不可读取';
        if(previous){
          // Keep the last successful reading but say it is stale; never let a
          // transient console restart erase a usable quota.
          const value=this.cachedValue(previous,false,message);
          this.cache.set(sourceId,{value,at:this.clock()});
          return value;
        }
        return {sourceId,label:sourceId,supported:false,refreshable:false,refreshing:false,status:'unsupported' as const,updatedAt:null,error:message,accounts:[]};
      }finally{this.pending.delete(sourceId);}
    });
    this.pending.set(sourceId,job);
    return job;
  }
  async read(sourceId?:string){
    if(sourceId)return {sources:[await this.source(sourceId)],updatedAt:this.newIso()};
    const {sources}=await this.catalog();
    const values=await Promise.all(sources.map(row=>this.source(row.sourceId)));
    return {sources:values,updatedAt:this.newIso()};
  }
  /** Kick one background refresh; a source already refreshing is not queued twice. */
  refresh(sourceId?:string){
    const ids=sourceId?[sourceId]:[...this.cache.keys()];
    const accepted:string[]=[];
    for(const id of ids){
      const job=this.jobs.get(id);
      if(!this.enabled(id)||job?.pending)continue;
      const next:Job={pending:true,error:null,checkedAt:null,refreshAt:0,failures:job?.failures??0};
      this.jobs.set(id,next);
      accepted.push(id);
      Promise.resolve().then(()=>this.client.managementRequest('/api/quota-overview/refresh',{source:id}))
        .then(()=>{next.error=null;next.failures=0;})
        .catch(error=>{next.error=text(error?.message)||'额度刷新失败';next.failures++;})
        .finally(async()=>{
          await this.pending.get(id);
          const cached=this.cache.get(id);
          if(cached){
            if(next.error)this.cache.set(id,{value:this.cachedValue(cached.value,false,next.error),at:this.clock()});
            else cached.at=-Infinity;
          }
          next.pending=false;next.checkedAt=this.newIso();
        });
    }
    return {accepted,refused:ids.filter(id=>!accepted.includes(id))};
  }
  jobStatus(){return Object.fromEntries([...this.jobs].map(([id,job])=>[id,{refreshing:job.pending,error:job.error,checkedAt:job.checkedAt,failures:job.failures}]));}
  private newIso(){return new Date(this.clock()).toISOString();}
}
