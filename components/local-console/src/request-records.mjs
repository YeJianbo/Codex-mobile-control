import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {calendarRange,normalizeAnalyticsTier} from './analytics-core.mjs';
import {estimateTokenCost,pricingVersion} from './token-pricing.mjs';
import {agyPrice} from './agy-usage.mjs';
import {ecnuQuote,deepseekReference,glmQuote,longcatQuote,museQuote} from './harness-usage.mjs';
import {nativeSessionGroups} from './native-speed.mjs';
import {readRetentionDays,retentionCutoff} from './request-retention.mjs';
import {zcodeApiType} from './zcode-provider-api.mjs';

export const REQUEST_SOURCES=['codex','router','agy','claude','zcode','grok','hermes','deepseek','opencode','pi','research'];
const sessionPredicate=(column,ids)=>ids.length?{sql:` AND ${column} IN (${ids.map(()=>'?').join(',')})`,args:ids}:{sql:' AND 0',args:[]};
function agySessionFiles(db,ids){
 const names=new Set(ids.map(id=>id+'.db'));
 const hasFiles=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='files'").get();
 return db.prepare(hasFiles?'SELECT path AS file FROM files':'SELECT DISTINCT file FROM usage').all()
   .map(row=>row.file).filter(file=>names.has(file.split(/[\\/]/).at(-1)));
}
const number=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const text=value=>typeof value==='string'?value.slice(0,300):null;
// Wire protocols are recorded with provider-specific names; the console shows one label per family.
const API_PROTOCOLS={
  'openai-responses':'response','responses':'response','codex_responses':'response','response':'response',
  'openai-completions':'completion','completions':'completion','chat_completions':'completion','chat-completions':'completion','completion':'completion',
  'anthropic-messages':'anthropic','anthropic_messages':'anthropic','messages':'anthropic','anthropic':'anthropic',
  'google-generative-ai':'gemini','gemini':'gemini'
};
/**
 * Label the wire protocol a request actually used.
 * Evidence order: the API the harness recorded for the call, the relay resource,
 * the upstream endpoint a native reader saved, then the provider name. Sources
 * whose protocol is fixed by the vendor (Codex, Claude Code, AGY) fall back to
 * their own default; anything else stays `unknown` instead of claiming a
 * protocol nobody recorded.
 */
export function protocolFor({api,resource,endpoint,provider,source}={}){
  const value=key=>typeof key==='string'?key.trim().toLowerCase():'',
    known=key=>value(key)&&Object.hasOwn(API_PROTOCOLS,value(key))?API_PROTOCOLS[value(key)]:null,
    inferred=key=>{
      const hint=value(key);
      if(!hint)return null;
      // /chat/completions is checked first: "completions" also appears in it.
      if(hint.includes('chat/completions')||hint.includes('chat_completions')||hint.includes('openai-completions'))return 'completion';
      if(hint.includes('messages')||hint.includes('anthropic'))return 'anthropic';
      if(hint.includes('responses')||hint.includes('codex_responses')||hint.includes('openai-responses'))return 'response';
      if(hint.includes('gemini')||hint.includes('generatecontent'))return 'gemini';
      return null;
    };
  for(const evidence of [api,resource,endpoint,provider]){
    const protocol=known(evidence)||inferred(evidence);
    if(protocol)return protocol;
  }
  if(source==='claude')return 'anthropic';
  if(source==='agy')return 'gemini';
  if(source==='codex'||source==='router')return 'response';
  return 'unknown';
}
const knownPrice=(row,basis,now=Date.now())=>[row.input,row.cached,row.output].every(value=>number(value)!==null)?estimateTokenCost(row,basis,now):null;
const compare=(a,b)=>b.time-a.time||(b.id<a.id?-1:b.id>a.id?1:0);
// The harness and the gateway meter the same call independently, so the
// counts differ by a few hundred tokens. Accept a 2% band. An identical
// token/cache fingerprint is conclusive on its own, which matters because the
// two clocks can be a whole generation apart (the gateway logs the request
// start, the transcript the final token event).
const baseModel=model=>String(model||'').replace(/^[^:]{1,80}::/,'');
const closeTokens=(a,b)=>a!==null&&b!==null&&Math.abs(a-b)<=Math.max(64,Math.max(a,b)*0.02);
/**
 * Pair native rows with gateway rows for a whole conversation range. The exact
 * fingerprint is looked up through a disjoint-set "next unused slot", so a
 * dense range does not rescan every earlier router row; the 2% fallback only
 * scans the eight-second window it can match. This is the same pairing rule as
 * the paginated list's `mergeRouter`, but without an O(n²) find over the range.
 */
function mergeSummaryRows(nativeRows,routerRows){
  const items=routerRows.map(row=>({row,used:false})).sort((a,b)=>a.row.time-b.row.time),
    exact=new Map();
  for(const item of items){const row=item.row;
    if(!row.sessionId||[row.inputTokens,row.outputTokens,row.cachedTokens].some(value=>value===null))continue;
    const key=JSON.stringify([row.sessionId,baseModel(row.model),row.inputTokens,row.outputTokens,row.cachedTokens]);
    let list=exact.get(key);if(!list)exact.set(key,list=[]);list.push(item);
  }
  const states=new Map([...exact].map(([key,list])=>[key,{list,parent:list.map((_,index)=>index).concat(list.length)}])),
    find=(state,index)=>{let root=index;while(state.parent[root]!==root)root=state.parent[root];while(state.parent[index]!==index){const next=state.parent[index];state.parent[index]=root;index=next;}return root;},
    lower=(list,time)=>{let low=0,high=list.length;while(low<high){const mid=(low+high)>>1;if(list[mid].row.time<time)low=mid+1;else high=mid;}return low;},
    exactMatch=row=>{
      if([row.inputTokens,row.outputTokens,row.cachedTokens].some(value=>value===null))return null;
      const state=states.get(JSON.stringify([row.sessionId,baseModel(row.model),row.inputTokens,row.outputTokens,row.cachedTokens]));
      if(!state)return null;
      let index=find(state,lower(state.list,row.time-180000));
      // A tolerance match can consume this observation without consulting the fingerprint index.
      while(state.list[index]?.used){
        state.parent[index]=find(state,index+1);
        index=state.parent[index];
      }
      const item=state.list[index];
      if(!item||item.row.time>row.time+180000)return null;
      item.used=true;state.parent[index]=find(state,index+1);return item.row;
    },
    groups=new Map();
  for(const item of items){const row=item.row;
    if(!row.sessionId)continue;
    const key=JSON.stringify([row.sessionId,baseModel(row.model)]);
    let list=groups.get(key);if(!list)groups.set(key,list=[]);list.push(item);
  }
  const closeMatch=row=>{
    if(row.inputTokens===null||row.outputTokens===null)return null;
    const list=groups.get(JSON.stringify([row.sessionId,baseModel(row.model)]));
    if(!list)return null;
    for(let index=lower(list,row.time-8000);index<list.length&&list[index].row.time<=row.time+8000;index++){
      const item=list[index];
      if(item.used||!closeTokens(item.row.inputTokens,row.inputTokens)||!closeTokens(item.row.outputTokens,row.outputTokens))continue;
      item.used=true;return item.row;
    }
    return null;
  };
  const kept=[...nativeRows].sort((a,b)=>a.time-b.time).map(row=>{
    const match=exactMatch(row)||closeMatch(row);
    return match?{...row,failed:row.failed||match.failed}:row;
  });
  return [...kept,...items.filter(item=>!item.used).map(item=>item.row)];
}
const MODEL_OPTION_LIMIT=200;
// Harness prefixes name the transport, not the model; the option label keeps the
// raw value for filtering but shows the same compact tail the request cards use.
const modelOptionLabel=value=>{const raw=String(value||'').trim(),at=raw.lastIndexOf('::');return at>=0?raw.slice(at+2):raw;};

/**
 * `speedOnly` skips everything token-speed aggregation never reads: wire
 * protocol identification (whose ZCode path re-discovers the builtin provider
 * template file per row) and pricing quotes. The fields speed consumers use —
 * timing, tokens, status, failure — stay computed by the same code.
 */
export function requestRecord(row,{id,source,pricing='codex',router=false,speedOnly=false,skipPricing=false,now=Date.now()}={}){
  const input=number(router?row.inputTokens:row.input),cached=number(router?row.cachedTokens:row.cached??row.cacheRead),
    output=number(router?row.outputTokens:row.output),time=router?(row.timestampMs??row.timestamp*1000):row.time;
  const totalInput=['agy','claude'].includes(source)&&input!==null?input+(cached||0)+(number(row.cacheWrite)||0):input;
  const tier=normalizeAnalyticsTier(row.tier),requestedTier=normalizeAnalyticsTier(row.requestedTier),model=text(row.model),requestCount=number(row.requests)??1,
    recordedDuration=number(row.durationMs),durationMs=requestCount>1||recordedDuration===0?null:recordedDuration;
  const timingUnavailableReason=requestCount>1?`合并了 ${requestCount} 次调用，没有单次耗时`:recordedDuration===0?'来源记录的耗时为 0，无法计算速度':durationMs===null?
    source==='codex'?'Codex 历史里没有可匹配的输出起止时间':router?'网关记录缺少完整请求耗时':'来源记录未包含请求耗时':null;
  let cost=null;
  // Scope summaries read whole ranges; when the caller does not need the wire
  // label either, both of the per-row lookups below are pure overhead.
  if(!speedOnly&&!skipPricing){
    cost=row.cost;
    // Router rows name their token fields differently, so the quote has to see
    // the normalized numbers rather than the raw row.
    const quoteInput={...row,time,model,input:totalInput,cacheRead:cached,output};
    // ECNU bills credits; DeepSeek bills dollars. Both price by peak window, so a
    // quote carries the window it was priced in for the UI to show.
    const reference=ecnuQuote(quoteInput)||deepseekReference(quoteInput);
    // LongCat's free variants are priced at zero by the provider, so they get an
    // explicit $0 instead of falling through to 未计价.
    const longcat=longcatQuote(quoteInput);
    // Muse carries per-family list prices, and its contributor mirrors are $0.
    const muse=museQuote(quoteInput);
    if(!cost||cost.usd==null&&cost.credits==null&&cost.basis!=='subscription_included'){
      if(source==='codex'||router){const price=knownPrice({model,tier:tier??requestedTier,input:totalInput,cached,output,longContext:(totalInput||0)>272000,pending:row.dim_version!=null&&row.dim_version<2},pricing,now);cost=price?{usd:price.usd,basis:'reference',pricing}:glmQuote({model,input:totalInput,cacheRead:cached,output})||longcat||muse||reference;}
      else cost=longcat||muse||reference||glmQuote({model,input:totalInput,cacheRead:cached,output})||
        (['agy','claude'].includes(source)?agyPrice({...row,cached:row.cached??row.cacheRead},now):null);
    }
    // OpenCode reports its own dollar estimate for a DeepSeek subscription; keep
    // it authoritative but attach what the API list price would be in each window.
    if(cost&&cost.usd!=null&&!cost.window&&reference)cost={...cost,window:reference.window,referenceUsd:reference.usd??null};
  }
  const status=number(row.status),timingBasis=row.timingBasis||(durationMs!==null?(router?'request-observed':'native-recorded'):'not-recorded');
  const within=value=>durationMs!==null&&number(value)!==null&&value<=durationMs?value:null;
  const firstTextMs=within(row.firstTextMs),firstOutputMs=within(row.firstOutputMs),firstByteMs=within(row.firstByteMs);
  const speedTokens=number(row.speedOutputTokens)??output;
  const speedUnavailableReason=[speedTokens===null?'记录未包含输出 Token 数':null,durationMs===null?timingUnavailableReason:null].filter(Boolean).join('；')||null;
  const resource=text(row.resource);
  // ZCode records no wire API per call; its provider configuration binds
  // each model to one, which is the only honest source for that label.
  let protocol=null;
  if(!speedOnly){
    const recorded=protocolFor({api:text(row.api),resource,endpoint:text(row.endpoint),provider:text(row.provider),source});
    protocol=recorded==='unknown'&&source==='zcode'?protocolFor({api:zcodeApiType(model),source}):recorded;
  }
  return {id,source,time,model,protocol,resource,provider:text(row.provider),providerName:text(row.providerName),tier,requestedTier,tierBasis:tier===null?'unknown':router?'response':'native-setting',effort:text(row.effort),purpose:row.purpose|| (row.test?'test':'normal'),
    kind:requestCount>1?'aggregate':'request',requestCount,sessionId:text(row.sessionId??row.session),
    status,failed:!!row.errorCode||status!==null&&(status<200||status>=400),errorCode:text(row.errorCode),
    inputTokens:totalInput,cachedTokens:cached,cacheWriteTokens:number(row.cacheWrite),outputTokens:output,reasoningTokens:number(row.reasoningTokens??row.reasoning),
    totalTokens:totalInput!==null&&output!==null?totalInput+output:null,durationMs,
    firstTextMs,firstOutputMs,firstByteMs,
    afterFirstOutputMs:timingBasis==='request-observed'&&firstOutputMs!==null?durationMs-firstOutputMs:null,
    averageTPS:durationMs>0&&speedTokens!==null?speedTokens/durationMs*1000:null,speedTokens,
    cacheHitRate:totalInput>0&&cached!==null&&cached<=totalInput?cached/totalInput:null,
    timingBasis:durationMs===null?'not-recorded':timingBasis,timingUnavailableReason,speedUnavailableReason,
    cost:cost?{usd:number(cost.usd),credits:number(cost.credits),currency:cost.currency||(cost.credits!=null?'credits':null),window:cost.window||null,referenceUsd:number(cost.referenceUsd),
      basis:cost.basis||'reference',pricing:cost.pricing||null,free:cost.free===true}:null};
}

/** Page existing indexes; no raw conversations are scanned by the request-list endpoint. */
export class RequestRecords{
  constructor({directory,home=path.resolve(directory,'../..'),usage,refresh,indexing=()=>false,now=()=>Date.now()}){this.directory=directory;this.home=home;this.usage=usage;this.refresh=refresh;this.indexing=indexing;this.now=now;this.refreshing=null;this.lastRefresh=0;}
  _externalVersions(raw){
    const cache=this.externalVersionCache;
    if(cache&&cache.raw===raw)return cache;
    const file=path.join(this.directory,'analytics','external-history.sqlite'),info={raw,available:false,versions:new Map()};
    try{
      if(fs.existsSync(file)){
        const db=new DatabaseSync(file,{readOnly:true});
        try{
          if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_source_state'").get()){
            info.available=true;
            for(const row of db.prepare('SELECT source,version,at FROM usage_source_state').all())info.versions.set(row.source,`${row.version}:${row.at??0}`);
          }
        }finally{db.close();}
      }
    }catch{info.available=false;info.versions.clear();}
    this.externalVersionCache=info;
    return info;
  }
  update(){
    if(this.refreshing)return this.refreshing;
    this.lastRefresh=this.now();
    this.refreshing=Promise.resolve().then(()=>this.refresh()).finally(()=>{this.refreshing=null;});return this.refreshing;
  }
  sessionSpeed(source,sessionId){
    const empty={samples:0,outputTokens:0,durationMs:0,averageTPS:null,updatedAt:null,definition:'end-to-end',unit:'output-token/s'};
    const file=path.join(this.directory,'analytics',source==='agy'?'agy-usage.sqlite':'external-history.sqlite');
    if(!fs.existsSync(file))return empty;
    const db=new DatabaseSync(file,{readOnly:true});
    try{
      db.exec('PRAGMA busy_timeout=250');
      let records;
      if(source==='agy'){
        const suffix=sessionId+'.db';
        // Match each filename once in the covering (file,idx) index. Keep the
        // original row order because the first copy of a message wins.
        records=db.prepare(`SELECT data FROM usage WHERE file IN (
          SELECT file FROM (SELECT DISTINCT file FROM usage)
          WHERE substr(file,-?)=? AND substr(file,-?,1) IN ('/','\\')
        ) ORDER BY rowid`).iterate(suffix.length,suffix,suffix.length+1);
      }else records=db.prepare("SELECT data FROM usage WHERE source=? AND json_extract(data,'$.sessionId')=?").iterate(source,sessionId);
      const seen=new Set();let samples=0,outputTokens=0,durationMs=0,updatedAt=null;
      for(const record of records){
        // Speed aggregation reads only timing/tokens/status; per-row protocol
        // and pricing work is dropped (speedOnly) but the exclusion filters
        // stay identical to the request-list semantics.
        const raw=JSON.parse(record.data),row=requestRecord(raw,{source,speedOnly:true});
        const id=raw.usageId||raw.messageId;
        if(id&&seen.has(id))continue;
        if(id)seen.add(id);
        if(row.failed||row.kind!=='request'||source==='zcode'&&row.status!==200||!(row.speedTokens>0)||!(row.durationMs>0))continue;
        samples++;outputTokens+=row.speedTokens;durationMs+=row.durationMs;updatedAt=Math.max(updatedAt??0,row.time||0);
      }
      return {...empty,samples,outputTokens,durationMs,updatedAt,averageTPS:durationMs>0?outputTokens/durationMs*1000:null};
    }finally{db.close();}
  }
  modelOptions({source,purpose,bounds,signature,rangeKey,includes,sessionIds,scope}){
    const scopeKey=[rangeKey,scope,sessionIds];
    const key=JSON.stringify(['model-options',source,purpose,scopeKey,signature]),
      cache=this.modelOptionCache??=new Map(),hit=cache.get(key);
    if(hit&&this.now()-hit.at<60000)return hit.result;
    const now=this.now(),indexes=this.modelIndexCache??=new Map();
    const limit=MODEL_OPTION_LIMIT,cap=limit+1,values=new Set(),
      add=value=>{if(typeof value==='string'){const model=value.trim();if(model&&model!=='null')values.add(model);}},
      addModels=models=>{for(const model of models)add(model);},
      full=()=>values.size>=cap,
      indexed=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name),
      entryInfo=(file,name,stampOverride)=>{
        const entryKey=JSON.stringify([file,name,purpose,scopeKey]),stamp=stampOverride!==undefined?stampOverride:JSON.stringify(signature.filter(([entry])=>entry===file||entry===file+'-wal')),entry=indexes.get(entryKey);
        return {entryKey,stamp,entry,fresh:!!entry&&entry.stamp===stamp&&now-entry.at<60000};
      },
      collect=(file,name,query,stampOverride)=>{
        const {entryKey,stamp,entry:existing}=entryInfo(file,name,stampOverride);
        let entry=existing;
        // A WAL write invalidates only the options read from that index. An
        // all-source page can still reuse the other indexes' model lists.
        if(!entry||entry.stamp!==stamp||now-entry.at>=60000){
          entry={at:now,stamp,models:query().map(row=>row.model)};
          indexes.delete(entryKey);indexes.set(entryKey,entry);
          if(indexes.size>96)indexes.delete(indexes.keys().next().value);
        }
        addModels(entry.models);
      },
      scan=(file,query)=>{
        const filename=path.join(this.directory,file);
        if(full()||!fs.existsSync(filename))return;
        const db=new DatabaseSync(filename,{readOnly:true});
        try{db.exec('PRAGMA busy_timeout=250');query(db);}catch{}finally{db.close();}
      };
    // Every option query is range-limited and walks an existing page/summary
    // index; no raw harness files and no whole-table GROUP BY.
    const bySession=(column,ids=sessionIds)=>ids?sessionPredicate(column,ids):{sql:'',args:[]};
    if(includes('router')){
      try{collect('request-records.sqlite','router',()=>{
        const db=this.usage.journal().db;
        const session=bySession('session');
        let sql=`SELECT DISTINCT model FROM requests${!sessionIds&&indexed(db,'requests_at')?' INDEXED BY requests_at':''} WHERE at>=? AND at<=? AND model IS NOT NULL AND model<>''${session.sql}`,
          args=[bounds.since,bounds.until,...session.args];
        if(purpose!=='all'){sql+=" AND COALESCE(json_extract(data,'$.purpose'),'normal')=?";args.push(purpose);}
        return db.prepare(sql+' LIMIT ?').all(...args,cap);
      });}catch{}
    }
    const activityFile='analytics/activity.sqlite',agyFile='analytics/agy-usage.sqlite',externalFile='analytics/external-history.sqlite';
    const cachedModels=(file,name)=>{const info=entryInfo(file,name);if(!info.fresh)return false;if(!full())addModels(info.entry.models);return true;};
    if(includes('codex')&&(purpose==='all'||purpose==='normal')&&!cachedModels(activityFile,'codex'))scan(activityFile,db=>{
      collect(activityFile,'codex',()=>{
        const hint=!sessionIds&&indexed(db,'events_token_summary')?' INDEXED BY events_token_summary':'',session=bySession('session');
        return db.prepare(`SELECT DISTINCT model FROM events${hint} WHERE kind='token' AND time>=? AND time<=? AND model IS NOT NULL AND model<>''${session.sql} LIMIT ?`).all(bounds.since,bounds.until,...session.args,cap);
      });
    });
    if(includes('agy')&&(purpose==='all'||purpose==='normal')&&!cachedModels(agyFile,'agy'))scan(agyFile,db=>{
      collect(agyFile,'agy',()=>{
        const hint=!sessionIds&&indexed(db,'usage_time')?' INDEXED BY usage_time':'',session=bySession('file',sessionIds&&agySessionFiles(db,sessionIds));
        return db.prepare(`SELECT DISTINCT json_extract(data,'$.model') model FROM usage${hint} WHERE time>=? AND time<=? AND json_extract(data,'$.model') IS NOT NULL AND json_extract(data,'$.model')<>''${session.sql} LIMIT ?`).all(bounds.since,bounds.until,...session.args,cap);
      });
    });
    const external=REQUEST_SOURCES.filter(name=>!['router','codex','agy'].includes(name)&&includes(name));
    if(external.length){
      const externalRaw=JSON.stringify(signature.filter(([entry])=>entry==='analytics/external-history.sqlite'||entry==='analytics/external-history.sqlite-wal'));
      const externalVersions=this._externalVersions(externalRaw),externalStamp=name=>externalVersions.available&&externalVersions.versions.has(name)?`state:${externalVersions.versions.get(name)}`:`file:${externalRaw}`;
      const externalInfo=name=>entryInfo(externalFile,name,externalStamp(name));
      const collectExternal=db=>{
        const hint=!sessionIds&&indexed(db,'usage_source_page')?' INDEXED BY usage_source_page':'';
        const modelHint=!sessionIds&&indexed(db,'usage_request_model_page')?' INDEXED BY usage_request_model_page':'';
        for(const name of external){
          if(full())break;
          const info=externalInfo(name);
          if(info.fresh){addModels(info.entry.models);continue;}
          collect(externalFile,name,()=>{
            const session=bySession("json_extract(data,'$.sessionId')");
            let where=`WHERE source=? AND time>=? AND time<=? AND json_extract(data,'$.model') IS NOT NULL AND json_extract(data,'$.model')<>'' AND COALESCE(json_extract(data,'$.requests'),0)>0${session.sql}`,
              args=[name,bounds.since,bounds.until,...session.args];
            if(purpose!=='all'){where+=" AND COALESCE(json_extract(data,'$.purpose'),'normal')=?";args.push(purpose);}
            const query=index=>db.prepare(`SELECT DISTINCT json_extract(data,'$.model') model FROM usage${index} ${where} LIMIT ?`).all(...args,cap);
            if(modelHint){
              const models=query(modelHint);
              // At the cap, preserve the time-ordered index's selection of models.
              if(models.length<cap)return models;
            }
            return query(hint);
          },externalStamp(name));
        }
      };
      // Open the shared external database only when at least one of its
      // sources is missing from the per-index cache; fresh sources still add
      // their models in source order without touching SQLite.
      const cold=external.some(name=>!externalInfo(name).fresh);
      if(cold)scan(externalFile,collectExternal);
      else for(const name of external){if(full())break;const info=externalInfo(name);addModels(info.entry.models);}
    }
    const result={modelOptions:[...values].sort((a,b)=>modelOptionLabel(a).localeCompare(modelOptionLabel(b),'en')||a.localeCompare(b,'en')).slice(0,limit)
      .map(value=>({value,label:modelOptionLabel(value)})),modelOptionsTruncated:values.size>limit};
    cache.set(key,{at:this.now(),result});if(cache.size>24)cache.delete(cache.keys().next().value);
    return result;
  }
  rangeSummary({scope,rangeKey,source,model,purpose,protocol,bounds,signature,includes,sessionIds,external}){
    const cache=this.rangeSummaries??=new Map();
    const dataSignature=signature.filter(([file])=>!file.startsWith('native-speed.sqlite'));
    const key=JSON.stringify([scope,sessionIds,rangeKey,source,model,purpose,protocol,dataSignature]);
    const now=this.now(),cached=cache.get(key);
    if(cached&&now-cached.at<60000)return cached.result;

    const native=[],router=[];
    const codexFields={
      inputTokens:'CASE WHEN input>=0 THEN input END',
      outputTokens:'CASE WHEN output>=0 THEN output END',
      cachedTokens:'CASE WHEN cached>=0 THEN cached END',
      totalTokens:'CASE WHEN input>=0 AND output>=0 THEN input+output END',
      reasoningTokens:'CASE WHEN reasoning>=0 THEN reasoning END',
    };
    const fields=Object.keys(codexFields);
    let codexTotals;
    let unavailable=false;
    const filter=(time,session,modelColumn,ids=sessionIds)=>{
      const scoped=sessionPredicate(session,ids);
      const sql=`${time}>=? AND ${time}<=?${scoped.sql}`;
      const args=[bounds.since,bounds.until,...scoped.args];
      return model==='all'?{sql,args}:{sql:sql+` AND ${modelColumn}=?`,args:[...args,model]};
    };
    const add=(raw,name,id)=>{
      const row=requestRecord(raw,{source:name,id,router:name==='router',speedOnly:protocol==='all',skipPricing:true,now});
      if((purpose==='all'||row.purpose===purpose)&&(protocol==='all'||row.protocol===protocol)){
        (name==='router'?router:native).push(row);
      }
    };
    const collect=(filename,read)=>{
      const file=path.join(this.directory,filename);
      if(!fs.existsSync(file)){unavailable=true;return;}
      let db;
      try{db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=250');read(db);}
      catch{unavailable=true;}
      finally{db?.close();}
    };
    if(includes('router')){
      const where=filter('at','session','model');
      try{
        for(const row of this.usage.journal().db.prepare(`SELECT id,data FROM requests WHERE ${where.sql}`).iterate(...where.args)){
          add(JSON.parse(row.data),'router',row.id);
        }
      }catch{unavailable=true;}
    }
    if(includes('codex')&&(purpose==='all'||purpose==='normal'))collect('analytics/activity.sqlite',db=>{
      const where=filter('time','session','model');
      if(!router.length&&(protocol==='all'||protocol==='response')){
        const totals=Object.entries(codexFields).flatMap(([key,expression])=>[`SUM(${expression}) ${key}`,`COUNT(${expression}) ${key}Count`]).join(',');
        codexTotals=db.prepare(`SELECT COUNT(*) requestCount,${totals} FROM events WHERE kind='token' AND ${where.sql}`).get(...where.args);
        return;
      }
      for(const row of db.prepare(`SELECT key,time,session,model,input,cached,output,reasoning FROM events WHERE kind='token' AND ${where.sql}`).iterate(...where.args)){
        add(row,'codex',row.key);
      }
    });
    if(includes('agy')&&(purpose==='all'||purpose==='normal'))collect('analytics/agy-usage.sqlite',db=>{
      const ids=agySessionFiles(db,sessionIds),session=sessionPredicate('file',ids);
      const identity="'agy:'||json_extract(data,'$.model')||':'||COALESCE(NULLIF(json_extract(data,'$.messageId'),''),file||':'||idx)";
      const modelFilter=model==='all'?'':" AND json_extract(data,'$.model')=?";
      const sql=`WITH canonical AS (SELECT ${identity} id,data,ROW_NUMBER() OVER (PARTITION BY ${identity} ORDER BY time DESC,file DESC,idx DESC) occurrence FROM usage WHERE time>=? AND time<=?${session.sql}) SELECT id,data FROM canonical WHERE occurrence=1${modelFilter}`;
      const args=[bounds.since,bounds.until,...session.args,...(model==='all'?[]:[model])];
      for(const row of db.prepare(sql).iterate(...args))add(JSON.parse(row.data),'agy',row.id);
    });
    if(external.length)collect('analytics/external-history.sqlite',db=>{
      const where=filter('time',"json_extract(data,'$.sessionId')","json_extract(data,'$.model')");
      const sql=`SELECT id,data FROM usage WHERE source=? AND ${where.sql} AND COALESCE(json_extract(data,'$.requests'),0)>0`;
      const statement=db.prepare(sql);
      for(const name of external)for(const row of statement.iterate(name,...where.args))add(JSON.parse(row.data),name,row.id);
    });

    const rows=source==='all'&&router.length&&native.length?mergeSummaryRows(native,router):[...native,...router];
    const result={requestCount:0,failedCount:0,inputTokens:null,outputTokens:null,cachedTokens:null,totalTokens:null,reasoningTokens:null,cacheHitRate:null,partialFields:[]};
    const missing=new Set(unavailable?['requestCount','failedCount',...fields]:[]);
    if(codexTotals){
      result.requestCount=codexTotals.requestCount;
      for(const field of fields){
        result[field]=codexTotals[field];
        if(codexTotals[field+'Count']<codexTotals.requestCount)missing.add(field);
      }
    }
    for(const row of rows){
      result.requestCount+=row.requestCount;
      if(row.failed)result.failedCount++;
      if(row.requestCount>1)missing.add('failedCount');
      for(const field of fields){
        if(row[field]===null)missing.add(field);
        else result[field]=(result[field]??0)+row[field];
      }
    }
    result.partialFields=[...missing];
    if(result.inputTokens>0&&result.cachedTokens!==null&&result.cachedTokens<=result.inputTokens&&!missing.has('inputTokens')&&!missing.has('cachedTokens')){
      result.cacheHitRate=result.cachedTokens/result.inputTokens;
    }
    if(!unavailable){
      cache.delete(key);cache.set(key,{at:now,result});
      if(cache.size>24)cache.delete(cache.keys().next().value);
    }
    return result;
  }

  read(query={}){
    const {range='week',source='all',pricing='codex',purpose='all',protocol='all',cursor='',limit=50,threadId,sessionSource,nativeSessionId}=query;
    const model=typeof query.model==='string'?query.model.trim()||'all':query.model??'all';
    if(Object.keys(query).some(key=>!['range','source','model','pricing','purpose','protocol','cursor','limit','from','to','threadId','sessionSource','nativeSessionId'].includes(key))||typeof cursor!=='string'||cursor.length>8192)throw Error('请求记录参数无效');
    if(source!=='all'&&!REQUEST_SOURCES.includes(source)||!['codex','api'].includes(pricing)||!['all','normal','warmup','test','compact','branch-summary'].includes(purpose)||!['all','response','anthropic','completion','gemini'].includes(protocol)||typeof model!=='string'||model.length>300||!Number.isInteger(Number(limit))||Number(limit)<1||Number(limit)>100)throw Error('请求记录筛选无效');
    if(threadId!==undefined&&(typeof threadId!=='string'||threadId.length>300||!/^[a-zA-Z0-9_.:-]+$/.test(threadId)||!REQUEST_SOURCES.includes(sessionSource))||
      nativeSessionId!==undefined&&(typeof nativeSessionId!=='string'||nativeSessionId.length>300)||!threadId&&(sessionSource!==undefined||nativeSessionId!==undefined||range==='all'))throw Error('会话请求记录筛选无效');
    const scope=threadId?JSON.stringify([threadId,sessionSource,nativeSessionId??null]):undefined;
    const includes=name=>(source==='all'||source===name)&&(!scope||name==='router'||name===sessionSource);
    let sessionGroups=new Map();
    if(scope&&includes('codex'))try{sessionGroups=nativeSessionGroups(this.home);}catch{/* Retained records remain available by thread ID. */}
    const sessionIds=scope?[...new Set([threadId,nativeSessionId,...(sessionGroups.get(threadId)||[])].filter(Boolean))]:undefined;
    const now=this.now(),cutoff=retentionCutoff(readRetentionDays(this.directory),now);
    const bounds=range==='all'?{since:0,until:now}:calendarRange(range,now,query);
    bounds.since=Math.max(bounds.since,cutoff);
    let before={time:bounds.until+1,id:''};
    if(cursor){try{before=JSON.parse(Buffer.from(cursor,'base64url'));}catch{throw Error('请求记录分页无效');}if(!Number.isFinite(before?.time)||typeof before.id!=='string'||before.id.length>4096||before.scope!==scope)throw Error('请求记录分页无效');}
    if(includes('router'))this.usage.journal().rotate(cutoff);
    // Only the indexes this page reads may invalidate it. Every source refreshes
    // on its own schedule, so a shared signature made each write drop the cache
    // of every single-source page. The all-source page still watches every file.
    const external=REQUEST_SOURCES.filter(name=>!['router','codex','agy'].includes(name)&&includes(name));
    const files=[...(includes('router')?['request-records.sqlite']:[]),...(includes('codex')?['analytics/activity.sqlite','native-speed.sqlite']:[]),
      ...(includes('agy')?['analytics/agy-usage.sqlite']:[]),...(external.length?['analytics/external-history.sqlite']:[])];
    const signature=files.flatMap(name=>[name,name+'-wal']).map(name=>{try{const s=fs.statSync(path.join(this.directory,name),{bigint:true});return [name,String(s.ino),String(s.size),String(s.mtimeNs),String(s.ctimeNs)];}catch{return [name,null];}});
    const stampByFile=new Map(signature.map(([name,...rest])=>[name,rest.join(':')]));
    const rangeKey=[range,query.from??null,query.to??null,new Date(now).setHours(0,0,0,0),cutoff];
    const cacheKey=JSON.stringify([query,rangeKey,pricingVersion(now),signature]),pages=this.pages??=new Map(),cached=pages.get(cacheKey);
    if(cached&&this.now()-cached.at<60000)return {...cached.result,refreshing:!!this.refreshing||this.indexing(),updatedAt:this.now()};
    const pageSize=Number(limit),candidates=[],coverage=[];
    const where=(time,id,modelColumn='model',sessionColumn='session',ids=sessionIds)=>{
      let sql=`${time}>=? AND ${time}<=? AND (${time}<? OR (${time}=? AND ${id}<?))`;
      const args=[bounds.since,bounds.until,before.time,before.time,before.id];
      if(model!=='all'){sql+=` AND ${modelColumn}=?`;args.push(model);}
      if(ids){const session=sessionPredicate(sessionColumn,ids);sql+=session.sql;args.push(...session.args);}
      return {sql,args};
    };
    const takeInto=(rows,row,id,name,router=false)=>{
      const value=requestRecord(row,{id,source:name,pricing,router,now:this.now()});
      if((purpose!=='all'&&value.purpose!==purpose)||(scope&&protocol!=='all'&&value.protocol!==protocol))return false;
      rows.push(value);return true;
    };
    const cap=scope&&protocol!=='all'?-1:pageSize+1;
    const takeRows=(rows,records,name,id=row=>row.id)=>{
      let count=0;
      for(const row of records)if(takeInto(rows,JSON.parse(row.data),id(row),name,name==='router')&&++count>pageSize)break;
    };
    const stampOf=names=>names.map(name=>stampByFile.get(name)??'missing').join('|');
    const sourceCache=this.sourceCaches??=new Map();
    // The first page's synthetic cursor is derived from the moving `until`
    // bound and imposes no extra row restriction, so keeping it out of the key
    // lets source caches survive when only another source file changes.
    const cursorKey=cursor?[before.time,before.id]:null;
    const sourceKey=(name,...parts)=>JSON.stringify([name,range,query.from??null,query.to??null,pricing,purpose,protocol,model,bounds.since,cutoff,cursorKey,pageSize,pricingVersion(now),...parts]);
    const cachedSource=(key,load)=>{
      if(!scope){
        const hit=sourceCache.get(key);
        if(hit&&now-hit.at<60000)return hit.value;
      }
      const value=load();
      if(!scope){
        sourceCache.delete(key);sourceCache.set(key,{at:now,value});
        if(sourceCache.size>64)sourceCache.delete(sourceCache.keys().next().value);
      }
      return value;
    };
    const appendSource=value=>{
      for(const row of value.rows)candidates.push({...row});
      for(const part of value.coverage)coverage.push(part);
    };
    // One relay call is visible twice: the gateway journal knows the upstream
    // provider and the billed cost, the harness transcript knows the real
    // per-request timing. Showing both produced two rows for the same call
    // (a `网关请求` line and a `Codex` line). Merge them, keeping the harness
    // row as the base so its timing basis and token speed stay consistent, and
    // borrowing cost/provider from the gateway observation.
    const mergeRouter=candidates=>{
      if(source!=='all')return candidates;
      const base=model=>String(model||'').replace(/^[^:]{1,80}::/,''),
        // The harness and the gateway meter the same call independently, so the
        // counts differ by a few hundred tokens. Accept a 2% band. An identical
        // token/cache fingerprint is conclusive on its own, which matters
        // because the two clocks can be a whole generation apart (the gateway
        // logs the request start, the transcript the final token event).
        close=(a,b)=>a!==null&&b!==null&&Math.abs(a-b)<=Math.max(64,Math.max(a,b)*0.02),
        same=(a,b)=>a!==null&&b!==null&&a===b,
        routers=candidates.filter(row=>row.source==='router'),used=new Set();
      return candidates.filter(row=>{
        if(row.source==='router')return true;
        const match=routers.find(other=>!used.has(other.id)&&other.sessionId&&other.sessionId===row.sessionId&&
          base(other.model)===base(row.model)&&
          (same(other.inputTokens,row.inputTokens)&&same(other.outputTokens,row.outputTokens)&&same(other.cachedTokens,row.cachedTokens)&&Math.abs(other.time-row.time)<=180000||
           Math.abs(other.time-row.time)<=8000&&close(other.inputTokens,row.inputTokens)&&close(other.outputTokens,row.outputTokens)));
        if(!match)return true;
        used.add(match.id);
        row.cost=match.cost||row.cost;
        row.providerName=row.providerName||match.providerName;
        row.provider=row.provider||match.provider;
        row.failed=row.failed||match.failed;
        // The gateway saw the whole HTTP exchange; the harness only saw the
        // streamed text window. Keep the harness timing, but remember the
        // observed end-to-end duration for the detail panel.
        if(row.durationMs===null&&match.durationMs!==null)row.observedDurationMs=match.durationMs;
        return true;
      }).filter(row=>!(row.source==='router'&&used.has(row.id)));
    };
    if(includes('router')){
      const entry=cachedSource(sourceKey('page-router',stampOf(['request-records.sqlite','request-records.sqlite-wal'])),()=>{
        const rows=[],journal=this.usage.journal(),filter=where('at',"'router:'||id");
        let clause=filter.sql;if(purpose!=='all'){clause+=" AND COALESCE(json_extract(data,'$.purpose'),'normal')=?";filter.args.push(purpose);}
        takeRows(rows,journal.db.prepare(`SELECT id,data FROM requests WHERE ${clause} ORDER BY at DESC,id DESC LIMIT ?`).iterate(...filter.args,cap),'router',row=>'router:'+row.id);
        return {rows,coverage:[{source:'router',available:true}]};
      });
      appendSource(entry);
    }
    if(includes('codex')&&(purpose==='all'||purpose==='normal')){
      const entry=cachedSource(sourceKey('page-codex',sessionIds??null,stampOf(['analytics/activity.sqlite','analytics/activity.sqlite-wal','native-speed.sqlite','native-speed.sqlite-wal'])),()=>{
        const rows=[],coveragePart=[],file=path.join(this.directory,'analytics','activity.sqlite');
        if(!fs.existsSync(file)){coveragePart.push({source:'codex',available:false});return {rows,coverage:coveragePart};}
        let db,speed;
        try{
          db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=250');
          const pageIndex=!scope&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='events_request_page'").get()?' INDEXED BY events_request_page':'';
          // Native text streaming has its own token estimator. Keep that numerator
          // paired with its timing; billing output includes reasoning and cannot replace it.
          const speedFile=path.join(this.directory,'native-speed.sqlite');
          if(fs.existsSync(speedFile))speed=new DatabaseSync(speedFile,{readOnly:true});
          const turnTimings=new Map();
          const withTiming=row=>{
            if(!speed||row.durationMs!=null)return row;
            const turn=/^token:([^:]+):/.exec(row.key)?.[1];if(!turn)return row;
            const scope=JSON.stringify([row.session,turn,row.model]);
            let groups=turnTimings.get(scope);
            if(!groups){
              groups=new Map();turnTimings.set(scope,groups);
              const prefix='token:'+turn+':';
              const ids=[...(sessionGroups.get(row.session)||[row.session])],marks=ids.map(()=>'?').join(',');
              const events=db.prepare(`SELECT key,time,model FROM events WHERE key>=? AND key<? AND session IN (${marks}) AND +kind='token' ORDER BY +time`).all(prefix,prefix+'\uffff',...ids);
              const items=speed.prepare(`SELECT * FROM items WHERE session IN (${marks}) AND turn_id=? AND model=? AND end_ms>=? AND (reason IS NULL AND tokens>0 OR reason='reasoning-timing') AND end_ms>start_ms`).all(...ids,turn,row.model,cutoff);
              for(const item of items){
                let low=0,high=events.length;
                while(low<high){const mid=(low+high)>>>1;if(events[mid].time<item.end_ms-1000)low=mid+1;else high=mid;}
                const match=events[low],next=events[low+1];
                if(!match||match.model!==item.model||match.time-item.end_ms>30000||next&&next.time===match.time)continue;
                if(!groups.has(match.key))groups.set(match.key,[]);
                groups.get(match.key).push(item);
              }
            }
            const matched=groups.get(row.key)||[];
            if(!matched.length)return row;
            const intervals=matched.map(item=>[item.start_ms,item.end_ms]).sort((a,b)=>a[0]-b[0]);
            let durationMs=0,end=-Infinity;for(const [start,until] of intervals){durationMs+=Math.max(0,until-Math.max(start,end));end=Math.max(end,until);}
            const includesReasoning=matched.some(item=>item.reason==='reasoning-timing');
            return {...row,durationMs,speedOutputTokens:includesReasoning?row.output:matched.reduce((sum,item)=>sum+item.tokens,0),timingBasis:includesReasoning?'model-output-estimate':'visible-text-estimate'};
          };
          if(speed&&!scope)sessionGroups=nativeSessionGroups(this.home);
          const baseFilter=where('time',"'codex:'||key");let filter=baseFilter,batch;
          let accepted=0;
          do{
           batch=db.prepare(`SELECT * FROM events${pageIndex} WHERE kind='token' AND ${filter.sql} ORDER BY time DESC,key DESC LIMIT ?`).all(...filter.args,pageSize+1);
           for(const row of batch){
            if(takeInto(rows,withTiming(row),'codex:'+row.key,'codex'))accepted++;
            if(scope&&accepted>pageSize)break;
           }
           const last=batch.at(-1);if(!last||accepted>pageSize)break;
           filter={sql:baseFilter.sql+' AND (time<? OR (time=? AND key<?))',args:[...baseFilter.args,last.time,last.time,last.key]};
          }while(batch.length===pageSize+1);
          coveragePart.push({source:'codex',available:true});
        }catch{coveragePart.push({source:'codex',available:false});}
        finally{speed?.close();db?.close();}
        return {rows,coverage:coveragePart};
      });
      appendSource(entry);
    }
    if(includes('agy')&&(purpose==='all'||purpose==='normal')){
      const entry=cachedSource(sourceKey('page-agy',sessionIds??null,stampOf(['analytics/agy-usage.sqlite','analytics/agy-usage.sqlite-wal'])),()=>{
        const rows=[],coveragePart=[],file=path.join(this.directory,'analytics','agy-usage.sqlite');
        if(!fs.existsSync(file)){coveragePart.push({source:'agy',available:false});return {rows,coverage:coveragePart};}
        let db;
        try{
          db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=250');
          const identity="'agy:'||json_extract(data,'$.model')||':'||COALESCE(NULLIF(json_extract(data,'$.messageId'),''),file||':'||idx)";
          const ids=sessionIds&&agySessionFiles(db,sessionIds);
          if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='usage_identity_page'").get()){
            const qualified=alias=>identity.replace(/\b(data|file|idx)\b/g,word=>alias+'.'+word),id=qualified('u'),filter=where('u.time',id,"json_extract(u.data,'$.model')",'u.file',ids);
            const session=ids?sessionPredicate('n.file',ids):{sql:'',args:[]};
            const sql=`SELECT ${id} id,u.data FROM usage u WHERE ${filter.sql} AND NOT EXISTS(SELECT 1 FROM usage n WHERE ${qualified('n')}=${id} AND n.time>=? AND n.time<=?${session.sql} AND (n.time>u.time OR n.time=u.time AND (n.file>u.file OR n.file=u.file AND n.idx>u.idx))) ORDER BY u.time DESC,id DESC LIMIT ?`;
            takeRows(rows,db.prepare(sql).iterate(...filter.args,bounds.since,bounds.until,...session.args,cap),'agy');
          }else{
            const canonicalWhere=where('time','id',"json_extract(data,'$.model')",'file',null),session=ids?sessionPredicate('file',ids):{sql:'',args:[]};
            takeRows(rows,db.prepare(`WITH canonical AS (SELECT ${identity} id,time,data,ROW_NUMBER() OVER (PARTITION BY ${identity} ORDER BY time DESC,file DESC,idx DESC) occurrence FROM usage WHERE time>=? AND time<=?${session.sql}) SELECT id,data FROM canonical WHERE occurrence=1 AND ${canonicalWhere.sql} ORDER BY time DESC,id DESC LIMIT ?`).iterate(bounds.since,bounds.until,...session.args,...canonicalWhere.args,cap),'agy');
          }
          coveragePart.push({source:'agy',available:true});
        }catch{coveragePart.push({source:'agy',available:false});}
        finally{db?.close();}
        return {rows,coverage:coveragePart};
      });
      appendSource(entry);
    }
    if(external.length){
      const externalRaw=stampOf(['analytics/external-history.sqlite','analytics/external-history.sqlite-wal']),externalVersions=this._externalVersions(externalRaw);
      const externalStamp=external.map(name=>externalVersions.available&&externalVersions.versions.has(name)?`${name}=state:${externalVersions.versions.get(name)}`:`${name}=file:${externalRaw}`).join(',');
      const entry=cachedSource(sourceKey('page-external',external.join(','),sessionIds??null,externalStamp),()=>{
        const rows=[],coveragePart=[],file=path.join(this.directory,'analytics','external-history.sqlite');
        if(!fs.existsSync(file)){coveragePart.push({source:'harnesses',available:false});return {rows,coverage:coveragePart};}
        let db;
        try{
          db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=250');
          if(!scope&&external.length>1){
            // One indexed top-N branch per source, merged once. This keeps the
            // same SQL LIMIT per source as the old loop while the outer LIMIT
            // discards rows that cannot reach the global page.
            const branches=external.map(name=>{
              const filter=where('time',"source||':'||id","json_extract(data,'$.model')","json_extract(data,'$.sessionId')");
              if(purpose!=='all'){filter.sql+=" AND COALESCE(json_extract(data,'$.purpose'),'normal')=?";filter.args.push(purpose);}
              return {sql:`SELECT source,id,data,time FROM usage WHERE source=? AND ${filter.sql} AND COALESCE(json_extract(data,'$.requests'),0)>0 ORDER BY time DESC,id DESC LIMIT ?`,args:[name,...filter.args,cap]};
            });
            const sql=`SELECT source,id,data,time FROM (${branches.map(branch=>`SELECT * FROM (${branch.sql})`).join(' UNION ALL ')}) ORDER BY time DESC,(source||':'||id) DESC LIMIT ?`;
            const statement=db.prepare(sql),args=[...branches.flatMap(branch=>branch.args),cap];
            let count=0;
            for(const row of statement.iterate(...args))if(takeInto(rows,JSON.parse(row.data),row.source+':'+row.id,row.source)&&++count>pageSize)break;
          }else{
            for(const name of external){const filter=where('time',"source||':'||id","json_extract(data,'$.model')","json_extract(data,'$.sessionId')");
              if(purpose!=='all'){filter.sql+=" AND COALESCE(json_extract(data,'$.purpose'),'normal')=?";filter.args.push(purpose);}
              takeRows(rows,db.prepare(`SELECT id,data FROM usage WHERE source=? AND ${filter.sql} AND COALESCE(json_extract(data,'$.requests'),0)>0 ORDER BY time DESC,id DESC LIMIT ?`).iterate(name,...filter.args,cap),name,row=>name+':'+row.id);}
          }
          coveragePart.push({source:'harnesses',available:true});
        }catch{coveragePart.push({source:'harnesses',available:false});}
        finally{db?.close();}
        return {rows,coverage:coveragePart};
      });
      appendSource(entry);
    }
    const merged=mergeRouter(candidates);
    const unique=[...new Map(merged.map(row=>[row.id,row])).values()].sort(compare).filter(row=>protocol==='all'||row.protocol===protocol),rows=unique.slice(0,pageSize),last=rows.at(-1);
    const options=this.modelOptions({source,purpose,bounds,signature,includes,sessionIds,scope,rangeKey});
    const rangeSummary=scope?this.rangeSummary({scope,rangeKey,source,model,purpose,protocol,bounds,signature,includes,sessionIds,external}):undefined;
    const result={range,source,model,pricing,purpose,protocol,rows,coverage,...options,...(rangeSummary?{rangeSummary}:{}),hasMore:unique.length>pageSize,
      nextCursor:unique.length>pageSize&&last?Buffer.from(JSON.stringify({time:last.time,id:last.id,scope})).toString('base64url'):null,
      refreshing:!!this.refreshing||this.indexing(),updatedAt:this.now()};
    pages.set(cacheKey,{at:this.now(),result});if(pages.size>24)pages.delete(pages.keys().next().value);
    return result;
  }
}
