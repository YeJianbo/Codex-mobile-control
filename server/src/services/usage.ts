import fs from 'node:fs/promises';
import path from 'node:path';
import {codexHome} from './paths.js';
import {readCodexThreadUsage} from './codexSessions.js';
import type {CodexAppServerClient} from '../codex/appServerClient.js';
import {UsageTrends,type UsageChart} from './usageTrends.js';
import {notificationTokenInfo,type TokenSnapshot} from './codexTokenUsage.js';
import {CodexSubagentUsage,type NotificationOp,type SessionTokenLedger} from './sessionTokenLedger.js';
import {subagentMetadata} from './subagentThreads.js';
import {sqliteErrorCode} from './sqliteWriteRetry.js';
import {rustRead} from './rustRead.js';

const number=(value:unknown):number|null=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
export function creditBalance(value:any){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const raw=value.balance;
  const balance=typeof raw==='number'||typeof raw==='string'&&raw.trim()!==''?number(Number(raw)):null;
  return {balance,unlimited:value.unlimited===true,hasCredits:typeof value.hasCredits==='boolean'?value.hasCredits:typeof value.has_credits==='boolean'?value.has_credits:null};
}
const isContextEstimate=(last:any)=>number(last?.total_tokens)!==null&&last.total_tokens>0&&last.input_tokens===0&&last.output_tokens===0;
export function quotaWindows(response:any){
  const limits=response?.rateLimitsByLimitId&&Object.keys(response.rateLimitsByLimitId).length?Object.values(response.rateLimitsByLimitId):response?.rateLimits?[response.rateLimits]:[];
  return limits.flatMap((limit:any)=>['primary','secondary'].flatMap(key=>{
    const window=limit?.[key];if(!window)return [];
    const used=number(window.usedPercent);
    return [{name:limit.limitName||limit.limitId||'Codex',durationMins:number(window.windowDurationMins),remainingPercent:used===null?null:Math.max(0,Math.min(100,100-used)),resetsAt:number(window.resetsAt)}];
  }));
}
export function tokenCounts(info:any,contextPending=false){
  if(!info)return null;
  const total=info.total_token_usage||{},last=info.last_token_usage||{};
  const context=number(last.total_tokens),contextWindow=number(info.model_context_window);
  // Codex emits a post-compaction context estimate with nonzero total but zero
  // request input/output. It is not a completed API request or a zero balance.
  const contextOnly=isContextEstimate(last);
  return {input:number(total.input_tokens),cached:number(total.cached_input_tokens),output:number(total.output_tokens),reasoning:number(total.reasoning_output_tokens),total:number(total.total_tokens),
    last:contextOnly?null:context,context:contextPending?null:context,contextWindow,
    contextPercent:!contextPending&&context!==null&&contextWindow!==null&&contextWindow>0?context/contextWindow*100:null,
    contextState:contextPending?'awaiting_usage':context===null?'unavailable':contextOnly?'compacted':'reported'};
}
type QuotaIdentity={home:string;account:string|null;key:string};
async function quotaIdentity():Promise<QuotaIdentity>{
  const home=codexHome();
  const auth=await fs.readFile(path.join(home,'auth.json'),'utf8').then(JSON.parse).catch(()=>null);
  const value=auth?.tokens?.account_id;
  const account=typeof value==='string'&&value?value:null;
  return {home,account,key:JSON.stringify([home,account])};
}
const emptyQuota=()=>({windows:[],credits:null,plan:null,updatedAt:null,source:null,stale:true});
async function savedQuota(identity:QuotaIdentity){
  try{
    const {home,account}=identity;
    const saved=await fs.readFile(path.join(home,'codexmate','local-console','quota-current.json'),'utf8').then(JSON.parse);
    if(!account||!(saved.accountKey===account||saved.accountKey?.endsWith('::'+account)))return null;
    const convert=(w:any)=>w?{usedPercent:w.used_percent,windowDurationMins:typeof w.limit_window_seconds==='number'?w.limit_window_seconds/60:null,resetsAt:w.reset_at}:null;
    return {windows:quotaWindows({rateLimits:{limitId:'codex',primary:convert(saved.primary),secondary:convert(saved.secondary)}}),credits:creditBalance(saved.credits),creditsUpdatedAt:saved.at,subscriptionEstimate:saved.subscriptionEstimate??null,plan:saved.plan||null,updatedAt:saved.at,source:'local-console-cache',stale:true};
  }catch{return null;}
}
export const TREND_MAX_POINTS=600;

class QuotaHistory {
  private loaded?:string;
  private pending=new Map<string,Promise<void>>();
  private latestKey='';

  private async load(file:string,account:string){
    const prepared=await rustRead<{ok:boolean}>('quota_trend',{prepareHistory:true,file,account,key:this.latestKey});
    if(!prepared?.ok)throw Error('额度历史暂不可用');
  }

  async probe({home,account}:QuotaIdentity){
    if(!account)return null;
    const file=path.join(home,'codexmate','local-console','quota-history.jsonl');
    try{
      const stat=await fs.stat(file);
      const key=JSON.stringify([home,account,stat.size,stat.mtimeMs,stat.ctimeMs]);
      this.latestKey=key;
      if(this.loaded!==key){
        let read=this.pending.get(key);
        if(!read){
          read=this.load(file,account).then(()=>{
            if(this.latestKey===key)this.loaded=key;
          }).finally(()=>this.pending.delete(key));
          this.pending.set(key,read);
        }
        await read;
      }
      return {file,key};
    }catch{return null;}
  }
}

export class UsageReader {
  private family?:CodexSubagentUsage;
  private trends=new UsageTrends();
  private history=new QuotaHistory();
  private cached:any=null;
  private captured=0;
  private pending:Promise<any>|null=null;
  private fallback:Promise<void>|null=null;
  private retryAfter=0;
  private quotaScope='';
  private quotaVersion=0;
  private live=new Map<string,TokenSnapshot>();
  private compactions=new Map<string,{itemId:string;startedAt:string;before:TokenSnapshot|undefined;completed:boolean}>();
  private pendingLedgerOps:NotificationOp[]=[];
  private ledgerFlushTask:Promise<void>|null=null;
  private ledgerFlushQueued=false;
  private logLedgerError=(site:string,error:unknown)=>{try{process.stderr.write(JSON.stringify({level:'warn',event:'sqlite-write',site,errorCode:sqliteErrorCode(error),errorMessage:error instanceof Error?error.message:String(error)})+'\n');}catch{}};
  private enqueueLedger=(op:NotificationOp)=>{
    this.pendingLedgerOps.push(op);
    // One scheduled or in-flight flush drains every frame; scheduling per
    // event would pile up a suspended promise per notification under backlog.
    if(this.ledgerFlushTask||this.ledgerFlushQueued)return;
    this.ledgerFlushQueued=true;
    queueMicrotask(()=>{this.ledgerFlushQueued=false;void this.flushLedger();});
  };
  private applyLedgerOps=async(ops:NotificationOp[])=>{
    const ledger=this.ledger!;
    // Siblings sharing an ancestor notify that ancestor once per batch.
    const notified=new Set<string>();
    const notifyAncestor=(parent:string)=>{if(notified.has(parent))return;notified.add(parent);this.updated(parent);};
    let ancestors:Map<string,string[]>|undefined;
    try{ancestors=await ledger.applyNotificationBatch(ops);}
    catch(error){
      // Partial batches surface their failure here, but ops that did land
      // still owe their ancestors a refresh (all-failed ids were already
      // excluded by the ledger before throwing).
      const landed=(error as {ancestors?:unknown})?.ancestors;
      if(landed instanceof Map)for(const parents of landed.values())for(const parent of parents)try{notifyAncestor(parent);}catch(notifyError){this.logLedgerError('sessionUsage.ancestors(notification)',notifyError);}
      this.logLedgerError('sessionUsage.applyNotificationBatch(notification)',error);return;
    }
    if(ancestors){
      for(const parents of ancestors.values())for(const parent of parents)try{notifyAncestor(parent);}catch(error){this.logLedgerError('sessionUsage.ancestors(notification)',error);}
      return;
    }
    // A file-database batch never reaches here with work undone: success
    // returns ancestors above and every failure throws into the catch.
    // This loop serves only synchronous-path ledgers (memory/custom DB
    // or an open transaction), whose frames were never sent to Rust.
    for(let i=0;i<ops.length;i++){
      const op=ops[i];
      if(op.kind==='relate'){
        try{
          const outcome=await ledger.relateAsync(op.threadId,op.parentId,op.name,op.agent);
          if(outcome!=='ok')throw Error(outcome==='failed'?'用量关联写入失败':outcome==='busy'?'用量关联写入繁忙':'用量关联写入未确认');
        }catch(error){this.logLedgerError('sessionUsage.relate(notification)',error);}
      }else{
        let recorded=false;
        try{await ledger.recordSnapshotAsync(op.threadId,op.snapshot);recorded=true;}catch(error){this.logLedgerError('sessionUsage.recordSnapshot(notification)',error);}
        if(recorded)try{for(const parent of ledger.ancestors(op.threadId))notifyAncestor(parent);}catch(error){this.logLedgerError('sessionUsage.ancestors(notification)',error);}
      }
    }
  };
  private flushLedger=async():Promise<void>=>{
    if(this.ledgerFlushTask)return this.ledgerFlushTask;
    if(!this.pendingLedgerOps.length)return;
    const task=(async()=>{
      while(this.pendingLedgerOps.length){
        // Bounded frames: a still-arriving backlog cannot grow one batch
        // without limit, and each frame commits (or replays) on its own.
        const ops=this.pendingLedgerOps.splice(0,256);
        await this.applyLedgerOps(ops);
      }
    })();
    this.ledgerFlushTask=task;
    try{await task;}catch(error){this.logLedgerError('sessionUsage.flush(notification)',error);}finally{if(this.ledgerFlushTask===task)this.ledgerFlushTask=null;}
    // An op enqueued between the loop's last check and the cleanup above
    // must not strand: restart within this same drain readers await.
    if(this.pendingLedgerOps.length&&!this.ledgerFlushTask)return this.flushLedger();
  };
  private drainLedger=async():Promise<void>=>{
    while(this.pendingLedgerOps.length||this.ledgerFlushTask)await this.flushLedger();
  };
  private notification=(event:any)=>{
    if(event.method==='thread/started'&&this.ledger){
      const thread=event.params?.thread,parent=thread&&subagentMetadata(thread)?.parentThreadId;
      // Ledger persistence must never break app-server notification handling:
      // a busy throw here would surface in the client's read loop. The live
      // snapshot below stays authoritative for this process.
      if(parent&&typeof thread.id==='string'){
        if(this.ledger.canBatchNotifications())this.enqueueLedger({kind:'relate',threadId:thread.id,parentId:parent,name:thread.name||thread.agentNickname||'子代理',agent:'codex'});
        else try{this.ledger.relate(thread.id,parent,thread.name||thread.agentNickname||'子代理');}catch(error){this.logLedgerError('sessionUsage.relate(notification)',error);}
      }
    }
    const threadId=event?.params?.threadId;if(typeof threadId!=='string')return;
    const at=new Date().toISOString();
    if(event.method==='thread/tokenUsage/updated'){
      const info=notificationTokenInfo(event.params.tokenUsage);if(!info)return;
      const batched=this.ledger?.canBatchNotifications()??false;
      if(this.ledger&&batched)this.enqueueLedger({kind:'snapshot',threadId,snapshot:{info,updatedAt:at}});
      else if(this.ledger)try{this.ledger.recordSnapshot(threadId,{info,updatedAt:at});}catch(error){this.logLedgerError('sessionUsage.recordSnapshot(notification)',error);}
      this.live.set(threadId,{info,updatedAt:at});this.updated(threadId);
      // Batched writes notify ancestors only after the Rust commit lands;
      // synchronous fallback keeps the original immediate order.
      if(!batched)try{for(const parent of this.ledger?.ancestors(threadId)||[])this.updated(parent);}catch(error){this.logLedgerError('sessionUsage.ancestors(notification)',error);}
    }else if(event.method==='item/started'&&event.params.item?.type==='contextCompaction'){
      const itemId=event.params.item.id||'';
      if(itemId&&this.compactions.get(threadId)?.itemId===itemId)return;
      this.compactions.delete(threadId);
      this.compactions.set(threadId,{itemId,startedAt:at,before:this.live.get(threadId),completed:false});
      if(this.compactions.size>128)this.compactions.delete(this.compactions.keys().next().value!);
    }else if(event.method==='item/completed'&&event.params.item?.type==='contextCompaction'){
      const before=this.live.get(threadId);
      const last=before?.info.last_token_usage;
      const itemId=event.params.item.id||'',started=this.compactions.get(threadId);
      const sameCompaction=started&&started.itemId===itemId;
      if(sameCompaction&&started.completed)return;
      if(sameCompaction)started.completed=true;
      // A context-only snapshot may arrive before completion. With a start
      // event, it must have arrived during this compaction, not a previous one.
      if(!before?.contextPending&&isContextEstimate(last)&&
        (!sameCompaction||before!==started.before))return;
      this.live.set(threadId,{info:before?.info||{},updatedAt:before?.updatedAt||at,observedAt:at,contextPending:true,
        ...(sameCompaction?{compactionStartedAt:started.startedAt}:{})});this.updated(threadId);
    }
    if(this.live.size>128)this.live.delete(this.live.keys().next().value!);
  };
  constructor(private codex:CodexAppServerClient,private updated:(threadId:string)=>void=()=>{},private ledger?:SessionTokenLedger){
    if(ledger)this.family=new CodexSubagentUsage(ledger);
    if(typeof codex.on==='function')codex.on('notification',this.notification);
  }
  private async quota(identity:QuotaIdentity){
    if(this.quotaScope!==identity.key){
      this.quotaScope=identity.key;this.quotaVersion++;
      this.cached=null;this.captured=0;this.retryAfter=0;this.fallback=null;
    }
    const version=this.quotaVersion;
    const current=()=>this.quotaVersion===version;
    if(this.cached&&Date.now()-this.captured<30000)return this.cached;
    if(!this.cached){
      this.fallback??=(async()=>{const saved=await savedQuota(identity);if(current())this.cached??=saved||emptyQuota();})().finally(()=>{if(current())this.fallback=null;});
      await this.fallback;
    }
    if(!current())return emptyQuota();
    // Show the last known quota immediately. Retain the actual RPC promise so a
    // slow backend does not accumulate orphan requests after an HTTP timeout.
    if(!this.pending&&Date.now()>=this.retryAfter)this.pending=(async()=>{
      try{
        const response:any=await this.codex.request('account/rateLimits/read',{});
        if(!current()||(await quotaIdentity()).key!==identity.key)return null;
        const limit=(response?.rateLimitsByLimitId?.codex??response?.rateLimits) as any;
        const saved=await savedQuota(identity);if(!current())return null;
        const liveCredits=creditBalance(limit?.credits),updatedAt=new Date().toISOString();
        const value={windows:quotaWindows(response),credits:liveCredits??saved?.credits??null,creditsUpdatedAt:liveCredits?updatedAt:saved?.creditsUpdatedAt??null,subscriptionEstimate:saved?.subscriptionEstimate??null,plan:limit?.planType||null,updatedAt,source:'codex',stale:false};
        this.cached=value;this.captured=Date.now();return value;
      }catch{
        if(!current())return null;
        const saved=await savedQuota(identity);
        if(!current())return null;
        this.retryAfter=Date.now()+30000;
        this.cached=saved||{...this.cached,stale:true};return this.cached;
      }
    })().finally(()=>{this.pending=null;});
    await Promise.resolve();
    return !current()?emptyQuota():this.captured&&Date.now()-this.captured<30000?this.cached:{...this.cached,stale:true};
  }
  async sampleQuota():Promise<void>{
    // CODEX_MOBILE_CONTROL_QUOTA_SAMPLE=0 turns sampling off: profiling an
    // isolated copy must not spend the real account's quota requests.
    if(process.env.CODEX_MOBILE_CONTROL_QUOTA_SAMPLE==='0')return;
    const identity=await quotaIdentity(),quota=await this.quota(identity);
    if(!quota.stale&&identity.account&&this.quotaScope===identity.key)await this.trends.record(quota.windows,Date.now(),identity.key);
  }
  // Other harnesses report quota through their own CLI. They share this sample
  // store so the phone gets the same 5h/7d history for every assistant.
  async recordExternalQuota(scope:string,windows:{name:string;durationMins:number|null;remainingPercent:number|null}[],now=Date.now()):Promise<void>{
    await this.trends.record(windows,now,scope);
  }
  async externalQuotaTrend(scope:string,days=7,now=Date.now()){return await this.trends.readAsync(days,now,scope);}
  async readTokens(threadId?:string){
    const root=threadId?readCodexThreadUsage(threadId).catch(()=>null):Promise.resolve(null);
    const [disk]=await Promise.all([root,
      threadId?this.family?.capture(threadId,false,root):null]);
    const live=threadId?this.live.get(threadId):undefined;
    // A delayed completion notification must not hide the estimate already
    // written during this compaction. Older estimates remain ineligible.
    const diskCompactionEstimate=live?.contextPending&&live.compactionStartedAt&&disk&&!disk.contextPending&&
      isContextEstimate(disk.info.last_token_usage)&&Date.parse(disk.updatedAt)>Date.parse(live.compactionStartedAt);
    const usage=diskCompactionEstimate?disk:live&&(!disk||Date.parse(live.observedAt||live.updatedAt)>Date.parse(disk.observedAt||disk.updatedAt))
      ?{...live,info:Object.keys(live.info).length?live.info:disk?.info||{}}:disk;
    const tokens=usage?{...tokenCounts(usage.info,usage.contextPending),updatedAt:usage.updatedAt}:null;
    if(threadId&&this.ledger){await this.drainLedger();return this.ledger.combineAsync(threadId,tokens);}
    return tokens;
  }
  async read(threadId?:string,days=7){
    const identity=await quotaIdentity();
    const [quota,tokens]=await Promise.all([this.quota(identity),this.readTokens(threadId)]);
    if(!quota.stale&&identity.account&&this.quotaScope===identity.key)await this.trends.record(quota.windows,Date.now(),identity.key);
    const creditAt=Date.parse(quota.creditsUpdatedAt),balance=quota.credits?.balance;
    const local=!!identity.account&&this.quotaScope===identity.key;
    const liveCredit=identity.account&&!quota.credits?.unlimited&&typeof balance==='number'&&Number.isFinite(balance)&&Number.isFinite(creditAt)
      ?{at:creditAt,balance}:null;
    let chart:UsageChart|undefined;
    if(identity.account&&local){
      const history=await this.history.probe(identity);
      chart=await this.trends.readChartAsync({
        days,now:Date.now(),accountKey:identity.key,account:identity.account,
        historyFile:history?.file??null,historyKey:history?.key??null,
        includeLocal:true,liveCredit,maxPoints:TREND_MAX_POINTS,
      });
      if(!chart&&this.quotaScope===identity.key)throw Object.assign(Error('额度趋势暂不可用'),{statusCode:503});
    }
    const current=this.quotaScope===identity.key;
    return {quota:current?quota:emptyQuota(),tokens,
      quotaTrend:current&&chart?chart.quotaTrend:[],creditTrend:current&&chart?chart.creditTrend:[]};
  }
  async capture(threadId:string){await this.drainLedger();await this.family?.capture(threadId,true);}
  async close():Promise<void>{
    if(typeof this.codex.off==='function')this.codex.off('notification',this.notification);
    // Updates already received must land before teardown, including any
    // enqueued while draining; with nothing pending this stays synchronous
    // for existing sync callers.
    await this.drainLedger();
    this.live.clear();this.compactions.clear();await this.trends.close();
  }
}
