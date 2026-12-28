import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {PickerModel} from './modelCatalog.js';
import type {DesktopMediaInput} from './imageUploads.js';
import {agyProcess} from './agyProcess.js';
import {SubmissionFailure} from './submissionErrors.js';
import {agyBaselineContextWindow,normalizeAgyModel} from './agySessionTokens.js';
import {agyWorkerCall} from './historyWorkers.js';
import {rustRead} from './rustRead.js';
import {agyDesktopContextUsage,type AgyDesktopContextBreakdown} from './agyDesktopContext.js';

// AGY Desktop native send. The desktop app's language server exposes an
// `agentapi` subcommand (get-conversation-metadata / send-message) that reaches
// conversations of the desktop's own logged-in account — no CLI resume, no
// second writer: the desktop process keeps owning the conversation and its
// trajectory. Protocol adapted from whzxc/agent-remote-control (MIT License,
// Copyright (c) 2026 whzxc), native/src/agents/antigravity.rs: the metadata
// probe must precede send-message (unknown ids would create phantom brain
// directories) and the response's sendMessage.recipientId must echo the target
// conversation. The address/CSRF contract follows the desktop's own sidecar SDK:
// each language server start registers ~/.gemini/antigravity/daemon/hub_<port>.json
// with {pid, httpPort, csrfToken}, and children receive them as
// ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN.
const desktopRoot=()=>path.join(process.env.USERPROFILE||os.homedir(),'.gemini','antigravity');
const daemonDir=()=>path.join(desktopRoot(),'daemon');
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type AgyDesktopHost={address:string;csrfToken:string;executable:string};
function lsExecutable():string{
  const override=process.env.CODEX_MOBILE_CONTROL_AGY_DESKTOP_LS;
  if(override&&fs.existsSync(override))return override;
  const local=process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local');
  const candidates=[
    path.join(local,'Programs','antigravity','resources','bin','language_server.exe'),
    // macOS packaging (ARC's discovery order) so a mac gateway keeps working.
    '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
  ];
  return candidates.find(candidate=>fs.existsSync(candidate))||candidates[0]!;
}
function alive(pid:number){
  try{process.kill(pid,0);return true;}catch{return false;}
}
// Newest registration with a live pid wins; hub files persist after the language
// server exits, so the pid check is what separates a running desktop from a
// stale registration. Returns null when the desktop host is not running —
// callers turn that into a recoverable error instead of a CLI fallback.
export function agyDesktopHost():AgyDesktopHost|null{
  const registrations:{name:string;at:number}[]=[];
  try{
    const directory=daemonDir();
    for(const name of fs.readdirSync(directory)){
      if(!/^(?:hub|ls)_\S+\.json$/.test(name))continue;
      try{registrations.push({name,at:fs.statSync(path.join(directory,name)).mtimeMs});}catch{/* a registration may disappear while scanning */}
    }
  }catch{return null;}
  registrations.sort((a,b)=>b.at-a.at||b.name.localeCompare(a.name));
  for(const {name} of registrations){
    try{
      const parsed=JSON.parse(fs.readFileSync(path.join(daemonDir(),name),'utf8')) as {pid?:number;httpPort?:number;csrfToken?:string};
      if(typeof parsed.pid!=='number'||!Number.isFinite(parsed.pid)||!alive(parsed.pid))continue;
      if(typeof parsed.httpPort!=='number'||parsed.httpPort<=0||typeof parsed.csrfToken!=='string'||!parsed.csrfToken)continue;
      return {address:`localhost:${parsed.httpPort}`,csrfToken:parsed.csrfToken,executable:lsExecutable()};
    }catch{continue;}
  }
  return null;
}
// Read-only status probing (currentThreadStatus) reads live registrations in
// the reader process and reuses one probe for a fixed 250ms window from the
// moment it was taken — hits never extend it, so continuous requests cannot
// keep a stale registration alive. A timeout or unavailable reader is treated
// as an unknown host and never falls back to synchronous directory reads.
// Write and launch paths still call agyDesktopHost() directly and never reuse
// this snapshot's token.
const agyDesktopStatusHostReuseMs=250;
let agyDesktopStatusHostCache:{key:string;at:number;value:AgyDesktopHost|null}|undefined;
const agyDesktopStatusHostFlights=new Map<string,Promise<AgyDesktopHost|null>>();
type RustStatusHostCandidate={name:string;mtimeMs:number;pid:number;httpPort?:number;csrfToken?:string};
type RustStatusHostToken={pid:number;httpPort:number;csrfToken:string};
async function agyDesktopHostForStatusRust(directory:string):Promise<AgyDesktopHost|null>{
  try{
    const rows=await rustRead<RustStatusHostCandidate[]>('agy_status',{kind:'host',directory});
    if(!Array.isArray(rows))return null;
    const registrations=rows.flatMap(row=>{
      if(!row||typeof row!=='object')return [];
      const {name,mtimeMs,pid,httpPort,csrfToken}=row;
      if(typeof name!=='string'||typeof mtimeMs!=='number'||!Number.isFinite(mtimeMs)||typeof pid!=='number'||!Number.isFinite(pid))return [];
      return [{name,mtimeMs,pid,httpPort,csrfToken}];
    });
    registrations.sort((a,b)=>b.mtimeMs-a.mtimeMs||b.name.localeCompare(a.name));
    for(const entry of registrations){
      if(!alive(entry.pid))continue;
      let token:RustStatusHostToken|null;
      if(registrations.length===1&&typeof entry.httpPort==='number'&&Number.isFinite(entry.httpPort)&&typeof entry.csrfToken==='string'&&entry.csrfToken){
        token={pid:entry.pid,httpPort:entry.httpPort,csrfToken:entry.csrfToken};
      }else{
        const reply=await rustRead<RustStatusHostToken|null>('agy_status',{kind:'host',directory,name:entry.name});
        if(reply===undefined)return null;
        if(!reply||typeof reply!=='object')continue;
        token=reply;
      }
      if(typeof token.pid!=='number'||!Number.isFinite(token.pid)||!alive(token.pid))continue;
      if(typeof token.httpPort!=='number'||token.httpPort<=0||typeof token.csrfToken!=='string'||!token.csrfToken)continue;
      return {address:`localhost:${token.httpPort}`,csrfToken:token.csrfToken,executable:lsExecutable()};
    }
    return null;
  }catch{return null;}
}
export function agyDesktopHostForStatusAsync():Promise<AgyDesktopHost|null>{
  const directory=daemonDir();
  const key=[directory,process.env.CODEX_MOBILE_CONTROL_AGY_DESKTOP_LS||'',process.env.LOCALAPPDATA||''].join('\0');
  const now=Date.now();
  if(agyDesktopStatusHostCache&&agyDesktopStatusHostCache.key===key&&now-agyDesktopStatusHostCache.at<agyDesktopStatusHostReuseMs){
    return Promise.resolve(agyDesktopStatusHostCache.value);
  }
  const existing=agyDesktopStatusHostFlights.get(key);
  if(existing)return existing;
  let reading!:Promise<AgyDesktopHost|null>;
  reading=agyDesktopHostForStatusRust(directory)
    .then(value=>{
      agyDesktopStatusHostCache={key,at:now,value};
      return value;
    })
    .finally(()=>{
      if(agyDesktopStatusHostFlights.get(key)===reading)agyDesktopStatusHostFlights.delete(key);
    });
  agyDesktopStatusHostFlights.set(key,reading);
  return reading;
}
// The desktop's own main program, located only under trusted install roots
// (the per-user LOCALAPPDATA\Programs layout the Windows installer uses, plus
// the system Program Files roots): never PATH, the working directory, or a
// stray `agy` CLI, so launching can never mistake the CLI or a planted binary
// for the desktop app. The language_server sidecar is spawned by this main
// program, not launched directly.
function agyDesktopExecutable():string|undefined{
  const candidates:string[]=[];
  if(process.platform==='win32'){
    const local=process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local');
    candidates.push(
      path.join(local,'Programs','antigravity','Antigravity.exe'),
      path.join(process.env.ProgramFiles||'C:\\Program Files','Antigravity','Antigravity.exe'),
      path.join(process.env['ProgramFiles(x86)']||'C:\\Program Files (x86)','Antigravity','Antigravity.exe'),
    );
  }else if(process.platform==='darwin'){
    candidates.push('/Applications/Antigravity.app/Contents/MacOS/Antigravity');
  }else{
    candidates.push('/usr/bin/antigravity','/usr/local/bin/antigravity');
  }
  for(const candidate of candidates){try{if(fs.statSync(candidate).isFile())return candidate;}catch{/* not installed at this root */}}
  return undefined;
}
export function agyDesktopInstalled():boolean{return Boolean(agyDesktopExecutable());}
const agyDesktopStartTimeoutMs=45000;
let agyDesktopHostStart:Promise<AgyDesktopHost>|undefined;
// Explicit, caller-driven launch only (the phone's start action and real sends):
// status/catalog probes call agyDesktopHost()/agyDesktopHostForStatusAsync() and
// must never reach this. Concurrent callers share one launch, the promise is
// dropped as soon as it settles so a failed launch can be retried, and
// readiness is the same live registration check every other path uses.
async function startAgyDesktopHost():Promise<AgyDesktopHost>{
  const executable=agyDesktopExecutable();
  if(!executable)throw new SubmissionFailure('not_started','电脑未安装 Antigravity 桌面端：请先安装桌面端后重试');
  let launchError:Error|undefined;
  let child:ReturnType<typeof spawn>;
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^CODEX_|^ELECTRON_RUN_AS_NODE$|^NODE_OPTIONS$/i.test(key)));
  try{child=spawn(executable,[],{env,cwd:path.dirname(executable),detached:true,stdio:'ignore',shell:false,windowsHide:false});}
  catch(error){throw new SubmissionFailure('not_started',`Antigravity 桌面端启动失败：${String((error as Error).message).slice(0,200)}；请在电脑上打开 Antigravity 后重试`,{cause:error});}
  child.on('error',error=>{launchError=error;});
  child.unref();
  const deadline=Date.now()+agyDesktopStartTimeoutMs;
  for(;;){
    // Registration is written before the language server can handle sends.
    const host=agyDesktopHost();
    if(host&&await desktopConfigs().then(()=>true,()=>false))return host;
    if(launchError)throw new SubmissionFailure('not_started',`Antigravity 桌面端启动失败：${launchError.message.slice(0,200)}；请在电脑上打开 Antigravity 后重试`,{cause:launchError});
    const remaining=deadline-Date.now();
    if(remaining<=0)break;
    await new Promise(resolve=>setTimeout(resolve,Math.min(500,remaining)));
  }
  throw new SubmissionFailure('not_started','Antigravity 桌面端启动后 45 秒内未就绪：请稍后重试；若桌面端已打开，请进入任一会话后重试');
}
export function ensureAgyDesktopHost():Promise<AgyDesktopHost>{
  if(agyDesktopHostStart)return agyDesktopHostStart;
  const online=agyDesktopHost();if(online)return Promise.resolve(online);
  agyDesktopHostStart=startAgyDesktopHost().finally(()=>{agyDesktopHostStart=undefined;});
  return agyDesktopHostStart;
}
function agyAgentApiEnvironment(host:AgyDesktopHost):Record<string,string>{
  // A hand-picked environment, not a filtered copy: gRPC dials honor proxy
  // variables, and a system proxy (e.g. Clash on 127.0.0.1) resets the loopback
  // connect — the desktop host is loopback-only and must never be proxied.
  const environment:Record<string,string>={ANTIGRAVITY_LS_ADDRESS:host.address,ANTIGRAVITY_CSRF_TOKEN:host.csrfToken,NO_PROXY:'*',no_proxy:'*'};
  for(const key of ['PATH','SystemRoot','TEMP','TMP','USERPROFILE','HOME','APPDATA','LOCALAPPDATA']){
    const value=process.env[key];if(value!==undefined)environment[key]=value;
  }
  return environment;
}
// One agentapi round trip. A definite refusal (JSON error field) throws a plain
// Error — nothing was delivered, the receipt records a retryable-by-hand
// failure. Timeouts and unreadable output throw uncertain: the desktop may or
// may not have accepted the message, so nothing may auto-resend it.
export function agyAgentApiCall(host:AgyDesktopHost,args:string[],timeoutMs=30000):Promise<any>{
  return new Promise((resolve,reject)=>{
    const target=agyProcess(host.executable,['agentapi',...args]);
    let child:ReturnType<typeof spawn>;
    try{child=spawn(target.command,target.args,{env:agyAgentApiEnvironment(host),windowsHide:true,stdio:['ignore','pipe','pipe'],shell:false});}
    catch(error){reject(new SubmissionFailure('not_started',`AGY 桌面 agentapi 启动失败：${String((error as Error).message)}`,{cause:error}));return;}
    let stdout='',stderr='',settled=false;
    const finish=(run:()=>void)=>{
      if(settled)return;settled=true;clearTimeout(timer);run();
    };
    const timer=setTimeout(()=>finish(()=>{
      try{child.kill();}catch{/* the kernel reaps it either way */}
      reject(new SubmissionFailure('uncertain',`AGY 桌面 agentapi 调用超时（${args[0]}），发送结果未知，请稍后在会话中核对，勿自动重发`));
    }),timeoutMs);
    child.stdout?.on('data',(chunk:Buffer)=>{stdout+=chunk.toString();});
    child.stderr?.on('data',(chunk:Buffer)=>{stderr+=chunk.toString();});
    child.on('error',error=>finish(()=>{reject(new SubmissionFailure('not_started',`AGY 桌面 agentapi 无法启动：${String(error.message)}`,{cause:error}));}));
    child.on('close',()=>finish(()=>{
      const text=stdout.trim();
      if(!text){reject(new SubmissionFailure('uncertain',`AGY 桌面 agentapi 无响应（${stderr.trim().slice(0,200)||'进程已退出'}），发送结果未知，请稍后在会话中核对`));return;}
      let parsed:any;
      try{parsed=JSON.parse(text);}catch{reject(new SubmissionFailure('uncertain','AGY 桌面 agentapi 返回无法解析，发送结果未知，请稍后在会话中核对'));return;}
      const message=parsed?.error||parsed?.response?.error;
      if(message)reject(new Error(`AGY 桌面端拒绝（${args[0]}）：${String(message).slice(0,300)}`));
      else resolve(parsed);
    }));
  });
}
// Metadata is both the availability probe and the phantom-id guard: it must
// succeed before any send-message reaches the desktop. Failures here are
// not_started — nothing has been delivered, retrying later is safe.
export async function agyDesktopMetadata(sessionId:string,host:AgyDesktopHost):Promise<any>{
  if(!uuidPattern.test(sessionId))throw Error('AGY 桌面会话 ID 不合法');
  let parsed:any;
  try{parsed=await agyAgentApiCall(host,['get-conversation-metadata',sessionId]);}
  catch(error){
    if(error instanceof SubmissionFailure&&error.kind==='uncertain')throw error;
    throw new SubmissionFailure('not_started',`AGY 桌面端暂不可达：请打开 Antigravity 桌面端（进入任一会话）后重试；会话历史仍可查看（${String((error as Error).message).slice(0,200)}）`,{cause:error});
  }
  const metadata=parsed?.response?.conversationMetadata?.metadata;
  if(!metadata||typeof metadata!=='object')throw new SubmissionFailure('not_started','AGY 桌面端未返回该会话的元数据：请在桌面端确认会话仍存在后重试；会话历史仍可查看');
  return metadata;
}
// Stop the desktop's active invocation without becoming a second writer. This
// is the same language-server RPC the desktop's own stop button uses. If an
// older host rejects it, fall back to the tree-level force stop and verify that
// it actually named this conversation before reporting success.
export async function agyDesktopCancel(sessionId:string,host:AgyDesktopHost):Promise<void>{
  if(!uuidPattern.test(sessionId))throw Error('AGY 桌面会话 ID 不合法');
  try{
    await agyDesktopRpc(host,'CancelCascadeInvocation',{cascadeId:sessionId,killBackgroundTasks:true,notifyParent:false});
  }catch(error){
    const result=await agyDesktopRpc(host,'ForceStopCascadeTree',{conversationId:sessionId});
    const stopped=Array.isArray(result?.stoppedConversationIds)?result.stoppedConversationIds.map(String):[];
    if(stopped.length&&!stopped.includes(sessionId))throw Error(`AGY 桌面端停止了其他会话（${stopped.slice(0,3).join(', ')}），未确认目标会话已停止`);
    if(!stopped.length)throw error instanceof Error?error:Error(String(error));
  }
}
// Live run state straight from the language server that executes the turn.
// The summaries index is written after the fact and lags by seconds, so a
// finished turn could look running there (or the reverse) while the phone
// waited on it. `null` means "not answered" — an unreachable or older host must
// never be read as idle.
//
// One snapshot answers every conversation: a sidebar refresh asks about many
// threads, and N round trips would make the list as slow as the index read it
// replaces. Two seconds keeps it fresh enough for a stop press without turning
// the sidebar into a poll of the language server.
let cascadeSnapshot:{host:string;at:number;summaries:Record<string,any>}|undefined;
let cascadeSnapshotRead:{host:string;promise:Promise<Record<string,any>|null>}|undefined;
async function cascadeSummaries(host:AgyDesktopHost):Promise<Record<string,any>|null>{
  const key=host.address+'|'+host.csrfToken;
  if(cascadeSnapshot?.host===key&&Date.now()-cascadeSnapshot.at<2000)return cascadeSnapshot.summaries;
  if(cascadeSnapshotRead?.host===key)return cascadeSnapshotRead.promise;
  const promise=agyDesktopRpc(host,'GetAllCascadeTrajectories',{}).then(data=>{
    const summaries=data?.trajectorySummaries;
    if(!summaries||typeof summaries!=='object')return null;
    cascadeSnapshot={host:key,at:Date.now(),summaries};return summaries as Record<string,any>;
  }).catch(()=>null).finally(()=>{if(cascadeSnapshotRead?.promise===promise)cascadeSnapshotRead=undefined;});
  cascadeSnapshotRead={host:key,promise};
  return promise;
}
export function agyDesktopRunningFromSnapshot(row:any):boolean|null{
  if(!row||typeof row!=='object')return null;
  const status=String(row.status||''),busy=row.isNotFullyIdle===true||row.notFullyIdle===true;
  if(/RUNNING|BUSY|CANCELING|EXECUTING|WAITING_INPUT/i.test(status))return true;
  if(/IDLE|DONE|COMPLETE|FAIL|ERROR|CANCEL/i.test(status))return busy?true:false;
  return busy?true:null;
}
export async function agyDesktopRunning(sessionId:string,host:AgyDesktopHost):Promise<boolean|null>{
  if(!uuidPattern.test(sessionId))return null;
  const summaries=await cascadeSummaries(host);
  return summaries?agyDesktopRunningFromSnapshot(summaries[sessionId]):null;
}
// Guidance into a live desktop turn. The desktop composer sends with
// MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION ("Send Immediately": interrupt the
// agent and take this text now); without it the same RPC only parks the message
// until the turn ends, which is a queue entry wearing the guide's name.
export async function agyDesktopSteer(sessionId:string,text:string,host:AgyDesktopHost,requestId?:string,media:DesktopMediaInput[]=[]):Promise<void>{
  if(!uuidPattern.test(sessionId))throw Error('AGY 桌面会话 ID 不合法');
  if(!text.trim()&&!media.length)throw Error('引导消息不能为空');
  const items=text.trim()||!media.length?[{text}]:[];
  try{
    await agyDesktopRpc(host,'SendUserCascadeMessage',{cascadeId:sessionId,items,...(media.length?{media}:{}),deliveryStrategy:1,...(requestId?{clientMessageId:requestId}:{})});
  }catch(error){
    if((error as Error).name==='TimeoutError'||(error as Error).name==='TypeError')throw new SubmissionFailure('uncertain','AGY 桌面引导结果尚未确认，请稍后查看会话，勿重复发送',{cause:error});
    throw error;
  }
}
const desktopVariant=/-(low|medium|high|xhigh|max)$/i;
// Trajectory metadata and catalog labels do not always spell a model the same
// way: the desktop records `gemini-4-hydrogen-tiered-high` for the catalog model
// `gemini-4-hydrogen-high`, and labels use spaces/dots where model ids use
// dashes. Matching therefore falls back from an exact id to a punctuation-free
// key, preferring the longest shared base and then a label match.
function desktopKey(value:string){
  // Keep non-effort parentheticals ("Orchestrator (Argon)"): they distinguish
  // variants that share a model-id prefix.
  return value.toLowerCase()
    .replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*/gi,' ')
    .replace(/[^a-z0-9]+/g,'');
}
function desktopEffortOf(modelId:string){return desktopVariant.exec(modelId)?.[1]||'';}
function desktopBaseOf(modelId:string){return modelId.replace(desktopVariant,'');}
function desktopKeyMatches(key:string,target:string){
  return Boolean(key&&target&&(key===target||key.startsWith(target)||target.startsWith(key)));
}
export type DesktopModelSelection={model:string;effort?:string;label?:string};
export function findDesktopConfig(configs:DesktopModel[],selection:DesktopModelSelection):DesktopModel|undefined{
  const raw=selection.model.replace(/^antigravity::(?:desktop\/)?/,'').trim();
  if(!raw)return undefined;
  const effort=String(selection.effort||'').trim().toLowerCase();
  const base=desktopBaseOf(raw);
  const labels=[selection.label,raw].map(value=>value?.trim().toLowerCase()).filter(Boolean) as string[];
  const variants=effort?configs.filter(entry=>desktopEffortOf(entry.modelId)===effort):configs;
  // A model without reasoning variants (e.g. Orchestrator) is still a valid
  // target when a level was inherited from another model; it simply has no level.
  const noVariant=effort?configs.filter(entry=>!desktopEffortOf(entry.modelId)):[];
  const exact=(list:DesktopModel[])=>
    list.find(entry=>entry.modelId===raw)||
    list.find(entry=>entry.modelId===base)||
    list.find(entry=>labels.includes(entry.label.trim().toLowerCase()));
  const direct=exact(variants)||exact(noVariant);
  if(direct)return direct;
  const baseKey=desktopKey(base),labelKeys=labels.map(desktopKey);
  const fuzzy=(list:DesktopModel[])=>{
    const scored=list.map(entry=>({entry,key:desktopKey(desktopBaseOf(entry.modelId)),label:desktopKey(entry.label)}))
      .filter(row=>desktopKeyMatches(row.key,baseKey)||labelKeys.some(key=>desktopKeyMatches(row.label,key)))
      .sort((left,right)=>right.key.length-left.key.length);
    return scored[0]?.entry;
  };
  return fuzzy(variants)||fuzzy(noVariant);
}
// Picker models group variants under one base; resolve a stored/trajectory
// spelling back to the entry the picker can send.
export function findDesktopPickerModel(models:PickerModel[],selection:{model?:string;label?:string}):PickerModel|undefined{
  const raw=String(selection.model||'').replace(/^antigravity::(?:desktop\/)?/,'').trim();
  if(!raw)return undefined;
  const typed=String(selection.model||'');
  const exact=models.find(entry=>entry.model===typed)||models.find(entry=>entry.model===`antigravity::desktop/${raw}`);
  if(exact)return exact;
  const target=desktopKey(desktopBaseOf(raw));
  const labelKey=selection.label?desktopKey(selection.label):'';
  const scored=models.map(entry=>({entry,
    key:desktopKey(desktopBaseOf(entry.model.replace(/^antigravity::(?:desktop\/)?/,''))),
    label:desktopKey(String(entry.displayName||'').replace(/^Antigravity · /,''))}));
  const byKey=scored.find(row=>row.key===target);
  if(byKey)return byKey.entry;
  const fuzzy=scored
    .filter(row=>desktopKeyMatches(row.key,target)||(labelKey&&desktopKeyMatches(row.label,labelKey))||(labelKey&&desktopKeyMatches(row.key,labelKey)))
    .sort((left,right)=>right.key.length-left.key.length);
  return fuzzy[0]?.entry;
}
export async function agyDesktopSend(sessionId:string,text:string,host:AgyDesktopHost,selection?:DesktopModelSelection,requestId?:string,media:DesktopMediaInput[]=[]):Promise<void>{  await agyDesktopMetadata(sessionId,host);
  const items=text.trim()||!media.length?[{text}]:[];
  if(selection||media.length){
    let requestedModel:{model:string}|undefined;
    if(selection){
      const configs=await desktopConfigs();
      const config=findDesktopConfig(configs,selection);
      if(!config)throw Error('所选桌面模型或思考强度不可用，请刷新模型目录');
      requestedModel=config.modelOrAlias;
    }
    // agentapi send-message only queues an inbox entry. A newly created desktop
    // conversation has no editor subscribed to drain it; execute in the native
    // language server instead, retaining the request id across delivery retries.
    try{await agyDesktopRpc(host,'SendUserCascadeMessage',{cascadeId:sessionId,items,...(media.length?{media}:{}),...(requestedModel?{cascadeConfig:{plannerConfig:{requestedModel}}}:{}),blocking:false,...(requestId?{clientMessageId:requestId}:{})});}
    catch(error){if((error as Error).name==='TimeoutError'||(error as Error).name==='TypeError')throw new SubmissionFailure('uncertain','AGY 桌面发送结果尚未确认，请稍后查看会话，勿重复发送',{cause:error});throw error;}
    return;
  }
  const result=await agyAgentApiCall(host,['send-message',sessionId,text]);
  // ARC's recipient check: a response naming another conversation proves
  // nothing about our delivery, so the submission stays undecided.
  const recipient=result?.response?.sendMessage?.recipientId;
  if(typeof recipient==='string'&&recipient&&recipient!==sessionId)throw new SubmissionFailure('uncertain',`AGY 桌面返回的接收方（${recipient.slice(0,40)}）与目标会话不一致，发送结果未知，请在桌面端核实后手动重试`);
}

type DesktopModel={modelId:string;label:string;modelOrAlias:{model:string};disabled?:boolean;supportsImages?:boolean};
let desktopCatalog:{host:string;at:number;configs:DesktopModel[]}|undefined;
let desktopCatalogRead:{host:string;promise:Promise<DesktopModel[]>}|undefined;
export async function agyDesktopRpc(host:AgyDesktopHost,method:string,body:unknown):Promise<any>{
  const response=await fetch(`http://${host.address}/exa.language_server_pb.LanguageServerService/${method}`,{
    method:'POST',headers:{'Content-Type':'application/json','Connect-Protocol-Version':'1','x-codeium-csrf-token':host.csrfToken},
    body:JSON.stringify(body),signal:AbortSignal.timeout(15000),
  });
  const data=await response.json() as any;
  if(!response.ok)throw Error(`AGY 桌面端 ${method} 失败：${String(data.message||data.code||response.status).slice(0,300)}`);
  return data;
}
async function desktopConfigs(refresh=false):Promise<DesktopModel[]>{
  const host=agyDesktopHost();
  if(!host)throw new SubmissionFailure('not_started','AGY 桌面端未连接，请先打开 Antigravity 桌面端');
  const key=host.address+'|'+host.csrfToken;
  if(desktopCatalogRead?.host===key)return desktopCatalogRead.promise;
  if(!refresh&&desktopCatalog?.host===key&&Date.now()-desktopCatalog.at<30000)return desktopCatalog.configs;
  const promise=agyDesktopRpc(host,'GetCascadeModelConfigData',{}).then(data=>{
    if(!Array.isArray(data.clientModelConfigs))throw Error('AGY 桌面端未返回模型目录');
    const configs:DesktopModel[]=data.clientModelConfigs.filter((entry:any)=>!entry.disabled&&typeof entry.modelId==='string'&&typeof entry.modelOrAlias?.model==='string');
    if(!configs.length)throw Error('AGY 桌面端没有可用模型');
    desktopCatalog={host:key,at:Date.now(),configs};return configs;
  }).finally(()=>{if(desktopCatalogRead?.promise===promise)desktopCatalogRead=undefined;});
  desktopCatalogRead={host:key,promise};return promise;
}
/** Live desktop model/config directory (cached briefly), shared with send gating. */
export async function agyDesktopConfigs(refresh=false):Promise<DesktopModel[]>{return desktopConfigs(refresh);}
export async function agyDesktopModels(refresh=false):Promise<PickerModel[]>{
  const models=new Map<string,PickerModel>();
  for(const config of await desktopConfigs(refresh)){
    const effort=desktopEffortOf(config.modelId),base=desktopBaseOf(config.modelId);
    const previous=models.get(base);
    if(previous){if(effort&&!previous.supportedReasoningEfforts.some(e=>e.reasoningEffort===effort))previous.supportedReasoningEfforts.push({reasoningEffort:effort});}
    else {
      const contextWindow=agyBaselineContextWindow(base);
      models.set(base,{model:`antigravity::desktop/${base}`,displayName:`Antigravity · ${config.label.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)$/i,'')}`,providerId:'antigravity-desktop',providerName:'Antigravity',supportedReasoningEfforts:effort?[{reasoningEffort:effort}]:[],defaultReasoningEffort:effort,inputModalities:config.supportsImages?['text','image']:['text'],...(contextWindow?{contextWindow}:{})});
    }
  }
  const order=['low','medium','high','xhigh','max'];
  for(const model of models.values()){
    model.supportedReasoningEfforts.sort((a,b)=>order.indexOf(a.reasoningEffort)-order.indexOf(b.reasoningEffort));
    model.defaultReasoningEffort=model.supportedReasoningEfforts.find(e=>e.reasoningEffort==='medium')?.reasoningEffort||model.supportedReasoningEfforts[0]?.reasoningEffort;
  }
  return [...models.values()];
}
export async function agyDesktopCreate(sessionId:string,model:string,effort:string|undefined,projectPath:string|undefined):Promise<void>{
  if(!uuidPattern.test(sessionId))throw Error('AGY 桌面会话 ID 不合法');
  // Creating a conversation is an explicit send action: bring the desktop up
  // first (a no-op when already online) so the catalog read below sees the
  // live host instead of failing on a closed desktop.
  if(!agyDesktopHost())await ensureAgyDesktopHost();
  const configs=await desktopConfigs();
  const config=findDesktopConfig(configs,{model,effort});
  if(!config)throw Error('所选桌面模型或思考强度不可用，请刷新模型目录');
  const host=agyDesktopHost();if(!host)throw new SubmissionFailure('not_started','AGY 桌面端未连接，请先打开 Antigravity 桌面端');
  let result:any;
  try{result=await agyDesktopRpc(host,'StartCascade',{cascadeId:sessionId,source:'CORTEX_TRAJECTORY_SOURCE_AGENT_API',trajectoryType:'CORTEX_TRAJECTORY_TYPE_CASCADE',requestedModel:config.modelOrAlias.model,...(projectPath?{workspaceUris:[pathToFileURL(path.resolve(projectPath)).href]}:{})});}
  catch(error){if((error as Error).name==='TimeoutError'||(error as Error).name==='TypeError')throw new SubmissionFailure('uncertain','AGY 桌面创建结果尚未确认，请稍后在会话中重试',{cause:error});throw error;}
  if(result.cascadeId!==sessionId)throw new SubmissionFailure('uncertain','AGY 桌面创建返回了不同会话 ID，请在桌面端核对');
}

/** Per-cascade token usage. `context`/`contextWindow` and the budget breakdown
 * come from the desktop's own Context Window panel (`AgentStateUpdate.
 * context_window_usage`), which the composer's "Context Window" popover reads;
 * generator metadata only fills cumulative request totals and the model. */
export type AgyDesktopUsage={
  inputTokens:number;input:number;cached:number;outputTokens:number;output:number;
  thinkingTokens:number;reasoning:number;total:number;last:number;context:number;
  contextWindow:number|null;contextState?:'estimated'|'reported'|'awaiting_usage'|'unavailable';
  contextBreakdown?:AgyDesktopContextBreakdown;
  steps:number;model?:string;
};
let usageCache:{key:string;at:number;value:AgyDesktopUsage|null}|null=null;
const usageRequests=new Map<string,ReturnType<typeof agyDesktopRpc>>();
export async function agyDesktopUsage(sessionId:string,host:AgyDesktopHost,modelHint?:string):Promise<AgyDesktopUsage|null>{
  const requestKey=JSON.stringify([host.address,host.csrfToken,sessionId]);
  const key=JSON.stringify([requestKey,modelHint||'']);
  if(usageCache&&usageCache.key===key&&Date.now()-usageCache.at<5000)return usageCache.value;
  let pending=usageRequests.get(requestKey);
  if(!pending){
    pending=agyDesktopRpc(host,'GetCascadeTrajectoryGeneratorMetadata',{cascadeId:sessionId}).finally(()=>usageRequests.delete(requestKey));
    usageRequests.set(requestKey,pending);
  }
  const raw=await pending;
  const list=Array.isArray(raw?.generatorMetadata)?raw.generatorMetadata:[];
  if(!list.length){
    usageCache={key,at:Date.now(),value:null};
    return null;
  }
  const metric=(value:unknown)=>{const n=Number(value||0);return Number.isFinite(n)&&n>=0?n:0;};
  let input=0,cached=0,output=0,thinking=0,lastContext=0,maxContext=0,prevInput=0,prevContext=0;
  let resolvedModel='',prevModel='';
  const compactionPeaks:number[]=[];
  for(const item of list){
    const u=item?.chatModel?.usage||{};
    const stepCached=metric(u.cacheReadTokens);
    const stepInput=metric(u.inputTokens)+stepCached+metric(u.cacheCreationTokens);
    const stepOutput=metric(u.outputTokens);
    const stepContext=stepInput+stepOutput;
    const candidateModel=normalizeAgyModel(u.model||item?.chatModel?.model);
    if(prevInput>=64_000&&stepInput>0&&stepInput<prevInput*0.55&&(!candidateModel||!prevModel||candidateModel===prevModel)){
      compactionPeaks.push(prevContext);
      if(compactionPeaks.length>16)compactionPeaks.shift();
    }
    input+=stepInput;cached+=stepCached;output+=stepOutput;thinking+=metric(u.thinkingOutputTokens);
    if(stepContext>0){
      lastContext=stepContext;
      if(stepContext>maxContext)maxContext=stepContext;
      prevInput=stepInput;prevContext=stepContext;
    }
    if(candidateModel){resolvedModel=String(u.model||item?.chatModel?.model);prevModel=candidateModel;}
  }
  const effectiveModel=resolvedModel||modelHint;
  // The Context Window panel reads a live snapshot rather than the last
  // generation's prompt, so it also accounts for compaction and prompt cache.
  // It is authoritative for capacity and current occupancy; the generator walk
  // above still supplies cumulative request totals.
  const nativeContext=await agyDesktopContextUsage(sessionId,host).catch(()=>null);
  const estimatedWindow=nativeContext?null:await agyWorkerCall<number>('agyContextWindow',[effectiveModel,{observedContext:maxContext,compactionPeaks}]);
  const value:AgyDesktopUsage=nativeContext?{
    inputTokens:lastContext,input,cached,outputTokens:output,output,thinkingTokens:thinking,reasoning:thinking,
    total:input+output,last:lastContext,context:nativeContext.context,contextWindow:nativeContext.contextWindow,
    contextState:'reported',...(nativeContext.contextBreakdown?{contextBreakdown:nativeContext.contextBreakdown}:{}),
    steps:list.length,...(effectiveModel?{model:effectiveModel}:{}),
  }:{
    inputTokens:lastContext,input,cached,outputTokens:output,output,thinkingTokens:thinking,reasoning:thinking,
    total:input+output,last:lastContext,context:lastContext,contextWindow:estimatedWindow,
    ...(lastContext>0&&estimatedWindow!==null?{contextState:'estimated' as const}:{}),
    steps:list.length,...(effectiveModel?{model:effectiveModel}:{}),
  };
  usageCache={key,at:Date.now(),value};
  return value;
}
