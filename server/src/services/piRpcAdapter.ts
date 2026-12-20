import {PassThrough} from 'node:stream';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {parentPort,workerData} from 'node:worker_threads';
import {acquirePiRpc,piCatalogModule,type PiRpcWorkspace} from './piRpc.js';
import {piEcnuEnvironment} from './piEcnu.js';

// Pi user sessions: native RPC through Pi's own RpcClient, mapped onto the same
// JSONL output contract harnessAcp exposes to agentSessions. Web and Android
// therefore see the same unified events as every other harness, while Pi gains
// the capabilities pi-acp 0.0.34 could not provide: real queue/steer/retract,
// tool lifecycles, thinking deltas, compaction and retry events, bash
// streaming, and extension dialogs that are never auto-answered.

interface Options{
  cwd:string;
  session?:string;
  model?:string;
  effort?:string;
  mode?:string;
  permission?:string;
  content:any[];
  approve:(params:any)=>Promise<boolean>;
  ask?:(params:any)=>Promise<Record<string,string>|null>;
  controlCommand?:'compact';
  /**
   * Huddle wake: the prompt sent to Pi is only `/cmc-huddle <claim>` — never
   * message body text. Dispatch counts as written only when Pi's native
   * custom message_start (customType 'cmc-huddle', details.claim equal to
   * this claim) arrives; the extension command's `handled` disposition alone
   * never finishes the turn, which ends only at the real agent_settled.
   */
  huddleWake?:{claim:string;timeoutMs?:number};
  /**
   * Gateway-verified child session id when this Pi session runs a local
   * CrossHarness child task. Absent for a user's own Pi thread.
   */
  peer?:{childId:string;proof?:string;askParent?:boolean};
  workspace?:PiRpcWorkspace;
  /** Local Pi read-only subagent: forwarded to the pool (separate session). */
  readOnly?:boolean;
  /** Real delegated/workflow child work: eligible for the pool progress reserve. */
  progress?:boolean;
  /** Test seam. */
  acquire?:typeof acquirePiRpc;
}

export function piRpc(options:Options){
  // PassThrough retains unread data across end(). Replaying buffered lines
  // on a late subscription would write after end on a pre-dispatch stop.
  const stdout=new PassThrough(),stderr=new PassThrough();
  const emit=(record:any)=>{if(!stdout.writableEnded)stdout.write(JSON.stringify(record)+'\n');};
  const closeStreams=()=>{stdout.end();stderr.end();};
  // Every terminal path must give the pool lease back: the listener this turn
  // added is detached (so a pooled connection is not kept "in use" forever by a
  // turn that already ended) and the turn hold is dropped. close() detaches
  // only — the pooled process stays for the conversation's next turn.
  let leaseReleased=false;
  const releaseLease=()=>{
    if(leaseReleased||!handles)return;
    leaseReleased=true;
    handles.endTurn?.();
    void handles.close?.().catch(()=>undefined);
  };
  const acquire=options.acquire??acquirePiRpc;
  const abort=new AbortController();
  let settled=false,stopping=false,actualModel:string|undefined;
  let pendingGuidance=0,finishPending=false;
  let compactStarted=false;
  // The current compaction's identity. Every compaction_start mints a new one
  // so two compactions never fold into a single card.
  let compactId:string|undefined;
  let completeCompact:((result:{error?:string})=>void)|undefined;
  const settledWaiters:(()=>void)[]=[];
  let dispatchPhase:'written'|'not_started'|'uncertain'='not_started',dispatchError:unknown;
  let resolveDispatch!:(value:{phase:'written'|'not_started'|'uncertain';error?:unknown;session?:string;actualModel?:string})=>void;
  const promptDispatch=new Promise<{phase:'written'|'not_started'|'uncertain';error?:unknown;session?:string;actualModel?:string}>(resolve=>{resolveDispatch=resolve;});
  let dispatchResolved=false;
  const settleDispatch=()=>{if(dispatchResolved)return;dispatchResolved=true;resolveDispatch({phase:dispatchPhase,error:dispatchError,session:handles?.sessionId,actualModel});};
  // AgentSessions waits for both dispatch and child completion on a failed
  // start. A cancelled acquire may never return; a late lease is released by
  // the stopping/settled check immediately after acquire.
  let promptSent=false;
  let endEarly!:(value:{exitCode:number})=>void;
  const earlyEnd=new Promise<{exitCode:number}>(resolve=>{endEarly=resolve;});
  const finishAbandonedDispatch=(error:Error,exitCode:number)=>{
    if(dispatchResolved)return;
    if(promptSent)dispatchPhase='uncertain';
    dispatchError=error;
    settleDispatch();
    endEarly({exitCode});
  };
  // Huddle-wake confirmation state. The matching custom message arrives
  // asynchronously after the extension command returns `handled`, so the
  // prompt path waits on these instead of treating the RPC response as done.
  let huddleMatched=false,huddleSettledEarly=false,huddleFailure:string|undefined;
  const huddleWaiters:(()=>void)[]=[];
  const notifyHuddle=()=>{for(const wake of huddleWaiters.splice(0))wake();};

  let handles:any;
  let messageId='reply';
  const tools=new Map<string,{name?:string;args?:any}>();
  // Per-tool text already forwarded. Pi sends the cumulative partialResult, so
  // only the new tail may go out; the gateway appends tool.output and would
  // otherwise duplicate every prefix.
  const toolOutputSeen=new Map<string,string>();
  const toolProgress=(id:string,partial:any)=>{
    const full=resultText(partial);
    if(!full)return '';
    const previous=toolOutputSeen.get(id)||'';
    toolOutputSeen.set(id,full);
    if(full.startsWith(previous))return full.slice(previous.length);
    // A shrinking result means the tool restarted its buffer: send the whole
    // new text and remember it as the new base.
    return full;
  };
  // Pi reports usage on every message_update. Keeping the newest one lets the
  // terminal record carry a real context window and context size; the earlier
  // version wrote them as top-level fields the gateway never reads, so Pi had
  // no token or context display at all.
  let latestUsage:any;
  // A turn can end with every attempt rejected upstream (a model that the
  // catalog lists but the endpoint refuses: "400 Model is unavailable"). Pi
  // still reports agent_settled, so without this the turn looked successful and
  // the UI showed an empty reply with no reason. The last stopReason=error
  // message carries the endpoint's own text.
  let turnFailure:string|undefined;
  // The terminal record is emitted before stdout closes. getSessionStats is the
  // only source of the context WINDOW for Pi (its streaming usage carries tokens
  // but not the window), so the settle path awaits one cheap call.
  const finishTurn=async()=>{
    if(settled)return;
    if(pendingGuidance){finishPending=true;return;}
    finishPending=false;
    settled=true;
    let stats:any;
    try{stats=await handles?.client?.getSessionStats?.();}catch{}
    const window=stats?.contextUsage?.contextWindow;
    const contextTokens=Number.isFinite(stats?.contextUsage?.tokens)?stats.contextUsage.tokens:latestUsage?.context_used;
    const totals=stats?.tokens;
    // getSessionStats().tokens are whole-session totals: adding them per turn
    // would count the same history again on every turn. Mark them cumulative so
    // the gateway replaces its snapshot instead of accumulating. total_tokens
    // stays the latest request's own size (the live context), never the session
    // sum, because that field means "最近一次请求" to the phone.
    const usage=latestUsage||totals||Number.isFinite(window)
      ?{
        ...(latestUsage??{}),
        ...(totals?{
          input_tokens:totals.input,output_tokens:totals.output,
          cache_read_input_tokens:totals.cacheRead,cache_creation_input_tokens:totals.cacheWrite,
          ...(Number.isFinite(totals.input)||Number.isFinite(totals.output)||Number.isFinite(totals.cacheRead)?{cumulative:true}:{}),
        }:{}),
        ...(Number.isFinite(window)?{context_window:window}:{}),
        ...(Number.isFinite(contextTokens)?{context_used:contextTokens}:{}),
      }
      :undefined;
    emit(turnFailure
      ?{type:'result',is_error:true,result:turnFailure,...(usage?{usage}:{})}
      :{type:'result',is_error:false,result:'',...(usage?{usage}:{})});
    for(const release of settledWaiters.splice(0))release();
    notifyHuddle();
    // The turn is over, so the caller's reader ends here — not when the prompt
    // response arrived, which is far earlier.
    closeStreams();
    releaseLease();
  };

  const onEvent=(event:any)=>{
    if(event?.type==='pi_process_exit'){
      if(settled)return;
      const detail='Pi 进程已退出，当前轮次未能正常完成';
      finishAbandonedDispatch(Error(detail),1);
      settled=true;
      stderr.write(detail);
      emit({type:'result',is_error:true,result:detail});
      for(const release of settledWaiters.splice(0))release();
      notifyHuddle();
      closeStreams();
      releaseLease();
      return;
    }
    if(settled)return;
    const type=event?.type;
    switch(type){
      case 'agent_start':
        finishPending=false;
        emit({type:'system',subtype:'agent_start'});return;
      case 'agent_settled':
        // A huddle wake that settles before its matching custom message can
        // never produce one later (events are ordered): record the bounded
        // failure instead of finishing the turn as a success.
        if(options.huddleWake&&!huddleMatched){huddleSettledEarly=true;huddleFailure??='Huddle 唤醒在扩展消息送达前已结束';notifyHuddle();return;}
        // Only this means Pi has no further automatic work. agent_end still
        // allows retries, compaction recovery, steering and follow-ups.
        void finishTurn();return;
      case 'message_start':
        if(event.message?.role==='assistant')messageId=event.message?.id||'reply';
        if(options.huddleWake&&!huddleMatched&&event.message?.role==='custom'&&event.message?.customType==='cmc-huddle'&&event.message?.details?.claim===options.huddleWake.claim){
          huddleMatched=true;dispatchPhase='written';settleDispatch();notifyHuddle();
        }
        return;
      case 'message_update':{
        const update=event.assistantMessageEvent;if(!update)return;
        // Usage rides on every update in Pi's JSON protocol (input, output,
        // cacheRead/Write, totalTokens). Map it to the Anthropic-shaped usage
        // agentSessions already understands so token and context displays work.
        if(event.usage){
          const usage=event.usage;
          const metric=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:0;
          const input=metric(usage.input),output=metric(usage.output);
          latestUsage={
            input_tokens:input,output_tokens:output,
            cache_read_input_tokens:metric(usage.cacheRead),
            cache_creation_input_tokens:metric(usage.cacheWrite),
            ...(Number.isFinite(usage.reasoning)?{thinking_tokens:metric(usage.reasoning)}:{}),
            total_tokens:Number.isFinite(usage.totalTokens)?metric(usage.totalTokens):input+output,
            // Pi's totalTokens is the live context size (prompt + reply), which
            // is what the gateway renders as context used. It is not the same as
            // input_tokens, so report it explicitly.
            context_used:Number.isFinite(usage.totalTokens)?metric(usage.totalTokens):input+output,
          };
        }
        if(update.type==='text_delta'&&typeof update.delta==='string')
          emit({type:'assistant',message:{id:messageId,content:[{type:'text',text:update.delta}]}});
        else if(update.type==='thinking_delta'&&typeof update.delta==='string')
          // contentIndex is the block identity: token deltas of one thinking
          // block keep one id and splice seamlessly, while the next block
          // (a new summary part) gets its own id instead of gluing onto the
          // previous block's closing **.
          emit({type:'assistant',message:{id:messageId+':thinking'+(Number.isInteger(update.contentIndex)&&update.contentIndex>=0?':'+update.contentIndex:''),content:[{type:'thinking',thinking:update.delta}]}});
        return;
      }
      case 'turn_end':{
        // An errored turn carries the endpoint's own message. Remember the last
        // one so finishTurn can report it instead of a silent empty success.
        const message=event.message;
        if(message?.role==='assistant'&&message.stopReason==='error'){
          const detail=typeof message.errorMessage==='string'&&message.errorMessage.trim()
            ?message.errorMessage.trim()
            :'模型没有返回内容';
          turnFailure=detail;
        }
        return;
      }
      case 'tool_execution_start':
        tools.set(String(event.toolCallId||''),{name:event.toolName,args:event.args});
        emit({type:'assistant',message:{content:[{type:'tool_use',id:String(event.toolCallId||''),name:event.toolName||'工具',input:event.args??{}}]}});
        return;
      case 'tool_execution_update':{
        // Pi's partialResult is cumulative, not a delta. Forwarding it verbatim
        // made the gateway append the whole output again on every tick, so a
        // 700-line reply arrived as thousands of overlapping lines.
        const text=toolProgress(String(event.toolCallId||''),event.partialResult);
        if(text)emit({type:'tool_output',id:String(event.toolCallId||''),text});
        return;
      }
      case 'tool_execution_end':{
        const id=String(event.toolCallId||'');
        const final=toolFinalResult(event.result);
        emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:final.text,is_error:event.isError===true,
          // Structured details and images stay separate from the prose so a
          // consumer can render them without parsing text and without shipping
          // base64 through every history page.
          ...(final.details!==undefined?{details:final.details}:{}),
          ...(final.images.length?{images:final.images}:{}),
          ...(Number.isFinite(event.durationMs)?{durationMs:event.durationMs}:{})}]}});
        toolOutputSeen.delete(id);
        return;
      }
      case 'queue_update':
        emit({type:'queue.updated',steering:[...(event.steering??[])],followUp:[...(event.followUp??[])]});
        return;
      case 'compaction_start':
        compactStarted=true;
        // Each compaction gets its own identity: a fixed id merged every later
        // compaction into the first card, so a second run looked like the first
        // one restarting.
        compactId='pi-compaction-'+randomUUID();
        emit({type:'user',message:{content:[{type:'tool_use',id:compactId,name:'压缩上下文',input:{reason:event.reason}}]}});
        return;
      case 'compaction_end':{
        const id=compactId||'pi-compaction-'+randomUUID();
        emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,
          content:event.aborted?'压缩已取消':event.errorMessage?`压缩失败：${event.errorMessage}`:(event.result?.summary||'上下文已压缩'),
          is_error:Boolean(event.errorMessage)}]}});
        compactId=undefined;
        completeCompact?.({error:event.errorMessage||(event.aborted?'压缩已取消':undefined)});
        return;
      }
      case 'auto_retry_start':
        emit({type:'system',subtype:'api_retry',attempt:event.attempt,maxAttempts:event.maxAttempts,delayMs:event.delayMs,
          message:`模型请求失败，${Math.max(1,Math.round((event.delayMs??0)/1000))} 秒后自动重试（第 ${event.attempt}/${event.maxAttempts} 次）：${event.errorMessage??''}`.trim()});
        return;
      case 'auto_retry_end':
        if(event.success===false)emit({type:'system',subtype:'api_retry_failed',attempt:event.attempt,message:`自动重试 ${event.attempt} 次后仍失败：${event.finalError??'未知错误'}`});
        return;
      case 'thinking_level_changed':
        emit({type:'system',thinking_level:event.level});return;
      case 'session_info_changed':
        if(typeof event.name==='string')emit({type:'system',session_title:event.name});
        return;
      case 'extension_error':
        if(options.huddleWake&&!huddleMatched){huddleFailure??=`Huddle 扩展命令执行失败：${String(event.error??'未知错误')}`;notifyHuddle();}
        emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:'pi-extension',content:`扩展错误（${event.event}）：${event.error}`,is_error:true}]}});
        return;
      case 'bash_execution_update':
        if(typeof event.delta==='string')emit({type:'tool_output',id:'pi-bash',text:event.delta});
        return;
      case 'extension_ui_request':
        // Answered asynchronously through the same client; the question itself
        // is surfaced to the user, never auto-answered. Fire-and-forget kinds
        // (notify/setStatus/setWidget/setTitle/set_editor_text) carry no reply.
        void answerExtensionUi(handles?.client,event,options,emit);
        return;
      default:
        return;
    }
  };

  const work=(async()=>{
    try{
      const env=await piEcnuEnvironment();
      if(stopping||settled)return {exitCode:0};
      const separator=options.model&&options.model!=='default'?options.model.indexOf('/'):-1;
      handles=await acquire({
        cwd:options.cwd,
        session:options.session,
        ...(separator>0?{provider:options.model!.slice(0,separator),model:options.model!.slice(separator+1)}:options.model&&options.model!=='default'?{model:options.model}:{}),
        env,
        ...(options.peer?{peer:options.peer}:{}),
        ...(options.workspace?{workspace:options.workspace}:{}),
        ...(options.readOnly?{readOnly:true}:{}),
        ...(options.progress?{progress:true}:{}),
        signal:abort.signal,
        onEvent,
      });
      if(stopping||settled){releaseLease();return {exitCode:0};}
      // From here until settle this connection is this turn's, so the pool must
      // not evict or reap it even if no event arrives for a long time.
      handles.beginTurn?.();
      actualModel=options.model;
      // A pooled process keeps whatever model it was spawned with, so choosing
      // another model in the picker changed nothing on an existing conversation:
      // every turn kept answering with the first provider. Re-point it explicitly
      // and report what Pi actually selected.
      if(separator>0){
        const provider=options.model!.slice(0,separator),modelId=options.model!.slice(separator+1);
        const applied=await handles.client.setModel(provider,modelId);
        if(stopping||settled){releaseLease();return {exitCode:0};}
        // meta.actualModel holds the bare model id everywhere else in the
        // gateway, so strip the provider back off before reporting it.
        if(applied?.id)actualModel=String(applied.id);
      }
      if(options.effort){
        await handles.client.setThinkingLevel(options.effort);
        if(stopping||settled){releaseLease();return {exitCode:0};}
        // Pi accepts the command even when it clamps an unsupported level. Read
        // the applied value before submitting any work under another strength.
        const state=await handles.client.getState();
        if(stopping||settled){releaseLease();return {exitCode:0};}
        if(state.thinkingLevel!==options.effort)throw Error(`Pi 实际思考强度为 ${state.thinkingLevel??'未知'}，与所选 ${options.effort} 不一致，请刷新模型目录后重选`);
      }
      if(options.controlCommand==='compact'){
        dispatchPhase='written';settleDispatch();
        const completed=new Promise<{error?:string}>(resolve=>{completeCompact=resolve;});
        const child=handles.client.process;
        const onExit=()=>completeCompact?.({error:'Pi 进程在压缩完成前退出'});
        child?.once('exit',onExit);
        try{
          // RpcClient times out every command after 30s, while a valid summary
          // can take longer. compaction_end is the native completion receipt;
          // do not mistake the RPC deadline for cancellation of that work.
          void handles.client.compact().then(()=>completeCompact?.({}), (error:Error)=>{
            if(compactStarted&&error.message.startsWith('Timeout waiting for response to compact.'))return;
            completeCompact?.({error:error.message});
          });
          const result=await completed;
          if(stopping||settled){releaseLease();return {exitCode:0};}
          if(result.error)throw Error(result.error);
        }finally{child?.removeListener('exit',onExit);completeCompact=undefined;}
        await finishTurn();
        return {exitCode:0};
      }
      if(options.huddleWake){
        const claim=options.huddleWake.claim;
        if(!/^native:[a-f0-9-]{36}$/.test(claim))throw Error('Huddle 唤醒 claim 无效');
        // Confirm the extension command exists before sending anything: a
        // missing command must fail bounded here, never degrade into the
        // claim being delivered to the model as ordinary prompt text.
        let commands:any;
        try{commands=await handles.client.getCommands?.();}catch(error){throw Error(`Pi 扩展命令列表不可用，Huddle 唤醒未发送：${String((error as Error)?.message||error)}`);}
        if(!Array.isArray(commands)||!commands.some((command:any)=>command?.name==='cmc-huddle'&&command?.source==='extension'))
          throw Error('Pi 未提供 cmc-huddle 扩展命令，Huddle 唤醒未发送');
        // The extension handler runs pi.sendMessage(triggerTurn) without
        // awaiting the run, so the RPC response (`handled`) precedes the
        // native custom message_start. Written is confirmed only by that
        // matching message; handled alone must not finish the turn.
        if(stopping||settled){releaseLease();return {exitCode:0};}
        promptSent=true;
        await handles.client.prompt(`/cmc-huddle ${claim}`);
        if(stopping||settled){releaseLease();return {exitCode:0};}
        const timeoutMs=options.huddleWake.timeoutMs!==undefined&&Number.isFinite(options.huddleWake.timeoutMs)&&options.huddleWake.timeoutMs>0?options.huddleWake.timeoutMs:30_000;
        const startedAt=Date.now();
        while(!huddleMatched&&!huddleFailure&&!settled&&!stopping){
          const remaining=timeoutMs-(Date.now()-startedAt);
          if(remaining<=0)break;
          // Ref'd on purpose: this bound is what ends a silent refusal, and
          // it is cleared the moment any huddle event wakes the wait.
          await new Promise<void>(resolve=>{
            const timer=setTimeout(()=>resolve(),remaining);
            huddleWaiters.push(()=>{clearTimeout(timer);resolve();});
          });
        }
        if(!huddleMatched)throw Error(huddleFailure??'Huddle 扩展命令已被拒绝，未收到匹配的扩展消息');
        dispatchPhase='written';settleDispatch();
        if(huddleSettledEarly&&!settled){await finishTurn();return {exitCode:0};}
        if(settled)return {exitCode:0};
        await new Promise<void>(resolve=>{
          const deadline=setTimeout(()=>resolve(),6*60*60*1000);
          deadline.unref?.();
          settledWaiters.push(()=>{clearTimeout(deadline);resolve();});
        });
        return {exitCode:0};
      }
      const text=(options.content||[]).filter((part:any)=>part?.type==='text').map((part:any)=>part.text).join('\n');
      const images=(options.content||[]).filter((part:any)=>part?.type==='image').map((part:any)=>({type:'image',data:part.source?.data,mimeType:part.source?.media_type}));
      const prompt=options.workspace?.localWritablePaths?`仅使用 workspace_read、workspace_list、workspace_edit 和 workspace_write 在授权路径内工作。命令执行由父会话负责。\n\n${text}`:options.workspace?`Remote workspace task:\n\n${text}`:text;
      promptSent=true;
      const disposition=await handles.client.prompt(prompt,images.length?images:undefined,options.mode==='steer'?'steer':undefined);
      if(stopping){releaseLease();return {exitCode:0};}
      // The prompt response means the input was accepted even if a fast turn
      // already settled while that response was resolving.
      dispatchPhase='written';settleDispatch();
      if(settled)return {exitCode:0};
      // "handled" means an extension consumed the prompt and no run started.
      if(disposition==='handled'){await finishTurn();return {exitCode:0};}
      // The prompt response only means accepted. Waiting for agent_settled is
      // what makes this call a turn: returning at the response closed the stream
      // before a single delta arrived.
      await new Promise<void>(resolve=>{
        const deadline=setTimeout(()=>resolve(),6*60*60*1000);
        // A settled turn normally clears this. Keeping it ref'd would hold an
        // otherwise idle process open for six hours after a test or a lost
        // settle; unref keeps the safety net without pinning the event loop.
        deadline.unref?.();
        settledWaiters.push(()=>{clearTimeout(deadline);resolve();});
      });
      return {exitCode:0};
    }catch(error){
      if(stopping){settleDispatch();releaseLease();return {exitCode:0};}
      if(dispatchPhase!=='written'&&!dispatchError)dispatchError=error;
      settleDispatch();
      const detail=String((error as Error).message);
      if(!settled){
        settled=true;
        stderr.write(detail);emit({type:'result',is_error:true,result:detail});
        for(const release of settledWaiters.splice(0))release();
        notifyHuddle();
        closeStreams();
        releaseLease();
      }
      return {exitCode:1};
    }finally{
      settleDispatch();
      // stdout stays open: events keep streaming until agent_settled, and the
      // pooled process outlives this call. Closing here dropped the whole reply
      // (ERR_STREAM_WRITE_AFTER_END) because the prompt response arrives long
      // before the turn does.
    }
  })();

  const done=Promise.race([work,earlyEnd]);
  const interrupt=async()=>{
    stopping=true;
    abort.abort();
    // Keep consuming events during abort: Pi emits agent_settled right after it
    // honours abort(), and that is the record the reader needs to see the turn
    // end. The old `stopped=true` guard dropped every event after Stop, so the
    // thread stayed marked running.
    try{
      if(handles?.client){
        // Documented Esc sequence: retract queued text, then abort.
        await handles.client.clearQueue().catch(()=>undefined);
        await handles.client.abort().catch(()=>undefined);
      }
    }finally{
      finishAbandonedDispatch(Error('Pi 派发已停止'),0);
      // abort() resolves before agent_settled arrives. Emit the terminal record
      // now so Stop always ends the turn, even if the process is slow to settle.
      if(!settled){
        settled=true;
        emit({type:'result',is_error:false,result:'',stop_reason:'aborted'});
        for(const release of settledWaiters.splice(0))release();
        closeStreams();
        releaseLease();
      }
      notifyHuddle();
      completeCompact?.({error:'压缩已取消'});
    }
  };

  const steer=async(text:string,images:{type:'image';data:string;mimeType:string}[]=[])=>{
    const dispatch=await promptDispatch;
    if(dispatch.phase!=='written'||settled||stopping||options.controlCommand)throw Error('当前 Pi 轮次不可引导，消息仍保留在队列中');
    if(!text.trim()&&!images.length)throw Error('引导消息不能为空');
    pendingGuidance++;
    try{
      // Native prompt's steering mode atomically queues during a run or starts
      // the next input if that run just settled. Bare steer() can leave input
      // stranded in an idle session at that boundary. Keep this stream alive
      // until the accepted continuation has also settled.
      await handles.client.prompt(text,images.length?images:undefined,'steer');
    }finally{
      pendingGuidance--;
      if(!pendingGuidance&&finishPending&&!settled){
        // The prompt response is the delivery receipt. A later state probe must
        // not turn accepted input into a send failure that the caller retries.
        const state=await handles.client.getState().catch((error:Error)=>{
          stderr.write(`Pi 引导后状态查询失败：${error.message}\n`);
          return undefined;
        });
        if(!pendingGuidance&&finishPending&&state?.isStreaming===false)await finishTurn();
      }
    }
  };

  return {get pid(){return handles?.client?.process?.pid;},stdout,stderr,promptDispatch,then:done.then.bind(done),interrupt,steer,kill(){void interrupt();return true;}};
}

/**
 * Answer one Pi extension UI request.
 *
 * Two kinds of request exist in the native protocol and they must not be
 * conflated:
 *   - blocking dialogs (confirm/select/input/editor) wait for a human answer;
 *   - fire-and-forget notifications (notify/setTitle/setStatus/setWidget/
 *     set_editor_text) take no response at all.
 *
 * The old code wrote a `cancelled` response for notify — which the protocol
 * never reads — and dropped the message entirely, so an extension's warning was
 * invisible in both clients.
 */
async function answerExtensionUi(client:any,request:any,options:Options,emit:(record:any)=>void){
  const id=request?.id;
  if(!id||!client)return;
  const method=typeof request?.method==='string'?request.method:typeof request?.type==='string'?request.type:'';
  const title=typeof request?.title==='string'?request.title:'Pi 扩展请求';
  const message=typeof request?.message==='string'?request.message:'';
  // Fire-and-forget kinds never get a response record.
  if(method==='notify'){
    const level=typeof request?.notifyType==='string'?request.notifyType:'info';
    const rowId='pi-notify-'+id;
    emit({type:'assistant',message:{content:[{type:'tool_use',id:rowId,name:level==='error'?'扩展错误':level==='warning'?'扩展警告':'扩展通知',input:{}}]}});
    emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:rowId,content:message,is_error:level==='error'}]}});
    return;
  }
  if(method==='setTitle'){
    if(typeof request?.title==='string'&&request.title.trim())emit({type:'system',session_title:request.title});
    return;
  }
  // setStatus/setWidget/set_editor_text are state channels, not dialogs: each
  // forwards one structured record downstream and answers nothing. Missing
  // statusText/widgetLines is the native "clear this key" signal and is kept
  // (as an absent field), not flattened into an empty string.
  if(method==='setStatus'){
    if(typeof request?.statusKey==='string')emit({type:'ext.status',key:request.statusKey,
      ...(typeof request?.statusText==='string'?{text:request.statusText}:{})});
    return;
  }
  if(method==='setWidget'){
    // Pi 1.4.0 names the placements aboveEditor/belowEditor; the unified
    // record speaks composer terms, so translate at this boundary.
    if(typeof request?.widgetKey==='string')emit({type:'ext.widget',key:request.widgetKey,
      ...(Array.isArray(request?.widgetLines)?{lines:request.widgetLines.map((row:any)=>String(row))}:{}),
      ...(request?.widgetPlacement==='belowEditor'?{placement:'belowComposer'}:{})});
    return;
  }
  if(method==='set_editor_text'){
    if(typeof request?.text==='string')emit({type:'ext.editor',text:request.text});
    return;
  }
  if(method!=='confirm'&&method!=='select'&&method!=='input'&&method!=='editor')return;
  const key=title||message;
  let response:any={cancelled:true};
  try{
    if(method==='confirm'){
      const question=message&&message!==title?`${title}\n${message}`:key;
      const answers=await options.ask?.({questions:[{id:'pi-confirm',question,options:[{label:'允许',value:'允许'},{label:'取消',value:'取消'}]}]});
      response={confirmed:answers?.[question]==='允许'};
    }else if(method==='select'){
      // askQuestions keys its answers q0, q1, ... in the order they were passed.
      // Keep the protocol's option values: Pi matches the returned value, while
      // the label is only what the user reads.
      const choices=(request.options??[]).map((option:any)=>({label:String(option?.label??option?.value??option),value:String(option?.value??option?.label??option)}));
      const answers=await options.ask?.({questions:[{id:'pi-select',question:key,options:choices.map((choice:{label:string})=>({label:choice.label}))}]});
      const picked=answers?.[key]??answers?.q0;
      // Empty string is a real answer for input/editor but not for select; for
      // select only a matching option value counts.
      const match=picked===undefined?undefined:choices.find((choice:{label:string;value:string})=>choice.label===picked||choice.value===picked);
      response=match?{value:match.value}:{cancelled:true};
    }else if(method==='input'){
      const answers=await options.ask?.({questions:[{id:'pi-input',question:key,...(typeof request?.placeholder==='string'?{placeholder:request.placeholder}:{})}]});
      const value=answers?.[key]??answers?.q0;
      // The protocol distinguishes "submitted an empty string" from "cancelled".
      response=typeof value==='string'?{value}:{cancelled:true};
    }else{
      const answers=await options.ask?.({questions:[{id:'pi-editor',question:key,multiline:true,...(typeof request?.prefill==='string'?{initial:request.prefill}:{})}]});
      const value=answers?.[key]??answers?.q0;
      response=typeof value==='string'?{value}:{cancelled:true};
    }
  }catch{response={cancelled:true};}
  // RpcClient exposes no public responder, so write the record on its stdin
  // exactly as the protocol specifies. This is the only place that bypasses the
  // official API, and it is a documented record shape.
  try{
    const stdin=client.process?.stdin;
    if(stdin?.writable)stdin.write(JSON.stringify({id,type:'extension_ui_response',...response})+'\n');
  }catch{}
}

function resultText(result:any):string{
  if(!result)return '';
  if(typeof result==='string')return result;
  if(Array.isArray(result?.content))return result.content.map((part:any)=>typeof part?.text==='string'?part.text:'').filter(Boolean).join('\n');
  if(typeof result?.text==='string')return result.text;
  if(typeof result?.output==='string')return result.output;
  return '';
}

/**
 * Split a finished tool result into the three things the timeline needs:
 * model-facing text, structured details, and images.
 *
 * Only the shape Pi documents is read: `content` is an array of text/image
 * blocks, `details` is arbitrary structured data, `structuredContent` is the
 * schema-matching value. Nothing is invented when a field is absent.
 */
function toolFinalResult(result:any):{text:string;details?:unknown;images:{mimeType:string;data?:string;path?:string}[]}{
  const images:{mimeType:string;data?:string;path?:string}[]=[];
  if(Array.isArray(result?.content)){
    for(const part of result.content){
      if(part?.type!=='image')continue;
      const mimeType=typeof part.mimeType==='string'?part.mimeType:'image/png';
      // A tool that already saved its image to disk reports a path; keep the
      // path instead of the bytes so the attachment never rides the event.
      const source=typeof part.data==='string'?part.data:typeof part.path==='string'?part.path:undefined;
      if(!source)continue;
      images.push(typeof part.data==='string'?{mimeType,data:source}:{mimeType,path:source});
    }
  }
  const details=result?.details!==undefined?result.details:result?.structuredContent;
  return {text:resultText(result),...(details!==undefined?{details}:{}),images};
}

// Pi's picker catalog. pi-acp reported an empty model list, so Pi had no
// selectable models at all; the native client returns the real set with provider
// ids, context windows and reasoning support.
//
// `getAvailableModels()` is not "what the user configured": Pi also expands its
// own built-in provider catalogs (opencode: 91 entries, opencode-go: 35, plus
// whatever extensions register), which made the picker show 128 models for a
// models.json that declares 7.
//
// The picker shows exactly what models.json declares. Nothing else: a built-in or
// extension-provided entry the user never configured would either need a
// credential they did not enter, or fail at call time — and a model that fails
// after being offered is worse than one that was never listed.
export async function readPiRpcCatalog(targetModel?:string){
  const {root,module}=await piCatalogModule();
  const agentDir=process.env.PI_CODING_AGENT_DIR||path.join(os.homedir(),'.pi','agent');
  // Read the same native registry as a session, without starting another Pi
  // process or resolving credentials just to render a model picker.
  const runtime=await module.ModelRuntime.create({modelsPath:path.join(agentDir,'models.json'),authPath:path.join(agentDir,'auth.json'),allowModelNetwork:false,refreshOnCreate:false});
  const error=runtime.getError();
  if(error)throw Error(error);
  const models:any[]=runtime.getModels();
  const [{getSupportedThinkingLevels,clampThinkingLevel},{DEFAULT_THINKING_LEVEL}]=await Promise.all([
    import(pathToFileURL(path.join(root,'..','pi-ai','dist','models.js')).href),
    import(pathToFileURL(path.join(root,'dist','core','defaults.js')).href),
  ]);
  const settings=module.SettingsManager.create(process.cwd(),agentDir);
  const declared=await readDeclaredPiModels();
  const allowed=(model:any)=>{
    const provider=String(model?.provider??''),id=String(model?.id??'');
    // With no readable models.json there is nothing to narrow against; keep the
    // native list rather than presenting an empty picker.
    if(!declared)return true;
    // Only providers models.json declares, and only the ids listed under them.
    // An undeclared provider is Pi's own catalog or an extension's — the user
    // never configured it here, so offering it would only produce a model that
    // fails once selected.
    const ids=declared.get(provider);
    return Boolean(ids&&ids.has(id));
  };
  return {
    models:models.filter(model=>allowed(model)&&(!targetModel||`${model.provider}/${model.id}`===targetModel)).map(model=>{
      // A reasoning model without strength metadata still has an on/off control.
      // Keep Pi's native default as the enabled value, rather than inventing tiers.
      const toggle=model.reasoning===true&&declared&&!model.thinkingLevelMap;
      const enabled=toggle?clampThinkingLevel(model,DEFAULT_THINKING_LEVEL):undefined;
      const levels=model.reasoning===true?(toggle?['off',enabled]:getSupportedThinkingLevels(model)):[];
      const preferred=settings.getModelThinkingLevel(model.provider,model.id)??settings.getDefaultThinkingLevel()??DEFAULT_THINKING_LEVEL;
      return {
      model:`pi::${model.provider}/${model.id}`,
      displayName:`Pi · ${model.provider} / ${model.id}`,
      providerId:model.provider,providerName:model.provider,shortName:model.id,
      ...(Number.isFinite(model.contextWindow)&&model.contextWindow>0?{contextWindow:model.contextWindow}:{}),
      supportedReasoningEfforts:levels.map((reasoningEffort:string)=>({reasoningEffort})),
      ...(levels.length?{defaultReasoningEffort:toggle?(preferred==='off'?'off':enabled):clampThinkingLevel(model,preferred)}:{}),
    };}),
    supportsImages:true,
    supportsPlanMode:false,
    supportedCommands:['compact'],
  };
}

// Keep the fallback worker independent of the gateway route graph and its
// other harnesses. The agent host calls the same reader directly.
if(parentPort&&workerData==='pi-model-directory'){
  parentPort.postMessage(await readPiRpcCatalog());
}

/**
 * Model ids per provider as declared in Pi's own models.json.
 *
 * Returns undefined when the file cannot be read or holds no providers, so the
 * caller can fall back to the native catalog instead of showing nothing.
 */
async function readDeclaredPiModels():Promise<Map<string,Set<string>>|undefined>{
  const file=path.join(process.env.PI_CODING_AGENT_DIR||path.join(os.homedir(),'.pi','agent'),'models.json');
  try{
    const parsed=JSON.parse(await fs.readFile(file,'utf8'));
    const providers=parsed?.providers;
    if(!providers||typeof providers!=='object')return undefined;
    const result=new Map<string,Set<string>>();
    for(const [id,provider] of Object.entries<any>(providers)){
      const ids=(Array.isArray(provider?.models)?provider.models:[])
        .map((model:any)=>String(model?.id??'').trim()).filter(Boolean);
      if(ids.length)result.set(id,new Set(ids));
    }
    return result.size?result:undefined;
  }catch{return undefined;}
}
