import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {appHome,codexHome} from './paths.js';
import {statSync} from 'node:fs';
import {agyGenerationUsage} from './agyGenerationUsage.js';
import {createHash} from 'node:crypto';

export type Tokens={
  input:number;cached:number;output:number;reasoning:number;total:number;last:number|null;
  contextWindow:number|null;context:number|null;contextState?:'estimated'|'reported'|'awaiting_usage'|'unavailable';
};
type Generation={model?:string;messageId?:string;input?:unknown;cached?:unknown;cacheWrite?:unknown;output?:unknown;reasoning?:unknown};
// A turn appends generation rows; the accumulator is kept per cached file so a
// changed signature resumes from the last intact row instead of reparsing the
// whole history after every turn end.
type Accumulator={
  seen:Set<string>;input:number;cached:number;output:number;reasoning:number;
  last:number|null;context:number|null;lastModel:string|undefined;
  maxContext:number;prevInput:number;prevContext:number;prevModel:string|undefined;compactionPeaks:number[];
};
type NativeStep={lastIdx:number;digest:string;state:Accumulator};
const nativeCache=new Map<string,{signature:string;tokens:Tokens|null;step?:NativeStep}>();

const CONTEXT_STEPS=[160_000,200_000,256_000,300_000,512_000,1_000_000,2_000_000];
const COMPACTION_MIN_INPUT=64_000;
const COMPACTION_DROP_RATIO=0.55;

export type AgyContextWindowOptions={
  observedContext?:number|null;
  compactionPeaks?:number[];
  directory?:string;
};

type HistoryWindowStats={peaks:number[];maxContext:number};
type HistoryCacheEntry={signature:string;at:number;statsByModel:Map<string,HistoryWindowStats>};
const historyStatsCache=new Map<string,HistoryCacheEntry>();

export function normalizeAgyModel(model:string|undefined):string{
  let value=String(model||'').trim();
  if(!value||/^MODEL_PLACEHOLDER_/i.test(value))return '';
  value=value.replace(/^antigravity::(?:desktop\/|acp\/)?/i,'').trim();
  value=value.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i,'').trim();
  value=value.replace(/-(low|medium|high|xhigh|max)$/i,'').trim();
  if(/\s/.test(value))value=value.toLowerCase().replace(/\s+/g,'-');
  else value=value.toLowerCase();
  return value;
}

function defaultAnalyticsDir():string{
  return path.join(codexHome(),'codexmate','local-console','analytics');
}

function readHistoryWindowStats(modelId:string,directory=defaultAnalyticsDir()):HistoryWindowStats|null{
  if(!modelId)return null;
  const file=path.join(directory,'agy-usage.sqlite');
  let signature='';
  try{
    const stat=statSync(file);
    signature=`${stat.size}:${stat.mtimeMs}`;
  }catch{
    historyStatsCache.delete(directory);
    return null;
  }
  const now=Date.now();
  const cached=historyStatsCache.get(directory);
  if(cached&&cached.signature===signature&&now-cached.at<60_000){
    return cached.statsByModel.get(modelId)||null;
  }
  let db:DatabaseSync|undefined;
  const statsByModel=new Map<string,HistoryWindowStats>();
  try{
    db=new DatabaseSync(file,{readOnly:true});
    db.exec('PRAGMA busy_timeout=100');
    const metric=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:0;
    let currentFile='',prevInput=0,prevContext=0,prevModel='';
    const ensure=(id:string)=>{
      let entry=statsByModel.get(id);
      if(!entry){entry={peaks:[],maxContext:0};statsByModel.set(id,entry);}
      return entry;
    };
    for(const row of db.prepare('SELECT file,data FROM usage ORDER BY file,time,idx').iterate() as Iterable<{file:string;data:string}>){
      if(row.file!==currentFile){currentFile=row.file;prevInput=0;prevContext=0;prevModel='';}
      let parsed:any;
      try{parsed=JSON.parse(row.data);}catch{continue;}
      const id=normalizeAgyModel(parsed?.model||parsed?.displayModel);
      const stepInput=metric(parsed?.input)+metric(parsed?.cached)+metric(parsed?.cacheWrite);
      const stepContext=stepInput+metric(parsed?.output);
      if(id){
        const entry=ensure(id);
        if(stepContext>entry.maxContext)entry.maxContext=stepContext;
        if(prevInput>=COMPACTION_MIN_INPUT&&stepInput>0&&stepInput<prevInput*COMPACTION_DROP_RATIO&&(!prevModel||prevModel===id)){
          entry.peaks.push(prevContext);
          if(entry.peaks.length>24)entry.peaks.shift();
        }
      }
      prevInput=stepInput;prevContext=stepContext;prevModel=id||prevModel;
    }
    historyStatsCache.set(directory,{signature,at:now,statsByModel});
    if(historyStatsCache.size>8)historyStatsCache.delete(historyStatsCache.keys().next().value!);
    return statsByModel.get(modelId)||null;
  }catch{
    return null;
  }finally{db?.close();}
}

function ceilCleanPeak(target:number):number{
  // Round compaction peaks to the next clean 10K boundary so displayed capacity
  // never falls slightly behind the observed context right before compaction.
  return Math.ceil(target/10_000)*10_000;
}

function baselineContextWindow(id:string):number|null{
  if(/^gpt-oss/i.test(id))return 131_072;
  if(/^claude[.-]/i.test(id))return 200_000;
  if(/^gemini[.-]/i.test(id)){
    if(/tiered/i.test(id))return 160_000;
    if(/^gemini[.-](?:4\b|pro\b)/i.test(id))return 512_000;
    return 300_000;
  }
  return null;
}

function scaleAboveObserved(base:number,observed:number):number{
  const required=Math.max(base,Math.ceil(observed*1.05));
  if(required<=base)return base;
  for(const step of CONTEXT_STEPS){
    if(step>=required)return step;
  }
  return Math.ceil(required/100_000)*100_000;
}

export function agyContextWindow(model:string|undefined,options:AgyContextWindowOptions={}):number|null{
  const id=normalizeAgyModel(model);
  if(!id)return null;
  const base=baselineContextWindow(id);
  const localObserved=typeof options.observedContext==='number'&&Number.isFinite(options.observedContext)&&options.observedContext>0?options.observedContext:0;
  const localPeaks=(options.compactionPeaks||[]).filter(v=>typeof v==='number'&&Number.isFinite(v)&&v>=COMPACTION_MIN_INPUT);
  const history=readHistoryWindowStats(id,options.directory);
  const combinedPeaks=[...(history?.peaks||[]),...localPeaks];
  if(base===null&&!combinedPeaks.length&&localObserved<=0&&!(history&&history.maxContext>0))return null;

  const observed=Math.max(localObserved,history?.maxContext||0);
  if(combinedPeaks.length){
    // Use the highest recent compaction peak so a server-side limit increase
    // takes effect immediately instead of being anchored to older sessions.
    const recentPeak=Math.max(...combinedPeaks.slice(-3));
    if(localObserved<=recentPeak*1.15){
      return ceilCleanPeak(Math.max(recentPeak,observed));
    }
  }
  if(base!==null){
    return scaleAboveObserved(base,observed);
  }
  if(observed>0){
    return scaleAboveObserved(160_000,observed);
  }
  return null;
}

function recordCompactionPeak(state:Accumulator,peak:number){
  state.compactionPeaks.push(peak);
  if(state.compactionPeaks.length>16)state.compactionPeaks.shift();
}

function accumulate(state:Accumulator,rows:Iterable<Generation>,model?:string){
  const metric=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:0;
  for(const value of rows){
    const key=value.messageId?JSON.stringify([value.model,value.messageId]):null;
    if(key&&state.seen.has(key))continue;if(key)state.seen.add(key);
    const cached=metric(value.cached),input=metric(value.input)+cached+metric(value.cacheWrite),output=metric(value.output);
    const stepContext=input+output;
    const stepModel=normalizeAgyModel(value.model)||normalizeAgyModel(model);
    if(state.prevInput>=COMPACTION_MIN_INPUT&&input>0&&input<state.prevInput*COMPACTION_DROP_RATIO&&(!stepModel||!state.prevModel||stepModel===state.prevModel)){
      recordCompactionPeak(state,state.prevContext);
    }
    state.input+=input;state.cached+=cached;state.output+=output;state.reasoning+=metric(value.reasoning);
    if(stepContext>0){
      state.last=stepContext;state.context=stepContext;
      if(stepContext>state.maxContext)state.maxContext=stepContext;
      state.prevInput=input;state.prevContext=stepContext;
    }else if(state.last===null){
      state.last=0;state.context=0;
    }
    const rawModel=value.model&&!/^MODEL_PLACEHOLDER_/i.test(value.model)?value.model:undefined;
    if(rawModel)state.lastModel=rawModel;
    if(stepModel)state.prevModel=stepModel;
  }
}

function totalsOf(state:Accumulator,model?:string,directory?:string):Tokens|null{
  if(state.last===null)return null;
  const resolvedModel=state.lastModel||model;
  const contextWindow=agyContextWindow(resolvedModel,{
    observedContext:Math.max(state.maxContext,state.context??0),
    compactionPeaks:state.compactionPeaks,
    directory,
  });
  return {
    input:state.input,cached:state.cached,output:state.output,reasoning:state.reasoning,
    total:state.input+state.output,last:state.last,context:state.context,contextWindow,
    ...(state.context!==null&&contextWindow!==null?{contextState:'estimated' as const}:{}),
  };
}

function newAccumulator():Accumulator{
  return {seen:new Set(),input:0,cached:0,output:0,reasoning:0,last:null,context:null,lastModel:undefined,maxContext:0,prevInput:0,prevContext:0,prevModel:undefined,compactionPeaks:[]};
}

function sumGenerations(rows:Iterable<Generation>,model?:string,directory?:string):Tokens|null{
  const state=newAccumulator();
  accumulate(state,rows,model);return totalsOf(state,model,directory);
}

function readNative(file:string,model?:string,directory?:string):Tokens|null{
  let db:DatabaseSync|undefined;
  try{
    const stat=statSync(file,{bigint:true}),wal=(()=>{try{return statSync(file+'-wal',{bigint:true});}catch{return null;}})();
    const signature=[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs,wal?.size,wal?.mtimeNs,wal?.ctimeNs,model,directory||''].join(':');
    const cached=nativeCache.get(file);if(cached?.signature===signature)return cached.tokens;
    db=new DatabaseSync(file,{readOnly:true});db.exec('PRAGMA busy_timeout=100; BEGIN');
    // Resuming is only valid while the previously consumed rows are untouched:
    // Hash consumed rows without decoding them, including corrections before
    // the tail. A rewritten history falls back to one decoding pass.
    let step=cached?.step;
    let digest=createHash('sha256');
    if(step){
      for(const row of db.prepare('SELECT idx,data FROM gen_metadata WHERE idx<=? AND length(data)<=16777216 ORDER BY idx').iterate(step.lastIdx) as Iterable<{idx:number;data:Uint8Array}>){digest.update(row.idx+':'+row.data.byteLength+':');digest.update(row.data);}
      if(digest.copy().digest('base64')!==step.digest){step=undefined;digest=createHash('sha256');}
    }
    const state=step?step.state:newAccumulator();
    let lastIdx=step?step.lastIdx:-1;
    const rows=db.prepare('SELECT idx,data FROM gen_metadata WHERE idx>? AND length(data)<=16777216 ORDER BY idx').iterate(lastIdx) as Iterable<{idx:number;data:Uint8Array}>;
    let failedRow=false;
    for(const row of rows){
      try{const usage=agyGenerationUsage(row.data);if(usage)accumulate(state,[usage],model);}
      catch{/* An unfinished row is skipped now; without a resume point the next full pass retries it. */failedRow=true;}
      lastIdx=row.idx;digest.update(row.idx+':'+row.data.byteLength+':');digest.update(row.data);
    }
    const tokens=totalsOf(state,model,directory);
    nativeCache.set(file,{signature,tokens,step:failedRow?undefined:{lastIdx,digest:digest.digest('base64'),state}});if(nativeCache.size>32)nativeCache.delete(nativeCache.keys().next().value!);
    return tokens;
  }catch{return null;}
  finally{db?.close();}
}

export function readAgySessionTokens(session:string,directory=defaultAnalyticsDir(),model?:string):Tokens|null{
  if(!/^[a-zA-Z0-9_-]{1,100}$/.test(session))return null;
  const file=path.join(directory,'agy-usage.sqlite');
  let db:DatabaseSync|undefined;
  try{
    const home=process.env.USERPROFILE||os.homedir();
    const conversations=['antigravity-cli','antigravity'].map(name=>path.join(home,'.gemini',name,'conversations',session+'.db'));
    for(const conversation of conversations){const tokens=readNative(conversation,model,directory);if(tokens)return tokens;}
    db=new DatabaseSync(file,{readOnly:true});
    db.exec('PRAGMA busy_timeout=100');
    const rows=conversations.flatMap(conversation=>db!.prepare('SELECT data FROM usage WHERE lower(file)=lower(?) ORDER BY time,idx').all(conversation) as {data:string}[]);
    return sumGenerations(rows.map(row=>JSON.parse(row.data) as Generation),model,directory);
  }catch{return null;}
  finally{db?.close();}
}

export function readAgyThreadTokens(threadId:string,directory=defaultAnalyticsDir()):Tokens|null{
  if(!/^antigravity-[a-f0-9-]{36}$/i.test(threadId))return null;
  const fallbackSession=threadId.slice('antigravity-'.length);
  let db:DatabaseSync|undefined;
  let meta:{transport?:string;session?:string;actualModel?:string;model?:string}|null=null;
  try{
    db=new DatabaseSync(path.join(appHome(),'state.sqlite'),{readOnly:true});
    db.exec('PRAGMA busy_timeout=500');
    const row=db.prepare('SELECT payload FROM agent_sessions WHERE id=?').get(threadId) as {payload:string}|undefined;
    meta=row?JSON.parse(row.payload):null;
  }catch{meta=null;}
  finally{db?.close();}
  if(meta?.transport==='acp')return null;
  const session=typeof meta?.session==='string'&&meta.session?meta.session:fallbackSession;
  return readAgySessionTokens(session,directory,meta?.actualModel||meta?.model);
}
