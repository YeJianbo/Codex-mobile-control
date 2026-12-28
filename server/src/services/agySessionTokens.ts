import path from 'node:path';
import os from 'node:os';
import {appHome,codexHome} from './paths.js';
import {stat as statAsync} from 'node:fs/promises';
import {rustRead} from './rustRead.js';

export type Tokens={
  input:number;cached:number;output:number;reasoning:number;total:number;last:number|null;
  contextWindow:number|null;context:number|null;contextState?:'estimated'|'reported'|'awaiting_usage'|'unavailable';
};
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
type HistoryBackoffEntry={signature:string;until:number};
const HISTORY_CACHE_TTL_MS=60_000;
const HISTORY_RUST_BACKOFF_MS=15_000;
const SESSION_RUST_ENTRY_BACKOFF_MS=5_000;
const MAX_VERIFIED_SESSION_CACHE=64;
const historyStatsCache=new Map<string,HistoryCacheEntry>();
const historyLoads=new Map<string,Promise<string|undefined>>();
const historyRustBackoff=new Map<string,HistoryBackoffEntry>();
const sessionLoads=new Map<string,Promise<Tokens|null>>();
const threadLoads=new Map<string,Promise<Tokens|null>>();
const sessionRustBackoff=new Map<string,number>();
type VerifiedSessionEntry={
  tokens:Tokens;
  source:'native'|'analytics';
  stateSig?:string;
  analyticsSig?:string;
  conversations:string[];
  conversationSigs:(string|undefined)[];
  analyticsFile:string;
};
const verifiedSessionTokens=new Map<string,VerifiedSessionEntry>();

type RustSessionSnapshot={
  source:'native'|'analytics';
  input:number;cached:number;output:number;reasoning:number;total:number;
  last:number|null;context:number|null;lastModel:string|null;modelHint?:string|null;session?:string|null;
  maxContext:number;compactionPeaks:number[];
};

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

async function historySignatureAsync(file:string):Promise<string|undefined>{
  try{
    const [stat,wal]=await Promise.all([
      statAsync(file,{bigint:true}),
      statAsync(file+'-wal',{bigint:true}).catch(()=>undefined),
    ]);
    return [stat.ino,stat.size,stat.mtimeNs,wal?.ino,wal?.size,wal?.mtimeNs].join(':');
  }catch{return undefined;}
}

function clearHistoryState(directory:string){
  historyStatsCache.delete(directory);
  historyRustBackoff.delete(directory);
}

function cacheHistory(directory:string,signature:string,statsByModel:Map<string,HistoryWindowStats>){
  historyStatsCache.set(directory,{signature,at:Date.now(),statsByModel});
  if(historyStatsCache.size>8)historyStatsCache.delete(historyStatsCache.keys().next().value!);
}

function setBackoff(map:Map<string,HistoryBackoffEntry>,directory:string,signature:string,ttlMs:number){
  map.set(directory,{signature,until:Date.now()+ttlMs});
  if(map.size>8)map.delete(map.keys().next().value!);
}

/** Rust agy_windows is always called with aggregate:true, so its reply is
 * the aggregated {model:{peaks,maxContext}} record ({} = legitimate empty:
 * missing file / no usage table), never the non-aggregated runs array. */
function statsFromReply(reply:Record<string,HistoryWindowStats>):Map<string,HistoryWindowStats>{
  const stats=new Map<string,HistoryWindowStats>();
  for(const [id,entry] of Object.entries(reply||{})){
    if(id&&entry&&Array.isArray(entry.peaks)){
      stats.set(id,{
        peaks:entry.peaks.length>24?entry.peaks.slice(-24):entry.peaks,
        maxContext:entry.maxContext,
      });
    }
  }
  return stats;
}

// Called on the AGY worker before the context-window read. A missing reader
// leaves the history cache cold rather than scanning SQLite synchronously.
async function prepareAgyWindowsWithSig(directory=defaultAnalyticsDir(),known?:{sig:string|undefined}):Promise<string|undefined>{
  const file=path.join(directory,'agy-usage.sqlite');
  const signature=known?known.sig:await historySignatureAsync(file);
  if(!signature){
    clearHistoryState(directory);
    return undefined;
  }
  const now=Date.now();
  const cached=historyStatsCache.get(directory);
  if(cached?.signature===signature&&now-cached.at<HISTORY_CACHE_TTL_MS)return signature;
  const backoff=historyRustBackoff.get(directory);
  if(backoff?.signature===signature&&now<backoff.until)return signature;
  const key=directory+'\0'+signature;
  const pending=historyLoads.get(key);
  if(pending)return pending;
  const task=(async()=>{
    let activeSig=signature;
    for(let attempt=0;attempt<2;attempt++){
      const reply=await rustRead<Record<string,HistoryWindowStats>>('agy_windows',{
        file,minInput:COMPACTION_MIN_INPUT,ratio:COMPACTION_DROP_RATIO,aggregate:true,
      });
      const latestSig=await historySignatureAsync(file);
      if(!latestSig){
        clearHistoryState(directory);
        return undefined;
      }
      if(!reply){
        setBackoff(historyRustBackoff,directory,latestSig,HISTORY_RUST_BACKOFF_MS);
        return latestSig;
      }
      if(latestSig===activeSig){
        historyRustBackoff.delete(directory);
        cacheHistory(directory,activeSig,statsFromReply(reply));
        return activeSig;
      }
      activeSig=latestSig;
    }
    return activeSig;
  })().finally(()=>{
    if(historyLoads.get(key)===task)historyLoads.delete(key);
  });
  historyLoads.set(key,task);
  return task;
}

export async function prepareAgyWindows(directory=defaultAnalyticsDir()){
  await prepareAgyWindowsWithSig(directory);
}

// Async paths never trigger a synchronous full-table SQLite scan or sync stat:
// they consume the signature already probed asynchronously (keeping stale
// entries while a write invalidates the signature) and leave cold history null.
function readCachedHistoryWindowStatsBySig(modelId:string,directory=defaultAnalyticsDir(),signature?:string):HistoryWindowStats|null{
  if(!modelId)return null;
  if(!signature){
    clearHistoryState(directory);
    return null;
  }
  const cached=historyStatsCache.get(directory);
  if(!cached)return null;
  return cached.statsByModel.get(modelId)||null;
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
    if(/^gemini[.-](?:4\b|pro\b|helium\b)/i.test(id))return 512_000;
    return 300_000;
  }
  return null;
}

export function agyBaselineContextWindow(model:string|undefined):number|null{
  const id=normalizeAgyModel(model);
  return id?baselineContextWindow(id):null;
}

function scaleAboveObserved(base:number,observed:number):number{
  const required=Math.max(base,Math.ceil(observed*1.05));
  if(required<=base)return base;
  for(const step of CONTEXT_STEPS){
    if(step>=required)return step;
  }
  return Math.ceil(required/100_000)*100_000;
}

function computeAgyContextWindow(model:string|undefined,options:AgyContextWindowOptions={},historySig?:string):number|null{
  const id=normalizeAgyModel(model);
  if(!id)return null;
  const base=baselineContextWindow(id);
  const localObserved=typeof options.observedContext==='number'&&Number.isFinite(options.observedContext)&&options.observedContext>0?options.observedContext:0;
  const localPeaks=(options.compactionPeaks||[]).filter(v=>typeof v==='number'&&Number.isFinite(v)&&v>=COMPACTION_MIN_INPUT);
  // History peaks/maxContext come only from the agy_windows-prepared cache;
  // this path never scans the usage table itself.
  const history=readCachedHistoryWindowStatsBySig(id,options.directory,historySig);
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

export async function agyContextWindowAsync(model:string|undefined,options:AgyContextWindowOptions={}):Promise<number|null>{
  const historySig=await prepareAgyWindowsWithSig(options.directory);
  return computeAgyContextWindow(model,options,historySig);
}

function agyConversationDirs():string[]{
  const home=process.env.USERPROFILE||os.homedir();
  return ['antigravity-cli','antigravity'].map(name=>path.join(home,'.gemini',name,'conversations'));
}

function agyConversationPaths(session:string):string[]{
  return agyConversationDirs().map(dir=>path.join(dir,session+'.db'));
}

function cacheVerifiedTokens(key:string,entry:VerifiedSessionEntry){
  verifiedSessionTokens.delete(key);
  verifiedSessionTokens.set(key,entry);
  if(verifiedSessionTokens.size>MAX_VERIFIED_SESSION_CACHE){
    verifiedSessionTokens.delete(verifiedSessionTokens.keys().next().value!);
  }
}

type PreloadedVerifiedSigs={hasStateSig?:boolean;stateSig?:string;hasAnalyticsSig?:boolean;analyticsSig?:string};

async function readValidVerifiedTokensAsync(key:string,stateFile?:string,preloaded?:PreloadedVerifiedSigs):Promise<Tokens|undefined>{
  const prior=verifiedSessionTokens.get(key);
  if(!prior)return undefined;
  // A changed state.sqlite may rebind the same threadId to another session,
  // transport (acp), or model. Never serve a previous session's cached totals.
  const stateTask=stateFile!==undefined
    ?(preloaded?.hasStateSig?Promise.resolve(preloaded.stateSig):historySignatureAsync(stateFile))
    :Promise.resolve(undefined);
  const convTasks=prior.conversations.map(file=>historySignatureAsync(file));
  const analyticsTask=prior.source==='analytics'
    ?(preloaded?.hasAnalyticsSig?Promise.resolve(preloaded.analyticsSig):historySignatureAsync(prior.analyticsFile))
    :Promise.resolve(undefined);
  const [currentStateSig,currentSigs,currentAnalyticsSig]=await Promise.all([
    stateTask,
    Promise.all(convTasks),
    analyticsTask,
  ]);
  if(stateFile!==undefined&&currentStateSig!==prior.stateSig){
    verifiedSessionTokens.delete(key);
    return undefined;
  }
  const hasNative=currentSigs.some(Boolean);
  if(prior.source==='native'){
    // Native totals belong to the resolved session's own DB; every backing
    // path must keep its exact signature, including absence.
    if(prior.conversationSigs.length!==currentSigs.length||currentSigs.some((sig,index)=>sig!==prior.conversationSigs[index])){
      verifiedSessionTokens.delete(key);
      return undefined;
    }
    return prior.tokens;
  }
  // Analytics totals only stay valid while analyticsFile exists and no native
  // session DB has appeared (which would supersede analytics).
  if(hasNative||currentAnalyticsSig!==prior.analyticsSig||!prior.analyticsSig){
    verifiedSessionTokens.delete(key);
    return undefined;
  }
  return prior.tokens;
}

type RustSessionOutcome={hit:true;tokens:Tokens|null}|{hit:false};

async function runSessionRust(
  key:string,
  directory:string,
  input:{conversations?:string[];conversationDirs?:string[];analyticsFile:string;stateFile?:string;model?:string|null;minInput:number;ratio:number;threadId?:string},
  model?:string,
):Promise<RustSessionOutcome>{
  const now=Date.now();
  const entryUntil=sessionRustBackoff.get(key)||0;
  const canTryRust=now>=entryUntil;
  // Capture pre-read signatures before dispatching Rust IPC so a snapshot read
  // before a concurrent rebind can never be stored under the post-rebind sig.
  const [stateSigBefore,analyticsSigBefore]=await Promise.all([
    input.stateFile!==undefined?historySignatureAsync(input.stateFile):Promise.resolve(undefined),
    historySignatureAsync(input.analyticsFile),
  ]);
  const windowsTask=prepareAgyWindowsWithSig(directory,{sig:analyticsSigBefore});
  const rustPromise=canTryRust
    ?rustRead<RustSessionSnapshot|null>('agy_session_tokens',input)
    :Promise.resolve(undefined);
  const [windowsSig,snapshot]=await Promise.all([
    windowsTask,
    rustPromise,
  ]);
  if(snapshot!==undefined){
    sessionRustBackoff.delete(key);
    if(snapshot===null){
      // Confirmed miss / ACP / no data: drop any prior verified entry and do not rescan.
      verifiedSessionTokens.delete(key);
      return {hit:true,tokens:null};
    }
    const tokens=finalizeSnapshot(snapshot,snapshot.modelHint??model,directory,windowsSig);
    const backingConversations=input.conversations
      ??(input.conversationDirs&&snapshot.session
        ?input.conversationDirs.map(dir=>path.join(dir,snapshot.session+'.db'))
        :null);
    if(backingConversations){
      const [stateSigAfter,conversationSigs]=await Promise.all([
        input.stateFile!==undefined?historySignatureAsync(input.stateFile):Promise.resolve(undefined),
        Promise.all(backingConversations.map(file=>historySignatureAsync(file))),
      ]);
      if(input.stateFile===undefined||stateSigAfter===stateSigBefore){
        cacheVerifiedTokens(key,{
          tokens,
          source:snapshot.source,
          stateSig:stateSigBefore,
          analyticsSig:analyticsSigBefore,
          conversations:backingConversations,
          conversationSigs,
          analyticsFile:input.analyticsFile,
        });
      }else{
        verifiedSessionTokens.delete(key);
      }
    }else if(input.stateFile!==undefined){
      verifiedSessionTokens.delete(key);
    }
    return {hit:true,tokens};
  }
  if(canTryRust){
    sessionRustBackoff.set(key,Date.now()+SESSION_RUST_ENTRY_BACKOFF_MS);
    if(sessionRustBackoff.size>32)sessionRustBackoff.delete(sessionRustBackoff.keys().next().value!);
  }
  // Distinguish query failure from miss: preserve last verified tokens only when
  // backing identity is unchanged; async callers never scan SQLite themselves.
  // When Rust actually ran (and waited), re-stat all backing files so changes
  // during the IPC wait are never masked; during backoff reuse the fresh probes.
  const prior=await readValidVerifiedTokensAsync(
    key,
    input.stateFile,
    canTryRust?undefined:{
      hasStateSig:input.stateFile!==undefined,
      stateSig:stateSigBefore,
      hasAnalyticsSig:true,
      analyticsSig:analyticsSigBefore,
    },
  );
  if(prior)return {hit:true,tokens:prior};
  return {hit:false};
}

function finalizeSnapshot(snapshot:RustSessionSnapshot,model?:string,directory?:string,historySig?:string):Tokens{
  const resolvedModel=snapshot.lastModel||model;
  const contextWindow=computeAgyContextWindow(resolvedModel,{
    observedContext:Math.max(snapshot.maxContext,snapshot.context??0),
    compactionPeaks:snapshot.compactionPeaks,
    directory,
  },historySig);
  return {
    input:snapshot.input,cached:snapshot.cached,output:snapshot.output,reasoning:snapshot.reasoning,
    total:snapshot.total,last:snapshot.last,context:snapshot.context,contextWindow,
    ...(snapshot.context!==null&&contextWindow!==null?{contextState:'estimated' as const}:{}),
  };
}

export async function readAgySessionTokensAsync(session:string,directory=defaultAnalyticsDir(),model?:string):Promise<Tokens|null>{
  if(!/^[a-zA-Z0-9_-]{1,100}$/.test(session))return null;
  const analyticsFile=path.join(directory,'agy-usage.sqlite');
  const conversations=agyConversationPaths(session);
  const key=JSON.stringify([analyticsFile,conversations,model||'']);
  const pending=sessionLoads.get(key);
  if(pending)return pending;
  const task=(async()=>{
    const resolved=await runSessionRust(key,directory,{
      conversations,analyticsFile,model:model||null,minInput:COMPACTION_MIN_INPUT,ratio:COMPACTION_DROP_RATIO,
    },model);
    return resolved.hit?resolved.tokens:null;
  })().finally(()=>{
    if(sessionLoads.get(key)===task)sessionLoads.delete(key);
  });
  sessionLoads.set(key,task);
  return task;
}

export async function readAgyThreadTokensAsync(threadId:string,directory=defaultAnalyticsDir()):Promise<Tokens|null>{
  if(!/^antigravity-[a-f0-9-]{36}$/i.test(threadId))return null;
  const analyticsFile=path.join(directory,'agy-usage.sqlite');
  const stateFile=path.join(appHome(),'state.sqlite');
  const conversationDirs=agyConversationDirs();
  const key=JSON.stringify(['thread',stateFile,analyticsFile,conversationDirs,threadId]);
  const pending=threadLoads.get(key);
  if(pending)return pending;
  const task=(async()=>{
    const resolved=await runSessionRust(key,directory,{
      threadId,stateFile,conversationDirs,analyticsFile,minInput:COMPACTION_MIN_INPUT,ratio:COMPACTION_DROP_RATIO,
    });
    return resolved.hit?resolved.tokens:null;
  })().finally(()=>{
    if(threadLoads.get(key)===task)threadLoads.delete(key);
  });
  threadLoads.set(key,task);
  return task;
}
