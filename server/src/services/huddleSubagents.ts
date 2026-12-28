import {RustChannel,rustCount} from './rustTransport.js';
import {createHash,randomBytes} from 'node:crypto';
import {peerProofChildPattern} from './peerProofStore.js';
import type {GatewayEvent} from '../types.js';
import type {PeerGrant,PeerMailCandidate,Round,Task} from './crossHarnessTasks.js';

type Outcome={state:string;turnId?:string;open?:boolean;failure?:number;errorIndex?:number;answer?:number[]};
type Control={op:'send'|'stop'|'peek'|'steer';state:string;screen?:string;lines?:number;parentId?:string;text?:string};
type Decision={error?:string;screen?:string;note?:string;terminal:boolean;exitCode:number};
type Pending={resolve:(value:any)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout};
// Only fixed wire codes can form a metric. Older workers and unknown
// replies share one bucket without exposing error text or identifiers.
const rejectionKinds={
  send_not_terminal:'state',
  stop_not_running:'state',
  steer_not_running:'state',
  prepare_round_changed:'state',
  prepare_identity_mismatch:'state',
  unknown_command:'invalid',
  lifecycle_invalid_request:'invalid',
  identity_invalid_request:'invalid',
  peer_batch_invalid_request:'invalid',
  invalid_request:'invalid',
  mail_invalid_request:'invalid',
  mail_busy:'busy',
  mail_database_error:'database',
  send_rate_limited:'rate',
  send_rejected:'reject',
} as const;
export type RustRejectionMetric=`rejected_${keyof typeof rejectionKinds|'unclassified'}`;
function diagnosticReject(value:{errorKind?:unknown;errorReason?:unknown}):RustRejectionMetric{
  const reason=value.errorReason;
  if(typeof reason==='string'&&Object.hasOwn(rejectionKinds,reason)){
    const code=reason as keyof typeof rejectionKinds;
    if(rejectionKinds[code]===value.errorKind)return `rejected_${code}`;
  }
  return 'rejected_unclassified';
}
// Pure lifecycle adjudication facts, all gathered by the TS host before the
// call (receipt timestamps, session running/activity/connected, pending
// approval count). The worker decides; TS still owns every side effect.
export type LifecycleAction='skip'|'recover'|'question'|'stop'|'settle'|'inspectOrphan'|'inspect';
export type RecoveryRowFact={
  hasCompletion:boolean;hasVersion:boolean;needsInspection:boolean;dispatched:boolean;
  urgent:boolean;notificationError:boolean;wakePendingAtMs:number|null;
  running:boolean;hasChild:boolean;parentActive:boolean;parentRetired:boolean;workflow:boolean;
};
export type RecoveryClaimFact={dispatched:boolean;running:boolean;hasChild:boolean;parentRetired:boolean;workflow:boolean};
export type RecoveryBatchFact={running:boolean;parentActive:boolean;parentRetired:boolean;workflow?:boolean};
export type LifecycleInput={
  kind:'staleNoChild'|'initial'|'postObserve'|'approval'|'inspectPlan'|'recoveryPlan';
  receiptState?:string|null;hasReceipt?:boolean;receiptUpdatedAtMs?:number|null;createdAtMs?:number|null;nowMs?:number;timeoutMs?:number;
  dispatching?:boolean;hasChild?:boolean;hasLocalError?:boolean;localState?:string|null;hasBindingError?:boolean;
  hasNative?:boolean;nativeState?:string;stalePending?:boolean;staleMissing?:boolean;createdWithinTimeout?:boolean;
  observedState?:string;open?:boolean;hasTurnId?:boolean;sessionRunning?:boolean;
  activity?:string|null;connected?:boolean|null;
  state?:string;pendingApprovals?:number|null;hasApprovalNotice?:boolean;
  childId?:string|null;receiptThreadId?:string|null;observedThread?:string|null;
  parentRetired?:boolean;workflow?:boolean;hasCompletion?:boolean;
  parentActive?:boolean;wakePendingAtMs?:number|null;wakeTimeoutMs?:number;
  rows?:RecoveryRowFact[];claimed?:RecoveryClaimFact[];batches?:RecoveryBatchFact[];
};
export type LifecycleDecision={
  error?:string;stalePending?:boolean;staleMissing?:boolean;failNoChild?:boolean;
  localError?:string|null;localState?:string|null;state?:string;route?:string;
  blocked?:boolean;clearApproval?:boolean;
  dispatchStarting?:boolean;bindingConflict?:boolean;observe?:boolean;
  orphanEligible?:boolean;orphanState?:string;orphanLocalState?:string;orphanError?:string;
  rows?:Array<{action:LifecycleAction;fallbackRecover?:boolean}>;
  claimed?:Array<{action:LifecycleAction}>;
  batches?:boolean[];
};

// Each FIFO owns one logical channel. Closing it rejects outstanding calls without replay.
class FifoWorker {
  private worker?:RustChannel;
  private readonly pending:Pending[]=[];
  private idle?:NodeJS.Timeout;
  private firstReply?:Promise<void>;
  constructor(private readonly lane:string,private readonly label:string,private readonly file?:string){}
  private disconnect(child:RustChannel,error:Error){
    if(this.worker!==child)return;
    this.worker=undefined;
    this.firstReply=undefined;
    clearTimeout(this.idle);
    child.close();
    for(const p of this.pending.splice(0)){
      rustCount(this.lane,'failed');
      clearTimeout(p.timer);p.reject(error);
    }
  }
  close(){
    const child=this.worker;
    if(!child)return;
    const stopped=new Promise<void>(resolve=>child.once('stop',()=>resolve()));
    this.disconnect(child,Error(this.label+'已关闭'));
    return stopped;
  }
  private connect(){
    const args=['--'+this.lane];
    if(this.file!==undefined)args.unshift(this.file);
    const child=this.worker=new RustChannel({kind:'write',lane:this.lane,args});
    const fail=(error:Error)=>this.disconnect(child,error);
    const receive=(line:string)=>{
      if(child!==this.worker)return;
      const pending=this.pending[0];
      try{
        const value=JSON.parse(line);
        if(!pending)throw Error(this.label+'响应无效');
        clearTimeout(pending.timer);
        this.pending.shift();
        rustCount(this.lane,value?.error?'rejected':'success');
        if(value?.error)rustCount(this.lane,diagnosticReject(value));
        pending.resolve(value);
        if(!this.pending.length)this.idle=setTimeout(()=>this.close(),30000).unref();
      }catch{fail(Error(this.label+'响应无效'));}
    };
    child.on('line',receive);
    child.once('stop',(reason:string)=>fail(Error(this.label+'已关闭 '+reason)));
    return child;
  }
  get started(){return this.firstReply;}
  request<T>(input:object):Promise<T>{
    clearTimeout(this.idle);
    let child:RustChannel;
    try{
      child=this.worker??this.connect();
    }catch(error){
      return Promise.reject(error instanceof Error?error:Error(String(error)));
    }
    const line=JSON.stringify(input);
    const response=new Promise<T>((resolve,reject)=>{
      const timer=setTimeout(()=>this.disconnect(child,Error(this.label+'超时')),10000);
      this.pending.push({resolve,reject,timer});
      rustCount(this.lane,'sent');
      child.send(line);
    });
    this.firstReply??=response.then(()=>{},()=>{});
    return response;
  }
}

export class HuddleSubagents {
  // State and control verdicts live only in the Rust worker; there is no
  // TS mirror. A missing worker is a loud failure, never a silent skip.
  private readonly engine=new FifoWorker('subagents','子任务引擎');
  close(){
    return this.engine.close();
  }
  private request<T>(input:object){
    return this.engine.request<T>(input);
  }

  async prepare(task:Task,round:Pick<Round,"id"|"taskId"|"requestId"|"queueState">,roundId:string,command:{requestId:string;threadId?:string;text:string}){
    const plan=await this.request<{origin:'spawn'|'send';threadId?:string;error?:string}>({
      op:'prepare',task:{id:task.id,parentId:task.parentId,childId:task.childId},
      round:{id:round.id,taskId:round.taskId,requestId:round.requestId,queueState:round.queueState},
      roundId,requestId:command.requestId,threadId:command.threadId,
    });
    if(plan.error)throw Error(plan.error);
    if(plan.origin==='send')return {...command,threadId:plan.threadId};
    return command;
  }

  async observe(events:GatewayEvent[],requestId:string,unattributed:boolean,isLatestRound:boolean,running:boolean){
    const refs:object[]=[];
    for(const [idx,e] of events.entries()){
      const type=e.type;
      if(type==='turn.started')refs.push({idx,type,turnId:e.turnId,requestId:e.requestId});
      else if(type==='turn.completed')refs.push({idx,type,turnId:e.turnId,status:e.status});
      else if(type==='message.delta')refs.push({idx,type,turnId:e.turnId,itemId:e.itemId,complete:e.textComplete});
      else if(type==='error'&&!e.willRetry)refs.push({idx,type});
    }
    const out=await this.request<Outcome>({op:'observe',events:refs,requestId,unattributed,latest:isLatestRound});
    const failure=out.failure!=null?events[out.failure]:undefined;
    const error=out.errorIndex!=null?events[out.errorIndex]:undefined;
    const turnError=(failure?.type==='turn.completed'&&failure.text)||(error?.type==='error'?error.message:undefined);
    const result=(out.answer??[]).map(i=>{const e=events[i];return e.type==='message.delta'?e.text:'';}).join('');
    return {state:out.state,turnId:out.turnId,open:out.open,result,turnError};
  }

  // Lifecycle verdicts for the exceptional inspect paths only (stale
  // receipt, missing terminal, approval block, non-observed initial
  // route). Ordinary observed rounds reuse the observe IPC above and
  // never pay for this call; no host query is repeated inside it.
  async lifecycle(input:LifecycleInput):Promise<LifecycleDecision>{
    const out=await this.request<LifecycleDecision>({op:'lifecycle',...input});
    if(out.error)throw Error(out.error);
    return out;
  }

  async identity(input:{name:string|null;charter:string|null;patch:{name?:string;charter?:string};nameLimit:number;charterLimit:number}):Promise<{name:string|null;charter:string|null}>{
    const out=await this.request<{name?:unknown;charter?:unknown;error?:string}>({op:'identity',...input});
    if(out.error)throw Error(out.error);
    const {name,charter}=out;
    if(!((typeof name==='string'||name===null)&&(typeof charter==='string'||charter===null)))throw Error('Huddle 身份响应无效');
    return {name,charter};
  }

  async control(input:Control):Promise<Decision>{
    const result=await this.request<Decision>(input);
    if(result.error)throw Error(result.error);
    return result;
  }
}

// The host alone retains plaintext. The writer validates the cached digest
// or commits the replacement in the same exchange.
export class HostPeerProofIssuer {
  private readonly cache=new Map<string,string>();
  private readonly writer:FifoWorker;
  readonly hostId:string;
  constructor(file:string,hostId='local'){
    this.hostId=hostId;
    this.writer=new FifoWorker('peer-proofs','会话证明',file);
  }
  async issue(childId:string){
    if(!peerProofChildPattern.test(childId))throw Error('会话编号无效');
    const cached=this.cache.get(childId),fresh=randomBytes(32).toString('base64url');
    const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
    const reused=await this.writer.request<boolean|null>({childId,cached:cached&&hash(cached),fresh:hash(fresh)});
    if(reused===true&&cached)return cached;
    if(reused!==false)throw Error('会话证明未写入');
    this.cache.set(childId,fresh);
    return fresh;
  }
  /** Issues a host-scoped federation token bound to the local proof for cross-host handoffs. */
  async issueFederated(childId:string){
    const proof=await this.issue(childId);
    return {hostId:this.hostId,childId,proof};
  }
  close(){this.cache.clear();return this.writer.close();}
}

export type MailCursor={injected:number;createdAt:string;pos:number};
type MailSchedule={fresh:boolean;remindAt?:number;delay?:number};

// Mail transactions and reads share a connection, independent of the
// subagent lifecycle process. Only committed claims include message text.
type MailboxQuery={op:'history'|'summary'|'hint'|'claimHint';task:string;child:string;isTask:boolean;prefix:string;
  id?:string;limit?:number;summary?:boolean;markRead?:boolean;processed?:boolean;project?:boolean};

type ExternalMailQuery=
  |{op:'externalPaths';parent:string}
  |{op:'externalPage';parent:string;paths:string[];limit:number;afterMessageId?:string;unreadOnly?:boolean;readMessageIds?:string[]}
  |{op:'claimGuide'|'finishGuide';parent:string;child:string;id:string;guide?:string};

export class HuddleMailWriter {
  private readonly delivery:FifoWorker;
  async dispatch<T>(input:{step:'scan'|'workflow'|'closeRun'|'reopenRun'|'createGrant'|'revoke'|'receipt'|'start'|'finish'|'renew';[key:string]:unknown}){
    const result=await this.delivery.request<T&{error?:string}>({...input,op:'dispatch'});
    if(result.error)throw Error(result.error);
    return result;
  }
  private readonly outgoing:FifoWorker;
  async send<T>(input:{op:'send'|'sendVirtual';row:object;sender:object;[key:string]:unknown}|{op:'receiveVirtual';row:object;child:string;taskProject:string}){
    const result=await this.outgoing.request<
      ({duplicate:true;row:T}|{duplicate:false;createdAt:string;depth:number;expiresAt:string|null;grantId:string|null;ackStatus?:'received'|'completed'|'blocked'|null;rootAskId?:string|null;chainPath?:string|null;budget?:number|null})&
      {error?:string;statusCode?:number}
    >(input);
    if(result.error){
      const error=Error(result.error);
      if(result.statusCode===429)throw Object.assign(error,{statusCode:429});
      throw error;
    }
    if(typeof result.duplicate!=='boolean'||(result.duplicate?!result.row:!result.createdAt))throw Error('Huddle 发送结果无效');
    return result;
  }
  private readonly history:FifoWorker;
  async mailbox<T>(input:MailboxQuery|ExternalMailQuery
    |{op:'peerProof';childId:string;hash?:string}
    |{op:'retention';action:'inventory'|'delegate'|'native'|'eligible'|'prune'|'finish';[key:string]:unknown}
    |{op:'settingsPatch';initial:object;patch:object}
    |{op:'workflowBinding';action:string;[key:string]:unknown}
    |{op:'workflowHistory';id:string;limit:number}
    |{op:'grantHistory';id:string;limit:number;project?:boolean;prefix?:string}
    |{op:'virtualHistory'|'virtualClaim';parent:string;project:string;limit:number}
    |{op:'peerTargets';project:string;parent?:string;projected?:boolean;excludeId?:string;includeRelations?:boolean}
    |{op:'externalPreviews';prefix?:string;limit?:number}
    |{op:'claimScope';childId:string;claim:string}
    |{op:'taskPeerSummary';taskId:string;roundId?:string}
    |{op:'liveTasks';childIds?:string[];viewerId?:string}
    |{op:'terminalRounds';childIds:string[]}
    |{op:'receiptReaders'}
    |{op:'consumed';childId:string;at:string;before:string}
    |{op:'consumedNative';childId:string;at:string;ids:string[]}
    |{op:'listGrants';limit?:number}){
    // Long history responses must not queue ahead of short-lived tool hooks.
    // `claimScope` runs on the engine pipe so it stays ordered after claim/reserve.
    const worker=['terminalRounds','receiptReaders','retention','peerTargets','virtualHistory','workflowHistory','grantHistory','history','externalPaths','externalPage','externalPreviews','taskPeerSummary','liveTasks','listGrants'].includes(input.op)
      ?this.history:input.op==='virtualClaim'?this.outgoing:this.engine;
    const result=await worker.request<T&{error?:string}>(input);
    if(result.error)throw Error(result.error);
    return result;
  }
  private readonly engine:FifoWorker;
  constructor(file:string){
    this.engine=new FifoWorker('huddle','邮件写入引擎',file);
    this.delivery=new FifoWorker('huddle','Huddle 投递',file);
    this.outgoing=new FifoWorker('huddle','Huddle 发送',file);
    this.history=new FifoWorker('huddle','邮件历史查询',file);
  }
  // A spawned Windows process may still be loading when the 200 ms Pi
  // hook runs. Share the first response, including a subscription in flight.
  warm(childId:string){
    return this.engine.started??this.pending(childId).then(()=>{},()=>{});
  }
  async pending(childId?:string,geminiOnly=false){
    const result=await this.engine.request<{ids:string[];error?:string}>({op:'pending',childId,geminiOnly});
    if(result.error)throw Error(result.error);
    if(!Array.isArray(result.ids)||result.ids.some(id=>typeof id!=='string'))throw Error('Huddle 待投递列表无效');
    return result.ids;
  }
  async schedule(childId:string,reminderMs:number){
    const result=await this.engine.request<{schedule:MailSchedule|null;error?:string}>({op:'schedule',childId,reminderMs});
    if(result.error)throw Error(result.error);
    const s=result.schedule;
    if(s===null)return;
    if(typeof s?.fresh!=='boolean'||(s.remindAt!=null&&!Number.isFinite(s.remindAt))||
        (s.delay!=null&&(!Number.isFinite(s.delay)||s.delay<=0)))throw Error('Huddle 调度时间无效');
    return s;
  }
  async candidates(childId:string,idle:boolean,native:boolean,reminderMs:number,cursor?:MailCursor,tellPool=false){
    const result=await this.engine.request<{rows:PeerMailCandidate[];grants?:PeerGrant[];cursor?:MailCursor;error?:string}>({
      op:'candidates',childId,idle,native,reminderMs,cursor,tellPool
    });
    if(result.error)throw Error(result.error);
    const next=result.cursor;
    if(!Array.isArray(result.rows)||result.rows.length>12||result.rows.some(r=>r.targetChildId!==childId||!r.id)||
        (next&&(!result.rows.length||!Number.isSafeInteger(next.pos)||typeof next.createdAt!=='string'||
          ![0,1].includes(next.injected)||cursor?.pos===next.pos)))throw Error('Huddle 候选页无效');
    // Absent grants means an older reader; present-but-malformed fails closed.
    if(result.grants!==undefined&&(!Array.isArray(result.grants)||result.grants.some(g=>!g||typeof g!=='object'||typeof g.id!=='string')))throw Error('Huddle 候选授权无效');
    return result;
  }
  async claim(childId:string,claim:string,rows:object[],idle:boolean,tag:string,tellWakeThreshold?:number){
    const plan=await this.engine.request<{selected:number[];text:string;error?:string;ok?:boolean}>({op:'claim',childId,claim,rows,idle,tag,tellWakeThreshold});
    if(plan.error)throw Error(plan.error);
    if(plan.ok===false)return;
    if(!Array.isArray(plan.selected)||!plan.selected.length||plan.selected.length>(tellWakeThreshold?16:6)||typeof plan.text!=='string'||plan.text.length>Math.max(1600,tellWakeThreshold?rows.length*260:0)||
      plan.selected.some((index,i)=>!Number.isInteger(index)||!rows[index]||i>0&&index<=plan.selected[i-1]))
      throw Error('Huddle 消息批次无效');
    return plan;
  }
  async execute(input:{op:'reserve'|'confirm'|'finish'|'reconcile'|'reconcilePi';childId:string;claim:string;[key:string]:unknown}):Promise<boolean>{
    const out=await this.engine.request<{ok?:unknown;error?:unknown}|null>(input);
    if(out&&typeof out==='object'){
      if(typeof out.error==='string')throw Error(out.error);
      if(typeof out.ok==='boolean')return out.ok;
    }
    throw Error('邮件写入响应无效');
  }
  async busWrite<T>(input:{op:'busWrite';action:'ensure'|'snapshot'|'groupEvents'|'setMe'|'setRole'|'createGroup'|'patchMembers'|'dissolveGroup'|'insertEvent'|'bumpRevision'|'postGroupBroadcast'|'createRoomTasks'|'claimRoomTask'|'completeRoomTask'|'startBlindRound'|'submitBlindAnswer'|'setSeatPolicy'|'proposeRoom'|'decideRoomProposal'|'upsertApprovalRule'|'deleteApprovalRule'|'roomTasks'|'blindRounds'|'seatPolicies'|'roomProposals'|'approvalRules'|'matchApprovalRule';[key:string]:unknown}):Promise<T>{
    const out=await this.engine.request<T&{error?:unknown;statusCode?:unknown}>(input);
    if(out&&typeof out==='object'){
      if(typeof out.error==='string'){
        const error=Error(out.error);
        if(typeof out.statusCode==='number')throw Object.assign(error,{statusCode:out.statusCode});
        throw error;
      }
      return out;
    }
    throw Error('Huddle 写入响应无效');
  }
  async artifactWrite<T>(input:{op:'artifactWrite';action:'publish'|'prune'|'read';[key:string]:unknown}):Promise<T>{
    const out=await this.engine.request<T&{error?:unknown;statusCode?:unknown;code?:unknown;scopeKey?:unknown;artifactId?:unknown;expectedRevision?:unknown;actualRevision?:unknown}>(input);
    if(out&&typeof out==='object'){
      if(typeof out.error==='string'){
        const error=Error(out.error);
        const extra:Record<string,unknown>={};
        for(const key of ['statusCode','code','scopeKey','artifactId','expectedRevision','actualRevision'] as const){
          if(out[key]!==undefined)extra[key]=out[key];
        }
        throw Object.assign(error,extra);
      }
      return out;
    }
    throw Error('协作工件写入响应无效');
  }
  async dagWrite<T>(input:{op:'dagWrite';action:'ensure'|'create'|'updateIfActive'|'stop'|'recordNodeError'|'recoverStartup'|'applyBatchRecovery'|'clearTickError'|'recordTickFailure';[key:string]:unknown}):Promise<T>{
    const out=await this.engine.request<T&{error?:unknown;statusCode?:unknown;code?:unknown}>(input);
    if(out&&typeof out==='object'){
      if(typeof out.error==='string'){
        const error=Error(out.error);
        const extra:Record<string,unknown>={};
        for(const key of ['statusCode','code'] as const){
          if(out[key]!==undefined)extra[key]=out[key];
        }
        throw Object.assign(error,extra);
      }
      return out;
    }
    throw Error('DAG 写入响应无效');
  }
  async close(){
    await Promise.all([this.delivery.close(),this.outgoing.close(),this.history.close(),this.engine.close()]);
  }
}

