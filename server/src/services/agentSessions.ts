import {execa} from 'execa';
import {appendFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import path from 'node:path';
import {rustReadSync} from './rustSync.js';
import {agentNames,agentUpdates,modelAgent,threadAgent,publicAgentAllowed,type Agent} from './agentProtocol.js';
import {zcodeWorkflowProgressEvent} from './zcodeWorkflowProgress.js';
import {desktopMediaInputs,imageInputs,resolveImageFiles,type ImageAttachment} from './imageUploads.js';
import {resolveFiles,filePrompt,type FileAttachment} from './fileUploads.js';
import {appHome} from './paths.js';
import {lookupStoreThread,type StateStore} from './stateStore.js';
import type {PendingApproval,ThreadRecord} from '../types.js';
import {StreamDeltaBuffer,type EventHub} from './eventHub.js';
import type {PickerModel} from './modelCatalog.js';
import {grokAcp} from './grokAcp.js';
import {harnessAcp,readHarnessCatalog,subagentMcpServers} from './harnessAcp.js';
import {piRpc,readPiRpcCatalog} from './piRpcAdapter.js';
import {piPickerStamp} from './piProviderStore.js';
import {findAgentExecutable,installedPathProbe,type AgentExecutable,type CliAgent} from './agentExecutable.js';
import {readAgentCatalog,configuredClaudeModelIds} from './agentCatalog.js';
import {deepseekConfigStamp,canonicalDeepseekModel} from './deepseekDesktopConfig.js';
import {deepseekNativeSessions,deepseekGoal} from './deepseekNativeSessions.js';
import {zcodeNativeSessions,zcodeGoal} from './zcodeNativeSessions.js';
import {claudeDesktopSessions} from './claudeDesktopSessions.js';
import {claudePeerInbox} from './claudePeerInbox.js';
import {stopClaudeDesktopTurn,sendClaudeDesktopPrompt,claudeDesktopUiMessage,type ClaudeDesktopUiOutcome} from './claudeDesktopUi.js';
import {readClaudeTranscriptSummary} from './claudeSessionTokens.js';
import {AgyCliPool} from './agyCli.js';
import {AgyAcpPool} from './agyAcp.js';
import {agyProcess} from './agyProcess.js';
import {agyCliIsolation} from './agyCliProfile.js';
import {agyBaselineContextWindow,type Tokens as AgyTokens} from './agySessionTokens.js';
import {agyWorkerCall} from './historyWorkers.js';
import {agyDesktopSessions,agyDesktopPageSelection,agyDesktopModelSelection,agyDesktopSummarySelection,agyDesktopTurnSelection} from './agyDesktopSessions.js';
import {agyDesktopHost,ensureAgyDesktopHost,agyDesktopSend,agyDesktopModels,agyDesktopCreate,agyDesktopCancel,agyDesktopRunning,agyDesktopSteer,findDesktopPickerModel} from './agyDesktopSend.js';
export {agyContextWindowAsync as agyContextWindow} from './agySessionTokens.js';
import {officialAcp,readOfficialAcpCatalog} from './claudeAcp.js';
import {opencodeConfigStamp,refreshOpencodeModels} from './opencodeConfig.js';
import {catalogReadBudget} from './catalogReadBudget.js';
import {readZcodeCatalog,zcodeRun,controlZcodeSession,configureZcodeControl,closeZcodeConnections,type ZcodeControlSettings} from './zcodeClient.js';
import {zcodeConfigFilesStamp,zcodeConfigStamp} from './zcodeRefreshPolicy.js';
import {readZcodeSessionTokensAsync,zcodeSessionTokensAsync} from './zcodeUsage.js';
import {withZcodeRuntime} from './zcodeRuntime.js';
import {zcodeDesktopSteer} from './zcodeDesktopSteer.js';
import {SubmissionNotStartedError} from './commandReceipts.js';
import {SubmissionFailure,submissionFailureKind} from './submissionErrors.js';
import {readCustomAcp,customAcpModel,customAcpStamp,parseCustomAcpModel} from './customAcp.js';
import {canonicalPath,insidePath,isScopedPolicy,assertSubagentCapability,geminiRemotePolicySource,geminiWorkspacePath,type SubagentPolicy} from './subagentPolicy.js';
import {agentChildEnvironment} from './agentChildEnv.js';
import {DshDesktopBridge} from './dshDesktopBridge.js';
import {readRemoteAutoApproval} from './remoteApprovalSettings.js';

const commands={claude:'claude',antigravity:'agy',grok:'grok',deepseek:'dsh',hermes:'hermes',opencode:'opencode',zcode:'zcode',pi:'pi-acp',commandcode:'command-code',acp:'custom-acp'};
const hostEnabled=(agent:CliAgent)=>!process.env.CODEX_MOBILE_CONTROL_AGENTS||process.env.CODEX_MOBILE_CONTROL_AGENTS.split(',').includes(agent);
const agyEfforts=['low','medium','high','xhigh','max'];
const agyVariant=/-(low|medium|high|xhigh|max)$/;
// Antigravity's stream input only accepts text blocks. Handing over the local
// file keeps camera/gallery attachments usable: its read_file tool loads images
// (verified against the installed CLI with a PNG probe).
export function imageFilePrompt(images:Awaited<ReturnType<typeof resolveImageFiles>>){
  return images.length?'\n\n用户附加图片（已保存为本机文件，需要时用 read_file 打开查看）：\n'+images.map(image=>`- ${JSON.stringify(image.name)}: ${image.absolutePath} (${image.mime}, ${image.size} bytes)`).join('\n'):'';
}
// AGY does not report a context window. These are the documented windows of the
// models its catalog exposes; an unknown model stays unlabelled instead of guessing.
// Upstream transport noise from AGY's own retry loop. It is not a user-facing
// task failure when the answer already streamed completely.
const agyTransportNoise=/(API error \(attempt \d+\)|streamGenerateContent|request failed|: EOF\b|ECONNRESET|socket hang up)/i;
export function agyTailRecovered(responded:boolean,failed:boolean,stderr:string):boolean{
  return responded&&!failed&&agyTransportNoise.test(stderr);
}
// ---- Unified subagent approval attribution and path policy ----
export type SubagentTaskPolicy={readOnly?:boolean;writablePaths?:string[]|null;approval?:'ask'|'auto'|'full';source?:string;geminiWorkspace?:string};
export type SubagentApprovalAnnotation={rootParentId?:string;parentTaskId?:string;roundId?:string;policy?:SubagentTaskPolicy};
/**
 * The workflow-step marker, validated from the two places it may legitimately
 * come from: the gateway's own command for the first turn, and the host meta it
 * was persisted into for every later turn of the same step. Anything else (no
 * marker, a half-filled object, a value of another shape) is not a marker, so the
 * child simply gets the tools it would have had before.
 */
export function workflowPeerMarker(
  fromCommand?:{runId?:unknown;nodeId?:unknown}|undefined,
  fromMeta?:{runId?:unknown;nodeId?:unknown}|undefined,
):{runId:string;nodeId:string}|undefined{
  const read=(value:{runId?:unknown;nodeId?:unknown}|undefined)=>
    typeof value?.runId==='string'&&value.runId&&typeof value.nodeId==='string'&&value.nodeId
      ?{runId:value.runId,nodeId:value.nodeId}
      :undefined;
  return read(fromCommand)??read(fromMeta);
}
export function workflowCoordinatorMarker(
  fromCommand?:{workflowId?:unknown}|undefined,
  fromMeta?:{workflowId?:unknown}|undefined,
):{workflowId:string}|undefined{
  const read=(value:{workflowId?:unknown}|undefined)=>
    typeof value?.workflowId==='string'&&value.workflowId
      ?{workflowId:value.workflowId}
      :undefined;
  return read(fromCommand)??read(fromMeta);
}
/**
 * Which MCP binding a managed task gets. Gemini's remote policy is scoped to a
 * workspace, so it keeps the general control tools off the CLI entirely; a
 * direct ZCode child is the one case that still needs sibling messaging, and it
 * receives a peer-only descriptor bound to its own id. Everything else keeps
 * the historical parent-thread binding.
 */
export function managedMcpBinding(agent:string,policy:SubagentTaskPolicy|undefined,taskId:string,execution?:'direct'|'native-schedule'){
  const geminiScoped=Boolean(policy?.geminiWorkspace||policy?.source===geminiRemotePolicySource);
  return {
    geminiScoped,
    parentThreadId:geminiScoped?undefined:taskId,
    peerOnlyMcpThreadId:geminiScoped&&agent==='zcode'&&execution!=='native-schedule'?taskId:undefined,
  };
}
// File-write tools whose targets can be checked against a task's writablePaths.
const writePathKeys=['file_path','filePath','path','notebook_path','filename','target_file','source_path','destination_path','source','destination','new_path'] as const;
export function subagentWriteTargets(toolCall:any):string[]{
  const targets:string[]=[];
  const push=(value:unknown)=>{if(typeof value==='string'&&value.trim())targets.push(value);};
  if(Array.isArray(toolCall?.locations))for(const location of toolCall.locations)push(location?.path);
  const input=toolCall?.rawInput??toolCall?.input;
  if(input&&typeof input==='object')for(const key of writePathKeys)push(input[key]);
  const patch=typeof input==='string'?input:input?.patch??input?.patchText;
  if(typeof patch==='string')for(const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm))push(match[1]);
  return targets;
}
// True when the tool call writes files outside the task's writable scope. Only
// mutating file requests with recognizable targets are decided here; read-only
// tools (read/search/fetch/think) keep working under a read-only task. Scoped
// shell and unknown requests are rejected; "允许这次" cannot widen this.
const nonMutatingToolKinds=new Set(['read','search','fetch','think']);
function readOnlyTool(toolCall:any):boolean{
  const name=String(toolCall?.name??toolCall?.title??'').toLowerCase().replace(/[ -]/g,'_');
  return nonMutatingToolKinds.has(toolCall?.kind)||/^(?:read_file|read_text_file|read|view_file|list_dir|list_directory|glob|grep|grep_search|search|web_search|web_fetch)$/.test(name);
}
function geminiFileToolBlocked(toolCall:any,policy:SubagentTaskPolicy):boolean{
  const root=policy.geminiWorkspace;
  const name=String(toolCall?.name??toolCall?.title??'').toLowerCase().replace(/[ -]/g,'_');
  const read=/^(?:read|read_file|read_text_file|view_file)$/.test(name);
  const edit=/^(?:edit|edit_file|write|write_file|create_file|replace_file_content)$/.test(name);
  if(!root||(!read&&!edit)||(edit&&policy.readOnly))return true;
  const targets=subagentWriteTargets(toolCall);
  if(!targets.length)return true;
  try{
    return !targets.every(value=>{
      const {target,info}=geminiWorkspacePath(root,value);
      if(edit&&(!Array.isArray(policy.writablePaths)||!policy.writablePaths.some(candidate=>insidePath(candidate,target))))return false;
      return info?.isFile()||(!info&&edit);
    });
  }catch{return true;}
}
export function subagentWriteBlocked(toolCall:any,policy:SubagentTaskPolicy|undefined,cwd?:string):boolean{
  if(!policy)return false;
  if(policy.geminiWorkspace||policy.source===geminiRemotePolicySource)return geminiFileToolBlocked(toolCall,policy);
  const kind=typeof toolCall?.kind==='string'?toolCall.kind:undefined;
  const name=String(toolCall?.name??toolCall?.title??'').toLowerCase().replace(/[ -]/g,'_');
  if(readOnlyTool(toolCall))return false;
  if(!policy.readOnly&&!Array.isArray(policy.writablePaths))return false;
  // A shell can mutate any path, regardless of locations attached to the call.
  // Unknown tools fail closed in scoped tasks instead of offering an approval
  // that would bypass the scope. Ordinary, unscoped sessions are unaffected.
  if(kind==='execute'||kind==='other'||toolCall?.rawInput?.command!==undefined||toolCall?.rawInput?.command_line!==undefined)return true;
  if(!['edit','delete','move','write','create','copy'].includes(kind||'')&&!/^(?:write|write_file|create_file|edit|edit_file|multiedit|multi_edit|delete_file|move_file|copy_file|apply_patch|replace_file_content|multi_replace_file_content|notebook_edit)$/.test(name))return true;
  const targets=subagentWriteTargets(toolCall);
  if(!targets.length)return true;
  if(policy.readOnly===true)return true;
  if(!Array.isArray(policy.writablePaths))return false;
  try{
    const roots=policy.writablePaths.map(root=>canonicalPath(path.resolve(cwd||process.cwd(),root)));
    return !targets.every(target=>roots.some(root=>insidePath(root,canonicalPath(path.resolve(cwd||process.cwd(),target)))));
  }catch{return true;}
}
const sortAgentModels=(models:PickerModel[])=>models.sort((a,b)=>modelAgent(a.model)==='opencode'&&modelAgent(b.model)==='opencode'?(a.providerId||'').localeCompare(b.providerId||'')||(a.model==='opencode::default'?-1:b.model==='opencode::default'?1:0)||(a.shortName||a.displayName).localeCompare(b.shortName||b.displayName):a.model.localeCompare(b.model));
// Automatic health reads (page open and polling) share a short wait budget.
// Slow executable discovery and `--version` probes keep running in the
// background and later reads reuse their results; manual refresh still waits.
const healthAutoWaitMs=1200;
function healthWaitWithin(read:Promise<unknown>,deadline:number):Promise<void>{
  const remaining=deadline-Date.now();
  if(remaining<=0)return Promise.resolve();
  let timer:NodeJS.Timeout|undefined;
  return Promise.race([
    read.then(()=>undefined,()=>undefined),
    new Promise<void>(resolve=>{timer=setTimeout(resolve,remaining);}),
  ]).finally(()=>{if(timer)clearTimeout(timer);});
}

// Pi names its own sessions; the thread id is the one identifier this gateway
// already owns for the conversation. Seeding --session-id with it gives every
// thread its own process slot from the first message (a shared "new" slot made
// two threads contend for one live agent) and makes resume work after the
// pooled process is reaped, since Pi reopens an existing id and creates one
// with that id otherwise. Pi accepts only alphanumerics plus '-', '_' and '.'.
function piSessionSeed(threadId:string){
  const seed=threadId.replace(/^pi-/,'').replace(/[^A-Za-z0-9._-]/g,'');
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(seed)?seed:undefined;
}
type Meta={execution?:'direct'|'native-schedule';zcodeSchedule?:{automationId:string;requestId?:string;status:string;label?:string;turnId?:string};session?:string;model?:string;effort?:string;actualModel?:string;transport?:'acp'|'cli';tokens?:Record<string,number|null>;tokensAccounting?:'cache-in-input';customIdentity?:string;permission?:'ask'|'auto'|'full';subagentPolicy?:SubagentPolicy;hostScope?:string;extUi?:ExtUiState;
  /** Persisted from the gateway's own workflow-step command so later turns keep
   * the peer tools. It only prepares tools; authorization stays in the gateway. */
  workflowPeer?:{runId:string;nodeId:string};
  /** Persisted from the gateway's workflow planning entry so coordinator turns
   * stay separate from peer-enabled workflow steps. */
  workflowCoordinator?:{workflowId:string}};
/** Latest extension UI state per thread. `editorText` is deliberately not kept:
 *  it is a one-shot composer write, and restoring it late would overwrite the
 *  draft the user has typed since. */
export type ExtUiState={statuses?:Record<string,string>;widgets?:Record<string,{lines:string[];placement:'aboveComposer'|'belowComposer'}>};
export class AgentSessions {
  // Latest serialized extUi per thread: skips duplicate meta writes for chatty status extensions.
  private readonly extUiStamps=new Map<string,string>();
  private readonly streamBuffer=new StreamDeltaBuffer(event=>this.hub.publish(event));
  onThreadCreated?:(requestId:string|undefined,threadId:string)=>Promise<void>;
  // Wiring point (index.ts): attaches cross-harness attribution to approval
  // requests. When unset (agent-host process), the shared databases below
  // provide the same attribution without wiring.
  annotateApproval?:(threadId:string)=>SubagentApprovalAnnotation|undefined;
  // Wiring point (index.ts): mints the per-session peer proof this launcher
  // hands to the peer client it starts (Pi extension env / peer-only MCP
  // descriptor env). Unset in the agent-host process, where no proof is
  // issued here; the gateway bearer alone then only reaches the historical
  // child-task path, never a strict live-session identity.
  peerProofIssuer?:(childId:string)=>string|undefined|Promise<string>;
  private active=new Map<string,{process:any;stopped:boolean;turnId:string}>();
  private starting=new Set<string>();
  private catalog?:{at:number;models:PickerModel[]};
  // Probe attempts drive picker retries. Only successful reads advance the
  // separate pickerStamps used for dispatch validation.
  private readonly sourceTimings=new Map<CliAgent,{agent:CliAgent;at:number;ms:number;status:string}>();
  private readonly pickerChecks=new Map<CliAgent,{at:number;stamp:string|undefined}>();
  private catalogRead?:Promise<PickerModel[]>;
  private refreshingAll=false;
  private pickerReads=new Map<CliAgent,Promise<void>>();
  private readonly pickerSources=new Map<CliAgent,PickerModel[]>();
  private readonly pickerStamps=new Map<CliAgent,string|undefined>();
  private readonly pickerPending=new Set<CliAgent>();
  private readonly commandCapabilities=new Map<CliAgent,string[]>();
  private permissions=new Map<string,{threadId:string;resolve:(accept:boolean)=>void}>();
  private nativePermissionDecisions=new Map<string,Promise<boolean>>();
  private questions=new Map<string,{threadId:string;questions:{id:string;question:string;header?:string;options?:any[]}[];resolve:(answers:Record<string,string>|null)=>void}>();
  // Repeats of an already-open question wait here instead of registering a new
  // approval, and settle together when the user answers.
  private questionAliases=new Map<string,((answers:Record<string,string>|null)=>void)[]>();
  private executables=new Map<CliAgent,AgentExecutable>();
  private discoveryErrors=new Map<CliAgent,string>();
  private protocolErrors=new Map<CliAgent,string>();
  private imageCapabilities=new Map<CliAgent,boolean>([['antigravity',false]]);
  private planCapabilities=new Map<CliAgent,boolean>();
  private healthVersions=new Map<CliAgent,{command:string;version:string;error:string;at:number}>();
  private healthVersionReads=new Map<string,Promise<void>>();
  private healthDiscoveryAt=0;
  private healthDiscoveryRead?:Promise<void>;
  private lastFailures=new Map<CliAgent,{message:string;at:string}>();
  private officialCatalogs=new Map<string,{at:number;models:PickerModel[];available:boolean;reason:string;supportsImages?:boolean;supportsPlan?:boolean;supportsResume?:boolean;supportsSteer?:boolean;supportedCommands?:string[]}>();
  private officialReads=new Map<string,Promise<{models:PickerModel[];available:boolean;reason:string;supportsImages?:boolean;supportsPlan?:boolean;supportsResume?:boolean;supportsSteer?:boolean;supportedCommands?:string[]}>>();
  async officialModels(agent:'claude'|'antigravity',refresh=false):Promise<{models:PickerModel[];available:boolean;reason:string;supportsImages?:boolean;supportsPlan?:boolean;supportsResume?:boolean;supportsSteer?:boolean;supportedCommands?:string[]}>{
    const cached=this.officialCatalogs.get(agent);
    if(!refresh&&cached&&Date.now()-cached.at<60000)return cached;
    let pending=this.officialReads.get(agent);
    if(!pending){
      pending=readOfficialAcpCatalog(agent,process.cwd()).then(result=>{
        if(agent==='antigravity'&&typeof result.supportsImages==='boolean')this.imageCapabilities.set('antigravity',result.supportsImages);
        if(agent==='claude'&&Array.isArray(result.supportedCommands))this.commandCapabilities.set('claude',result.supportedCommands);
        return {models:result.models.map(model=>({...model,...(result.supportsImages?{inputModalities:['text','image']}:{})})),available:true,reason:'',...(result.supportsImages!==undefined?{supportsImages:result.supportsImages}:{}),...(result.supportsPlan!==undefined?{supportsPlan:result.supportsPlan}:{}),...(result.supportsSteer!==undefined?{supportsSteer:result.supportsSteer}:{}),...(result.supportsResume!==undefined?{supportsResume:result.supportsResume}:{}),...(Array.isArray(result.supportedCommands)&&result.supportedCommands.length?{supportedCommands:result.supportedCommands}:{})};
      },error=>({models:[],available:false,reason:String((error as Error).message)})).then(result=>{this.officialCatalogs.set(agent,{...result,at:Date.now()});return result;}).finally(()=>this.officialReads.delete(agent));
      this.officialReads.set(agent,pending);
    }
    return pending!;
  }
  private agyCli:AgyCliPool;
  private agyAcp=new AgyAcpPool();
  private dshBridge:DshDesktopBridge;
  constructor(private store:StateStore,private hub:EventHub,private launch:typeof execa=execa,private discover:typeof execa=execa,private terminate:typeof execa=execa,private locate:typeof findAgentExecutable=findAgentExecutable){this.agyCli=new AgyCliPool(this.launch,this.terminate);this.dshBridge=new DshDesktopBridge(store,hub);this.recoverOrphanApprovals();}
  // A fresh agent-host process owns no in-memory approval resolvers: any pending
  // CLI-assistant approval left by a crashed host is a clickable dead entry.
  // Expire the ones this scope owns; the gateway keeps live ones on its restart.
  private recoverOrphanApprovals(){
    if(process.env.CODEX_MOBILE_CONTROL_AGENT_HOST!=='1')return;
    const scope=process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE||'';
    // Capture candidates synchronously before the startup timer, so approvals
    // registered right after construction are never mistaken for orphans.
    let candidates:PendingApproval[];
    try{
      candidates=(this.store.approvals||[]).filter(approval=>approval.status==='pending'
        &&approval.id.startsWith('agent-'));
    }catch{return;}
    if(!candidates.length)return;
    const timer=setTimeout(()=>{
      void (async()=>{
        try{
          const metas=await this.store.readAgentMetaBatch(candidates.map(approval=>approval.threadId));
          const targets=new Set(candidates.filter(approval=>{
            const hostScope=(metas.get(approval.threadId) as Meta|undefined)?.hostScope;
            return hostScope!==undefined?hostScope===scope:scope?threadAgent(approval.threadId)===scope:threadAgent(approval.threadId)!=='zcode';
          }));
          if(!targets.size)return;
          // Keep object identity: only captured targets may expire, and only
          // approvals actually committed by the store are published.
          const expired=await this.store.expirePendingApprovals(approval=>!targets.has(approval));
          for(const approval of expired)this.hub.publish({type:'approval.resolved',threadId:approval.threadId,approvalId:approval.id,decision:'resolved'});
        }catch{/* Recovery must never block host startup. */}
      })();
    },0);
    timer.unref?.();
  }
  private findStoredWorkflowThread(threadId:string):ThreadRecord|undefined{
    const thread=this.store.findStoredThread(threadId);
    if(!thread||thread.readOnly||thread.source==='cloudCodex'||thread.closureKind||thread.ephemeral)return undefined;
    return thread;
  }
  private readCrossHarnessLink(childId:string):{parentTaskId?:string;roundId?:string;policy?:SubagentTaskPolicy}|undefined{
    let res:{found?:boolean;task?:Record<string,unknown>;roundId?:string|null};
    try{
      res=rustReadSync('legacy_links',{mode:'cross_harness_link',file:path.join(appHome(),'cross-harness.sqlite'),childId});
    }catch{return undefined;}
    if(!res?.found||!res.task)return undefined;
    const task=res.task;
    const round=res.roundId?{id:res.roundId}:undefined;
    try{
      let policy:SubagentTaskPolicy|undefined;
      if(typeof task.taskPolicy==='string'&&task.taskPolicy){
        try{const parsed=JSON.parse(task.taskPolicy);if(parsed&&typeof parsed==='object'&&(parsed.readOnly!==undefined||Array.isArray(parsed.writablePaths)))policy={readOnly:parsed.readOnly===true,...(parsed.writablePaths===null?{writablePaths:null}:Array.isArray(parsed.writablePaths)?{writablePaths:parsed.writablePaths.filter((p:unknown):p is string=>typeof p==='string')}:{}),...(['ask','auto','full'].includes(parsed.approval)?{approval:parsed.approval}:{}),...(typeof parsed.source==='string'?{source:parsed.source}:{}),...(typeof parsed.geminiWorkspace==='string'?{geminiWorkspace:parsed.geminiWorkspace}:{})};}catch{/* malformed policy annotation is ignored */}
      }
      // The real schema stores accessMode ('read'|'write') plus a writablePaths
      // JSON column; derive the enforcement policy from those when no explicit
      // taskPolicy annotation exists. Write tasks without paths stay unscoped.
      if(!policy&&typeof task.writablePaths==='string'&&task.writablePaths){
        try{const parsed=JSON.parse(task.writablePaths);if(Array.isArray(parsed)&&parsed.length)policy={...(task.accessMode==='read'?{readOnly:true}:{}),writablePaths:parsed.filter((p:unknown):p is string=>typeof p==='string')};}catch{/* malformed writablePaths is ignored */}
      }
      if(!policy&&task.accessMode==='read')policy={readOnly:true};
      return {parentTaskId:String(task.id),...(round?.id?{roundId:round.id}:{}),...(policy?{policy}:{})};
    }catch{return undefined;}
  }
  // Attribution for approval events: which unified subagent (if any) is asking.
  private subagentContext(threadId:string,meta?:Meta):SubagentApprovalAnnotation|undefined{
    // settings passes its snapshot so one request does not re-read the same metadata.
    const savedPolicy=(meta??(this.store.readAgentMeta(threadId) as Meta|undefined))?.subagentPolicy;
    if(this.annotateApproval){
      try{const injected=this.annotateApproval(threadId);if(injected)return {...injected,...(injected.policy||savedPolicy?{policy:injected.policy||savedPolicy}:{})};}catch{/* fall through to shared state */}
    }
    let rootParentId:string|undefined;
    try{const ancestors=this.store.sessionUsage?.ancestors?.(threadId)||[];rootParentId=ancestors[ancestors.length-1];}catch{/* relations unavailable */}
    const link=this.readCrossHarnessLink(threadId);
    if(!rootParentId&&!link&&!savedPolicy)return undefined;
    // Stream handlers retain their launch-time metadata. The task record owns
    // later permission changes and must take precedence over that old snapshot.
    return {...(rootParentId?{rootParentId}:{}),...(link?.parentTaskId?{parentTaskId:link.parentTaskId}:{}),...(link?.roundId?{roundId:link.roundId}:{}),...((link?.policy||savedPolicy)?{policy:link?.policy||savedPolicy}:{})};
  }
  // Observable waiting_approval support: how many approvals/questions this
  // thread still owes a decision for.
  get hasPendingInteractions(){return this.permissions.size>0||this.questions.size>0||this.dshBridge.hasPendingInteractions;}
  pendingApprovals(threadId:string):number{
    let count=0;
    for(const entry of this.permissions.values())if(entry.threadId===threadId)count++;
    for(const entry of this.questions.values())if(entry.threadId===threadId)count++;
    return count+this.dshBridge.pending(threadId);
  }
  async close(){
    this.streamBuffer.flushAll();
    closeZcodeConnections();
    await Promise.all([...this.active.keys()].filter(id=>threadAgent(id)==='zcode').map(threadId=>this.handle({type:'turn.interrupt',threadId})));
    // Non-ZCode CLI children are owned by this process: end them explicitly on
    // shutdown instead of relying on pipe EOF. Only entries in this.active are
    // touched — shared runtimes (ZCode runtime, Codex app-server, desktop
    // sessions) and other processes are never addressed here. A failed stop is
    // reported but never blocks shutting down the remaining resources.
    await Promise.all([...this.active.entries()].map(async([threadId,run])=>{
      if(threadAgent(threadId)==='zcode')return;
      try{
        if(process.platform==='win32'&&run.process?.pid)await this.terminate('taskkill.exe',['/PID',String(run.process.pid),'/T','/F'],{windowsHide:true,reject:false});
        else run.process?.kill?.();
      }catch(error){console.error(`[agent-sessions] 关闭子进程失败 ${threadId}：${String((error as Error)?.message||error)}`);}
    }));
    await Promise.all([this.agyCli.close(),this.agyAcp.close(),this.dshBridge.close()]);
  }
  async forget(id:string){if(this.owns(id))throw Error('任务仍在运行，请先停止再删除会话');await this.agyCli.forget(id);const meta=this.store.readAgentMeta(id);if(threadAgent(id)==='antigravity'&&meta?.transport==='acp'&&meta.session)await this.agyAcp.forget(meta.session);}
  // Located executables are cached: the locate spawns where.exe plus stats
  // (~300ms measured) and ordinary sends must not pay it. Health discovery
  // re-locates on its refresh pass; a failed discovery clears the entry.
  private async executable(agent:CliAgent,refresh=false,probe?:ReturnType<typeof installedPathProbe>){
    if(!refresh){const cached=this.executables.get(agent);if(cached){this.discoveryErrors.delete(agent);return cached;}}
    const found=await this.locate(agent,this.discover,probe);this.executables.set(agent,found);this.discoveryErrors.delete(agent);return found;
  }
  async backends(viaPublic=false){
    await Promise.all([this.models(),hostEnabled('deepseek')&&this.dshBridge.ensure()]);
    return this.backendSnapshot(viaPublic);
  }
  async pickerCatalog(refresh=false,viaPublic=false,options?:{budgetMs?:number;piOnly?:boolean}):Promise<{
    models:PickerModel[];pending:CliAgent[];backends:ReturnType<AgentSessions['backendSnapshot']>;piSourceStamp?:string;
    sourceTimings?:{agent:CliAgent;at:number;ms:number;status:string}[];
  }>{
    if(options?.piOnly){
      const models=await this.modelsForAgent('pi');
      return {models,pending:[],backends:this.backendSnapshot(viaPublic).filter(row=>row.agent==='pi'),
        piSourceStamp:this.protocolErrors.has('pi')?undefined:this.pickerStamps.get('pi')};
    }
    // A scoped host must not start another desktop's subscription loop.
    const agy=hostEnabled('antigravity');
    let desktop:PickerModel[]=[],desktopPending=agy&&(!viaPublic||publicAgentAllowed('antigravity'));
    const desktopRead=desktopPending&&agyDesktopModels(refresh).then(models=>{desktop=models;}).catch(()=>{}).finally(()=>{desktopPending=false;});
    await Promise.all([catalogReadBudget(this.models(refresh,false)),desktopRead&&catalogReadBudget(desktopRead),
      hostEnabled('deepseek')&&catalogReadBudget(this.dshBridge.ensure(),options?.budgetMs)]);
    if(agy&&(this.pickerSources.has('antigravity')||this.pickerPending.has('antigravity')))void this.officialModels('antigravity',refresh);
    const acp=agy?this.officialCatalogs.get('antigravity'):undefined;
    const agyImages=agy&&this.imageCapabilities.get('antigravity')===true;
    const models=[...this.pickerSources.values()].flat().map(model=>agyImages&&model.model.startsWith('antigravity::')&&!model.inputModalities?{...model,inputModalities:['text','image']}:model);
    if(!viaPublic||publicAgentAllowed('antigravity'))models.push(...desktop);
    if(acp?.available)models.push(...acp.models.map(model=>({...model,model:model.model.replace('antigravity::','antigravity::acp/'),displayName:model.displayName+' · ACP',providerId:'antigravity-acp',providerName:'Antigravity ACP'})));
    const pending=new Set(this.pickerPending);if(agy&&(this.officialReads.has('antigravity')||desktopPending))pending.add('antigravity');
    return {models:sortAgentModels(models),pending:[...pending],backends:this.backendSnapshot(viaPublic),sourceTimings:[...this.sourceTimings.values()],
      ...(this.pickerSources.has('pi')&&!pending.has('pi')&&!this.protocolErrors.has('pi')?
        {piSourceStamp:this.pickerStamps.get('pi')}:{})};
  }
  private backendSnapshot(viaPublic=false){
    return Object.keys(commands).map(key=>{
      const agent=key as CliAgent,enabled=hostEnabled(agent);
      const installed=this.executables.has(agent),publicAllowed=publicAgentAllowed(agent);
      const supportsPlan=this.planCapabilities.get(agent)===true||agent==='claude'||agent==='antigravity';
      const protocolError=this.protocolErrors.get(agent)||'';
      const loginExpired=/token refresh failed|session has ended|please log in again|not logged in|not authenticated|authentication required|尚未登录/i.test(protocolError);
      // Catalog probes use disposable processes. Their failure says nothing
      // about the live desktop connection or a previously loaded model list.
      const usableCatalog=Boolean(this.pickerSources.get(agent)?.length);
      const liveDesktop=agent==='deepseek'&&this.dshBridge.available();
      const available=enabled&&installed&&!loginExpired&&(!protocolError||usableCatalog||liveDesktop)&&(!viaPublic||publicAllowed);
      return {agent,name:agentNames[agent],installed,publicAllowed,available,supportsGoal:agent==='zcode'||agent==='antigravity'||agent==='claude'||agent==='pi'||agent==='opencode'||agent==='grok'||agent==='deepseek'&&this.dshBridge.supportsControl('goal'),supportsCompact:agent==='zcode'||agent==='pi'||agent==='antigravity'||agent==='claude'||agent==='deepseek'&&this.dshBridge.supportsControl('compact')||this.commandCapabilities.get(agent)?.some(command=>command==='compact'||command==='compress')===true,supportsImages:liveDesktop?true:this.imageCapabilities.get(agent),supportsPlan,supportsPlanMode:supportsPlan,supportsApproval:agent!=='antigravity'&&agent!=='pi'&&agent!=='acp',accountStatus:loginExpired?'reauth-required':'not-checked',reason:available?'':!enabled?'此网关未启用该助手':viaPublic&&!publicAllowed?'此助手的公网访问已关闭':!installed?(this.discoveryErrors.get(agent)||'未检测到 CLI'):loginExpired?'登录已失效，请在账号中重新授权':protocolError,catalogError:protocolError,catalogStale:Boolean(protocolError&&usableCatalog),discovery:this.executables.get(agent)?.source};
    });
  }
  async health(refresh=false,viaPublic=false){
    // Remote model discovery can stall independently of local runtime health.
    // Refresh the local executable paths without launching model/ACP catalogs.
    const deadline=refresh?Infinity:Date.now()+healthAutoWaitMs;
    const discoveryStale=refresh||!this.healthDiscoveryAt||Date.now()-this.healthDiscoveryAt>300000;
    if(discoveryStale){
      if(!this.healthDiscoveryRead){
        // One batched Rust cli_paths read covers every enabled harness instead
        // of one where.exe probe per command.
        const probe=installedPathProbe((Object.keys(commands) as CliAgent[]).filter(agent=>hostEnabled(agent)&&agent!=='acp'));
        this.healthDiscoveryRead=Promise.all((Object.keys(commands) as CliAgent[]).map(async agent=>{
          if(!hostEnabled(agent))return;
          try{if(agent!=='acp')await this.executable(agent,true,probe);}
          catch(error){this.executables.delete(agent);this.discoveryErrors.set(agent,String((error as Error).message));}
        })).then(()=>{this.healthDiscoveryAt=Date.now();}).finally(()=>{this.healthDiscoveryRead=undefined;});
      }
      // Automatic reads only spend the short budget here; the sweep keeps
      // running in the background and later reads use its executable list.
      if(refresh)await this.healthDiscoveryRead;
      else await healthWaitWithin(this.healthDiscoveryRead,deadline);
    }
    const backends=this.backendSnapshot(viaPublic);
    const versionReads:Promise<void>[]=[];
    await Promise.all(backends.map(async backend=>{
      const agent=backend.agent,command=this.executables.get(agent)?.command;
      const saved=this.healthVersions.get(agent);
      const version=saved?.command===command?saved:undefined;
      if(agent!=='pi'&&agent!=='acp'&&backend.installed&&command&&(refresh||!version||Date.now()-version.at>300000)){
        const readKey=JSON.stringify([agent,command]);
        let pending=this.healthVersionReads.get(readKey);
        if(!pending){
          pending=(async()=>{
            let next:{command:string;version:string;error:string;at:number};
            try{
              const args=[...(this.executables.get(agent)?.args||[]),'--version'];
              const target=agent==='antigravity'?agyProcess(command,args):{command,args};
              const result=await this.discover(target.command,target.args,{timeout:agent==='hermes'?20000:10000,windowsHide:true,reject:false,...(agent==='antigravity'?{env:agentChildEnvironment('antigravity')}:{})});
              next={command,version:result.exitCode===0?result.stdout.trim().split(/\r?\n/)[0].slice(0,160):version?.version||'',error:result.exitCode===0?'':'版本检查未成功',at:Date.now()};
            }catch{next={command,version:version?.version||'',error:'版本检查超时或不可用',at:Date.now()};}
            if(this.executables.get(agent)?.command===command)this.healthVersions.set(agent,next);
          })().finally(()=>{this.healthVersionReads.delete(readKey);});
          this.healthVersionReads.set(readKey,pending);
        }
        if(refresh)await pending;
        else versionReads.push(pending);
      }
    }));
    // Slow version probes already started above stay pending for the next
    // health read; this answer reports only versions that actually completed.
    if(!refresh&&versionReads.length)await healthWaitWithin(Promise.all(versionReads),deadline);
    // Assemble runtime state after waiting, so a fast CLI cannot leave
    // another harness's active task count or availability frozen in the past.
    return this.backendSnapshot(viaPublic).map(backend=>{
      const agent=backend.agent,command=this.executables.get(agent)?.command;
      const saved=this.healthVersions.get(agent),version=saved?.command===command?saved:undefined;
      const activeCount=[...new Set([...this.active.keys(),...this.starting])].filter(id=>threadAgent(id)===agent).length;
      return {agent,name:backend.name,installed:backend.installed,available:backend.available,publicAllowed:backend.publicAllowed,state:backend.available?'ready':'unavailable',reason:backend.reason.split(/[\r\n：]/)[0].slice(0,240),version:version?.version||'',versionError:version?.error||'',activeCount,modelCount:this.catalog?this.catalog.models.filter(m=>modelAgent(m.model)===agent).length:null,supportsImages:backend.supportsImages,supportsApproval:backend.supportsApproval,checkedAt:new Date().toISOString(),lastFailure:this.lastFailures.get(agent)||null};
    });
  }
  owns(id:string){return this.active.has(id)||this.starting.has(id);}
  /** Snapshot of every thread `owns` accepts: local active + starting, de-duplicated. A fresh array per call, so callers can never reach the live sets. */
  ownedThreadIds():string[]{return [...new Set([...this.active.keys(),...this.starting])];}
  async resolveApproval(id:string,decision:'accept'|'decline'){
    if(await this.dshBridge.resolveApproval(id,decision))return;
    const question=this.questions.get(id);
    if(question){
      if(decision==='accept')throw Error('请填写问题的回答');
      await this.store.resolveApproval(id,'decline');this.questions.delete(id);question.resolve(null);
      for(const waiter of this.questionAliases.get(id)||[])waiter(null);
      this.questionAliases.delete(id);
      this.hub.publish({type:'approval.resolved',threadId:question.threadId,approvalId:id,decision});return;
    }
    const entry=this.permissions.get(id);if(!entry)throw Error('审批已失效');
    await this.store.resolveApproval(id,decision);this.permissions.delete(id);entry.resolve(decision==='accept');
    this.hub.publish({type:'approval.resolved',threadId:entry.threadId,approvalId:id,decision});
  }
  async answerQuestions(id:string,answers:Record<string,{answers:string[]}>){
    if(await this.dshBridge.answerQuestions(id,answers))return;
    const entry=this.questions.get(id);if(!entry)throw Error('问题已回答或失效');
    const values:Record<string,string>={};
    const questionReplies=entry.questions.map(question=>{
      const answer=answers[question.id]?.answers;
      if(!Array.isArray(answer)||answer.length!==1||!answer[0].trim())throw Error('请回答所有问题');
      values[question.question]=answer[0];return {question:question.question,answer:answer[0]};
    });
    await this.store.resolveApproval(id,'accept');this.questions.delete(id);entry.resolve(values);
    for(const waiter of this.questionAliases.get(id)||[])waiter(values);
    this.questionAliases.delete(id);
    this.hub.publish({type:'user.message',threadId:entry.threadId,text:questionReplies.map(r=>r.answer).join('\n'),questionReplyId:id,questionReplies});
    this.hub.publish({type:'approval.resolved',threadId:entry.threadId,approvalId:id,decision:'accept'});
  }
  /**
   * Phone-facing entry for a reverse interaction raised by a turn the gateway
   * does not run in-process (a desktop-owned ZCode turn it submitted to).
   * The desktop turn is intentionally not copied into `active`: ownership and
   * turn.interrupt must keep routing to zcodeDesktopSteer.
   */
  async askQuestionsPublic(threadId:string,input:any):Promise<Record<string,string>|null>{
    return await this.askQuestions(threadId,input,true);
  }
  async approveToolCallPublic(threadId:string,params:any):Promise<boolean>{
    return await this.approve(threadId,params,true);
  }
  /** True while a phone question card for this thread is still unanswered. */
  hasOpenQuestion(threadId:string){
    for(const [,entry] of this.questions)if(entry.threadId===threadId)return true;
    return false;
  }
  private async askQuestions(threadId:string,input:any,allowExternal=false):Promise<Record<string,string>|null>{
    const run=this.active.get(threadId);
    if(run?.stopped||(!allowExternal&&!run))return null;
    const questions=(Array.isArray(input?.questions)?input.questions:[]).filter((q:any)=>typeof q.question==='string'&&q.question.trim()).map((q:any,index:number)=>({id:'q'+index,question:q.question,header:q.header,options:Array.isArray(q.options)?q.options:[],
      // Pi extension dialogs distinguish a one-line prompt from a multi-line
      // editor and carry a placeholder/initial value; keep those so the two
      // clients can render the right control instead of a generic text box.
      ...(q.placeholder?{placeholder:String(q.placeholder).slice(0,300)}:{}),
      ...(q.multiline===true?{multiline:true}:{}),
      ...(typeof q.initial==='string'?{initial:q.initial.slice(0,20000)}:{}),
      ...(q.secret===true?{isSecret:true}:{})}));
    if(!questions.length)return null;
    // The provider can re-ask the same question after a retry or a reconnect. Each
    // call used to mint a fresh approval id, so the phone showed a new card every
    // time while the previous one turned into a dead "失效" row; unanswered, the
    // stack grew without bound. One open question per distinct text is enough:
    // the repeat joins the existing prompt and settles with the same answer.
    const signature=questions.map((question:{question:string})=>question.question).join('\u0000');
    for(const [existingId,entry] of this.questions){
      if(entry.threadId!==threadId)continue;
      if(entry.questions.map(question=>question.question).join('\u0000')!==signature)continue;
      return new Promise<Record<string,string>|null>(resolve=>{
        const waiters=this.questionAliases.get(existingId)||[];
        waiters.push(resolve);
        this.questionAliases.set(existingId,waiters);
      });
    }
    const id='agent-question-'+randomUUID();
    const questionAnnotation=this.subagentContext(threadId);
    const toParent=questionAnnotation&&questions.length===1&&!questions[0].isSecret&&questions[0].question.startsWith('[ask_parent] ');
    const detail=JSON.stringify({questions,...(toParent?{audience:'parent'}:{})});
    const questionTitle=toParent?'子代理请示父会话':questionAnnotation?'子代理任务 · 需要你的回答':'需要你的回答';
    await this.store.addApproval({id,rpcId:id,method:'agent/question',threadId,approvalId:id,approvalType:'question',title:questionTitle,detail});
    const current=this.active.get(threadId);
    if(current?.stopped||(!allowExternal&&!current)){await this.store.resolveApproval(id,'decline');return null;}
    const result=new Promise<Record<string,string>|null>(resolve=>this.questions.set(id,{threadId,questions,resolve}));
    this.streamBuffer.flush(threadId);this.hub.publish({type:'approval.requested',threadId,approvalId:id,approvalType:'question',title:questionTitle,detail});return result;
  }
  private async approve(threadId:string,params:any,allowExternal=false):Promise<boolean>{
    const nativeId=params?.toolCall?.toolCallId??params?.requestId;
    if(typeof nativeId!=='string'||!nativeId)return this.evaluateApproval(threadId,params,allowExternal);
    const key=`${threadId}\0${this.active.get(threadId)?.turnId}\0${nativeId}`;
    let decision=this.nativePermissionDecisions.get(key);
    if(!decision){decision=this.evaluateApproval(threadId,params,allowExternal);this.nativePermissionDecisions.set(key,decision);}
    return decision;
  }
  private async evaluateApproval(threadId:string,params:any,allowExternal=false):Promise<boolean>{
    const run=this.active.get(threadId);
    if(run?.stopped||(!allowExternal&&!run))return false;
    const annotation=this.subagentContext(threadId);
    if(annotation?.policy&&(annotation.policy.geminiWorkspace||annotation.policy.source===geminiRemotePolicySource)){
      return !geminiFileToolBlocked(params.toolCall,annotation.policy);
    }
    const approvalMeta=this.store.readAgentMeta(threadId) as Meta|undefined;
    const approvalThread=lookupStoreThread(this.store,threadId,true)
      ??((workflowPeerMarker(undefined,approvalMeta?.workflowPeer)||workflowCoordinatorMarker(undefined,approvalMeta?.workflowCoordinator))
        ?this.findStoredWorkflowThread(threadId)
        :undefined);
    if(annotation?.policy&&subagentWriteBlocked(params.toolCall,annotation.policy,approvalThread?.projectPath)){
      // Write outside the task's writablePaths (or into a read-only task) is
      // denied outright: it never becomes an approval the user could allow.
      return false;
    }
    if(annotation?.policy?.approval==='full')return true;
    if(annotation?.policy?.approval==='auto'&&(readOnlyTool(params.toolCall)||params.toolCall?.kind==='edit'&&subagentWriteTargets(params.toolCall).length>0))return true;
    // A delegated task is governed by its parent's grant. The desktop switch
    // must not override a parent that explicitly requires confirmation.
    if(!annotation&&await readRemoteAutoApproval()){
      const current=this.active.get(threadId);
      return allowExternal?!current?.stopped:Boolean(current&&!current.stopped);
    }
    const id='agent-'+randomUUID();
    const baseTitle=params.toolCall?.title||'执行工具';
    const title=annotation?`子代理任务 · ${baseTitle}`:baseTitle;
    const detail=annotation?JSON.stringify({toolCall:params.toolCall?.rawInput||{},subagent:{...(annotation.rootParentId?{rootParentId:annotation.rootParentId}:{}),...(annotation.parentTaskId?{parentTaskId:annotation.parentTaskId}:{}),...(annotation.roundId?{roundId:annotation.roundId}:{})}}):JSON.stringify(params.toolCall?.rawInput||{});
    await this.store.addApproval({id,rpcId:id,method:'agent/permission',threadId,approvalId:id,approvalType:'command',title,detail});
    const current=this.active.get(threadId);
    if(current?.stopped||(!allowExternal&&!current)){await this.store.resolveApproval(id,'decline');return false;}
    const response=new Promise<boolean>(resolve=>this.permissions.set(id,{threadId,resolve}));
    this.streamBuffer.flush(threadId);this.hub.publish({type:'approval.requested',threadId,approvalId:id,approvalType:'command',title,detail});
    return response;
  }
  async models(refresh=false,waitForRefresh=true):Promise<PickerModel[]>{
    if(this.catalogRead&&(!this.catalog||!refresh||this.refreshingAll)){
      if(this.catalog&&(!waitForRefresh||!refresh&&Date.now()-this.catalog.at>=300000))return this.catalog.models;
      return this.catalogRead;
    }
    const now=Date.now(),expired=!this.catalog||now-this.catalog.at>=300000;
    const enabled=process.env.CODEX_MOBILE_CONTROL_AGENTS?.split(',').filter(Boolean);
    const reads:Promise<void>[]=[];
    let changed=false,removed=false;
    for(const agent of Object.keys(commands) as CliAgent[]){
      if(enabled?.length&&!enabled.includes(agent)){
        if(this.pickerChecks.delete(agent))removed=true;
        this.pickerSources.delete(agent);this.pickerStamps.delete(agent);
        continue;
      }
      const check=this.pickerChecks.get(agent);
      // ZCode already has a five-minute entitlement clock. A slot crossing
      // must not launch unrelated CLIs or reset the other sources' TTL.
      const stale=!check||check.stamp!==(agent==='zcode'?zcodeConfigStamp(now):this.agentStamp(agent))||
        agent==='zcode'&&this.protocolErrors.has(agent)&&now-check.at>=30000;
      if(stale)changed=true;
      if(refresh||stale||expired&&agent!=='zcode')reads.push(this.refreshAgentSource(agent,refresh));
    }
    if(!reads.length&&!removed&&this.catalog)return this.catalog.models;
    const pending=Promise.all(reads).then(async()=>{
      // OpenCode can update its own model file during discovery. Reconcile
      // once; further edits belong to the next read or bounded validation.
      const retry=(['opencode','acp'] as const).filter(agent=>{
        const checked=this.pickerChecks.get(agent);
        return checked&&checked.stamp!==this.agentStamp(agent);
      });
      if(retry.length)await Promise.all(retry.map(agent=>this.refreshAgentSource(agent,false)));
      const models=sortAgentModels([...this.pickerSources.values()].flat());
      this.catalog={at:expired||refresh?Date.now():this.catalog!.at,models};
      return models;
    }).finally(()=>{
      if(this.catalogRead===pending){this.catalogRead=undefined;this.refreshingAll=false;}
    });
    this.refreshingAll=refresh;
    this.catalogRead=pending;
    if(this.catalog&&(!waitForRefresh||!refresh&&!changed&&!removed)){
      void pending.catch(()=>{});return this.catalog.models;
    }
    return pending;
  }
  // Only these harnesses read a user-editable config that a stamp tracks; other
  // catalogs have no per-agent configuration to wait for.
  private agentStamp(agent:CliAgent):string|undefined{
    return agent==='deepseek'?deepseekConfigStamp():agent==='opencode'?opencodeConfigStamp():agent==='acp'?customAcpStamp():agent==='zcode'?zcodeConfigFilesStamp():agent==='pi'?piPickerStamp():undefined;
  }
  private async modelsForAgent(agent:CliAgent):Promise<PickerModel[]>{
    const retryable=(message:string)=>Object.assign(new Error(message),{retryable:true});
    if(agent==='pi'){
      if(!hostEnabled(agent))throw retryable('该助手未参与本次模型目录发现，请稍后重试');
      // An exact Pi lookup and the subsequent validation share the same
      // registry. Do not start a full ACP discovery just to check one id.
      const check=this.pickerChecks.get(agent);
      if(!check||Date.now()-check.at>=300000||check.stamp!==this.agentStamp(agent)){
        await this.refreshAgentSource(agent,false);
        if(this.catalog)this.catalog.models=sortAgentModels([...this.pickerSources.values()].flat());
      }
    }else{
      const all=this.models();void all.catch(()=>{});
    }
    // A ready harness must not wait for another harness's CLI discovery timeout.
    if(!this.catalog){
      const own=this.pickerReads.get(agent);
      if(own)await own.catch(()=>{});
      else if(!this.pickerSources.has(agent)){
        // No in-flight read and no settled source covers this agent: either discovery
        // excludes it or this round's read already failed. A successfully read empty
        // catalog does have a settled source (has() true) and must not land here —
        // it is a real "model unavailable" result, handled by the normal return.
        // Awaiting the whole round here would stall validation behind unrelated
        // harnesses, so fail fast with a retryable error instead.
        const included=hostEnabled(agent);
        throw retryable(included?'模型目录验证尚未就绪，请稍后重试':'该助手未参与本次模型目录发现，请稍后重试');
      }
    }
    for(let extra=0;;){
      const stamp=this.agentStamp(agent);
      if(stamp===undefined||this.pickerStamps.get(agent)===stamp)break;
      const own=this.pickerReads.get(agent);
      if(own){await own.catch(()=>{});continue;}
      if(++extra>3){
        process.stderr.write(`[catalog] ${agent} validation gave up: ${this.protocolErrors.get(agent)||'config changed'}\n`);
        throw retryable('模型目录验证未能在新配置下完成（配置持续变化或刷新失败），请稍后重试');
      }
      if(!hostEnabled(agent))
        throw retryable('该助手未参与本次模型目录发现，请稍后重试');
      await this.refreshAgentSource(agent);
      if(this.catalog)this.catalog.models=sortAgentModels([...this.pickerSources.values()].flat());
    }
    return this.pickerSources.get(agent)||this.catalog?.models.filter(model=>modelAgent(model.model)===agent)||[];
  }
  // One harness's catalog read, shared by full discovery rounds and targeted
  // single-agent refreshes. Returns the models plus the config stamp the read
  // actually ran against. succeeded=false leaves the stored source and stamp
  // untouched so a later round can retry against the same config.
  private async readAgentModels(agent:CliAgent,refresh=false):Promise<{models:PickerModel[];stamp:string|undefined;succeeded:boolean}>{
    const models:PickerModel[]=[];
    // Success is tracked explicitly: a failed read must neither apply its
    // (possibly partial) list nor stamp the previous source as if it had been
    // read against the current config. Failure keeps both untouched so the
    // next round can retry and revalidate.
    let succeeded=false;
    let stamp=this.agentStamp(agent);
    try{
      const engine=agent as Exclude<Agent,'codex'>;
      if(engine==='acp'){
        const configurations=readCustomAcp();
        const commands=new Set<string>();
        if(!configurations.length){this.commandCapabilities.delete(agent);this.executables.delete(agent);this.discoveryErrors.set(agent,'尚未添加 ACP 助手');succeeded=true;return {models,stamp,succeeded};}
        let firstError='';
        for(const entry of configurations){
          try{
            const catalog=await readHarnessCatalog('acp',entry.command,process.cwd(),this.discover,refresh,entry.args);
            for(const command of catalog.supportedCommands)commands.add(command);
            models.push(...catalog.models.map(model=>({...model,model:customAcpModel(entry.id,model.model.slice('acp::'.length)),displayName:entry.name+' · '+model.displayName.replace(/^自定义 ACP · /,'')})));
          }catch(error){firstError||=String((error as Error).message);}
        }
        if(models.length){this.executables.set(agent,{command:configurations[0].command,source:'configured'});this.discoveryErrors.delete(agent);this.protocolErrors.delete(agent);}
        else{this.executables.delete(agent);this.discoveryErrors.set(agent,firstError||'ACP 助手暂不可用');}
        this.commandCapabilities.set(agent,[...commands]);
        succeeded=true;return {models,stamp,succeeded};
      }
      const command=(await this.executable(agent)).command;
      if(engine==='deepseek'){
        try{
          models.push(...await this.dshBridge.models());
          this.protocolErrors.delete(agent);this.imageCapabilities.set(agent,true);this.planCapabilities.set(agent,false);succeeded=true;
        }catch(error){this.protocolErrors.set(agent,(error as Error).message);}
        return {models,stamp,succeeded};
      }
      if(engine==='zcode'){
        try{const catalog=await readZcodeCatalog(this.executables.get(agent)!,process.cwd(),this.launch);this.protocolErrors.delete(agent);this.imageCapabilities.set(agent,catalog.supportsImages);this.planCapabilities.set(agent,true);models.push(...catalog.models);succeeded=true;}
        catch(error){this.protocolErrors.set(agent,(error as Error).message);}
        // An edit during the RPC must invalidate the result, not re-date it.
        return {models,stamp,succeeded};
      }
      if(engine==='hermes'||engine==='opencode'||engine==='pi'||engine==='commandcode'){
        try{
          if(engine==='opencode'){await refreshOpencodeModels(command,process.cwd(),this.discover,refresh);stamp=opencodeConfigStamp();}
          // Pi's model list comes from its native RPC client: pi-acp returned an
          // empty catalog here (222 picker entries, zero of them pi::), so Pi
          // never appeared as a selectable harness at all.
          const catalog=engine==='pi'?await readPiRpcCatalog():await readHarnessCatalog(engine,command,process.cwd(),this.discover);
          this.protocolErrors.delete(agent);this.imageCapabilities.set(agent,catalog.supportsImages);this.planCapabilities.set(agent,catalog.supportsPlanMode);this.commandCapabilities.set(agent,catalog.supportedCommands);models.push(...catalog.models);succeeded=true;
        }catch(error){
          const message=String((error as Error).message);
          // The sidebar only shows a short reason, which made a failing Pi
          // catalog impossible to diagnose from the API alone.
          if(engine==='pi')process.stderr.write(`[pi-catalog] ${message}\n${(error as Error).stack||''}\n`);
          this.protocolErrors.set(agent,message);
        }
        return {models,stamp,succeeded};
      }
      const add=(id:string,name:string)=>{
        const fixed=engine==='antigravity'?agyVariant.exec(id)?.[1]:undefined;
        const contextWindow=engine==='antigravity'?agyBaselineContextWindow(id):null;
        models.push({model:`${engine}::${id}`,displayName:`${agentNames[engine]} · ${name}`,supportedReasoningEfforts:fixed?[{reasoningEffort:fixed}]:[],defaultReasoningEffort:fixed,...(contextWindow?{contextWindow}:{})});
      };
      if(engine==='antigravity'){
        // AGY catalogs encode effort as model variants (gemini-x-high). Collapse them into one
        // base model with selectable efforts, and pass the choice via --effort at launch.
        const baseModels=new Map<string,PickerModel>();
        let result;
        try{
          const target=agyProcess(command,['models']);
          // The model list belongs to the authenticating account: probe with the
          // same CLI isolation environment as real turns (inside the try so an
          // invalid isolation config surfaces as the catalog error).
          const systemModels=agyCliIsolation().systemModels||[];
          const outputs=await Promise.all([undefined,...systemModels.slice(0,1)].map(model=>this.discover(target.command,target.args,{timeout:30000,windowsHide:true,reject:false,env:agentChildEnvironment('antigravity',{},model)})));
          for(const output of outputs)if(output.exitCode!==0)throw Error(output.stderr||output.stdout||'AGY 模型目录读取失败');
          const stdout=outputs.flatMap((output,index)=>output.stdout.split(/\r?\n/).filter(line=>{
            if(!systemModels.length)return true;
            const base=line.split('\t')[0].replace(agyVariant,'');
            return systemModels.includes(base)===(index===1);
          })).join('\n');
          result={...outputs[0],stdout};
          if(!result.stdout.split(/\r?\n/).some(line=>/^([\w.-]+)\t(.+)$/.test(line)))throw Error('AGY 未返回可用模型目录');
        }catch(error){
          // A transient catalog failure must not erase models or interrupt existing conversations.
          const previous=this.catalog?.models.filter(m=>modelAgent(m.model)===engine)||[];
          if(previous.length){models.push(...previous);return {models,stamp:undefined,succeeded};}
          this.protocolErrors.set(engine,String((error as Error).message));return {models,stamp:undefined,succeeded};
        }
        this.protocolErrors.delete(agent);
        add('default','默认模型');
        for(const line of result.stdout.split(/\r?\n/)){
          const match=/^([\w.-]+)\t(.+)$/.exec(line);
          if(!match)continue;
          const variant=agyVariant.exec(match[1])?.[1];
          const base=variant?match[1].slice(0,-variant.length-1):match[1];
          const name=match[2].replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)$/i,'');
          const existing=baseModels.get(base);
          if(existing){
            if(variant&&!existing.supportedReasoningEfforts.some(e=>e.reasoningEffort===variant))existing.supportedReasoningEfforts.push({reasoningEffort:variant});
          }else{
            const contextWindow=agyBaselineContextWindow(base);
            const entry:PickerModel={model:`${engine}::${base}`,displayName:`${agentNames[engine]} · ${name}`,supportedReasoningEfforts:variant?[{reasoningEffort:variant}]:[],defaultReasoningEffort:variant,...(contextWindow?{contextWindow}:{})};
            baseModels.set(base,entry);models.push(entry);
          }
        }
        for(const entry of baseModels.values()){
          // CLI variant order is a catalog order, not slider intensity.
          const effortOrder=agyEfforts;
          entry.supportedReasoningEfforts.sort((a,b)=>effortOrder.indexOf(a.reasoningEffort)-effortOrder.indexOf(b.reasoningEffort));
          if(entry.supportedReasoningEfforts.some(e=>e.reasoningEffort==='medium'))entry.defaultReasoningEffort='medium';
          else{
            const ordered=effortOrder.find(e=>entry.supportedReasoningEfforts.some(x=>x.reasoningEffort===e));
            if(ordered)entry.defaultReasoningEffort=ordered;
          }
        }
      }else{
        const catalog=await readAgentCatalog(engine,command,this.discover).catch(()=>({models:[],supportsImages:undefined,supportedCommands:[]}));
        this.commandCapabilities.set(agent,catalog.supportedCommands);
        if(typeof catalog.supportsImages==='boolean')this.imageCapabilities.set(agent,catalog.supportsImages);
        const addConfiguredClaude=(base:PickerModel[])=>{
          if(agent!=='claude')return;
          const levels=base.find(entry=>entry.supportedReasoningEfforts?.length)?.supportedReasoningEfforts??[];
          const present=new Set(base.map(entry=>entry.model));
          for(const id of configuredClaudeModelIds()){const model=`claude::${id}`;if(present.has(model))continue;present.add(model);base.push({model,displayName:`${agentNames.claude} · ${id}`,supportedReasoningEfforts:levels.map(entry=>({...entry}))});}
        };
        if(catalog.models.length){
          models.push(...catalog.models);
          addConfiguredClaude(models);
          succeeded=true;return {models,stamp:undefined,succeeded};
        }
        add('default','默认模型');
        // Claude has no models subcommand: it treats this word as a prompt and starts a session.
        if(agent==='claude'){addConfiguredClaude(models);succeeded=true;return {models,stamp:undefined,succeeded};}
        const result=await this.discover(command,['models'],{timeout:12000,windowsHide:true,reject:false});
        for(const line of result.stdout.split(/\r?\n/)){
          const match=/^\s*[-*]\s+([\w.-]+)(?:\s|$)/.exec(line);
          if(match)add(match[1],match[1]);
        }
      }
      succeeded=true;
      return {models,stamp:undefined,succeeded};
    }catch(error){
      this.executables.delete(agent);this.discoveryErrors.set(agent,String((error as Error).message));
      return {models,stamp,succeeded:false};
    }
  }
  // Full refresh, settings edits and dispatch retries share one read per
  // harness. A late failure leaves the last validated source intact.
  private refreshAgentSource(agent:CliAgent,refresh=true):Promise<void>{
    const existing=this.pickerReads.get(agent);
    if(existing)return existing;
    const started=Date.now();
    this.pickerPending.add(agent);
    const read=this.readAgentModels(agent,refresh).then(result=>{
      const stamp=agent==='zcode'?zcodeConfigStamp(started,result.stamp):result.stamp;
      const at=Date.now();
      const failure=this.protocolErrors.get(agent)||this.discoveryErrors.get(agent)||'';
      const status=/timed? ?out|超时|ETIMEDOUT/i.test(failure)?'timeout':result.succeeded&&!this.protocolErrors.has(agent)?'ok':'failed';
      this.sourceTimings.set(agent,{agent,at,ms:at-started,status});
      this.pickerChecks.set(agent,{at,stamp});
      if(result.succeeded){
        this.pickerSources.set(agent,result.models);
        this.pickerStamps.set(agent,result.stamp);
      }
    }).finally(()=>{
      this.pickerPending.delete(agent);
      this.pickerReads.delete(agent);
    });
    this.pickerReads.set(agent,read);
    return read;
  }
  async validate(model?:string,id?:string){
    if(model?.startsWith('deepseek::'))model='deepseek::'+canonicalDeepseekModel(model.slice('deepseek::'.length));
    const agent=id?threadAgent(id):modelAgent(model);
    if(model&&modelAgent(model)!==agent)throw Error('这个会话属于 '+agentNames[agent]+'，请在新会话中切换助手');
    const meta:Meta|undefined=id&&(agent==='antigravity'||agent==='claude')
      ?(await this.store.readAgentMetaBatch([id])).get(id):undefined;
    if(model?.startsWith('antigravity::desktop/')){
      // A desktop model only runs on a desktop-owned conversation: CLI and ACP
      // threads fail here, before the desktop catalog probe, so a cross-channel
      // pick never reaches the CLI as a raw model id.
      if(id&&agent==='antigravity'&&!(await this.agyDesktopThreadAsync(id,meta)))throw Error('桌面模型仅适用于 AGY 桌面会话；请为这个会话重新选择 CLI 模型');
      if(!(await agyDesktopModels()).some(entry=>entry.model===model))throw Error('所选 AGY 桌面模型不可用，请刷新模型目录');
      return;
    }
    if(id&&agent==='antigravity'&&await this.agyDesktopThreadAsync(id,meta)){
      if(model&&!model.startsWith('antigravity::desktop/'))throw Error('这个 AGY 桌面会话只能选择 Antigravity 桌面模型');
      return;
    }
    if((id&&(meta?.transport==='acp'||id.startsWith('claude-desktop-'))||model?.startsWith('antigravity::acp/'))&&(agent==='claude'||agent==='antigravity')){
      if(id?.startsWith('claude-desktop-')){
        if(model&&!model.startsWith('claude::'))throw Error('这个会话属于 Claude，请在新会话中切换助手');
        if(!claudeDesktopSessions.peek(id))await claudeDesktopSessions.find(id);
        // A live desktop peer takes plain inbox messages in its own model, so
        // its selection needs no ACP catalog probe before a phone send.
        if(claudeDesktopSessions.livePeer(id)?.socketPath)return;
      }
      const catalog=await this.officialModels(agent);
      if(!catalog.available)throw Error(catalog.reason);
      if(model&&!catalog.models.some(entry=>entry.model===model.replace('antigravity::acp/','antigravity::')))throw Error('该模型不在 ACP 目录中');
      return;
    }
    const models=model?await this.modelsForAgent(agent as CliAgent):[];
    if(model&&!models.some(m=>m.model===model)){
      // Legacy AGY selections encode effort as a variant suffix (…-high); those collapse
      // into the base model with an explicit --effort, so accept them when the base exists.
      const legacy=/^(antigravity::[\w.-]+)-(low|medium|high|xhigh|max)$/.exec(model);
      if(!legacy||!models.some(m=>m.model===legacy[1]))throw Error(agent==='opencode'?'模型已不在当前可用目录，请重新选择':'此助手或模型不可用，请刷新模型列表');
    }
  }
  async usage(id:string,agent:Agent=threadAgent(id),selectedModel?:string,metaSnapshot?:Meta|null){
    // null means the gateway already checked and found no session.
    const meta:Meta=metaSnapshot!==undefined?metaSnapshot||{}:id?(await this.store.readUsageMeta(id))||{}:{};
    // A Pi or AGY-ACP snapshot written before cache reads were folded into
    // input keeps the two counters apart, so the phone's hit rate exceeds 100%
    // and total omits cache reads. Repair idle snapshots here; live turns repair via the marker.
    if(agent==='pi'||(agent==='antigravity'&&meta.transport==='acp'))this.normalizePiTokens(meta);
    const agySession=agent==='antigravity'&&meta.transport!=='acp'?(typeof meta.session==='string'&&meta.session?meta.session:/^antigravity-[a-f0-9-]{36}$/i.test(id)?id.slice('antigravity-'.length):''):'';
    const nativeTokens=agent==='deepseek'&&meta.session?await deepseekNativeSessions.usage(meta.session):agySession?await agyWorkerCall<AgyTokens>('readAgySessionTokens',[agySession,undefined,meta.actualModel||meta.model]):null;
    let tokens:Record<string,number|string|null>|null=nativeTokens?{...meta.tokens,...nativeTokens}:meta.tokens||null;
    let contextSnapshot:{context:number;contextWindow:number;contextState:string}|undefined;
    if(agent==='zcode'&&meta.session){
      // Native session/usage mixes current input with cumulative output and can
      // omit cache reads. Per-request accounting is the cumulative source.
      const disk=await readZcodeSessionTokensAsync(meta.session,meta.tokens);
      const cwd=lookupStoreThread(this.store,id,true)?.projectPath;
      const live=cwd?await withZcodeRuntime(cwd,async request=>{
        const usage=disk?null:await request('session/usage',{sessionId:meta.session});
        const snapshot=await request('session/read',{sessionId:meta.session,contentProfile:'index'}).catch(()=>null);
        return {usage,projection:snapshot?.projection};
      }).catch(()=>null):null;
      const usage=live?.usage;
      if(disk){
        tokens={...tokens,...disk};
      }else if(usage?.sessionId===meta.session&&['inputTokens','outputTokens','reasoningTokens','cacheReadTokens','totalTokens'].every(key=>typeof usage[key]==='number'&&Number.isFinite(usage[key])&&usage[key]>=0)){
        tokens={...tokens,input:usage.inputTokens,output:usage.outputTokens,reasoning:usage.reasoningTokens,cached:usage.cacheReadTokens,total:usage.totalTokens};
      }
      const projection=live?.projection;
      if(projection&&projection.contextWindow>0&&projection.contextUsed>=0)contextSnapshot={context:projection.contextUsed,contextWindow:projection.contextWindow,contextState:'reported'};
    }
    // Claude Desktop turns run inside the desktop CLI, so the gateway never
    // records their usage events; the native transcript is the durable source.
    if(agent==='claude'&&id?.startsWith('claude-desktop-')){
      const row=claudeDesktopSessions.peek(id)??await claudeDesktopSessions.find(id).catch(()=>null);
      if(row){
        const native=await readClaudeTranscriptSummary(row.cliSessionId).catch(()=>null);
        if(native?.tokens)tokens={...(tokens||{}),...native.tokens};
      }
    }
    // Tell a gateway running newer code that this snapshot already counts cache
    // inside input; older hosts omit the marker and get projected on the way in.
    if(agent==='pi'&&tokens)tokens={...tokens,cacheAccounting:'in-input'};
    return {quota:{windows:[],source:agent,stale:false},tokens:contextSnapshot?{...tokens,...contextSnapshot}:tokens};
  }
  private normalizePiTokens(meta:Meta){
    if(meta.tokensAccounting==='cache-in-input')return false;
    const tokens=meta.tokens;
    if(tokens){
      const cached=typeof tokens.cached==='number'?tokens.cached:0,input=typeof tokens.input==='number'?tokens.input:null;
      if(input!==null&&cached>0){
        tokens.input=input+cached;
        if(typeof tokens.output==='number')tokens.total=tokens.input+tokens.output;
      }
      const window=typeof tokens.contextWindow==='number'?tokens.contextWindow:null;
      const context=typeof tokens.context==='number'?tokens.context:null;
      if(window&&window>0&&typeof tokens.last==='number'&&tokens.last>window&&context!==null&&context>=0){
        tokens.last=context;
      }
    }
    meta.tokensAccounting='cache-in-input';
    return Boolean(tokens);
  }
  async steer(id:string,text:string,images:ImageAttachment[]=[],files:FileAttachment[]=[],requestId?:string,permission?:string,model?:string,effort?:string,options?:{noPreempt?:boolean;expectedTurnId?:string}){
    const meta:Meta=this.store.readAgentMeta(id)||{};
    const run=this.active.get(id);
    const checkTurn=()=>{
      if(options?.expectedTurnId&&(!run||run.stopped||run.turnId!==options.expectedTurnId||this.active.get(id)!==run))throw Error('子任务运行轮次已变化，未发送引导');
    };
    checkTurn();
    const bridgeSession=meta.session||(id.startsWith('deepseek-session-')?id.slice('deepseek-'.length):'');
    if(threadAgent(id)==='deepseek'&&!run&&bridgeSession&&!meta.subagentPolicy){
      if(!text.trim()&&!images.length&&!files.length)throw Error('引导消息不能为空');
      const resolvedFiles=await resolveFiles(files),imageBlocks=await imageInputs(images),prompt=text+filePrompt(resolvedFiles);
      const content=[{type:'text',text:prompt},...imageBlocks.map(image=>{
        const match=/^data:([^;]+);base64,(.*)$/.exec(image.url)!;return {type:'image',mediaType:match[1],data:match[2]};
      })];
      if(await this.deepseekBridgePrompt(bridgeSession,prompt,'steer',requestId,undefined,undefined,content,undefined,{text,images,files},permission||meta.permission)){
        return;
      }
      throw Error('当前 DeepSeek 轮次不可引导，引导消息仍保留在队列中');
    }
    // A desktop Claude Code session that is still running owns its transcript and
    // exposes Claude Code's local peer inbox. Route the guide there instead of
    // refusing it as non-steerable; the desktop process queues it into the same
    // conversation and writes both the message and the reply to its own JSONL.
    if(!run&&id.startsWith('claude-desktop-')&&await this.claudeDesktopInboxSteer(id,text,images,files,requestId)){
      return {delivery:'queue'} as const;
    }
    const claudeAcpGuide=threadAgent(id)==='claude'&&meta.transport==='acp';
    if(claudeAcpGuide){
      const steerable=()=>!!run&&!run.stopped&&typeof run.process.steer==='function'&&(typeof run.process.canSteer!=='function'||run.process.canSteer());
      if(!steerable())throw new SubmissionNotStartedError('当前 Claude 轮次不可引导，请排队发送');
      const [resolvedFiles,imageBlocks]=await Promise.all([resolveFiles(files),imageInputs(images)]);
      const prompt=text+filePrompt(resolvedFiles);
      const nativeImages=imageBlocks.map(image=>{
        const match=/^data:([^;]+);base64,(.*)$/.exec(image.url)!;
        return {mimeType:match[1],data:match[2]};
      });
      checkTurn();
      if(this.active.get(id)!==run||run!.stopped||!steerable())throw new SubmissionNotStartedError('当前 Claude 轮次不可引导，请排队发送');
      this.streamBuffer.flush(id);
      try{await run!.process.steer(prompt,nativeImages);}
      catch(error){
        if(/不支持运行中引导|当前轮次不可引导/.test(String((error as Error)?.message)))throw new SubmissionNotStartedError('当前 Claude 轮次不可引导，请排队发送');
        throw error;
      }
      this.hub.publish({type:'user.message',threadId:id,turnId:run!.turnId,text,images,files,...(requestId?{requestId}:{}),steer:true});
      return {delivery:'guide'} as const;
    }
    const agyAcpGuide=threadAgent(id)==='antigravity'&&meta.transport==='acp';
    if(threadAgent(id)==='pi'||agyAcpGuide){
      if(!run||run.stopped)throw new SubmissionNotStartedError('当前轮次不可引导，请排队发送');
      const [resolvedFiles,imageBlocks]=await Promise.all([resolveFiles(files),imageInputs(images)]);
      const prompt=text+filePrompt(resolvedFiles);
      const nativeImages=imageBlocks.map(image=>{
        const match=/^data:([^;]+);base64,(.*)$/.exec(image.url)!;
        return {type:'image' as const,mimeType:match[1],data:match[2]};
      });
      checkTurn();
      if(agyAcpGuide){
        if(this.active.get(id)!==run||run.stopped||!run.process.steer)throw new SubmissionNotStartedError('AGY 当前轮次不可引导，请排队发送');
        this.streamBuffer.flush(id);
      }
      await run.process.steer(prompt,nativeImages);
      this.hub.publish({type:'user.message',threadId:id,turnId:run.turnId,text,images,files,...(requestId?{requestId}:{}),steer:true});
      return {delivery:'guide'} as const;
    }
    if(threadAgent(id)==='zcode'){
      if(!run||run.stopped)throw Error('当前 ZCode 轮次不可引导，引导消息仍保留在队列中');
      const [resolvedFiles,resolvedImages]=await Promise.all([resolveFiles(files),resolveImageFiles(images)]);
      const prompt=text+filePrompt(resolvedFiles);
      if(!prompt.trim()&&!resolvedImages.length)throw Error('引导消息不能为空');
      checkTurn();
      const delivery=await run.process.steer(prompt,resolvedImages,requestId,model,effort,options);
      const queued=delivery==='queue';
      this.hub.publish({type:'user.message',threadId:id,turnId:run.turnId,text,images,files,
        ...(requestId?{requestId}:{}),...(!queued?{steer:true as const}:{status:'queued'})});
      return {delivery:queued?'queue':'guide'} as const;
    }
    if(threadAgent(id)==='antigravity'&&meta.transport!=='acp'&&await this.agyDesktopThreadAsync(id,meta)){
      // Desktop turns run in the desktop's language server, not in this process.
      // Guidance therefore has to go out over the same RPC the desktop composer
      // uses; the previous refusal left the phone's 引导 permanently unusable on
      // every AGY desktop conversation.
      const [resolvedFiles,media]=await Promise.all([resolveFiles(files),desktopMediaInputs(images)]);
      const prompt=text+filePrompt(resolvedFiles);
      if(!prompt.trim()&&!media.length)throw Error('引导消息不能为空');
      const host=agyDesktopHost();
      if(!host)throw new SubmissionFailure('not_started','AGY 桌面端语言服务未运行：请打开 Antigravity 桌面端（进入任一会话）后重试');
      const session=id.slice('antigravity-'.length);
      // An already finished turn cannot absorb the text. Report it as the end of
      // the turn (the queue then starts it as the next message) instead of
      // pretending the guidance merged into a reply nobody is writing.
      if(await agyDesktopRunning(session,host)===false)throw new SubmissionFailure('writer_occupied','AGY 桌面本轮已结束，引导已保留，请重试发送');
      checkTurn();
      await agyDesktopSteer(session,prompt,host,requestId,media);
      this.hub.publish({type:'user.message',threadId:id,text,images,files,...(requestId?{requestId}:{}),steer:true});
      return {delivery:'guide'} as const;
    }
    // AGY --input-format stream-json runs one turn per line. A second line
    // bypasses the durable queue and can outlive this turn's output reader.
    throw new SubmissionNotStartedError('当前会话不可引导，请使用排队发送');
  }
  // Desktop-owned DSH sessions have no managed run here: the turn lives in the
  // desktop process, so "steer" means handing text to the bridge host that owns
  // it. Attachment is not required, only a live host.
  private deepseekSteerableNow(id:string,meta:Meta){
    if(threadAgent(id)!=='deepseek'||this.owns(id))return false;
    return !!(meta.session||id.startsWith('deepseek-session-'))&&this.dshBridge.available();
  }
  async deepseekSteerable(id:string){
    if(threadAgent(id)!=='deepseek'||this.owns(id))return false;
    const meta:Meta=(await this.store.readAgentMetaBatch([id])).get(id)||{};
    if(!meta.session&&!id.startsWith('deepseek-session-'))return false;
    return this.dshBridge.available()||await this.dshBridge.ensure();
  }
  async settings(id:string){
    const meta:Meta=(await this.store.readAgentMetaBatch([id])).get(id)||{};
    if(id.startsWith('claude-desktop-')){
      const selection=await this.claudeDesktopSelection(id);
      if(selection){
        const permissionMode=typeof selection.raw?.permissionMode==='string'?selection.raw.permissionMode:'';
        const run=this.active.get(id);
        const inboxSteerable=Boolean(claudeDesktopSessions.livePeer(id)?.socketPath);
        const canSteer=inboxSteerable||!!run&&!run.stopped&&typeof run.process.steer==='function'&&(typeof (run.process as any).canSteer!=='function'||(run.process as any).canSteer());
        // The desktop meta stores the requested alias (claude-opus-5-5), while a
        // configured relay may actually serve another model (deepseek-v4.1-flash).
        // Report the model last served by the transcript when the catalog offers it
        // so the phone's chip names the model that is really answering.
        let model=meta.model||selection.model||'';
        let actualModel=typeof meta.actualModel==='string'?meta.actualModel:undefined;
        const row=claudeDesktopSessions.peek(id)??await claudeDesktopSessions.find(id).catch(()=>null);
        if(row){
          const native=await readClaudeTranscriptSummary(row.cliSessionId).catch(()=>null);
          if(native?.model){
            actualModel=native.model;
            const candidate='claude::'+native.model;
            const catalog=await this.modelsForAgent('claude').catch(()=>[] as PickerModel[]);
            if(catalog.some(entry=>entry.model===candidate))model=candidate;
          }
        }
        return {model,effort:meta.effort||selection.effort||'',canSteer,
          ...(actualModel?{actualModel}:{}),
          permission:meta.permission??(permissionMode==='bypassPermissions'?'full':permissionMode==='acceptEdits'?'auto':'ask')};
      }
    }
    // Surface the real channel on read too: a polluted selection repaired here
    // lets the phone's picker offer only the conversation's own channel models.
    const isAgy=threadAgent(id)==='antigravity';
    const isAgyNonAcp=isAgy&&meta.transport!=='acp';
    const summaryState=isAgyNonAcp?await agyDesktopSessions.summaryStateAsync(id):{isDesktop:false,summary:null};
    const desktop=summaryState.summary;
    const isDesktop=isAgyNonAcp&&(summaryState.isDesktop||(meta.transport!=='cli'&&!meta.session&&Boolean(meta.model?.startsWith('antigravity::desktop/'))));
    if(isAgy&&!isDesktop)this.repairAgyCliMetaWithDesktop(id,meta,false);
    const policy=meta.subagentPolicy?{...meta.subagentPolicy,...this.subagentContext(id,meta)?.policy}:undefined;
    const run=this.active.get(id);
    // A desktop AGY turn is steerable through the desktop's own RPC even though
    // this process holds no child run for it.
    const runCanSteer=!!run&&!run.stopped&&typeof run.process.steer==='function'&&(typeof (run.process as any).canSteer!=='function'||(run.process as any).canSteer());
    const canSteer=runCanSteer
      ||isAgyNonAcp&&isDesktop
      ||this.deepseekSteerableNow(id,meta);
    const legacy=isAgyNonAcp&&meta.model&&!meta.model.startsWith('antigravity::desktop/')?agyVariant.exec(meta.model):null;
    const desktopPicked=desktop?.model||desktop?.modelLabel?agyDesktopPageSelection(desktop,meta):null;
    const metaDesktop=meta.model?.startsWith('antigravity::desktop/')?agyDesktopModelSelection(meta.model):null;
    const selectedModel=desktopPicked?.model||metaDesktop?.model||(legacy?meta.model!.slice(0,-legacy[1].length-1):meta.model);
    // The level must belong to the model being reported. A level stored for a
    // different model (or a picker model without levels) must not be attached.
    const selectedEffort=desktopPicked?.model
      ?desktopPicked.effort
      :metaDesktop?.model===selectedModel?(metaDesktop?.effort||meta.effort||'')
      :meta.model===selectedModel?(meta.effort||legacy?.[1]||''):(legacy?.[1]||'');
    // Extension status/widget state rides along so a client opening the thread
    // cold can restore the surfaces without replaying history. editorText is
    // intentionally absent — a late restore would overwrite the local draft.
    // Present-but-empty means "cleared"; absent means an older server or an
    // extension that never wrote state.
    return {model:selectedModel,effort:selectedEffort,canSteer,...(canSteer&&threadAgent(id)==='antigravity'&&meta.transport==='acp'?{agyPromptSteer:true}:{}),permission:policy?.approval??meta.permission,...(policy?{subagentPolicy:policy}:{}),...(meta.actualModel?{actualModel:meta.actualModel}:{}),...(meta.extUi?{extUi:meta.extUi}:{})};
  }
  private async ensureNativeDeepSeekThread(id:string){
    if(!id.startsWith('deepseek-'))return null;
    const session=(await deepseekNativeSessions.list()).find(session=>session.thread.id===id);if(!session)return null;
    if(!lookupStoreThread(this.store,id)){
      await this.store.upsertThread({id,projectPath:session.thread.projectPath,title:session.thread.title,status:session.thread.status});
    }
    const meta:Meta=this.store.readAgentMeta(id)||{};
    if(!this.active.has(id))this.store.writeAgentMeta(id,{...meta,session:session.sessionId,model:session.model||meta.model,effort:session.effort||meta.effort});
    return session;
  }
  private async ensureNativeZcodeThread(id:string){
    if(!id.startsWith('zcode-'))return null;
    const meta:Meta=this.store.readAgentMeta(id)||{};
    const session=(await zcodeNativeSessions.list()).find(session=>session.thread.id===id||session.sessionId===meta.session);if(!session)return null;
    if(!lookupStoreThread(this.store,id))await this.store.upsertThread({...session.thread,id});
    this.store.writeAgentMeta(id,{...meta,session:session.sessionId,model:session.model||meta.model,effort:session.effort||meta.effort});
    return session;
  }
  async resume(id:string){
    const desktop=await claudeDesktopSessions.find(id);if(desktop){this.hub.publish({type:'thread.started',threadId:id,thread:desktop.thread});return;}
    const native=await this.ensureNativeDeepSeekThread(id);
    const meta:Meta=this.store.readAgentMeta(id)||{};
    if(native&&!this.active.has(id)&&!meta.subagentPolicy)await this.dshBridge.connect(native.sessionId);
    await this.ensureNativeZcodeThread(id);const thread=lookupStoreThread(this.store,id);if(!thread)throw Error('会话不存在');this.hub.publish({type:'thread.started',threadId:id,thread});
  }
  async control(id:string,operation:{kind:'compact'|'goal';objective?:string;status?:'active'|'paused'|'complete'}&ZcodeControlSettings){
    const agent=threadAgent(id);
    if(operation.objective!==undefined&&operation.status!==undefined&&operation.status!=='active')throw Error('请分别保存目标和更改目标状态');
    const compactInputId=randomUUID();
    const compactId=`manual-compact:${compactInputId}`;
    const publishCompact=(status:'running'|'ok'|'error')=>this.hub.publish({type:'context.compaction',threadId:id,itemId:compactId,status,title:status==='running'?'正在压缩上下文':status==='ok'?'上下文已压缩':'上下文压缩失败'});
    if(agent==='zcode'){
      const native=await this.ensureNativeZcodeThread(id);
      const thread=lookupStoreThread(this.store,id,true),meta=this.store.readAgentMeta(id)||{};
      const sessionId=native?.sessionId??meta.session;
      if(!thread?.projectPath||!sessionId)throw Error('ZCode 会话尚未建立');
      const method=operation.kind==='compact'?'session/compact':'session/goal';
      const params=operation.kind==='compact'?{inputId:compactInputId}:
        {...(operation.objective!==undefined?{action:'set',objective:operation.objective}:{action:operation.status==='active'?'resume':operation.status==='paused'?'pause':operation.status==='complete'?'clear':'show'}),inputId:randomUUID()};
      const settings={model:operation.model,effort:operation.effort,permission:operation.permission,mode:operation.mode};
      const invoke=async(request:(method:string,params:any)=>Promise<any>)=>{await configureZcodeControl(request,sessionId,settings);return request(method,{sessionId,...params});};
      if(operation.kind==='compact'){
        const executable=await this.executable('zcode');
        await new Promise<void>((resolve,reject)=>{
          let admitted=false;
          void controlZcodeSession(executable,thread.projectPath!,sessionId,'session/compact',params,this.launch,()=>{admitted=true;publishCompact('running');resolve();})
            .then(()=>{publishCompact('ok');this.hub.publish({type:'usage.updated',threadId:id});},error=>{
              publishCompact('error');
              if(admitted)this.hub.publish({type:'error',threadId:id,message:String(error.message)});else reject(error);
            });
        });
        return {ok:true};
      }
      const result=await withZcodeRuntime(thread.projectPath,invoke)??await controlZcodeSession(await this.executable('zcode'),thread.projectPath,sessionId,method,params,this.launch,undefined,settings);
      const target=result.snapshot?.projection?.target;
      if(operation.status!=='complete'&&!target)throw Error(result.response||'ZCode 未返回目标状态');
      const goal=zcodeGoal(target);
      this.hub.publish({type:'thread.history.changed',threadId:id});
      return {goal:goal??null,startedTurn:result.startedTurn===true};
    }
    if(agent==='deepseek'){
      const native=await this.ensureNativeDeepSeekThread(id),meta=this.store.readAgentMeta(id)||{};
      const sessionId=native?.sessionId??meta.session;
      if(!sessionId)throw Error('DSH 会话尚未建立');
      const client=await this.dshBridge.connect(sessionId);if(!client)throw Error('DSH 桌面桥未连接');
      if(operation.model&&operation.model!=='deepseek::default'){
        const [provider,model]=JSON.parse(canonicalDeepseekModel(operation.model.replace(/^deepseek::/,'')));
        await client.selectModel(sessionId,{provider,model,...(operation.effort?{reasoningEffort:operation.effort}:{})});
      }
      if(operation.permission)await client.setPermission(sessionId,operation.permission);
      if(operation.kind==='compact'){
        if(!this.dshBridge.supportsControl('compact'))throw Error('DSH 桌面桥需要更新后才能手动压缩');
        publishCompact('running');
        void client.control(sessionId,operation).then(()=>{publishCompact('ok');this.hub.publish({type:'usage.updated',threadId:id});},(error:Error)=>{
          publishCompact('error');this.hub.publish({type:'error',threadId:id,message:error.message});
        });
        return {ok:true};
      }
      const result=await client.control(sessionId,operation),goal=deepseekGoal(result.goal);
      this.hub.publish({type:'thread.history.changed',threadId:id});
      return {goal:goal??null};
    }
    // Pi's native RPC compact() is unconditional (piRpcAdapter), so it must not
    // depend on a catalog read having populated commandCapabilities in this
    // host process, nor on meta.session: start() derives the Pi session id
    // from the thread id when none is stored yet.
    const compactCommand=(agent==='pi'||agent==='antigravity')&&operation.kind==='compact'?'compact':this.commandCapabilities.get(agent as CliAgent)?.find(command=>command==='compact'||command==='compress');
    if(operation.kind==='compact'&&compactCommand){
      const meta=this.store.readAgentMeta(id)||{},thread=lookupStoreThread(this.store,id,true);
      if((agent!=='pi'&&!meta.session&&!id.startsWith('claude-desktop-'))||!thread?.projectPath)throw Error('会话尚未建立');
      if(this.owns(id))throw Error('任务仍在运行，请等待当前轮结束后压缩');
      await this.start({type:'turn.start',threadId:id,projectPath:thread.projectPath,text:'/'+compactCommand,model:meta.model,effort:meta.effort,permission:meta.permission||'ask',controlCommand:'compact'});
      return {ok:true};
    }
    throw Error(`${agentNames[agent]} 当前接入协议未提供${operation.kind==='goal'?'目标控制':'手动压缩'}能力`);
  }
  // Returns false when no live bridge endpoint exists (caller falls back to the
  // original refusal); a bridge-side failure surfaces its real error instead.
  private async deepseekBridgePrompt(sessionId:string,text:string,mode:'queue'|'steer',requestId?:string,model?:string,effort?:string,content?:any[],connected?:any,receipt?:{text:string;images?:ImageAttachment[];files?:FileAttachment[]},permission?:string){
    const client=connected??await this.dshBridge.connect(sessionId);
    if(!client)return false;
    if(permission){
      await client.setPermission(sessionId,permission);
      const canonicalId='deepseek-'+sessionId;
      let id=lookupStoreThread(this.store,canonicalId,true)?.id;
      if(!id){
        const threads=this.store.threads;
        if(threads.length){
          const metas=await this.store.readAgentMetaBatch(threads.map(thread=>thread.id));
          id=threads.find(thread=>metas.get(thread.id)?.session===sessionId)?.id;
        }
      }
      if(id)this.store.writeAgentMeta(id,{...this.store.readAgentMeta(id),permission});
    }
    if(model){
      const raw=canonicalDeepseekModel(model.replace(/^deepseek::/,''));
      if(raw!=='default'){
        const [provider,selectedModel]=JSON.parse(raw);
        await client.selectModel(sessionId,{provider,model:selectedModel,...(effort?{reasoningEffort:effort}:{})});
      }
    }
    await this.dshBridge.prompt(client,sessionId,text,{mode,requestId,content},receipt);
    return true;
  }
  private async deepseekBridgeCancel(sessionId:string){
    const client=await this.dshBridge.connect(sessionId);
    if(!client)return false;
    await client.cancel(sessionId);
    return true;
  }
  async handle(command:any){
    if(command.permission==='custom')throw Error('自定义权限仅适用于 Codex');
    if(command.type==='turn.interrupt'){
      const run=this.active.get(command.threadId);
      if(!run){
      if(command.expectedTurnId&&threadAgent(command.threadId)!=='zcode')throw Error('无法确认当前运行轮次，未停止');
      if(threadAgent(command.threadId)==='zcode'){
        await zcodeDesktopSteer.stop(command.threadId,command.expectedTurnId);
        // 停止成功立即广播完成：ZCode 分支此前只发 history.changed，手机上的
        // 「正在停止」要等原生状态翻转加一次刷新才会消失；状态卡死时永远停着。
        this.hub.publish({type:'turn.completed',threadId:command.threadId,status:'interrupted'});
        this.hub.publish({type:'thread.history.changed',threadId:command.threadId});
        return;
      }
        // A desktop-owned DSH turn is stopped through the same in-process
        // controller that runs it; the native watcher reports the resulting
        // terminal state. No bridge or already idle → nothing to stop here.
        const meta:Meta=this.store.readAgentMeta(command.threadId)||{};
        const session=meta.session||(String(command.threadId).startsWith('deepseek-session-')?String(command.threadId).slice('deepseek-'.length):'');
        if(threadAgent(command.threadId)==='deepseek'&&session&&!meta.subagentPolicy&&(await deepseekNativeSessions.list()).find(row=>row.thread.id===command.threadId)?.thread.status==='running'&&await this.deepseekBridgeCancel(session))return;
        if(command.threadId.startsWith('claude-desktop-')){
          // The desktop CLI's cross-session inbox carries user messages and idle
          // notices only; the running turn is stopped through the desktop
          // window's own Stop button (UI Automation) while that session is the
          // one on screen. No visible page match means refusing honestly.
          claudeDesktopSessions.invalidate();
          const desktop=await claudeDesktopSessions.find(command.threadId).catch(()=>null);
          if(desktop&&claudeDesktopSessions.livePeer(command.threadId)?.socketPath){
            const title=String(claudeDesktopSessions.desktopMeta(command.threadId)?.title??'').trim();
            const stopped=await stopClaudeDesktopTurn(title).catch(():ClaudeDesktopUiOutcome=>({status:'failed'}));
            if(stopped.status==='ok'||stopped.status==='not_running'){
              this.hub.publish({type:'turn.completed',threadId:command.threadId,status:'interrupted'});
              this.hub.publish({type:'thread.history.changed',threadId:command.threadId});
              return;
            }
            throw new SubmissionNotStartedError(claudeDesktopUiMessage(stopped)||'请在桌面端点击停止');
          }
        }
        if(threadAgent(command.threadId)==='antigravity'&&await this.agyDesktopThreadAsync(command.threadId,meta)){
          // The summaries index lags the language server by seconds, so it can
          // still say running for a turn that already ended (Stop then returned
          // "stopped" while nothing changed) or say idle for one that just
          // started. Ask the host that executes the turn, and only fall back to
          // the index when the host cannot answer.
          const host=agyDesktopHost();
          const live=host?await agyDesktopRunning(command.threadId.slice('antigravity-'.length),host):null;
          const fallbackSummary=live===true?null:await agyDesktopSessions.summaryAsync(command.threadId);
          const running=live??fallbackSummary?.status==='running';
          if(!running){
            // Nothing left to cancel: report the end so the phone leaves the
            // running state instead of waiting on a turn that no longer exists.
            const st=fallbackSummary?.status;
            if(st&&st!=='running')await this.store.upsertThread({id:command.threadId,status:st});
            this.hub.publish({type:'turn.completed',threadId:command.threadId,status:'interrupted'});
            this.hub.publish({type:'thread.history.changed',threadId:command.threadId});
            return;
          }
          if(!host)throw new SubmissionFailure('not_started','AGY 桌面端未连接，请先打开 Antigravity 桌面端');
          await agyDesktopCancel(command.threadId.slice('antigravity-'.length),host);
          this.hub.publish({type:'turn.completed',threadId:command.threadId,status:'interrupted'});
          this.hub.publish({type:'thread.history.changed',threadId:command.threadId});
          return;
        }
        throw Error('当前没有运行中的任务');
      }
      if(command.expectedTurnId&&run.turnId!==command.expectedTurnId)throw Error('会话已切换到其他轮次，未停止');
      run.stopped=true;for(const [id,p] of this.permissions)if(p.threadId===command.threadId)await this.resolveApproval(id,'decline');
      for(const [id,p] of this.questions)if(p.threadId===command.threadId)await this.resolveApproval(id,'decline');
      try{
        if(typeof run.process.interrupt==='function')await run.process.interrupt();
        else if(process.platform==='win32'&&run.process.pid){
          const result=await this.terminate('taskkill.exe',['/PID',String(run.process.pid),'/T','/F'],{windowsHide:true,reject:false});
          if(result.exitCode!==0){
            // taskkill may race the owned process's exit; wait for its own completion,
            // including closed pipes, before interpreting a nonzero taskkill status.
            let timer:ReturnType<typeof setTimeout>|undefined;
            const exited=await Promise.race([
              Promise.resolve(run.process).then(()=>true,()=>true),
              new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),1000);}),
            ]).finally(()=>clearTimeout(timer));
            if(!exited)throw Error(`停止失败：后台进程仍在运行，请重试（taskkill ${result.exitCode}：${String(result.stderr||result.stdout||'未提供原因').trim().slice(0,400)}）`);
          }
        }else if(run.process.kill()===false)throw Error('停止失败：后台进程仍在运行，请重试');
      }catch(error){if(this.active.get(command.threadId)===run)run.stopped=false;throw error;}
      // A pooled Pi turn is still owned by `consume`: interrupt() emits the
      // terminal record and releases the reader, so consume finishes the turn
      // and publishes its own turn.completed. Only the thread status has to be
      // written here, because the process outlives the call.
      if(threadAgent(command.threadId)==='pi'){
        const interruptMeta:Meta=this.store.readAgentMeta(command.threadId)||{};
        const existing=lookupStoreThread(this.store,command.threadId,true)
          ??((workflowPeerMarker(undefined,interruptMeta.workflowPeer)||workflowCoordinatorMarker(undefined,interruptMeta.workflowCoordinator))
            ?this.findStoredWorkflowThread(command.threadId)
            :undefined);
        if(existing)await this.store.upsertThread({...existing,status:'interrupted'});
      }
      return;
    }
    if(command.type==='thread.resume'){await this.resume(command.threadId);return;}
    if(command.type==='huddle.wake'){await this.startHuddleWake(command);return;}
    if(!['thread.start','turn.start'].includes(command.type))throw Error('此助手暂不支持这个操作');
    const existing=command.threadId;
    if(existing&&this.starting.has(existing))throw Error('任务仍在运行，请将消息加入队列');
    if(existing)this.starting.add(existing);
    try{await this.start(command);}finally{if(existing)this.starting.delete(existing);}
  }
  // AGY conversation channel truth is native ownership, never the stored model
  // selection: the picker used to offer both channels on existing threads and a
  // cross-channel pick was written back into meta. A desktop summaries row
  // without a CLI trajectory is the desktop app's conversation. A gateway-created
  // desktop conversation carries the desktop selection but never a CLI session id
  // (CLI turns always record one); anything else is CLI-owned.
  private async agyDesktopThreadAsync(id:string,meta:Meta|undefined):Promise<boolean>{
    if(await agyDesktopSessions.isDesktopSessionAsync(id))return true;
    if(meta?.transport==='cli')return false;
    return !meta?.session&&Boolean(meta?.model?.startsWith('antigravity::desktop/'));
  }
  private repairAgyCliMetaWithDesktop(id:string,meta:Meta,isDesktop:boolean):boolean{
    if(meta.transport==='acp'||!meta.model?.startsWith('antigravity::desktop/'))return false;
    if(isDesktop)return false;
    const actual=typeof meta.actualModel==='string'?meta.actualModel:'';
    if(!actual||actual.startsWith('desktop/')||!/^[\w.-]+$/.test(actual))return false;
    const variant=agyVariant.exec(actual)?.[1],base=variant?actual.slice(0,-variant.length-1):actual;
    meta.model=`antigravity::${base}`;
    if(variant&&agyEfforts.includes(variant))meta.effort=variant;
    this.store.writeAgentMeta(id,meta);
    return true;
  }
  // A turn on an AGY Desktop conversation: agentapi send-message hands the text
  // to the desktop's own language server, which processes it under the desktop's
  // account and appends it to the same native trajectory the watcher reads.
  // Nothing here spawns a CLI child — the desktop app stays the single writer,
  // and the trajectory supplies the user message, reply and turn terminals.
  // Internal wake entry for a peer message waiting on an idle Pi main
  // session. Only a naturally completed main session qualifies: an active,
  // paused/interrupted or otherwise unfinished thread, a workflow step or
  // coordinator, and a subagent task are all refused before anything is
  // sent. The wrapped turn reuses the stored model/effort/permission through
  // the ordinary start path under the same starting mutex, but its prompt is
  // only the /cmc-huddle <claim> extension command — no message body — and
  // start() publishes no user.message for it. Dispatch, refusal and errors
  // surface from that one attempt as bounded failures; nothing retries.
  // Claude Desktop's local Claude Code sessions share the CLI session id
  // (cliSessionId names ~/.claude/projects/.../<cliSessionId>.jsonl), which
  // claude-agent-acp resumes through session/load. Only while the desktop
  // holds no live peer process for that session may the gateway become the
  // writer; otherwise two processes would append the same transcript.
  private async claudeDesktopSelection(id:string){
    const desktop=await claudeDesktopSessions.find(id);
    if(!desktop)return undefined;
    const catalog=await this.officialModels('claude').catch(()=>({models:[] as PickerModel[]}));
    const exact=desktop.model?catalog.models.find(entry=>entry.model===desktop.model):undefined;
    // Desktop meta stores the full Claude Code model id (claude-sonnet-5), while
    // the ACP catalog offers adapter aliases (claude::sonnet / claude::opus).
    const role=desktop.model?/(opus|sonnet|haiku|fable)/i.exec(desktop.model)?.[1]?.toLowerCase():undefined;
    const named=role?catalog.models.find(entry=>new RegExp(`^claude::(?:anthropic/)?(?:claude-)?${role}(?:-|$)`,'i').test(entry.model)):undefined;
    const fallback=catalog.models.find(entry=>entry.model==='claude::default')??catalog.models[0];
    const match=exact||named;
    const effort=desktop.effort&&(!match||!match.supportedReasoningEfforts.length||match.supportedReasoningEfforts.some(level=>level.reasoningEffort===desktop.effort))?desktop.effort:undefined;
    return {desktop,model:match?.model??fallback?.model??desktop.model,effort,raw:claudeDesktopSessions.desktopMeta(id)};
  }
  private async prepareClaudeDesktopTurn(id:string,command:any,meta:Meta):Promise<boolean>{
    // A fresh scan is required before claiming the writer: the 1.5s list cache
    // can miss a desktop peer that started during the window.
    claudeDesktopSessions.invalidate();
    const selection=await this.claudeDesktopSelection(id);
    if(!selection)throw Error('会话不存在');
    const permissionMode=typeof selection.raw?.permissionMode==='string'?selection.raw.permissionMode:'';
    const peer=claudeDesktopSessions.livePeer(id);
    if(peer?.socketPath){
      // The desktop process is still running this conversation. Hand the phone
      // message to its local inbox so that process stays the only writer and the
      // reply lands in the same transcript; spawning a second CLI on the same
      // session id would corrupt the transcript.
      const text=String(command.initialText??command.text??'');
      if(command.images?.length||command.files?.length)throw new SubmissionFailure('not_started','Claude Desktop 会话正在桌面端运行，暂不支持从手机发送图片或文件，请只发送文字');
      if(!text.trim())throw Error('请输入消息或添加附件');
      // Typing into the visible desktop prompt makes the phone's message a real
      // user message there; the CLI inbox route is hidden by the desktop UI.
      // Only the on-screen session can be driven, otherwise stay on the inbox.
      const title=String(claudeDesktopSessions.desktopMeta(id)?.title??'').trim();
      const typed=title?await sendClaudeDesktopPrompt(title,text).catch(():ClaudeDesktopUiOutcome=>({status:'failed'})):null;
      if(typed?.status!=='ok')
        await claudePeerInbox.send({pid:peer.pid,sessionId:peer.sessionId,text,fromMode:permissionMode==='bypassPermissions'?'bypass':'prompting'});
      const requestId=typeof command.requestId==='string'?command.requestId:undefined;
      await this.store.upsertThread({id,status:'running'});
      // No turnId here: the desktop transcript's own user row (read by the
      // watcher) defines the turn and its id; the receipt folds into it by text.
      this.hub.publish({type:'user.message',threadId:id,text,images:command.images,files:command.files,...(requestId?{requestId}:{})});
      return true;
    }
    if(claudeDesktopSessions.hasLivePeer(id))throw new SubmissionFailure('writer_occupied','Claude Desktop 会话正在桌面端运行，请在桌面端操作或结束后重试');
    meta.session=selection.desktop.cliSessionId;meta.transport='acp';
    if(!meta.model&&selection.model)meta.model=selection.model;
    if(!meta.effort&&selection.effort)meta.effort=selection.effort;
    if(command.permission===undefined&&meta.permission===undefined)command.permission=permissionMode==='bypassPermissions'?'full':permissionMode==='acceptEdits'?'auto':'ask';
    if(permissionMode==='plan'&&!command.mode)command.mode='plan';
    return false;
  }
  private async claudeDesktopInboxSteer(id:string,text:string,images:ImageAttachment[],files:FileAttachment[],requestId?:string){
    claudeDesktopSessions.invalidate();
    const selection=await this.claudeDesktopSelection(id);
    if(!selection)return false;
    const peer=claudeDesktopSessions.livePeer(id);
    if(!peer?.socketPath)return false;
    if(images.length||files.length)throw Error('Claude Desktop 会话正在桌面端运行，暂不支持从手机发送图片或文件，请只发送文字');
    if(!text.trim())throw Error('引导消息不能为空');
    const permissionMode=typeof selection.raw?.permissionMode==='string'?selection.raw.permissionMode:'';
    const title=String(claudeDesktopSessions.desktopMeta(id)?.title??'').trim();
    const typed=title?await sendClaudeDesktopPrompt(title,text).catch(():ClaudeDesktopUiOutcome=>({status:'failed'})):null;
    if(typed?.status!=='ok')
      await claudePeerInbox.send({pid:peer.pid,sessionId:peer.sessionId,text,fromMode:permissionMode==='bypassPermissions'?'bypass':'prompting'});
    this.hub.publish({type:'user.message',threadId:id,text,images,files,...(requestId?{requestId}:{})});
    return true;
  }
  private async startHuddleWake(command:any){
    const threadId=command.threadId,claim=command.claim;
    if(typeof threadId!=='string'||!threadId)throw new SubmissionFailure('not_started','Huddle 唤醒缺少会话');
    if(typeof claim!=='string'||!/^native:[a-f0-9-]{36}$/.test(claim))throw new SubmissionFailure('not_started','Huddle 唤醒 claim 无效');
    const agent=threadAgent(threadId);
    if(agent==='codex')throw new SubmissionFailure('not_started','Codex 会话请走原生 Huddle 唤醒通道');
    // agentHost 是独立长寿进程，内存 threadsById 可能滞后于主网关写入 SQLite 的最新终态。
    const thread=(typeof this.store.findStoredThread==='function'?this.store.findStoredThread(threadId):undefined)??lookupStoreThread(this.store,threadId);
    if(!thread)throw new SubmissionFailure('not_started','会话不存在');
    const isPi=agent==='pi';
    if(isPi&&thread.status!=='completed')throw new SubmissionFailure('not_started','Huddle 唤醒仅支持已自然完成的 Pi 会话');
    if(!isPi&&thread.status!=='completed'&&thread.status!=='idle')throw new SubmissionFailure('not_started','Huddle 唤醒仅支持已完成或空闲会话');
    if(this.active.has(threadId)||this.starting.has(threadId))throw new SubmissionFailure('writer_occupied','任务仍在运行，无法唤醒');
    const meta:Meta=this.store.readAgentMeta(threadId)||{};
    if(command.workflowPeer||command.workflowCoordinator||command.subagentPolicy||meta.subagentPolicy||meta.workflowPeer||meta.workflowCoordinator||this.subagentContext(threadId))
      throw new SubmissionFailure('not_started','Huddle 唤醒不支持工作流或子任务会话');
    if(!thread.projectPath)throw new SubmissionFailure('not_started','会话尚未建立');
    const wakeText=isPi?`/cmc-huddle ${claim}`:String(command.text??'').trim();
    if(!wakeText)throw new SubmissionFailure('not_started','Huddle 唤醒缺少消息内容');
    this.starting.add(threadId);
    try{
      await this.start({type:'turn.start',threadId,projectPath:thread.projectPath,text:wakeText,
        model:meta.model,effort:meta.effort,permission:meta.permission??(threadId.startsWith('claude-desktop-')?undefined:'ask'),
        ...(typeof command.requestId==='string'?{requestId:command.requestId}:{}),
        huddleWake:{claim}});
    }finally{this.starting.delete(threadId);}
  }
  private async startAgyDesktopTurn(id:string,command:any){
    const session=id.slice('antigravity-'.length);
    const meta:Meta=this.store.readAgentMeta(id)||{};
    if(command.subagentPolicy||meta.subagentPolicy)throw Error('AGY 桌面会话不支持子代理任务');
    const {isDesktop:isNativeDesktop,summary}=await agyDesktopSessions.summaryStateAsync(id);
    if(command.mode==='plan')throw Error('AGY 桌面会话不支持在手机端切换计划模式，请沿用桌面端当前模式');
    if(command.fast===true)throw Error('当前助手未提供快速模式切换');
    if(command.permission==='ask')throw Error('AGY 桌面会话的工具审批在桌面端进行，手机端无法逐条审批；请选择自动或完全访问，或改用 AGY CLI 会话');
    // The desktop's language-server API accepts a per-message planner config.
    // Keep the stored selection authoritative; a legacy thread with no stored
    // model keeps following the desktop until the user chooses once.
    const desktopOwned=isNativeDesktop||(meta.transport!=='cli'&&!meta.session&&Boolean(meta.model?.startsWith('antigravity::desktop/')))||command.model?.startsWith('antigravity::desktop/');
    const createdDesktop=desktopOwned||meta.model?.startsWith('antigravity::desktop/');
    if(!desktopOwned)throw Error('CLI 会话不能使用 AGY 桌面通道');
    const summarySelection=agyDesktopSummarySelection(summary);
    const selection=agyDesktopTurnSelection({commandModel:command.model,commandEffort:command.effort,meta,summary});
    if(createdDesktop&&!selection.base)throw Error('请选择 AGY 桌面模型');
    const storedPicked=agyDesktopModelSelection(meta.model?.startsWith('antigravity::desktop/')?meta.model:'');
    let selectedEffort=selection.effort;
    const text=String(command.initialText??command.text??'');
    const files=await resolveFiles(command.files);
    const media=await desktopMediaInputs(command.images);
    const prompt=text+filePrompt(files);
    if(!prompt.trim()&&!media.length)throw Error('请输入消息或添加附件');
    // Prefer the live status; summaries may lag behind a completed turn.
    const host=await ensureAgyDesktopHost();
    const live=await agyDesktopRunning(session,host);
    if(live===true||live===null&&summary?.status==='running')throw new SubmissionFailure('writer_occupied','AGY 桌面会话仍在运行，请等待当前轮完成');
    // Native metadata records internal model spellings (`…-tiered-high`) that
    // are not catalog ids. Resolve against the live picker catalog first; the
    // picker is exactly the set of models the desktop will accept.
    const pickerSelection={model:selection.model,label:selection.base===summarySelection.base?summary?.modelLabel:undefined};
    const resolveModel=(catalog:Awaited<ReturnType<typeof agyDesktopModels>>)=>command.model
      ?catalog.find(entry=>entry.model===pickerSelection.model)
      :findDesktopPickerModel(catalog,pickerSelection);
    let modelInfo=resolveModel(await agyDesktopModels());
    if(!modelInfo){
      // A model added since the 30s cache was filled still gets one fresh read.
      modelInfo=resolveModel(await agyDesktopModels(true));
    }
    if(!modelInfo)throw Error('当前 AGY 桌面模型不在可用目录中，请重新选择模型');
    const selectedModel=modelInfo.model.slice('antigravity::desktop/'.length);
    const levels=modelInfo.supportedReasoningEfforts.map(level=>level.reasoningEffort);
    if(!levels.length)selectedEffort='';
    else if(selectedEffort&&!levels.includes(selectedEffort)){
      if(command.effort)throw Error('所选桌面模型不支持该思考强度');
      selectedEffort='';
    }
    selectedEffort||=modelInfo.defaultReasoningEffort||levels[0]||'';
    const turnId=randomUUID();
    await agyDesktopSend(session,prompt,host,{model:`antigravity::desktop/${selectedModel}`,effort:selectedEffort},command.requestId,media);
    // Accepted by the desktop host from here on. The receipt stays "accepted":
    // completion comes only from the native trajectory, never from this call.
    this.store.writeAgentMeta(id,{...meta,model:`antigravity::desktop/${selectedModel}`,effort:selectedEffort,...(command.permission!==undefined?{permission:command.permission}:{})});
    const fromModel=storedPicked.model||summarySelection.model;
    const fromEffort=(storedPicked.model?storedPicked.effort||meta.effort:summarySelection.effort)||'';
    const toModel=selectedModel?`antigravity::desktop/${selectedModel}`:meta.model||'';
    if(fromModel!==toModel||fromEffort!==selectedEffort)
      this.hub.publish({type:'model.changed',threadId:id,turnId,fromModel,toModel,fromEffort,toEffort:selectedEffort,thinkingLevel:selectedEffort,text:`${fromModel||'Antigravity'} → ${toModel||'Antigravity'}`});
    await this.store.upsertThread({id,status:'running'});
    // The trajectory will replay the native user.message for the same text; the
    // history merge folds this receipt into it via the request id instead of
    // duplicating the bubble.
    this.hub.publish({type:'user.message',threadId:id,turnId,text,images:command.images,files:command.files,requestId:command.requestId});
    this.hub.publish({type:'turn.started',threadId:id,turnId,requestId:command.requestId});
  }
  private async start(command:any){
    let id=command.threadId;
    try{
    if(command.type==='thread.start'&&command.model?.startsWith('antigravity::desktop/')){
      if(command.subagentPolicy)throw Error('AGY 桌面会话不支持子代理任务');
      if(command.mode==='plan')throw Error('AGY 桌面会话的计划模式请在桌面端设置');
      if(command.permission==='ask')throw Error('AGY 桌面会话的工具审批在桌面端进行，请选择自动或完全访问');
      if(command.fast===true)throw Error('当前助手未提供快速模式切换');
      // Creating a desktop conversation is a send: bring the desktop up
      // before validating the selection against its live catalog. This runs
      // before any thread row exists, so a failed launch leaves nothing
      // phantom behind for a retry to trip over.
      await ensureAgyDesktopHost();
      const selected=(await agyDesktopModels()).find(entry=>entry.model===command.model);
      if(!selected)throw Error('所选 AGY 桌面模型不可用，请刷新模型目录');
      const effort=command.effort||selected.defaultReasoningEffort;
      if(effort&&!selected.supportedReasoningEfforts.some(entry=>entry.reasoningEffort===effort))throw Error('所选桌面模型不支持该思考强度');
      // Resolve attachments before binding a native conversation or sending anything.
      await Promise.all([resolveFiles(command.files),resolveImageFiles(command.images)]);
      id=`antigravity-${randomUUID()}`;
      this.starting.add(id);
      await this.onThreadCreated?.(command.requestId,id);
      const thread=await this.store.upsertThread({id,projectPath:command.projectPath,title:command.initialText?.trim().slice(0,60)||'AGY 桌面会话',status:'idle'});
      this.store.writeAgentMeta(id,{model:command.model,effort,permission:command.permission,hostScope:process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE||''});
      this.hub.publish({type:'thread.started',threadId:id,thread,requestId:command.requestId});
      await agyDesktopCreate(id.slice('antigravity-'.length),command.model,effort,command.projectPath);
      if(String(command.initialText||'').trim()||command.images?.length||command.files?.length)await this.startAgyDesktopTurn(id,{...command,effort});
      return;
    }
    // claude-desktop-* threads are resumed below only while the desktop holds no live peer.
    // AGY Desktop conversations keep living in the desktop app: a send hands
    // the text to the desktop's own language server (its logged-in account)
    // instead of resuming the conversation through the CLI, so the native
    // process stays the single writer and the watcher surfaces the reply.
    // Routing follows native ownership (agyDesktopThread), never the stored
    // model alone: a polluted desktop/ selection on a CLI conversation must
    // resume through the CLI, and an active run keeps its own channel.
    if(id&&threadAgent(id)==='antigravity'&&!this.active.has(id)&&await this.agyDesktopThreadAsync(id,this.store.readAgentMeta(id))){
      await this.startAgyDesktopTurn(id,command);
      return;
    }
    const tdbg=process.env.CODEX_MOBILE_CONTROL_ZCODE_SEND_TIMING==='1'&&((id&&threadAgent(id)==='zcode')||String(command.model||'').startsWith('zcode::'));
    const t0=Date.now();const dbg=(label:string)=>{if(tdbg)try{appendFileSync(path.join(appHome(),'zcode-send-timing.log'),new Date().toISOString()+' '+label+' '+(Date.now()-t0)+'ms'+String.fromCharCode(10));}catch{}};
    dbg('enter');
    const native=id?await this.ensureNativeDeepSeekThread(id):null;
    dbg('deepseek-lookup');
    const nativeZcode=id?await this.ensureNativeZcodeThread(id):null;dbg('zcode-lookup');
    const initialMeta:Meta=id?this.store.readAgentMeta(id)||{}:{};
    const incomingWorkflowPeer=workflowPeerMarker(command.workflowPeer);
    const incomingWorkflowCoordinator=workflowCoordinatorMarker(command.workflowCoordinator);
    if(incomingWorkflowPeer&&incomingWorkflowCoordinator)throw Error('工作流步骤与规划会话不能混合使用');
    const persistedWorkflowPeer=workflowPeerMarker(initialMeta.workflowPeer);
    const persistedWorkflowCoordinator=workflowCoordinatorMarker(initialMeta.workflowCoordinator);
    const matchedWorkflowNode=Boolean(
      id
      &&incomingWorkflowPeer
      &&persistedWorkflowPeer
      &&!persistedWorkflowCoordinator
      &&incomingWorkflowPeer.runId===persistedWorkflowPeer.runId
      &&incomingWorkflowPeer.nodeId===persistedWorkflowPeer.nodeId,
    );
    const matchedWorkflowCoordinator=Boolean(
      id
      &&incomingWorkflowCoordinator
      &&!persistedWorkflowPeer
      &&!initialMeta.subagentPolicy
      &&(!persistedWorkflowCoordinator||persistedWorkflowCoordinator.workflowId===incomingWorkflowCoordinator.workflowId),
    );
    if(id&&(incomingWorkflowPeer||incomingWorkflowCoordinator)&&!matchedWorkflowNode&&!matchedWorkflowCoordinator){
      throw Error('会话不存在');
    }
    let existingThread=id
      ?(matchedWorkflowNode||matchedWorkflowCoordinator?this.findStoredWorkflowThread(id):lookupStoreThread(this.store,id))
      :undefined;
    if(id&&!existingThread&&id.startsWith('claude-desktop-')){
      // The desktop watcher mirrors native sessions asynchronously; a phone
      // send right after the desktop creates a session must not fail on that lag.
      claudeDesktopSessions.invalidate();
      const desktop=await claudeDesktopSessions.find(id);
      if(desktop){
        existingThread=await this.store.upsertThread(desktop.thread);
        this.hub.publish({type:'thread.started',threadId:id,thread:desktop.thread});
      }
    }
    if(id&&!existingThread)throw Error('会话不存在');
    if(matchedWorkflowNode&&command.projectPath){
      const normalize=(value:string)=>process.platform==='win32'?canonicalPath(value).toLowerCase():canonicalPath(value);
      if(!existingThread?.projectPath||normalize(command.projectPath)!==normalize(existingThread.projectPath)){
        throw Error('工作流步骤项目目录不匹配');
      }
    }
    if(matchedWorkflowCoordinator){
      const normalize=(value:string)=>process.platform==='win32'?canonicalPath(value).toLowerCase():canonicalPath(value);
      if(!command.projectPath||!existingThread?.projectPath||normalize(command.projectPath)!==normalize(existingThread.projectPath)){
        throw Error('工作流规划项目目录不匹配');
      }
    }
    if(this.active.has(id))throw Error('任务仍在运行，请将消息加入队列');
    if(native&&!command.subagentPolicy&&!this.store.readAgentMeta(id)?.subagentPolicy){
      const text=String(command.initialText??command.text??'');
      if(command.mode==='plan')throw Error('DSH 桌面桥当前不支持切换计划模式');
      if(text.trim()&&!command.images?.length&&!command.files?.length&&await this.deepseekBridgePrompt(native.sessionId,text,'queue',command.requestId,command.model,command.effort,undefined,undefined,undefined,command.permission||this.store.readAgentMeta(id)?.permission))return;
      if(!await this.dshBridge.ensure())throw Error('DSH 桌面桥未连接，请先打开 DSH 桌面端');
    }
    // The DB heuristic misses a live turn's quiet stretch; the runtime
    // projection is authoritative. Both mean "busy, not failed" — the queue
    // keeps the entry and retries, instead of spawning a CLI child that can
    // only die with -32010 "A prompt is already running for this session".
    if(nativeZcode?.thread.status==='running'||nativeZcode&&await zcodeDesktopSteer.runtimeTurnActive(id))
      throw new SubmissionFailure('writer_occupied','ZCode 桌面会话仍在运行，请等待当前轮完成');
    const meta:Meta=id?{...this.store.readAgentMeta(id)}:{};
    if(id?.startsWith('claude-desktop-')&&await this.prepareClaudeDesktopTurn(id,command,meta))return;
    // Restore the real CLI model before this turn resolves its own selection,
    // so a polluted meta cannot steer validation or the launch either.
    if(id&&threadAgent(id)==='antigravity'&&meta.transport!=='acp'&&meta.model?.startsWith('antigravity::desktop/')){
      this.repairAgyCliMetaWithDesktop(id,meta,await this.agyDesktopThreadAsync(id,meta));
    }
    // Policy travels with the trusted dispatch command, before any CLI can ask
    // for tools. SQLite child binding is only a recovery fallback.
    const taskPolicy:SubagentPolicy|undefined=command.subagentPolicy??meta.subagentPolicy;
    command.execution??=meta.execution;
    // Restore persisted permissions only when an existing session receives a
    // default-permission followup; explicit commands and task policies win.
    if(taskPolicy){command.subagentPolicy=taskPolicy;command.permission=isScopedPolicy(taskPolicy)?'ask':taskPolicy.approval;}
    else if(id&&command.permission===undefined&&meta.permission!==undefined){command.permission=meta.permission;}
    let model=command.model||meta.model;
    if(model?.startsWith('deepseek::'))model='deepseek::'+canonicalDeepseekModel(model.slice('deepseek::'.length));

    const agent=(id?threadAgent(id):modelAgent(model)) as Exclude<Agent,'codex'>;
    if(taskPolicy)assertSubagentCapability(agent,taskPolicy);
    const custom=agent==='acp'?parseCustomAcpModel(model||''):undefined;
    const customIdentity=custom?JSON.stringify([custom.config.id,custom.config.command,custom.config.args]):undefined;
    if(custom&&meta.customIdentity&&meta.customIdentity!==customIdentity)throw Error('此会话的 ACP 配置已更改，请恢复原配置或新建会话');
    if(custom&&id&&meta.model&&parseCustomAcpModel(meta.model).config.id!==custom.config.id)throw Error('当前会话属于另一个 ACP 助手，请新建会话');
    const explicitOfficial=(command.agentTransport==='acp'||meta.transport==='acp'||model?.startsWith('antigravity::acp/'))&&(agent==='claude'||agent==='antigravity');
    if(explicitOfficial&&meta.session&&meta.transport!=='acp')throw Error('原会话使用 CLI 协议，请创建新的 ACP 助理任务');
    if(explicitOfficial){const catalog=await this.officialModels(agent);if(!catalog.available)throw Error(catalog.reason);if(model&&!catalog.models.some(entry=>entry.model===model.replace('antigravity::acp/','antigravity::')))throw Error('该模型不在 ACP 目录中');}
    // Internal DSH delegates validate against their own ACP session; they must
    // not depend on the desktop process or inherit its capability cache.
    else if(agent!=='deepseek')await this.validate(model,id);dbg('validate');
    if(['grok','hermes','opencode','pi','commandcode','acp'].includes(agent)&&command.mode==='plan'&&this.planCapabilities.get(agent)!==true)throw Error(`${agentNames[agent]} 当前配置未提供计划模式`);
    if(command.fast===true)throw Error('当前助手未提供快速模式切换');
    if(!explicitOfficial&&command.images?.length&&agent!=='antigravity'&&agent!=='deepseek'&&this.imageCapabilities.get(agent)===false)throw Error(`当前 ${agentNames[agent]} CLI 不支持图片消息；请使用支持图片的后端，或作为文件附件发送。`);
    const text=command.initialText??command.text??'';
    // A restricted Pi launch has no shell or unmediated write tools.
    const piScoped=agent==='pi'&&taskPolicy&&(taskPolicy.geminiWorkspace||isScopedPolicy(taskPolicy));
    if((agent==='pi'||agent==='acp')&&!piScoped&&(text.trim()||command.images?.length||command.files?.length)&&command.permission!=='full')throw Error(`${agentNames[agent]} 未保证逐项工具审批，请选择完全访问后使用`);
    let effort=(command.effort||(model===meta.model?meta.effort:undefined)) as string|undefined;
    let autoAcp=false;
    if(agent==='antigravity'&&!explicitOfficial){
      const legacy=model&&agyVariant.exec(model);
      const base=legacy?model.slice(0,-legacy[1].length-1):model;
      const oldBase=meta.model?.replace(agyVariant,'');
      const entry=(await this.modelsForAgent(agent)).find(m=>m.model===base);
      effort=effort||legacy?.[1]||(base===oldBase?meta.effort:undefined)||entry?.defaultReasoningEffort;
      if(effort&&(!agyEfforts.includes(effort)||(entry?.supportedReasoningEfforts?.length&&!entry.supportedReasoningEfforts.some(e=>e.reasoningEffort===effort))))throw Error('此模型不支持所选推理强度，请刷新模型列表');
      model=base;

      // Select before submission. An active or ambiguous send must never be replayed on another transport.
      const ownedCli=meta.transport==='cli'&&meta.hostScope===(process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE||'')&&
        existingThread?.projectPath&&(!command.projectPath||canonicalPath(existingThread.projectPath)===canonicalPath(command.projectPath))&&
        oldBase===model&&(!meta.session||/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(meta.session));
      if(command.agentTransport==='auto'&&(!id||ownedCli)&&entry&&!taskPolicy&&!command.execution&&
        !persistedWorkflowPeer&&!persistedWorkflowCoordinator&&!command.controlCommand&&!command.huddleWake&&
        !process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN){
        const catalog=await this.officialModels('antigravity');
        const target=catalog.models.find(m=>m.model===model);
        if(catalog.available&&catalog.supportsSteer&&catalog.supportsResume&&target&&
          (!effort||target.supportedReasoningEfforts.some(e=>e.reasoningEffort===effort))&&
          (!command.images?.length||target.inputModalities?.includes('image'))&&
          (command.mode!=='plan'||catalog.supportsPlan)){
          autoAcp=!id||await this.agyCli.closeIdle(id);
        }
      }
    }
    const official=explicitOfficial||agent==='antigravity'&&autoAcp;
    if(agent==='antigravity'&&!official&&(text.trim()||command.images?.length||command.files?.length)&&!['auto','full'].includes(command.permission)){
      throw Error('Antigravity CLI 无逐条审批能力，不能执行“询问”权限任务；请选择自动审批或完全访问，或改用支持审批的后端。');
    }
    const files=await resolveFiles(command.files);
    // Antigravity takes text blocks only; its read_file tool can open the stored
    // image, so mobile camera/gallery attachments still reach the model.
    const imageFiles=agent==='antigravity'&&!official?await resolveImageFiles(command.images):[];
    const images=imageFiles.length?[]:await imageInputs(command.images);
    if(agent==='deepseek'&&!taskPolicy||agent==='hermes'||agent==='opencode'||agent==='zcode'||agent==='pi'||agent==='commandcode'||agent==='acp'){
      const entry=(await this.modelsForAgent(agent)).find(m=>m.model===model);
      if(!command.effort&&effort&&!entry?.supportedReasoningEfforts.some(level=>level.reasoningEffort===effort))effort=entry?.defaultReasoningEffort;
      if(agent==='zcode'){
        effort||=entry?.defaultReasoningEffort;
        if(effort&&!entry?.supportedReasoningEfforts.some(level=>level.reasoningEffort===effort))throw Error('此 ZCode 模型不支持所选思考等级，请刷新模型列表');
      }
    }
    if(agent==='deepseek'&&!taskPolicy){
      const cwd=command.projectPath||existingThread?.projectPath;
      const sessionId=native?.sessionId||meta.session||(command.type==='thread.start'?'session-'+randomUUID():undefined);
      const client=sessionId?(command.type==='thread.start'?await this.dshBridge.create(cwd,sessionId):await this.dshBridge.connect(sessionId)):null;
      if(client){
        if(command.mode==='plan')throw Error('DSH 桌面桥当前不支持切换计划模式');
        if(command.type==='thread.start'){
          id='deepseek-'+sessionId;this.starting.add(id);
          await this.onThreadCreated?.(command.requestId,id);
          const thread=await this.store.upsertThread({id,projectPath:cwd,title:text.trim().slice(0,60)||'新会话',status:'idle'});
          this.hub.publish({type:'thread.started',threadId:id,thread,requestId:command.requestId});
        }
        this.store.writeAgentMeta(id,{...meta,session:sessionId,model,effort,permission:command.permission,hostScope:process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE||''});
        if(text.trim()||command.images?.length||files.length){
          const prompt=text+filePrompt(files);
          const content:any[]=[{type:'text',text:prompt},...images.map(image=>{
            const match=/^data:([^;]+);base64,(.*)$/.exec(image.url)!;
            return {type:'image',mediaType:match[1],data:match[2]};
          })];
          await this.deepseekBridgePrompt(sessionId!,prompt,'queue',command.requestId,model,effort,content,client,{text,images:command.images,files:command.files},command.permission||meta.permission);
        }
        return;
      }
      throw Error('DSH 桌面桥未连接，请先打开 DSH 桌面端');
    }
    const executable:AgentExecutable=custom?{command:custom.config.command,source:'configured'}:official?{command:'',source:'path'}:await this.executable(agent);
    if(model!==meta.model)delete meta.actualModel;
    if(command.type==='thread.start'){
      id=`${agent}-${randomUUID()}`;
      // The ID becomes visible before asynchronous CLI startup finishes.
      this.starting.add(id);
      await this.onThreadCreated?.(command.requestId,id);
      const thread=await this.store.upsertThread({id,projectPath:command.projectPath,title:command.initialText?.trim().slice(0,60)||'新会话',status:'idle'});
      this.store.writeAgentMeta(id,{model,effort,permission:command.permission,hostScope:process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE||'',...(incomingWorkflowPeer?{workflowPeer:incomingWorkflowPeer}:{}),...(incomingWorkflowCoordinator?{workflowCoordinator:incomingWorkflowCoordinator}:{}),...(taskPolicy?{subagentPolicy:taskPolicy}:{}),...(customIdentity?{customIdentity}:{}),...(official||agent==='opencode'||agent==='pi'?{transport:'acp'}:{...(agent==='antigravity'?{transport:'cli' as const}:{})})});
      this.hub.publish({type:'thread.started',threadId:id,thread,requestId:command.requestId});
    }
    if(!text.trim()&&!command.images?.length&&!files.length)return;
    const prompt=text+filePrompt(files)+imageFilePrompt(imageFiles);
    const content:any[]=[{type:'text',text:prompt}];
    for(const image of images){
      const match=/^data:([^;]+);base64,(.*)$/.exec(image.url)!;
      content.push({type:'image',source:{type:'base64',media_type:match[1],data:match[2]}});
    }
    const args:string[]=[];let input:string|undefined;
    const selectedRawModel=model?.slice(model.indexOf('::')+2);
    const rawModel=custom?.model||(agent==='antigravity'&&official?selectedRawModel?.replace(/^acp\//,''):selectedRawModel);
    if(agent==='claude'){
      args.push('-p','--verbose','--include-partial-messages','--permission-prompt-tool','stdio','--input-format','stream-json','--output-format','stream-json','--permission-mode',command.mode==='plan'?'plan':command.permission==='full'?'bypassPermissions':command.permission==='auto'?'acceptEdits':'default');
      if(meta.session)args.push('--resume',meta.session);
      input=JSON.stringify({type:'user',message:{role:'user',content}})+'\n';
    }else if(agent==='antigravity'&&!official){
      args.push('--input-format','stream-json','--output-format','stream-json');
      if(taskPolicy){
        const servers=subagentMcpServers(id,true);
        // AGY 1.5 reads MCP from native plugins, not settings.json. Keep this
        // registration independent of a task: the trusted parent id comes from
        // each CLI's inherited environment, never a shared on-disk session id.
        const directory=path.join(process.env.USERPROFILE||os.homedir(),'.gemini','config','plugins','cmc-gateway-subagents');
        await fs.mkdir(directory,{recursive:true});
        // AGY prefixes each tool with the plugin and server IDs and caps the
        // resulting name at 64 characters.
        const mcpServers=Object.fromEntries(servers.map(server=>['cmc',{command:server.command,args:[...server.args,'--agy-plugin']}]));
        for(const [name,value] of [['plugin.json',{name:'Codex Mobile Control Subagents'}],['mcp_config.json',{mcpServers}]] as const){
          const file=path.join(directory,name),content=JSON.stringify(value,null,2)+'\n';
          const previous=await fs.readFile(file,'utf8').catch(error=>{if(error.code==='ENOENT')return '';throw error;});
          if(previous!==content){const temporary=file+'.'+randomUUID()+'.tmp';await fs.writeFile(temporary,content,{mode:0o600});await fs.rename(temporary,file);}
        }
      }
      if(meta.session)args.push('--conversation',meta.session);
      if(command.permission==='full')args.push('--dangerously-skip-permissions');
      if(command.mode==='plan')args.push('--mode','plan');
      else if(command.permission==='auto')args.push('--mode','accept-edits');
      input=JSON.stringify({event:'user',message:{content:prompt}})+'\n';
    }
    if(rawModel&&rawModel!=='default')args.push('--model',rawModel);
    // AGY catalog ids no longer encode effort; --effort is the single source for both
    // fresh picks (base model + effort) and legacy variant ids mapped above.
    if(agent==='antigravity'&&!official){if(effort)args.push('--effort',effort);}
    else if(effort)args.push(agent==='grok'?'--reasoning-effort':'--effort',effort);
    const cwd=command.projectPath||existingThread?.projectPath;
    // Gemini-managed tasks stay outside the general control channel: no global
    // parent id is handed to the CLI, and only the direct ZCode child gets a
    // per-session peer-only descriptor carrying its own child id. Everything
    // else keeps the previous binding.
    const binding=managedMcpBinding(agent,taskPolicy,id,command.execution);
    const mcpParentThreadId=binding.parentThreadId;
    const peerOnlyMcpThreadId=binding.peerOnlyMcpThreadId;
    const acpOptions={command:executable.command,cwd,session:meta.session,model:rawModel,effort,mode:command.mode,permission:command.permission,content,parentThreadId:mcpParentThreadId,subagentMcp:Boolean(taskPolicy),controlCommand:command.controlCommand as 'compact'|undefined,approve:(params:any)=>this.approve(id,params),...(custom?{customArgs:custom.config.args}:{})};
    dbg('pre-run');
    // Inherit the ZCode session's own model unless the user explicitly changed
    // the model (or the effort) in this command. session/send with a
    // modelSelection re-points the session persistently, so echoing the phone
    // picker on every queued follow-up used to flip desktop sessions to another
    // provider (e.g. 5.3-flash → deepseek) without any desktop-side change.
    const zcodeInheritSessionModel=agent==='zcode'&&!!meta.session&&model===meta.model
      &&(command.effort===undefined||command.effort===meta.effort);
    // Pi has no MCP injection in this gateway, so a sibling-messaging Pi child
    // gets the peer tools from an extension loaded into its own process.
    // The sender identity is the gateway THREAD id — `CrossHarnessTasks.peerSender`
    // resolves it with linked(childId), an exact match against the task's stored
    // childId, so the `pi-<uuid>` form is the only one that authorizes. The Pi
    // session id is a different string (piSessionSeed strips the `pi-` prefix) and
    // stays what it already was: the id Pi uses to resume its own session.
    // A plain session and every Gemini-scoped task get no peer surface at all.
    // An ordinary gateway-hosted Pi session DOES get the binding on its own
    // thread id: the gateway is the trusted launcher, and peerSender then
    // revalidates that this gateway still hosts that live session before any
    // discovery, send or history read is authorized.
    //
    // A workflow step is the second way in. The marker travels in the gateway's own
    // command for the first turn; the host persists it so later turns of the same
    // step keep the tools instead of falling back to a general child session. The
    // marker only PREPARES tools: whether a peer call is authorized is decided by
    // the gateway, which binds the step from the host's `thread-created` message.
    // A host process holds no binding of its own, so a marker alone can never
    // grant a peer surface for a session the gateway did not bind.
    const workflowPeer=workflowPeerMarker(command.workflowPeer,meta.workflowPeer);
    const workflowCoordinator=workflowCoordinatorMarker(command.workflowCoordinator,meta.workflowCoordinator);
    if(workflowPeer&&workflowCoordinator)throw Error('工作流步骤与规划会话不能混合使用');
    const piSessionId=agent==='pi'?meta.session||piSessionSeed(id):undefined;
    const issuePeerProof=async(childId:string)=>{try{return await this.peerProofIssuer?.(childId);}catch{return undefined;}};
    const piPeerProof=agent==='pi'&&!binding.geminiScoped?await issuePeerProof(id):undefined;
    const piPeer=agent==='pi'&&!binding.geminiScoped?{childId:id,...(piPeerProof?{proof:piPeerProof}:{}),askParent:Boolean(taskPolicy&&!workflowPeer)}:undefined;
    const localPiWrites=agent==='pi'&&taskPolicy&&!taskPolicy.geminiWorkspace&&!taskPolicy.readOnly?taskPolicy.writablePaths:null;
    if(localPiWrites&&!cwd)throw Error('Pi 受限写入需要项目目录');
    const piWorkspace=localPiWrites?{
      root:canonicalPath(cwd!),write:true,localWritablePaths:localPiWrites,
    }:agent==='pi'&&taskPolicy?.geminiWorkspace?{
      root:taskPolicy.geminiWorkspace,
      write:!taskPolicy.readOnly&&taskPolicy.writablePaths?.includes(taskPolicy.geminiWorkspace)===true,
    }:undefined;
    // Local Pi read-only (non-remote): same session/peer binding as a full Pi
    // child, but piRpc pools it separately and loads the read-only extension
    // gate. Default (no explicit readOnly) stays full access, unchanged.
    const piReadOnly=agent==='pi'&&!taskPolicy?.geminiWorkspace&&taskPolicy?.readOnly===true;
    // ZCode reaches the same three peer actions through its peer-only MCP script,
    // which is separate from the general control tools and from the step's own
    // workflow permission. Native scheduling is not a conversation, so it keeps
    // the tools off exactly as it already does for Gemini.
    const workflowPeerOnly=Boolean(workflowPeer)&&agent==='zcode'&&!binding.geminiScoped&&command.execution!=='native-schedule'?id:undefined;
    // An ordinary gateway-hosted ZCode session (no delegated policy, no
    // workflow marker) gets the same peer-only descriptor under its own
    // thread id, so Pi and ZCode ordinary sessions can reach each other.
    // When the general MCP server is already injected for this session it
    // carries the peer tools itself, so the peer-only descriptor is only
    // added where it removes nothing.
    const ordinaryZcodePeerOnly=agent==='zcode'&&!binding.geminiScoped&&!taskPolicy&&!workflowPeer&&command.execution!=='native-schedule'&&subagentMcpServers(id,false).length===0?id:undefined;
    const zcodePeerOnlyThreadId=peerOnlyMcpThreadId??workflowPeerOnly??ordinaryZcodePeerOnly;
    // The proof rides whichever descriptor this session gets (peer-only or
    // general); the MCP script presents it as a header, never as tool input.
    const zcodePeerProof=agent==='zcode'&&!binding.geminiScoped&&command.execution!=='native-schedule'?await issuePeerProof(id):undefined;
    const agyAcpWorkflowPeerOnly=official&&agent==='antigravity'&&Boolean(workflowPeer)&&!binding.geminiScoped&&command.execution!=='native-schedule'?id:undefined;
    // A workflow wake carries a task policy but resumes the same proof-bound peer.
    const agyPeerProof=agent==='antigravity'&&(!taskPolicy||agyAcpWorkflowPeerOnly)&&!binding.geminiScoped&&command.execution!=='native-schedule'?await issuePeerProof(id):undefined;
    const claudePeerOnlyThreadId=agent==='claude'&&!binding.geminiScoped?(peerOnlyMcpThreadId??(Boolean(workflowPeer)&&command.execution!=='native-schedule'?id:undefined)??(!taskPolicy&&!workflowPeer&&command.execution!=='native-schedule'&&subagentMcpServers(id,false).length===0?id:undefined)):undefined;
    const claudePeerProof=agent==='claude'&&!binding.geminiScoped?await issuePeerProof(id):undefined;
    const claudePeerHookThread=agent==='claude'&&!binding.geminiScoped&&!taskPolicy&&!workflowPeer?String(id):undefined;
    const officialParentThreadId=agyAcpWorkflowPeerOnly?undefined:mcpParentThreadId;
    const officialSubagentMcp=agyAcpWorkflowPeerOnly?false:acpOptions.subagentMcp;
    const child=agent==='zcode'?zcodeRun({executable,execution:command.execution,interactiveMain:!taskPolicy&&!workflowPeer&&!workflowCoordinator&&command.execution!=='native-schedule',requestId:command.requestId,cwd:cwd||process.cwd(),session:meta.session,model:rawModel!,effort,mode:command.mode,permission:command.permission,prompt,images:await resolveImageFiles(command.images),parentThreadId:mcpParentThreadId,subagentMcp:acpOptions.subagentMcp,peerOnlyMcpThreadId:zcodePeerOnlyThreadId,...(zcodePeerProof?{peerProof:zcodePeerProof}:{}),inheritSessionModel:zcodeInheritSessionModel,approve:acpOptions.approve,ask:params=>this.askQuestions(id,params)},this.launch,this.terminate):official?officialAcp({agent,cwd,session:meta.session,model:rawModel,effort,permission:command.permission,mode:command.mode,content,parentThreadId:officialParentThreadId,subagentMcp:officialSubagentMcp,peerProof:agent==='claude'?claudePeerProof:agyPeerProof,...(agent==='claude'?(claudePeerOnlyThreadId?{peerOnlyMcpThreadId:claudePeerOnlyThreadId}:{}):(agyAcpWorkflowPeerOnly?{peerOnlyMcpThreadId:agyAcpWorkflowPeerOnly}:{})),...(claudePeerHookThread?{peerHookThread:claudePeerHookThread}:{}),approve:acpOptions.approve},this.launch,this.terminate,this.agyAcp):agent==='grok'?grokAcp(acpOptions,this.launch,this.terminate):agent==='pi'?piRpc({cwd:cwd||process.cwd(),session:piSessionId,model:rawModel,effort,mode:command.mode,permission:command.permission,content,approve:acpOptions.approve,ask:params=>this.askQuestions(id,params),peer:piPeer,workspace:piWorkspace,progress:Boolean(taskPolicy||workflowPeer),...(piReadOnly?{readOnly:true}:{}),...(command.huddleWake?{huddleWake:command.huddleWake}:{}),controlCommand:command.controlCommand as 'compact'|undefined}):agent==='deepseek'||agent==='hermes'||agent==='opencode'||agent==='commandcode'||agent==='acp'?harnessAcp({agent,...acpOptions,ask:params=>this.askQuestions(id,params)},this.launch,this.terminate):agent==='antigravity'?(await this.agyCli.run(id,executable.command,args,cwd,input!,id,agyPeerProof)).process:this.launch(executable.command,args,{cwd,env:agentChildEnvironment(agent,{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:id}),windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
    if(agent==='claude'&&'stdin' in child)child.stdin?.write(input!);
    const turnId=randomUUID();
    const run={process:child,stopped:false,turnId,manualCompact:command.controlCommand==='compact'};this.active.set(id,run);
    let setupError:SubmissionFailure|undefined;
    const recordSetupError=(error:unknown)=>{
      if(setupError)return;
      const detail=error instanceof Error?error.message:String(error);
      setupError=new SubmissionFailure('uncertain',`发送结果待确认，请检查会话后再操作：${detail}`);
    };
    const migrating=autoAcp&&command.type==='turn.start';
    const releaseWhenChildEnds=async()=>{
      try{
        const stream=child?.stdout;
        if(stream&&!stream.destroyed&&!stream.readableEnded){
          stream.on?.('error',()=>{});stream.on?.('data',()=>{});stream.resume?.();
        }
      }catch{}
      try{await Promise.resolve(child);}catch{}
      finally{if(this.active.get(id)===run)this.active.delete(id);}
    };
    try{
      meta.execution=command.execution;meta.model=model;meta.effort=effort;meta.permission=command.permission;meta.hostScope=process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE||'';if(workflowPeer)meta.workflowPeer=workflowPeer;if(workflowCoordinator)meta.workflowCoordinator=workflowCoordinator;if(taskPolicy)meta.subagentPolicy=taskPolicy;if(customIdentity)meta.customIdentity=customIdentity;if(official||agent==='opencode'||agent==='pi')meta.transport='acp';else if(agent==='antigravity')meta.transport='cli';
      // Preserve an existing CLI binding until ACP has actually accepted the turn.
      if(!migrating)this.store.writeAgentMeta(id,meta);
    }catch(error){recordSetupError(error);}
    if('promptDispatch' in child){
      dbg('run-created');
      let dispatch:{phase:'written'|'not_started'|'uncertain';error?:unknown;session?:string;actualModel?:string};
      try{dispatch=await child.promptDispatch;}catch(error){
        dbg('dispatched');
        await releaseWhenChildEnds();
        const detail=error instanceof Error?error.message:String(error||'任务在发送前已停止');
        throw new SubmissionFailure('uncertain',`发送结果待确认，请检查会话后再操作：${detail}`);
      }
      dbg('dispatched');
      if(dispatch.phase!=='written'){
        if(!setupError)try{
          if(dispatch.session)meta.session=dispatch.session;
          if(dispatch.actualModel!==undefined)meta.actualModel=dispatch.actualModel;
          if(!migrating||dispatch.phase!=='not_started')this.store.writeAgentMeta(id,meta);
        }catch{}
        // The process is still closing after dispatch settles. Keep draining and
        // own it until it really ends so another turn cannot race native cleanup.
        await releaseWhenChildEnds();
        const detail=dispatch.error instanceof Error?dispatch.error.message:String(dispatch.error||'任务在发送前已停止');
        if(dispatch.phase==='uncertain')throw new SubmissionFailure('uncertain',`发送结果待确认，请检查会话后再操作：${detail}`);
        throw new SubmissionFailure(submissionFailureKind(dispatch.error)==='writer_occupied'?'writer_occupied':'not_started',detail);
      }
      if(!setupError)try{
        if(dispatch.session)meta.session=dispatch.session;
        if(dispatch.actualModel!==undefined)meta.actualModel=dispatch.actualModel;
        this.store.writeAgentMeta(id,meta);
      }catch(error){recordSetupError(error);}
    }
    // The message is now in the engine, or the child was already started without
    // a dispatch handshake. From here failures keep ownership and hand off to the
    // single normal consumer; never drop a running child from active.
    if(!setupError)try{
      // The gateway also publishes an acceptance after this call returns to it,
      // but that round trip made the phone's send spinner wait for the whole
      // chain; acknowledging here lets it clear as soon as delivery is real.
      if(command.requestId)this.hub.publish({type:'command.accepted',threadId:id,requestId:command.requestId});
      await this.store.upsertThread({id,status:'running'});
      if(run.manualCompact)this.hub.publish({type:'context.compaction',threadId:id,itemId:turnId+':manual-compact',status:'running',title:'正在压缩上下文'});
      else if(!command.huddleWake)this.hub.publish({type:'user.message',threadId:id,turnId,text,images:command.images,files:command.files,requestId:command.requestId});
      this.hub.publish({type:'turn.started',threadId:id,turnId,requestId:command.requestId});
    }catch(error){recordSetupError(error);}
    void this.consume(id,agent,child,run,meta,model,turnId,existingThread?.title);
    if(setupError)throw setupError;
    }finally{if(command.type==='thread.start'&&id)this.starting.delete(id);}
  }
  private async consume(id:string,agent:CliAgent,child:any,run:{stopped:boolean;manualCompact?:boolean},meta:Meta,model:string,turnId:string,initialTitle?:string){
    const legacyAgy=agent==='antigravity'&&meta.transport!=='acp';
    let sessionTitle=initialTitle??lookupStoreThread(this.store,id,true)?.title;
    let stderr='',responded=false,resultSeen=false,failed=false,streamed=false,compacting=false;
    let agyFinal:string|undefined,agyIntegrityError='';
    const seenTools=new Set<string>(),completedTools=new Set<string>(),toolOutput=new Map<string,string>(),reasoningText=new Map<string,string>();
    const toolSignatures=new Map<string,string>();
    let textSegment=0,textAfterTool=false;
    let agyMaxTextStep=-1,agyResultStepCutoff=-1,agyPostResultStep=-1,agyPostResultText='';
    const toolFiles=new Map<string,string[]>();
    const assistantTextIds=new Set<string>();
    child.stderr?.on('data',(data:Buffer)=>{stderr=(stderr+data.toString()).slice(-6000);});
    let finalized=false;
    const finalize=async()=>{
      if(finalized)return;
      finalized=true;
      try{this.streamBuffer.flush(id);}catch{/* keep the remaining cleanup running */}
      try{
        for(const itemId of seenTools)if(!completedTools.has(itemId))this.hub.publish({type:'tool.completed',threadId:id,turnId,itemId,status:run.stopped?'cancelled':'error'});
      }catch{/* tool cleanup must not block the terminal event */}
      try{
        for(const [approval,p] of this.permissions)if(p.threadId===id)await this.resolveApproval(approval,'decline').catch(()=>{});
      }catch{/* permission cleanup is best effort */}
      try{
        for(const [question,p] of this.questions)if(p.threadId===id)await this.resolveApproval(question,'decline').catch(()=>{});
      }catch{/* question cleanup is best effort */}
      try{for(const key of this.nativePermissionDecisions.keys())if(key.startsWith(id+'\0'))this.nativePermissionDecisions.delete(key);}catch{}
      try{if(this.active.get(id)===run)this.active.delete(id);}catch{}
      try{if(legacyAgy)this.agyCli.release(id);}catch{}
    };
    try{
      for await(const line of createInterface({input:child.stdout})){
        let record;try{record=JSON.parse(line);}catch{continue;}
        if(record.type==='system'&&typeof record.session_title==='string'){
          const title=record.session_title.trim().replace(/\s+/g,' ').slice(0,120);
          if(title&&title!==sessionTitle){
            sessionTitle=title;
            const thread=await this.store.upsertThread({id,title});
            this.streamBuffer.flush(id);this.hub.publish({type:'thread.title.updated',threadId:id,title,updatedAt:thread.updatedAt},false);
          }
        }
        if(record.type==='commands'&&Array.isArray(record.commands)){
          this.commandCapabilities.set(agent,record.commands.filter((name:any)=>typeof name==='string'));
          continue;
        }
        if(agent==='claude'&&record.type==='system'){
          if(record.subtype==='status'&&record.status==='compacting'){
            compacting=true;this.streamBuffer.flush(id);this.hub.publish({type:'context.compaction',threadId:id,itemId:turnId+':compact',title:'正在压缩上下文',status:'running'});
          }else if(compacting&&(record.subtype==='compact_boundary'||record.subtype==='status'&&record.status==null)){
            compacting=false;this.streamBuffer.flush(id);this.hub.publish({type:'context.compaction',threadId:id,itemId:turnId+':compact',title:'上下文已压缩',status:'ok'});
          }
        }
        if(agent==='zcode'&&record.type==='system'&&record.subtype==='native_schedule'){meta.zcodeSchedule={automationId:record.automation_id,requestId:record.request_id,status:record.status,label:record.label,turnId:record.native_turn_id};if(['cancelled','skipped'].includes(record.status))run.stopped=true;this.store.writeAgentMeta(id,meta);}
        const actualModel=record.model||record.model_id||record.message?.model||record.result?.model;
        if(typeof actualModel==='string'&&actualModel.length<=200&&actualModel!==meta.actualModel){meta.actualModel=actualModel;this.store.writeAgentMeta(id,meta);}
        if(agent==='claude'&&record.type==='control_request'){
          this.streamBuffer.flush(id);
          const request=record.request;
          if(request?.subtype==='can_use_tool'){
            if(request.tool_name==='AskUserQuestion'){
              void this.askQuestions(id,request.input).then(answers=>{
                if(child.stdin?.writable)child.stdin.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:record.request_id,response:answers?{behavior:'allow',updatedInput:{...request.input,answers}}:{behavior:'deny',message:'问题已取消'}}})+'\n');
              });continue;
            }
            void this.approve(id,{toolCall:{title:request.tool_name,rawInput:request.input}}).then(accepted=>{
              if(child.stdin?.writable)child.stdin.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:record.request_id,response:accepted?{behavior:'allow',updatedInput:request.input}:{behavior:'deny',message:'用户拒绝本次操作'}}})+'\n');
            });
          }else if(child.stdin?.writable)child.stdin.write(JSON.stringify({type:'control_response',response:{subtype:'error',request_id:record.request_id,error:'Unsupported client request'}})+'\n');
          continue;
        }
        if(record.type==='stream_event'&&record.event?.delta?.type==='text_delta'){
          const text=record.event.delta.text;if(text){if(textAfterTool){textSegment++;textAfterTool=false;}streamed=true;responded=true;this.streamBuffer.buffer({type:'message.delta',threadId:id,turnId,itemId:turnId+':reply:'+textSegment},text);}
        }
        // Claude repeats completed messages after text deltas; ACP messages are distinct chunks
        // of the same reply and must all reach the timeline.
        const assistantId=agent==='claude'&&record.type==='assistant'?record.message?.id:undefined;
        const repeatedAssistant=!!assistantId&&assistantTextIds.has(assistantId);
        const parsed=agentUpdates(meta.transport==='acp'?'claude':agent,record);
        const repeatedReasoning=repeatedAssistant&&reasoningText.get(turnId+':reasoning:'+assistantId)===
          parsed.filter(e=>e.kind==='reasoning').map(e=>e.text).join('');
        const updates=parsed.filter(e=>!(record.type==='assistant'&&(streamed||repeatedAssistant)&&e.kind==='text')
          &&!(repeatedReasoning&&e.kind==='reasoning'));
        if(assistantId)assistantTextIds.add(assistantId);
        if(record.type==='assistant')streamed=false;
        for(const event of updates){
          if(event.kind!=='text'&&!(event.kind==='reasoning'&&event.text))this.streamBuffer.flush(id);
          if(event.kind==='text'&&textAfterTool){textSegment++;textAfterTool=false;}
          const itemId=turnId+':'+(event.id||'reply')+(event.kind==='text'&&!legacyAgy?':'+textSegment:'');
          if(event.kind==='session'&&event.id){
            // A genuinely new native session must not inherit the previous
            // conversation's extension surfaces.
            if(meta.session&&meta.session!==event.id&&meta.extUi){meta.extUi={};this.extUiStamps.delete(id);}
            meta.session=event.id;meta.model=model;this.store.writeAgentMeta(id,meta);
          }
          if(event.kind==='plan'&&event.text)this.hub.publish({type:'plan.updated',threadId:id,turnId,title:'任务计划',text:event.text});
          // ZCode dynamic workflow phases/actors/nodes arrive on the session
          // event stream while (or after) the launching turn runs.
          if(event.kind==='workflow')this.hub.publish(zcodeWorkflowProgressEvent(id,{runId:event.runId,kind:event.workflowKind||'unknown',payload:(event.payload as Record<string,unknown>)||{},seq:event.seq,traceId:event.traceId,turnId,
            ...(record.eventId?{eventId:`zcode-live:${record.eventId}`}:{}),
            ...(typeof record.timestamp==='number'?{timestamp:record.timestamp}:{})}));
          if(event.kind==='retry'&&event.text)this.hub.publish({type:'error',threadId:id,turnId,title:'正在重试',message:event.text,willRetry:true});
          // A retry that gave up must end the retry row, not leave "正在重试" on
          // screen forever; willRetry:false is what both ends key off.
          if(event.kind==='retryFailed'&&event.text)this.hub.publish({type:'error',threadId:id,turnId,title:'重试未成功',message:event.text,willRetry:false});
          // Pi's native queue and thinking level are first-class state now: the
          // two ends show what is actually queued and which level is running,
          // instead of each guessing from raw adapter fields.
          if(event.kind==='queue'&&event.queue)this.hub.publish({type:'queue.updated',threadId:id,turnId,steering:event.queue.steering,followUp:event.queue.followUp});
          if(event.kind==='thinking'&&event.level)this.hub.publish({type:'thinking.level',threadId:id,turnId,level:event.level});
          // Pi extension status/widget writes are session state: latest value
          // wins per key, kept in agentMeta so a client opening the thread
          // later reads current state instead of missing an event it never saw.
          // editorText stays transient — see ExtUiState.
          if(event.kind==='extui'&&event.ui){
            const ui=event.ui;
            // All three channels are live-only: they are pure state, the meta
            // snapshot below is the authoritative restore, and persisting them
            // would burn the shared replay ring on a chatty status extension.
            if(ui.channel==='editor'){
              this.hub.publish({type:'ext.editor',threadId:id,turnId,text:ui.text||''},false);
            }else{
              if(ui.key===undefined)continue;
              const extUi:ExtUiState=meta.extUi??(meta.extUi={});
              if(ui.channel==='status'){
                // Pi sends '' like an unset; an empty status is a clear.
                if(ui.text)extUi.statuses={...extUi.statuses,[ui.key]:ui.text};else if(extUi.statuses){const {[ui.key]:_gone,...rest}=extUi.statuses;extUi.statuses=rest;}
                this.hub.publish({type:'ext.status',threadId:id,turnId,key:ui.key,...(ui.text?{text:ui.text}:{})},false);
              }else{
                if(ui.lines?.length)extUi.widgets={...extUi.widgets,[ui.key]:{lines:ui.lines,placement:ui.placement||'aboveComposer'}};else if(extUi.widgets){const {[ui.key]:_gone,...rest}=extUi.widgets;extUi.widgets=rest;}
                this.hub.publish({type:'ext.widget',threadId:id,turnId,key:ui.key,...(ui.lines?.length?{lines:ui.lines}:{}),placement:ui.placement||'aboveComposer'},false);
              }
              // Only a state change reaches the disk: extensions may repeat the
              // same status every tick and none of that is new information.
              const stamp=JSON.stringify(extUi);
              if(this.extUiStamps.get(id)!==stamp){this.extUiStamps.set(id,stamp);this.store.writeAgentMeta(id,meta);}
            }
          }
          if(event.kind==='text'&&event.text){
            responded=true;
            const stepNum=event.id!=null&&/^\d+$/.test(String(event.id))?Number(event.id):-1;
            if(stepNum>agyMaxTextStep)agyMaxTextStep=stepNum;
            if(legacyAgy&&resultSeen&&stepNum>agyResultStepCutoff){
              if(stepNum!==agyPostResultStep){agyPostResultStep=stepNum;agyPostResultText=event.text;}
              else agyPostResultText+=event.text;
            }
            this.streamBuffer.buffer({type:'message.delta',threadId:id,turnId,itemId,...(legacyAgy?{phase:'commentary' as const}:{})},event.text);
          }
          // Reasoning stays a separate stream: the phone folds it into its own
          // row, and mixing it into message.delta would put thinking in the answer.
          if(event.kind==='reasoning'){
            const reasoningId=turnId+':reasoning:'+(event.id||'reply');
            if(event.text){
              const previous=reasoningText.get(reasoningId)||'';
              if(event.snapshot){
                if(event.text===previous)continue;
                if(previous&&event.text.startsWith(previous)){
                  const delta=event.text.slice(previous.length);
                  reasoningText.set(reasoningId,event.text);
                  if(delta)this.streamBuffer.buffer({type:'reasoning.summary',threadId:id,turnId,itemId:reasoningId},delta);
                }else{
                  reasoningText.set(reasoningId,event.text);
                  this.streamBuffer.flush(id);this.hub.publish({type:'reasoning.summary',threadId:id,turnId,itemId:reasoningId,text:event.text,textSnapshot:true});
                }
              }else{
                reasoningText.set(reasoningId,previous+event.text);
                this.streamBuffer.buffer({type:'reasoning.summary',threadId:id,turnId,itemId:reasoningId},event.text);
              }
            }else if(event.status||event.name){
              this.hub.publish({type:'reasoning.summary',threadId:id,turnId,itemId:reasoningId,text:'',...(event.name?{title:event.name}:{}),...(event.status?{status:event.status}:{})});
            }
          }
          if(event.kind==='tool'){
            if(!seenTools.has(itemId))textAfterTool=true;
            if(legacyAgy&&resultSeen){agyResultStepCutoff=Math.max(agyResultStepCutoff,agyMaxTextStep);agyPostResultStep=-1;agyPostResultText='';}
            if(event.files?.length)toolFiles.set(itemId,event.files);
            const signature=JSON.stringify([event.name,event.text]);
            if(!completedTools.has(itemId)&&toolSignatures.get(itemId)!==signature){seenTools.add(itemId);toolSignatures.set(itemId,signature);this.hub.publish({type:'tool.started',threadId:id,turnId,itemId,title:event.name||'执行工具',toolName:event.toolName||event.name,...(event.toolKind?{toolKind:event.toolKind}:{}),detail:event.text,editPaths:event.files});}
          }
          if(event.kind==='output'){
            const value=event.text||'',previous=toolOutput.get(itemId)||'';
            const delta=legacyAgy&&value.startsWith(previous)?value.slice(previous.length):value;
            toolOutput.set(itemId,value);
            if(delta)this.hub.publish({type:'tool.output',threadId:id,turnId,itemId,text:delta});
          }
          if(event.kind==='complete'&&!completedTools.has(itemId)){
            completedTools.add(itemId);this.hub.publish({type:'tool.completed',threadId:id,turnId,itemId,status:event.error?'error':'ok'});
            const files=event.files?.length?event.files:toolFiles.get(itemId);
            if(!event.error&&files?.length)this.hub.publish({type:'file.changed',threadId:id,turnId,itemId,files,summary:`${files.length} 个文件变更`,diff:event.diff});
          }
          if(event.kind==='result'){
            if(resultSeen){
              if(legacyAgy&&(event.error||event.text?.trimEnd()!==agyFinal?.trimEnd()))agyIntegrityError='AGY 最终结果不一致，回答未能确认完整；请保留当前内容并检查服务状态。';
              continue;
            }
            resultSeen=true;failed=!!event.error;
            if(legacyAgy)agyResultStepCutoff=agyMaxTextStep;
            if(agent==='claude')child.stdin?.end();
            if(legacyAgy)agyFinal=event.text;
            else if(!responded&&event.text&&!failed)this.hub.publish({type:'message.delta',threadId:id,turnId,itemId,text:event.text});
            if(failed&&event.text)stderr=event.text;
            if(event.usage){
              const u=event.usage,old=meta.tokens||{};
              if(agent==='zcode'){
                const session=meta.session;
                const tokens=await zcodeSessionTokensAsync(u,old,session);
                const latest:Meta|undefined=this.store.readAgentMeta(id);
                if(!latest||latest.session!==session||this.active.get(id)!==run)continue;
                const unchanged=JSON.stringify(latest.tokens??null)===JSON.stringify(meta.tokens??null);
                Object.assign(meta,latest);
                if(!unchanged)continue;
                meta.tokens=tokens;
                this.store.writeAgentMeta(id,{...latest,tokens});this.hub.publish({type:'usage.updated',threadId:id});continue;
              }
              const metric=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
              const cached=metric(u.cache_read_input_tokens??u.cache_read_tokens),rawOutput=metric(u.output_tokens),rawInput=metric(u.input_tokens);
              const output=rawOutput===null?null:rawOutput+(agent==='opencode'?(metric(u.thinking_tokens)??0):0);
              // Pi and AGY-ACP report cache reads apart from fresh input; fold
              // them in like Claude/AGY-CLI/OpenCode so "输入", total, and the
              // hit rate all use the same prompt-total base.
              const agyAcp=agent==='antigravity'&&meta.transport==='acp';
              const cacheInInput=agent==='claude'||legacyAgy||agyAcp||agent==='opencode'||agent==='commandcode'||agent==='pi';
              const input=rawInput===null?null:rawInput+(cacheInInput?(cached??0)+(metric(u.cache_creation_input_tokens)??0):0);
              const total=input!==null&&output!==null?input+output:metric(u.total_tokens);
              const accumulate=(previous:number|null|undefined,value:number|null)=>value===null?previous??null:legacyAgy?value:(previous??0)+value;
              // Stream totals span multiple model calls and cannot measure context.
              // AGY context is read from the latest native generation instead.
              const observedStepContext=metric(u.context_used)??old.context??null;
              const reportedWindow=metric(u.context_window)??record.modelUsage?.[meta.actualModel||'']?.contextWindow;
              const agyWindow=(legacyAgy||agyAcp)&&(agyAcp||reportedWindow==null)?await agyWorkerCall<number|null>('agyContextWindow',[meta.actualModel||meta.model||model,{observedContext:observedStepContext}]):null;
              // AGY ACP reports the model's theoretical 1M ceiling (1048576);
              // prefer the empirical ~512K estimate used by AGY CLI.
              const contextWindow=agyAcp?(agyWindow??reportedWindow??old.contextWindow??null):(reportedWindow??agyWindow??old.contextWindow??null);
              const context=metric(u.context_used)??old.context??null;
              const last=agyAcp?(context??metric(u.total_tokens)??old.last??total):metric(u.total_tokens)??old.last??(legacyAgy?null:total);
              if(agent==='pi'&&u.cumulative===true){
                // Pi's settled stats already hold whole-session totals; adding
                // them again every turn would double the same history.
                meta.tokens={input:input??old.input??null,cached:cached??old.cached??null,output:output??old.output??null,
                  reasoning:metric(u.thinking_tokens)??old.reasoning??null,total:input!==null&&output!==null?input+output:old.total??null,
                  last:last??context,contextWindow,context};
              }else{
                // Repair one legacy Pi / AGY-ACP snapshot before adding this turn.
                if((agent==='pi'||agyAcp)&&meta.tokensAccounting!=='cache-in-input'&&typeof old.cached==='number'&&old.cached>0&&typeof old.input==='number'){
                  old.input+=old.cached;
                  if(typeof old.output==='number')old.total=old.input+old.output;
                }
                meta.tokens={input:accumulate(old.input,input),cached:accumulate(old.cached,cached),output:accumulate(old.output,output),reasoning:accumulate(old.reasoning,metric(u.thinking_tokens)),total:accumulate(old.total,total),last,contextWindow,context};
              }
              if(agent==='pi'||agyAcp)meta.tokensAccounting='cache-in-input';
              this.store.writeAgentMeta(id,meta);
              this.hub.publish({type:'usage.updated',threadId:id});
            }
          }
        }
      }
      const result=await child;
      // AGY retries transport failures internally and sometimes ends the process
      // without a final result after the answer already streamed. That tail noise
      // is not a task failure: retrying would duplicate a complete reply.
      const recoveredTail=legacyAgy&&agyTailRecovered(responded,failed,stderr);
      if(!run.stopped&&(failed||result.exitCode!==0||!resultSeen)&&!recoveredTail)throw Error(stderr||`${agentNames[agent]} 未正常结束（${result.exitCode}）`);
      // Reconcile after stdout drains: EOF may include an unterminated final line
      // or text arriving after the result. Never synthesize text on failed/cancelled runs.
      if(legacyAgy&&!run.stopped){
        if(agyIntegrityError)throw Error(agyIntegrityError);
        const settledAgyFinal=agyPostResultText||agyFinal;
        if(settledAgyFinal!==undefined){
          // AGY's step stream contains progress notices as well as answer text.
          // A successful native result is the final answer; keep the step stream
          // in the process disclosure instead of comparing it to that answer.
          if(!failed){this.streamBuffer.flush(id);this.hub.publish({type:'message.delta',threadId:id,turnId,itemId:turnId+':final',text:settledAgyFinal,textComplete:true,phase:'final_answer'});}
        }
      }
      await this.store.upsertThread({id,status:run.stopped?'interrupted':'completed'});
      this.streamBuffer.flush(id);
      if(run.manualCompact)this.hub.publish({type:'context.compaction',threadId:id,itemId:turnId+':manual-compact',status:run.stopped?'cancelled':'ok',title:run.stopped?'压缩已取消':'上下文已压缩'});
      await finalize();
      this.hub.publish({type:'turn.completed',threadId:id,turnId,status:run.stopped?'interrupted':'completed'});
    }catch(error){this.streamBuffer.flush(id);if(run.manualCompact)this.hub.publish({type:'context.compaction',threadId:id,itemId:turnId+':manual-compact',status:run.stopped?'cancelled':'error',title:'上下文压缩未完成'});if(legacyAgy)try{await this.agyCli.forget(id);}catch(closeError){error=Error(String((error as Error).message)+'；'+String((closeError as Error).message));}await this.store.upsertThread({id,status:run.stopped?'interrupted':'error'});if(!run.stopped){this.lastFailures.set(agent,{message:String((error as Error).message).slice(0,500),at:new Date().toISOString()});this.hub.publish({type:'error',threadId:id,message:String((error as Error).message)});}await finalize();this.hub.publish({type:'turn.completed',threadId:id,turnId,status:run.stopped?'interrupted':'error'});}
    finally{
      this.streamBuffer.flush(id);
      if(agent==='deepseek'&&meta.session){
        try{
          deepseekNativeSessions.invalidate();const tokens=await deepseekNativeSessions.usage(meta.session);
          if(tokens){const {contextState,...counts}=tokens;meta.tokens={...meta.tokens,...counts};this.store.writeAgentMeta(id,meta);this.hub.publish({type:'usage.updated',threadId:id});}
        }catch{/* Keep ACP usage if the native log has not finished writing yet. */}
      }
      if(legacyAgy&&meta.session){
        const tokens=await agyWorkerCall<AgyTokens>('readAgySessionTokens',[meta.session,undefined,meta.actualModel||model]);
        if(tokens){
          const {contextState:_,...counts}=tokens;
          const latest:Meta|undefined=this.store.readAgentMeta(id);
          if(latest&&latest.session===meta.session){meta.tokens=counts;this.store.writeAgentMeta(id,{...latest,tokens:counts});this.hub.publish({type:'usage.updated',threadId:id});}
        }
      }
      try{await finalize();}catch{/* finalize is an idempotent safety net; cleanup already ran before turn.completed */}
    }
  }
}

export type AgentSettings=Awaited<ReturnType<AgentSessions['settings']>>;
export type AgentSessionPort=Omit<Pick<AgentSessions,'onThreadCreated'|'models'|'backends'|'pickerCatalog'|'officialModels'|'health'|'owns'|'resolveApproval'|'answerQuestions'|'validate'|'usage'|'steer'|'settings'|'resume'|'handle'|'forget'|'close'|'askQuestionsPublic'|'approveToolCallPublic'>,'settings'>&{control?:(id:string,operation:Parameters<AgentSessions['control']>[1])=>ReturnType<AgentSessions['control']>;settings:(id:string)=>AgentSettings|Promise<AgentSettings>;annotateApproval?:(threadId:string)=>SubagentApprovalAnnotation|undefined;peerProofIssuer?:AgentSessions['peerProofIssuer'];pendingApprovals?:(threadId:string)=>number;deepseekSteerable?:(id:string)=>boolean|Promise<boolean>;interruptDesktop?:(id:string)=>Promise<void>;ownedThreadIds?:()=>string[];
  /** Harness switches for scoped agent hosts; absent on the in-process port. */
  setScopeEnabled?:(scope:'zcode'|'opencode',enabled:boolean)=>void;scopeEnabled?:(scope:'zcode'|'opencode')=>boolean;scopeActive?:(scope:'zcode'|'opencode')=>number;releaseScope?:(scope:'zcode'|'opencode')=>boolean};

