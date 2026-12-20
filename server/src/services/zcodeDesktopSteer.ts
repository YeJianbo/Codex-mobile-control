import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {filePrompt,resolveFiles,type FileAttachment} from './fileUploads.js';
import {resolveImageFiles,type ImageAttachment} from './imageUploads.js';
import {SubmissionFailure} from './submissionErrors.js';
import {readZcodeMobileQueueInputs,zcodeNativeSessions,type ZcodeNativeSession} from './zcodeNativeSessions.js';
import {withZcodeRuntime,probeZcodeRuntime,stopZcodeSession,zcodeGuideDelivery,promoteQueuedZcodeGuide,applyZcodeSelectionIdle,zcodeMessageSelection,type RuntimeOperation} from './zcodeRuntime.js';

type FindSession=(threadId:string)=>Promise<ZcodeNativeSession|undefined>;
type RuntimeRequest=(method:string,params:Record<string,unknown>)=>Promise<any>;
const findSession:FindSession=async id=>(await zcodeNativeSessions.list()).find(row=>row.thread.id===id);

/**
 * The turn ended before the text could be injected. This is not a lost send:
 * the caller can still stop whatever is left and submit the text as the next
 * turn, which is what the user asked for by tapping "引导".
 */
export class ZcodeTurnEnded extends SubmissionFailure {
  constructor(){super('not_started','当前 ZCode 轮次已结束，引导消息改为直接发送');}
}

/**
 * ZCode refused sendQueuedNow (older host, capability gate, or the turn ended
 * first). Remove the item from its queue so the text can be resubmitted by the
 * gateway instead of waiting on an auto-drain that a cancelled turn pauses.
 * A missed delete means the item already drained (or never existed) — report
 * that honestly instead of claiming the promotion worked.
 */
export async function deleteQueuedZcodeGuide(request:RuntimeRequest,sessionId:string,queueItemId:string):Promise<boolean>{
  try{
    const result=await request('v4/command',{commandId:randomUUID(),clientId:'codex-mobile-control',sessionId,type:'deleteQueueItem',issuedAt:Date.now(),payload:{queueItemId}});
    return ['accepted','duplicate'].includes(result?.status);
  }catch{return false;}
}

/** A promoted guide starts its own turn: look for the current turn id changing. */
export async function promotedTurnActive(request:RuntimeRequest,sessionId:string,previousTurnId:string|undefined):Promise<boolean>{
  for(let attempt=0;attempt<4;attempt++){
    await delay(600);
    let projection:any;
    try{projection=(await request('session/read',{sessionId,contentProfile:'index'}))?.projection;}catch{return false;}
    if(projection?.sessionId!==sessionId)continue;
    const turnId=projection.currentTurnId;
    if(turnId&&turnId!==previousTurnId)return true;
    // The preempted turn is gone and nothing is running: the promoted turn
    // already finished (near-done turns can complete within the poll window).
    if(!turnId&&!['running','waiting','blocked'].includes(projection.status))return true;
  }
  return false;
}

// How long a send's hold waits for the turn to begin and how long it keeps the
// interaction channel attached afterwards. Mutable for tests.
export const holdTurnDefaults={startWaitMs:30000,maxMs:30*60*1000,pollMs:2000};

/** A runtime woken from sleep gates commands on startup/storage readiness for
 * up to 30 seconds and refuses them with "Session runtime is not ready"
 * (runtimeNotReady). Retrying in place until it is ready beats retaining the
 * message for the queue's slower auto-retry loop, which is what made sends sit
 * "稍后自动发送" for minutes and made stops appear dead. */
export const readyRetryDefaults={budgetMs:35000,gapMs:1500};
const errorText=(error:unknown)=>error instanceof Error?error.message:String((error as any)?.message??error??'');
const errorCode=(error:unknown)=>(error as {code?:number})?.code;
const runtimeNotReady=(error:unknown)=>/Session runtime is not ready|runtimeNotReady/i.test(errorText(error));
const unloadedSession=(error:unknown)=>errorCode(error)===-32004&&/^Session is not active(?::|$)/i.test(errorText(error));
const methodMissing=(error:unknown)=>errorCode(error)===-32601||/method not found|未找到方法|不支持的方法/i.test(errorText(error));
async function readyCommand<T>(op:()=>Promise<T>,timing:{budgetMs?:number;gapMs?:number}={},recover?:()=>Promise<unknown>):Promise<T>{
  const deadline=Date.now()+(timing.budgetMs??readyRetryDefaults.budgetMs);
  for(;;){
    try{return await op();}catch(error){
      if((!runtimeNotReady(error)&&!(recover&&unloadedSession(error)))||Date.now()>=deadline)throw error;
      if(recover)await recover();
      await delay(timing.gapMs??readyRetryDefaults.gapMs);
    }
  }
}

/**
 * Cold-session recovery. A workspace runtime can stay online while its native
 * session is unloaded (desktop window open, backend restarted, session evicted),
 * and every command then answers -32004 "Session runtime is not ready". The
 * queue used to retry that forever without anything waking the session.
 *
 * ensureReady takes only the session id: the native side resolves the owning
 * workspace from the persisted session record. Passing a workspace object is
 * rejected with -32602 "Request workspace is not owned by this CLI".
 */
const sessionRecoveryTiming={budgetMs:6000,gapMs:250};

async function sendWhenReady(send:()=>Promise<any>,recover:()=>Promise<void>){
  try{
    return await readyCommand(async()=>{
      const result=await send();
      if(result?.status==='rejected'&&result.reasonCode==='runtimeNotReady')throw Error('Session runtime is not ready');
      return result;
    },readyRetryDefaults,recover);
  }catch(error){
    if(error instanceof SubmissionFailure)throw error;
    if(runtimeNotReady(error)||unloadedSession(error))throw new SubmissionFailure('not_started','ZCode 会话尚未就绪，消息未发送，请重试。',{cause:error});
    if(typeof errorCode(error)==='number')throw error;
    throw new SubmissionFailure('uncertain','ZCode 消息投递结果待确认，请检查会话后再重试。',{cause:error});
  }
}

export class ZcodeDesktopSteer {
  constructor(private runtime:RuntimeOperation=withZcodeRuntime,private find:FindSession=findSession,
    // Status probes attach read-only: a closed desktop app must stay "no
    // runtime", never spawn the shared backend.
    private probe:RuntimeOperation=probeZcodeRuntime){}
  /**
   * Wake an unloaded native session. A workspace runtime can stay attached
   * while the session itself is not resident; every command then answers
   * -32004 and nothing ever loads it, which is what left the phone's queued
   * messages sitting behind "运行时尚在启动".
   *
   * ensureReady carries only the session id: the native side reads the owning
   * workspace from the persisted session record. Sending a workspace object
   * is rejected with -32602 "Request workspace is not owned by this CLI" even
   * for the owning path.
   */
  private wakeOnce(request:RuntimeRequest,session:ZcodeNativeSession){
    const params={sessionId:session.sessionId};
    let waking:Promise<void>|undefined;
    return ()=>waking??=(async()=>{
      try{
        try{await request('session/lifecycle/ensureReady',params);}
        catch(error){
          if(!methodMissing(error))throw error;
          await request('session/resume',params);
        }
      }catch(error){
        throw new SubmissionFailure('not_started','ZCode 会话未能恢复，消息未发送。请打开桌面端的该会话后重试。',{cause:error});
      }
    })();
  }
  private async readySnapshot(request:RuntimeRequest,session:ZcodeNativeSession,wake:()=>Promise<void>){
    try{return await readyCommand(()=>this.snapshot(request,session),sessionRecoveryTiming,wake);}
    catch(error){
      if(error instanceof SubmissionFailure)throw error;
      throw new SubmissionFailure('not_started','ZCode 无法读取会话状态，消息未发送，请重试。',{cause:error});
    }
  }
  private async session(id:string){
    const session=await this.find(id);
    return session?.thread.projectPath?session:undefined;
  }
  private async snapshot(request:(method:string,params:Record<string,unknown>)=>Promise<any>,session:ZcodeNativeSession){
    return request('session/read',{sessionId:session.sessionId,contentProfile:'index'});
  }
  private live(snapshot:any,session:ZcodeNativeSession){
    const projection=snapshot?.projection;
    return projection?.sessionId===session.sessionId&&['running','waiting','blocked'].includes(projection.status)&&projection.currentTurnId?snapshot:undefined;
  }
  /** Read-only activity probe: status checks must never wake a sleeping session. */
  private async running(request:(method:string,params:Record<string,unknown>)=>Promise<any>,session:ZcodeNativeSession){
    return this.live(await this.snapshot(request,session),session);
  }
  /** Post-admission polls are read-only: an unloaded session already holds the
   * admitted message (or will drain it when the user opens it), so polling must
   * never wake it. */
  private async runningQuiet(request:(method:string,params:Record<string,unknown>)=>Promise<any>,session:ZcodeNativeSession){
    return this.running(request,session).catch(()=>undefined);
  }
  /** Interrupting the active response pauses ZCode's native queue drain
   * ("由于你中断了当前响应，队列已暂停"). Our guides interrupt by design, so
   * restore the drain right after the guide is admitted — a paused queue is
   * what made items parked from the phone sit "待处理" unpredictably. */
  private async resumeNativeQueue(request:(method:string,params:Record<string,unknown>)=>Promise<any>,sessionId:string){
    try{await request('v4/command',{commandId:randomUUID(),clientId:'codex-mobile-control',sessionId,type:'setAutoDrain',issuedAt:Date.now(),payload:{autoDrain:true}});}catch{/* best-effort */}
  }
  /** The send button never means "wait in ZCode's native queue". Pin the
   * session's followup mode to guide: ZCode's admission fallback is
   * config.followupMode==="guide" ? "guide" : "queue", so a stale idle read
   * racing a live turn merges into the reply instead of parking as 待处理. */
  private async pinGuideFollowup(request:(method:string,params:Record<string,unknown>)=>Promise<any>,sessionId:string){
    try{await request('v4/command',{commandId:randomUUID(),clientId:'codex-mobile-control',sessionId,type:'setFollowupMode',issuedAt:Date.now(),payload:{mode:'guide'}});}catch{/* older host without the command */}
  }
  async canSteer(id:string){
    const session=await this.session(id);if(!session)return false;
    const probe=async()=>Boolean(await this.runtime(session.thread.projectPath!,request=>this.running(request,session),session.sessionId).catch(()=>false));
    if(await probe())return true;
    // A projection read between model requests can briefly miss a live turn.
    // Retrying once keeps the composer's guide path from degrading to queue.
    await delay(700);
    return probe();
  }
  /**
   * Authoritative "is a desktop prompt still active" check for queue sends and
   * pre-submit guards. The native session DB goes quiet whenever a live turn
   * stops writing rows for over two minutes (a long tool run, a waiting
   * subagent), which made the queue deliver into a running session and fail
   * with -32010 "A prompt is already running". The runtime projection cannot
   * lie about that.
   */
  async runtimeTurnActive(id:string){
    const session=await this.session(id);if(!session)return false;
    return Boolean(await this.probe(session.thread.projectPath!,request=>this.running(request,session),session.sessionId).catch(()=>false));
  }
  /**
   * Three-state variant for automatic scheduling. `runtimeTurnActive` folds a
   * failed probe into "not running", which is fine for refusing a queue send
   * but not for starting a turn nobody asked for: a dropped connection must
   * read as "cannot confirm", never as proof that the session is idle.
   *
   * `null` means no runtime serves the workspace. A closed desktop cannot be
   * running a prompt, so that is confirmation of idle; a probe that throws is
   * unknown because the turn may still be live behind the broken connection.
   */
  async runtimeTurnState(id:string):Promise<'running'|'idle'|'unknown'>{
    const session=await this.session(id);if(!session)return 'unknown';
    try{
      const live=await this.probe(session.thread.projectPath!,request=>this.running(request,session),session.sessionId);
      if(live===null)return 'idle';
      return live?'running':'idle';
    }catch{return 'unknown';}
  }
  async stop(id:string,expectedTurnId?:string){
    const session=await this.session(id);
    if(!session)throw Error('找不到 ZCode 原生会话，请刷新后重试');
    const result=await this.runtime(session.thread.projectPath!,request=>readyCommand(()=>stopZcodeSession(request,session.sessionId,expectedTurnId)),session.sessionId);
    if(!result)throw Error('ZCode 原会话后端未连接，尚未停止任务');
  }
  async sendQueuedNow(id:string,requestId:string,handlers?:{ask?:(params:any)=>Promise<Record<string,string>|null>;approve?:(params:any)=>Promise<boolean>}){
    const session=await this.session(id);
    if(!session)throw Error('找不到 ZCode 原生会话');
    const state=async()=>(await readZcodeMobileQueueInputs(session.sessionId,[requestId])).get(requestId);
    const current=await state();
    if(current==='promoted')return {delivery:'sent' as const};
    if(current!=='admitted')throw Error('这条消息已不在 ZCode 待发队列中');
    const accepted=await this.runtime(session.thread.projectPath!,request=>
      promoteQueuedZcodeGuide(request,session.sessionId,`queue_${requestId}`,`send_now_${requestId}`),
      session.sessionId,(method,params)=>this.interaction(method,params,handlers));
    if(accepted)void this.holdTurn(id,handlers);
    if(await state()==='promoted')return {delivery:'sent' as const};
    if(!accepted)throw Error('ZCode 尚未确认立即发送，请刷新会话查看原消息');
    return {delivery:'requested' as const};
  }
  private readonly holds=new Map<string,Promise<void>>();
  /**
   * Keep a runtime peer attached for the whole turn, not just for the send.
   *
   * Delivering a message used to attach, send, and disconnect. The turn then ran
   * for minutes with no gateway peer, so every native interaction it raised was
   * unroutable: ZCode waited the shared backend's full 180 seconds and the tool
   * failed with "Permission request failed". ExitPlanMode was the visible one —
   * the plan never got approved and the session stayed in plan mode — but any
   * approval or question raised after a send died the same way.
   *
   * This is deliberately best-effort: a detached hold only restores the previous
   * behaviour, and the turn keeps running regardless.
   */
  async holdTurn(id:string,handlers?:{ask?:(params:any)=>Promise<Record<string,string>|null>;approve?:(params:any)=>Promise<boolean>},
    // Injectable so tests do not have to sit through a real turn.
    timing:{startWaitMs?:number;maxMs?:number;pollMs?:number}={}):Promise<Promise<void>|undefined>{
    const session=await this.session(id);
    if(!session)return;
    const key=session.sessionId;
    const existing=this.holds.get(key);
    if(existing)return existing;
    // Defaults live on a mutable export so tests can shrink them once instead
    // of threading a timing object through every deliver() call.
    const startWaitMs=timing.startWaitMs??holdTurnDefaults.startWaitMs,
      maxMs=timing.maxMs??holdTurnDefaults.maxMs,pollMs=timing.pollMs??holdTurnDefaults.pollMs;
    const reverse=handlers?.ask||handlers?.approve?async(method:string,params:any)=>this.interaction(method,params,handlers):undefined;
    let work:Promise<void>;
    work=(async()=>{
      try{
        await this.runtime(session.thread.projectPath!,async request=>{
          // Admission is asynchronous: a fresh startNow reads idle for a moment
          // before the turn appears. Wait for it to begin, then for it to end.
          const startDeadline=Date.now()+startWaitMs;
          let started=false;
          while(Date.now()<startDeadline){
            if(this.live(await this.snapshot(request,session),session)){started=true;break;}
            await delay(Math.min(pollMs,700));
          }
          if(!started)return;
          const endDeadline=Date.now()+maxMs;
          while(Date.now()<endDeadline){
            await delay(pollMs);
            try{if(!this.live(await this.snapshot(request,session),session))return;}
            catch{return;}
          }
        },session.sessionId,reverse);
      }catch{/* the turn is unaffected; only the interaction channel is lost */}
    })().finally(()=>{if(this.holds.get(key)===work)this.holds.delete(key);});
    this.holds.set(key,work);
    return work;
  }
  /**
   * Queue delivery through the desktop runtime instead of spawning a CLI child
   * into the session. The child path raced the session's own turns and died
   * with -32010 "A prompt is already running" whenever the DB heuristic
   * misread a quiet stretch of a live turn; the runtime's admission decides
   * the truth itself — a text received while a turn runs is queued natively
   * and auto-drained when the turn ends, an idle session starts immediately.
   * Whatever the projection said a moment ago no longer matters, and the same
   * command id makes every retry deduplicate inside ZCode.
   *
   * Returns undefined when no runtime serves this session: a closed desktop
   * app cannot be running a prompt, so spawning a child is then safe.
   */
  async deliver(id:string,text:string,images:ImageAttachment[]=[],files:FileAttachment[]=[],requestId?:string,model?:string,effort?:string,
    // Native interactions of the turns this delivery owns. Submitting through
    // the runtime makes the gateway the session's owner in the shared backend,
    // so ZCode routes requestUserInput/requestPermission here — without a
    // handler the phone's question card never appeared and the native call
    // timed out after three minutes.
    handlers?:{ask?:(params:any)=>Promise<Record<string,string>|null>;approve?:(params:any)=>Promise<boolean>}):Promise<{delivery:'startNow'|'queue'|'guide'}|undefined>{
    const session=await this.session(id);
    if(!session)return undefined;
    const [resolvedFiles,resolvedImages]=await Promise.all([resolveFiles(files),resolveImageFiles(images)]);
    const prompt=text+filePrompt(resolvedFiles);
    if(!prompt.trim()&&!resolvedImages.length)throw Error('消息不能为空');
    const commandId=requestId||randomUUID();
    // The pick rides the message as modelSelection. Never session/setModel
    // while a turn may be running: that cancels the in-flight model request
    // ("Model request was cancelled.") and the live reply disappears.
    const selection=zcodeMessageSelection(model,effort);
    const send=(request:RuntimeRequest,requestedDelivery:'guide'|'queue'|'startNow',id=commandId)=>request('v4/command',{commandId:id,clientId:'codex-mobile-control',sessionId:session.sessionId,type:'sendText',issuedAt:Date.now(),payload:{text:prompt,requestedDelivery,inputOrigin:'mobile',...('selection' in selection?{modelSelection:selection.selection}:{}),...(resolvedImages.length?{attachments:resolvedImages.map(image=>({ref:image.absolutePath,mime:image.mime,fileName:image.name,bytes:image.size}))}:{})}});
    const delivered=await this.runtime(session.thread.projectPath!,async request=>{
      const wake=this.wakeOnce(request,session);
      let current:any;
      const readTurn=async()=>{
        current=await this.readySnapshot(request,session,wake);
        return this.live(current,session);
      };
      let before=await readTurn();
      if(!before){
        // Idle-only: persist the composer pick before starting the send, so a
        // setModel cannot cancel a prompt that has already begun. Reuse the
        // snapshot that established idleness instead of reading it twice.
        try{await applyZcodeSelectionIdle(request,session.sessionId,current?.settings?.model?.current,model,effort);}catch{/* per-message selection already applied */}
      }
      const result=await sendWhenReady(()=>send(request,before?'guide':'startNow'),async()=>{
        await wake();
        before=await readTurn();
      });
      let delivery=await zcodeGuideDelivery(request,session.sessionId,commandId,result,before?.runtime?.eventSeq);
      if(before){
        // ZCode parks a guide between steps and drains it into the live turn
        // moments later. Wait for that drain so the receipt reports the real
        // merge instead of an intermediate queue admission.
        for(let attempt=0;attempt<8&&delivery==='queue';attempt++){
          await delay(500);
          if(!await this.runningQuiet(request,session))break;
          try{delivery=await zcodeGuideDelivery(request,session.sessionId,commandId,result,before.runtime?.eventSeq);}catch{break;}
        }
        // The guide interrupted the active response to merge; ZCode answered
        // that interrupt by pausing its native queue drain. Undo the pause so
        // desktop-typed items keep flowing.
        if(delivery!=='queue')await this.resumeNativeQueue(request,session.sessionId);
        return delivery;
      }
      // Idle session: keep the per-message selection from being overwritten by
      // a later native default; no session mutation after the send starts.
      await this.pinGuideFollowup(request,session.sessionId);
      // An idle session must not sit on a queued item with no driver: promote
      // it natively (sendQueuedNow), or hand it back to the caller's child path.
      if(delivery!=='queue')return delivery;
      // A stale or still-waking projection read can report idle while a turn is
      // actually running server-side; ZCode then parks the startNow in its
      // native queue. The send button on a live conversation means merge, so
      // pull the parked item back and resend it as a guide. Only a genuinely
      // idle session promotes the parked item now.
      if(await this.runningQuiet(request,session)){
        if(await deleteQueuedZcodeGuide(request,session.sessionId,`queue_${commandId}`)){
          const guideId=randomUUID();
          const guide=await sendWhenReady(()=>send(request,'guide',guideId),wake);
          const admitted=await zcodeGuideDelivery(request,session.sessionId,guideId,guide);
          if(admitted!=='queue')await this.resumeNativeQueue(request,session.sessionId);
          return admitted;
        }
        return 'queue';
      }
      if(await promoteQueuedZcodeGuide(request,session.sessionId,`queue_${commandId}`))return 'startNow';
      // Promotion rejected (turn ended first, or an older host). A successful
      // delete proves the item was ours to resubmit; a failed one means it
      // already drained natively or the runtime went cold mid-promotion. Either
      // way the text is in ZCode's hands — handing it back would submit twice.
      if(await deleteQueuedZcodeGuide(request,session.sessionId,`queue_${commandId}`))return undefined;
      return 'queue';
    },session.sessionId,
    // A cold session requests runtime preferences before it can be loaded,
    // including on a send that has no interactive approval handlers.
    (method,params)=>this.interaction(method,params,handlers));
    if(!delivered)return undefined;
    // Keep the interaction channel open for the rest of the turn. Without this
    // the send completed and the peer went away, so an approval raised seconds
    // later (ExitPlanMode among them) had nobody to answer it and ZCode failed
    // the tool: the plan was never approved and the session stayed in plan mode.
    void this.holdTurn(id,handlers);
    return {delivery:delivered};
  }
  /** Native reverse interactions for a desktop-owned turn. Public so the
   * protocol answers can be asserted directly instead of through a socket. */
  async interaction(method:string,params:any,handlers?:{ask?:(params:any)=>Promise<Record<string,string>|null>;approve?:(params:any)=>Promise<boolean>}){
    if(method==='interaction/requestUserInput'){
      const questions=params?.questions||[{question:params?.prompt||'请输入回答',header:'提问',options:[]}];
      const answers=await handlers?.ask?.({questions});
      return answers?{action:'accept',content:{answers}}:{action:'cancel'};
    }
    if(method==='interaction/requestPermission'){
      // ZCode's permission response is an optionId selection, but the response
      // schema it accepts is the decision form below; matching an option is what
      // turns "allow" into a real grant inside the runtime.
      const approval=params?.toolName==='ExitPlanMode'
        ?{toolCall:{title:'批准计划并开始执行',rawInput:{plan:params?.input?.plan||''},toolCallId:params?.toolCallId||params?.requestId},requestId:params?.requestId}
        :{toolCall:{title:params?.toolName||'执行工具',rawInput:params?.input||{},toolCallId:params?.toolCallId||params?.requestId},requestId:params?.requestId};
      const allowed=await handlers?.approve?.(approval);
      return {decision:allowed?'allow':'deny'};
    }
    if(method==='session/requestRuntimePreferences')
      return {nativeSearchEnhancementsEnabled:true,askUserQuestionAutoResolutionEnabled:false};
    if(method==='subagents/readRuntimeConfig')return {kind:'built-in-fallback'};
    // An unhandled interaction must not take down the turn with a protocol
    // error. Answering with an explicit refusal lets ZCode report a normal
    // tool failure the phone can show, and keeps the connection usable for the
    // approvals and questions that follow.
    console.warn('ZCode 交互未接入，已拒绝:',method);
    return {action:'cancel'};
  }
  async steer(id:string,text:string,images:ImageAttachment[]=[],files:FileAttachment[]=[],requestId?:string,model?:string,effort?:string,options?:{noPreempt?:boolean}){
    const session=await this.session(id);
    if(!session)throw Error('找不到 ZCode 会话，消息仍保留在队列中');
    const [resolvedFiles,resolvedImages]=await Promise.all([resolveFiles(files),resolveImageFiles(images)]);
    const prompt=text+filePrompt(resolvedFiles);
    if(!prompt.trim()&&!resolvedImages.length)throw Error('引导消息不能为空');
    const sent=await this.runtime(session.thread.projectPath!,async request=>{
      const wake=this.wakeOnce(request,session);
      const readTurn=async()=>this.live(await this.readySnapshot(request,session,wake),session);
      let before=await readTurn();
      if(!before){
        // A projection read between model requests or during a re-attach can
        // briefly miss a live turn. Retrying once before declaring the turn
        // ended keeps a false miss from pushing the guide to a separate turn.
        await delay(700);
        before=await this.runningQuiet(request,session);
        if(!before)throw new ZcodeTurnEnded();
      }
      // A guide carries the composer's pick as modelSelection (per-message).
      // Applying session/setModel here cancelled the in-flight model request
      // and killed the turn the guide was meant to merge into.
      const selection=zcodeMessageSelection(model,effort);
      const commandId=requestId||randomUUID();
      const result=await sendWhenReady(
        ()=>request('v4/command',{commandId,clientId:'codex-mobile-control',sessionId:session.sessionId,type:'sendText',issuedAt:Date.now(),payload:{text:prompt,requestedDelivery:'guide',inputOrigin:'mobile',...('selection' in selection?{modelSelection:selection.selection}:{}),...(resolvedImages.length?{attachments:resolvedImages.map(image=>({ref:image.absolutePath,mime:image.mime,fileName:image.name,bytes:image.size}))}:{})}}),
        async()=>{
          await wake();
          before=await readTurn();
          if(!before)throw new ZcodeTurnEnded();
        });
      let delivery=await zcodeGuideDelivery(request,session.sessionId,commandId,result,before.runtime?.eventSeq);
      // Peer guidance must never preempt the target's own turn: stop at the
      // native queue instead of waiting for a drain that may never come.
      if(delivery==='queue'&&options?.noPreempt)return 'queue';
      // ZCode parked the guide in its native queue. Its auto-drain injects
      // parked items into the live turn within moments — a true merge. Give it
      // that moment before the preempting promotion: the tap means "并入回复".
      if(delivery==='queue'){
        for(let attempt=0;attempt<8&&delivery==='queue';attempt++){
          await delay(500);
          try{delivery=await zcodeGuideDelivery(request,session.sessionId,commandId,result,before.runtime?.eventSeq);}catch{break;}
        }
      }
      if(delivery!=='queue'){await this.resumeNativeQueue(request,session.sessionId);return 'guide';}
      // Still parked: sendQueuedNow is ZCode's native "run this now". It
      // preempts the active turn and promotes exactly this item while keeping
      // queue auto-drain alive, so the guide lands immediately. A bare
      // session/stop would strand it — ZCode pauses auto-drain on a cancelled
      // turn — so stopping is only part of the last-resort path below.
      if(await promoteQueuedZcodeGuide(request,session.sessionId,`queue_${commandId}`)){
        if(await promotedTurnActive(request,session.sessionId,before.projection?.currentTurnId))return 'resume';
        throw new SubmissionFailure('uncertain','ZCode 已接收引导并尝试立即执行，结果待确认，请检查会话后再重试');
      }
      // Promotion rejected (the turn ended first, or an older host without
      // sendQueuedNow). The item would sit in ZCode's queue with no driver —
      // remove it and let the caller resubmit the text as its own next turn.
      // A missed delete means it already drained on its own.
      if(await deleteQueuedZcodeGuide(request,session.sessionId,`queue_${commandId}`)){
        try{await stopZcodeSession(request,session.sessionId,before.projection?.currentTurnId);}catch{}
        throw new ZcodeTurnEnded();
      }
      return 'queue';
    },session.sessionId,(method,params)=>this.interaction(method,params));
    if(!sent)throw Error('ZCode 共享后端不可用，消息仍保留在队列中');
    return {delivery:sent};
  }
}
export const zcodeDesktopSteer=new ZcodeDesktopSteer();
