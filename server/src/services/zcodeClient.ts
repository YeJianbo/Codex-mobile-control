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
import {zcodeToolStream,zcodeToolText} from './zcodeStream.js';
import {zcodeWorkflowProgressRecord} from './zcodeWorkflowProgress.js';
import {isZcodeBusyError,zcodeRecoveryEnabled,zcodeRecoveryDelay,zcodeRecoveryInputPrefix,zcodeRecoveryPrompt} from './zcodeRecovery.js';
import {createAcpDispatch,type AcpDispatch} from './acpPromptDispatch.js';
import {subagentMcpServers,peerOnlyMcpServers} from './harnessAcp.js';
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
  constructor(executable:AgentExecutable,cwd:string,env:Record<string,string>,private reverse:ReverseRequest,launch:typeof execa=execa,suppressKeys:string[]=[]){
    const proxy=launch===execa?sharedZcodeProxy(executable):undefined;this.shared=!!proxy;
    const direct=proxy?sharedZcodeTransport(proxy,cwd,env):undefined;this.reusable=!!direct;
    // agentChildEnvironment() copies the gateway's environment, so a key the
    // caller wants gone has to be overwritten with undefined in the final object:
    // execa's default extendEnv keeps inherited variables otherwise.
    const childEnv:Record<string,string|undefined>=agentChildEnvironment('zcode',env);
    for(const key of suppressKeys)childEnv[key]=undefined;
    this.child=direct||launch(proxy?.command||executable.command,proxy?.args||[...(executable.args||[]),'app-server','--stdio','--surface','terminal'],{cwd,env:childEnv as Record<string,string>,windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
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
const residentKey=(options:RunOptions,sessionId:string,mcpServers:unknown)=>JSON.stringify([process.platform==='win32'?path.resolve(options.cwd).toLowerCase():path.resolve(options.cwd),options.executable.command,options.executable.args,sessionId,options.parentThreadId,options.subagentMcp,options.peerOnlyMcpThreadId,mcpServers]);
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
const isAccountProvider=(providerId:string)=>providerId==='account'||providerId.startsWith('account:');
const accountRequests=(readAccount:()=>ReturnType<typeof readZcodeAccount>,reverse:ReverseRequest):ReverseRequest=>async(method,params)=>{
  if(method==='session/requestRuntimePreferences')return {nativeSearchEnhancementsEnabled:true,askUserQuestionAutoResolutionEnabled:false};
  if(method==='subagents/readRuntimeConfig')return {kind:'built-in-fallback'};
  if(method==='interaction/requestProviderRuntimeHeaders'){
    if(typeof params.providerId!=='string'||!isAccountProvider(params.providerId))return {headersApplied:false};
    return (await readAccount()).auth(params);
  }
  return reverse(method,params);
};
type ConnectionOptions={parentThreadId?:string;signal?:AbortSignal;reuseKey?:string;suppressEnv?:Record<string,string|undefined>;providerId?:string};
async function connect(executable:AgentExecutable,cwd:string,reverse:ReverseRequest,launch:typeof execa,{parentThreadId,signal,reuseKey,suppressEnv,providerId}:ConnectionOptions={}){
  const cli=executable.args?.[0]||executable.command,env=await zcodeEnvironment(cli);
  const readAccount=()=>readZcodeAccount(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
  signal?.throwIfAborted();
  // Start the account entitlement read before creating the CLI connection so
  // its child startup overlaps the read; sync still completes before use.
  const accountRead=providerId&&!isAccountProvider(providerId)?Promise.resolve(undefined):readAccount();
  accountRead.catch(()=>{});
  const cached=reuseKey?residentConnections.get(reuseKey):undefined;
  if(reuseKey)residentConnections.delete(reuseKey);clearTimeout(cached?.timer);
  const sharing=launch===execa&&!!sharedZcodeProxy(executable);
  if(cached&&!sharing)cached.connection.close();
  // suppressEnv carries explicit deletions (value undefined) for a peer-only
  // launch. agentChildEnvironment already copies the caller's environment, and
  // execa extends process.env by default, so a key present in either place must
  // be named here to be removed from the child.
  const suppressKeys=suppressEnv?Object.entries(suppressEnv).filter(([,value])=>value===undefined).map(([key])=>key):[];
  const connection=sharing&&cached?.connection.isOpen?cached.connection:new ZcodeConnection(executable,cwd,{...env,...(parentThreadId?{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:parentThreadId}:{}),...suppressEnv},accountRequests(readAccount,reverse),launch,suppressKeys);
  connection.setReverse(accountRequests(readAccount,reverse));
  const resident:ResidentConnection|undefined=connection.reusable?(connection===cached?.connection?cached:{connection,signature:'',ready:false,idleReverse:accountRequests(readAccount,async()=>{throw Error('ZCode 会话当前没有手机端请求');})}):undefined;
  if(resident)resident.idleReverse=accountRequests(readAccount,async()=>{throw Error('ZCode 会话当前没有手机端请求');});
  const abort=()=>connection.close(),detachAbort=()=>signal?.removeEventListener('abort',abort);
  signal?.addEventListener('abort',abort,{once:true});
  try{
    const account=await accountRead;
    signal?.throwIfAborted();
    let signature=resident?.signature;
    const syncAccount=async(current?:NonNullable<typeof account>)=>{
      const snapshot=(current??await readAccount()).snapshot;
      if(signature!==snapshot.revision)await connection.request('provider/updateAccountConfig',snapshot);
      signature=snapshot.revision;
      if(resident)resident.signature=snapshot.revision;
    };
    if(account)await syncAccount(account);
    return {connection,account,resident,detachAbort,syncAccount};
  }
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
    if(!models.length)throw Error(account?.reason||'ZCode 当前没有可用模型，请检查供应商配置');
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
  const providerId=settings?.model?modelRef(settings.model).providerId:undefined;
  const {connection}=await connect(executable,owned,async method=>{throw Error('ZCode 会话控制不支持交互：'+method);},launch,{providerId});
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

/**
 * How settleTerminal re-reads the session projection after a terminal
 * event while it still reports activity. Mutable for tests, like the hold
 * timings in zcodeDesktopSteer. Attempt budgets count polls whose
 * projection stopped changing, not wall-clock time: a progressing turn or
 * a running owned background job re-arms the wait, and a following
 * turn.started/terminal event starts a fresh settlement.
 */
export const terminalRecheckDefaults={intervalMs:1000,hardAttempts:30,residualAttempts:5,notificationConfirmPolls:2};
const terminalBackgroundStatuses=new Set(['completed','failed','timed_out','cancelled','spawn_error','lost','exited','done','terminated']);
/**
 * Native activity still visible in a session/read projection. `hard` is a
 * live turn (running/waiting/blocked with a current turn) or a steer input
 * ZCode already accepted for the next turn (`pendingSteerInputs`).
 * `residual` is everything busy with no live turn attributed: the shared
 * backend's reclaim treats the same fields as busy, but an active goal
 * target, a pending permission/tool call, or a background job can outlive
 * the turn that started them, so they only earn the short recheck budget.
 */
function sessionProjectionActivity(projection:any){
  if(!projection||typeof projection!=='object')return {hard:false,residual:false,busy:false};
  const live=['running','waiting','blocked'].includes(projection.status);
  const currentTurn=typeof projection.currentTurnId==='string'&&projection.currentTurnId?projection.currentTurnId:undefined;
  const hard=(live&&!!currentTurn)||!!projection.pendingSteerInputs?.length;
  const residual=live||projection.target?.status==='active'||!!projection.pendingPermissions?.length
    ||(Array.isArray(projection.activeToolCalls)&&projection.activeToolCalls.some((tool:any)=>['pending','running'].includes(tool.status)))
    ||(Array.isArray(projection.backgroundJobs)&&projection.backgroundJobs.some((job:any)=>!terminalBackgroundStatuses.has(job.status||job.state)));
  return {hard,residual,busy:hard||residual};
}
const nativeTurnId=(event:any,payload:any)=>typeof event?.turnId==='string'&&event.turnId?event.turnId:typeof payload?.turnId==='string'&&payload.turnId?payload.turnId:undefined;
// ZCode reports drained inputs as either id lists or full input records.
const steerDrainedInputIds=(payload:any):string[]=>{
  const ids:string[]=[];
  const add=(value:unknown)=>{if(typeof value==='string'&&value)ids.push(value);};
  if(Array.isArray(payload?.pendingInputIds))for(const id of payload.pendingInputIds)add(id);
  if(Array.isArray(payload?.drainedInputs))for(const input of payload.drainedInputs){add(input?.pendingInputId);add(input?.inputId);add(input?.queueItemId);}
  add(payload?.pendingInputId);add(payload?.inputId);add(payload?.queueItemId);
  return ids;
};

export type RunOptions={executable:AgentExecutable;cwd:string;session?:string;model:string;effort?:string;mode?:string;permission?:string;prompt:string;images?:{absolutePath:string;name:string;mime:string;size:number}[];approve:(params:any)=>Promise<boolean>;ask:(params:any)=>Promise<Record<string,string>|null>;recovery?:{enabled:()=>Promise<boolean>;delay:(attempt:number)=>number};parentThreadId?:string;subagentMcp?:boolean;
  /** Host-issued child id for a Gemini-delegated task: enables the peer-only MCP descriptor for this session only. */
  peerOnlyMcpThreadId?:string;
  /** Host-minted per-session peer proof, carried only in the MCP descriptor env. */
  peerProof?:string;
  execution?:'direct'|'native-schedule';requestId?:string;inheritSessionModel?:boolean;interactiveMain?:boolean};
/** Emits the existing timeline wire format; only this adapter knows ZCode's event schema. */
export function zcodeRun(options:RunOptions,launch:typeof execa=execa,terminate:typeof execa=execa){
  if(options.execution==='native-schedule')return zcodeScheduledProcess(options);
  const runStartedAt=Date.now();
  const stdout=new PassThrough(),stderr=new PassThrough(),lifecycle=new AbortController();let connection:ZcodeConnection|undefined,sessionId=options.session,ending=false,stopped=false;
  let resident:ResidentConnection|undefined,detachAbort:(()=>void)|undefined,reusable=false;let recoveredSession=false;
  let syncAccount:Awaited<ReturnType<typeof connect>>['syncAccount']|undefined;
  let mcpServers:ReturnType<typeof subagentMcpServers>=[];
  const dispatch=createAcpDispatch();let dispatchPhase:AcpDispatch['phase']='not_started',dispatchError:unknown,sessionReady=!!options.session;
  const settleDispatch=()=>dispatch.settle({phase:dispatchPhase,...(dispatchError?{error:dispatchError}:{}),...(sessionReady&&sessionId?{session:sessionId}:{})});
  let resolveDone!:(value:{exitCode:number})=>void;
  const done=new Promise<{exitCode:number}>(resolve=>resolveDone=resolve);
  let settled=false;
  let steering=0,checkingCompletion=false;
  let eventSeq:number|undefined;
  const pendingInputs=new Set<string>();
  let terminal:{payload:any;failed:boolean;turnId?:string;seq?:number}|undefined;
  // Identity of the turn ZCode most recently started on this subscription.
  // A terminal for any other turn (or with a seq before that start) is a
  // delayed event from a previous turn and must not end the live one.
  let liveTurnId:string|undefined,liveTurnSeq:number|undefined;
  // Background jobs owned by this run: Bash run_in_background exec tasks and
  // backgrounded subagents launched by this run's turns. Tracked from the
  // tool events this subscription receives and adopted from session/read
  // projections by taskId/toolCallId. Jobs from earlier runs are never
  // adopted (their toolCallIds were never seen here), so unrelated residual
  // jobs cannot block this run. Lifecycle: running (job going) ->
  // unnotified (terminal observed, result notification turn not started)
  // -> notified (that turn started) -> done (that turn ended).
  type OwnedJob={toolCallId?:string;childSessionId?:string;seen:boolean;state:'running'|'unnotified'|'notified'|'done'};
  const backgroundJobs=new Map<string,OwnedJob>();
  const launchToolCallIds=new Set<string>();
  const notificationTurns=new Map<string,string>();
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
  const observeBackgroundJobs=(projection:any)=>{
    if(!projection||!Array.isArray(projection.backgroundJobs))return;
    const present=new Set<string>();
    for(const job of projection.backgroundJobs){
      const taskId=typeof job?.taskId==='string'?job.taskId:undefined;if(!taskId)continue;
      const toolCallId=typeof job.toolCallId==='string'?job.toolCallId:undefined;
      // A job started before this run cannot belong to it. Replayed tool
      // updates or a shared session snapshot may mention its toolCallId, but
      // an earlier background task must not keep this run open forever.
      const started=typeof job.startedAt==='number'?job.startedAt:typeof job.startedAt==='string'?Date.parse(job.startedAt):NaN;
      if(Number.isFinite(started)&&started<runStartedAt-500){backgroundJobs.delete(taskId);continue;}
      if(!backgroundJobs.has(taskId)&&!(toolCallId&&launchToolCallIds.has(toolCallId)))continue;
      present.add(taskId);
      let entry=backgroundJobs.get(taskId);
      if(!entry){entry={toolCallId,childSessionId:typeof job.childSessionId==='string'?job.childSessionId:undefined,seen:true,state:'running'};backgroundJobs.set(taskId,entry);}
      entry.seen=true;
      if(toolCallId)entry.toolCallId=toolCallId;
      if(typeof job.childSessionId==='string')entry.childSessionId=job.childSessionId;
      const status=job.status||job.state;
      if(typeof status==='string'&&terminalBackgroundStatuses.has(status)){if(entry.state==='running')entry.state='unnotified';}
      else if(entry.state==='unnotified')entry.state='running';
    }
    // Native drops the entry once the job and its notification are consumed.
    for(const [taskId,entry] of backgroundJobs)
      if(entry.seen&&!present.has(taskId)&&entry.state==='running')entry.state='unnotified';
  };
  const ownedBackgroundState=()=>{
    let running=false,unnotified=false;
    for(const entry of backgroundJobs.values()){if(entry.state==='running')running=true;else if(entry.state==='unnotified')unnotified=true;}
    return {running,unnotified};
  };
  const projectionStamp=(snapshot:any,projection:any,jobs:string)=>{
    return [projection?.turnCount,snapshot?.runtime?.eventSeq,projection?.currentTurnId,projection?.status,jobs].join('|');
  };
  const backgroundNotificationWorkId=(payload:any):string|undefined=>{
    const meta=payload?.originMeta;
    if(meta&&typeof meta==='object'&&typeof meta.workId==='string'&&meta.workId)return meta.workId;
    if(typeof payload?.input==='string'){const match=payload.input.match(/<task-id>\s*([^<\s]+)\s*<\/task-id>/);if(match)return match[1];}
    return undefined;
  };
  const matchNotificationTurn=(payload:any,turnId?:string)=>{
    const workId=backgroundNotificationWorkId(payload);
    const marked=typeof payload?.backgroundSource==='string'||workId!==undefined||(typeof payload?.input==='string'&&payload.input.includes('<task-notification>'));
    if(!marked)return;
    let taskId=workId&&backgroundJobs.has(workId)?workId:undefined;
    if(!taskId&&workId)for(const [id,entry] of backgroundJobs)if(entry.childSessionId===workId){taskId=id;break;}
    if(!taskId)for(const [id,entry] of backgroundJobs)if(entry.state==='unnotified'){taskId=id;break;}
    if(!taskId)return;
    backgroundJobs.get(taskId)!.state='notified';
    if(turnId)notificationTurns.set(turnId,taskId);
  };
  const trackToolEvent=(event:any,payload:any)=>{
    const part=payload?.part;
    const toolCallId=typeof payload?.toolCallId==='string'?payload.toolCallId:typeof part?.callID==='string'?part.callID:typeof part?.toolCallId==='string'?part.toolCallId:undefined;
    if(!toolCallId)return;
    const inputs=[payload?.input,part?.state?.input];
    if(inputs.some(input=>input&&typeof input==='object'&&input.run_in_background===true))launchToolCallIds.add(toolCallId);
    const toolName=payload?.toolName??part?.tool;
    for(const value of [payload?.result,payload?.error,part?.state?.output]){
      const text=zcodeToolText(value);if(!text)continue;
      // Native Agent launches asynchronously even when the input has no
      // run_in_background flag. Keep this run's approval handler attached.
      if((toolName==='Agent'||toolName==='Task'||toolName==='subagent')&&text.startsWith('Async agent launched successfully.')){
        launchToolCallIds.add(toolCallId);
      }
      const match=text.match(/running in background with ID:\s*(exec_[0-9a-fA-F-]{36,})/)||(launchToolCallIds.has(toolCallId)?text.match(/\b(exec_[0-9a-fA-F-]{36,})\b/):null);
      if(!match)continue;
      launchToolCallIds.add(toolCallId);
      if(!backgroundJobs.has(match[1]))backgroundJobs.set(match[1],{toolCallId,seen:false,state:'running'});
    }
  };
  const settleTerminal=async()=>{
    if(ending||checkingCompletion||steering||!terminal)return;
    const current=terminal;checkingCompletion=true;
    try{
      // turn.completed can land while the session/read projection still shows
      // this turn (or the next accepted input's turn) live, and it can also
      // land while a background job this run launched is still running: the
      // first turn ends at launch, and the job result arrives later as its
      // own notification turn. Finishing on that first terminal published
      // the launch progress text as the whole run's result, so re-read the
      // projection at a low rate until it settles:
      // - an owned background job still running waits however long it takes
      //   (its notification turn's events clear/replace this terminal);
      // - a live projection turn waits while the projection keeps changing;
      //   only a stagnant projection exhausts the attempt budget;
      // - a just-ended owned job waits briefly for its notification turn to
      //   start, then is done if the projection stays stable;
      // - leftover activity with no live turn gets the short residual budget.
      let snapshot:any;
      let quietPolls=0,unnotifiedStable=0,idleShellPolls=0,lastStamp:string|undefined,idleJobs:string|undefined;
      for(;;){
        snapshot=await connection!.request('session/read',{sessionId,contentProfile:'index'});
        // A guide can fall back to ZCode's own queue. Keep its process alive until
        // those inputs drain and their resulting turn ends instead of losing them.
        if(ending||terminal!==current||steering||pendingInputs.size)return;
        const projection=snapshot?.projection;
        observeBackgroundJobs(projection);
        const activity=sessionProjectionActivity(projection);
        const owned=ownedBackgroundState();
        const stampJobs=[...backgroundJobs.entries()].map(([taskId,entry])=>taskId+':'+entry.state).sort().join(',');
        const stamp=projectionStamp(snapshot,projection,stampJobs);
        if(lastStamp!==undefined&&stamp!==lastStamp){quietPolls=0;unnotifiedStable=0;}
        lastStamp=stamp;
        if(owned.running){
          // A service launched by an interactive turn can live indefinitely.
          // Keep the native process alive, releasing only our turn subscription.
          // Finished siblings can still be awaiting a notification. The
          // unnotified branch below cannot run while a server stays alive.
          // Give each job transition a fresh grace period for that notification.
          const idleShell=options.interactiveMain&&projection?.status==='idle'&&!activity.hard
            &&!projection.pendingPermissions?.length&&projection.target?.status!=='active'
            &&!projection.activeToolCalls?.some((tool:any)=>['pending','running'].includes(tool.status))
            &&[...backgroundJobs].every(([id,job])=>job.state!=='running'||
              projection.backgroundJobs?.some((row:any)=>row.taskId===id&&row.taskKind==='bash'&&row.status==='running'));
          idleShellPolls=idleShell?(idleJobs===stampJobs?idleShellPolls+1:1):0;
          idleJobs=stampJobs;
          if(idleShellPolls>terminalRecheckDefaults.residualAttempts)break;
        }else if(activity.hard){
          if(++quietPolls>terminalRecheckDefaults.hardAttempts)break;
        }else if(owned.unnotified){
          if(++unnotifiedStable>=terminalRecheckDefaults.notificationConfirmPolls){
            for(const entry of backgroundJobs.values())if(entry.state==='unnotified')entry.state='done';
            continue;
          }
        }else if(activity.busy){
          if(++quietPolls>terminalRecheckDefaults.residualAttempts)break;
        }else break;
        const wait=new AbortController();retryWait=wait;
        try{await delay(terminalRecheckDefaults.intervalMs,undefined,{signal:wait.signal});}
        catch{/* Aborted by a new turn, an interrupt or finish: the guards below decide. */}
        finally{if(retryWait===wait)retryWait=undefined;}
        if(ending||terminal!==current||steering)return;
      }
      const usage=await connection!.request('session/usage',{sessionId});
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
      const ownedAtEnd=ownedBackgroundState();
      reusable=!failed&&!stopped&&!ownedAtEnd.running&&!ownedAtEnd.unnotified&&!sessionProjectionActivity(snapshot.projection).busy;
      syncDesktop(stopped?'interrupted':failed?'error':'completed');
      write({type:'result',is_error:failed,result:failed?payload.error?.message||'ZCode 执行失败':payload.response||'',usage:zcodeUsageSnapshot(usage,snapshot.projection)});
      finish(failed?1:0);
    }catch(reason){if(!ending){ending=true;syncDesktop(stopped?'interrupted':current.failed?'error':'completed');write({type:'result',is_error:true,result:reason instanceof Error?reason.message:'ZCode 结果读取失败'});finish(1);}}
    finally{checkingCompletion=false;if(!ending&&terminal&&terminal!==current)void settleTerminal();}
  };
  const complete=(payload:any,failed=false,event?:any)=>{
    const turnId=event?nativeTurnId(event,payload):undefined;
    const seq=event&&typeof event.seq==='number'?event.seq:undefined;
    // A delayed terminal for a turn that is no longer live. Accepting it
    // would finish the current turn with the previous turn's result.
    if(turnId&&liveTurnId&&turnId!==liveTurnId)return;
    if(seq!==undefined&&liveTurnSeq!==undefined&&seq<liveTurnSeq)return;
    if(turnId&&notificationTurns.has(turnId)){
      const entry=backgroundJobs.get(notificationTurns.get(turnId)!);
      if(entry)entry.state='done';
      notificationTurns.delete(turnId);
    }
    terminal={payload,failed,turnId,seq};void settleTerminal();
  };
  const onEvent=(method:string,event:any)=>{
    if(method!=='session/event'||event.sessionId!==sessionId||ending)return;
    const payload=event.payload||{};
    if(typeof event.seq==='number'&&(eventSeq===undefined||event.seq>eventSeq))eventSeq=event.seq;
    trackToolEvent(event,payload);
    if(event.type==='turn.steerQueued'&&payload.pendingInputId)pendingInputs.add(payload.pendingInputId);
    if(event.type==='turn.steerDrained'){
      for(const id of steerDrainedInputIds(payload))pendingInputs.delete(id);
      if(terminal)void settleTerminal();
    }else if(event.type==='session.updated'&&Array.isArray(payload.pendingInputIds)){
      for(const id of payload.pendingInputIds)if(typeof id==='string')pendingInputs.delete(id);
      if(terminal)void settleTerminal();
    }
    if(event.type==='turn.started'){
      const startSeq=typeof event.seq==='number'?event.seq:undefined;
      const startTurnId=nativeTurnId(event,payload);
      // A start delayed from before the accepted terminal cannot reopen a
      // turn that already ended. A matching/later start clears the terminal
      // so the run waits for this turn's own terminal instead of finishing.
      if(!(terminal&&terminal.seq!==undefined&&startSeq!==undefined&&startSeq<terminal.seq)){
        liveTurnId=startTurnId;liveTurnSeq=startSeq;
        terminal=undefined;retryWait?.abort();
        matchNotificationTurn(payload,startTurnId);
      }
    }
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
    if(event.type==='turn.completed'||event.type==='turn.failed')complete(payload,event.type==='turn.failed'||payload.resultType?.startsWith('error'),event);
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
    // A Gemini-delegated task or a workflow step gets only the peer-only
    // descriptor. It replaces (never adds to) the general subagent server, so a
    // scoped child cannot recover the control tools its policy removed. A missing
    // peer script makes the list empty rather than falling back to the general one.
    mcpServers=(options.peerOnlyMcpThreadId?peerOnlyMcpServers(options.peerOnlyMcpThreadId,undefined,options.peerProof):subagentMcpServers(options.parentThreadId,options.subagentMcp,options.peerProof)).map(server=>({...server,isolation:'session',alwaysLoad:true}));
    // The peer-only identity must never reach the process environment. That env is
    // the CLI's process-wide default parent binding: with it set, every session in
    // this shared connection would carry a general dispatch surface even though the
    // session descriptor offers only peer tools. So a peer-only run opens (or
    // reuses) a connection without the general parent binding, and the dedicated
    // identity stays in the session descriptor alone. Ordinary and native-schedule
    // runs keep passing their parent, and a missing peer script leaves the
    // descriptor empty rather than restoring the general one.
    //
    // Not passing the value is not enough on its own: agentChildEnvironment()
    // copies the gateway's own environment and execa extends it again, so an
    // ambient CODEX_MOBILE_CONTROL_PARENT_THREAD_ID in the host would leak into
    // the CLI and become its default parent for this connection. An undefined
    // entry is how execa deletes an inherited key; the process's own environment
    // is never modified.
    const processParentThreadId=options.peerOnlyMcpThreadId?undefined:options.parentThreadId;
    const suppressInheritedParent=options.peerOnlyMcpThreadId?{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:undefined as unknown as string}:undefined;
    const selectedModel=modelRef(options.model,options.effort);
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
    },launch,{parentThreadId:processParentThreadId,signal:lifecycle.signal,reuseKey:options.session?residentKey(options,options.session,mcpServers):undefined,
      suppressEnv:suppressInheritedParent,providerId:selectedModel.providerId});
    connection=opened.connection;resident=opened.resident;detachAbort=opened.detachAbort;syncAccount=opened.syncAccount;connection.onEvent=onEvent;connection.onExit=reason=>{if(!ending)error(reason);};
    if(stopped){ending=true;finish(0);return;}
    if(sessionId){if(!resident?.ready)await resumeWorkspace();}
    else{
      sessionId='sess_'+randomUUID();
      await connection.request('session/create',{sessionId,workspace:workspace(options.cwd),persistence:'immediate',titleGenerationEnabled:false,model:selectedModel,...(mcpServers.length?{mcpServers}:{})});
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
        // Releasing the bridge lease cleared ready. A resumed session can
        // still be evicted between resume and setMode on the same socket.
        if(!resident||!options.session||(reason as {code?:number}).code!==-32004)throw reason;
        // Native resident pools can evict an idle session without dropping the
        // socket. Restore it before submission; never retry a written prompt.
        if(effort>0)throw reason;
        resident.ready=false;
        await connection!.request('session/resume',{sessionId,workspace:workspace(effectiveWorkspace),...(mcpServers.length?{mcpServers}:{})});
        await connection!.request('session/subscribe',{sessionId,deliveryKind:'desktop-continuous'});
        recoveredSession=true;
        await connection!.request('session/setMode',{sessionId,mode});
      }
      if(resident)resident.mode=mode;
    })();
    const subscribeJob=resident?.ready?Promise.resolve():connection.request('session/subscribe',{sessionId,deliveryKind:'desktop-continuous'});
    const [modeOutcome, subscribeOutcome]=await Promise.all([modeJob.then(()=>null,error=>error),subscribeJob.then(()=>null,error=>error)]);
    if(modeOutcome)throw modeOutcome;
    if(subscribeOutcome&&!(recoveredSession&&(subscribeOutcome as {code?:number}).code===-32004))throw subscribeOutcome;
    if(resident)resident.ready=true;
    if(stopped){ending=true;finish(0);return;}
    // An explicit modelSelection switches the session's model and persists for
    // later desktop turns. When the command did not change the model, inherit
    // the session's current one so a queued phone message cannot silently
    // re-point a desktop session to another provider.
    const attempt=connection.attemptSend({sessionId,content:options.prompt,inputId:randomUUID(),
      ...(options.inheritSessionModel?{}:{modelSelection:selectedModel}),
      ...(options.images?.length?{attachments:options.images.map(image=>({kind:'image',localPath:image.absolutePath,mimeType:image.mime,filename:image.name,sizeBytes:image.size}))}:{})});
    dispatchPhase=attempt.phase;dispatchError=attempt.error;settleDispatch();
    await attempt.request;
    if(!ending)syncDesktop('running');
  })().catch(error);});
  return {stdout,stderr,promptDispatch:dispatch.promise,then:done.then.bind(done),get pid(){return connection?.child.pid;},
    async steer(prompt:string,images:RunOptions['images']=[],requestId?:string,model?:string,effort?:string,options?:{noPreempt?:boolean}){
      if(ending||stopped||!connection||!sessionId)throw Error('当前 ZCode 轮次不可引导，消息仍保留在队列中');
      steering++;
      try{
        // The pick rides this guide as modelSelection. session/setModel here
        // cancelled the request the running turn was awaiting and killed it.
        const selection=zcodeMessageSelection(model,effort);
        if('selection' in selection&&isAccountProvider(selection.selection.providerId))await syncAccount?.();
        const commandId=requestId||randomUUID(),afterSeq=eventSeq;
        let result:any;
        try{
          result=await connection.request('v4/command',{commandId,clientId:'codex-mobile-control',sessionId,type:'sendText',issuedAt:Date.now(),payload:{text:prompt,requestedDelivery:'guide',inputOrigin:'mobile',...('selection' in selection?{modelSelection:selection.selection}:{}),...(images?.length?{attachments:images.map(image=>({ref:image.absolutePath,mime:image.mime,fileName:image.name,bytes:image.size}))}:{})}});
        }catch(cause){throw new SubmissionFailure('uncertain','ZCode 引导结果待确认，请检查会话后再重试',{cause});}
        const delivery=await zcodeGuideDelivery(connection.request.bind(connection),sessionId,commandId,result,afterSeq);
        // A queued admission would otherwise wait for this turn to end. Promote
        // it the same way a desktop guide does: sendQueuedNow preempts the turn.
        // Peer guidance must never preempt the target's own work, so it stops at
        // the native queue and reports that state instead.
        if(delivery==='queue'&&!options?.noPreempt){
          if(await promoteQueuedZcodeGuide(connection.request.bind(connection),sessionId,`queue_${commandId}`))return 'guide';
        }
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
