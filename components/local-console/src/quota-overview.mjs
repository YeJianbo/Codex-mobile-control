// Read account metadata and existing quota samples. Opening the overview never
// switches a login or starts a model request; refresh is an explicit operation.
import {agyQuotaEstimates} from './agy-quota-estimate.mjs';
import {readEcnuWindowEstimate} from './ecnu-pricing.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {OpenCodeConfiguration} from './opencode-configuration.mjs';
export const QUOTA_SOURCES={codex:'Codex',agy:'Antigravity',claude:'Claude Code',zcode:'ZCode',ecnu:'ECNU',grok:'Grok',deepseek:'DeepSeek',hermes:'Hermes',opencode:'OpenCode'};
// 90 days of ten-minute samples from three sources is ~130k rows, so the old
// 4000-row cap would start discarding history once background sampling runs.
const HISTORY_MAX_ROWS=150000;
const text=value=>typeof value==='string'?value.slice(0,300):null;
const percent=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=100?value:null;
const roundCredits=value=>Math.round(value*100)/100;
const roundHundredth=value=>Math.round(value*100)/100;
const finiteAmount=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const iso=value=>{
  if(value==null||value==='')return null;
  const time=typeof value==='number'?(value<1e12?value*1000:value):Date.parse(value);
  return Number.isFinite(time)?new Date(time).toISOString():null;
};
/**
 * Converts the machine-priced sample into the window's token capacity. The
 * ratio comes only from priced samples (observed model and peak/off-peak
 * mix); the remaining side is driven by the school's raw remaining credits —
 * never the rounded percentage — and a real zero stays a zero even while
 * samples are still collecting. Unknown values stay null instead of zero.
 * The top-level numbers price the observed peak/off-peak mix; scenarioOffPeak
 * and scenarioPeak re-price the same sample under one fixed billing window,
 * keeping the model, cache and input/output mix identical.
 */
function ecnuEstimatePayload(estimate,window){
  const limit=finiteAmount(window.limit),used=finiteAmount(window.used);
  const remaining=finiteAmount(window.remaining)??(limit!==null&&used!==null?Math.max(0,limit-used):null);
  const sampleTokens=estimate.sampleTokens>0?estimate.sampleTokens:null;
  const sampleCredits=estimate.credits>0?estimate.credits:null;
  const convertible=sampleTokens!==null&&sampleCredits!==null;
  const tokens=convertible&&limit!==null?Math.round(limit*sampleTokens/sampleCredits):null;
  const remainingTokens=remaining!==null&&(remaining===0||convertible)
    ?Math.round(remaining*(convertible?sampleTokens/sampleCredits:1)):null;
  const payload={state:convertible?'estimated':'collecting',basis:'observed-mix',tokens,remainingTokens,
    sampleTokens:convertible?sampleTokens:null,
    credits:convertible?roundCredits(sampleCredits):null,
    requests:convertible?estimate.requests:0,
    partial:estimate.partial,unpriced:estimate.unpriced,missingSources:estimate.missingSources,
    sampleSince:new Date(estimate.since).toISOString(),sampleUntil:new Date(estimate.until).toISOString(),
    actual:typeof window.used==='number'?window.used:null};
  if(!convertible)return payload;
  const scenario=credits=>({
    creditsPerMillion:roundHundredth(credits/sampleTokens*1e6),
    tokens:limit!==null?Math.round(limit*sampleTokens/credits):null,
    remainingTokens:remaining!==null?Math.round(remaining*sampleTokens/credits):null});
  return {...payload,
    scenarioOffPeak:scenario(estimate.scenarioOffPeakCredits),
    scenarioPeak:scenario(estimate.scenarioPeakCredits),
    peakCredits:roundCredits(estimate.peakCredits),offPeakCredits:roundCredits(estimate.offPeakCredits),
    peakTokens:Math.round(estimate.peakTokens),offPeakTokens:Math.round(estimate.offPeakTokens),
    peakRequests:estimate.peakRequests,offPeakRequests:estimate.offPeakRequests,
    inputTokens:Math.round(estimate.inputTokens),cacheTokens:Math.round(estimate.cacheTokens),outputTokens:Math.round(estimate.outputTokens),
    effectiveCreditsPerMillion:roundHundredth(sampleCredits/sampleTokens*1e6),
    models:Object.fromEntries(Object.entries(estimate.models).map(([model,row])=>
      [model,{tokens:Math.round(row.tokens),requests:row.requests,credits:roundCredits(row.credits)}]))};
}
export function quotaWindow(value,label){
  if(!value||typeof value!=='object')return null;
  const used=percent(value.usedPercent??value.used_percent),remaining=percent(value.remainingPercent)??(used===null?null:100-used);
  if(remaining===null)return null;
  return {name:text(value.name)||label||text(value.window)||'额度',remainingPercent:remaining,resetsAt:iso(value.resetsAt??value.reset_at??value.resets_at),...(typeof value.detail==='string'&&value.detail?{detail:text(value.detail)}:{})};
}
const windows=values=>values.flatMap(([value,label])=>{const row=quotaWindow(value,label);return row?[row]:[];});
export function agyOverviewWindows(values){
  const seen=new Set();
  return values.flatMap(value=>{
    const row=quotaWindow(value);if(!row)return [];
    if(Date.parse(row.resetsAt)===0)row.resetsAt=null;
    // Only provider-issued pool IDs establish shared quota; matching balances
    // and reset times alone do not establish a relationship between models.
    if(!value.poolId)return [row];
    const key=JSON.stringify([value.poolId,value.window,row.remainingPercent,row.resetsAt]);
    if(seen.has(key))return [];seen.add(key);
    const group=(text(value.group)||row.name).replace(/\s+models$/i,'').replace(/\s+and\s+/gi,' / ');
    const window=value.window==='weekly'?'7d':text(value.window);
    return [{...row,name:window?`${group} · ${window}`:group,poolId:text(value.poolId),group:text(value.group),window:text(value.window),description:text(value.description)}];
  });
}
const account=(row,extra={})=>({id:text(row.id),label:text(row.alias)||text(row.email)||text(row.identity)||text(row.name)||'当前账号',
  active:row.active===true,plan:text(row.plan),configured:row.configured!==false,updatedAt:null,windows:[],...extra});
function latestSamples(points,id){
  const own=points.filter(point=>point.accountId===id).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
  return {latest:own.at(-1),success:own.findLast(point=>point.status!=='unavailable'&&point.windows?.length)};
}
export class QuotaOverview{
  constructor({store,usage,agy,claude,zcode,ecnu,opencode,refreshAgy,agyUsage,home=process.env.USERPROFILE||'',profileHome=os.homedir(),historyFile=null,now=()=>Date.now(),disabled=()=>new Set(),readTimeoutMs=800}){
    Object.assign(this,{store,usage,agy,claude,zcode,ecnu,opencode,agyUsage,home,profileHome,now,readTimeoutMs});this.jobs=new Map();this.snapshots=new Map();this.ecnuEstimates=new Map();
    // Rolling quota history for sources without a native time-series log
    // (zcode, ecnu, opencode). Persist only when given store.dir or explicit
    // historyFile so isolated unit tests without storage do not mutate USERPROFILE.
    this.historyFile=historyFile||(store?.dir?path.join(store.dir,'quota-source-history.jsonl'):null);
    this._sourceHistory=null;
    this._needsSourceCompaction=false;
    // Harness switches: a switched-off harness contributes no sampling, no
    // refresh job and no history. `disabled` is re-read on every call so a
    // switch flipped in the gateway takes effect without a console restart.
    this.disabledSources=disabled;
    this.refreshers={codex:()=>usage.refresh(),agy:refreshAgy,claude:()=>claude.refresh('current').then(value=>{if(value.sample?.status!=='ok')throw Error(value.message||'Claude 额度读取失败');})};
    if(zcode)this.refreshers.zcode=()=>zcode.refresh();
    if(ecnu)this.refreshers.ecnu=()=>ecnu.refresh();
    if(opencode)this.refreshers.opencode=()=>opencode.refresh();
  }
  _loadSourceHistory(){
    if(this._sourceHistory)return this._sourceHistory;
    const cutoff=this.now()-90*86400000;
    let items=[],needsCompaction=false;
    if(this.historyFile&&fs.existsSync(this.historyFile)){
      try{
        const lines=fs.readFileSync(this.historyFile,'utf8').split(/\r?\n/).filter(Boolean);
        items=lines.flatMap(line=>{
          try{const row=JSON.parse(line);return row&&row.sourceId&&Number.isFinite(Date.parse(row.at))&&Date.parse(row.at)>=cutoff?[row]:[];}
          catch{return [];}
        });
        if(items.length<lines.length)needsCompaction=true;
      }catch{items=[];}
    }
    this._needsSourceCompaction=needsCompaction;
    this._sourceHistory=items;
    return items;
  }
  _recordSourceSamples(sourceId,rows){
    if(!['zcode','ecnu','opencode'].includes(sourceId)||!Array.isArray(rows)||!rows.length)return;
    const history=this._loadSourceHistory();
    const now=this.now();
    const cutoff=now-90*86400000;
    const appended=[];
    const signature=list=>JSON.stringify((list||[]).map(w=>[w.key||w.name||'',w.remainingPercent,w.resetsAt||null]));
    for(const row of rows){
      if(!row||row.stale)continue;
      const win=(row.windows||[]).flatMap(w=>{
        const remaining=percent(w?.remainingPercent);
        if(remaining===null)return [];
        const label=text(w.name)||text(w.label)||'额度';
        return [{key:text(w.poolId)||text(w.key)||label,label,durationMins:Number.isFinite(w.durationMins)?w.durationMins:null,remainingPercent:remaining,resetsAt:iso(w.resetsAt),poolId:text(w.poolId)}];
      });
      if(!win.length)continue;
      const accountId=text(row.id)||sourceId;
      const atMs=Date.parse(row.updatedAt||'')||now;
      const at=new Date(atMs).toISOString();
      const prev=history.findLast(item=>item.sourceId===sourceId&&item.accountId===accountId);
      if(prev){
        const prevAt=Date.parse(prev.at);
        if(Math.abs(atMs-prevAt)<300000&&signature(prev.windows)===signature(win))continue;
      }
      const entry={sourceId,accountId,at,windows:win,status:'fresh',error:null};
      history.push(entry);appended.push(entry);
    }
    if(!appended.length||!this.historyFile)return;
    try{
      fs.mkdirSync(path.dirname(this.historyFile),{recursive:true});
      // Retention is by age, not by a small fixed row cap: three sources
      // sampled every ten minutes produce ~130k rows over 90 days, and a
      // row cap silently deleted the oldest half of a 7-day chart, which
      // rendered as missing middle samples.
      if(this._needsSourceCompaction||history.length>HISTORY_MAX_ROWS||history.some(item=>Date.parse(item.at)<cutoff)){
        const trimmed=history.filter(item=>Date.parse(item.at)>=cutoff).slice(-HISTORY_MAX_ROWS);
        this._sourceHistory=trimmed;
        this._needsSourceCompaction=false;
        fs.writeFileSync(this.historyFile,trimmed.map(item=>JSON.stringify(item)).join('\n')+(trimmed.length?'\n':''));
      }else{
        fs.appendFileSync(this.historyFile,appended.map(item=>JSON.stringify(item)).join('\n')+'\n');
      }
    }catch{/* Best-effort rolling trend cache. */}
  }
  // Background sampling for sources without a native time-series log. The UI
  // only recorded a sample when someone opened the page, which left multi-hour
  // holes in the curve; a fixed tick keeps the series continuous.
  async sampleSources(sources=['zcode','ecnu','opencode']){
    const sampled=[];
    for(const id of sources){
      if(!this.refreshers[id]||!this.enabled(id))continue;
      try{await this.snapshot(id);sampled.push(id);}catch{/* One source failing must not stop the others. */}
    }
    return sampled;
  }
  enabled(source){return !this.disabledSources().has(source);}
  invalidate(source){this.snapshots.delete(source);this.jobs.delete(source);}
  catalog(){
    return {sources:Object.entries(QUOTA_SOURCES).map(([source,label])=>({source,label,enabled:this.enabled(source),supported:!!this.refreshers[source],refreshable:!!this.refreshers[source]}))};
  }
  async forHarness(harness){
    if(!['pi','opencode','zcode'].includes(harness))throw Error('额度执行器无效');
    const found=new Set();
    const endpoint=value=>{
      if(typeof value!=='string')return;
      let url;try{url=new URL(value);}catch{return;}
      const host=url.hostname.toLowerCase();
      if(host==='ecnu.edu.cn'||host.endsWith('.ecnu.edu.cn'))found.add('ecnu');
      if((host==='opencode.ai'||host.endsWith('.opencode.ai'))&&/^\/zen\/go(?:\/|$)/.test(url.pathname))found.add('opencode');
    };
    const json=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}catch(error){if(error.code==='ENOENT')return {};throw Error('无法读取执行器供应商配置');}};
    if(harness==='pi'){
      const config=json(path.join(process.env.PI_CODING_AGENT_DIR||path.join(this.profileHome,'.pi','agent'),'models.json'));
      for(const provider of Object.values(config.providers||{}))endpoint(provider?.baseUrl);
    }else if(harness==='opencode'){
      const {config,auth}=new OpenCodeConfiguration({home:this.profileHome}).live();
      for(const [id,provider] of Object.entries(config.provider||config.providers||{})){
        if(config.disabled_providers?.includes(id)||Array.isArray(config.enabled_providers)&&!config.enabled_providers.includes(id))continue;
        endpoint(provider?.options?.baseURL||provider?.options?.baseUrl||provider?.baseURL||provider?.baseUrl);
      }
      if(auth['opencode-go']&&!config.disabled_providers?.includes('opencode-go')&&(!Array.isArray(config.enabled_providers)||config.enabled_providers.includes('opencode-go')))found.add('opencode');
    }else if(harness==='zcode'){
      const config=json(process.env.ZCODE_PROVIDER_CONFIG_FILE||path.join(process.env.ZCODE_DATA_BASE_DIR||this.profileHome,'.zcode','v2','provider_config.json'));
      for(const provider of config.config?.providerConfigRules?.providerRules||[])endpoint(provider.config?.api?.baseUrl||provider.config?.api?.baseURL);
    }
    const sources=await Promise.all([...found].map(async source=>(await this.read(source)).sources[0]));
    return {sources,updatedAt:this.now()};
  }
  async accounts(source){
    if(source==='zcode'){const rows=this.zcode?await this.zcode.accounts():[];this._recordSourceSamples('zcode',rows);return rows;}
    if(source==='ecnu'){
      const rawRows=this.ecnu?await this.ecnu.accounts():[];
      // The school reports the credits it charged for the window. The local
      // index prices the same calls from this machine, which shows the
      // peak/off-peak split and how much of the window has no local record.
      // Retained rows carry no account identity, so the two totals are shown
      // side by side and never subtracted into one "difference".
      const now=this.now();
      const rows=await Promise.all(rawRows.map(async row=>({...row,windows:await Promise.all((row.windows||[]).map(async window=>{
        const since=Date.parse(window.startedAt),resetAt=Date.parse(window.resetsAt);
        if(!Number.isFinite(since)||since>=now)return window;
        const key=JSON.stringify([since,resetAt]);
        let entry=this.ecnuEstimates.get(key);
        if(!entry||now-entry.at>=60000){
          entry={at:now,value:readEcnuWindowEstimate(this.home,since,Number.isFinite(resetAt)?Math.min(resetAt,now):now).catch(()=>null)};
          this.ecnuEstimates.set(key,entry);
          if(this.ecnuEstimates.size>8)this.ecnuEstimates.delete(this.ecnuEstimates.keys().next().value);
        }
        const estimate=await entry.value;
        if(!estimate)return window;
        return {...window,estimate:ecnuEstimatePayload(estimate,window)};
      }))})));
      this._recordSourceSamples('ecnu',rows);
      return rows;
    }
    if(source==='opencode'){const rows=this.opencode?await this.opencode.accounts():[];this._recordSourceSamples('opencode',rows);return rows;}
    if(source==='codex'){
      const state=this.store.accounts(),live=state.liveUsage,savedCredits=this.usage.creditSnapshots?.();
      const items=[...state.items];
      if(state.hasLogin&&!items.some(row=>row.active))items.unshift({id:'current',email:state.email,active:true});
      return items.map(row=>{
        const current=row.active&&live?live:null;
        return account(row,{configured:row.active?state.hasLogin:true,plan:text(current?.plan)||text(row.plan),updatedAt:iso(current?.at||row.updatedAt),
          stale:row.active&&!!this.usage.lastError,reason:row.active?text(this.usage.lastError):null,
          credits:current?current.credits??null:savedCredits?.get(row.id)?.credits??null,
          creditsUpdatedAt:current?.at||iso(savedCredits?.get(row.id)?.at),subscriptionEstimate:current?.subscriptionEstimate??null,
          windows:windows([[current?current.primary:row.primary,'5h'],[current?current.secondary:row.secondary,'7d']])});
      });
    }
    if(source==='agy'){
      const state=await this.agy.list(),points=this.agy.history({days:90}).points,items=[...state.items];
      if(state.current.configured&&!items.some(row=>row.active))items.unshift({id:state.current.quotaAccountId||'current',email:state.current.email,active:true});
      if(state.desktop?.configured&&!items.some(row=>row.id===state.desktop.quotaAccountId))items.unshift({id:state.desktop.quotaAccountId,email:state.desktop.email,desktopActive:true});
      // Older AGY samples without an imported owner remain explicitly unassigned.
      // They must not be attributed to whichever login happens to be current.
      if(points.some(point=>point.accountId==null))items.push({id:'unassigned',name:'未关联账号的记录',active:false});
      return items.map(row=>{
        const targets=[...(row.active?['cli']:[]),...(row.desktopActive?['desktop']:[])];
        const usageLabel=targets.map(id=>state.targets?.find(target=>target.id===id)?.name||(id==='desktop'?'桌面端':'AGY CLI')).join(' · ');
        const {latest,success}=latestSamples(points,row.id==='unassigned'?null:row.id);
        const job=this.jobs.get(source);
        const targetErrors=targets.map(target=>job?.targetErrors?.[target]||(target==='cli'?text(state.current.error):null));
        const error=(targets.length?job?.error||(targetErrors.every(Boolean)?targetErrors[0]:null):null)||
          (latest?.status==='unavailable'?text(latest.reason)||'额度刷新失败':null);
        let estimates=new Map();
        if(targets.length&&row.id!=='unassigned'&&this.agyUsage&&!state.systemModels?.length){
          const recent=points.filter(point=>Date.parse(point.at)>=this.now()-7*86400000);
          estimates=agyQuotaEstimates(recent,row.id,(start,end)=>{
            const index=this.agyUsage();index.refresh();
            return index.db.prepare('SELECT data FROM usage WHERE time>? AND time<=?').all(start,end).map(item=>JSON.parse(item.data));
          });
        }
        const legacy=!!success?.windows?.length&&!success.windows.some(window=>window.poolId);
        const expired=!!success?.windows?.some(window=>{const reset=Date.parse(window.resetsAt);return reset>0&&reset<=this.now();});
        const resultWindows=agyOverviewWindows(legacy?[]:success?.windows||[]).map(window=>{
          const original=success?.windows?.find(item=>item.poolId===window.poolId&&item.window===window.window&&iso(item.resetsAt)===window.resetsAt);
          if(!original?.poolId)return window;
          const sample=estimates.get(JSON.stringify([original.poolId,original.window,original.resetsAt]));
          if(!sample||!(sample.percent>=1)||!(sample.tokens>0))return {...window,estimate:{state:'collecting'}};
          // Total and remaining pool capacity extrapolate the observed sample
          // against the provider's own percent drop and remaining percent; the
          // blended unit price uses only the priced share of the sample.
          const tokens=sample.tokens*100/sample.percent;
          return {...window,estimate:{state:'estimated',
            tokens:Math.round(tokens),
            remainingTokens:percent(window.remainingPercent)!==null?Math.round(Math.max(0,tokens*window.remainingPercent/100)):null,
            usd:sample.priced?sample.usd*100/sample.percent:null,
            usdPerMillion:sample.pricedTokens>0?roundHundredth(sample.usd/sample.pricedTokens*1e6):null,
            sampleTokens:Math.round(sample.tokens),requests:sample.requests,intervals:sample.intervals,
            partial:sample.partial}};
        });
        return account(row,{active:targets.length>0,targets,usageLabel,disabled:row.disabled===true,updatedAt:iso(success?.at),cached:true,
          stale:!!success&&(!!error||legacy||expired),reason:error||(legacy?'旧版逐模型记录，请在该账号下刷新额度':expired?'额度记录已过期，请刷新':null),
          windows:resultWindows});
      });
    }
    if(source==='claude'){
      const state=await this.claude.list(),points=this.claude.history(),items=[...state.items];
      if(!items.some(row=>row.active))items.unshift({...state.current,id:state.currentAccountId||'current',active:true});
      return items.map(row=>{
        const {success}=latestSamples(points,row.id);
        const local=row.active?state.currentUsage:null;
        const sample=local||success;
        const pastReset=sample?.windows.some(window=>Date.parse(window.resetsAt)<=this.now());
        return account(row,{updatedAt:iso(sample?.at),cached:!!sample,stale:!!sample&&(!local||pastReset),
          reason:pastReset?'额度窗口已重置':text(row.active?state.current.usageReason:row.usageReason),
          windows:windows((sample?.windows||[]).map(value=>[value,value.name]))});
      });
    }
    return [];
  }
  snapshot(source){
    // AGY's native identity read starts a Windows credential helper. Share it
    // across clients and job polling instead of spawning it every two seconds.
    if(source==='codex')return this.accounts(source);
    const previous=this.snapshots.get(source);
    if(previous?.pending)return previous.value?Promise.resolve(previous.value):previous.pending;
    if(previous&&previous.until>this.now())return Promise.resolve(previous.value);
    const entry={until:0,value:previous?.value,error:previous?.error,checkedAt:previous?.checkedAt||null};this.snapshots.set(source,entry);
    entry.pending=Promise.resolve().then(()=>this.accounts(source)).then(value=>{entry.value=value;entry.error=null;entry.checkedAt=new Date(this.now()).toISOString();entry.until=this.now()+15000;return value;}).catch(error=>{
      if(!entry.value)throw error;
      entry.until=this.now()+5000;entry.error='账号信息暂不可读取';entry.checkedAt=new Date(this.now()).toISOString();
      entry.value=entry.value.map(row=>({...row,stale:true,reason:row.reason||entry.error}));return entry.value;
    }).finally(()=>{entry.pending=null;});
    return entry.value?Promise.resolve(entry.value):entry.pending;
  }
  async read(source='all'){
    if(source!=='all'&&!Object.hasOwn(QUOTA_SOURCES,source))throw Error('额度来源无效');
    const ids=source==='all'?Object.keys(QUOTA_SOURCES):[source];
    const withTimeout=promise=>{
      if(!Number.isFinite(this.readTimeoutMs)||this.readTimeoutMs<=0)return promise;
      let timer;
      const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout')),this.readTimeoutMs);});
      return Promise.race([promise,timeout]).finally(()=>clearTimeout(timer));
    };
    const sources=await Promise.all(ids.map(async id=>{
      const job=this.jobs.get(id),base={source:id,label:QUOTA_SOURCES[id],refreshable:!!this.refreshers[id],refreshing:!!job?.pending,
        checkedAt:job?.checkedAt||null,error:job?.error||null,enabled:this.enabled(id),accounts:[],...(job?.targetErrors?{targetErrors:job.targetErrors}:{})};
      // A disabled harness is reported as such instead of being sampled: the
      // point of the switch is that no background read touches it.
      if(!this.enabled(id))return {...base,supported:!!this.refreshers[id],disabled:true};
      // While a refresh (job) or a read (snapshot) is in flight the client
      // should see "refreshing" plus the last good sample, never a hard
      // failure from a previous attempt: job/error from the last completed
      // attempt and the retained snapshot error are suppressed until the
      // in-flight work settles. Only a settled failure surfaces `error`.
      const latestCheckedAt=rows=>{
        const sampled=(rows||[]).reduce((latest,row)=>{
          const at=Date.parse(row?.updatedAt||'');
          return Number.isFinite(at)&&at>latest?at:latest;
        },0);
        return job?.checkedAt||this.snapshots.get(id)?.checkedAt||(sampled?new Date(sampled).toISOString():null);
      };
      const byActive=(a,b)=>Number(b.active)-Number(a.active);
      try{
        const cached=this.snapshots.get(id)?.value;
        const rows=await withTimeout(job?.pending&&cached?Promise.resolve(cached):this.snapshot(id));
        const snapshot=this.snapshots.get(id);
        const refreshing=!!(job?.pending||snapshot?.pending);
        // Cached rows keep the per-account stale flags accounts() computed
        // (expired windows, unavailable latest sample); a blanket stale
        // marker for "refresh in flight" is what made clients report a
        // healthy source as unavailable.
        const accounts=[...rows].sort(byActive);
        return {...base,refreshing,checkedAt:latestCheckedAt(accounts),error:refreshing?null:(job?.error||snapshot?.error||null),accounts,supported:!!this.refreshers[id]};
      }catch(error){
        const cached=this.snapshots.get(id)?.value;
        const slow=error?.message==='timeout';
        const refreshing=!!(job?.pending||this.snapshots.get(id)?.pending);
        const reason=slow?'该来源响应较慢，可单独刷新':'账号信息暂不可读取';
        if(cached?.length){
          if(refreshing){
            return {...base,refreshing:true,checkedAt:latestCheckedAt(cached),error:null,accounts:[...cached].sort(byActive),supported:!!this.refreshers[id]};
          }
          return {...base,refreshing:false,checkedAt:latestCheckedAt(cached),error:job?.error||reason,accounts:[...cached].map(row=>({...row,stale:true,reason:row.reason||reason})).sort(byActive),supported:!!this.refreshers[id]};
        }
        return {...base,refreshing,checkedAt:latestCheckedAt([]),error:refreshing?null:reason,supported:!!this.refreshers[id]};
      }
    }));
    return {sources,updatedAt:this.now()};
  }
  refresh(source='all'){
    if(source!=='all'&&!Object.hasOwn(this.refreshers,source))throw Error('此来源暂不支持额度刷新');
    const ids=(source==='all'?Object.keys(this.refreshers):[source]).filter(id=>this.enabled(id));
    if(!ids.length)throw Error('该来源对应的 Harness 已关闭');
    for(const id of ids){
      if(this.jobs.get(id)?.pending)continue;
      // Preserve the previous completion time so clients keep showing when
      // the data was last checked throughout the new refresh.
      const job={pending:true,error:null,checkedAt:this.jobs.get(id)?.checkedAt||null};this.jobs.set(id,job);
      Promise.resolve().then(()=>this.refreshers[id]()).then(errors=>{if(id==='agy'&&errors)job.targetErrors=errors;}).catch(error=>{job.error=text(error.message)||'额度刷新失败';})
        .then(async()=>{
          if(id==='codex'||this.jobs.get(id)!==job)return;
          await this.snapshots.get(id)?.pending?.catch(()=>{});
          if(this.jobs.get(id)!==job)return;
          const previous=this.snapshots.get(id);
          if(previous)previous.until=0;
          const reading=this.snapshot(id);
          await (this.snapshots.get(id)?.pending??reading);
        }).catch(error=>{job.error||=text(error.message)||'额度读取失败';})
        .finally(()=>{job.pending=false;job.checkedAt=new Date(this.now()).toISOString();});
    }
    return {accepted:true,sources:source==='all'?Object.keys(this.refreshers):[source]};
  }
  _agyHistoryEntries(){
    const agy=this.agy,file=agy?.historyFile;
    if(typeof file!=='string')return this._transformAgyHistory(agy.history({days:90}));
    let stamp;try{const s=fs.statSync(file);stamp=`${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;}catch{stamp=null;}
    const cached=this._agyHistoryCache;
    if(stamp&&cached&&cached.file===file&&cached.stamp===stamp)return cached.entries;
    // The history file is a single rewritten JSON document; cache its parsed
    // projection until the file stamp changes, then filter the window per call.
    const entries=this._transformAgyHistory(agy.history({days:90}));
    if(stamp)this._agyHistoryCache={file,stamp,entries};
    return entries;
  }
  _transformAgyHistory(raw){
    const entries=[];
    for(const point of raw?.points||[]){
      const at=Date.parse(point.at);if(!Number.isFinite(at))continue;
      entries.push({accountId:point.accountId??null,atMs:at,point:{sourceId:'agy',accountId:point.accountId??null,at:new Date(at).toISOString(),windows:(point.windows||[]).flatMap(window=>{
        const remaining=percent(window.remainingPercent);if(remaining===null)return [];
        return [{key:window.poolId?`${window.poolId}:${window.window||''}`:(window.name||'quota'),label:window.name||'额度',durationMins:null,remainingPercent:remaining,resetsAt:iso(window.resetsAt),poolId:window.poolId??null}];
      }),status:point.status==='unavailable'?'stale':'fresh',error:text(point.reason)}});
    }
    return entries;
  }
  _claudeHistoryEntries(){
    const claude=this.claude,file=claude?.historyFile;
    if(typeof file!=='string')return this._transformClaudeHistory(claude.history());
    let stamp;try{const s=fs.statSync(file);stamp=`${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;}catch{stamp=null;}
    const cached=this._claudeHistoryCache;
    if(stamp&&cached&&cached.file===file&&cached.stamp===stamp)return cached.entries;
    const entries=this._transformClaudeHistory(claude.history());
    if(stamp)this._claudeHistoryCache={file,stamp,entries};
    return entries;
  }
  _transformClaudeHistory(raw){
    const entries=[];
    for(const point of raw||[]){
      const at=Date.parse(point.at);if(!Number.isFinite(at))continue;
      entries.push({accountId:point.accountId??null,atMs:at,point:{sourceId:'claude',accountId:point.accountId??null,at:new Date(at).toISOString(),windows:(point.windows||[]).flatMap(window=>{
        const remaining=percent(window.remainingPercent);if(remaining===null)return [];
        return [{key:window.name||'quota',label:window.name||'额度',durationMins:null,remainingPercent:remaining,resetsAt:iso(window.resetsAt),poolId:null}];
      }),status:point.status==='ok'?'fresh':'stale',error:text(point.reason)}});
    }
    return entries;
  }
  _codexHistoryEntries(key,count){
    let series;try{series=this.usage.history(key,count);}catch{return [];}
    const entries=[];
    for(const sample of series?.points||[]){
      const at=Number(sample.timestamp)*1000;
      if(!Number.isFinite(at))continue;
      const created=new Date(at).toISOString();
      const rows=[['会话额度',300,sample.primary],['每周额度',10080,sample.secondary]];
      const windows=rows.flatMap(([label,duration,used])=>percent(used)===null?[]:[{key:`${label}:${duration}m`,label,durationMins:duration,remainingPercent:100-percent(used),resetsAt:null,poolId:null}]);
      if(windows.length)entries.push({accountId:key,atMs:Date.parse(created),point:{sourceId:'codex',accountId:key,at:created,windows,status:'fresh',error:null}});
    }
    return entries;
  }
  _sourceHistoryView(){
    const history=this._loadSourceHistory(),cached=this._sourceHistoryViewCache;
    if(cached&&cached.history===history&&cached.length===history.length)return cached.bySource;
    const bySource=new Map();
    for(const point of history){
      const at=Date.parse(point.at);if(!Number.isFinite(at))continue;
      let list=bySource.get(point.sourceId);if(!list)bySource.set(point.sourceId,list=[]);
      list.push({accountId:point.accountId??null,atMs:at,point});
    }
    this._sourceHistoryViewCache={history,length:history.length,bySource};
    return bySource;
  }
  /**
   * Unified trend samples for the Web chart and the phone.
   *
   * Each provider keeps its own history file (Codex JSONL, AGY points, Claude
   * points). They are read here and projected into one row shape so a caller
   * never has to know which provider produced a point. Sources without a real
   * series are omitted rather than answered with synthetic zeros.
   */
  async history({source='all',accountId=null,days=7}={}){
    const count=Math.max(1,Math.min(90,Number(days)||7)),since=this.now()-count*86400000;
    const wanted=source==='all'?['codex','agy','claude','zcode','opencode','ecnu'].filter(id=>this.enabled(id)):[source];
    const entries=[],counts=new Map();
    const add=(id,list)=>{
      let added=0;
      for(const entry of list){
        if(accountId&&entry.accountId!==accountId)continue;
        if(entry.atMs<since)continue;
        entries.push(entry);added++;
      }
      counts.set(id,(counts.get(id)||0)+added);
    };
    for(const id of wanted){
      if(!this.enabled(id))continue;
      if(id==='agy')add(id,this._agyHistoryEntries());
      else if(id==='claude')add(id,this._claudeHistoryEntries());
      else if(id==='codex'){
        // Codex keeps five-minute samples per account key. Read the requested
        // account's series (or the current account) and project each sample
        // into the same window shape the live overview uses.
        const keys=accountId?[accountId]:this.store.accounts().items.map(row=>row.id).filter(Boolean);
        for(const key of keys)add(id,this._codexHistoryEntries(key,count));
      }else if(['zcode','ecnu','opencode'].includes(id)){
        let list=this._sourceHistoryView().get(id)||[];
        if(!list.some(entry=>entry.atMs>=since)){try{await this.snapshot(id);}catch{}list=this._sourceHistoryView().get(id)||[];}
        add(id,list);
      }
    }
    entries.sort((a,b)=>a.atMs-b.atMs);
    const points=entries.map(entry=>entry.point);
    return {sources:wanted.map(id=>({sourceId:id,samples:counts.get(id)||0})),days:count,points,
      note:'趋势只包含各来源真实采集到的样本；没有历史序列的来源不会出现在这里。'};
  }
}
