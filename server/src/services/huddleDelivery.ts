import {basename,isAbsolute} from 'node:path';
import type {CrossHarnessTasks} from './crossHarnessTasks.js';
import {rustRead} from './rustRead.js';
import {gatewayPolicy} from './gatewayPolicy.js';
import {submissionFailureKind} from './submissionErrors.js';

// Action codes shared with policy/huddle.rs.
const Mail={
  Claimed:0,Scan:1,Reconcile:2,Dedup:3,Reserve:4,Inject:5,CheckTurn:6,ReserveStart:7,Start:8,Woken:9,
  PiOffer:11,PiRedeem:12,PiConfirm:13,PiFailed:15,PiRetry:16,PiProbe:17,PiDeliver:18
} as const;

type Host={
  request:(method:string,params:unknown)=>Promise<unknown>;
  available:(id:string)=>boolean;
  busy:(id:string)=>boolean;
  warn:(id:string,error:unknown)=>void;
  pi?:{
    matches:(id:string)=>boolean;
    completed:(id:string)=>boolean;
    wake:(id:string,claim:string)=>Promise<void>;
    history:(id:string)=>Promise<string|undefined>;
  };
  hosted?:{
    matches:(id:string)=>boolean;
    completed:(id:string)=>boolean;
    confirmIdle?:(id:string)=>Promise<boolean>;
    wake:(id:string,claim:string,text:string)=>Promise<void>;
  };
};
type Job={timer?:NodeJS.Timeout;running:boolean;again:boolean;revision:number;epoch:number;failures:number;tool:boolean;fresh:boolean;started?:boolean;remindAt?:number;receiptEpoch?:number};
type NativeStatus={thread:{path?:string;status:{type:string;activeFlags?:string[]}}};
type NativeTurns={data:Array<{id:string;status:string}>};
type ReceiptCheck={path:string;ids:Set<string>;timer?:NodeJS.Timeout;running:boolean;again:boolean;finished:boolean;retriedFinal?:boolean};

// One job per nonempty mailbox. No per-tool RPC, timer or database access
// for threads without mail. Only the existing loaded executor may take it.
export class HuddleDelivery {
  private readonly jobs=new Map<string,Job>();
  private readonly contactChecks=new Map<string,Promise<string|undefined>>();
  private readonly piOffers=new Map<string,()=>Promise<string|undefined>>();
  private readonly receiptChecks=new Map<string,ReceiptCheck>();
  private closed=false;
  constructor(private readonly mail:CrossHarnessTasks,private readonly host:Host){}
  close(){
    this.closed=true;
    for(const job of this.jobs.values())clearTimeout(job.timer);
    this.jobs.clear();
    this.piOffers.clear();
    for(const receipt of this.receiptChecks.values())clearTimeout(receipt.timer);
    this.receiptChecks.clear();
  }
  cancelCodexReceipts(id:string){
    const job=this.jobs.get(id);
    if(job)job.receiptEpoch=(job.receiptEpoch??0)+1;
    clearTimeout(this.receiptChecks.get(id)?.timer);
    this.receiptChecks.delete(id);
  }
  codexProgress(id:string,finished=false){
    const check=this.receiptChecks.get(id);
    if(!check)return;
    check.finished||=finished;
    if(check.running){check.again=true;return;}
    if(check.timer)return;
    // Notifications can precede the rollout writer's flush.
    check.timer=setTimeout(()=>void this.confirmCodexReceipts(id,check),100).unref();
  }
  private async confirmCodexReceipts(id:string,check:ReceiptCheck){
    check.timer=undefined;
    if(this.closed||this.receiptChecks.get(id)!==check)return;
    check.running=true;
    const snapshot=[...check.ids];
    try{
      if(!this.mail.huddleSettings.autoRead){this.receiptChecks.delete(id);return;}
      const result=await rustRead<{receipts?:Array<{ids:string[];at:string}>}>('huddle_delivery',{
        action:'codex_consumed',path:check.path,threadId:id,ids:snapshot,
      });
      for(const receipt of result?.receipts??[]){
        if(this.closed||this.receiptChecks.get(id)!==check)return;
        const ids=[...new Set(receipt.ids)].filter(mid=>snapshot.includes(mid)&&check.ids.has(mid));
        const at=Date.parse(receipt.at);
        if(!ids.length||!Number.isFinite(at))continue;
        await this.mail.confirmNativePeerConsumption(id,ids,new Date(at).toISOString());
        for(const mid of ids)check.ids.delete(mid);
      }
    }catch(error){if(!this.closed)this.host.warn(id,error);}
    finally{
      check.running=false;
      if(this.receiptChecks.get(id)===check){
        if(!check.ids.size)this.receiptChecks.delete(id);
        else if(check.again){check.again=false;this.codexProgress(id);}
        else if(check.finished&&!check.retriedFinal){
          // The final usage record can hit disk after the completion event.
          // Recheck once without injecting mail or starting another turn.
          check.retriedFinal=true;
          check.timer=setTimeout(()=>void this.confirmCodexReceipts(id,check),500).unref();
        }else if(check.finished)this.receiptChecks.delete(id);
      }
    }
  }
  async recover(){
    if(this.closed)return;
    // Callers include a fire-and-forget `codex.on('ready')` site that drops
    // the returned promise, so recover must never reject: a failed snapshot
    // is logged and left for the next ready/arrival to re-run. The closed
    // checks keep a snapshot resolving after close() from restarting timers.
    try{
      const ids=await this.mail.pendingPeerMail();
      if(this.closed)return;
      for(const id of ids){
        if(this.closed)return;
        this.arrived(id);
      }
    }catch(error){
      if(!this.closed)this.host.warn('',error);
    }
  }
  arrived(id:string){
    if(this.closed)return;
    const job=this.jobs.get(id)??{running:false,again:false,revision:0,epoch:0,failures:0,tool:false,fresh:true};
    const gate=gatewayPolicy.huddle_arrived_gate(+job.running,job.failures,+!!job.timer,+job.tool);
    if(gate&1)job.failures=0;
    job.fresh=true;
    job.epoch++;
    if((gate&2)&&job.timer){clearTimeout(job.timer);job.timer=undefined;}
    this.jobs.set(id,job);
    this.schedule(id,job,this.mail.huddleSettings.mergeDelayMs);
  }
  event(id:string,tool=false,started=false){
    if(started)this.cancelCodexReceipts(id);
    const job=this.jobs.get(id);
    if(!job)return;
    // Pi's plugin owns busy delivery for tool events; a stale ask gets one
    // more chance on the next real tool/Goal boundary (the fresh-revival bit
    // in the policy gate). Never schedule a timer or a model request for a reminder.
    const decision=gatewayPolicy.huddle_event_gate(+tool,+(tool?!!this.host.pi?.matches(id):false),
      +(job.remindAt!==undefined&&Date.now()>=job.remindAt),+job.fresh,+job.tool,+started,+!!job.started);
    if(decision&2){job.fresh=true;job.epoch++;}
    if(decision&4){job.revision++;job.epoch++;}
    if(decision&1)return;
    if(decision&8)job.started=true;
    job.tool=tool;
    job.epoch++;
    if(job.timer){clearTimeout(job.timer);job.timer=undefined;}
    this.schedule(id,job,decision>>8);
  }
  private schedule(id:string,job:Job,delay:number){
    const guard=gatewayPolicy.huddle_schedule_guard(+this.closed,+!!job.timer,+job.running);
    if(guard===1){job.again=true;return;}
    if(guard!==2)return;
    job.timer=setTimeout(()=>{
      job.timer=undefined;
      job.running=true;
      let failed=false;
      void this.deliver(id,job).then(async()=>{
        // Skip the schedule lookup entirely once closed or superseded: no
        // live job remains to apply a snapshot to.
        if(this.closed||this.jobs.get(id)!==job)return;
        const epoch=job.epoch;
        const pending=await this.mail.peerMailSchedule(id);
        job.failures=0;
        // An arrival/tool boundary during the lookup bumps epoch and sets
        // again. The policy snapshot leaves the job untouched for the retry
        // path below rather than clobbering that newer state.
        const action=gatewayPolicy.huddle_schedule_snapshot(+this.closed,+(this.jobs.get(id)!==job),
          +(job.epoch!==epoch),+!!pending,+job.again,+(!!pending?.delay));
        if(action===1){this.jobs.delete(id);return;}
        if(action>=2&&pending){
          job.fresh=pending.fresh;
          job.remindAt=pending.remindAt;
          if(action===3&&pending.delay){
            job.running=false;
            this.schedule(id,job,pending.delay);
          }
        }
      }).catch(error=>{
        failed=true;
        this.host.warn(id,error);
        job.failures++;
      }).finally(()=>{
        job.running=false;
        const retryDelay=gatewayPolicy.huddle_retry_delay(job.failures,+job.again,+failed);
        if(retryDelay>0){job.again=false;this.schedule(id,job,retryDelay);}
      });
    },delay).unref();
  }
  private async thread(threadId:string){
    return (await this.host.request('thread/read',{threadId,includeTurns:false}) as NativeStatus).thread;
  }
  private inject(threadId:string,text:string){
    return this.host.request('thread/inject_items',{threadId,items:[{retention:'default',item:{
      type:'agent_message',author:'/root/huddle',recipient:'/root',
      content:[{type:'input_text',text}]
    }}]});
  }
  async offerParentQuestion(threadId:string,id:string,text:string){
    if(this.closed)return false;
    const {status}=await this.thread(threadId);
    if(status.type!=='active'||status.activeFlags?.length)return false;
    if(!await this.mail.shouldDeliverNotification(id)||this.closed)return false;
    await this.inject(threadId,text);
    return true;
  }
  // Only after a lost native receipt: look for our exact envelope, never
  // mentions in ordinary messages or tool logs. Do not hydrate thread history.
  private async recorded(path:string|undefined,id:string,ids:string[]){
    if(!path||!isAbsolute(path)||!basename(path).includes(id)||!path.endsWith('.jsonl'))
      throw Error('Huddle: transcript reconciliation unavailable');
    // Unknown is not "not recorded": a failed reconciliation must surface
    // as an error so the uncertain submission is never replayed.
    const result=await rustRead<{recorded?:unknown}>('huddle_delivery',{action:'codex_recorded',path,threadId:id,ids});
    if(!result||!Array.isArray(result.recorded)||result.recorded.some(mid=>typeof mid!=='string'))
      throw Error('Huddle: transcript reconciliation unavailable');
    return result.recorded.filter(mid=>ids.includes(mid as string)) as string[];
  }
  // Explicit room invitations can target an already loaded Desktop session
  // even when this gateway did not witness its last turn.
  async canContactIdle(threadId:string){
    const matchesHosted=Boolean(this.host.hosted?.matches(threadId));
    const completedHosted=Boolean(matchesHosted&&this.host.hosted?.completed(threadId));
    const gate=gatewayPolicy.huddle_contact_gate(+this.closed,+this.host.available(threadId),+this.host.busy(threadId),
      +!!(this.host.pi?.matches(threadId)||matchesHosted),+!!(this.host.pi?.completed(threadId)||completedHosted));
    if(gate===0)return false;
    if(gate===1)return true;
    // Only discovery callers can share a probe. Actual delivery always
    // rechecks the native turn after taking ownership of the mailbox.
    let pending=this.contactChecks.get(threadId);
    if(!pending){
      let timer:NodeJS.Timeout|undefined;
      pending=Promise.race([this.idleTurn(threadId),new Promise<undefined>(resolve=>{
        timer=setTimeout(()=>resolve(undefined),2000);
      })]).finally(()=>{
        clearTimeout(timer);
        this.contactChecks.delete(threadId);
      });
      this.contactChecks.set(threadId,pending);
    }
    try{
      const turn=await pending;
      return gatewayPolicy.huddle_contact_ready(+this.closed,+this.host.available(threadId),+this.host.busy(threadId),+!!turn)===1;
    }catch{return false;}
  }
  private async idleTurn(threadId:string){
    const [goal,last,thread]=await Promise.all([
      this.host.request('thread/goal/get',{threadId}) as Promise<{goal:{status:string}|null}>,
      this.host.request('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'}) as Promise<NativeTurns>,
      this.thread(threadId)
    ]);
    // The host fetches the snapshot; Rust only judges it. An unavailable
    // verdict fails closed: no wake is ever issued on an unknown gate.
    const verdict=await rustRead<{turnId?:unknown}>('huddle_delivery',{
      action:'idle_turn',goal:goal.goal===undefined?{}:goal.goal,threadStatus:thread.status?.type,lastTurn:last.data[0]??null});
    return verdict&&typeof verdict.turnId==='string'?verdict.turnId:undefined;
  }
  async takePiWake(id:string,claim:string){
    const key=id+'\0'+claim;
    const take=this.piOffers.get(key);
    this.piOffers.delete(key);
    return take?.();
  }
  private async deliverPi(id:string,changed:()=>boolean){
    const pi=this.host.pi!;
    const next=(after:number,positive=false,history=false,text=false)=>gatewayPolicy.huddle_pi_action(
      after,+changed(),+pi.completed(id),+this.host.busy(id),+history,+text,+positive);
    if(next(Mail.PiProbe)!==Mail.Claimed)return;
    const batch=await this.mail.claimPeerMail(id,true,true);
    if(!batch)return;
    const key=id+'\0'+batch.claim;
    let outcome:'release'|'woken'|'retry'='release';
    try{
      const old=new Set(batch.turns.filter(t=>t.startsWith('pi:native:')));
      let action=next(Mail.Claimed,false,old.size>0,!!batch.text);
      if(action===Mail.Scan){
        const path=await pi.history(id);
        if(!path)throw Error('Pi 会话历史暂不可用');
        const result=await rustRead<{recorded?:unknown}>('huddle_delivery',{action:'pi_receipts',path,turns:[...old]});
        if(!result||!Array.isArray(result.recorded)||result.recorded.some(turn=>typeof turn!=='string'))
          throw Error('Pi 会话历史暂不可用');
        const found=result.recorded.filter(turn=>old.has(turn as string)) as string[];
        action=next(Mail.Scan,found.length>0,false,!!batch.text);
        if(action===Mail.Reconcile){
          await this.mail.reconcilePiWake(id,batch.claim,found);
          this.arrived(id);
          return;
        }
      }
      if(action!==Mail.PiOffer)return;
      let redeemed=false;
      this.piOffers.set(key,async()=>{
        if(next(Mail.PiRedeem)!==Mail.Reserve)return;
        const reserved=await this.mail.reservePeerWake(id,batch.claim,'pi:'+batch.claim,batch.ids.length);
        if(next(Mail.Reserve,reserved)!==Mail.PiDeliver)return;
        redeemed=true;
        return batch.text;
      });
      await pi.wake(id,batch.claim);
      if(next(Mail.PiOffer,redeemed)!==Mail.PiConfirm)throw Error('Pi 未领取 Huddle 消息');
      await this.mail.confirmPeerMail(id,batch.claim,true);
      outcome='woken';
    }catch(error){
      if(gatewayPolicy.huddle_pi_action(Mail.PiFailed,+changed(),0,0,0,0,0)===Mail.PiRetry){outcome='retry';throw error;}
      return;
    }finally{
      this.piOffers.delete(key);
      await this.mail.finishPeerMail(id,batch.claim,outcome);
    }
  }
  private async deliverHosted(id:string,changed:()=>boolean,onTransientBusy?:()=>void){
    const hosted=this.host.hosted!;
    if(changed()||!hosted.completed(id)||this.host.busy(id))return;
    const batch=await this.mail.claimPeerMail(id,true,true);
    if(!batch)return;
    let outcome:'release'|'woken'|'retry'='release';
    let clearWake=false;
    try{
      // Never replay an uncertain wake or re-deliver without fresh body text.
      if(batch.uncertain.length>0||!batch.text||changed()||!hosted.completed(id)||this.host.busy(id))return;
      if(hosted.confirmIdle&&!await hosted.confirmIdle(id))return;
      if(changed()||!hosted.completed(id)||this.host.busy(id))return;
      const reserved=await this.mail.reservePeerWake(id,batch.claim,'hosted:'+batch.claim,batch.ids.length);
      if(!reserved)return;
      // 确定未调用 hosted.wake：释放本次占用的 hosted wakeTurn，后续空闲仍可投递。
      if(changed()||!hosted.completed(id)||this.host.busy(id)){clearWake=true;return;}
      try{
        await hosted.wake(id,batch.claim,batch.text);
      }catch(error){
        const kind=submissionFailureKind(error);
        if(kind==='writer_occupied'){
          // 瞬态锁冲突：释放占位 wakeTurn 并标记重排，不计入硬失败熔断额度。
          clearWake=true;
          onTransientBusy?.();
          return;
        }
        if(kind==='not_started'){clearWake=true;throw error;}
        // 其他异常可能已触发模型 turn，保留 wakeTurn 并计为 retry 去重，绝不重放。
        outcome='retry';
        throw error;
      }
      // wake 已受理：一旦 confirm 失败或返回 false，保留 wakeTurn 并标记 retry，避免重复唤醒。
      outcome='retry';
      const confirmed=await this.mail.confirmPeerMail(id,batch.claim,true);
      if(!confirmed)throw Error('Huddle 唤醒回执确认失败');
      outcome='woken';
    }finally{
      await this.mail.finishPeerMail(id,batch.claim,outcome,clearWake);
    }
  }
  // Codex may issue the first Goal request before turn/started reaches us.
  // Use the existing mailbox lease, never start a turn or delay a resume on a stalled host.
  async beforeGoalResume(threadId:string,automatic=false){
    const job=this.jobs.get(threadId);
    if(!job||gatewayPolicy.huddle_resume_gate(+this.closed,+automatic,+job.fresh)!==1)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await Promise.race([
        this.deliver(threadId,job,controller.signal,automatic),
        new Promise<void>(resolve=>{timer=setTimeout(()=>{controller.abort();resolve();},350);}),
      ]);
    }catch(error){this.host.warn(threadId,error);}
    finally{clearTimeout(timer);}
  }
  // Turn dedup: every reserved wake turn already differs from the current
  // last turn and no fresh rows remain, so the batch was injected into that
  // turn and must not open another one. Rust judges the turn list; the host
  // computation is the fallback for an older reader.
  private async wakeDedup(batch:{fresh:string[];turns:string[];ids:string[]},turn:string):Promise<boolean>{
    try{
      const result=await rustRead<{woken?:unknown}>('huddle_delivery',{action:'wake_dedup',turnId:turn,
        freshCount:batch.fresh.length,idsCount:batch.ids.length,turns:batch.turns});
      if(result&&typeof result.woken==='boolean')return result.woken;
    }catch{/* fall through to the host computation */}
    return !batch.fresh.length&&batch.turns.length===batch.ids.length&&batch.turns.every(previous=>previous!==turn);
  }
  private async deliver(threadId:string,job:Job,resume?:AbortSignal,automatic=false){
    const revision=job.revision,tool=job.tool,started=job.started;
    if(!resume){
      job.started=false;
      job.tool=false;
    }
    const changed=()=>this.closed||resume?.aborted||job.revision!==revision||!this.host.available(threadId);
    if(changed())return;
    if(!(await this.mail.pendingPeerMail(threadId)).length)return;
    // The lookup is async now: re-run the closed/revision/available gate
    // (pause, approval and preemption live in available) so nothing that
    // changed during the query can deliver on stale state. An arrival
    // during the query sets again via schedule(), so an empty snapshot
    // here never loses that mail.
    if(changed())return;
    if(this.host.pi?.matches(threadId))return this.deliverPi(threadId,changed);
    if(this.host.hosted?.matches(threadId))return this.deliverHosted(threadId,changed,()=>{job.again=true;});
    // A native Goal can continue without a gateway command. Check the live
    // goal at the completed boundary; a paused Goal must stay asleep. The
    // policy gate decides abort/proceed from the fetched scalars, asking
    // for one goal fetch (gate 2) only on the non-tool boundary path.
    const [{status,path},current]=await Promise.all([
      this.thread(threadId),
      automatic?this.host.request('thread/goal/get',{threadId}) as Promise<{goal:{status:string}|null}>:undefined,
    ]);
    const statusCode=status.type==='idle'?0:status.type==='active'?1:status.type==='systemError'?2:3;
    const hasFlags=+(!!status.activeFlags?.length);
    const freshAtGate=+job.fresh;
    const autoGoalActive=+(current?.goal?.status==='active');
    let gate=gatewayPolicy.huddle_deliver_gate(+changed(),+automatic,autoGoalActive,+!!resume,statusCode,hasFlags,+tool,+!!started,freshAtGate,0,0);
    if(gate===2){
      const {goal}=await this.host.request('thread/goal/get',{threadId}) as {goal:{status:string}|null};
      gate=gatewayPolicy.huddle_deliver_gate(+changed(),+automatic,autoGoalActive,+!!resume,statusCode,hasFlags,+tool,+!!started,freshAtGate,1,+(goal?.status==='active'));
    }
    if(gate!==1)return;
    const idle=!resume&&status.type==='idle';
    if(idle&&this.host.busy(threadId))return;
    const turn=idle?await this.idleTurn(threadId):undefined;
    if(gatewayPolicy.huddle_gate_idle(+changed(),+idle,+(idle?this.host.busy(threadId):false),+!!turn)!==1)return;
    const batch=await this.mail.claimPeerMail(threadId,idle,true,undefined,!!resume);
    if(!batch)return;
    let outcome:'retry'|'release'|'woken'='release';
    try{
      const next=(after:number,positive=true)=>gatewayPolicy.huddle_claim_action(
        after,+positive,+changed(),+(idle&&this.host.busy(threadId)),+!!turn,
        +(batch.uncertain.length>0),+(batch.fresh.length>0),+!!batch.text);
      let recorded:string[]=[];
      let action=next(Mail.Claimed);
      for(;;){
        switch(action){
          case Mail.Scan:
            recorded=await this.recorded(path,threadId,batch.uncertain);
            action=next(action,recorded.length>0);
            break;
          case Mail.Reconcile:
            await this.mail.reconcilePeerMail(threadId,batch.claim,recorded);
            job.again=true;job.tool=tool;
            return;
          case Mail.Dedup:
            action=next(action,await this.wakeDedup(batch,turn!));
            break;
          case Mail.Reserve:
          case Mail.ReserveStart:
            action=next(action,await this.mail.reservePeerWake(threadId,batch.claim,
              action===Mail.ReserveStart?null:turn??null,batch.ids.length));
            break;
          case Mail.Inject:{
            const receiptEpoch=job.receiptEpoch;
            await this.inject(threadId,batch.text);
            const confirmed=await this.mail.confirmPeerMail(threadId,batch.claim,idle);
            if(confirmed&&!this.closed&&job.receiptEpoch===receiptEpoch&&!idle&&!resume&&path&&batch.receiptIds?.length&&this.mail.huddleSettings.autoRead){
              const previous=this.receiptChecks.get(threadId);
              if(previous?.finished)clearTimeout(previous.timer);
              const check=previous&&!previous.finished?previous:{path,ids:new Set<string>(),running:false,again:false,finished:false};
              for(const mid of batch.receiptIds)check.ids.add(mid);
              this.receiptChecks.set(threadId,check);
              this.codexProgress(threadId);
            }
            action=next(action,confirmed);
            break;
          }
          case Mail.CheckTurn:
            action=next(action,(await this.idleTurn(threadId))===turn);
            break;
          case Mail.Start:{
            const result=await this.host.request('turn/start',{threadId,input:[]}) as {turn:{id:string}};
            if(!result.turn?.id)throw Error('Huddle: missing native turn receipt');
            outcome='woken';
            return;
          }
          case Mail.Woken:
            outcome='woken';
            return;
          default:return;
        }
      }
    }catch(error){
      outcome='retry';
      throw error;
    }finally{
      await this.mail.finishPeerMail(threadId,batch.claim,outcome);
    }
  }
}
