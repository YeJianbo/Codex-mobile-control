import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import WebSocket from 'ws';
import {setTimeout as delay} from 'node:timers/promises';
import {appHome} from './paths.js';
import {SubmissionFailure} from './submissionErrors.js';


type Request=(method:string,params:Record<string,unknown>)=>Promise<any>;
type ReverseRequest=(method:string,params:any)=>Promise<any>;

/** `zcode::<encoded provider>/<encoded model>` → the runtime's model ref.
 * Callers mix prefixed picker ids with raw refs; strip the namespace here so
 * a prefixed id can never leak into providerId (it would route nowhere and
 * silently fall back to another model). */
export function zcodeModelRef(model:string,effort?:string){
  const raw=model.replace(/^zcode::/,'');
  const slash=raw.indexOf('/');if(slash<1||slash===raw.length-1)throw Error('ZCode 模型引用无效，请刷新模型目录');
  return {providerId:decodeURIComponent(raw.slice(0,slash)),modelId:decodeURIComponent(raw.slice(slash+1)),...(effort?{options:{reasoningLevel:effort}}:{})};
}

/**
 * The composer's pick for one message. ZCode carries it as `modelSelection`
 * in the sendText payload, which applies to that input alone.
 *
 * A `session/setModel` while a turn runs CANCELS the model request in flight
 * ("Model request was cancelled.") — the turn dies and the reply vanishes.
 * That is why the pick must never be pushed onto session state mid-turn; only
 * idle sessions may have their selection changed in place.
 */
export function zcodeMessageSelection(model?:string,effort?:string):{selection:any}|{}{
  if(!model)return {};
  return {selection:zcodeModelRef(model,effort||undefined)};
}

/** Idle-only: persist the pick on the session so the next turn uses it. */
export async function applyZcodeSelectionIdle(request:Request,sessionId:string,current:any,model?:string,effort?:string):Promise<void>{
  if(!model)return;
  const ref=zcodeModelRef(model,effort||undefined);
  const same=current?.providerId===ref.providerId&&current?.modelId===ref.modelId
    &&(ref.options?.reasoningLevel?current?.options?.reasoningLevel===ref.options.reasoningLevel:true);
  if(same)return;
  await request('session/setModel',{sessionId,model:ref,persistAsWorkspaceLastUsed:false});
}

/** v3.17 inputAccepted.delivery describes admission, not where a guide is injected. */
export async function zcodeGuideDelivery(request:Request,sessionId:string,commandId:string,result:any,afterSeq?:number):Promise<'guide'|'queue'|'startNow'>{
  if(!['accepted','duplicate'].includes(result?.status))throw Error(result?.message||`ZCode 未接受引导消息（${result?.reasonCode||result?.status||'未知状态'}）`);
  const receipt=result.result||result.admission||result.intent||result.inputIntent||{};
  const admitted=receipt.admittedDelivery||receipt.delivery?.admitted;
  if(['guide','queue','startNow'].includes(admitted))return admitted;
  if(receipt.delivery==='guide'||receipt.delivery==='startNow')return receipt.delivery;
  // Both a current-turn inbox and a deferred next turn return "queue". Resolve
  // this command's intent from native events, including an already-drained guide.
  try{
    const {events}=await request('session/events',{sessionId,...(afterSeq===undefined||result.status==='duplicate'?{}:{afterSeq})});
    let delivery:'guide'|'queue'|'startNow'|undefined;
    for(const event of events){
      const payload=event.payload||{};
      const inputs=event.type==='turn.steerDrained'?payload.drainedInputs||[]:[payload];
      for(const input of inputs){
        const intent=input.intent||{};
        if(intent.sourceCommandId!==commandId&&(!receipt.inputId||input.inputId!==receipt.inputId&&input.pendingInputId!==receipt.inputId))continue;
        const value=intent.admittedDelivery||input.admittedDelivery||input.delivery;
        if(['guide','queue','startNow'].includes(value))delivery=value;
      }
    }
    if(delivery)return delivery;
    throw Error('原生事件缺少本次消息的投递回执');
  }catch(cause){
    // Submission already succeeded. Never put it back into the automatic send queue.
    throw new SubmissionFailure('uncertain','ZCode 已接收消息，实际投递结果待确认，请检查会话后再重试',{cause});
  }
}
export type RuntimeOperation=<T>(cwd:string,operation:(request:Request)=>Promise<T>,sessionId?:string,reverse?:ReverseRequest)=>Promise<T|null>;
const workspaceKey=(cwd:string)=>process.platform==='win32'?path.resolve(cwd).toLowerCase():path.resolve(cwd);
const containsWorkspace=(root:string,cwd:string)=>{const relative=path.relative(workspaceKey(root),workspaceKey(cwd));return relative===''||relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);};

/**
 * Pick the workspace a shared runtime actually owns: exact registration first,
 * then the registered parent of a nested path (launch/scratch subdirectories).
 * The CLI host routes model requests by exact workspace match, so a session
 * must be initialized with the owner's registered path — a child path such as
 * `<repo>\codex` would register fine but then fail every model request with
 * -32602 "Request workspace is not owned by this CLI". Ownership validation
 * stays intact: this only routes to a workspace a runtime already registered.
 */
export function pickOwnedZcodeWorkspace(cwd:string,runtimes:{cwd:string}[]):string|undefined{
  if(!runtimes.length)return undefined;
  const target=workspaceKey(cwd);
  const exact=runtimes.find(row=>workspaceKey(row.cwd)===target);
  if(exact)return exact.cwd;
  const owner=runtimes.filter(row=>containsWorkspace(row.cwd,cwd)).sort((a,b)=>workspaceKey(b.cwd).length-workspaceKey(a.cwd).length)[0];
  return owner?.cwd;
}
/** Best-effort resolution: any failure keeps the caller's original cwd.
 * Successful resolutions cache briefly so a burst of queued messages does not
 * re-probe the backend status socket for every one of them. Failed probes are
 * negative-cached even more briefly: a half-dead bridge must not stall every
 * send for the full handshake+status timeout. */
const resolvedWorkspaceCache=new Map<string,{value:string;at:number}>();
const resolvedWorkspaceTtlMs=60_000;
const failedWorkspaceProbe=new Map<string,number>();
const failedWorkspaceProbeTtlMs=10_000;
export async function resolveZcodeWorkspaceCwd(cwd:string):Promise<string>{
  const key=workspaceKey(cwd),cached=resolvedWorkspaceCache.get(key);
  if(cached&&Date.now()-cached.at<resolvedWorkspaceTtlMs)return cached.value;
  const failedAt=failedWorkspaceProbe.get(key);
  if(failedAt!==undefined&&Date.now()-failedAt<failedWorkspaceProbeTtlMs)return cwd;
  try{
    const endpoint=await sharedRuntimeEndpoint();if(!endpoint)return cwd;
    const status=await probeRuntimeStatus(endpoint);if(!status)return cwd;
    // Sleeping bridges still own their workspace registration (the backend
    // keeps the entry and wakes it on attach), so only closed rows are stale.
    const runtimes=(status.runtimes||[]).filter((row:any)=>typeof row.cwd==='string'&&path.isAbsolute(row.cwd));
    const owned=pickOwnedZcodeWorkspace(cwd,runtimes);
    if(!owned)return cwd;
    failedWorkspaceProbe.delete(key);
    resolvedWorkspaceCache.set(key,{value:owned,at:Date.now()});
    if(resolvedWorkspaceCache.size>32)resolvedWorkspaceCache.delete(resolvedWorkspaceCache.keys().next().value as string);
    return owned;
  }catch{
    failedWorkspaceProbe.set(key,Date.now());
    if(failedWorkspaceProbe.size>64)failedWorkspaceProbe.delete(failedWorkspaceProbe.keys().next().value as string);
    return cwd;
  }
}

/**
 * Promote a guide that ZCode admitted to its own queue instead of injecting it
 * into the running turn.
 *
 * A guide tap means "do this now". ZCode's native sendQueuedNow preempts the
 * active turn and promotes exactly that queue item, and unlike a bare
 * session/stop it keeps queue auto-drain alive — the abort carries
 * preserveQueueAutoDrainOnCancel, so the promoted input is the one that starts.
 * Admission ids are deterministic (`queue_<commandId>`, also recorded as the
 * intent's queueItemId in ZCode's session_input ledger), so the caller can pass
 * it without a projection round trip.
 */
export async function promoteQueuedZcodeGuide(request:Request,sessionId:string,queueItemId:string,commandId:string=randomUUID()):Promise<boolean>{
  try{
    const result=await request('v4/command',{commandId,clientId:'codex-mobile-control',sessionId,type:'sendQueuedNow',issuedAt:Date.now(),payload:{queueItemId}});
    return ['accepted','duplicate'].includes(result?.status);
  }catch{return false;}
}

/** A stop acknowledgement precedes native cleanup; only its projection confirms completion. */
export async function stopZcodeSession(request:Request,sessionId:string,expectedTurnId?:string){  const read=async()=>{
    const projection=(await request('session/read',{sessionId,contentProfile:'index'}))?.projection;
    if(projection?.sessionId!==sessionId||!['idle','running','waiting','blocked','paused','completed','error','interrupted','cancelled'].includes(projection.status))throw Error('ZCode 返回的会话状态不匹配，未确认停止');
    return projection;
  };
  const running=(projection:any)=>['running','waiting','blocked'].includes(projection.status);
  const before=await read();
  if(expectedTurnId&&running(before)&&before.currentTurnId!==expectedTurnId)throw Error('ZCode 已切换到其他轮次，未停止');
  // session/stop only pauses a native goal while a prompt is active. Pause it
  // explicitly as well when the scheduler is between turns.
  if(before.target?.status==='active')await request('session/goal',{sessionId,action:'pause'});
  if(!running(before)&&before.target?.status!=='active')return before;
  await request('session/stop',{sessionId});
  const until=Date.now()+5000;
  do{
    const projection=await read();
    if(!running(projection)&&projection.target?.status!=='active')return projection;
    if(before.currentTurnId&&projection.currentTurnId&&before.currentTurnId!==projection.currentTurnId)throw Error('ZCode 已开始新的轮次，请刷新后再停止');
    await delay(100);
  }while(Date.now()<until);
  throw Error('ZCode 尚未确认任务已停止，请稍后重试');
}

const bridgeConfigPath=()=>process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG||path.join(appHome(),'zcode-bridge','config.json');
const readBridgeJson=async (file:string)=>{try{return JSON.parse(await fs.readFile(file,'utf8'));}catch{return null;}};
const processAlive=(pid:unknown)=>{if(typeof pid!=='number'||pid<=0)return false;try{process.kill(pid,0);return true;}catch{return false;}};
/**
 * The shared backend exits by itself after a minute without clients, and only the
 * ZCode CLI proxy spawned by the desktop app used to bring it back. Without it
 * every attached-runtime operation (guiding or stopping a desktop-owned turn,
 * subagent control, native goals) returned null, so the phone answered
 * "共享后端不可用，消息仍保留在队列中" and the message never left the queue.
 * Sends that need a runtime now restart the backend the same way the proxy does.
 */
async function startSharedBackend(configPath:string){
  const config=await readBridgeJson(configPath);
  if(typeof config?.proxyPath!=='string'||!path.isAbsolute(config.proxyPath))return;
  const backend=path.join(path.dirname(config.proxyPath),'zcode-shared-backend.mjs');
  const {spawn}=await import('node:child_process');
  spawn(process.execPath,[backend,'--serve',configPath],{detached:true,windowsHide:true,stdio:'ignore'}).unref();
  for(let attempt=0;attempt<30;attempt++){
    await delay(100);
    const endpoint=await readBridgeJson(path.join(path.dirname(configPath),'endpoint.json'));
    if(processAlive(endpoint?.pid))return;
  }
}

/** `ensure` restarts the backend a send depends on; status probes never spawn one. */
async function sharedRuntimeEndpoint(ensure=false){
  const configPath=bridgeConfigPath();
  const endpointPath=path.join(path.dirname(configPath),'endpoint.json');
  let endpoint:any;
  try{
    const config=JSON.parse(await fs.readFile(configPath,'utf8'));
    if(config.enabled!==true)return null;
    endpoint=await readBridgeJson(endpointPath);
    if(ensure&&!processAlive(endpoint?.pid)){
      await startSharedBackend(configPath);
      endpoint=await readBridgeJson(endpointPath);
    }
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
  if(!endpoint)return null;
  if(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint.url)||typeof endpoint.token!=='string'||endpoint.token.length<32)throw Error('ZCode 共享端点无效');
  return endpoint;
}
async function openRuntimeSocket(endpoint:{url:string;token:string}){
    const socket=new WebSocket(endpoint.url,{headers:{Authorization:'Bearer '+endpoint.token},handshakeTimeout:1500,perMessageDeflate:false});
    socket.on('error',()=>{});
    try{await new Promise<void>((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);socket.once('close',()=>reject(Error('ZCode 共享连接关闭')));});return socket;}
    catch(error){socket.terminate();throw error;}
}
const receiveRuntimeState=(socket:WebSocket,send:unknown)=>new Promise<any>((resolve,reject)=>{
    const cleanup=()=>{clearTimeout(timer);socket.off('message',message);socket.off('close',closed);socket.off('error',failed);};
    const failed=(error:Error)=>{cleanup();reject(error);};
    const closed=()=>failed(Error('ZCode 共享连接关闭'));
    const message=(data:WebSocket.RawData)=>{let value:any;try{value=JSON.parse(data.toString());}catch{return;}
      if(value.type!=='status'&&value.type!=='attached')return;cleanup();resolve(value);};
    const timer=setTimeout(()=>failed(Error('ZCode 共享状态读取超时')),3000);
    socket.on('message',message);socket.once('close',closed);socket.once('error',failed);socket.send(JSON.stringify(send));
});
async function runtimeStatus(endpoint:{url:string;token:string}){
  let statusSocket:WebSocket;
  try{statusSocket=await openRuntimeSocket(endpoint);}catch(error){if((error as NodeJS.ErrnoException).code==='ECONNREFUSED')return null;throw error;}
  try{return await receiveRuntimeState(statusSocket,{type:'status'});}finally{statusSocket.close();}
}
// Only read probes share the in-flight status request. Each attachment still
// selects and verifies its own owner, and sends always fetch fresh state.
const runtimeProbes=new Map<string,Promise<any>>();
function probeRuntimeStatus(endpoint:{url:string;token:string}){
  const key=JSON.stringify([bridgeConfigPath(),endpoint.url,endpoint.token]);
  const current=runtimeProbes.get(key);
  if(current)return current;
  const probe=runtimeStatus(endpoint).finally(()=>runtimeProbes.delete(key));
  runtimeProbes.set(key,probe);
  return probe;
}
/** Inspect live runtimes without waking sleeping projects or starting a backend. */
export async function zcodeRuntimeWorkspaces():Promise<{cwd:string;providerConfigFile?:string}[]>{
  const endpoint=await sharedRuntimeEndpoint();if(!endpoint)return [];
  const status=await probeRuntimeStatus(endpoint);
  return (status?.runtimes||[]).filter((row:any)=>row.pid>0&&typeof row.cwd==='string'&&path.isAbsolute(row.cwd)).map((row:any)=>({cwd:row.cwd,providerConfigFile:typeof row.providerConfigFile==='string'&&path.isAbsolute(row.providerConfigFile)?row.providerConfigFile:undefined}));
}

/** Attach only to the original workspace runtime. Never resume a second copy to stop it. */
export const withZcodeRuntime:RuntimeOperation=(cwd,operation,sessionId,reverse)=>attachZcodeRuntime(cwd,operation,sessionId,reverse,true);

/** Status-probe variant of withZcodeRuntime: never starts the shared backend.
 * A closed desktop app must keep reporting "no runtime", not wake one up. */
export const probeZcodeRuntime:RuntimeOperation=(cwd,operation,sessionId)=>attachZcodeRuntime(cwd,operation,sessionId,undefined,false);

async function attachZcodeRuntime(cwd:string,operation:(request:Request)=>Promise<any>,sessionId:string|undefined,reverse:ReverseRequest|undefined,ensure:boolean){
  const endpoint=await sharedRuntimeEndpoint(ensure);if(!endpoint)return null;
  const status=await (ensure?runtimeStatus(endpoint):probeRuntimeStatus(endpoint));if(!status)return null;
  // Scratch projects are children of the desktop runtime's cwd. Attach to an
  // existing owner rather than creating a second runtime at the scratch path.
  const candidates=(status.runtimes||[]).filter((row:any)=>row.pid>0&&containsWorkspace(row.cwd,cwd)).sort((a:any,b:any)=>workspaceKey(b.cwd).length-workspaceKey(a.cwd).length);
  const runtime=(sessionId?candidates.find((row:any)=>row.activeSessions?.includes(sessionId)):undefined)||candidates[0];
  if(!runtime)return null;
  const socket=await openRuntimeSocket(endpoint);
  const pending=new Map<string,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const fail=(error:Error)=>{for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(error);}pending.clear();};
  socket.on('close',()=>fail(Error('ZCode 共享运行时已关闭')));socket.on('error',fail);
  try{
    const attached=await receiveRuntimeState(socket,{type:'attach',role:'gateway',cwd:runtime.cwd});
    // The runtime may have been reclaimed between the status and attach calls.
    if(attached.pid!==runtime.pid)throw Error('ZCode 运行时已更换，请刷新后重试');
    socket.on('message',data=>{
      let value:any;try{value=JSON.parse(data.toString());}catch{return;}
      if(value.method){
        if(reverse&&value.id!==undefined)void reverse(value.method,value.params||{}).then(
          result=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({id:value.id,result}));},
          ()=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({id:value.id,error:{code:-32601,message:'账号刷新不支持此交互：'+value.method}}));},
        );
        return;
      }
      const entry=pending.get(String(value.id));if(!entry)return;
      pending.delete(String(value.id));clearTimeout(entry.timer);
      if(value.error){const error=Object.assign(Error(value.error.message||'ZCode 请求失败'),{code:value.error.code});entry.reject(error);}
      else entry.resolve(value.result);
    });
    let sequence=0;
    return await operation((method,params)=>new Promise((resolve,reject)=>{
      // A cold session can take more than ten seconds to load its projection.
      const timeoutMs=method==='session/lifecycle/ensureReady'||method==='session/resume'?30000:10000;
      const id='subagent-'+(++sequence),timer=setTimeout(()=>{pending.delete(id);reject(Error('ZCode 子代理操作超时'));},timeoutMs);
      pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));
    }));
  }finally{fail(Error('ZCode 子代理连接已关闭'));socket.close();}
};

