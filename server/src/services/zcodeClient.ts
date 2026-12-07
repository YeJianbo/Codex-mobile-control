import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {execa} from 'execa';
import type {AgentExecutable} from './agentExecutable.js';
import type {PickerModel} from './modelCatalog.js';
import {readZcodeAccount,zcodeEnvironment} from './zcodeAccount.js';
import {agentChildEnvironment} from './agentChildEnv.js';
import {syncZcodeDesktopSession} from './zcodeDesktop.js';
import {sharedZcodeProxy,sharedZcodeTransport} from './zcodeShared.js';
import {registerZcodeModelWindows} from './zcodeUsage.js';
import {setTimeout as delay} from 'node:timers/promises';
import {zcodeToolStream} from './zcodeStream.js';
import {zcodeWorkflowProgressRecord} from './zcodeWorkflowProgress.js';
import {isZcodeBusyError,zcodeRecoveryEnabled,zcodeRecoveryDelay,zcodeRecoveryInputPrefix,zcodeRecoveryPrompt} from './zcodeRecovery.js';
import {createAcpDispatch,type AcpDispatch} from './acpPromptDispatch.js';
import {subagentMcpServers} from './harnessAcp.js';
import {zcodeScheduledProcess} from './zcodeScheduledProcess.js';
import {stopZcodeSession,resolveZcodeWorkspaceCwd,zcodeGuideDelivery,promoteQueuedZcodeGuide,zcodeModelRef as modelRef,zcodeMessageSelection} from './zcodeRuntime.js';
import {SubmissionFailure} from './submissionErrors.js';

type ReverseRequest=(method:string,params:any)=>Promise<any>;
/** Native NDJSON RPC. A shared connection owns its proxy, never the shared runtime. */
export class ZcodeConnection{
  readonly child:any;
  readonly shared:boolean;
  readonly reusable:boolean;
  private sequence=0;
  private pending=new Map<string,{resolve:(v:any)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  private closed=false;
  private reader:ReturnType<typeof createInterface>;
  onEvent?:(method:string,params:any)=>void;
  onExit?:(error:Error)=>void;
  constructor(executable:AgentExecutable,cwd:string,env:Record<string,string>,private reverse:ReverseRequest,launch:typeof execa=execa){
    const proxy=launch===execa?sharedZcodeProxy(executable):undefined;this.shared=!!proxy;
    const direct=proxy?sharedZcodeTransport(proxy,cwd,env):undefined;this.reusable=!!direct;
    this.child=direct||launch(proxy?.command||executable.command,proxy?.args||[...(executable.args||[]),'app-server','--stdio','--surface','terminal'],{cwd,env:agentChildEnvironment('zcode',env),windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
    // Native diagnostics are not part of the timeline and may contain local paths.
    // Drain them even for catalog reads so a full stderr pipe cannot stall RPC.
    this.child.stderr?.resume();
    this.reader=createInterface({input:this.child.stdout});
    this.reader.on('line',line=>{let value:any;try{value=JSON.parse(line);}catch{return;}
      if(value.id!==undefined&&typeof value.method==='string'){
        void Promise.resolve().then(()=>this.reverse(value.method,value.params||{})).then(result=>this.write({id:value.id,result}),error=>this.write({id:value.id,error:{
          code:typeof error?.code==='number'?error.code:-32603,
          message:error?.code===-32601?`ZCode 当前未接入此请求：${value.method}`:`ZCode 请求处理失败：${value.method}`,
        }}));return;
      }
      if(value.id!==undefined){const entry=this.pending.get(String(value.id));if(!entry)return;this.pending.delete(String(value.id));clearTimeout(entry.timer);value.error?entry.reject(Object.assign(Error(`ZCode ${value.error.message||'请求失败'} (${value.error.code})`),{code:value.error.code})):entry.resolve(value.result);return;}
      if(typeof value.method==='string')this.onEvent?.(value.method,value.params||{});
    });
    Promise.resolve(this.child).then(result=>this.exit(Error(`ZCode 进程已退出 (${result.exitCode})`)),()=>this.exit(Error('ZCode 进程无法启动')));
  }
  private write(value:any){if(!this.closed&&this.child.stdin?.writable)this.child.stdin.write(JSON.stringify(value)+'\n');}
  get isOpen(){return !this.closed;}
  setReverse(reverse:ReverseRequest){this.reverse=reverse;}
  private exit(error:Error){if(this.closed)return;this.closed=true;this.reader.close();for(const entry of this.pending.values()){clearTimeout(entry.timer);entry.reject(error);}this.pending.clear();this.onExit?.(error);}
  request(method:string,params:any={},timeout=30000):Promise<any>{
    if(this.closed)return Promise.reject(Error('ZCode 连接已关闭'));
    return new Promise((resolve,reject)=>{const id='gateway-'+(++this.sequence),timer=setTimeout(()=>{this.pending.delete(id);reject(Error(`ZCode ${method} 超时`));},timeout);this.pending.set(id,{resolve,reject,timer});this.write({id,method,params});});
  }
  attemptSend(params:any,timeout=30000):{request:Promise<any>;phase:AcpDispatch['phase'];error?:unknown}{
    if(this.closed){const error=Error('ZCode 连接已关闭');return {request:Promise.reject(error),phase:'not_started',error};}
    const id='gateway-'+(++this.sequence);
    let resolve!:(value:any)=>void,reject!:(error:Error)=>void;
    const request=new Promise<any>((res,rej)=>{resolve=res;reject=rej;});
    const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('ZCode session/send 超时'));},timeout);
    this.pending.set(id,{resolve,reject,timer});
    let payload:string;
    try{payload=JSON.stringify({id,method:'session/send',params})+'\n';}
    catch(error){clearTimeout(timer);this.pending.delete(id);reject(Error('ZCode 消息无法序列化'));return {request,phase:'not_started',error};}
    const stdin=this.child.stdin;
    if(!stdin?.writable){clearTimeout(timer);this.pending.delete(id);const error=Error('ZCode 标准输入不可写，任务未发送');reject(error);return {request,phase:'not_started',error};}
    try{stdin.write(payload);}catch(error){clearTimeout(timer);this.pending.delete(id);reject(Error('ZCode 写入任务失败'));return {request,phase:'uncertain',error};}
    return {request,phase:'written'};
  }
  close(){
    if(this.closed)return;
    this.exit(Error('ZCode 连接已关闭'));
    this.child.stdin?.end();
    // `child.kill()` only signals the direct child. On Windows the launcher is a
    // wrapper (ZCode.exe -> node -> app-server) and the grandchildren outlive it,
    // so an idle release would leak the whole backend tree instead of freeing it.
    // Kill the tree the same way turn termination already does.
    const pid=this.child.pid;
    if(process.platform==='win32'&&pid){
      try{spawn('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).unref();return;}
      catch{}
    }
    this.child.kill();
  }
}

const workspace=(cwd:string)=>({workspacePath:cwd,workspaceKey:cwd});
const modelId=(ref:any)=>encodeURIComponent(ref.providerId)+'/'+encodeURIComponent(ref.modelId);
type ResidentConnection={connection:ZcodeConnection;signature:string;ready:boolean;idleReverse:ReverseRequest;timer?:ReturnType<typeof setTimeout>;mode?:string};
const residentConnections=new Map<string,ResidentConnection>();
// The shared backend keeps a workspace engine alive only while an attached peer
// still subscribes to a session. Dropping this connection after a minute put the
// engine back to sleep, so the next message had to spawn it again (seconds) and
// reload the session — the "waiting for the computer" spinner on the phone.
// Hold the peer long enough that a normal reply-test-read-reply cycle stays warm.
const residentIdleMs=Number(process.env.CODEX_MOBILE_CONTROL_ZCODE_RESIDENT_MS)>0?Number(process.env.CODEX_MOBILE_CONTROL_ZCODE_RESIDENT_MS):10*60_000;
const residentKey=(options:RunOptions,sessionId:string,mcpServers:unknown)=>JSON.stringify([process.platform==='win32'?path.resolve(options.cwd).toLowerCase():path.resolve(options.cwd),options.executable.command,options.executable.args,sessionId,options.parentThreadId,options.subagentMcp,mcpServers]);
function retainConnection(key:string,entry:ResidentConnection,sessionId?:string){
  const previous=residentConnections.get(key);if(previous){clearTimeout(previous.timer);previous.connection.close();}
  entry.ready=false;
  entry.connection.onEvent=undefined;entry.connection.onExit=undefined;entry.connection.setReverse(entry.idleReverse);
  if(entry.connection.shared&&entry.connection.isOpen&&sessionId){
    void entry.connection.request('bridge/lease',{action:'release',sessionId},2000).catch(()=>{});
  }
  entry.timer=setTimeout(()=>{if(residentConnections.get(key)===entry){residentConnections.delete(key);entry.connection.close();}},residentIdleMs);entry.timer.unref();
  residentConnections.set(key,entry);
  if(residentConnections.size>4){const [oldest,item]=residentConnections.entries().next().value!;residentConnections.delete(oldest);clearTimeout(item.timer);item.connection.close();}
}
export function closeZcodeConnections(){for(const entry of residentConnections.values()){clearTimeout(entry.timer);entry.connection.close();}residentConnections.clear();}
const accountRequests=(account:Awaited<ReturnType<typeof readZcodeAccount>>,reverse:ReverseRequest):ReverseRequest=>async(method,params)=>{
  if(method==='session/requestRuntimePreferences')return {nativeSearchEnhancementsEnabled:true,askUserQuestionAutoResolutionEnabled:false};
  if(method==='subagents/readRuntimeConfig')return {kind:'built-in-fallback'};
  if(method==='interaction/requestProviderRuntimeHeaders')return account.auth(params);
  return reverse(method,params);
};
async function connect(executable:AgentExecutable,cwd:string,reverse:ReverseRequest,launch:typeof execa,parentThreadId?:string,signal?:AbortSignal,reuseKey?:string){
  const cli=executable.args?.[0]||executable.command,env=await zcodeEnvironment(cli),account=await readZcodeAccount(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
  signal?.throwIfAborted();
  const cached=reuseKey?residentConnections.get(reuseKey):undefined;
  if(reuseKey)residentConnections.delete(reuseKey);clearTimeout(cached?.timer);
  const sharing=launch===execa&&!!sharedZcodeProxy(executable);
  if(cached&&!sharing)cached.connection.close();
  const connection=sharing&&cached?.connection.isOpen?cached.connection:new ZcodeConnection(executable,cwd,{...env,...(parentThreadId?{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:parentThreadId}:{})},accountRequests(account,reverse),launch);
  connection.setReverse(accountRequests(account,reverse));
  const signature=account.snapshot.revision;
  const resident:ResidentConnection|undefined=connection.reusable?(connection===cached?.connection?cached:{connection,signature:'',ready:false,idleReverse:accountRequests(account,async()=>{throw Error('ZCode 会话当前没有手机端请求');})}):undefined;
  if(resident)resident.idleReverse=accountRequests(account,async()=>{throw Error('ZCode 会话当前没有手机端请求');});
  const abort=()=>connection.close(),detachAbort=()=>signal?.removeEventListener('abort',abort);
  signal?.addEventListener('abort',abort,{once:true});
  try{if(resident?.signature!==signature)await connection.request('provider/updateAccountConfig',account.snapshot);if(resident)resident.signature=signature;return {connection,account,resident,detachAbort};}
  catch(error){detachAbort();connection.close();throw error;}
}

export async function readZcodeCatalog(executable:AgentExecutable,cwd:string,launch:typeof execa=execa){
  // Route the probe by the workspace a shared runtime actually owns, so model
  // directory reads cannot die on the CLI host's exact-match workspace routing.
  const owned=await resolveZcodeWorkspaceCwd(cwd);
  const {connection,account}=await connect(executable,owned,async()=>{throw Error('目录读取不支持交互');},launch);
  const sessionId='sess_gateway_catalog_'+randomUUID();let created=false;
  try{
    const snapshot=await connection.request('session/create',{sessionId,workspace:workspace(owned),persistence:'deferred',titleGenerationEnabled:false});created=true;
    const available=(snapshot.settings?.model?.available||[]).filter((entry:any)=>!entry.disabledReason);
    registerZcodeModelWindows(available);
    const models:PickerModel[]=available.map((entry:any)=>({model:'zcode::'+modelId(entry.ref),displayName:'ZCode · '+entry.label,shortName:entry.label,harness:'zcode',providerId:entry.ref.providerId,providerName:entry.providerLabel||entry.ref.providerId,supportedReasoningEfforts:(entry.reasoning?.levels||[]).map((level:any)=>({reasoningEffort:level.value})),defaultReasoningEffort:entry.reasoning?.defaultLevel}));
    if(!models.length)throw Error(account.reason||'ZCode 当前账号没有可用模型，请在 ZCode 桌面端检查登录和套餐');
    return {models,supportsImages:available.some((entry:any)=>entry.properties?.inputFormat?.supportsImage===true),supportsPlanMode:true};
  }finally{if(created)await connection.request('session/close',{sessionId,expectedPersistence:'deferred'}).catch(()=>{});connection.close();}
}

export type ZcodeControlSettings={model?:string;effort?:string;permission?:string;mode?:string};
/**
 * Control-side settings for compact/goal. The caller already refuses while a
 * turn is live (agentSessions checks owns()/status), so a selection change
 * here cannot cancel a running model request.
 */
export async function configureZcodeControl(request:(method:string,params:any)=>Promise<any>,sessionId:string,settings:ZcodeControlSettings){
  if(settings.model)await request('session/setModel',{sessionId,model:modelRef(settings.model.replace(/^zcode::/,''),settings.effort),persistAsWorkspaceLastUsed:false});
  else if(settings.effort)await request('session/setThoughtLevel',{sessionId,thoughtLevel:settings.effort,persistAsWorkspaceLastUsed:false});
  if(settings.mode!==undefined||settings.permission!==undefined)await request('session/setMode',{sessionId,mode:settings.mode==='plan'?'plan':settings.permission==='full'?'yolo':settings.permission==='auto'?'edit':'build'});
}

export async function controlZcodeSession(executable:AgentExecutable,cwd:string,sessionId:string,method:'session/goal'|'session/compact',params:Record<string,unknown>,launch:typeof execa=execa,onCompactAccepted?:()=>void,settings?:ZcodeControlSettings){
  // Resume/control must present the same workspace the session was created
  // with; the CLI host rejects a request whose explicit workspace differs from
  // the session's registered one.
  const owned=await resolveZcodeWorkspaceCwd(cwd);
  const {connection}=await connect(executable,owned,async method=>{throw Error('ZCode 会话控制不支持交互：'+method);},launch);
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    if(method==='session/goal'&&['set','replace','resume'].includes(String(params.action))&&!connection.shared)throw Error('ZCode 目标运行需要启用共享后端，独立控制连接无法维持目标执行');
    try{await connection.request('session/resume',{sessionId,workspace:workspace(owned)});}
    catch(reason){
      // The session may have registered the raw thread path before workspace
      // resolution existed; resume with that value once before giving up.
      if(cwd===owned)throw reason;
      await connection.request('session/resume',{sessionId,workspace:workspace(cwd)});
    }
    if(settings)await configureZcodeControl(connection.request.bind(connection),sessionId,settings);
    if(method!=='session/compact')return await connection.request(method,{...params,sessionId},30000);
    const completion=new Promise<string>((resolve,reject)=>{
      connection.onEvent=(name,event)=>{
        if(name==='state.updated'&&event.sessionId===sessionId&&['session_compacted','session_compact_failed','session_compact_cancelled'].includes(event.reason))resolve(event.reason);
      };
      connection.onExit=reject;
      timer=setTimeout(()=>reject(Error('ZCode 压缩结果尚未确认，请检查会话后再操作')),120000);
    });
    void completion.catch(()=>{});
    await connection.request('session/subscribe',{sessionId,deliveryKind:'desktop-continuous'});
    const result=await connection.request(method,{...params,sessionId},30000);
    if(!['accepted','already_running'].includes(result.compact?.state))throw Error('ZCode 未接受上下文压缩');
    onCompactAccepted?.();
    const reason=await completion;
    if(reason!=='session_compacted')throw Error(reason==='session_compact_cancelled'?'ZCode 压缩已取消':'ZCode 压缩失败，请检查模型配置和会话');
    return result;
  }finally{clearTimeout(timer);connection.close();}
}

export function zcodeUsageSnapshot(usage:any,projection:any={}){
  return {cumulative:true,input_tokens:usage.inputTokens,output_tokens:usage.outputTokens,total_tokens:usage.totalTokens,thinking_tokens:usage.reasoningTokens,cache_read_input_tokens:usage.cacheReadTokens,cache_creation_input_tokens:usage.cacheCreationTokens,context_used:projection.contextUsed,context_window:projection.contextWindow};
}

export type RunOptions={executable:AgentExecutable;cwd:string;session?:string;model:string;effort?:string;mode?:string;permission?:string;prompt:string;images?:{absolutePath:string;name:string;mime:string;size:number}[];approve:(params:any)=>Promise<boolean>;ask:(params:any)=>Promise<Record<string,string>|null>;recovery?:{enabled:()=>Promise<boolean>;delay:(attempt:number)=>number};parentThreadId?:string;subagentMcp?:boolean;execution?:'direct'|'native-schedule';requestId?:string;inheritSessionModel?:boolean};
/** Emits the existing timeline wire format; only this adapter knows ZCode's event schema. */
export function zcodeRun(options:RunOptions,launch:typeof execa=execa,terminate:typeof execa=execa){
  if(options.execution==='native-schedule')return zcodeScheduledProcess(options);
  const stdout=new PassThrough(),stderr=new PassThrough(),lifecycle=new AbortController();let connection:ZcodeConnection|undefined,sessionId=options.session,ending=false,stopped=false;
  let resident:ResidentConnection|undefined,detachAbort:(()=>void)|undefined,reusable=false;
  let mcpServers:ReturnType<typeof subagentMcpServers>=[];
  const dispatch=createAcpDispatch();let dispatchPhase:AcpDispatch['phase']='not_started',dispatchError:unknown,sessionReady=!!options.session;
  const settleDispatch=()=>dispatch.settle({phase:dispatchPhase,...(dispatchError?{error:dispatchError}:{}),...(sessionReady&&sessionId?{session:sessionId}:{})});
  let resolveDone!:(value:{exitCode:number})=>void;
  const done=new Promise<{exitCode:number}>(resolve=>resolveDone=resolve);
  let settled=false;
  let steering=0,checkingCompletion=false;
  let eventSeq:number|undefined;
  const pendingInputs=new Set<string>();
  let terminal:{payload:any;failed:boolean}|undefined;
  // Dynamic workflow events omit runId except on run-started/run payloads;
  // remember the last seen one so every progress record stays attributable.
  let workflowRunId:string|undefined;
  const write=(record:any)=>{if(!settled&&!stdout.destroyed)stdout.write(JSON.stringify(record)+'\n');};
  const tools=zcodeToolStream(write),recovery=options.recovery||{enabled:zcodeRecoveryEnabled,delay:zcodeRecoveryDelay};
  let retryWait:AbortController|undefined,retryAttempt=0;
  const mode=options.mode==='plan'?'plan':options.permission==='full'?'yolo':options.permission==='auto'?'edit':'build';
  let desktopWarning=false;
  const syncDesktop=(status:'running'|'completed'|'error'|'interrupted')=>{
    if(!sessionId)return;
    try{syncZcodeDesktopSession(sessionId,{title:options.prompt,model:decodeURIComponent(options.model),mode,status});}
    catch(reason){if(!desktopWarning){desktopWarning=true;stderr.write(`ZCode 桌面会话索引同步失败：${reason instanceof Error?reason.message:String(reason)}\n`);}}
  };
  const finish=(exitCode:number)=>{if(settled)return;settleDispatch();settled=true;retryWait?.abort();detachAbort?.();lifecycle.abort();
    if(exitCode===0&&reusable&&resident&&sessionId&&connection?.isOpen)retainConnection(residentKey(options,sessionId,mcpServers),resident,sessionId);else connection?.close();
    stdout.end();stderr.end();resolveDone({exitCode});};
  const error=(reason:unknown)=>{if(ending)return;if(dispatchPhase!=='written'&&!dispatchError)dispatchError=reason;settleDispatch();ending=true;syncDesktop('error');write({type:'result',is_error:true,result:reason instanceof Error?reason.message:'ZCode 执行失败'});finish(1);};
  const settleTerminal=async()=>{
    if(ending||checkingCompletion||steering||!terminal)return;
    const current=terminal;checkingCompletion=true;
    try{
      const [usage,snapshot]=await Promise.all([connection!.request('session/usage',{sessionId}),connection!.request('session/read',{sessionId,contentProfile:'index'})]);
      // A guide can fall back to ZCode's own queue. Keep its process alive until
      // those inputs drain and their resulting turn ends instead of losing them.
      if(ending||terminal!==current||steering||pendingInputs.size)return;
      const {payload,failed}=current;
      if(!stopped&&failed&&isZcodeBusyError(payload.error||payload)&&await recovery.enabled()){
        if(ending||stopped||terminal!==current||steering)return;
        const wait=new AbortController();retryWait=wait;
        const attempt=++retryAttempt,waitMs=recovery.delay(attempt),until=Date.now()+waitMs;
        write({type:'system',subtype:'api_retry',attempt,message:`模型当前繁忙，${Math.ceil(waitMs/1000)} 秒后自动重试（第 ${attempt} 次）`});
        try{
          while(Date.now()<until){
            await delay(Math.min(1000,until-Date.now()),undefined,{signal:wait.signal});
            if(!await recovery.enabled())break;
          }
          if(ending||stopped||terminal!==current||steering)return;
          if(await recovery.enabled()){
            // Native retryTurn rewinds the conversation and can rerun committed tools.
            // Continue in the original session instead, with an identifiable recovery input.
            // Recovery never switches the model: omit modelSelection and inherit.
            terminal=undefined;
            await connection!.request('session/send',{sessionId,content:zcodeRecoveryPrompt,inputId:zcodeRecoveryInputPrefix+randomUUID()});
            return;
          }
        }catch(reason){if(wait.signal.aborted)return;throw reason;}
        finally{if(retryWait===wait)retryWait=undefined;}
      }
      if(ending||terminal!==current)return;
      ending=true;
      const projection=snapshot.projection;
      reusable=!failed&&!stopped&&projection?.target?.status!=='active'&&!projection?.pendingPermissions?.length&&!projection?.backgroundJobs?.some((job:any)=>!['completed','failed','cancelled','exited','done','terminated'].includes(job.status));
      syncDesktop(stopped?'interrupted':failed?'error':'completed');
      write({type:'result',is_error:failed,result:failed?payload.error?.message||'ZCode 执行失败':payload.response||'',usage:zcodeUsageSnapshot(usage,snapshot.projection)});
      finish(failed?1:0);
    }catch(reason){if(!ending){ending=true;syncDesktop(stopped?'interrupted':current.failed?'error':'completed');write({type:'result',is_error:true,result:reason instanceof Error?reason.message:'ZCode 结果读取失败'});finish(1);}}
    finally{checkingCompletion=false;if(!ending&&terminal&&terminal!==current)void settleTerminal();}
  };
  const complete=(payload:any,failed=false)=>{
    terminal={payload,failed};void settleTerminal();
  };
  const onEvent=(method:string,event:any)=>{
    if(method!=='session/event'||event.sessionId!==sessionId||ending)return;
    const payload=event.payload||{};
    if(typeof event.seq==='number')eventSeq=event.seq;
    if(event.type==='turn.steerQueued'&&payload.pendingInputId)pendingInputs.add(payload.pendingInputId);
    if(event.type==='turn.steerDrained'||event.type==='session.updated'&&Array.isArray(payload.pendingInputIds)){
      for(const id of payload.pendingInputIds||[])pendingInputs.delete(id);
      if(terminal)void settleTerminal();
    }
    if(event.type==='turn.started'){terminal=undefined;retryWait?.abort();}
    if(event.type==='model.streaming'&&payload.kind==='text_delta'&&typeof payload.delta==='string')write({type:'assistant',message:{id:payload.partId||payload.assistantMessageId||event.turnId,content:[{type:'text',text:payload.delta}]}});
    // The engine streams thinking separately; without this the phone never saw
    // the model's reasoning for live ZCode turns (history replays showed it).
    if(event.type==='model.streaming'&&payload.kind==='reasoning_delta'&&typeof payload.delta==='string')write({type:'assistant',message:{id:payload.partId||payload.assistantMessageId||event.turnId,content:[{type:'thinking',thinking:payload.delta}]}});
    // Dynamic workflow runs (DWF) report every phase/actor/node transition on
    // this session event stream (`workflow.run.progress`, previously unseen
    // here). Forward the compact record; agentSessions publishes it as a
    // workflow.progress timeline event.
    if(event.type==='workflow.run.progress'||event.type==='dynamic_workflow_run_progress'){
      if(typeof payload.runId==='string'&&payload.runId)workflowRunId=payload.runId;
      write(zcodeWorkflowProgressRecord(event,workflowRunId));
    }
    tools(event.type,payload);
    if(event.type==='turn.completed'||event.type==='turn.failed')complete(payload,event.type==='turn.failed'||payload.resultType?.startsWith('error'));
  };
  // Startup is deferred so AgentSessions registers the active run before reverse requests arrive.
  setImmediate(()=>{void (async()=>{
    // The thread's project path can be a launch subdirectory (e.g. <repo>\codex)
    // that no CLI runtime registered. Initialize the session with the owning
    // runtime's workspace instead, or every model request fails exact-match
    // workspace routing with -32602 before the task starts.
    const rawCwd=options.cwd;
    options.cwd=await resolveZcodeWorkspaceCwd(options.cwd);
    let effectiveWorkspace=options.cwd;
    const resumeWorkspace=async()=>{
      // A session's registered workspace is immutable. When the derived one
      // drifted from it (degraded first turn, legacy child-path session), the
      // CLI host rejects the resume; retrying with the raw thread path is safe
      // because resume is idempotent and carries no prompt.
      try{await connection!.request('session/resume',{sessionId,workspace:workspace(effectiveWorkspace),...(mcpServers.length?{mcpServers}:{})});}
      catch(reason){
        if(rawCwd===effectiveWorkspace)throw reason;
        await connection!.request('session/resume',{sessionId,workspace:workspace(rawCwd),...(mcpServers.length?{mcpServers}:{})});
        effectiveWorkspace=rawCwd;
      }
    };
    mcpServers=subagentMcpServers(options.parentThreadId,options.subagentMcp).map(server=>({...server,isolation:'session',alwaysLoad:true}));
    const opened=await connect(options.executable,options.cwd,async(method,params)=>{
      if(params.sessionId&&params.sessionId!==sessionId)throw Error('ZCode 交互会话不匹配');
      if(method==='interaction/requestPermission'){
        const accepted=options.permission==='full'||await options.approve({toolCall:{title:params.toolName,rawInput:params.input}});
        return {decision:accepted?'allow':'deny'};
      }
      if(method==='interaction/requestUserInput'){
        const questions=params.questions||[{question:params.prompt||'请输入回答',header:'提问',options:[]}],answers=await options.ask({questions});
        return answers?{action:'accept',content:{answers}}:{action:'cancel'};
      }
      throw Object.assign(Error('ZCode 此交互尚未接入：'+method),{code:-32601});
    },launch,options.parentThreadId,lifecycle.signal,options.session?residentKey(options,options.session,mcpServers):undefined);
    connection=opened.connection;resident=opened.resident;detachAbort=opened.detachAbort;connection.onEvent=onEvent;connection.onExit=reason=>{if(!ending)error(reason);};
    if(stopped){ending=true;finish(0);return;}
    if(sessionId){if(!resident?.ready)await resumeWorkspace();}
    else{
      sessionId='sess_'+randomUUID();
      await connection.request('session/create',{sessionId,workspace:workspace(options.cwd),persistence:'immediate',titleGenerationEnabled:false,model:modelRef(options.model,options.effort),...(mcpServers.length?{mcpServers}:{})});
      sessionReady=true;
    }
    write({type:'system',session_id:sessionId,model:decodeURIComponent(options.model.slice(options.model.indexOf('/')+1))});
    // Desktop settings may change while idle. Apply this request's permission
    // mode even when the resident session and its subscription are reusable.
    //
    // setMode and subscribe are independent of each other, so they go out
    // together instead of one round-trip after another. The prompt is written
    // as soon as both settle: the bytes queue in stdin either way, and waiting
    // that extra round-trip was most of what users felt as "ZCode is slow to
    // accept a message".
    const modeJob=(async(effort=0):Promise<void>=>{
      // The shared backend can hand a warm connection to desktop-owned sessions
      // whose permission mode changed while idle. Reapply the mode before every
      // submitted prompt; the prompt itself remains a single logical send.
      try{await connection!.request('session/setMode',{sessionId,mode});}
      catch(reason){
        if(!resident?.ready||(reason as {code?:number}).code!==-32004)throw reason;
        // Native resident pools can evict an idle session without dropping the
        // socket. Restore it before submission; never retry a written prompt.
        if(effort>0)throw reason;
        resident.ready=false;
        await connection!.request('session/resume',{sessionId,workspace:workspace(effectiveWorkspace),...(mcpServers.length?{mcpServers}:{})});
        await connection!.request('session/setMode',{sessionId,mode});
      }
      if(resident)resident.mode=mode;
    })();
    const subscribeJob=resident?.ready?Promise.resolve():connection.request('session/subscribe',{sessionId,deliveryKind:'desktop-continuous'});
    const [modeOutcome]=await Promise.all([modeJob.then(()=>null,error=>error),subscribeJob.then(()=>null,error=>error)]);
    if(modeOutcome)throw modeOutcome;
    if(resident)resident.ready=true;
    if(stopped){ending=true;finish(0);return;}
    // An explicit modelSelection switches the session's model and persists for
    // later desktop turns. When the command did not change the model, inherit
    // the session's current one so a queued phone message cannot silently
    // re-point a desktop session to another provider.
    const attempt=connection.attemptSend({sessionId,content:options.prompt,inputId:randomUUID(),
      ...(options.inheritSessionModel?{}:{modelSelection:modelRef(options.model,options.effort)}),
      ...(options.images?.length?{attachments:options.images.map(image=>({kind:'image',localPath:image.absolutePath,mimeType:image.mime,filename:image.name,sizeBytes:image.size}))}:{})});
    dispatchPhase=attempt.phase;dispatchError=attempt.error;settleDispatch();
    await attempt.request;
    if(!ending)syncDesktop('running');
  })().catch(error);});
  return {stdout,stderr,promptDispatch:dispatch.promise,then:done.then.bind(done),get pid(){return connection?.child.pid;},
    async steer(prompt:string,images:RunOptions['images']=[],requestId?:string,model?:string,effort?:string){
      if(ending||stopped||!connection||!sessionId)throw Error('当前 ZCode 轮次不可引导，消息仍保留在队列中');
      steering++;
      try{
        // The pick rides this guide as modelSelection. session/setModel here
        // cancelled the request the running turn was awaiting and killed it.
        const selection=zcodeMessageSelection(model,effort);
        const commandId=requestId||randomUUID(),afterSeq=eventSeq;
        let result:any;
        try{
          result=await connection.request('v4/command',{commandId,clientId:'codex-mobile-control',sessionId,type:'sendText',issuedAt:Date.now(),payload:{text:prompt,requestedDelivery:'guide',inputOrigin:'mobile',...('selection' in selection?{modelSelection:selection.selection}:{}),...(images?.length?{attachments:images.map(image=>({ref:image.absolutePath,mime:image.mime,fileName:image.name,bytes:image.size}))}:{})}});
        }catch(cause){throw new SubmissionFailure('uncertain','ZCode 引导结果待确认，请检查会话后再重试',{cause});}
        const delivery=await zcodeGuideDelivery(connection.request.bind(connection),sessionId,commandId,result,afterSeq);
        // A queued admission would otherwise wait for this turn to end. Promote
        // it the same way a desktop guide does: sendQueuedNow preempts the turn.
        if(delivery==='queue')await promoteQueuedZcodeGuide(connection.request.bind(connection),sessionId,`queue_${commandId}`);
        return delivery;
      }finally{steering--;if(terminal)void settleTerminal();}
    },
    async interrupt(){
      stopped=true;
      if(dispatchPhase==='not_started'){ending=true;finish(0);return;}
      retryWait?.abort();
      if(connection&&sessionId){
        try{
          await stopZcodeSession((method,params)=>connection!.request(method,params,5000),sessionId);
          ending=true;syncDesktop('interrupted');finish(0);return;
        }catch(reason){if(settled)return;if(connection.shared){stopped=false;throw reason;}/* Only independent runtimes can be terminated by this adapter. */}
        if(settled)return;
        if(connection.shared){stopped=false;throw Error('ZCode 尚未确认任务已停止，请重试');}
        if(process.platform==='win32'&&connection?.child.pid){
          const result=await terminate('taskkill.exe',['/PID',String(connection.child.pid),'/T','/F'],{windowsHide:true,reject:false});
          if(result.exitCode!==0&&!settled)throw Error('停止 ZCode 失败，请重试');
        }else if(connection?.child.kill()===false&&!settled)throw Error('停止 ZCode 失败，请重试');
      }
      ending=true;syncDesktop('interrupted');finish(0);
    },
    kill(){stopped=true;if(!ending){ending=true;syncDesktop('interrupted');finish(0);}return true;}};
}
