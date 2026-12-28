import type {StateStore} from './stateStore.js';
import type {SessionManager} from './sessionManager.js';
import type {ImageAttachment} from './imageUploads.js';
import type {FileAttachment} from './fileUploads.js';
import {userFacingError} from './userFacingError.js';
import {threadAgent} from './agentProtocol.js';
import {submissionFailureKind} from './submissionErrors.js';
import {clipReceipt,fitReceiptLines} from './subagentPrompt.js';
import {subagentNotificationEvent} from './messageSource.js';
import {gatewayPolicy} from './gatewayPolicy.js';

export type Followup = {_queueLive?:boolean;_outcomePending?:'uncertain'|'sent';id:string;threadId:string;text:string;images:ImageAttachment[];files:FileAttachment[];model?:string;effort?:string;mode?:"plan"|"default";fast?:boolean;permission?:'ask'|'auto'|'full'|'custom';sourcePublic?:boolean;internal?:'subagent-result';urgent?:boolean;createdAt:string;status:'queued'|'sending'|'failed'|'sent'|'editing';error?:string;resume?:boolean;order?:number;dueAt?:string;retryAtMs?:number;deliveryAttempts?:number};
function internalResult(entry:Pick<Followup,'id'|'threadId'|'text'|'sourcePublic'|'internal'>){
  return entry.internal==='subagent-result'||entry.sourcePublic===false&&/^cross-result-[a-f0-9]{64}$/.test(entry.id)&&!!subagentNotificationEvent(entry.text,entry.threadId);
}
const previousTurnPause='上一轮未正常完成，队列已暂停';
// Before queue pauses were separated from submission failures this exact
// pre-send state was persisted as failed. Never revive a delivery failure.
const legacyPause=(e:Followup)=>e.status==='failed'&&e.error===previousTurnPause&&!e._outcomePending&&!internalResult(e);
// A queued subagent-result wake is never steered into a running parent turn.
const Submission={sent:0,occupied:1,uncertain:2,failed:3} as const;
const Delivery={count:4,resume:8,sent:16,uncertain:32} as const;
function failedSubmission(error:unknown){
  const kind=submissionFailureKind(error);
  return kind==='writer_occupied'?Submission.occupied:kind==='uncertain'?Submission.uncertain:Submission.failed;
}
function deliveryStatus(plan:number){
  return (plan&3)===3?'sent':(plan&3)===2?'failed':'queued';
}
const pageSize=gatewayPolicy.queue_page_len();
const page=new Float64Array(gatewayPolicy.memory.buffer,gatewayPolicy.queue_page_ptr(),pageSize*2);
const QueueAction={stop:-1,suppress:-2,block:-3,pause:-4,defer:-5,user:-6,group:-7} as const;
const ReserveAction={release:0,recheck:1,reform:2,send:3,merge:4} as const;
const statusCode=(status:unknown):number=>status==='queued'?0:status==='sending'?1:status==='failed'?2:status==='sent'?3:status==='editing'?4:-1;
export type FollowupCallbacks = {
  shouldDeliverInternal?:(entry:Followup)=>boolean|Promise<boolean>;
  onInternalOutcome?:(entry:Followup,outcome:'sent'|'uncertain',error?:string)=>void|Promise<void>;
  /** Quiet window (ms) before an idle parent's internal wakes are sent merged. Default 1500; 0 disables. */
  coalesceWindowMs?:number;
  /** Hard cap (ms) on total coalescing delay from the first ready wake. Default 3000. */
  coalesceMaxWaitMs?:number;
};
export class FollowupQueue {
  private byId=new Map<string,Followup>();
  private byThread=new Map<string,Followup[]>();
  private schedulePending=false;
  private foreign=new Set<Followup>();
  private ownerTimer?:NodeJS.Timeout;
  // Delivery outcomes whose receipt callback failed. The followup row is
  // already settled durable state (sent forgotten or failed parked), so a
  // retry here only re-reports the receipt — it can never resend text.
  private pendingOutcomes=new Map<string,{entry:Followup;outcome:'sent'|'uncertain';error?:string;attempts:number;nextAt:number}>();
  private outcomeKey(entry:Followup,outcome:'sent'|'uncertain'){return `${entry.threadId}\u0000${entry.id}\u0000${outcome}`;}
  private async clearOutcomeMarker(entry:Followup){
    if(entry.status==='sent'&&entry._outcomePending==='sent'){
      await this.store.confirmFollowupOutcome(entry);
      delete entry._outcomePending;
      return;
    }
    if(entry._outcomePending!=='uncertain'||entry.status!=='failed')return;
    try{const cleared={...entry,_outcomePending:undefined};await this.save(cleared);Object.assign(entry,cleared);}
    catch{/* the durable marker remains; recovery re-reports the outcome */}
  }
  private async reportInternalOutcome(entry:Followup,outcome:'sent'|'uncertain',error?:string){
    if(!this.callbacks?.onInternalOutcome)return;
    const key=this.outcomeKey(entry,outcome);
    try{
      await this.callbacks.onInternalOutcome(entry,outcome,error);
      await this.clearOutcomeMarker(entry);
      this.pendingOutcomes.delete(key);
    }catch(err){
      const attempts=(this.pendingOutcomes.get(key)?.attempts??0)+1;
      const delay=gatewayPolicy.queue_pending_outcome_delay_ms(attempts);
      if(delay<0||this.closed)this.pendingOutcomes.delete(key);
      else this.pendingOutcomes.set(key,{entry,outcome,error,attempts,nextAt:Date.now()+delay});
      console.warn('[followup] outcome failed',entry.id,userFacingError(err));
    }
  }
  private async flushPendingOutcomes(){
    if(this.closed||!this.pendingOutcomes.size)return;
    const now=Date.now();
    for(const item of [...this.pendingOutcomes.values()]){
      if(item.nextAt>now||this.closed)continue;
      item.nextAt=Infinity;
      await this.reportInternalOutcome(item.entry,item.outcome,item.error);
    }
  }
  private watchOwner(entry:Followup){
    delete entry._queueLive;
    this.foreign.add(entry);
    this.scheduleOwnerCheck();
  }
  private scheduleOwnerCheck(){
    if(this.closed||!this.foreign.size||this.ownerTimer)return;
    // Only in-flight messages seen during a process handover need a recheck.
    this.ownerTimer=setTimeout(()=>{
      this.ownerTimer=undefined;
      const work=[...this.foreign].map(entry=>this.mutate(entry.threadId,async()=>{
        const row=await this.findStored(entry.id,entry.threadId);
        if(this.closed||row?._queueLive)return;
        const action=row ? gatewayPolicy.queue_recovery_action(statusCode(row.status),internalResult(row)?1:0,0) : 0;
        if((action===3||action===4)&&row){
          row.status='failed';row.error='连接中断，发送结果待确认，请检查任务后重试';
          if(action===3)row._outcomePending='uncertain';
          await this.save(row);
          if(action===3)await this.reportInternalOutcome(row,'uncertain',row.error);
        }
        this.foreign.delete(entry);
        if(this.byId.get(entry.id)!==entry)return;
        this.forget(entry);
        if(row&&row.status!=='sent'){
          this.track(row);
          this.threadRows(row.threadId).sort((a,b)=>a.order!-b.order!);
        }
      }));
      void Promise.allSettled(work).then(()=>this.scheduleOwnerCheck());
    },gatewayPolicy.queue_owner_recheck_delay_ms()).unref();
  }
  private track(entry:Followup){
    this.byId.set(entry.id,entry);
    if(entry.status==='queued'&&entry.retryAtMs)this.retryAfter.set(entry.id,entry.retryAtMs);
    let rows=this.byThread.get(entry.threadId);
    if(!rows)this.byThread.set(entry.threadId,rows=[]);
    rows.push(entry);
  }
  private threadRows(id:string){return this.byThread.get(id)??[];}
  private active(id:string,threadId:string){
    const row=this.byId.get(id);
    return row?.threadId===threadId?row:undefined;
  }
  private busy=new Set<string>();
  private mutations=new Map<string,Promise<void>>();
  private nextOrder=0;
  // Only local state transitions are ordered. A slow status RPC or a host
  // submission never holds another conversation's queue, or a SQLite lock.
  private mutate<T>(id:string,apply:()=>Promise<T>):Promise<T>{
    const result=(this.mutations.get(id)??Promise.resolve()).then(apply).catch(async error=>{
      if(error?.code==='QUEUE_CONFLICT'){
        // Let a refresh show the new owner's edit instead of keeping a stale
        // version which would make every subsequent action fail as well.
        await this.reconcile(this.threadRows(id).filter(e=>e.status!=='sending'));
      }
      throw error;
    });
    const done=()=>{
      if(this.mutations.get(id)===tail){this.mutations.delete(id);this.schedule();}
    };
    const tail=result.then(done,done);
    this.mutations.set(id,tail);
    return result;
  }
  private checking=new Set<string>();
  private retryAfter=new Map<string,number>();
  private blockedAfter=new Map<string,number>();
  private pausedHeads=new Map<string,Followup>();
  private blockedAttempts=new Map<string,number>();
  // Internal wakes parked only because the parent was still running. Their
  // retryAfter is a recheck cadence, not a failure backoff, so an explicit
  // turn-end wake() clears it instead of waiting out the cadence.
  private deferredInternal=new Set<string>();
  // Internal wakes parked by holdInternalWake until the next wake() for the
  // thread. The host sets this synchronously on the parent's turn-end
  // signal, flushes already-ready receipts into the queue, then wakes: the
  // coalescing window must not open (and expire) before those receipts
  // have landed. User entries are never held.
  private heldInternal=new Set<string>();
  private withdrawn=new WeakSet<Followup>();
  // Withdrawal can race the producer's durable INSERT. Track in-flight adds
  // and a short tombstone for a suppress that landed just before add() ran;
  // a later valid episode with the same id overrides the tombstone through
  // the delivery gate (e.g. a cleared block that blocks again).
  private addingInternal=new Set<string>();
  private canceledAdds=new Set<string>();
  private pendingSuppress=new Map<string,number>();
  private addKey(id:string,threadId:string){return `${threadId}\u0000${id}`;}
  private rememberSuppressed(key:string){
    const now=Date.now();
    if(this.pendingSuppress.size>1024){
      for(const [item,until] of this.pendingSuppress)if(until<=now)this.pendingSuppress.delete(item);
      while(this.pendingSuppress.size>2048){const first=this.pendingSuppress.keys().next().value;if(first===undefined)break;this.pendingSuppress.delete(first);}
    }
    this.pendingSuppress.set(key,gatewayPolicy.queue_suppress_expiry_ms(now));
  }
  private async canDeliver(entry:Followup){
    return !this.withdrawn.has(entry)&&(await this.callbacks?.shouldDeliverInternal?.(entry)??true)&&!this.withdrawn.has(entry);
  }
  private coalesceByThread=new Map<string,{firstAt:number;deadline:number}>();
  private coalesceWindowMs=1500;
  private coalesceMaxWaitMs=3000;
  private timer?:NodeJS.Timeout;
  private timerAt=0;
  private closed=false;
  static async open(store:StateStore,sessions:SessionManager,status:(id:string)=>Promise<string>,
    send:(entry:Followup)=>Promise<void>,callbacks?:FollowupCallbacks){
    const rows=await store.readActiveFollowups(true);
    const queue=new FollowupQueue(store,sessions,status,send,callbacks);
    await queue.recover(rows as Followup[]);
    return queue;
  }
  private constructor(private store:StateStore,private sessions:SessionManager,
    private status:(id:string)=>Promise<string>,private send:(entry:Followup)=>Promise<void>,
    private callbacks?:FollowupCallbacks) {
    const windowMs=callbacks?.coalesceWindowMs??1500;
    const maxWaitMs=callbacks?.coalesceMaxWaitMs??3000;
    this.coalesceWindowMs=Number.isFinite(windowMs)&&windowMs>0?windowMs:0;
    this.coalesceMaxWaitMs=Math.max(this.coalesceWindowMs,Number.isFinite(maxWaitMs)&&maxWaitMs>0?maxWaitMs:3000);
  }
  private async recover(rows:Followup[]){
    // Replay only the receipt. A sent row must never re-enter the send queue.
    const sent=rows.filter(e=>e.status==='sent'&&e._outcomePending==='sent'&&internalResult(e));
    for(let i=0;i<sent.length;i+=16){
      await Promise.all(sent.slice(i,i+16).map(e=>this.reportInternalOutcome(e,'sent')));
    }
    const entries=rows.filter(e=>e.status!=='sent');
    const migratingOrder=entries.some(entry=>entry.order===undefined);
    entries.forEach((entry,index)=>{entry.files??=[];entry.order??=index;});
    const changed:Followup[]=[],uncertain:Followup[]=[];
    entries.sort((a,b)=>a.order!-b.order!);
    this.nextOrder=(entries.at(-1)?.order??-1)+1;
    // Older clients could withdraw a callback into an editing draft. It is an
    // internal result, so restore only that known callback to its delivery lane.
    for(const entry of entries)if(gatewayPolicy.queue_recovery_action(statusCode(entry.status),internalResult(entry)?1:0,0)===1){
      entry.status='queued';changed.push(entry);
    }
    for(const entry of entries){
      const action=gatewayPolicy.queue_recovery_action(statusCode(entry.status),internalResult(entry)?1:0,entry._queueLive?1:0);
      if(action===2){this.watchOwner(entry);continue;}
      if(action!==3&&action!==4)continue;
      entry.status='failed';
      entry.error='连接中断，发送结果待确认，请检查任务后重试';
      if(action===3)entry._outcomePending='uncertain';
      changed.push(entry);
      if(action===3)uncertain.push(entry);
    }
    const updates=migratingOrder?entries.filter(e=>!this.foreign.has(e)):changed;
    if(updates.length)await this.store.writeFollowupOrder(updates);
    // A failed row still carrying the outcome marker lost its receipt to a
    // crashed/failed callback in an earlier process; report it again now
    // (the receipt write is keyed by notification id, so a duplicate
    // report after a successful-but-uncleared callback is a no-op rewrite).
    for(const entry of entries){
      if(entry.status!=='failed'||entry._outcomePending!=='uncertain'||this.foreign.has(entry))continue;
      if(!uncertain.includes(entry))uncertain.push(entry);
    }
    for(const entry of uncertain)await this.reportInternalOutcome(entry,'uncertain',entry.error);
    const stale=new Set<Followup>();
    const queued=entries.filter(entry=>!this.foreign.has(entry)&&internalResult(entry)&&entry.status==='queued');
    for(let i=0;i<queued.length;i+=64){
      await Promise.all(queued.slice(i,i+64).map(async entry=>{
        try{if(!await this.canDeliver(entry))stale.add(entry);}
        catch{/* Recheck before claiming. A failed read must never withdraw a valid receipt. */}
      }));
    }
    for(const entry of stale){
      try{await this.store.removeFollowup(entry.id,entry.threadId,entry);this.withdrawn.add(entry);}
      catch{/* the normal delivery gate remains the fallback */}
    }
    for(const entry of entries){
      if(this.withdrawn.has(entry))continue;
      this.track(entry);
    }
    // A queue consisting entirely of legacy paused rows has no timer.
    // Recheck only those threads, without delaying gateway startup.
    for(const [id,items] of this.byThread)if(items.some(legacyPause))void this.processThread(id);
    this.schedule();
  }
  async close(){
    this.closed=true;this.pausedHeads.clear();clearTimeout(this.ownerTimer);this.foreign.clear();this.coalesceByThread.clear();this.heldInternal.clear();this.clearTimer();
    await Promise.all(this.mutations.values());
  }
  /** A new internal wake arriving inside an open window extends the quiet
   * period, capped so a steady stream of completions cannot starve delivery. */
  private noteInternalArrival(threadId:string){
    if(this.coalesceWindowMs<=0)return;
    const state=this.coalesceByThread.get(threadId);
    if(!state)return;
    state.deadline=gatewayPolicy.queue_coalesce_deadline(state.firstAt,state.deadline,Date.now(),this.coalesceWindowMs,this.coalesceMaxWaitMs);
  }
  private clearTimer(){if(this.timer){clearTimeout(this.timer);this.timer=undefined;this.timerAt=0;}}
  private dueAtMs(e:Followup){if(!e.dueAt)return 0;const due=Date.parse(e.dueAt);return Number.isFinite(due)?due:0;}
  private readyAt(e:Followup){
    let ready=Math.max(this.retryAfter.get(e.id)??0,this.dueAtMs(e));
    // A writer rejected an earlier message before accepting input. Keep
    // its place across restart and reorder. A scheduled dueAt is not a lock.
    if(this.retryAfter.size&&!internalResult(e)){
      for(const prior of this.threadRows(e.threadId)){
        if(prior===e)break;
        if(prior.status==='queued'&&!internalResult(prior))ready=Math.max(ready,this.retryAfter.get(prior.id)??0);
      }
    }
    return ready;
  }
  private clearBlocked(threadId:string){this.pausedHeads.delete(threadId);this.blockedAfter.delete(threadId);this.blockedAttempts.delete(threadId);}
  private blockThread(threadId:string){
    const attempts=(this.blockedAttempts.get(threadId)??0)+1;
    this.blockedAttempts.set(threadId,attempts);
    this.blockedAfter.set(threadId,Date.now()+gatewayPolicy.queue_block_delay_ms(attempts));
  }
  /** Wake a thread whose state may have changed (e.g. its turn ended) instead of waiting for the next blocked recheck. Retry and dueAt gates still apply. */
  wake(threadId?:string){
    if(this.closed)return;
    if(threadId){
      this.heldInternal.delete(threadId);
      this.clearBlocked(threadId);
      for(const entry of this.threadRows(threadId)){
        if(this.deferredInternal.has(entry.id)||(!internalResult(entry)&&entry.status==='queued'&&entry.retryAtMs))this.retryAfter.delete(entry.id);
      }
      void this.processThread(threadId,true);return;
    }
    this.heldInternal.clear();
    this.blockedAfter.clear();this.blockedAttempts.clear();
    void this.drain(true);
  }
  /** Park internal wakes for one thread until its next wake(). Set
   * synchronously when the host observes the parent turn end, before it
   * flushes ready receipts; wake() releases the hold. A pass already in
   * flight rechecks the hold before opening the coalescing window. */
  holdInternalWake(threadId:string){
    if(this.closed||this.heldInternal.has(threadId))return false;
    this.heldInternal.add(threadId);
    return true;
  }
  // Each fill and scan runs synchronously. No view of the shared scratch
  // page is retained by a queue entry or passed to a callback.
  private fillQueuePage(rows:Followup[],offset:number,checkWithdrawal=false){
    const count=Math.min(pageSize,rows.length-offset);
    for(let i=0;i<count;i++){
      const e=rows[offset+i];
      if(e.status!=='queued'){page[i*2]=0;continue;}
      page[i*2]=1|(internalResult(e)?2:0)|(checkWithdrawal&&this.withdrawn.has(e)?4:0);
      page[i*2+1]=this.readyAt(e);
    }
    return count;
  }
  private nextWakeAt(){
    const now=Date.now();
    let next=Infinity;
    for(const item of this.pendingOutcomes.values())next=Math.min(next,item.nextAt);
    if(next<=now)return now;
    for(const [id,rows] of this.byThread){
      if(this.mutations.has(id)||this.busy.has(id)||this.checking.has(id))continue;
      const blocked=this.blockedAfter.get(id)??0,coalesce=this.coalesceByThread.get(id)?.deadline??-1;
      const held=+this.heldInternal.has(id);
      for(let offset=0;offset<rows.length;offset+=pageSize){
        const count=this.fillQueuePage(rows,offset);
        next=gatewayPolicy.queue_scan_wake(count,next,now,blocked,coalesce,held);
        if(next<=now)return now;
      }
    }
    return Number.isFinite(next)?next:undefined;
  }
  private schedule(){
    if(this.closed||this.schedulePending)return;
    // Status checks and native batch replies settle together. Recompute the
    // earliest deadline once after the current group, not once per thread.
    this.schedulePending=true;
    queueMicrotask(()=>{
      this.schedulePending=false;
      if(!this.closed)this.armTimer();
    });
  }
  private armTimer(){
    const next=this.nextWakeAt();
    if(next===undefined){this.clearTimer();return;}
    const now=Date.now();
    const wait=next<=now?0:next-now;
    const at=now+wait;
    if(gatewayPolicy.queue_timer_keep(this.timer?1:0,this.timerAt,at)===1)return;
    this.clearTimer();this.timerAt=at;
    this.timer=setTimeout(()=>{this.timer=undefined;this.timerAt=0;void this.drain(false);},wait);
    this.timer.unref();
  }
  private removeSent(e:Followup){
    if(e.status==='sent')this.forget(e);
  }
  private forget(e:Followup){
    this.retryAfter.delete(e.id);this.deferredInternal.delete(e.id);this.clearBlocked(e.threadId);
    this.byId.delete(e.id);
    const rows=this.threadRows(e.threadId);
    rows.splice(rows.indexOf(e),1);
    if(!rows.length)this.byThread.delete(e.threadId);
  }
  private async findStored(id:string,threadId:string){
    const stored=await this.store.readFollowup(id) as Followup|undefined;
    return stored?.threadId===threadId?stored:undefined;
  }
  suppressInternal(id:string,threadId?:string){
    const target=threadId??this.byId.get(id)?.threadId;
    if(!target)return;
    const key=this.addKey(id,target);
    const adding=this.addingInternal.has(key);
    const current=this.active(id,target);
    const plan=gatewayPolicy.queue_suppress_target(adding?1:0,current?1:0,(current&&internalResult(current))?1:0);
    if(plan&1)this.canceledAdds.add(key);
    if(plan&2)this.withdrawn.add(current!);
    if(plan&4)this.rememberSuppressed(key);
    // The delivery gate sees the pending mutation immediately, even if the
    // producer's INSERT is still in flight when the parent acknowledges it.
    void this.mutate(target,async()=>{
      const entry=this.active(id,target);
      if(gatewayPolicy.queue_suppress_applies(entry?1:0,entry?statusCode(entry.status):-1,(entry&&internalResult(entry))?1:0)===0)return;
      this.withdrawn.add(entry!);
      try{await this.store.removeFollowup(id,target,entry!);}
      catch(error){this.blockThread(target);throw error;}
      this.forget(entry!);
      if(!this.threadRows(target).some(e=>internalResult(e)&&gatewayPolicy.queue_has_queued(statusCode(e.status))===1))this.coalesceByThread.delete(target);
    }).catch(error=>console.warn('[followup] suppress failed',id,userFacingError(error)));
  }
  private readonly offeredQuestions=new WeakSet<Followup>();
  markQuestionOffered(threadId:string,id:string){
    const entry=this.threadRows(threadId).find(row=>row.id===id);
    if(entry)this.offeredQuestions.add(entry);
  }
  parentQuestionNotices(threadId:string){
    const notices:{id:string;text:string}[]=[];
    for(const entry of this.threadRows(threadId)){
      if(entry.internal!=='subagent-result'||entry.status!=='queued'||
        !entry.id.startsWith('cross-question-')||this.withdrawn.has(entry)||this.offeredQuestions.has(entry))continue;
      notices.push({id:entry.id,text:entry.text});
      if(notices.length===3)break;
    }
    return notices;
  }
  list(threadId:string){
    const paused=this.pausedHeads.get(threadId);
    return this.threadRows(threadId).filter(e=>!internalResult(e)&&e.status!=='sent'&&e.status!=='editing').map(e=>({
      // Clients use any nonempty error as a failure banner. A writer
      // holding the turn is a wait, not a failed send.
      ...e,error:e.status==='queued'&&e.retryAtMs?undefined:e.error,
      ...(e===paused&&e.status==='queued'?{status:'failed' as const,error:previousTurnPause}:{}),
      canSteer:this.sessions.canSteer(threadId),
    }));
  }
  drafts(threadId:string){return this.threadRows(threadId).filter(e=>!internalResult(e)&&e.status==='editing').map(e=>({...e}));}
  async entry(id:string,threadId:string){
    await this.mutations.get(threadId);
    const entry=this.active(id,threadId)??await this.findStored(id,threadId);
    return entry?{...entry}:undefined;
  }
  private checkOrigin(id:string,threadId:string,viaPublic:boolean){
    if(!viaPublic)return;
    const row=this.active(id,threadId);
    if(row&&!row.sourcePublic)throw Error('公网只能处理本机排队的消息');
  }
  takeForEditing(id:string,threadId:string,viaPublic=false){
    return this.mutate(threadId,async()=>{
      this.checkOrigin(id,threadId,viaPublic);
      const existing=this.active(id,threadId);
      if(existing&&internalResult(existing))throw new Error('内部子代理结果由网关自动投递，不能作为用户消息编辑');
      if(existing?.status==='editing')return {...existing};
      const entry=this.mutable(id,threadId),draft={...entry,status:'editing' as const};
      delete draft.retryAtMs;
      await this.save(draft);
      Object.assign(entry,draft);delete entry.retryAtMs;this.retryAfter.delete(id);this.clearBlocked(threadId);
      return {...draft};
    });
  }
  finishEditing(id:string,threadId:string,viaPublic=false){
    return this.mutate(threadId,async()=>{
      this.checkOrigin(id,threadId,viaPublic);
      const entry=this.active(id,threadId);
      if(!entry){if(await this.findStored(id,threadId))throw new Error('消息尚未取回编辑');return;}
      if(internalResult(entry))throw new Error('内部子代理结果由网关自动投递，不能作为用户消息编辑');
      if(entry.status!=='editing')throw new Error('消息尚未取回编辑');
      await this.store.removeFollowup(id,threadId,entry);this.forget(entry);
    });
  }
  async add(entry:Omit<Followup,'status'|'createdAt'>){
    const internal=internalResult(entry as Followup);
    const key=this.addKey(entry.id,entry.threadId);
    const wakePlan=gatewayPolicy.queue_add_wake_plan(internal?1:0,this.coalesceWindowMs);
    if(internal)this.addingInternal.add(key);
    let wake=false;
    try{
      const row=await this.mutate(entry.threadId,async()=>{
        const existing=this.byId.get(entry.id);
        const existingAction=gatewayPolicy.queue_add_existing_action(existing?1:0,existing?.threadId===entry.threadId?1:0,entry.sourcePublic?1:0,existing?.sourcePublic?1:0);
        if(existingAction===2)throw new Error('消息编号冲突');
        if(existingAction===1)return existing!;
        const visible=internal?0:this.list(entry.threadId).length;
        if(gatewayPolicy.queue_add_needs_stored(internal?1:0,visible)===1){
          const stored=await this.findStored(entry.id,entry.threadId);
          const limit=gatewayPolicy.queue_add_limit_action(internal?1:0,visible,stored?1:0,entry.sourcePublic?1:0,stored?.sourcePublic?1:0);
          if(limit===1)return stored!;
          if(limit===2)throw new Error('每个任务最多排队 20 条消息');
        }
        const item:Followup={...entry,order:this.nextOrder++,status:'queued',createdAt:new Date().toISOString()};
        if(!internalResult(item))delete item.urgent;
        if(internalResult(item)){
          const now=Date.now();
          const suppressedUntil=this.pendingSuppress.get(key);
          const hasSuppress=suppressedUntil!==undefined;
          const expired=suppressedUntil!==undefined&&suppressedUntil<=now;
          if(suppressedUntil!==undefined)this.pendingSuppress.delete(key);
          const callbackPresent=!!this.callbacks?.shouldDeliverInternal;
          const needsCheck=gatewayPolicy.queue_suppress_needs_check(hasSuppress?1:0,expired?1:0)===1&&callbackPresent;
          const callbackAllowed=needsCheck?(await this.callbacks?.shouldDeliverInternal?.(item)??false):false;
          const keep=gatewayPolicy.queue_internal_add_gate(hasSuppress?1:0,expired?1:0,callbackPresent?1:0,callbackAllowed?1:0,this.canceledAdds.has(key)?1:0)===1;
          if(!keep){this.withdrawn.add(item);return item;}
        }
        const stored=await this.store.writeFollowup(item.id,item,true) as Followup|undefined;
        if(stored){
          if(gatewayPolicy.queue_stored_conflict(stored.threadId===entry.threadId?1:0,stored.sourcePublic?1:0,entry.sourcePublic?1:0)===1)throw new Error('消息编号冲突');
          return stored;
        }
        if(internalResult(item)&&this.canceledAdds.has(key)){
          this.withdrawn.add(item);
          try{await this.store.removeFollowup(item.id,item.threadId,item);}catch{/* the delivery gate still rejects it */}
          return item;
        }
        this.track(item);
        if(internalResult(item)){
          this.noteInternalArrival(item.threadId);
          if(wakePlan===1)this.clearBlocked(item.threadId);
          wake=true;
        }
        return item;
      });
      // Zero window means the next scheduled pump, not the INSERT's promise
      // continuation: other ready receipts in this turn still form one group.
      if(wake&&!this.closed&&wakePlan===2)void this.processThread(entry.threadId,true);
      return row;
    }finally{
      if(internal){this.addingInternal.delete(key);this.canceledAdds.delete(key);}
    }
  }
  edit(id:string,threadId:string,text:string,viaPublic=false){
    return this.mutate(threadId,async()=>{
      this.checkOrigin(id,threadId,viaPublic);
      const e=this.mutable(id,threadId);
      const next={...e,text};await this.save(next);Object.assign(e,next);return e;
    });
  }
  move(id:string,threadId:string,direction:'up'|'down',viaPublic=false){
    return this.mutate(threadId,async()=>{
      this.checkOrigin(id,threadId,viaPublic);
      const entry=this.mutable(id,threadId);
      const rows=this.threadRows(threadId).filter(e=>!internalResult(e)&&e.status!=='sent'&&e.status!=='editing');
      const index=rows.indexOf(entry),other=rows[index+(direction==='up'?-1:1)];
      if(!other)return;
      if(other.status==='sending')throw new Error('不能跨过正在发送的消息');
      const a={...entry,order:other.order},b={...other,order:entry.order};
      await this.store.writeFollowupOrder([a,b]);
      Object.assign(entry,a);Object.assign(other,b);
      this.threadRows(threadId).sort((a,b)=>a.order!-b.order!);
      this.clearBlocked(threadId);
    });
  }
  cancel(id:string,threadId:string){
    return this.mutate(threadId,async()=>{
      const entry=this.mutable(id,threadId);
      await this.store.removeFollowup(id,threadId,entry);this.forget(entry);
    });
  }
  retry(id:string,threadId:string,viaPublic=false){
    return this.mutate(threadId,async()=>{
      this.checkOrigin(id,threadId,viaPublic);
      const e=this.mutable(id,threadId);
      const next={...e,status:'queued' as const,error:undefined,resume:true,retryAtMs:undefined};
      await this.save(next);Object.assign(e,next);this.retryAfter.delete(id);this.clearBlocked(threadId);
    });
  }
  async steer(id:string,threadId:string,desktopTurnId?:string,viaPublic=false){
    while(this.mutations.has(threadId))await this.mutations.get(threadId);
    this.checkOrigin(id,threadId,viaPublic);
    const e=this.mutable(id,threadId);
    const steerBlock=gatewayPolicy.queue_steer_block(this.busy.has(threadId)?1:0,e.mode==='plan'?1:0,e.fast===true?1:0);
    if(steerBlock===1)throw new Error('任务正在提交消息，请稍后重试');
    if(steerBlock===2)throw new Error('此消息指定了计划或速度模式，请等待下一轮发送；引导不能改变当前轮模式');
    this.busy.add(threadId);
    try{
      await this.reserve([e],'steer');
      this.clearBlocked(threadId);
      try{await this.sessions.steer(threadId,e.text,e.images,e.files,desktopTurnId,e.id,e.permission,e.model,e.effort);}
      catch(error){
        const message=userFacingError(error);
        const status=deliveryStatus(gatewayPolicy.queue_delivery_plan(failedSubmission(error),0,0,0,1));
        await this.settleOrReconcile([e],[{...e,status,error:status==='failed'?'引导结果待确认，请检查会话后再重试。'+message:message}],false);
        throw error;
      }
      if(!await this.settleOrReconcile([e],[{...e,status:'sent',error:undefined}],false)&&e.status!=='sent')
        throw Error('引导结果待确认，请检查会话后再重试');
    }finally{this.busy.delete(threadId);this.schedule();}
  }
  private mutable(id:string,threadId:string){
    const e=this.active(id,threadId);
    const block=gatewayPolicy.queue_mutable_block(e?1:0,e?statusCode(e.status):-1,(e&&internalResult(e))?1:0);
    if(block===1)throw new Error('消息已发送或取消');
    if(block===2)throw new Error('内部子代理结果由网关自动投递，不能作为用户消息操作');
    if(block===3)throw new Error('消息已取回编辑，请继续恢复草稿');
    if(block===4)throw new Error('消息正在发送，不能修改');
    return e!;
  }
  private save(e:Followup){return this.store.writeFollowup(e.id,e);}
  private next(id:string){
    const rows=this.threadRows(id),now=Date.now();
    let head=0;
    for(let offset=0;offset<rows.length;offset+=pageSize){
      const count=this.fillQueuePage(rows,offset);
      head=gatewayPolicy.queue_scan_head(count,offset,head,now);
      if(head>0)break;
    }
    return head===0?undefined:rows[Math.abs(head)-1];
  }
  /** Explicit pump (tests/manual): like drain(true) plus flushing any open
   * coalescing window, so a forced pass sends the merged wake now. */
  private async tick(){await this.drain(true,true);}
  private async drain(forceBlocked:boolean,flushCoalesce=false){
    try{
      // A slow status RPC for one conversation must not serialize other queues.
      const work:Promise<void>[]=[this.flushPendingOutcomes()];
      for(const [id,entries] of this.byThread)if(entries.some(e=>gatewayPolicy.queue_has_queued(statusCode(e.status))===1))work.push(this.processThread(id,forceBlocked,flushCoalesce));
      await Promise.all(work);
    }finally{this.schedule();}
  }
  /** All ready internal wakes for one thread that still pass the delivery
   * gate, in queue order. Undeliverable entries are suppressed. */
  private readyInternalGroup(threadId:string){
    const now=Date.now(),rows=this.threadRows(threadId),group:Followup[]=[];
    for(let offset=0;offset<rows.length;offset+=pageSize){
      const count=this.fillQueuePage(rows,offset,true);
      const members=gatewayPolicy.queue_scan_group(count,now);
      for(let i=0;i<members;i++){
        const index=page[i*2],entry=rows[offset+Math.abs(index)-1];
        if(index>0)group.push(entry);
        else this.suppressInternal(entry.id,threadId);
      }
    }
    return group;
  }
  private boundWakeBlock(text:string,budget:number){
    if(text.length<=budget)return text;
    const lines=text.split('\n');
    const start=lines.indexOf('结果摘要：');
    if(/^子代理批次/.test(lines[0])&&start>=4){
      const receipt=lines.slice(1,start).find(line=>line.startsWith('回执：'));
      const version=lines.slice(1,start).find(line=>line.startsWith('版本：'));
      const batch=lines.slice(1,start).find(line=>line.startsWith('批次：'));
      if(receipt&&version&&batch){
        // ACK identity is non-negotiable. Drop a verbose batch label first:
        // the receipt itself identifies the immutable member set.
        const end='\ncross_harness_ack(回执,版本)';
        const fixed=[lines[0].split('：')[0],receipt,version,'结果摘要：'];
        const space=budget-fixed.join('\n').length-1-end.length;
        const members=lines.slice(start+1,-1);
        const riskSummary=fitReceiptLines(members,space);
        if(space>=0){
          if(batch.length+1<=space-Math.min(72,riskSummary.length))fixed.splice(1,0,batch);
          const head=fixed.join('\n')+'\n';
          return head+fitReceiptLines(members,budget-head.length-end.length)+end;
        }
      }
    }
    if(start>=0&&start<lines.length-1){
      const head=lines.slice(0,start+1).join('\n')+'\n',last=lines.at(-1)!;
      const footer=/^(?:验收：|如本会话提供 cross_harness_ack |完整结果用 cross_harness_wait|请用状态\/读取工具按任务 ID )/.test(last)?'\n'+last:'';
      const body=lines.slice(start+1,footer?-1:undefined);
      const room=budget-head.length-footer.length;
      if(room>0){
        const note='（本项摘要已截断）';
        const summary=/^#\d+ /.test(body[0]??'')?fitReceiptLines(body,room):
          room>note.length?clipReceipt(body.join('\n'),room-note.length)+note:clipReceipt(body.join('\n'),room);
        return head+summary+footer;
      }
    }
    // Very large merges may only have room for a reference and the risk.
    const title=lines[0].split('：')[0];
    const ids=lines.filter(line=>/^(子任务|轮次|批次)：/.test(line)).slice(0,2);
    const risks=lines.flatMap(line=>{
      const match=/^#(\d+) .*?·(\w+)\[(待补证|未报验证|自报验证)\]/.exec(line);
      if(!match||match[2]==='completed'&&match[3]==='自报验证')return [];
      return ['#'+match[1]+':'+(match[2]==='completed'?match[3]:match[2])];
    });
    return clipReceipt([title,...ids,risks.join(' ')||lines.find(line=>/^(错误|验收)：/.test(line))].filter(Boolean).join('\n'),budget);
  }
  private mergedInternalText(group:Followup[]){
    const header=`子代理结果 · ${group.length} 项`;
    const separators=group.map((_entry,index)=>`--- 结果 ${index+1}/${group.length} ---`);
    const texts=group.map(entry=>entry.text.trim());
    const blocks=Array<string>(texts.length);
    let available=4000-header.length-separators.reduce((sum,row)=>sum+row.length+3,0);
    // Spend only the actual size of short items, then share the rest.
    const order=texts.map((_,i)=>i).sort((a,b)=>texts[a].length-texts[b].length);
    for(const [pos,i] of order.entries()){
      blocks[i]=this.boundWakeBlock(texts[i],Math.floor(available/(order.length-pos)));
      available-=blocks[i].length;
    }
    return [header,...blocks.map((block,i)=>separators[i]+'\n'+block)].join('\n\n');
  }
  private async persist(rows:Followup[],claim?:'auto'|'steer'){
    if(rows.length===1)await this.store.writeFollowup(rows[0].id,rows[0],false,claim);
    else await this.store.writeFollowupOrder(rows,claim);
  }
  private async reconcile(entries:Followup[]){
    const fresh=await Promise.all(entries.map(e=>this.findStored(e.id,e.threadId)));
    for(let i=0;i<entries.length;i++){
      const entry=entries[i],latest=fresh[i];
      if(this.byId.get(entry.id)!==entry)continue;
      this.forget(entry);
      // Never compete for another instance's in-flight submission.
      const action=gatewayPolicy.queue_reconcile_action(latest?1:0,latest?._queueLive?1:0,latest?statusCode(latest.status):-1);
      if(action===1){this.watchOwner(latest!);this.track(latest!);continue;}
      if(action===2){
        const row=latest!;
        row.files??=[];
        this.track(row);
        this.nextOrder=Math.max(this.nextOrder,(row.order??0)+1);
      }
    }
    if(entries.length)this.threadRows(entries[0].threadId).sort((a,b)=>a.order!-b.order!);
  }
  private async reserve(group:Followup[],mode:'auto'|'steer'='auto'){
    // Fence edits synchronously. Only a durable sending record permits a host call.
    const prior=group.map(e=>e.status);
    for(const e of group)e.status='sending';
    try{await this.persist(group,mode);}
    catch(error){
      try{
        if((error as {code?:string}).code==='QUEUE_CONFLICT')await this.reconcile(group);
      }finally{
        group.forEach((e,i)=>{e.status=prior[i];});
        this.blockThread(group[0].threadId);
      }
      throw error;
    }
  }
  private async settle(group:Followup[],next:Followup[]){
    try{await this.persist(next);}
    catch(error){
      // A lost write acknowledgement can mean either 'sent' or 'sending' on
      // disk. Neither outcome permits an automatic retry by this process.
      for(const e of group){e.status='failed';e.error='发送状态未能确认，请检查会话后再重试';}
      throw error;
    }
    for(let i=0;i<group.length;i++){
      Object.assign(group[i],next[i]);
      if(next[i].status==='queued'&&next[i].retryAtMs)this.retryAfter.set(group[i].id,next[i].retryAtMs!);
      else this.retryAfter.delete(group[i].id);
      this.removeSent(group[i]);
    }
  }
  // A settle write-back can fail after the host send already happened
  // (lost ack, conflict, store down). The stored payload is then the only
  // witness: re-read it and let Rust decide per entry whether delivery is
  // proven (adopt + forget + report sent, never resend), still queued for
  // its intended retry, or unconfirmed (park failed locally so this
  // process cannot resend, persist that park best-effort, and report the
  // uncertain receipt through the pending-retry ledger).
  private async reconcileSettled(group:Followup[],next:Followup[],internal:boolean,uncertain:boolean){
    for(let i=0;i<group.length;i++){
      const entry=group[i],intended=next[i];
      let stored:Followup|undefined;
      try{stored=await this.findStored(entry.id,entry.threadId);}catch{stored=undefined;}
      const action=gatewayPolicy.queue_settle_reconcile_action(stored?1:0,stored?statusCode(stored.status):-1,statusCode(intended.status),internal?1:0,uncertain?1:0);
      if((action&1)!==0&&stored){
        Object.assign(entry,stored);
        if((action&32)!==0&&intended.retryAtMs)entry.retryAtMs=intended.retryAtMs;
        if(entry.status==='queued'&&entry.retryAtMs)this.retryAfter.set(entry.id,entry.retryAtMs);else this.retryAfter.delete(entry.id);
        if((action&2)!==0)this.removeSent(entry);
        if((action&32)!==0&&intended.retryAtMs&&stored.retryAtMs!==intended.retryAtMs){
          try{const queued={...entry};await this.save(queued);Object.assign(entry,queued);}catch{/* the in-memory retry gate stands for this process */}
        }
        if(!internal)continue;
        if((action&4)!==0)await this.reportInternalOutcome(entry,'sent');
        else if((action&8)!==0){entry._outcomePending??='uncertain';await this.reportInternalOutcome(entry,'uncertain',entry.error);}
        continue;
      }
      entry.status='failed';
      entry.error=intended.error??'发送状态未能确认，请检查会话后再重试';
      if((action&8)!==0)entry._outcomePending='uncertain';
      try{const parked={...entry};await this.save(parked);Object.assign(entry,parked);}catch{/* stored row reconciles on restart; the local park already prevents a resend here */}
      if(!internal)continue;
      if((action&8)!==0)await this.reportInternalOutcome(entry,'uncertain',entry.error);
    }
  }
  private async settleOrReconcile(group:Followup[],next:Followup[],internal:boolean,uncertain=false):Promise<boolean>{
    try{await this.settle(group,next);return true;}
    catch(error){
      console.warn('[followup] settle failed; reconciling stored state',group[0]?.threadId,userFacingError(error));
      await this.reconcileSettled(group,next,internal,uncertain);
      return false;
    }
  }
  /** Internal notices, including fatal failures, only start an idle turn. */
  private async dispatch(group:Followup[]){
    const first=group[0],threadId=first.threadId,internal=internalResult(first);
    await this.reserve(group);
    const decide=(blocked:number)=>gatewayPolicy.queue_after_reserve(
      +this.closed,+internal,+this.heldInternal.has(threadId),group.length,blocked);
    const release=(entries:Followup[])=>this.settleOrReconcile(entries,entries.map(e=>({...e,status:'queued'})),internal);
    let action=decide(-1);
    if(action===ReserveAction.recheck){
      let decisions:boolean[];
      try{decisions=await Promise.all(group.map(e=>this.canDeliver(e)));}
      catch(error){await release(group);throw error;}
      const blocked=new Set(group.filter((e,i)=>!decisions[i]||this.withdrawn.has(e)));
      action=decide(blocked.size);
      if(action===ReserveAction.reform){
        // Release the whole claim atomically before independent deletions.
        // A failed delete must not strand later members in 'sending'.
        for(const e of blocked)this.withdrawn.add(e);
        await release(group);
        for(const e of blocked)this.suppressInternal(e.id,threadId);
        return;
      }
    }
    if(action===ReserveAction.release){await release(group);return;}
    this.clearBlocked(threadId);
    let result:number=Submission.sent,message:string|undefined;
    try{
      await this.send(action===ReserveAction.merge?{...first,internal:'subagent-result',text:this.mergedInternalText(group)}:first);
    }catch(error){
      result=failedSubmission(error);
      message=userFacingError(error);
    }
    const now=Date.now(),agy=+(threadAgent(threadId)==='antigravity');
    const next:Followup[]=group.map(entry=>{
      const attempts=entry.deliveryAttempts??0;
      const plan=gatewayPolicy.queue_delivery_plan(result,+internal,agy,attempts,0);
      const delay=plan>>>8;
      const row:Followup={...entry,status:deliveryStatus(plan),error:message,retryAtMs:delay?now+delay:undefined};
      if(plan&Delivery.count)row.deliveryAttempts=attempts+1;
      if(plan&Delivery.resume)row.resume=true;
      if(result!==Submission.sent)this.deferredInternal.delete(entry.id);
      if(plan&Delivery.uncertain)row._outcomePending='uncertain';
      else if((plan&Delivery.sent)&&this.callbacks?.onInternalOutcome)row._outcomePending='sent';
      return row;
    });
    if(!await this.settleOrReconcile(group,next,internal,result===Submission.uncertain)){
      // Storage disagreed with the attempted write-back; reconcileSettled
      // already adopted proven rows, parked unconfirmed ones failed, and
      // reported each receipt (pending-retry on callback failure). The
      // pump reschedules from durable/local state either way.
      this.schedule();
      return;
    }
    const blockAt=gatewayPolicy.queue_post_send_block_at(first.status==='sent'?1:0,this.threadRows(threadId).some(x=>gatewayPolicy.queue_has_queued(statusCode(x.status))===1)?1:0,Date.now());
    if(blockAt>=0)this.blockedAfter.set(threadId,blockAt);
    if(internal){
      for(const e of group){
        if(e._outcomePending)await this.reportInternalOutcome(e,e._outcomePending,e.error);
      }
    }
  }
  private async processThread(id:string,forceBlocked=false,flushCoalesce=false){
      // Rust gate: -1 return, -2 proceed, >=0 set blocked_after then return.
      const gate=gatewayPolicy.queue_enter_gate(
        this.closed?1:0,this.mutations.has(id)?1:0,
        this.busy.has(id)?1:0,this.checking.has(id)?1:0,
        this.coalesceByThread.has(id)?1:0,this.blockedAfter.get(id)??0,Date.now(),forceBlocked?1:0);
      if(gate>=0){this.blockedAfter.set(id,gate);return;}
      if(gate!==-2)return;
      const head=this.next(id);
      const legacy=this.threadRows(id).filter(legacyPause);
      if(!head&&!legacy.length)return;
      if(head&&internalResult(head)&&this.heldInternal.has(id))return;
      // Status inspection is not a submission lock. An explicit steer can be
      // accepted while this read is outstanding; recheck the queue afterwards.
      this.blockedAfter.delete(id);
      this.checking.add(id);
      let status:string;
      try{status=await this.status(id);}catch{this.checking.delete(id);this.blockThread(id);this.schedule();return;}
      this.checking.delete(id);
      if(this.closed||this.busy.has(id)||this.mutations.has(id))return;
      this.busy.add(id);
      try{
        this.pausedHeads.delete(id);
        if(legacy.length&&(status==='running'||(forceBlocked&&(status==='completed'||status==='idle')))){
          await this.mutate(id,async()=>{
            const rows=legacy.filter(e=>this.byId.get(e.id)===e&&legacyPause(e));
            if(!rows.length)return;
            const next=rows.map(e=>({...e,status:'queued' as const,error:undefined,resume:undefined,retryAtMs:undefined}));
            await this.persist(next);
            rows.forEach((e,i)=>{Object.assign(e,next[i]);this.retryAfter.delete(e.id);});
          });
          return;
        }
        const e=this.next(id);
        if(!e||head!==e)return;
        const callback=internalResult(e);
        const deliverable=!callback||await this.canDeliver(e);
        const statusClass=status==='running'?0:status==='unknown'?1:status==='error'||status==='interrupted'||status==='stopped'?2:3;
        const now=Date.now(),window=this.coalesceByThread.get(id);
        // A retry after writer_occupied cannot override a real live owner
        // or a subsequent stop. Manual retry clears retryAtMs.
        const resume=!!e.resume&&!(e.retryAtMs&&(statusClass===2||statusClass===0&&threadAgent(id)==='codex'));
        const route=gatewayPolicy.queue_after_status(statusClass,+callback,+resume,+(threadAgent(id)==='antigravity'),
          +this.heldInternal.has(id),+(this.closed||this.next(id)!==e||this.mutations.has(id)),+deliverable,
          +flushCoalesce,window?.deadline??-1,now,this.coalesceWindowMs,this.coalesceMaxWaitMs);
        if(route>=0){
          if(!window)this.coalesceByThread.set(id,{firstAt:now,deadline:route});
          this.blockedAfter.delete(id);
          return;
        }
        if(route===QueueAction.stop)return;
        if(route===QueueAction.suppress){this.suppressInternal(e.id,e.threadId);return;}
        if(route===QueueAction.block){this.blockThread(id);return;}
        if(route===QueueAction.pause){
          // Nothing was submitted. Only the head exposes the retry action
          // to existing clients. Keep all rows queued and in their order.
          this.pausedHeads.set(id,e);
          this.blockThread(id);
          return;
        }
        if(route===QueueAction.defer){
          // The wake is already durable as queued. Marking it as sending
          // here would make a restart report an uncertain delivery.
          this.clearBlocked(id);
          this.deferredInternal.add(e.id);
          this.retryAfter.set(e.id,gatewayPolicy.queue_running_recheck_at(Date.now()));
          return;
        }
        if(route===QueueAction.group){
          this.coalesceByThread.delete(id);
          const group=this.readyInternalGroup(id);
          if(group.length)await this.dispatch(group);
        }else if(route===QueueAction.user)await this.dispatch([e]);
      }catch(error){
        this.blockThread(id);
        console.warn('[followup] queue transition failed',id,userFacingError(error));
      }
      finally{this.busy.delete(id);this.schedule();}
  }
}
