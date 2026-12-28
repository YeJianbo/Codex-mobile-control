import {permitProjectRoots,registerWorkspaceRoutes} from "./routes/workspace.js";
import {agyDesktopHostForStatusAsync,agyDesktopUsage,ensureAgyDesktopHost} from './services/agyDesktopSend.js';
import {agyDesktopContextUsage} from './services/agyDesktopContext.js';
import {registerThreadToolsRoutes} from './services/threadToolsRoutes.js';
import {registerAgentInstructions} from './services/agentInstructions.js';
import {DesktopBrowser,registerDesktopBrowser} from './services/desktopBrowser.js';
import {DesktopControl,registerDesktopControl} from './services/desktopControl.js';
import {registerGatewaySettings} from './routes/gatewaySettings.js';
import {enumerateHarnesses,harnessEnabled,writeHarnessSwitchMirror} from './harnesses/switches.js';
import {HarnessWatchers} from './harnesses/watchers.js';
import {registerHarnessRoutes} from './harnesses/routes.js';
import {registerModelDirectory} from './routes/modelDirectory.js';
import {registerNetworkRoutes} from './routes/network.js';
import {registerUsageRoutes,normalizeAgyAcpLegacyTokens} from './routes/usage.js';
import {AssistantModelCatalog,withWorkflowAgyAcp,isAgyAcpModel,agyCatalogModelId} from './services/assistantModelCatalog.js';
import {CrossHarnessTasks,cleanTaskDisplayName,idleLivePresenceWindowMs} from './services/crossHarnessTasks.js';
import {compactSubagentResult,receiptEvidence} from './services/subagentPrompt.js';
import {defaultDelegationPolicy,geminiRemoteParentPrefix,geminiWorkspacePolicy,geminiHuddleDirectory,readNativeParentPolicy,isScopedPolicy,type SubagentPolicy} from './services/subagentPolicy.js';
import {readZcodeScheduledRun} from './services/zcodeScheduledRun.js';
import {readZcodeSessionTokensAsync} from './services/zcodeUsage.js';
import {findPiSessionFile,readPiTerminalEvents} from './services/piSessionFork.js';
import {SubagentRoles} from './services/subagentRoles.js';
import {registerThreadFast} from './services/threadFast.js';
import {ChannelStore} from './channels/store.js';
import {ChannelService} from './channels/service.js';
import {ChannelWorkspaces} from './channels/workspace.js';
import {channelDefaultModel,channelAssistantModel,channelAssistantCommand} from './channels/model.js';
import {channelProjectScope,inProjectScope,normalizeProjectPath as normalizeChannelProjectPath,startableWorkflowItems,startedRunId} from './channels/dot.js';
import {registerChannelRoutes} from './channels/routes.js';
import {qqDriver} from './channels/qq.js';
import {weixinDriver} from './channels/weixin.js';
import {CloudSnapshots,isCloudSnapshot,assertControllableThread} from './services/cloudSnapshots.js';
import {HarnessAutomations} from './services/harnessAutomations.js';
import {automationScheduleSchema} from './services/automationSchedule.js';
import {CloudThreads,isCloudThread} from './services/cloudThreads.js';
import {cloudSourceAvatar,resumedSubagentNotification} from './services/messageSource.js';
import type {ClientCommand} from './services/sessionManager.js';
import {nativeSidebarAgents} from './services/sidebarPage.js';
import {SidebarDeltaCache} from './services/sidebarDelta.js';
import {SidebarStatusCache} from './services/sidebarStatus.js';
import {archiveOrCloseSubagent,isCrossVolumeArchiveError,subagentCanArchive} from './services/subagentClose.js';
import {desktopParentDelegation,liveDesktopThread,desktopArchivedThreads,desktopThreadSections,desktopIndexFile,missingDesktopThread} from './services/desktopSidebar.js';
import {GoalCompletionTracker,type CodexGoal} from './services/codexGoals.js';
import {hasPublicProxyMarker,isPublicProxyRequest,replyDirectReadPermit} from './routes/auth.js';
import Fastify from "fastify";
import cors from "@fastify/cors";
import fs from "node:fs/promises";
import {writeSync} from "node:fs";
import {monitorEventLoopDelay,performance} from "node:perf_hooks";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createServer as createPipeServer } from "node:net";
import { once } from "node:events";
import { z } from "zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { loadServerConfig, serverConfigPath } from "./services/configStore.js";
import { addProject, addProjectRoot, listProjectRootsWithStatus, listProjects, removeProjectRoot, canonicalProjectPath } from "./services/projects.js";
import { readApprovalPolicySummary, readUserSettings, readUserSettingsRaw, writeUserSettings, writeUserSettingsRaw } from "./services/codexSettings.js";
import { EventHub } from "./services/eventHub.js";
import { CodexAppServerClient } from "./codex/appServerClient.js";
import { RemoteCodexAppServerClient, createGatewayCodexClient } from "./codex/remoteAppServerClient.js";
import { bearerToken, GatewayAuthManager } from "./routes/auth.js";
import { readFlightIdentity, isPairedDeviceDailyRoute, isSanitizableSystemError, requireAdmin, requireAdminOrPairedDevice } from "./routes/roleAuth.js";
import { registerShellRoutes } from "./routes/shell.js";
import { SessionManager } from "./services/sessionManager.js";
import { projectHostedLifecycleEvent, RemoteAgentSessions } from "./services/remoteAgentSessions.js";
import { AgentHostClient, clearInheritedAgentHostScope } from "./services/agentHostProtocol.js";
import { StateStore, stateStorePath } from "./services/stateStore.js";
import { LocalTerminal } from "./services/localTerminal.js";
import { readHttpsConfig, updateHttpsConfig } from "./services/httpsConfig.js";
import { checkCodexUpgrade } from "./services/codexUpgrade.js";
import { AgentUpdates } from "./services/agentUpdates.js";
import { formatDesktopQuestionReply, listThreadsWithCodexHistory, pendingDesktopQuestions, readCodexThreadEvents, readCodexQuestionEvents } from "./services/codexSessions.js";
import {readCodexThreadCompletion} from './services/codexSessions.js';
import {watchDesktopReadState} from './services/threadReadState.js';
import {OutputDirectoryError} from './services/threadOutputFiles.js';
import type { GatewayEvent, ThreadRecord } from "./types.js";
import { registerPreviewProxy } from "./services/previewProxy.js";
import { handleLegacyPreviewProxy } from "./services/legacyPreviewProxy.js";
import {readModelCatalog,assertAvailableModel} from './services/modelCatalog.js';
import {modelAgent,threadAgent,publicAgentAllowed,configurePublicAgentAccess,agentNames} from './services/agentProtocol.js';
import {registerImageUploads} from './services/imageUploads.js';
import {UploadStorage} from './services/uploadStorage.js';
import {registerFileUploads} from './services/fileUploads.js';
import {desktopThreadSettings,desktopThreadRollout,PINNED_SECTION_ID} from './services/desktopSidebar.js';
import {appHome} from './services/paths.js';
import {createCodexProjectlessWorkspace,resolveWorkflowWorkspace} from './services/codexWorkspace.js';
import {FollowupQueue} from './services/followupQueue.js';
import {deepseekNativeSessions} from './services/deepseekNativeSessions.js';
import {zcodeNativeSessions} from './services/zcodeNativeSessions.js';
import {agyDesktopSessions} from './services/agyDesktopSessions.js';
import {refreshZcodeDesktop} from './services/zcodeDesktopRefresh.js';
import {zcodeFailedDispatchesAsync} from './services/zcodeAutomations.js';
import {claudeDesktopSessions} from './services/claudeDesktopSessions.js';
import {zcodeSubagents} from './services/zcodeSubagents.js';
import {zcodeDesktopSteer,ZcodeTurnEnded} from './services/zcodeDesktopSteer.js';
import {codexGoalSnapshot} from './services/codexGoalSnapshot.js';
import {GatewayGoalsService,buildGoalContinuePrompt,nextGoalAction,toPublicGoal,usesGatewayGoal} from './services/gatewayGoals.js';
import {agyWorkerCall,historyWorkerStatus,warmHistoryWorkers,closeHistoryWorkers} from './services/historyWorkers.js';
import {readPublicAccessSettings,updatePublicAccessPassword,updatePublicAccessSettings} from './services/publicAccessSettings.js';
import {mergeMobileThreadEvents,mergeDeepSeekThreadEvents,mergeZcodeThreadEvents,latestMobileThreadLifecycle} from './services/mobileHistory.js';
import {zcodeTerminalKey,planAutoContinue} from './services/autoContinue.js';
import {registerLocalConsole,LocalConsoleClient} from './services/localConsole.js';
import {QuotaService} from './services/quotaService.js';
import {generalModelFamily,isEcnuMax} from './services/concurrencyScheduler.js';
import type {Tokens as AgyTokens} from './services/agySessionTokens.js';
import {registerConsoleManagement,consoleManagementPublicPaths} from './services/consoleManagement.js';
import {AgentBus,HuddleError,normalizeGatewayBusEvent,latestThreadProgressActivity,type AgentActionCapabilityInput,type AgentActionInput,type AgentActionKind,type LiveAgentSource,type ParticipantInfo,type WorkflowRunSummary} from './services/agentBus.js';
import {ArtifactRegistry,WriteLeaseRegistry} from './services/collaborationArtifacts.js';
import {registerHuddleRoutes} from './routes/huddle.js';
import {HuddleDelivery} from './services/huddleDelivery.js';
import {WorkspaceHistory} from './services/workspaceHistory.js';
import {CrossHandoffContinue,HandoffContinueError} from './services/crossHandoffContinue.js';
import {registerCrossHandoffRoutes} from './routes/crossHandoff.js';
import {addProjectSchema,registerProjectCreationRoutes,registerSidebarRoutes,registerThreadListRoutes,sidebarHarnessFor} from './routes/sidebar.js';
import {registerThreadReadingRoutes} from './routes/threadReading.js';
import {registerCrossHarnessPeerRoutes,registerCrossHarnessTaskRoutes} from './routes/crossHarnessTasks.js';
import {WorkflowDagStudio} from './services/workflowDagStudio.js';
import {registerWorkflowDagStudioRoutes} from './routes/workflowDagStudio.js';
import {CordisHost,registerCordisHostRoutes} from './services/cordisHost.js';
import {registerGeminiWebAdvisor} from './routes/geminiWebAdvisor.js';
import {registerMobileMaintenance} from './services/mobileMaintenance.js';
import {registerMobileStatistics} from './services/mobileStatistics.js';
import {registerSubagentRetention} from './services/subagentRetention.js';
import {registerMobileSessionsChannels} from './services/mobileSessionsChannels.js';
import {registerMobileAssistant} from './services/mobileAssistant.js';
import {MobileActivityHistory} from './services/mobileActivityHistory.js';
import {isVisibleMobileThreadEvent} from './services/mobileActivityDetails.js';
import {historyCompression,registerHistoryCompression} from './services/historyCompression.js';
import {AgentHealthMonitor} from './services/agentHealthMonitor.js';
import {piProviderStore} from './services/piProviderStore.js';
import {registerPiOpenAIAccountRoutes} from './services/piOpenAIAccount.js';
import {registerGatewayTransport} from './transport/gateway.js';
import {clientCommandSchema,projectFields,fileSchema} from './transport/clientCommands.js';
import {createRustGateway,resolveRustGatewayBinary,rustGatewayBinaryPath,type RustGateway} from './transport/rustGateway.js';
import {getPriority,setPriority} from 'node:os';

const projectRootQuerySchema = z.object({ path: z.string().min(1) });
const settingsSchema = z.object({
  model: z.string().optional(),
  modelProvider: z.string().optional(),
  providerBaseUrl: z.string().optional(),
  approvalPolicy: z.string().optional(),
  sandboxMode: z.string().optional(),
  reasoningEffort: z.string().optional(),
  networkAccess: z.boolean().optional(),
  disableResponseStorage: z.boolean().optional(),
});
const rawSettingsSchema = z.object({
  content: z.string().max(256 * 1024),
});
const proxyQuerySchema = z.object({
  url: z.string().url(),
});
const resolveApprovalSchema = z.object({
  decision: z.enum(["accept", "decline"]),
});
const resumeThreadSchema = z.object({
  projectPath: z.string().optional(),
  model: z.string().optional(),
});
const updateThreadSchema = z.object({
  title: z.string().trim().min(1).max(160),
});

// Register crash reporting before any top-level await so startup failures
// and later uncaught errors leave a synchronous trace in the gateway log
// (stderr is the same file as stdout in the supervisor layout, and the
// .err.log in the installed layout) instead of vanishing with the process.
let gatewayCleanup:(()=>Promise<void>)|undefined;
let gatewayFatalClosing=false;
const gatewayFatalExit=(kind:string,error:unknown)=>{
  try{writeSync(2,`[gateway-${kind}] ${new Date().toISOString()} pid=${process.pid} ${error instanceof Error?(error.stack||error.message):String(error)}\n`);}catch{}
  if(gatewayFatalClosing)return;
  gatewayFatalClosing=true;
  void (async()=>{try{await Promise.race([gatewayCleanup?.(),new Promise<void>(resolve=>{setTimeout(resolve,5000);})]);}catch{}process.exit(1);})();
};
process.on('uncaughtException',error=>gatewayFatalExit('uncaughtException',error));
process.on('unhandledRejection',error=>gatewayFatalExit('unhandledRejection',error));
process.on('exit',code=>{
  try{writeSync(2,`[gateway-exit] ${new Date().toISOString()} pid=${process.pid} code=${code} uptimeMs=${Math.round(process.uptime()*1000)}\n`);}catch{}
});

clearInheritedAgentHostScope();
// The Windows supervisor and updater may launch the same gateway before
// either binds its HTTP port. Acquire ownership before any database recovery.
if(process.platform==='win32'){
  const homeKey=createHash('sha256').update(path.resolve(appHome()).toLowerCase()).digest('hex');
  const owner=createPipeServer(socket=>socket.destroy());
  owner.listen('\\\\.\\pipe\\cmc-gateway-'+homeKey);
  try{await once(owner,'listening');}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=='EADDRINUSE')throw error;
    console.info('[gateway] another instance owns this data directory');
    process.exit(0);
  }
  owner.unref();
}
const rustBinaryPath = resolveRustGatewayBinary();
if(!rustBinaryPath) throw new Error(`缺少 Rust 网关 ${rustGatewayBinaryPath()}。请在仓库根目录运行 node server/scripts/build-huddle-reader.mjs cmc-gateway。`);
const config = await loadServerConfig();
configurePublicAgentAccess(config.publicAgents);
const publicAccessConfig=await fs.readFile(path.join(appHome(),'public-access.json'),'utf8').then(raw=>JSON.parse(raw) as {proxySecret?:string;port?:number}).catch(()=>undefined);
const publicProxySecret=publicAccessConfig?.proxySecret;
const publicEntryPort=typeof publicAccessConfig?.port==='number'&&Number.isInteger(publicAccessConfig.port)?publicAccessConfig.port:undefined;
const store = StateStore.forGateway();
await store.load();
await store.closeDanglingTerminalCommands();
// Agent-host approvals are still live while the gateway restarts.
await store.expirePendingApprovals(approval=>approval.id.startsWith('agent-'));
// Windows background launchers can leave both interactive gateway processes
// below normal priority, starving the event loop during a parallel build.
if(process.platform==='win32'&&getPriority()>0)setPriority(0,0);
let rustTlsPaths: {certPath:string;keyPath:string}|undefined;
if(config.https?.enabled){
  const httpsView = await readHttpsConfig(config);
  rustTlsPaths = { certPath: path.resolve(httpsView.certPath), keyPath: path.resolve(httpsView.keyPath) };
}
const rustGateway: RustGateway = createRustGateway({ binaryPath: rustBinaryPath, encrypted: Boolean(rustTlsPaths) });
const app = Fastify({ logger: { serializers: { req: (request: { method: string; url: string }) => ({ method: request.method, url: request.url.replace(/([?&](?:token|ticket)=)[^&]*/g, "$1[redacted]") }) } }, serverFactory: rustGateway.serverFactory } as any) as unknown as FastifyInstance;
app.addHook('onClose', async () => { await rustGateway.close().catch(() => {}); });
await registerHistoryCompression(app);
gatewayCleanup=async()=>{await app.close().catch(()=>{});await store.shutdown();};
const resolutionMs=20;
const eventLoopDelay=monitorEventLoopDelay({resolution:resolutionMs});
type LoopSample={at:number;maxMs:number|null;p99Ms:number|null;intervalMs:number;timerLatenessMs:number;threadCpuMs:number|null;processCpuMs:number;eventLoopUtilization:number;observed:boolean};
const loopSamples:LoopSample[]=[];
const roundLoopMs=(value:number)=>Math.round(value*10)/10;
function loopSampleScore(sample:LoopSample){return Math.max(sample.maxMs??0,sample.timerLatenessMs);}
function eventLoopStatus(){
  const recent=loopSamples.filter(sample=>sample.at>Date.now()-60000);
  const observed=recent.filter(sample=>sample.maxMs!==null);
  let slowest:LoopSample|undefined;
  for(const sample of recent)if(!slowest||loopSampleScore(sample)>loopSampleScore(slowest))slowest=sample;
  return {
    resolutionMs,last:recent.at(-1),samples60s:recent.length,
    maxMs60s:observed.length?Math.max(...observed.map(sample=>sample.maxMs as number)):null,
    intervalsAbove100Ms60s:recent.filter(sample=>loopSampleScore(sample)>100).length,
    slowest:slowest??null,
  };
}
let loopPrevPerfAt=performance.now();
let loopPrevCpu=process.cpuUsage();
let loopPrevThreadCpu=typeof process.threadCpuUsage==='function'?process.threadCpuUsage():undefined;
let loopPrevUtilization=performance.eventLoopUtilization();
eventLoopDelay.enable();
const eventLoopDelayTimer=setInterval(()=>{
  const at=Date.now();
  const perfNow=performance.now();
  const intervalMs=Math.max(0,perfNow-loopPrevPerfAt);loopPrevPerfAt=perfNow;
  const timerLatenessMs=Math.max(0,intervalMs-1000);
  const processCpu=process.cpuUsage(loopPrevCpu);loopPrevCpu=process.cpuUsage();
  let threadCpuMs:number|null=null;
  if(loopPrevThreadCpu){const threadCpu=process.threadCpuUsage(loopPrevThreadCpu);threadCpuMs=roundLoopMs((threadCpu.user+threadCpu.system)/1000);}
  loopPrevThreadCpu=typeof process.threadCpuUsage==='function'?process.threadCpuUsage():undefined;
  const utilization=performance.eventLoopUtilization(loopPrevUtilization).utilization;loopPrevUtilization=performance.eventLoopUtilization();
  // A multi-second pause can leave the histogram empty (count=0); its max
  // would read as 0, so timer lateness is the fallback delay signal there.
  const observed=eventLoopDelay.count>0;
  const maxMs=observed?roundLoopMs(eventLoopDelay.max/1e6):null;
  const p99Ms=observed?roundLoopMs(eventLoopDelay.percentile(99)/1e6):null;
  const sample:LoopSample={at,maxMs,p99Ms,intervalMs:roundLoopMs(intervalMs),timerLatenessMs:roundLoopMs(timerLatenessMs),threadCpuMs,processCpuMs:roundLoopMs((processCpu.user+processCpu.system)/1000),eventLoopUtilization:Math.round(utilization*1000)/1000,observed};
  loopSamples.push(sample);
  if(loopSamples.length>60)loopSamples.shift();
  if(Math.max(observed?eventLoopDelay.max/1e6:0,timerLatenessMs)>250)app.log.warn({eventLoopDelayMs:{mean:observed?Math.round(eventLoopDelay.mean/1e5)/10:null,max:maxMs,p99:p99Ms},intervalMs:sample.intervalMs,timerLatenessMs:sample.timerLatenessMs,threadCpuMs:sample.threadCpuMs,processCpuMs:sample.processCpuMs,eventLoopUtilization:sample.eventLoopUtilization},'event loop delay above 250ms');
  eventLoopDelay.reset();
},1000);
eventLoopDelayTimer.unref();
app.addHook('onClose',async()=>{clearInterval(eventLoopDelayTimer);eventLoopDelay.disable();});
let crossHarnessTasks:CrossHarnessTasks|undefined;
await Promise.all(store.runningThreadIds().filter(id=>threadAgent(id)==='codex').map(desktopThreadSettings));
const hub = new EventHub(store,id=>Boolean(crossHarnessTasks?.linked(id)||store.findStoredThread(id)?.subagent||
  threadAgent(id)==='codex'&&liveDesktopThread(id)?.subagent),connection=>app.log.info({connection},'Gateway event connection'),stall=>app.log.warn({stall},'Gateway event loop stalled'));
const closeDesktopReadWatcher=watchDesktopReadState(()=>hub.publish({type:'thread.read-state.changed'},false));
app.addHook('onClose',async()=>closeDesktopReadWatcher());
const goalCompletions=new GoalCompletionTracker(await codexGoalSnapshot.latest());
setInterval(async()=>{
  const snapshot=await codexGoalSnapshot.latest();
  for(const {threadId,goal} of goalCompletions.accept(snapshot,threadId=>hub.publish({type:'goal.changed',threadId},false))){
    hub.publish({type:'goal.completed',threadId,title:'目标已结束',text:goal.objective,status:'complete',
      timeUsedSeconds:goal.timeUsedSeconds,eventId:`goal-completed:${threadId}:${goal.goalId||goal.createdAtMs||goal.updatedAtMs||Date.now()}`});
  }
},5000).unref();
const codex: CodexAppServerClient = createGatewayCodexClient();
// CLI assistants run in a separate long-lived host so restarting the gateway only
// drops the event connection instead of killing their child processes.
const hostedAgents=new RemoteAgentSessions((event,meta)=>{
    const {suppressBroadcast}=projectHostedLifecycleEvent(store,event,meta,(error,label)=>app.log.error({error},label));
    if(!suppressBroadcast||meta?.historyOnly)hub.publish(event,true,meta);
  },(events,running,created,scope,onDisconnect)=>new AgentHostClient(
    events,running,created,onDisconnect,scope,undefined,()=>store.readHostCursor(scope)
  ),id=>Boolean(crossHarnessTasks?.linked(id)),id=>store.approvals.find(approval=>approval.id===id)?.threadId,dropped=>{
    for(const threadId of dropped)store.refreshThreadProjection(threadId);
  });
// A closed harness must be refused at the agent layer too, not only in the UI.
hostedAgents.setHarnessEnabledCheck(agent=>harnessEnabled(config,agent as import('./services/agentProtocol.js').Agent));
const sessions = new SessionManager(codex, hub, store,undefined,async prompt=>{
  const workspace=await createCodexProjectlessWorkspace(prompt);
  await addProject(config,workspace);
  hub.publish({type:'projects.changed'});
  return workspace;
},hostedAgents,id=>huddleDelivery.beforeGoalResume(id));
// Workflow dispatches are ordinary assistant turns with two differences: they
// may select a native AGY CLI model without a cross-harness policy, and their
// threads are hidden from the chat list. Track the request ids so the thread
// can be hidden before the first sidebar projection is published.
type SubmitOptions={subagentPolicy?:SubagentPolicy;nativeAgy?:boolean;permission?:'ask'|'auto'|'full';mode?:'plan'|'default';hidden?:boolean;
  /** Server-side only: this request is a step of that run (see the workflow route). */
  workflowPeer?:{runId:string;nodeId:string};
  /** Server-side only: this request belongs to that workflow's planning coordinator. */
  workflowCoordinator?:{workflowId:string};
  /** Server-side only: exact stored-thread lookup for verified workflow peer or coordinator follow-ups. */
  allowHiddenWorkflowThread?:boolean;
  /** Server-side only: the workflow's own isolated cwd, already resolved from a workspace id. */
  workflowWorkspace?:string};
const hiddenWorkflowRequests=new Set<string>();
const previousOnThreadCreated=sessions.agents.onThreadCreated;
sessions.agents.onThreadCreated=async(requestId,threadId)=>{
  await previousOnThreadCreated?.(requestId,threadId);
  if(requestId&&hiddenWorkflowRequests.has(requestId))store.hideThread(threadId);
  // This is the one trusted place the gateway learns a step's real session, so it
  // is also the only place a workflow step can be attached to its run. The intent
  // was recorded before dispatch; here it meets the id the host itself created.
  // A replay of the same receipt re-binds to the same row; nothing is inferred
  // from the request body, a title or a prefix.
  if(requestId)await crossHarnessTasks?.bindWorkflowStepReceipt({requestId,threadId},true);
};
sessions.setCapacityAutoRetry(config.capacityAutoRetry===true);
app.addHook('onClose',async()=>sessions.closeCapacityRetries());
app.addHook('onClose',async()=>sessions.receipts.close());
// Protect attachments during preflight, before the execution ledger owns the request.
let preparingClientSubmissions=0;
const activityHistory=new MobileActivityHistory();
// Startup recovery can validate queued sends before the sidebar routes mount.
function sidebarHarness(id:string){return sidebarHarnessFor(store,id);}
async function validateAgentModel(model?:string,id?:string,send=false){
  if(id&&model&&threadAgent(id)!==modelAgent(model))throw Error('请在新会话中切换助手，当前会话继续使用原助手');
  // Only a send may launch the desktop before the external host checks its catalog.
  if(send&&(id?sidebarHarness(id)==='agy-desktop'&&(!model||model.startsWith('antigravity::desktop/')):model?.startsWith('antigravity::desktop/'))){
    if(!harnessEnabled(config,'antigravity'))throw Error('Antigravity 已停用');
    await ensureAgyDesktopHost();
  }
  if((id?threadAgent(id):modelAgent(model))!=='codex')await sessions.agents.validate(model,id);
  else await assertAvailableModel(codex,model);
}
const currentThreadStatus=async(id:string,events:GatewayEvent[])=>{
  const status=await sessions.currentThreadStatus(id,events);
  await sessions.pauseInterruptedGoal(id,status);
  return status;
};
app.addHook('onClose',async()=>sessions.agents.close());
// 关闭网关只断开到本机 Codex 执行入口的链路；执行者留在 codexHost，桌面端仍可用。
app.addHook('onClose',async()=>{if(codex instanceof RemoteCodexAppServerClient)codex.close();});
// 持续继续：开关打开后，回合一结束就自动发出"继续"，让任务一直跑到设定期限。
// 用户手动打断（interrupted）不算结束——自动继续绝不和停止按钮打架。队列里已有
// 待发消息时让队列驱动下一轮；'error' 也继续，"不管如何"。
//
// A continuation starts from a terminal turn with a stable identity, not from a
// bare status: three "继续" were once injected 18 seconds apart into a turn that
// was still running, because the loop only checked the cached status and the
// native turn was live behind a quiet stretch. Everything below exists to make
// one terminal turn produce at most one new turn.
//
//  * the trigger is the newest turn.completed carrying a turn id (ZCode supplies
//    its native completion marker), so repeated polls of one terminal collapse;
//  * a desktop ZCode session must first answer "idle" from its native runtime —
//    "cannot confirm" keeps the turn untouched and re-checks next tick;
//  * after that probe the switch, expiry, manual queue and stop state are read
//    again, and a turn that started in between aborts the send;
//  * the request id is derived from the terminal turn, so a lost submission
//    response resolves to the same durable receipt instead of sending twice.
const autoContinueState={retryAfter:new Map<string,number>(),checking:new Set<string>()};
const autoContinueLoaded=await store.loadAutoContinue();
const gatewayGoals=new GatewayGoalsService(()=>store.retentionFile());
await gatewayGoals.load();
const autoContinueUntils=new Map<string,{until:number;external:boolean}>([...autoContinueLoaded].map(([threadId,until])=>[threadId,{until,external:false}]));
const autoContinueEnabled=(threadId:string)=>{
  const entry=autoContinueUntils.get(threadId);
  if(!entry||entry.until<=Date.now())return 0;
  if(store.visibleThread(threadId))return entry.until;
  // Explicitly enabled this runtime for a session outside the store (native
  // external): it runs until hidden, but a restart only restores the
  // visible entries loaded above.
  return entry.external&&!store.isThreadHidden(threadId)?entry.until:0;
};
const autoContinueTokens=new Map<string,object>();
const reconcileAutoContinue=async(threadId:string,token:object)=>{
  const fresh=await store.loadAutoContinue();
  if(autoContinueTokens.get(threadId)!==token)return;
  const until=fresh.get(threadId)??0;
  if(until>Date.now())autoContinueUntils.set(threadId,{until,external:false});
  else{autoContinueUntils.delete(threadId);autoContinueState.retryAfter.delete(threadId);}
};
const autoContinueTimer=setInterval(()=>{
  void (async()=>{
    for(const threadId of new Set([...autoContinueUntils.keys(),...gatewayGoals.activeThreadIds()])){
      if(autoContinueState.checking.has(threadId))continue;
      const managedGoal=gatewayGoals.get(threadId);
      const goalActive=Boolean(managedGoal&&managedGoal.status==='active');
      if(!goalActive&&!autoContinueEnabled(threadId)){autoContinueUntils.delete(threadId);autoContinueState.retryAfter.delete(threadId);continue;}
      if(Date.now()<(autoContinueState.retryAfter.get(threadId)??0))continue;
      autoContinueState.checking.add(threadId);
      const existingToken=autoContinueTokens.get(threadId);
      const token=existingToken??{};
      const ownToken=!existingToken;
      if(ownToken)autoContinueTokens.set(threadId,token);
      try{
        const readNativeZcode=async()=>{
          if(threadAgent(threadId)!=='zcode'||sessions.agents.owns(threadId))return undefined;
          const session=await zcodeNativeSessions.find(threadId);
          return threadAgent(threadId)==='zcode'&&!sessions.agents.owns(threadId)?session:undefined;
        };
        let nativeZcode:Awaited<ReturnType<typeof zcodeNativeSessions.find>>;
        const snapshot=()=>{
          const native=threadAgent(threadId)==='zcode'&&!sessions.agents.owns(threadId)?nativeZcode:undefined;
          return {events:store.recentEventsForThread(threadId),
            // ZCode's live completion event carries no turn id; its native
            // completion marker is the stable identity. A native row that is
            // still running cannot provide a terminal one.
            nativeKey:native?((status:string)=>zcodeTerminalKey(native,status)):undefined};
        };
        const said=await planAutoContinue({
          threadId,
          snapshot,
          switchOn:()=>{
            const g=gatewayGoals.get(threadId);
            return Boolean((g&&g.status==='active')||autoContinueEnabled(threadId)>0);
          },
          // Only pending deliveries hold the thread; failed entries must not
          // block the continuation (they stay for the user to retry).
          pendingDelivery:()=>followups.list(threadId).some(entry=>entry.status==='queued'||entry.status==='sending')||Boolean(crossHarnessTasks?.hasPendingSubagentsForParent(threadId)),
          status:async()=>{
            const status=await currentThreadStatus(threadId,store.recentEventsForThread(threadId));
            if(!['running','queued','starting'].includes(status))nativeZcode=await readNativeZcode();
            return status;
          },
          // A desktop turn can run for minutes without writing a native row, so
          // the cached status is not proof of idle. A failed probe must read as
          // "cannot confirm", never as idle.
          probeRuntime:threadAgent(threadId)==='zcode'&&!sessions.agents.owns(threadId)
            ?async()=>{
              const state=await zcodeDesktopSteer.runtimeTurnState(threadId);
              if(state==='idle')nativeZcode=await readNativeZcode();
              return state;
            }:undefined,
          // Read the ledger only: the runtime already answered "idle", and a
          // backend round-trip here would just widen the race being checked.
          ledgerStatus:()=>sessions.currentThreadStatus(threadId,store.recentEventsForThread(threadId),false),
        });
        if(!said)continue;
        const latestGoal=gatewayGoals.get(threadId);
        if(latestGoal&&latestGoal.status==='active'){
          const marker=nextGoalAction(latestGoal,store.recentEventsForThread(threadId));
          if(marker==='done'){
            const done=await gatewayGoals.setStatus(threadId,latestGoal.goalId,'complete');
            if(done){
              const pub=toPublicGoal(done);
              hub.publish({type:'goal.completed',threadId,title:'目标已达成',text:pub.objective,status:'complete',timeUsedSeconds:pub.timeUsedSeconds,eventId:`goal-completed:${threadId}:${done.goalId}`});
              hub.publish({type:'goal.changed',threadId});
            }
            continue;
          }
          if(marker==='blocked'){
            await gatewayGoals.setStatus(threadId,latestGoal.goalId,'blocked');
            hub.publish({type:'goal.changed',threadId});
            continue;
          }
          if(marker==='pause'){
            await gatewayGoals.setStatus(threadId,latestGoal.goalId,'paused');
            hub.publish({type:'goal.changed',threadId});
            continue;
          }
          if(autoContinueTokens.get(threadId)!==token)continue;
          autoContinueState.retryAfter.set(threadId,Date.now()+10000);
          const claimed=await gatewayGoals.claimRound(threadId,latestGoal.goalId,said);
          if(!claimed)continue;
          hub.publish({type:'goal.changed',threadId});
          await sessions.handleClientCommand({type:'turn.start',threadId,text:buildGoalContinuePrompt(latestGoal),requestId:said});
          continue;
        }
        // Final synchronous gate: the switch version must be the one this
        // check started with (a close+reopen during the probes replaces the
        // token) and the switch must still be on.
        if(autoContinueTokens.get(threadId)!==token||!autoContinueEnabled(threadId))continue;
        autoContinueState.retryAfter.set(threadId,Date.now()+10000);
        // The request id is derived from the terminal turn, so a lost response
        // resolves to the same receipt instead of sending twice.
        await sessions.handleClientCommand({type:'turn.start',threadId,text:'继续',requestId:said});
      }catch{/* submit failure retries on the next tick with the same request id */}
      finally{
        if(ownToken&&autoContinueTokens.get(threadId)===token)autoContinueTokens.delete(threadId);
        autoContinueState.checking.delete(threadId);
      }
    }
  })();
},3000);
autoContinueTimer.unref?.();
app.addHook('onClose',()=>clearInterval(autoContinueTimer));
app.get('/api/threads/:threadId/usage',async request=>{
  const {threadId}=request.params as {threadId:string};
  if(!threadId.startsWith('antigravity-'))return {available:false};
  // The context card polls this route; it must not drag the full generator
  // history (hundreds of KB) along. contextOnly answers from the same live
  // snapshot and skips every history read.
  if((request.query as any)?.contextOnly==='1'){
    if(!await agyDesktopSessions.isDesktopSessionAsync(threadId))return {available:false};
    const host=await agyDesktopHostForStatusAsync();
    const native=host?await agyDesktopContextUsage(threadId.slice('antigravity-'.length),host):null;
    return native?{available:true,...native,contextState:'reported'}:{available:false};
  }
  const meta=await store.readUsageMeta(threadId);
  const storedModel=meta?.actualModel||meta?.model;
  const host=await agyDesktopHostForStatusAsync();
  let modelHint=storedModel;
  if(storedModel||!host){
    if(!await agyDesktopSessions.isDesktopSessionAsync(threadId))return {available:false};
  }else{
    const desktopState=await agyDesktopSessions.summaryStateAsync(threadId);
    if(!desktopState.isDesktop)return {available:false};
    modelHint=desktopState.summary?.model;
  }
  const dbTokens=await agyWorkerCall<AgyTokens>('readAgyThreadTokens',[threadId]);
  const usage=host?await agyDesktopUsage(threadId.slice('antigravity-'.length),host,modelHint).catch(()=>null):null;
  if(usage){
    // A native reported snapshot is authoritative; only an estimate may be
    // widened by the locally observed window.
    if(usage.contextState!=='reported'&&dbTokens?.contextWindow!==null&&dbTokens?.contextWindow!==undefined&&(usage.contextWindow===null||dbTokens.contextWindow>usage.contextWindow)){
      return {available:true,...usage,contextWindow:dbTokens.contextWindow,contextState:'estimated'};
    }
    return {available:true,...usage};
  }
  if(dbTokens){
    return {available:true,inputTokens:dbTokens.context??0,outputTokens:dbTokens.output,thinkingTokens:dbTokens.reasoning,steps:0,...dbTokens};
  }
  return {available:false};
});
app.get('/api/threads/:threadId/auto-continue',async (request,reply)=>{
  if(replyDirectReadPermit(request,reply))return;
  const {threadId}=request.params as {threadId:string};
  const until=autoContinueEnabled(threadId);
  if(!until)return {enabled:false,until:0};
  return {enabled:true,until};
});
app.post('/api/threads/:threadId/auto-continue',async request=>{
  const {threadId}=request.params as {threadId:string};
  const body=z.object({enabled:z.boolean(),minutes:z.number().int().min(1).max(720).optional()}).parse(request.body??{});
  const token={};
  autoContinueTokens.set(threadId,token);
  try{
    if(body.enabled){
      const until=Date.now()+(body.minutes??60)*60000;
      try{await store.setAutoContinue(threadId,until);}
      catch(error){try{await reconcileAutoContinue(threadId,token);}catch{}throw error;}
      if(autoContinueTokens.get(threadId)===token){
        autoContinueUntils.set(threadId,{until,external:!store.visibleThread(threadId)});
        autoContinueState.retryAfter.delete(threadId);
      }
      return {enabled:true,until};
    }
    // Invalidate locally first: from the moment the close request arrives, no
    // in-flight tick may send, even before the delete is durable. A failed
    // write stays locally disabled and surfaces its 503 below.
    autoContinueUntils.delete(threadId);
    autoContinueState.retryAfter.delete(threadId);
    await store.setAutoContinue(threadId,null);
    return {enabled:false,until:0};
  }finally{
    if(autoContinueTokens.get(threadId)===token)autoContinueTokens.delete(threadId);
  }
});
const localTerminal = new LocalTerminal(config, hub);
app.addHook('onClose',async()=>localTerminal.close());
codex.on("exit", (code) => {
  hub.publish({ type: "codex.status", status: "stopped", detail: `app-server exited: ${code ?? "unknown"}` });
});
codex.on("processError", (error) => {
  hub.publish({ type: "codex.status", status: "error", detail: error instanceof Error ? error.message : String(error) });
});
codex.on("autorestart", (event) => {
  const detail = readEventDetail(event, "app-server 将自动重启");
  hub.publish({ type: "codex.status", status: "stopped", detail });
});
codex.on("autorestarted", (event) => {
  const detail = readEventDetail(event, "app-server 已自动重启");
  hub.publish({ type: "codex.status", status: "running", detail });
});

await app.register(cors, { origin: false });

app.setErrorHandler((error, _request, reply) => {
  if(error instanceof OutputDirectoryError)return reply.code(409).send({error:error.message,kind:'directory'});
  if (error instanceof z.ZodError) {
    return reply.code(400).send({ error: "bad_request", issues: error.issues });
  }
  // Errors that already carry an HTTP status (Fastify framework errors, body
  // limits, route-thrown 4xx/5xx) keep it; plain business errors stay 400 for
  // existing clients. Anything unmapped that reaches the handler is logged
  // with its stack before the generic 500 answer.
  const rawStatus = (error as {statusCode?:unknown;status?:unknown}).statusCode ?? (error as {status?:unknown}).status;
  const status = Number(rawStatus);
  if (Number.isFinite(status) && status >= 400 && status <= 599 && error instanceof Error && error.message) {
    if (status >= 500) _request.log.error(error);
    return reply.code(status).send({ error: error.message });
  }
  // A statusCode that is present but unusable (string codes, 3xx, out of
  // range) would otherwise vanish into the generic 400 without any trace.
  if (rawStatus !== undefined) _request.log.error(error);
  if (error instanceof Error && error.message) {
    return reply.code(400).send({ error: error.message });
  }
  _request.log.error(error);
  return reply.code(500).send({ error: "internal_server_error" });
});

const authManager=new GatewayAuthManager(()=>config.token,store,rustGateway);
registerShellRoutes(app,{
  config,store,hub,authManager,rustGateway,consoleManagementPublicPaths,
  historyWorkerStatus,eventLoopStatus,
});

const sidebarDeltas=new SidebarDeltaCache();
let sidebarViewRevision=0;
const unsubscribeSidebarRevision=hub.subscribe(event=>{
  if((event.type==='turn.started'||event.type==='model.changed')&&threadAgent(event.threadId)==='codex')void desktopThreadSettings(event.threadId);
  if(event.type.startsWith('thread.')||event.type.startsWith('turn.')||event.type==='goal.completed')sidebarViewRevision++;
},{skipDeltas:true});
app.addHook('onClose',async()=>unsubscribeSidebarRevision());
const sidebarStatuses=new SidebarStatusCache();
const sidebarState={deltas:sidebarDeltas,statuses:sidebarStatuses,revision:()=>sidebarViewRevision};
registerSidebarRoutes(app,{config,store,sidebar:sidebarState});

registerPreviewProxy(app, config);
const uploadStorage=new UploadStorage(store,async()=>{
  if(preparingClientSubmissions||sessions.receipts.hasProcessing())return '消息正在提交，完成后再清理';
  const threads=await listThreadsWithCodexHistory(store.threads,false,store.threads.filter(thread=>sessions.ownsThread(thread.id)).map(thread=>thread.id));
  for(const thread of threads.filter(thread=>!thread.readOnly&&(thread.status==='running'||sessions.ownsThread(thread.id))))
    if(await currentThreadStatus(thread.id,store.recentEventsForThread(thread.id))==='running')return '电脑有任务正在运行，结束后再清理附件';
  return preparingClientSubmissions||sessions.receipts.hasProcessing()?'消息正在提交，完成后再清理':'';
});
const watchers=new HarnessWatchers({
  config,store,hub,
  owns:id=>sessions.agents.owns(id),
  log:app.log,
});
app.addHook('onClose',async()=>watchers.close());
// Daily scheduling belongs to the console supervisor; this authenticated route
// forces a fresh native read and shares its durable completion with that scheduler.
app.post('/api/zcode/desktop/refresh',async()=>({ok:true,...await refreshZcodeDesktop({force:true})}));
uploadStorage.register(app);
registerImageUploads(app,uploadStorage);
registerFileUploads(app,uploadStorage);
registerLocalConsole(app);
registerConsoleManagement(app);
registerMobileMaintenance(app);
registerMobileStatistics(app,undefined,async(threadId,request)=>{
  if(isCloudThread(threadId)||isCloudSnapshot(threadId)||store.isThreadHidden(threadId))throw Error('此会话的本机请求记录不可用');
  const agent=threadAgent(threadId);
  if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed(agent))throw Error('此助手的公网访问已关闭');
  const meta=store.readAgentMeta(threadId);
  const nativeSessionId=threadId.startsWith('claude-desktop-')?(await claudeDesktopSessions.find(threadId))?.cliSessionId??meta?.session:
    meta?.session??(agent==='codex'?undefined:threadId.slice(agent.length+1));
  return {source:agent==='antigravity'?'agy':agent==='acp'||agent==='commandcode'?'router':agent,
    nativeSessionId:typeof nativeSessionId==='string'&&nativeSessionId.length<=300?nativeSessionId:undefined};
});
registerMobileAssistant(app);
registerThreadFast(app,codex,async id=>{
  assertControllableThread(id);
  if(threadAgent(id)!=='codex')throw Error('当前助手不支持 Fast');
  await assertProjectAccess(undefined,id);
});

app.get("/api/config/project-roots", async (request,reply) => {
  if (permitProjectRoots(request,reply,config)) return;
  return {roots:await listProjectRootsWithStatus(config)};
});

app.post("/api/config/project-roots", async (request, reply) => {
  if (!await requireAdmin(request, reply, { message: "需要管理员权限才能修改项目根目录" })) return;
  const body = addProjectSchema.parse(request.body);
  try {
    const root = await addProjectRoot(config, body.path);
    hub.publish({ type: "projects.changed" });
    return {
      root,
      roots: await listProjectRootsWithStatus(config),
    };
  } catch (error) {
    if (isSanitizableSystemError(error)) return reply.code(400).send({ error: "项目目录不存在或无法访问" });
    throw error;
  }
});

app.delete("/api/config/project-roots", async (request, reply) => {
  if (!await requireAdmin(request, reply, { message: "需要管理员权限才能修改项目根目录" })) return;
  const query = projectRootQuerySchema.parse(request.query);
  try {
    const root = await removeProjectRoot(config, query.path);
    hub.publish({ type: "projects.changed" });
    return {
      root,
      roots: await listProjectRootsWithStatus(config),
    };
  } catch (error) {
    if (isSanitizableSystemError(error)) return reply.code(400).send({ error: "项目根目录不存在或无法访问" });
    throw error;
  }
});

app.get("/api/config/https", async () => ({
  https: await readHttpsConfig(config),
}));

app.put("/api/config/https", async (request, reply) => {
  if (!await requireAdmin(request, reply, { message: "需要管理员权限才能修改 HTTPS 配置" })) return;
  const body = z.object({
    enabled: z.boolean().optional(),
    generateSelfSigned: z.boolean().optional(),
    certPath: z.string().optional(),
    keyPath: z.string().optional(),
  }).parse(request.body ?? {});
  try {
    return { https: await updateHttpsConfig(config, body) };
  } catch (error) {
    if (isSanitizableSystemError(error)) return reply.code(400).send({ error: "HTTPS 证书或密钥文件读写失败" });
    throw error;
  }
});

const cloudSnapshots=new CloudSnapshots();
const cloudThreads=new CloudThreads();
app.addHook('onClose',async()=>cloudThreads.close());
app.addHook('preHandler',async(request,reply)=>{
  const match=/^\/api\/threads\/([^/?]+)/.exec(request.url);
  if(match&&request.method!=='GET'&&isCloudThread(decodeURIComponent(match[1])))return reply.code(403).send({error:'云端会话仅供查看，请在桌面操作。',code:'read_only_cloud'});
  if(match&&request.method!=='GET'&&isCloudSnapshot(decodeURIComponent(match[1])))return reply.code(403).send({error:'云端快照仅供查看，不能操作云端任务。',code:'read_only_snapshot'});
});
app.get('/api/cloud-snapshots',async()=>({threads:await cloudSnapshots.list()}));
app.get('/api/cloud/avatar/:threadId',async(request,reply)=>{
  try{const {threadId}=request.params as {threadId:string};const image=await cloudSourceAvatar(threadId);return reply.type(image.type).header('Cache-Control','private, max-age=300').send(image.body);}
  catch{return reply.code(404).send({error:'头像暂不可用'});}
});
app.post('/api/cloud-snapshots/import',async request=>({imported:await cloudSnapshots.import(request.body),threads:await cloudSnapshots.list()}));
app.get('/api/local-tasks',async(request,reply)=>{
  if(await sessions.receipts.readyForDirectRead()&&replyDirectReadPermit(request,reply))return;
  return {requests:await sessions.receipts.list()};
});
app.get('/api/local-tasks/:requestId',async(request,reply)=>{
  const {requestId}=request.params as {requestId:string};
  if(await sessions.receipts.readyForDirectRead()&&replyDirectReadPermit(request,reply))return;
  const receipt=await sessions.receipts.get(requestId);
  return receipt?{request:receipt}:reply.code(404).send({error:'未找到此请求的提交记录。'});
});
const assistantTransports:Record<string,'app-server'|'acp'|'unavailable'>={codex:'app-server',zcode:'app-server',grok:'acp',deepseek:'acp',hermes:'acp',opencode:'acp',claude:'acp',antigravity:'acp',pi:'acp',commandcode:'acp',acp:'acp'};
function assertAssistantLocal(request:{headers:Record<string,unknown>}){
  if(isPublicProxyRequest(request.headers))throw Error('个人助理执行接口仅支持本地连接');
}
function assertCrossHarnessLocal(request:{headers:Record<string,unknown>;raw:{socket:{remoteAddress?:string}}}){
  assertAssistantLocal(request);
  if(request.headers['x-forwarded-for']||request.headers.forwarded||hasPublicProxyMarker(request.headers))throw Error('跨 Harness 子任务仅允许本机 MCP 调用');
  const address=(request.raw.socket.remoteAddress||'').split('%')[0]!.toLowerCase().replace(/^::ffff:/,'');
  if(address!=='::1'&&!address.startsWith('127.'))throw Error('跨 Harness 子任务仅允许本机 MCP 调用');
}
registerGeminiWebAdvisor(app,{
  directory:path.join(appHome(),'integrations','gemini-web-bot'),
  assertLocal:assertCrossHarnessLocal,
  assertParent:managedThread,
  notify:async(threadId,job)=>{
    const title=job.state==='completed'?'Gemini 网页参谋已完成':job.state==='uncertain'?'Gemini 网页参谋发送或结果待确认':'Gemini 网页参谋执行失败';
    const text=[title,`任务 ID：${job.taskId}`,'用 cross_harness_gemini_status 读取当前状态和结果。'].join('\n');
    await followups.add({id:`gemini-web-${job.taskId}`,threadId,text,images:[],files:[],sourcePublic:false,internal:'subagent-result'});
  },
});
function assertAssistantTransport(agent:string){
  if(!assistantTransports[agent]||assistantTransports[agent]==='unavailable')throw Error('该助手尚未配置 ACP 适配器，个人助理不会回退到 CLI 文本协议');
}
const assistantCatalog=new AssistantModelCatalog({
  codex:async refresh=>(await readModelCatalog(codex,refresh)).models,
  external:async refresh=>({models:await sessions.agents.models(refresh),backends:await sessions.agents.backends()}),
  preview:()=>sessions.agents.pickerCatalog(false,false,{budgetMs:200}),
  dispatchPreview:agent=>hostedAgents.dispatchPreview(agent),
  claude:refresh=>sessions.agents.officialModels('claude',refresh),
  antigravity:refresh=>sessions.agents.officialModels('antigravity',refresh),
},{piPoolStatus:()=>hostedAgents.delegatedPiPool()});
const assistantModelCatalog=(refresh=false)=>assistantCatalog.read(refresh);
const subagentRoles=new SubagentRoles();
app.get('/api/cross-harness/roles',async request=>{assertCrossHarnessLocal(request);return {roles:await subagentRoles.list()};});
app.put('/api/cross-harness/roles',async request=>{assertCrossHarnessLocal(request);return {roles:await subagentRoles.save(request.body)};});
app.get('/api/assistant-models',async request=>{assertAssistantLocal(request);return assistantModelCatalog((request.query as any).refresh==='1');});
// Pi provider/model management. The file this writes holds endpoint
// configuration and credential references for every Pi conversation, so it is
// local-only: the public proxy must never reach it.
const piProviders=piProviderStore();
app.get('/api/pi/providers',async request=>{assertCrossHarnessLocal(request);return {providers:await piProviders.list()};});
app.put('/api/pi/providers/:providerId',async request=>{
  assertCrossHarnessLocal(request);
  const {providerId}=z.object({providerId:z.string().min(1).max(64)}).parse(request.params);
  const body=z.object({
    name:z.string().max(120).optional(),
    baseUrl:z.string().min(1).max(2000),
    api:z.string().min(1).max(80),
    apiKey:z.string().max(4000).optional(),
    compat:z.record(z.string(),z.unknown()).optional(),
    models:z.array(z.object({
      id:z.string().min(1).max(160),
      name:z.string().max(200).optional(),
      contextWindow:z.number().optional(),
      maxTokens:z.number().optional(),
      reasoning:z.boolean().optional(),
      input:z.array(z.enum(['text','image'])).optional(),
      thinkingLevelMap:z.record(z.string(),z.union([z.string(),z.null()])).optional(),
    })).min(1).max(500),
  }).parse(request.body??{});
  return {providers:await piProviders.save(providerId,body)};
});
app.delete('/api/pi/providers/:providerId',async request=>{
  assertCrossHarnessLocal(request);
  const {providerId}=z.object({providerId:z.string().min(1).max(64)}).parse(request.params);
  return {providers:await piProviders.remove(providerId)};
});
// Dot's OpenAI account, next to the provider routes because both manage the
// same Pi models.json/auth.json pair. Sign in with ChatGPT is OpenAI's public
// client flow for open-source, locally hosted apps: these routes start it and
// report its real state, and the consent step stays in the user's browser.
// Local-only for the same reason as the providers above: the answer decides
// which ChatGPT plan this machine spends, and the provider write it can trigger
// changes every Pi conversation's model list.
registerPiOpenAIAccountRoutes(app,{assertLocal:assertCrossHarnessLocal});
async function crossHarnessModelCatalog(refresh:boolean,dispatch=false,selection?:{waitFor:string[];reload:string[];models?:string[]}){
  const catalog=selection?await assistantCatalog.resolveSelection(selection.waitFor,selection.reload,selection.models):await assistantCatalog.read(refresh,dispatch);
  return {...catalog,models:[...catalog.models.filter(model=>model.harness!=='antigravity'),...catalog.nativeAgyModels]};
}
// WorkflowStudio has its own directory: it may select the native AGY CLI or a
// live native ACP model, but those ACP ids must never leak into the cross-harness
// subagent catalog or a native CLI subagent launch.
async function workflowModelCatalog(refresh:boolean){
  const [catalog,official]=await Promise.all([
    crossHarnessModelCatalog(refresh),
    sessions.agents.officialModels('antigravity',refresh).catch(error=>({models:[],available:false,reason:String((error as Error).message)})),
  ]);
  return withWorkflowAgyAcp(catalog,official);
}
app.get('/api/workflow-models',async request=>{
  assertCrossHarnessLocal(request);
  return workflowModelCatalog((request.query as any).refresh==='1');
});
const selectedModel=z.string().min(1).max(512);
app.get('/api/cross-harness/models',async request=>{
  assertCrossHarnessLocal(request);
  const query=z.object({refresh:z.string().optional(),waitFor:z.string().max(64).optional(),reload:z.string().max(64).optional(),
    select:z.union([selectedModel,z.array(selectedModel).min(1).max(16)]).optional()}).parse(request.query);
  const models=typeof query.select==='string'?[query.select]:query.select;
  const catalog=await crossHarnessModelCatalog(query.refresh==='1',true,query.waitFor||query.reload||models?
    {waitFor:query.waitFor?.split(',')??[],reload:query.reload?.split(',')??[],models}:undefined);
  if(!models)return catalog;
  return {pendingSources:catalog.pendingSources,models:catalog.models.map(({model,harness,available,supportedReasoningEfforts,dispatch})=>
    ({model,harness,available,supportedReasoningEfforts,dispatch:{available:dispatch.available,reason:dispatch.reason,scope:dispatch.scope}}))};
});
app.get('/api/gemini-mcp/workspaces', async request => {
  assertCrossHarnessLocal(request);
  const { geminiWorkspaceManagement } = await import('./services/geminiSubagentMcp.js');
  return geminiWorkspaceManagement(geminiMcpConfig, await listProjects(config));
});
app.post('/api/gemini-mcp/workspaces/add', async request => {
  assertCrossHarnessLocal(request);
  const { addGeminiWorkspace } = await import('./services/geminiSubagentMcp.js');
  return addGeminiWorkspace(geminiMcpConfig, await listProjects(config), request.body);
});
app.get('/api/subagents/models',async request=>{
  assertAssistantLocal(request);
  return crossHarnessModelCatalog((request.query as any).refresh==='1');
});
app.get('/api/assistant-tasks/:requestId',async(request,reply)=>{
  assertAssistantLocal(request);
  const {requestId}=z.object({requestId:z.string().min(1).max(160)}).parse(request.params);
  if(await sessions.receipts.readyForDirectRead()&&replyDirectReadPermit(request,reply))return;
  const receipt=await sessions.receipts.get(requestId);
  return receipt?{request:receipt}:reply.code(404).send({error:'未找到此请求的提交记录。'});
});
async function submitAssistantTask(raw:unknown,options:SubagentPolicy|SubmitOptions={}){
  const opts:SubmitOptions=options&&'version' in options?{subagentPolicy:options as SubagentPolicy}:options as SubmitOptions;
  const subagentPolicy=opts.subagentPolicy;
  const command=z.object({requestId:z.string().min(1).max(160),threadId:z.string().min(1).optional(),projectPath:z.string().optional(),text:z.string().min(1).max(200000),model:z.string().optional(),effort:z.string().optional(),execution:z.enum(['direct','native-schedule']).optional(),mode:z.enum(['plan','default']).optional()}).strict().parse(raw);
  if(command.execution==='native-schedule'&&(!subagentPolicy||!command.model?.startsWith('zcode::')))throw Error('原生定时通道只允许显式 ZCode 子任务调用');
  const identity={...command,type:command.threadId?'turn.start':'thread.start'} as ClientCommand;
  assertControllableThread(command.threadId||'');
  const normalizeProject=(value:string)=>process.platform==='win32'?canonicalProjectPath(value).toLowerCase():canonicalProjectPath(value);
  const verifyHiddenWorkflowCoordinator=()=>{
    if(!opts.workflowCoordinator||opts.workflowPeer)throw new Error('工作流步骤与规划会话不能混合使用');
    if(!command.threadId)throw new Error('缺少要续接的规划会话');
    if(!command.projectPath)throw new Error('工作流规划续接需要提供原项目目录');
    const verified=crossHarnessTasks!.verifyWorkflowCoordinator({
      workflowId:opts.workflowCoordinator.workflowId,
      threadId:command.threadId,
      projectPath:command.projectPath,
    });
    const stored=store.findStoredThread(command.threadId);
    if(!stored||stored.readOnly||stored.source==='cloudCodex'||stored.closureKind||stored.ephemeral){
      throw new Error('本地会话不存在或不支持此操作');
    }
    if(!stored.projectPath||normalizeProject(command.projectPath)!==normalizeProject(stored.projectPath)){
      throw new Error('工作流规划项目目录不匹配');
    }
    const meta=store.readAgentMeta(command.threadId) as {workflowPeer?:unknown;subagentPolicy?:unknown}|undefined;
    if(meta?.workflowPeer||meta?.subagentPolicy){
      throw new Error('工作流步骤或子代理会话不能作为规划协调器');
    }
    return verified;
  };
  if(command.threadId){
    if(opts.allowHiddenWorkflowThread===true&&opts.workflowPeer){
      const thread=store.findStoredThread(command.threadId);
      if(!thread||thread.readOnly||thread.source==='cloudCodex'||thread.closureKind||thread.ephemeral)throw new Error('本地会话不存在或不支持此操作');
      const meta=store.readAgentMeta(command.threadId) as {workflowCoordinator?:unknown}|undefined;
      if(meta?.workflowCoordinator)throw new Error('规划协调器会话不能作为工作流步骤');
      if(thread.projectPath){
        if(!command.projectPath||normalizeProject(command.projectPath)!==normalizeProject(thread.projectPath)){
          throw new Error('工作流步骤项目目录不匹配');
        }
      }
    }else if(opts.allowHiddenWorkflowThread===true&&opts.workflowCoordinator){
      verifyHiddenWorkflowCoordinator();
    }else{
      await managedThread(command.threadId);
    }
  }
  if(!command.model){
    const settings=command.threadId?(threadAgent(command.threadId)==='codex'?await desktopThreadSettings(command.threadId):await sessions.agents.settings(command.threadId)):null;
    command.model=settings?.model||(await assistantModelCatalog()).defaultModel||undefined;
  }
  if(!command.model)throw Error('当前目录没有可用的 Sol 模型，请先选择模型');
  const agent=modelAgent(command.model);
  assertAssistantTransport(agent);
  if(command.threadId&&threadAgent(command.threadId)!==agent)throw Error('已有任务不能切换助手，请创建新任务');
  // A workflow may explicitly choose the native AGY CLI or one of the live ACP
  // models exposed by /api/workflow-models. ACP is gated to that workflow entry:
  // cross-harness policy calls keep the native-CLI-only catalog and must never
  // import an ACP id into a CLI subagent launch.
  const workflowDispatch=opts.nativeAgy===true;
  const workflowAgyAcp=workflowDispatch&&agent==='antigravity'&&isAgyAcpModel(command.model);
  const nativeAgy=(Boolean(subagentPolicy)||workflowDispatch)&&agent==='antigravity'&&!workflowAgyAcp;
  if(workflowDispatch&&command.threadId&&agent==='antigravity'){
    const transport=store.readAgentMeta(command.threadId)?.transport;
    if(workflowAgyAcp&&transport!=='acp')throw Error('该工作流会话使用 Antigravity CLI，ACP 模型需要新建会话');
    if(!workflowAgyAcp&&transport==='acp')throw Error('该工作流会话使用 Antigravity ACP，请继续选择 ACP 模型');
  }
  const official=agent==='claude'||agent==='antigravity'&&!nativeAgy?await sessions.agents.officialModels(agent as 'claude'|'antigravity'):null;
  if(official&&!official.available)throw Error(official.reason);
  if(!official)await validateAgentModel(command.model,command.threadId);
  // Official ACP catalogs key models as `antigravity::<id>`; accept the existing
  // `antigravity::acp/<id>` dispatch id for compatibility and match it for
  // effort/defaults without rewriting the id the transport must receive.
  const catalogModel=official&&isAgyAcpModel(command.model)?agyCatalogModelId(command.model):command.model;
  const entry=(official?official.models:agent==='codex'?(await readModelCatalog(codex)).models:await sessions.agents.models()).find(model=>model.model===catalogModel);
  if(!entry)throw Error('此模型不在该助手当前可用目录中');
  // Generic ACP catalogs may omit levels for models outside the bounded bulk
  // probe. Their adapter validates the selected model's live options pre-prompt.
  const nativeEffortValidation=['deepseek','hermes','opencode','pi','commandcode','acp'].includes(agent);
  if(command.effort&&!nativeEffortValidation&&!entry.supportedReasoningEfforts.some(level=>level.reasoningEffort===command.effort))throw Error('此模型不支持所选思考等级');
  command.effort||=entry?.defaultReasoningEffort;
  // A workflow workspace is resolved by the gateway from a workflow id; it is
  // never a caller-supplied path. Because it lives outside the project list, it
  // replaces the project check only for that route and only for that directory.
  command.projectPath=opts.workflowWorkspace??await assertProjectAccess(command.projectPath,command.threadId);
  const permission=opts.permission??(subagentPolicy?(isScopedPolicy(subagentPolicy)?'ask':subagentPolicy.approval):agent!=='codex'?'ask' as const:undefined);
  const agentTransport=agent==='codex'||agent==='zcode'||nativeAgy?undefined:'acp' as const;
  if(opts.mode&&!command.mode)command.mode=opts.mode;
  if(opts.allowHiddenWorkflowThread===true&&opts.workflowPeer){
    const rechecked=command.threadId?crossHarnessTasks?.workflowPeerSubmitOptions(command,subagentPolicy):undefined;
    if(!rechecked||typeof rechecked!=='object'||!('workflowPeer' in rechecked)||!rechecked.workflowPeer
      ||rechecked.workflowPeer.runId!==opts.workflowPeer.runId||rechecked.workflowPeer.nodeId!==opts.workflowPeer.nodeId){
      throw Error('工作流步骤或运行已变更，不能继续派发');
    }
    const stored=command.threadId?store.findStoredThread(command.threadId):undefined;
    if(!stored||stored.readOnly||stored.source==='cloudCodex'||stored.closureKind||stored.ephemeral)throw new Error('本地会话不存在或不支持此操作');
  }else if(opts.allowHiddenWorkflowThread===true&&opts.workflowCoordinator&&command.threadId){
    const verified=verifyHiddenWorkflowCoordinator();
    if(verified.migrated){
      await crossHarnessTasks!.adoptLegacyWorkflowCoordinator({
        workflowId:verified.workflowId,
        threadId:verified.threadId,
        projectPath:verified.projectPath,
      });
    }
  }else if(opts.workflowCoordinator&&!command.threadId){
    await crossHarnessTasks!.intendWorkflowCoordinator({
      workflowId:opts.workflowCoordinator.workflowId,
      requestId:command.requestId,
      projectPath:command.projectPath,
    });
  }
  if(opts.hidden)hiddenWorkflowRequests.add(command.requestId);
  try{
    if(command.threadId)await sessions.handleClientCommand({type:'turn.start',...command,threadId:command.threadId,permission,agentTransport,subagentPolicy,...(opts.workflowPeer?{workflowPeer:opts.workflowPeer}:{}),...(opts.workflowCoordinator?{workflowCoordinator:opts.workflowCoordinator}:{})},false,false,identity);
    else{const {threadId,text,...fields}=command;await sessions.handleClientCommand({type:'thread.start',...fields,initialText:text,permission,agentTransport,subagentPolicy,...(opts.workflowPeer?{workflowPeer:opts.workflowPeer}:{}),...(opts.workflowCoordinator?{workflowCoordinator:opts.workflowCoordinator}:{})},false,false,identity);}
  }finally{
    if(opts.hidden)hiddenWorkflowRequests.delete(command.requestId);
  }
  const receipt=await sessions.receipts.get(command.requestId);
  if(opts.hidden&&receipt?.threadId)store.hideThread(receipt.threadId);
  return receipt;
}
// Local-only workflow dispatch. It deliberately accepts a permission/mode that
// the public assistant route does not expose: the caller is the local console
// starting an explicitly approved workflow, not a paired phone sending chat.
const workflowPermission=z.enum(['auto','full']);
app.post('/api/workflow-source/verify',async request=>{
  assertCrossHarnessLocal(request);
  const {threadId,projectPath}=z.object({threadId:z.string().min(1).max(200),projectPath:z.string().max(4096).optional()}).strict().parse(request.body);
  if(store.isThreadHidden(threadId)||store.sideParent(threadId))throw Error('请选择可见的主会话');
  const thread=await managedThread(threadId);
  if(thread.subagent)throw Error('来源会话没有可关联的项目');
  const requested=projectPath?.trim()||'';
  if(!requested){
    // A projectless workflow uses the source chat as an entry point only; it
    // never executes in that project. If the source has a project, that project
    // must already be authorized, but it is not adopted as the workflow cwd.
    if(thread.projectPath)await assertProjectAccess(thread.projectPath);
    return {ok:true,projectless:true};
  }
  if(!thread.projectPath)throw Error('来源会话没有可关联的项目');
  const project=await assertProjectAccess(requested);
  const relative=path.relative(project,canonicalProjectPath(thread.projectPath));
  if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('来源会话与工作流项目不一致');
  return {ok:true};
});
app.post('/api/workflow-source/changed',async request=>{
  assertCrossHarnessLocal(request);
  const {threadId}=z.object({threadId:z.string().min(1).max(200)}).strict().parse(request.body);
  hub.publish({type:'workflow.thread.changed',threadId},false);
  return {ok:true};
});
app.post('/api/workflow-tasks',async(request,reply)=>{
  assertCrossHarnessLocal(request);
  const body=z.object({requestId:z.string().min(1).max(160),threadId:z.string().min(1).max(256).optional(),projectPath:z.string().min(1).max(4096).optional(),text:z.string().min(1).max(200000),model:z.string().min(1).max(400),effort:z.string().min(1).max(40).optional(),permission:workflowPermission.default('auto'),mode:z.enum(['plan','default']).optional(),
    workflowId:z.string().min(1).max(256).optional(),
    // Internal workspace key for a projectless workflow. It is an id, never a
    // path: the gateway derives the directory under the projectless root.
    workspaceId:z.string().min(1).max(256).optional(),
    // The trusted local console names the run and node this step belongs to. They
    // scope the step's peer surface; they never carry an identity, and the gateway
    // still binds it from its own receipt below.
    runId:z.string().min(1).max(256).optional(),nodeId:z.string().min(1).max(256).optional(),nodeTitle:z.string().trim().min(1).max(120).optional()}).strict().parse(request.body??{});
  if(body.workflowId&&(body.runId||body.nodeId))throw Error('工作流步骤与规划会话不能混合使用');
  if(Boolean(body.runId)!==Boolean(body.nodeId))throw Error('工作流步骤需要同时提供运行与步骤编号');
  const agent=modelAgent(body.model);
  if(['pi','commandcode','acp'].includes(agent)&&body.permission!=='full')throw Error(`${agentNames[agent]} 需要完全访问权限`);
  const {permission,runId,nodeId,nodeTitle,workflowId,workspaceId,...command}=body;
  if(workspaceId&&!workflowId&&!runId)throw Error('工作流工作区需要工作流或运行编号');
  // The console names a workflow, not a directory. Resolving the id here is what
  // keeps a projectless dispatch inside that workflow's own workspace instead of
  // turning an arbitrary path (or another project) into an execution cwd.
  const workflowWorkspace=workspaceId?await resolveWorkflowWorkspace(workspaceId):undefined;
  if(workflowWorkspace){
    const normalizeWorkspace=(value:string)=>process.platform==='win32'?canonicalProjectPath(value).toLowerCase():canonicalProjectPath(value);
    if(command.projectPath&&normalizeWorkspace(command.projectPath)!==normalizeWorkspace(workflowWorkspace))throw Error('工作流工作区与项目目录不一致');
    command.projectPath=workflowWorkspace;
  }
  if(!command.threadId&&!command.projectPath)throw Error('新建工作流会话需要项目目录');
  if(workflowId&&command.threadId&&!command.projectPath)throw Error('工作流规划续接需要提供原项目目录');
  // The intent is written BEFORE the step is dispatched, because the peer surface
  // has to exist on the step's first turn: the session is bound from this record
  // when it starts, not afterwards. It carries no child identity, so this route
  // can never be used to name somebody else's session.
  const workflowPeer=runId&&nodeId?{runId,nodeId}:undefined;
  const workflowCoordinator=workflowId?{workflowId}:undefined;
  if(workflowPeer){
    await crossHarnessTasks!.intendWorkflowStep({runId:workflowPeer.runId,nodeId:workflowPeer.nodeId,requestId:command.requestId,
      projectPath:command.projectPath??'',model:command.model,effort:command.effort,permission,title:nodeTitle??nodeId});
  }
  const receipt=await submitAssistantTask(command,{nativeAgy:true,permission,hidden:true,...(workflowWorkspace?{workflowWorkspace}:{}),...(workflowPeer?{workflowPeer}:{}),...(workflowCoordinator?{workflowCoordinator,...(command.threadId?{allowHiddenWorkflowThread:true}:{})}:{})});
  return reply.code(202).send({request:receipt});
});
// A run's real peer traffic, for the workflow view only. The projection is scoped
// by the run the gateway bound, so two runs in one project cannot read each
// other, and nothing outside this run's steps is addressable.
app.get('/api/workflow-runs/:runId/peer-messages',async (request,reply)=>{
  assertCrossHarnessLocal(request);
  const {runId}=z.object({runId:z.string().min(1).max(256)}).parse(request.params);
  if(replyDirectReadPermit(request,reply))return;
  return {messages:await crossHarnessTasks!.workflowRunMessages(runId)};
});
// A finished or stopped step closes its peer address. Without this a late message
// could wake the session again after the run already ended.
app.post('/api/workflow-runs/:runId/nodes/:nodeId/release',async request=>{
  assertCrossHarnessLocal(request);
  const {runId,nodeId}=z.object({runId:z.string().min(1).max(256),nodeId:z.string().min(1).max(256)}).parse(request.params);
  return crossHarnessTasks!.releaseWorkflowNode(runId,nodeId);
});
// The run itself ended. Every step it owned stops being an address, and traffic
// still queued inside the run is settled now: a run cannot leave a message that
// might be delivered long after it stopped.
app.post('/api/workflow-runs/:runId/close',async request=>{
  assertCrossHarnessLocal(request);
  const {runId}=z.object({runId:z.string().min(1).max(256)}).parse(request.params);
  const {whenIdle}=z.object({whenIdle:z.boolean().optional()}).strict().parse(request.body??{});
  return crossHarnessTasks!.closeWorkflowRun(runId,{whenIdle});
});
// Explicit retry reactivation for the same runId. Only the trusted local
// console retry action calls this; ordinary submits and late receipts cannot
// unlock a closed run.
app.post('/api/workflow-runs/:runId/reopen',async request=>{
  assertCrossHarnessLocal(request);
  const {runId}=z.object({runId:z.string().min(1).max(256)}).parse(request.params);
  const body=z.object({
    retryId:z.string().min(1).max(160),
    keepNodeIds:z.array(z.string().min(1).max(256)).max(200).optional(),
    resetNodeIds:z.array(z.string().min(1).max(256)).max(200).optional(),
  }).strict().parse(request.body??{});
  return crossHarnessTasks!.reopenWorkflowRun(runId,body);
});
app.post('/api/assistant-tasks',async(request,reply)=>{
  assertAssistantLocal(request);
  return reply.code(202).send({request:await submitAssistantTask(request.body)});
});
app.post('/api/assistant-threads/:threadId/interrupt',async request=>{
  assertAssistantLocal(request);
  const {threadId}=z.object({threadId:z.string().min(1).max(256)}).parse(request.params);
  const {requestId}=z.object({requestId:z.string().min(1).max(160).optional()}).strict().parse(request.body??{});
  await managedThread(threadId);
  const agent=threadAgent(threadId);assertAssistantTransport(agent);
  await assertProjectAccess(undefined,threadId);
  if(agent==='codex')await interruptCodexThread(threadId,requestId);
  else await sessions.handleClientCommand({type:'turn.interrupt',threadId,requestId});
  return {ok:true,threadId,requestId};
});
// This layer is entered only by explicit requests; it does not subscribe to
// existing threads or start any harness during ordinary gateway operation.
// Approvals are persisted in the shared state database, so the gateway counts
// them directly even while the resolvers live in the agent-host process.
const crossHarnessPortExtras={
  parentQuestion:(threadId:string)=>{
    for(const row of store.approvals){
      if(row.threadId!==threadId||row.status!=='pending'||row.approvalType!=='question'||
         (row.method!=='agent/question'&&row.method!=='item/tool/requestUserInput'))continue;
      let questions;
      try{questions=JSON.parse(row.detail||'{}').questions;}catch{continue;}
      if(!Array.isArray(questions)||questions.length!==1)continue;
      const q=questions[0];
      if(q?.isSecret||q?.is_secret||!q?.id||typeof q.question!=='string'||!q.question.startsWith('[ask_parent] '))continue;
      if(row.method==='agent/question'&&q.id!=='q0')continue;
      return {id:row.id,question:q.question.slice(13,1613).trim()};
    }
  },
  pendingApprovals:(threadId:string)=>store.approvals.filter(approval=>approval.threadId===threadId&&approval.status==='pending').length};
async function recoverPiHistory(threadId:string,events:GatewayEvent[]){
  if(!threadId.startsWith('pi-')||sessions.ownsThread(threadId))return events;
  const latest=latestMobileThreadLifecycle(events,[]);
  if(latest?.type!=='turn.started')return events;
  const thread=store.refreshThreadProjection(threadId);
  const session=store.readAgentMeta(threadId)?.session;
  if(!thread||!session)return events;
  const {projectPath,status,updatedAt}=thread;
  const terminal=await readPiTerminalEvents(session,projectPath,latest,{status,updatedAt}).catch(()=>[]);
  if(!terminal.length||sessions.ownsThread(threadId)||store.refreshThreadProjection(threadId)?.updatedAt!==updatedAt)return events;
  const hasFinal=terminal.some(event=>event.type==='message.delta');
  const previous=hasFinal?events.filter(event=>!(event.type==='message.delta'&&event.turnId===latest.turnId&&event.phase==='final_answer')):events;
  return [...previous,...terminal];
}
const huddleWriteLeases=new WriteLeaseRegistry();
const huddleArtifacts=new ArtifactRegistry(path.join(appHome(),'collaboration-artifacts.sqlite'));
const huddleThreadCandidates=(scope:'running'|'recentIdle'|'all'):ThreadRecord[]=>{
  const owned=scope==='running'?sessions.ownedThreadIds():undefined;
  const ids=owned?new Set([...store.runningThreadIds(),...owned])
    :scope==='recentIdle'?new Set(agentBus.recentSuccessfulTurns(idleLivePresenceWindowMs).map(row=>row.sessionId)):undefined;
  if(!ids)return store.threads;
  const candidates:ThreadRecord[]=[],timestamps=new Set<string>();
  for(const id of ids){
    const thread=store.visibleThread(id);
    if(!thread)continue;
    // Equal timestamps keep sidebar insertion order. A transient can
    // also share an id with a persisted record; preserve both in order.
    if(timestamps.has(thread.updatedAt)||store.isEphemeral(id))return store.threads.filter(row=>ids.has(row.id));
    timestamps.add(thread.updatedAt);
    candidates.push(thread);
  }
  return candidates.sort((a,b)=>a.updatedAt>b.updatedAt?-1:a.updatedAt<b.updatedAt?1:0);
};
const livePeerSession=(thread:ThreadRecord|undefined)=>{
  if(!thread||store.isThreadHidden(thread.id)||!thread.projectPath||thread.closureKind||crossHarnessTasks?.linked(thread.id))return;
  const meta=store.readAgentMeta(thread.id) as {model?:string;workflowPeer?:{runId?:string;nodeId?:string}}|undefined;
  return {sessionId:thread.id,agent:threadAgent(thread.id),model:meta?.model||null,name:cleanTaskDisplayName(thread.title),projectPath:thread.projectPath,running:thread.status==='running'||sessions.ownsThread(thread.id),mailboxIdle:thread.status==='completed'||thread.status==='idle',workflowRunId:meta?.workflowPeer?.runId??null,workflowNodeId:meta?.workflowPeer?.nodeId??null,canSteer:Boolean(sessions.agents.owns(thread.id)),hidden:false,updatedAt:thread.updatedAt};
};
const sessionSpeedClient=new LocalConsoleClient();
const quotaService=new QuotaService(config,sessionSpeedClient);
// Share in-flight projections only. A queue promotion must not reuse a
// completed sample from an earlier dispatch.
let liveEcnuIds:Promise<string[]>|undefined;
async function readRunningEcnu(){
  for(let attempt=0;attempt<2;attempt++){
    const ids=store.runningThreadIds();
    const meta=await store.sidebarAgentMeta(ids);
    const current=store.runningThreadIds();
    if(current.length!==ids.length||current.some((id,i)=>id!==ids[i]))continue;
    return ids.filter(id=>{
      const row=meta.get(id);
      return isEcnuMax(row?.actualModel||(threadAgent(id)==='codex'?liveDesktopThread(id)?.model:null)||row?.model);
    });
  }
  throw Object.assign(Error('运行会话已变化，请重试派发'),{statusCode:503});
}
crossHarnessTasks=await CrossHarnessTasks.open(path.join(appHome(),'cross-harness.sqlite'),{
  piMaxSessions:()=>hostedAgents.delegatedPiLimit(),
  ecnuDispatchSample:()=>quotaService.ecnuDispatchSample(),
  autoDispatchCandidates:async agents=>{
    const pool=(await subagentRoles.list()).find(role=>role.id==='general_pool')?.pool;
    const catalogs=await Promise.all(agents.filter(agent=>harnessEnabled(config,agent)&&
      (!pool||pool.some(id=>modelAgent(id)===agent))).map(agent=>assistantCatalog.dispatchCatalogFor(agent)));
    return catalogs.flatMap(catalog=>(catalog?.models??[]).filter(row=>row.available&&row.dispatch.available&&
      generalModelFamily(row.model)&&(!pool||pool.includes(row.model)))
      .map(row=>({model:row.model,supportedEfforts:row.supportedReasoningEfforts.map(level=>level.reasoningEffort)})));
  },
  runningEcnu:()=>liveEcnuIds??=readRunningEcnu().finally(()=>{liveEcnuIds=undefined;}),
  childTokens:id=>{
    const meta=store.readAgentMeta(id);
    if(!meta?.tokens)return undefined;
    const normalized=threadAgent(id)==='antigravity'?normalizeAgyAcpLegacyTokens(meta,meta.tokens):meta.tokens;
    return normalized?.total;
  },
  childInputUsage:id=>{
    const agent=threadAgent(id),meta=store.readAgentMeta(id);
    if(!meta?.tokens||!['pi','claude','antigravity','opencode','commandcode','zcode'].includes(agent))return;
    const tokens=agent==='antigravity'?normalizeAgyAcpLegacyTokens(meta,meta.tokens):meta.tokens;
    const {input,cached}=tokens;
    if(!Number.isSafeInteger(input)||!Number.isSafeInteger(cached)||input<0||cached<0)return;
    const inclusive=agent==='pi'&&meta.tokensAccounting!=='cache-in-input'?input+cached:input;
    if(cached<=inclusive)return {input:inclusive,cached};
  },
  submit:({subagentPolicy,...command})=>submitAssistantTask(command,crossHarnessTasks!.workflowPeerSubmitOptions(command,subagentPolicy)),
  nativeState:async(task,round)=>{
    if(!task.childId)return undefined;
    const meta=store.readAgentMeta(task.childId) as {session?:string;tokens?:Record<string,number|null>;zcodeSchedule?:{automationId:string;requestId?:string;status?:string;label?:string}}|undefined;
    if(!meta?.zcodeSchedule||meta.zcodeSchedule.requestId!==round.requestId)return undefined;
    try{
      const automationId=meta.zcodeSchedule.automationId;
      let snapshot=readZcodeScheduledRun(automationId,meta.session);
      if(meta.zcodeSchedule.status!==snapshot.status){
        const tokens=meta.session?await readZcodeSessionTokensAsync(meta.session,meta.tokens):null;
        const latest=store.readAgentMeta(task.childId) as typeof meta;
        if(!latest?.zcodeSchedule||latest.session!==meta.session||latest.zcodeSchedule.requestId!==round.requestId||latest.zcodeSchedule.automationId!==automationId)return undefined;
        if(latest.zcodeSchedule.status!==meta.zcodeSchedule.status)
          snapshot=readZcodeScheduledRun(automationId,latest.session);
        if(latest.zcodeSchedule.status!==snapshot.status){
          const tokensUnchanged=JSON.stringify(latest.tokens??null)===JSON.stringify(meta.tokens??null);
          store.writeAgentMeta(task.childId,{...latest,...(tokensUnchanged&&tokens?{tokens}:{}),zcodeSchedule:{...latest.zcodeSchedule,status:snapshot.status,label:snapshot.label}});
        }
      }
      const state=({completed:'completed',failed:'failed',cancelled:'interrupted',skipped:'interrupted'} as Record<string,string>)[snapshot.status]||'running';
      return {state,result:snapshot.result||'',error:snapshot.error};
    }catch{return {state:'unknown',result:'',error:'原生任务状态暂时不可读，未重复派发'};}
  },
  policy:async(parentId,project)=>{
    if(parentId.startsWith(geminiRemoteParentPrefix))return geminiWorkspacePolicy(project);
    const saved=store.readAgentMeta(parentId) as {permission?:'ask'|'auto'|'full';subagentPolicy?:SubagentPolicy}|undefined;
    if(saved?.subagentPolicy)return saved.subagentPolicy;
    if(threadAgent(parentId)==='codex'){
      const native=await readNativeParentPolicy(await desktopThreadRollout(parentId),project);
      if(native)return native;
    }
    return {...defaultDelegationPolicy(),...(saved?.permission?{approval:saved.permission,source:'parent-session'}:{})};
  },
  receipt:requestId=>sessions.receipts.get(requestId),
  requestThread:requestId=>store.findThreadForRequest(requestId),
  events:async (threadId,window)=>threadAgent(threadId)==='codex'
    ?readCodexThreadEvents(threadId)
    :recoverPiHistory(threadId,await store.readThreadEvents(threadId,false,undefined,window)),
  running:threadId=>sessions.ownsThread(threadId),
  ownedThreadIds:()=>sessions.ownedThreadIds(),
  onRecoveredInterruption:(threadId,checkedAt)=>{
    void store.reconcileInterruptedThread(threadId,checkedAt).then(changed=>{
      if(changed)hub.publish({type:'thread.read-state.changed',threadId},false);
    }).catch(err=>app.log.warn({threadId,err},'Failed to reconcile interrupted subagent thread'));
  },
  // Live peer guidance into a workflow step that is already mid-turn. Only a
  // gateway-owned native session can take it: a desktop-owned turn would be
  // steered through the desktop's preempting path, which a peer message must
  // never use. The session layer reports 'guide' only when the text really
  // merged into the running turn; 'queue' stays a native queue admission.
  steer:async(threadId,text,requestId,expectedTurnId)=>{
    if(expectedTurnId){
      if(!sessions.ownsThread(threadId))throw Error('子任务当前轮次已结束');
      if(threadAgent(threadId)==='codex')return sessions.steer(threadId,text,[],[],expectedTurnId,requestId,undefined,undefined,undefined,true);
      const task=crossHarnessTasks?.linked(threadId);
      const response=await sessions.agents.steer(threadId,text,[],[],requestId,undefined,task?.model,task?.effort??undefined,{noPreempt:true,expectedTurnId});
      if(!response)throw Error('该通道未确认子任务引导');
      return response;
    }
    if(!sessions.agents.owns(threadId))throw Error('目标会话不由网关执行，peer 消息仍保留在队列中');
    const task=crossHarnessTasks?.linked(threadId);
    const {delivery}=await sessions.steer(threadId,text,[],[],undefined,requestId,undefined,task?.model,task?.effort??undefined,true);
    return {delivery};
  },
  // Trusted registry for ordinary-session peer messaging, built from this
  // gateway's own thread store so a thread id a caller merely names can
  // never become a sender or recipient. Resolution alone is not proof:
  // every live sender must still present its bound session proof (minted
  // host-side into peerProofStore; see peerProofRequired), whether it is
  // gateway-hosted or a desktop/main session. `running` is the store's own
  // status or an owned active turn; `canSteer` mirrors the steer entry's
  // ownership check above (desktop sessions: false).
  liveSessions:scope=>huddleThreadCandidates(scope).flatMap(thread=>{
    if(scope==='running'&&thread.status!=='running'&&!sessions.ownsThread(thread.id))return [];
    const session=livePeerSession(thread);
    return session?[session]:[];
  }),
  liveSession:id=>livePeerSession(store.visibleThread(id)),
  workflowInputPending:id=>followups.list(id).some(entry=>entry.status==='queued'||entry.status==='sending'),
  peerMailArrived:id=>{huddleDelivery.arrived(id);},
  connected:threadId=>threadAgent(threadId)==='codex'?codex.connectionState().initialized:hostedAgents.connected(threadId),
  // Discovery and mailbox admission share the visible main-session check.
  idleMainSessions:projectPath=>huddleIdleMainSessions(projectPath,true),
  idleMainAdmitted:(threadId,projectPath)=>huddleIdleMainCandidate(store.visibleThread(threadId),projectPath)!==undefined,
  grantedIdleMain:id=>huddleConfirmedIdle(store.visibleThread(id)),
  seatPolicy:(agentId,projectPath)=>agentBus.resolveEffectiveSeatPolicy(agentId,projectPath),
  directMainAllowed:id=>{
    const thread=store.visibleThread(id);
    if(!thread?.projectPath||thread.readOnly||thread.ephemeral||thread.closureKind||thread.subagent||
      store.sideParent(id)||store.isThreadHidden(id)||crossHarnessTasks?.linked(id)||thread.source==='cloudCodex'||thread.source==='cloudSnapshot')return false;
    // Local parents also persist a delegation policy. Actual children are
    // identified by their task link or native subagent metadata, not this field.
    const meta=store.readAgentMeta(id) as {workflowPeer?:unknown;workflowCoordinator?:unknown;subagentPolicy?:SubagentPolicy}|undefined;
    if(meta?.workflowPeer||meta?.workflowCoordinator||meta?.subagentPolicy?.geminiWorkspace)return false;
    // Cross-project direct chat is an ordinary peer scope for any hosted,
    // non-subagent main session; the project path is not an admission gate.
    // Messages still grant no execution permission and every send rechecks
    // the live session bindings and explicit revocation state.
    return true;
  },
  activity:async threadId=>{
    if(threadAgent(threadId)!=='codex')return !hostedAgents.connected(threadId)?'unknown':sessions.ownsThread(threadId)?'running':'idle';
    if(!codex.connectionState().initialized)return 'unknown';
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const result=await Promise.race([codex.request('thread/read',{threadId,includeTurns:false}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('子任务状态读取超时')),1500);})]) as {thread?:{status?:{type?:string}}};
      const status=result?.thread?.status?.type;
      return status==='active'?'running':['idle','notLoaded','systemError'].includes(status||'')?'idle':'unknown';
    }catch{return 'unknown';}finally{clearTimeout(timer);}
  },
  allowsUnattributedStart:threadId=>threadAgent(threadId)==='codex',
  interrupt:async(threadId,turnId)=>{
    if(threadAgent(threadId)!=='codex')return hostedAgents.interruptExpected(threadId,turnId);
    if(sessions.isCapacityRetryPending(threadId))throw Error('子任务正在重试，请先等待轮次确认');
    await codex.request('turn/interrupt',{threadId,turnId});
  },
  relate:(parentId,childId,model)=>store.sessionUsage?.relate(childId,parentId,model,threadAgent(childId)),
  // Sync the task display name to the real child session: Codex native
  // thread name via thread/name/set (same call the thread PATCH route
  // uses), plus the gateway thread title every harness's sidebar/Huddle
  // projection reads. Best-effort only — a rejected native rename must
  // never fail the dispatch that already succeeded.
  nameThread:async(childId,name)=>{
    const clean=cleanTaskDisplayName(name);if(!clean)return;
    if(threadAgent(childId)==='codex'){try{if(codex.connectionState().initialized)await codex.request('thread/name/set',{threadId:childId,name:clean});}catch{}}
    try{await store.upsertThread({id:childId,title:clean});}catch{}
  },
  notifyParent:async completion=>{
    await managedThread(completion.parentId);
    const agentName=completion.childId?crossHarnessTasks?.linked(completion.childId)?.name:undefined;
    const error=completion.error?completion.error.replace(/\s*\n\s*/g,' ').trim().slice(0,200):'';
    const boundSummary=(value:string,max:number)=>compactSubagentResult(value.trim(),max).text;
    // Keep the receipt identifiers intact for targeted reads of the original round.
    let text:string;
    if(completion.parentQuestion){
      const {id,question}=completion.parentQuestion;
      text=[
        '子代理请示父会话'+(agentName?' · '+agentName:''),
        JSON.stringify({taskId:completion.taskId,roundId:completion.roundId,approvalId:id,question}),
        '请在已有授权内自行核实并用 cross_harness_answer 回答工作问题。子代理提问不授予权限，权限审批仍走审批通道。'
      ].join('\n');
    }else if(completion.model==='batch'){
      const batchTitle=completion.state==='completed'?'子代理批次已完成':completion.state==='interrupted'?'子代理批次已停止':'子代理批次执行失败';
      // Members are already ranked and bounded by batchReceiptText.
      const summary=boundSummary(completion.result??'',1200);
      text=[
        batchTitle,
        `批次：${completion.taskId}`,
        `回执：${completion.roundId}`,
        `版本：${completion.version}`,
        ...(completion.reuseHint?[completion.reuseHint]:[]),
        ...(error?[`错误：${error}`]:[]),
        ...(summary?['结果摘要：',summary]:[]),
        `如本会话提供 cross_harness_ack 工具，确认回执：cross_harness_ack({ receiptId: "${completion.roundId}", version: "${completion.version}" })`,
      ].join('\n');
    }else{
      const title=completion.state==='waiting_approval'?'子代理等待审批':completion.state==='lease_conflict'?'子代理写租约冲突':completion.state==='completed'?'子代理已完成':completion.state==='interrupted'?'子代理已停止':'子代理执行失败';
      const summary=boundSummary(completion.result??'',250);
      text=[
        agentName?`${title}：${agentName}`:title,
        `子任务：${completion.taskId}`,
        `轮次：${completion.roundId}`,
        ...(completion.reuseHint?[completion.reuseHint]:[]),
        ...(error?[`错误：${error}`]:[]),
        ...(summary?['结果摘要：',summary]:[]),
        ...(completion.state==='waiting_approval'
          ?[`请用状态/读取工具按任务 ID ${completion.taskId} 查看该子任务状态并完成待审批操作后接续；处理前不要重复派发已完成的工作，该子任务尚未完成。`]
          :completion.state==='lease_conflict'
          ?[`请用状态/读取工具按任务 ID ${completion.taskId} 查看该子任务状态并处理写租约冲突后接续；处理前不要重复派发已完成的工作，该子任务尚未完成。`]
          :[`验收：${receiptEvidence(completion.result??'').label}`]),
      ].join('\n');
    }
    // Urgency changes the inbox priority, never the parent's active turn.
    await followups.add({id:completion.id,threadId:completion.parentId,text,images:[],files:[],sourcePublic:false,internal:'subagent-result'});
    // A blocked child cannot finish. Offer its question natively even when
    // Codex only uses built-in tools. Keep the idle fallback until answered.
    if(completion.parentQuestion&&threadAgent(completion.parentId)==='codex'&&codex.connectionState().initialized){
      const {parentId,id}=completion;
      void huddleDelivery.offerParentQuestion(parentId,id,text).then(offered=>{
        if(offered)followups.markQuestionOffered(parentId,id);
      }).catch(err=>app.log.warn({err,threadId:parentId},'Parent question remains queued'));
    }
  },
  suppressNotification:(notificationId,threadId)=>followups.suppressInternal(notificationId,threadId),
  parentActive:threadId=>sessions.ownsThread(threadId)||store.visibleThread(threadId)?.status==='running',
  parentRetired:threadId=>store.parentRetired(threadId),
  // Live-only parent/target-visible notices (completion inbox arrivals and
  // mailbox peer messages): published to hub subscribers without
  // persisting a history bubble or starting/steering any turn.
  publishEvent:event=>hub.publish(event,false),
  externalMailChanged:()=>agentBus.invalidate(),
  // 统一层归属接线（子代理B）：审批待办计数，供 CrossHarnessTasks.inspect 报 waiting_approval。
  ...crossHarnessPortExtras,
  writeLeases:huddleWriteLeases,
  artifacts:huddleArtifacts,
  contextRoots:()=>config.projectRoots,
});
// Install the outcome recorder before recovering interrupted internal sends.
const followups=await FollowupQueue.open(store,sessions,async id=>{
  const events=store.recentEventsForThread(id);
  const status=await currentThreadStatus(id,events);
  // A desktop ZCode turn can run quietly for minutes without writing a session
  // row, which the native DB heuristic reads as idle — delivering then failed
  // with -32010 "A prompt is already running". The session's own runtime
  // projection is authoritative, so ask it before the queue hands text over.
  if(status!=='running'&&id.startsWith('zcode-')&&!sessions.agents.owns(id)&&await zcodeDesktopSteer.runtimeTurnActive(id))return 'running';
  return status;
},async entry=>{
  const projectPath=await assertProjectAccess(undefined,entry.threadId,true);
  await validateAgentModel(entry.model,entry.threadId,true);
  const text=entry.internal==='subagent-result'?resumedSubagentNotification(entry.text):entry.text;
  await sessions.handleClientCommand({type:'turn.start',threadId:entry.threadId,text,images:entry.images,files:entry.files,model:entry.model,effort:entry.effort,mode:entry.mode,fast:entry.fast,permission:entry.permission,requestId:entry.id,projectPath},entry.sourcePublic===true,true);
},{
  shouldDeliverInternal:entry=>entry.id.startsWith('gemini-web-')||!crossHarnessTasks||crossHarnessTasks.shouldDeliverNotification(entry.id,entry.text),
  onInternalOutcome:(entry,outcome,error)=>crossHarnessTasks?.recordDeliveryOutcome(entry.id,outcome,error,entry.text),
});
// Wake queued followups when a turn ends instead of leaving them to the
// queue's blocked-recheck backoff. Publishers clean up before publishing
// (Codex drops its active turn and thread row first, hosted agents drop
// ownership and project the thread row first, desktop watchers upsert the
// thread row first), and hub.publish appends the event before notifying
// listeners, so the wake rechecks against the terminal state. The queue
// still gates on dueAt/retryAfter and re-reads thread status, so duplicate
// or stale terminal events cannot start a second turn. Claude Desktop
// publishes no turn.completed; its terminal signal is thread.history.changed
// after the thread row update. Unsubscribe before followups.close() runs.
const unsubscribeFollowupWake=hub.subscribe(event=>{
  if(!(event.type==='turn.completed'||event.type==='thread.history.changed'&&event.threadId.startsWith('claude-desktop-')))return;
  const threadId=event.threadId;
  // Hold internal wakes synchronously, flush this parent's already-ready
  // receipts (due singles and terminal wakeOn-'all' batches alike) into
  // the queue, then wake: the coalescing window opens only after every
  // ready receipt has landed, so one idle transition yields one merged
  // turn instead of a single-task wake followed by the batch on the next
  // turn. User entries are never held, and a failed flush leaves the
  // durable receipts to the monitor/next idle transition.
  if(!followups.holdInternalWake(threadId))return;
  void (async()=>{
    try{await crossHarnessTasks?.flushReadyReceiptsForParent(threadId);}
    catch{/* durable receipts stay pending for the monitor */}
    finally{followups.wake(threadId);}
  })();
},{skipDeltas:true});
app.addHook('onClose',async()=>{unsubscribeFollowupWake();});
app.addHook('onClose',async()=>followups.close());
const huddleDelivery:HuddleDelivery=new HuddleDelivery(crossHarnessTasks,{
  pi:{
    matches:id=>threadAgent(id)==='pi',
    completed:id=>store.visibleThread(id)?.status==='completed',
    wake:(threadId,claim)=>sessions.agents.handle({type:'huddle.wake',threadId,claim}),
    history:async id=>{
      const session=store.readAgentMeta(id)?.session;
      return session?findPiSessionFile(session,store.visibleThread(id)?.projectPath):undefined;
    },
  },
  hosted:{
    matches:id=>{const a=threadAgent(id);return a!=='codex'&&a!=='pi';},
    completed:id=>{const s=store.visibleThread(id)?.status;return s==='completed'||s==='idle';},
    confirmIdle:async id=>threadAgent(id)!=='zcode'||await zcodeDesktopSteer.runtimeTurnState(id)==='idle',
    wake:(threadId,claim,text)=>sessions.agents.handle({type:'huddle.wake',threadId,claim,text}),
  },
  request:(method,params)=>codex.request(method,params),
  available:id=>{
    const agent=threadAgent(id);
    if(agent==='codex'){
      if(!codex.connectionState().initialized)return false;
    }else if(agent==='claude'&&id.startsWith('claude-desktop-')){
      // Desktop-owned Claude Code sessions need no gateway agent meta; they
      // are reachable only while the desktop holds no live peer process.
      const desktop=claudeDesktopSessions.peek(id);
      if(!desktop||!desktop.thread.projectPath||claudeDesktopSessions.hasLivePeer(id)||store.isThreadHidden(id)||crossHarnessTasks?.linked(id))return false;
      return !store.sideParent(id)&&desktop.thread.status!=='running';
    }else{
      const meta=store.readAgentMeta(id) as {session?:string;transport?:string;workflowPeer?:unknown;workflowCoordinator?:unknown;subagentPolicy?:unknown}|undefined;
      if(!meta?.session||meta.workflowPeer||meta.workflowCoordinator||meta.subagentPolicy||store.isThreadHidden(id)||store.sideParent(id))return false;
      if(agent==='antigravity'&&!['cli','acp'].includes(meta.transport||''))return false;
    }
    const thread=store.visibleThread(id);
    return Boolean(thread&&!thread.readOnly&&!thread.ephemeral&&!thread.closureKind&&!thread.subagent?.parentThreadId&&
      !crossHarnessTasks?.linked(id)&&thread.source!=='cloudCodex'&&thread.source!=='cloudSnapshot'&&
      !crossHarnessPortExtras.pendingApprovals(id));
  },
  busy:id=>sessions.ownsThread(id)||followups.list(id).some(entry=>entry.status==='queued'||entry.status==='sending')||(id.startsWith('claude-desktop-')&&(store.visibleThread(id)?.status==='running'||claudeDesktopSessions.hasLivePeer(id))),
  warn:(threadId,error)=>app.log.warn({threadId,err:error},'Huddle delivery deferred')
});
codex.on('ready',()=>{huddleDelivery.recover();});
codex.on('notification',({method,params})=>{
  if(!params?.threadId)return;
  if(method==='thread/tokenUsage/updated')huddleDelivery.codexProgress(params.threadId);
  else if(method==='item/started'||method==='item/completed'){
    if(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','collabAgentToolCall'].includes(params.item?.type))huddleDelivery.event(params.threadId,true);
  }else if(method==='turn/started'||method==='turn/completed'||method==='thread/goal/updated'||method==='thread/status/changed'){
    huddleDelivery.event(params.threadId,false,method==='turn/started');
    if(method==='turn/completed'){
      if(params.turn?.status==='completed')huddleDelivery.codexProgress(params.threadId,true);
      else huddleDelivery.cancelCodexReceipts(params.threadId);
      if(params.turn?.status==='completed')void huddleDelivery.beforeGoalResume(params.threadId,true);
    }
  }
});
app.addHook('onReady',async()=>huddleDelivery.recover());
app.addHook('onClose',async()=>huddleDelivery.close());
// 子代理B接线：给统一层审批事件附上 rootParentId/parentTaskId（agent-host 进程内由
// agentSessions 的共享库回退解析，无需网关侧注入）。
sessions.agents.annotateApproval=threadId=>{
  const linked=crossHarnessTasks?.linked(threadId);
  return linked?{rootParentId:linked.parentId,parentTaskId:linked.id}:undefined;
};
let unsubscribeCrossTasks:(()=>void)|undefined;
function observeCrossTasks(){
  if(unsubscribeCrossTasks)return;
  // CrossHarnessTasks.observe() uses message.delta only as live activity
  // evidence (noteActivity): the first delta of a turn is forwarded at
  // once, later deltas coalesce to one merged signal every 5s - far
  // inside its 90s quiet threshold - and inspect() backfills the exact
  // last fragment time from history before reporting activity. Every
  // non-delta event (turn lifecycle, tool/reasoning activity) is
  // forwarded unchanged, so true activity and silence hints stay correct.
  const lastDeltaForwardedAt=new Map<string,number>();
  unsubscribeCrossTasks=hub.subscribe(event=>{
    if(event.type==='message.delta'&&'threadId' in event&&event.threadId){
      const turnId='turnId' in event?event.turnId:undefined;
      const key=event.threadId+'\0'+(turnId??'');
      const now=Date.now(),last=lastDeltaForwardedAt.get(key);
      if(last!==undefined&&now-last<5000)return;
      lastDeltaForwardedAt.delete(key);lastDeltaForwardedAt.set(key,now);
      while(lastDeltaForwardedAt.size>2048)lastDeltaForwardedAt.delete(lastDeltaForwardedAt.keys().next().value!);
    }else if(event.type==='turn.completed'&&'threadId' in event&&event.threadId){
      const prefix=event.threadId+'\0';
      for(const key of lastDeltaForwardedAt.keys())if(key.startsWith(prefix))lastDeltaForwardedAt.delete(key);
    }
    crossHarnessTasks?.observe(event);
    if(event.type==='goal.changed'||event.type==='turn.completed'||event.type==='turn.started'||event.type==='user.message'||event.type==='approval.resolved')huddleDelivery.event(event.threadId,false,event.type==='turn.started');
    if((event.type==='tool.started'||event.type==='tool.completed')&&!event.itemId?.startsWith('peer-message:'))huddleDelivery.event(event.threadId,true);
  });
}
await crossHarnessTasks.start();
observeCrossTasks();
app.addHook('onClose',async()=>{unsubscribeCrossTasks?.();await crossHarnessTasks?.close();});
// The subagents overview and sibling peer routes are registered below,
// beside assertPeerSessionProof, by routes/crossHarnessTasks.ts.
// A step's first turn can call a peer tool before the gateway has processed the
// host's `thread-created` message. Waiting briefly for the row the trusted event
// writes settles that ordering without ever trusting the caller's view of who it
// is: a wrong or invented child id simply keeps failing.
const awaitPeer=async(childId:string)=>{await crossHarnessTasks!.awaitPeerLinked(childId,2_000);};
// Per-session proof for ordinary live sessions: the local gateway credential
// alone only proves some local caller, so a live-session childId must also
// present the proof its trusted launcher minted (header only, never a URL or
// tool input). Child-task senders keep the historical no-proof path.
const assertPeerSessionProof=async(request:{headers:Record<string,unknown>},reply:{code:(status:number)=>{send:(payload:unknown)=>unknown}},childId:string)=>{
  await awaitPeer(childId);
  const proof=request.headers['x-peer-session-proof'];
  if(proof===undefined){
    if(!await crossHarnessTasks!.peerProofRequired(childId))return 'legacy' as const;
  }else if(typeof proof==='string'&&await crossHarnessTasks!.verifyPeerProof(childId,proof))return 'verified' as const;
  reply.code(403).send({error:'普通会话缺少有效的会话证明'});return false as const;
};
registerCrossHarnessPeerRoutes(app,{tasks:crossHarnessTasks!,store,assertCrossHarnessLocal,assertAssistantLocal,assertPeerSessionProof});
// Huddle (block A): shared snapshot over local-console WorkflowStudio runs,
// CrossHarnessTasks conversation batches (one bounded persisted join, no
// per-batch inspect), gateway-hosted solo agents and store approvals, plus
// persisted manual Huddle rooms in cross-harness.sqlite. Delivery reuses CrossHarnessTasks'
// real peer queue for both senders: agents via peerSend from their bound
// session, the human operator via peerSendFromHost (the fixed host
// participant) after AgentBus has verified group membership. Workflow runs
// are one bounded aggregate
// query, cached here for 2s and again in AgentBus, never a per-request
// history scan.
const huddleConsoleClient=new LocalConsoleClient();
let huddleRunsCache:{at:number;runs:WorkflowRunSummary[]}|undefined;
const readHuddleWorkflowRuns=async():Promise<WorkflowRunSummary[]>=>{
  if(huddleRunsCache&&Date.now()-huddleRunsCache.at<2000)return huddleRunsCache.runs;
  const raw=await huddleConsoleClient.managementRequest('/api/workflow-studio/huddle-runs');
  const runs=(Array.isArray(raw.runs)?raw.runs:[]) as WorkflowRunSummary[];
  huddleRunsCache={at:Date.now(),runs};return runs;
};
const huddlePendingApprovals=async()=>{
  await sessions.reconcileApprovalMirrors();
  const questionThreads=store.desktopQuestionThreadIds();
  let desktop:ReturnType<typeof pendingDesktopQuestions>=[];
  if(questionThreads.size>0){
    const resolvedIds=store.approvals.filter(item=>item.status!=='pending'&&(!item.id.startsWith('desktop-question:')||item.method==='desktop/questionReply')).map(item=>item.id);
    for(const id of [...questionThreads])if(!pendingDesktopQuestions(id,store.recentEventsForThread(id),resolvedIds).length)questionThreads.delete(id);
    if(questionThreads.size>0){
      desktop=(await Promise.all([...questionThreads].map(async id=>pendingDesktopQuestions(id,await readCodexQuestionEvents(id),resolvedIds)))).flat();
    }
  }
  const desktopIds=new Set(desktop.map(item=>item.id));
  return [...store.approvals.filter(item=>item.status==='pending'&&(!desktopIds.size||!desktopIds.has(item.id))&&!sessions.isApprovalBeingPrepared(item.id)),...desktop.filter(item=>item.status==='pending')];
};
const huddleQuestions=(detail?:string)=>{try{const parsed=JSON.parse(detail||'{}') as {questions?:unknown};return Array.isArray(parsed.questions)?parsed.questions:undefined;}catch{return undefined;}};
// Restarting the gateway loses SessionManager's turn ownership, not the
// native Codex turn. Require observed activity as well as the persisted status.
const huddleNativeCodex = (thread: ThreadRecord): boolean =>
  thread.status === 'running' && threadAgent(thread.id) === 'codex' &&
  agentBus.hasLiveTurn(thread.id);
const huddleNativeClaudeDesktop=(thread:ThreadRecord)=>{
  if(thread.status!=='running'||thread.readOnly||thread.ephemeral||thread.closureKind||
    !thread.id.startsWith('claude-desktop-'))return;
  // Reuse the desktop watcher’s native busy status and process ownership.
  const desktop=claudeDesktopSessions.peek(thread.id);
  if(desktop?.thread.status==='running'&&claudeDesktopSessions.hasLivePeer(thread.id))return desktop;
};
const huddleLiveAgents=async():Promise<LiveAgentSource[]>=>{
  const peerTargets=await crossHarnessTasks!.peerLiveProjectionAsync('tasks');
  const pendingByThread=new Map<string,string>();
  for(const approval of store.approvals){
    if(approval.status!=='pending')continue;
    const existing=pendingByThread.get(approval.threadId);
    if(!existing||approval.createdAt<existing)pendingByThread.set(approval.threadId,approval.createdAt);
  }
  const hosted=(id:string)=>sessions.agents.owns(id)||sessions.ownsThread(id);
  const out:LiveAgentSource[]=[],seen=new Set<string>();
  for(const thread of huddleThreadCandidates('running')){
    // 原生直连子代理（Codex 内直接开的）不在网关托管表里，但已在 store.threads 里带
    // Codex 宿主盖章的 subagent.parentThreadId（与侧栏同一现成来源）：仅纳入 running 的
    // 这类线程，不为它们另开文件扫描或订阅。
    if(!thread.projectPath||(thread.status!=='running'&&!sessions.ownsThread(thread.id))||store.isThreadHidden(thread.id))continue;
    const nativeClaude=huddleNativeClaudeDesktop(thread);
    if(!hosted(thread.id)&&!thread.subagent?.parentThreadId&&!huddleNativeCodex(thread)&&!nativeClaude)continue;
    const task=crossHarnessTasks!.linked(thread.id);
    if(task?.workflowRunId)continue;
    const meta=store.readAgentMeta(thread.id) as {model?:string;actualModel?:string;effort?:string}|undefined;
    const harness=threadAgent(thread.id);
    const nativeSettings=harness==='codex'?liveDesktopThread(thread.id):null;
    const pending=pendingByThread.get(thread.id);
    const parentId=task?.parentId??thread.subagent?.parentThreadId??`live:${thread.id}`;
    const remoteParent=Boolean(task?.parentId&&task.parentId.startsWith(geminiRemoteParentPrefix));
    const parentThread=remoteParent?undefined:store.cachedThread(parentId);
    // task?.name is already the effective display name (explicit label /
    // preset, else derived from the original task text at the service
    // layer). Thread titles fall back only through the boilerplate
    // cleaner, so a wrapped dispatch prompt can never surface as the
    // agent name or its current task.
    const cleanedTitle=cleanTaskDisplayName(thread.title);
    const cleanedTask=cleanTaskDisplayName(thread.subagent?.task);
    out.push({agentId:thread.id,sessionId:thread.id,participantId:task?.id??thread.id,childId:thread.id,harness,workspace:thread.projectPath,model:meta?.actualModel||nativeSettings?.model||nativeClaude?.model||meta?.model||task?.model||null,name:task?.name||cleanTaskDisplayName(thread.subagent?.nickname)||cleanedTitle,role:thread.subagent?.role||null,currentTask:task?.name||cleanedTask||cleanedTitle,status:pending?'waiting_approval':'running',waitingSince:pending??null,startedAt:task?.createdAt??null,updatedAt:thread.updatedAt,workflowRunId:task?.workflowRunId??null,workflowNodeId:task?.workflowNodeId??null,kind:task?'task':'live',parentId,running:true,effort:nativeSettings?.effort||nativeClaude?.effort||meta?.effort||task?.effort||thread.subagent?.effort||null,parentTitle:parentThread?.title||null,parentHarness:parentThread?threadAgent(parentId):null,remoteParent});
    seen.add(thread.id);
  }
  for(const target of peerTargets){
    if(target.kind!=='task'||target.workflowRunId)continue;
    const childId=target.sessionId;
    if(!childId||seen.has(childId))continue;
    const thread=store.cachedThread(childId),task=crossHarnessTasks!.linked(childId),pending=pendingByThread.get(childId);
    const remoteParent=Boolean(task?.parentId&&task.parentId.startsWith(geminiRemoteParentPrefix));
    const parentThread=remoteParent||!task?.parentId?undefined:store.cachedThread(task.parentId);
    const targetName=cleanTaskDisplayName(target.name);
    out.push({agentId:childId,sessionId:childId,participantId:target.participantId,childId,harness:target.agent||'unknown',workspace:thread?.projectPath||task?.projectPath||'',model:target.model,name:targetName,currentTask:targetName,status:pending?'waiting_approval':'running',waitingSince:pending??null,startedAt:task?.createdAt??null,updatedAt:thread?.updatedAt??null,kind:'task',parentId:task?.parentId,running:true,effort:task?.effort??null,parentTitle:parentThread?.title||null,parentHarness:parentThread&&task?.parentId?threadAgent(task.parentId):null,remoteParent});
    seen.add(childId);
  }
  return out;
};
// A visible ordinary main session owns its mailbox regardless of current
// executor connectivity. HuddleDelivery independently checks how to wake it.
type IdleMainCandidate={sessionId:string;name?:string;charter?:string;harness:string;updatedAt:string};
const huddleIdleMainCandidate=(thread:ThreadRecord|undefined,projectPath:string,hot?:{sessionId:string;updatedAt:string;name?:string;charter?:string}):IdleMainCandidate|undefined=>{
  if(!thread||store.isThreadHidden(thread.id)||!thread.projectPath)return undefined;
  const key=(value:string)=>{const normalized=value.replace(/\\/g,'/').replace(/\/+$/,'');return process.platform==='win32'?normalized.toLowerCase():normalized;};
  if(key(thread.projectPath)!==key(projectPath))return undefined;
  if(thread.status!=='idle'&&thread.status!=='completed')return undefined;
  if(thread.readOnly||thread.ephemeral||thread.closureKind||thread.source==='cloudCodex'||thread.source==='cloudSnapshot'
    ||thread.subagent?.parentThreadId)return undefined;
  if(crossHarnessTasks!.linked(thread.id))return undefined;
  const meta=store.readAgentMeta(thread.id) as {workflowPeer?:{runId?:string}}|undefined;
  if(meta?.workflowPeer?.runId)return undefined;
  return {sessionId:thread.id,name:hot?.name||cleanTaskDisplayName(thread.title)||undefined,charter:hot?.charter,
    harness:threadAgent(thread.id),updatedAt:hot?.updatedAt??thread.updatedAt};
};
const huddleIdleMainSessions=(projectPath:string,exactProject=false,matches?:(candidate:IdleMainCandidate)=>boolean,limit=50)=>{
  const out:IdleMainCandidate[]=[];
  const seen=new Set<string>();
  const directories=new Map<string,boolean>();
  const dirAllowed=(dir:string)=>{
    if(!directories.has(dir))directories.set(dir,exactProject
      ?path.relative(canonicalProjectPath(projectPath),canonicalProjectPath(dir))===''
      :geminiHuddleDirectory(projectPath,dir));
    return Boolean(directories.get(dir));
  };
  const collect=(thread:ThreadRecord|undefined,hot?:Parameters<typeof huddleIdleMainCandidate>[2])=>{
    if(!thread?.projectPath||seen.has(thread.id)||!dirAllowed(thread.projectPath))return false;
    const candidate=huddleIdleMainCandidate(thread,thread.projectPath,hot);
    if(candidate&&(!matches||matches(candidate))){
      seen.add(thread.id);
      out.push(candidate);
    }
    return out.length>=limit;
  };
  for(const hot of agentBus.recentSuccessfulSessions(idleLivePresenceWindowMs)){
    if(collect(store.visibleThread(hot.sessionId),hot))return out;
  }
  const ordered=store.threads.slice().sort((a,b)=>a.updatedAt>b.updatedAt?-1:a.updatedAt<b.updatedAt?1:0);
  for(const row of ordered){
    if(collect(store.visibleThread(row.id)))break;
  }
  return out;
};
const huddleConfirmedIdle=async(thread:ThreadRecord|undefined):Promise<boolean>=>{
  if(!thread||!thread.projectPath||!['idle','completed'].includes(thread.status))return false;
  const meta=store.readAgentMeta(thread.id) as {workflowPeer?:{runId?:string}}|undefined;
  return !meta?.workflowPeer?.runId&&huddleDelivery.canContactIdle(thread.id);
};
const huddleResolveAgent=async(agentId:string,purpose?:'join'|'inspect'):Promise<ParticipantInfo|undefined>=>{
  if(agentId.startsWith('workflow:')){
    const rest=agentId.slice('workflow:'.length),split=rest.indexOf(':');
    if(split<=0)return undefined;
    const runId=rest.slice(0,split),nodeId=rest.slice(split+1);
    try{
      const run=(await readHuddleWorkflowRuns()).find(item=>item.runId===runId),node=run?.nodes.find(item=>item.nodeId===nodeId);
      if(!run||!node)return undefined;
      const task=node.threadId?crossHarnessTasks!.linked(node.threadId):undefined;
      return {agentId,participantId:task?.id||node.threadId||agentId,childId:node.threadId||undefined,sessionId:node.threadId||undefined,projectPath:run.projectPath,model:node.model,harness:modelAgent(node.model),workflowRunId:runId,workflowNodeId:nodeId,kind:'task',parentId:task?.parentId??crossHarnessTasks!.workflowRunScope(runId)};
    }catch{return undefined;}
  }
  const task=crossHarnessTasks!.linked(agentId);
  if(task){
    const remoteParent=task.parentId.startsWith(geminiRemoteParentPrefix);
    const parentThread=remoteParent?undefined:store.cachedThread(task.parentId);
    return {agentId,participantId:task.id,childId:agentId,sessionId:agentId,projectPath:task.projectPath,model:task.model,harness:modelAgent(task.model),workflowRunId:task.workflowRunId??null,workflowNodeId:task.workflowNodeId??null,kind:'task',parentId:task.parentId,effort:task.effort,parentTitle:parentThread?.title||null,parentHarness:parentThread?threadAgent(task.parentId):null,remoteParent};
  }
  const linkedTask=crossHarnessTasks!.linkedTaskById(agentId);
  if(linkedTask?.childId&&store.visibleThread(linkedTask.childId))return {agentId:linkedTask.childId,participantId:linkedTask.id,childId:linkedTask.childId,sessionId:linkedTask.childId,projectPath:linkedTask.projectPath,model:linkedTask.model,harness:modelAgent(linkedTask.model),workflowRunId:linkedTask.workflowRunId??null,workflowNodeId:linkedTask.workflowNodeId??null,kind:'task',parentId:linkedTask.parentId};
  const thread=store.visibleThread(agentId);
  const nativeClaude=thread&&huddleNativeClaudeDesktop(thread);
  // A proof-bound AGY plugin can still inspect its own identity after a turn.
  // This does not add idle threads to the active roster or grant a wake/join.
  const inspectIdle=purpose==='inspect'&&thread&&threadAgent(agentId)==='antigravity'&&
    (thread.status==='idle'||thread.status==='completed')&&!thread.subagent?.parentThreadId&&
    !thread.ephemeral&&!thread.readOnly&&livePeerSession(thread);
  if(thread&&(sessions.agents.owns(agentId)||sessions.ownsThread(agentId)||thread.subagent?.parentThreadId||huddleNativeCodex(thread)
    ||nativeClaude||inspectIdle||(purpose==='join'&&await huddleConfirmedIdle(thread)))&&thread.projectPath){
    const meta=store.readAgentMeta(agentId) as {model?:string;actualModel?:string;effort?:string;hostScope?:string;transport?:string;workflowPeer?:unknown;workflowCoordinator?:unknown;subagentPolicy?:unknown}|undefined;
    if(inspectIdle&&(meta?.hostScope===undefined||!['cli','acp'].includes(meta.transport||'')||meta.workflowPeer||meta.workflowCoordinator||meta.subagentPolicy))return undefined;
    const nativeParentId=thread.subagent?.parentThreadId;
    const parentThread=nativeParentId?store.cachedThread(nativeParentId):undefined;
    return {agentId,participantId:agentId,childId:agentId,sessionId:agentId,projectPath:thread.projectPath,model:meta?.actualModel||nativeClaude?.model||meta?.model||null,harness:threadAgent(agentId),kind:'live',parentId:nativeParentId??`live:${agentId}`,effort:nativeClaude?.effort||meta?.effort||thread.subagent?.effort||null,parentTitle:parentThread?.title||null,parentHarness:parentThread&&nativeParentId?threadAgent(nativeParentId):null};
  }
  return undefined;
};
// Canonical collaboration registries, shared by CrossHarnessTasks (batch
// write leases + finished-batch handoff summaries) and AgentBus (read-only
// Huddle lease/artifact projection) above/below. Scheduling producers
// acquire and publish through these same instances.
// Huddle single-agent interventions: the capability probe and the
// execution port share one rule set — only actions with a real host path
// right now are exposed (task steer/cancel, native-session steer/cancel).
// pause has no native turn API and resume/retry would mean starting a new
// turn/session, so they are never probed and never executed here.
const huddleAgentActions=(input:AgentActionCapabilityInput):AgentActionKind[]=>{
  if(input.terminalState)return[];
  const active=input.status==='running'||input.status==='waiting_approval';
  // Unstarted batch member in any queue gate (plain queue, dependency or
  // lease conflict): only cancelling its queue slot is real. Execution
  // revalidates the exact queued round atomically in CrossHarnessTasks.
  if((input.waitingReason==='queued'||input.waitingReason==='waiting_dependency'||input.waitingReason==='waiting_lease')&&input.taskId&&input.taskId!==input.agentId&&input.groupId?.startsWith('batch:'))return['cancel'];
  const threadId=input.sessionId||input.childId;
  if(!threadId)return[];
  const task=crossHarnessTasks!.linked(threadId);
  if(task){
    // Task ownership: snapshot task/participant ids must name this exact
    // task (or its child session), never another task.
    if(input.taskId&&input.taskId!==task.id)return[];
    if(input.participantId&&input.participantId!==task.id&&input.participantId!==threadId)return[];
    if(!active&&input.status!=='waiting_lease')return[];
    const actions:AgentActionKind[]=[];
    // The existing peer-steer gate (CrossHarnessTasks port.steer): only
    // gateway-owned sessions take guidance without preempting a desktop turn.
    if(active&&sessions.agents.owns(threadId))actions.push('steer');
    actions.push('cancel');
    return actions;
  }
  if(input.taskId&&input.taskId!==threadId)return[];
  const thread=store.visibleThread(threadId);
  if(!thread?.projectPath||store.isThreadHidden(threadId))return[];
  if(threadAgent(threadId)==='codex'){
    // Codex app-server turns take turn/steer and turn/interrupt against
    // the current turn id, resolved again at execution time.
    return active?['steer','cancel']:[];
  }
  if(!sessions.agents.owns(threadId))return[];
  if(active)return['steer','cancel'];
  return input.status==='waiting_lease'?['cancel']:[];
};
const huddleAgentAction=async(input:AgentActionInput)=>{
  // Trusted identity: this port is driven only by the local-admin Huddle
  // route, which stamps operator 'human'; anything else is refused.
  if(input.operator!=='human')throw new HuddleError(403,'Agent 介入仅允许本地管理员操作');
  if(input.action==='pause'||input.action==='resume'||input.action==='retry')throw new HuddleError(501,`Agent 动作 ${input.action} 无原生支持`);
  const execute=async<T>(work:()=>Promise<T>):Promise<T>=>{
    try{return await work();}
    catch(error){
      if(error instanceof HuddleError)throw error;
      // Host refusals here are current-turn/run state refusals (no running
      // turn, not steerable now); surface them as conflicts, not 500s.
      throw new HuddleError(409,error instanceof Error?error.message.slice(0,300):'当前轮次不可介入');
    }
  };
  const threadId=input.sessionId||input.childId;
  const task=threadId?crossHarnessTasks!.linked(threadId):undefined;
  if(task){
    if(input.taskId&&input.taskId!==task.id)throw new HuddleError(403,'Agent 任务归属不一致');
    if(input.participantId&&input.participantId!==task.id&&input.participantId!==threadId)throw new HuddleError(403,'Agent 任务归属不一致');
    if(input.action==='cancel'){
      // stop() re-inspects the round: queued rounds lose their queue slot,
      // running rounds are interrupted against their snapshot turn id.
      const stopped=await execute(()=>crossHarnessTasks!.stop(task.id));
      return {taskId:task.id,state:(stopped as {state?:string}).state};
    }
    const taskThreadId=threadId!;
    if(!sessions.agents.owns(taskThreadId))throw new HuddleError(501,'该任务会话不支持引导');
    const {delivery}=await execute(()=>sessions.steer(taskThreadId,input.text!,[],[],undefined,`huddle-${randomUUID()}`,undefined,task.model,task.effort??undefined,true));
    return {delivery,taskId:task.id};
  }
  if(!threadId){
    // Sessionless batch member: atomically cancel only that batch's still
    // queued round. A round promoted or finished meanwhile (or a later
    // round of the same task) surfaces as 409, never as an interrupt.
    if(input.action==='cancel'&&input.taskId&&input.groupId?.startsWith('batch:')){
      const batchId=input.groupId.slice('batch:'.length);
      const queuedTaskId=input.taskId;
      return await execute(()=>crossHarnessTasks!.cancelQueuedBatchRound(batchId,queuedTaskId));
    }
    throw new HuddleError(501,'该 Agent 尚无会话，无法介入');
  }
  if(input.taskId&&input.taskId!==threadId)throw new HuddleError(403,'Agent 任务归属不一致');
  const thread=store.visibleThread(threadId);
  if(!thread?.projectPath||store.isThreadHidden(threadId))throw new HuddleError(404,`Agent 不存在或未运行：${input.agentId}`);
  const requestId=`huddle-${randomUUID()}`;
  if(threadAgent(threadId)==='codex'){
    if(input.action==='steer'){
      const turnId=await execute(()=>sessions.currentTurnId(threadId));
      if(!turnId)throw new HuddleError(409,'当前没有正在运行的轮次');
      const {delivery}=await execute(()=>sessions.steer(threadId,input.text!,[],[],turnId,requestId,undefined,undefined,undefined,true));
      return {delivery,turnId};
    }
    // Cancel mirrors the thread interrupt route: a capacity-retry wait is
    // cancelled directly, otherwise the exact current turn is interrupted.
    if(sessions.isCapacityRetryPending(threadId)){
      await execute(()=>sessions.interrupt(threadId,undefined,requestId));
      return {state:'interrupted'};
    }
    const turnId=await execute(()=>sessions.currentTurnId(threadId));
    if(!turnId)throw new HuddleError(409,'当前没有正在运行的轮次');
    await execute(()=>sessions.interrupt(threadId,turnId,requestId));
    return {state:'interrupted',turnId};
  }
  if(!sessions.agents.owns(threadId))throw new HuddleError(501,'该会话无原生引导/停止支持');
  if(input.action==='steer'){
    const {delivery}=await execute(()=>sessions.steer(threadId,input.text!,[],[],undefined,requestId,undefined,undefined,undefined,true));
    return {delivery};
  }
  // Gateway-owned run: handle() stops only the currently tracked run for
  // this thread, so the active-run lookup is the current-turn check.
  await execute(()=>sessions.agents.handle({type:'turn.interrupt',threadId}));
  return {state:'interrupted'};
};
const agentBus=new AgentBus(path.join(appHome(),'cross-harness.sqlite'),{
  identity:input=>crossHarnessTasks!.huddle.identity(input),
  workflowRuns:readHuddleWorkflowRuns,
  batchGroups:()=>crossHarnessTasks!.huddleBatchGroups(),
  writeLeases:huddleWriteLeases,
  artifactSummaries:huddleArtifacts,
  agentActions:huddleAgentActions,
  agentAction:huddleAgentAction,
  liveAgents:huddleLiveAgents,
  externalMailPreviews:()=>crossHarnessTasks!.externalMailPreviewsAsync(),
  // Snapshot-time pull from the existing in-memory recent-events index only:
  // no new hub subscription, disk scan or polling for Huddle progress.
  threadProgress:threadId=>latestThreadProgressActivity(store.recentEventsForThread(threadId),threadId),
  pendingInteractions:async()=>(await huddlePendingApprovals()).map(approval=>({requestId:approval.id,kind:approval.approvalType==='question'?'question':'approval' as const,agentId:approval.threadId,summary:approval.title||approval.detail||'',createdAt:approval.createdAt,...(approval.approvalType==='question'?{questions:huddleQuestions(approval.detail)}:{})})),
  respondInteraction:async(requestId,payload)=>{
    if(requestId.startsWith('desktop-question:')){
      if(!payload.answers)throw Error('请回答所有问题');
      const pending=(await huddlePendingApprovals()).find(item=>item.id===requestId);
      if(!pending)throw Error('问题已处理或不再可用，请刷新会话');
      const threadId=pending.threadId;
      if(threadAgent(threadId)!=='codex')throw Error('无效的 Codex 会话');
      const events=await readCodexThreadEvents(threadId);
      const questions=JSON.parse(pending.detail||'{}').questions as {id:string;question:string}[];
      if(Object.keys(payload.answers).length!==questions.length||questions.some(item=>!payload.answers![item.id]?.answers[0]?.trim()))throw Error('请回答所有问题');
      const text=formatDesktopQuestionReply(requestId,pending.detail||'{}',payload.answers);
      const lifecycle=events.filter(event=>event.type==='turn.started'||event.type==='turn.completed').at(-1);
      if(await currentThreadStatus(threadId,events)==='running'&&lifecycle?.type==='turn.started'&&lifecycle.turnId){
        await codex.request('turn/steer',{threadId,expectedTurnId:lifecycle.turnId,input:[{type:'text',text,text_elements:[]}] });
      }else{
        const cwd=await assertProjectAccess(undefined,threadId);
        await codex.request('turn/start',{threadId,cwd,input:[{type:'text',text,text_elements:[]}],approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'workspaceWrite'}});
      }
      await store.addApproval({...pending,method:'desktop/questionReply'});
      await store.resolveApproval(requestId,'accept');
      hub.publish({type:'approval.resolved',threadId,approvalId:requestId,decision:'accept'});
      return {ok:true};
    }
    if(payload.answers){await sessions.answerQuestions(requestId,payload.answers);return {ok:true};}
    await sessions.resolveApproval(requestId,payload.decision!);return {ok:true};
  },
  resolveAgent:huddleResolveAgent,
  // Reuse CrossHarnessTasks' existing peerLiveTargets scopes (same-parent
  // siblings, same-project live sessions, grants, one open workflow run)
  // verbatim: AgentBus lists currently addressable peers and peerSend
  // re-checks authorization and delivery constraints at send time.
  peerAuthorizedAgents:async childId=>{try{return (await crossHarnessTasks!.peerLiveTargetsAsync(childId)).map(target=>({sessionId:target.sessionId,participantId:target.participantId,crossGroupGrant:target.scope==='grant'||target.scope==='direct'}));}catch{return [];}},
  sendMessage:async input=>{
    const extra={
      ...(input.peerKind?{kind:input.peerKind}:{}),
      ...(input.rootAskId?{rootAskId:input.rootAskId}:{}),
      ...(input.parentAskId?{parentAskId:input.parentAskId}:{}),
    };
    if(input.fromChildId){
      const sent=await crossHarnessTasks!.peerSend(input.fromChildId,{targetTaskId:input.toParticipantId,text:input.text,replyTo:input.replyTo,clientRequestId:input.peerClientRequestId,...extra});
      return {messageId:sent.message.messageId,state:sent.message.state,duplicate:sent.duplicate,deliveryMode:(sent.message as {deliveryMode?:string}).deliveryMode,grantId:(sent.message as {grantId?:string}).grantId};
    }
    // Human operator: the fixed host participant through the same peer
    // queue (idempotency, depth/expiry bounds, delivery drain).
    // AgentBus has already verified group membership; target resolution
    // and validation stay inside peerSendFromHost.
    const sent=await crossHarnessTasks!.peerSendFromHost({targetTaskId:input.toParticipantId,text:input.text,replyTo:input.replyTo,clientRequestId:input.peerClientRequestId,...extra});
    return {messageId:sent.message.messageId,state:sent.message.state,duplicate:sent.duplicate,deliveryMode:(sent.message as {deliveryMode?:string}).deliveryMode,grantId:(sent.message as {grantId?:string}).grantId};
  },
  prepareGroupGrants:pairs=>crossHarnessTasks!.prepareGroupGrants(pairs),
  createPeerGrant:async(first,second,maxMessages)=>{const result=await crossHarnessTasks!.addHuddlePeerGrant({firstTaskId:first,secondTaskId:second,maxMessages});return {id:result.grant.id,created:result.created};},
  revokePeerGrant:id=>crossHarnessTasks!.revokePeerGrant(id),
  listPeerGrants:()=>crossHarnessTasks!.listPeerGrantsAsync(),
  workflowMessages:(runId,limit)=>crossHarnessTasks!.workflowRunMessages(runId,limit),
  workflowClosed:runId=>crossHarnessTasks!.workflowRunClosed(runId),
  workflowGeneration:runId=>crossHarnessTasks!.workflowRunGeneration(runId),
  peerHistory:(childId,limit,options)=>crossHarnessTasks!.peerHistory(childId,limit,options),
});
const workspaceHistory=new WorkspaceHistory(appHome(),id=>{
  const thread=store.cachedThread(id)??store.visibleThread(id);
  if(thread?.source==='cloudCodex'||thread?.source==='cloudSnapshot')return;
  const task=crossHarnessTasks!.linked(id);
  const root=thread?.projectPath||task?.projectPath;
  if(!root)return;
  const parentId=task?.parentId||thread?.subagent?.parentThreadId;
  return {root,sessionId:id,harness:threadAgent(id),taskId:task?.id,parentId,
    agentName:task?.name||cleanTaskDisplayName(thread?.subagent?.nickname)||cleanTaskDisplayName(thread?.title)||undefined,
    parentName:parentId?cleanTaskDisplayName(store.cachedThread(parentId)?.title)||undefined:undefined};
},()=>config.projectRoots);
async function huddleVisibleThreads(viaPublic:boolean){
    const key=(value:string)=>process.platform==='win32'?canonicalProjectPath(value).toLowerCase():canonicalProjectPath(value);
    const projects=new Set((await listProjects(config)).map(project=>key(project.path)));
    return (id:string)=>{
      if(isCloudThread(id)||isCloudSnapshot(id)||store.isEphemeral(id)||store.sideParent(id))return;
      if(viaPublic&&!publicAgentAllowed(threadAgent(id)))return;
      const thread=store.visibleThread(id);
      if(thread?.projectPath&&!thread.closureKind&&projects.has(key(thread.projectPath)))return thread;
    };
}
registerHuddleRoutes(app,{bus:agentBus,workspaceHistory,localHostId:process.env.CMC_HOST_ID?.trim()||'local',visibleMembers:request=>huddleVisibleThreads(isPublicProxyRequest(request.headers)),remoteMcpTasks:options=>crossHarnessTasks!.remoteMcpTasks(options),huddleConversations:async(options,request)=>{
    if(options.peerId)return crossHarnessTasks!.huddleConversations(options);
    return crossHarnessTasks!.huddleConversations(options,await huddleVisibleThreads(isPublicProxyRequest(request.headers)));
  },assertCrossHarnessLocal,assertPeerSession:assertPeerSessionProof,
  authorizeThreadRead:async(request,reply,threadId)=>{
    if(isCloudThread(threadId)||isCloudSnapshot(threadId)||store.isThreadHidden(threadId)){
      reply.code(404).send({error:'此会话的 Huddle 记录不可用'});
      return false;
    }
    if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed(threadAgent(threadId))){
      reply.code(403).send({error:'此助手的公网访问已关闭'});
      return false;
    }
    await assertProjectAccess(undefined,threadId);
    return true;
  },
  huddleThreadSend:(threadId,input)=>crossHarnessTasks!.peerSendFromUserThread(threadId,input),
  huddleThreadTargets:threadId=>crossHarnessTasks!.userThreadPeerTargets(threadId),
  isLinkedTask:id=>Boolean(crossHarnessTasks!.linked(id)),
  parentDelegation:async id=>{
    if(store.isThreadHidden(id))return;
    const thread=store.findStoredThread(id);
    if(!thread)return;
    const links=crossHarnessTasks!.sidebarLinksRevision();
    if(!links)return;
    if(links.has(id)||thread.subagent)return {mode:'worker'};
    return desktopParentDelegation(id);
  },
});
// Rebuild in-memory WriteLeaseRegistry entries for any room tasks left claimed across restart.
void agentBus.hydrateAllRoomLeases().catch(()=>{});
// Cross-harness continuation: the source session is read with its original
// harness, a new target-harness session starts through the delegation path
// above, and a bounded inspected context plus an explicit receipt record
// carry the provenance. See services/crossHandoffContinue.ts.
const crossHandoff=new CrossHandoffContinue(path.join(appHome(),'cross-harness.sqlite'),{
  createTask:(input,options)=>crossHarnessTasks!.create(input,options),
  inspectTask:async taskId=>{try{return await crossHarnessTasks!.inspect(taskId);}catch{return undefined;}},
  // History is merged exactly like the thread-events route: the native
  // reader per source kind (Codex rollout; desktop-native mirrors for
  // claude-desktop/zcode/antigravity/deepseek) merged with gateway-stored
  // receipts via the per-kind merge rules, so a latest round that exists
  // only as a gateway receipt is not lost when native history is present.
  // Pi keeps its existing recovery path (store plus its own terminal-event
  // recovery, single-check side effects as in the cross-harness events
  // port). All reads are read-only for the source session.
  readSourceEvents:async threadId=>{
    if(threadAgent(threadId)==='pi')return recoverPiHistory(threadId,await store.readThreadEvents(threadId));
    const agent=threadAgent(threadId);
    const nativePreview=agent==='codex'||agent==='zcode'||agent==='claude'||agent==='antigravity'||agent==='deepseek';
    const historical=nativePreview?await readCodexThreadEvents(threadId).catch(()=>[] as GatewayEvent[]):[];
    const stored=await store.readThreadEvents(threadId);
    const nativeDeepSeek=threadId.startsWith('deepseek-')?(await deepseekNativeSessions.list().catch(()=>[])).find(session=>session.thread.id===threadId):null;
    const nativeZcode=threadId.startsWith('zcode-')?(await zcodeNativeSessions.list().catch(()=>[])).find(session=>session.thread.id===threadId):null;
    const nativeAgy=threadId.startsWith('antigravity-')&&!sessions.agents.owns(threadId)?await agyDesktopSessions.readAsync(threadId,undefined,{threadOnly:true}):null;
    const merged=nativeAgy?mergeDeepSeekThreadEvents(historical,stored,sessions.agents.owns(threadId),true):nativeZcode?mergeZcodeThreadEvents(historical,stored,sessions.agents.owns(threadId)):nativeDeepSeek?mergeDeepSeekThreadEvents(historical,stored,sessions.agents.owns(threadId)):mergeMobileThreadEvents(historical,stored);
    return merged.filter(isVisibleMobileThreadEvent);
  },
  // ownsThread tracks host ownership (an open idle hosted session counts),
  // so it must not decide "running"; currentThreadStatus is the gateway's
  // real per-harness status (native/live checks, no model call). The
  // project path goes through the same access check and normalization as
  // ordinary cross-harness task creation, before any history is read.
  sourceThread:async threadId=>{
    const thread=await managedThread(threadId);
    let projectPath:string|undefined;
    if(thread.projectPath){
      try{projectPath=await assertProjectAccess(thread.projectPath,threadId);}
      catch(error){throw new HandoffContinueError(403,error instanceof Error?error.message.slice(0,300):'来源会话项目无访问权限');}
    }
    const status=await sessions.currentThreadStatus(threadId,store.recentEventsForThread(threadId)).catch(()=>thread.status);
    return {projectPath,harness:threadAgent(threadId),running:status==='running'};
  },
  validateTargetModel:async model=>{
    // The cross-harness catalog, not the assistant catalog: it is the one
    // that appends nativeAgyModels and excludes antigravity ACP ids that
    // must never leak into a cross-harness launch.
    const catalog=await crossHarnessModelCatalog(false);
    const entry=(catalog.models||[]).find(item=>item.model===model&&item.available!==false);
    if(!entry)throw Error(`目标模型不可派发：${model}`);
    await validateAgentModel(model);
  },
});
registerCrossHandoffRoutes(app,{service:crossHandoff,assertCrossHarnessLocal});
app.addHook('onClose',async()=>crossHandoff.close());
// Stage-4 embedded cordis host: validated DSH plugin tools bridged over
// the gateway-authenticated /api/dsh-plugins/* RPC surface. Empty until
// a host registers validated plugin tools; never blocks gateway boot.
const cordisHost=new CordisHost({agentBus});
registerCordisHostRoutes(app,cordisHost,{requireAdmin});
// Stage-3 discovery: re-report live agents into the registry after boot.
// Background and silent on failure — gateway restart must never block or
// error the desktop main session, which keeps working without the bus.
void agentBus.reannounce().catch(()=>undefined);
// Finite refresh: only status/approval/lifecycle hub events invalidate the snapshot
// cache (debounced); high-frequency streaming deltas never churn the Huddle cache.
const HUDDLE_INVALIDATE_EVENTS=new Set(['approval.requested','approval.resolved','thread.started','thread.completed','thread.status','thread.updated','thread.title.updated','turn.started','turn.completed','command.accepted','queue.updated','user.message','error','workflow.thread.changed','tool.started','tool.completed','file.changed','thinking.level','model.changed','plan.updated']);
let huddleInvalidateTimer:NodeJS.Timeout|undefined;
const unsubscribeHuddle=hub.subscribe(event=>{
  // Only complete public updates enter the same coalesced SSE flush as tools.
  if(event.type==='message.delta'){
    if(event.phase==='final_answer')return;
    if(event.phase==='commentary' ? !(event.textComplete||event.textSnapshot) : !/^\s*进展[:：]/u.test(event.text))return;
  }else if(!HUDDLE_INVALIDATE_EVENTS.has(event.type))return;
  else {
    // Stage-3 bus: standardized cross-harness events for Dot/activity/push
    // subscribers. Best-effort only — a bus failure never blocks the hub.
    try{const normalized=normalizeGatewayBusEvent(event);if(normalized)agentBus.publishBusEvent(normalized);}catch{}
    workspaceHistory.onEvent(event);
  }
  try{agentBus.noteGatewayEvent(event);}catch{}
  if(huddleInvalidateTimer)return;
  huddleInvalidateTimer=setTimeout(()=>{huddleInvalidateTimer=undefined;agentBus.invalidate();},250);huddleInvalidateTimer.unref?.();
});
app.addHook('onClose',async()=>{unsubscribeHuddle();if(huddleInvalidateTimer)clearTimeout(huddleInvalidateTimer);await Promise.all([agentBus.close(),huddleArtifacts.close(),workspaceHistory.close()]);});
// Console clients use the normal authenticated LAN channel; MCP stays loopback
// only. Both entry points share one task service and parent ownership checks.
async function delegationParent(threadId:string){
  const step=crossHarnessTasks!.linked(threadId);
  if(!step?.workflowRunId)return managedThread(threadId);
  assertControllableThread(threadId);
  const thread=store.findStoredThread(threadId);
  if(!thread?.projectPath||thread.readOnly||thread.source==='cloudCodex'||thread.closureKind||thread.ephemeral)throw Error('工作流父会话不可用');
  crossHarnessTasks!.workflowPeerSubmitOptions({threadId,projectPath:thread.projectPath});
  return thread;
}
registerCrossHarnessTaskRoutes(app,{tasks:crossHarnessTasks!,store,hub,managedThread:delegationParent,assertProjectAccess,subagentRoles,observeCrossTasks,assertCrossHarnessLocal,assertAssistantLocal,onDispatched:(id,label)=>agentBus.noteDispatch(id,label),takePiWake:(id,claim)=>huddleDelivery.takePiWake(id,claim),parentQuestionNotices:id=>followups.parentQuestionNotices(id)});
// Workflow Studio DAG (/api/console-management/workflow-studio/dag/...):
// exact gateway routes over CrossHarnessTasks batches, with parents drawn
// only from dispatchable local main sessions and models only from the real
// dispatchable catalog (available rows, native AGY rows included).
const dagNormalizeProject=(value:string)=>process.platform==='win32'?canonicalProjectPath(value).toLowerCase():canonicalProjectPath(value);
// Trusted means listed in the gateway's project registry — deliberately
// not assertProjectAccess, which also accepts a thread-bound directory.
async function dagTrustedProjectPath(projectPath:string):Promise<string|undefined>{
  const projects=await listProjects(config).catch(()=>[]);
  const found=projects.find(project=>dagNormalizeProject(project.path)===dagNormalizeProject(projectPath));
  return found?canonicalProjectPath(found.path):undefined;
}
// The single definition of saved full-access, unrestricted policy shared
// by the catalog hint and preset execution rechecks (same precedence as
// the delegation policy port above), so the two cannot drift apart.
async function dagSavedFullAccess(parentId:string,projectPath:string,meta?:{permission?:'ask'|'auto'|'full';subagentPolicy?:SubagentPolicy}):Promise<boolean>{
  const saved=meta??store.readAgentMeta(parentId) as {permission?:'ask'|'auto'|'full';subagentPolicy?:SubagentPolicy}|undefined;
  let policy:SubagentPolicy;
  if(saved?.subagentPolicy)policy=saved.subagentPolicy;
  else if(threadAgent(parentId)==='codex'){
    const native=await readNativeParentPolicy(await desktopThreadRollout(parentId),projectPath).catch(()=>undefined);
    policy=native??{...defaultDelegationPolicy(),...(saved?.permission?{approval:saved.permission,source:'parent-session'}:{})};
  }else policy={...defaultDelegationPolicy(),...(saved?.permission?{approval:saved.permission,source:'parent-session'}:{})};
  return policy.approval==='full'&&policy.readOnly===false&&policy.writablePaths===null;
}
const workflowDagStudio=new WorkflowDagStudio({
  file:path.join(appHome(),'workflow-dag.sqlite'),
  tasks:crossHarnessTasks!,
  artifacts:huddleArtifacts,
  resolveParent:async(parentId)=>{
    const linkedTask=crossHarnessTasks!.linked(parentId);
    if(linkedTask)throw Error(linkedTask.workflowRunId?'工作流步骤会话不能作为 DAG 父会话':'子会话不能作为 DAG 父会话');
    const thread=await managedThread(parentId);
    if(thread.subagent?.parentThreadId||thread.ephemeral)throw Error('子会话不能作为 DAG 父会话');
    if(!thread.projectPath)throw Error('父会话没有可用的项目目录');
    return {id:thread.id,title:thread.title||thread.id,projectPath:await assertProjectAccess(thread.projectPath,parentId)};
  },
  // Cheap field filters first, bounded to 200 candidates; only those reach
  // the linked-child check (whose first call builds the cached child map
  // once, later calls are map lookups) — never one lookup per stored thread.
  // commandAccess uses the same dagSavedFullAccess definition + trusted
  // project set as execution rechecks (one batched meta read, one project
  // list); native rollout evidence is read only for trusted candidates.
  listParents:async()=>{
    const candidates=store.threads.filter(thread=>thread.projectPath&&!thread.readOnly&&!thread.ephemeral&&thread.source!=='cloudCodex'&&thread.source!=='cloudSnapshot'&&!thread.subagent?.parentThreadId).slice(0,200).filter(thread=>!crossHarnessTasks!.linked(thread.id));
    if(!candidates.length)return[];
    const metas=await store.readAgentMetaBatch(candidates.map(thread=>thread.id));
    const trustedByNormalized=new Map((await listProjects(config).catch(()=>[])).map(project=>[dagNormalizeProject(project.path),canonicalProjectPath(project.path)] as const));
    // Bounded concurrency: saved subagentPolicy short-circuits inside
    // dagSavedFullAccess; only trusted Codex candidates without one read
    // rollout evidence, at most four at a time.
    const parents=new Array<{id:string;title:string;projectPath:string;commandAccess?:true}>(candidates.length);
    for(let offset=0;offset<candidates.length;offset+=4){
      await Promise.all(candidates.slice(offset,offset+4).map(async(thread,index)=>{
        const canonical=trustedByNormalized.get(dagNormalizeProject(thread.projectPath!));
        const meta=metas.get(thread.id) as {permission?:'ask'|'auto'|'full';subagentPolicy?:SubagentPolicy}|undefined;
        const commandAccess=canonical?await dagSavedFullAccess(thread.id,canonical,meta):false;
        parents[offset+index]={id:thread.id,title:thread.title||thread.id,projectPath:thread.projectPath!,...(commandAccess?{commandAccess:true as const}:{})};
      }));
    }
    return parents;
  },
  // Explicit recheck: registered trusted project only (never a merely
  // thread-bound directory), plus the shared saved-full-access definition.
  resolveCommandAccess:async(parentId,projectPath)=>{
    const trusted=await dagTrustedProjectPath(projectPath);
    if(!trusted)return {allowed:false,projectPath:canonicalProjectPath(projectPath)};
    return {allowed:await dagSavedFullAccess(parentId,trusted),projectPath:trusted};
  },
  writeLeases:huddleWriteLeases,
  listModels:async()=>{
    const catalog=await crossHarnessModelCatalog(false);
    const byModel=new Map<string,{model:string;name:string;reasoningEfforts:string[]}>();
    for(const entry of [...catalog.models,...catalog.nativeAgyModels]){
      if(entry.available!==true||entry.dispatch?.available===false||byModel.has(entry.model))continue;
      byModel.set(entry.model,{model:entry.model,name:entry.displayName||entry.model,reasoningEfforts:(entry.supportedReasoningEfforts??[]).map(item=>item.reasoningEffort).filter((value):value is string=>typeof value==='string'&&Boolean(value))});
    }
    return [...byModel.values()];
  },
});
workflowDagStudio.start();
registerWorkflowDagStudioRoutes(app,{service:workflowDagStudio});
app.addHook('onClose',async()=>workflowDagStudio.close());
async function submitLocalTask(raw:unknown,viaPublic:boolean,resolveProject=assertProjectAccess){
  const command=z.object({requestId:z.string().min(1).max(160),threadId:z.string().optional(),projectPath:z.string().optional(),text:z.string().min(1).max(200000),model:z.string().optional(),effort:z.string().optional(),mode:z.enum(['default','plan']).optional(),fast:z.boolean().optional()}).strict().parse(raw);
  assertControllableThread(command.threadId||'');
  const identity={...(raw as object),type:command.threadId?'turn.start':'thread.start'} as ClientCommand;
  const settings=command.threadId?await desktopThreadSettings(command.threadId):undefined;
  command.model ||= settings?.model||channelDefaultModel((await readModelCatalog(codex)).models);
  if(modelAgent(command.model)!=='codex')throw new Error('本地任务接口仅支持 Codex。');
  await validateAgentModel(command.model,command.threadId);
  command.projectPath=await resolveProject(command.projectPath,command.threadId);
  command.effort ||= (settings?.model===command.model?settings.effort:undefined)||(command.model.includes('astra')?'medium':'high');
  if(!command.threadId&&!command.projectPath)throw new Error('启动本地任务需要选择已有项目目录。');
  if(command.threadId)await sessions.handleClientCommand({type:'turn.start',...command,threadId:command.threadId},viaPublic,false,identity);
  else {const {threadId,text,...fields}=command;await sessions.handleClientCommand({type:'thread.start',...fields,initialText:text},viaPublic,false,identity);}
  return sessions.receipts.get(command.requestId);
}
async function interruptCodexThread(threadId:string,requestId?:string,expectedTurnId?:string){
  if(!expectedTurnId&&sessions.isCapacityRetryPending(threadId)){await sessions.interrupt(threadId,undefined,requestId);return;}
  const turnId=await sessions.currentTurnId(threadId);
  if(expectedTurnId&&turnId!==expectedTurnId)throw Error('会话已切换到其他轮次，未停止');
  if(!turnId){
    const status=await currentThreadStatus(threadId,store.recentEventsForThread(threadId));
    if(status!=='running')return {type:'turn.completed' as const,threadId,requestId,status:status==='idle'?'completed':status};
    throw new Error('当前任务状态尚未同步，请重试停止');
  }
  await sessions.interrupt(threadId,turnId,requestId,expectedTurnId);
}
app.post('/api/local-tasks',async(request,reply)=>{
  const viaPublic=isPublicProxyRequest(request.headers);
  return reply.code(202).send({request:await submitLocalTask(request.body,viaPublic)});
});
app.post('/api/threads/:threadId/interrupt',async(request,reply)=>{
  const viaPublic=isPublicProxyRequest(request.headers);
  if(viaPublic)return reply.code(403).send({error:'此停止入口仅支持本地连接'});
  const {threadId}=z.object({threadId:z.string().uuid()}).parse(request.params);
  const {requestId}=z.object({requestId:z.string().min(1).max(160).optional()}).strict().parse(request.body??{});
  if(threadAgent(threadId)!=='codex')return reply.code(400).send({error:'此停止入口仅支持本地 Codex 会话'});
  await managedThread(threadId);
  await assertProjectAccess(undefined,threadId);
  await interruptCodexThread(threadId,requestId);
  return {ok:true,threadId,requestId};
});
const channelWorkspaces=new ChannelWorkspaces(path.join(appHome(),'assistant-workspaces'));
const channelProject=async(projectPath?:string,threadId?:string)=>{
  const directory=projectPath||store.visibleThread(threadId)?.projectPath;
  return directory&&channelWorkspaces.owns(directory)?channelWorkspaces.validate(directory):assertProjectAccess(projectPath,threadId);
};
// Dot coordination reuses the existing console APIs instead of opening a
// second model/session path: WorkflowStudio owns workflow definitions and runs.
// Every read and start is intersected with this account's configured scope;
// an account without a scope gets no project or workflow overview at all.
const channelDotClient=new LocalConsoleClient();
const channelStore=new ChannelStore();
await channelStore.prepareRestore();
const channelScope=(accountId:string):string[]=>channelProjectScope(channelStore,accountId);
const channelProjects=async(identity:{accountId:string})=>{
  const scope=channelScope(identity.accountId);
  if(!scope.length)return [];
  return (await listProjects(config)).filter(project=>inProjectScope(scope,project.path)).map(project=>({name:project.name,path:project.path}));
};
const channelWorkflowActivity=async(identity:{accountId:string})=>{
  const scope=channelScope(identity.accountId);
  if(!scope.length)return [];
  const raw=await channelDotClient.managementRequest('/api/workflow-studio/project-activity');
  return (Array.isArray(raw.projects)?raw.projects:[]).flatMap((row:any)=>{
    const projectPath=String(row?.projectPath||''),workflowId=String(row?.workflowId||''),runId=String(row?.runId||'');
    const count=Number(row?.activeCount);
    if(!projectPath||(!workflowId&&!runId)||!inProjectScope(scope,projectPath))return [];
    return [{id:workflowId||runId,title:`工作流运行${count>1?` · ${count} 个任务`:''}`,state:String(row?.state||'running'),projectPath,kind:'workflow' as const}];
  });
};
const channelActiveOverview=async(identity:{accountId:string})=>{
  const scope=channelScope(identity.accountId);
  if(!scope.length)return {items:[],note:'当前账号未配置授权项目。'};
  const items:Array<{id:string;title:string;state:string;projectPath?:string;kind:'workflow'|'task'}>=[],notes:string[]=[],seen=new Set<string>();
  const add=(item:{id:string;title:string;state:string;projectPath?:string;kind:'workflow'|'task'})=>{const key=item.kind+':'+item.id;if(seen.has(key))return;seen.add(key);items.push(item);};
  try{for(const item of await channelWorkflowActivity(identity))add(item);}catch{notes.push('工作流列表暂时不可用。');}
  try{for(const item of await channelSavedWorkflows(identity))add(item);}catch{notes.push('已保存工作流暂时不可用。');}
  try{
    for(const task of await crossHarnessTasks?.overview(20)??[])if(['running','waiting_approval','starting'].includes(task.state)&&task.projectPath&&inProjectScope(scope,task.projectPath))add({id:String(task.id),title:String(task.name||task.model),state:task.state,projectPath:task.projectPath,kind:'task'});
  }catch{notes.push('子任务列表暂时不可用。');}
  return {items,...(notes.length?{note:notes.join(' ')}:{})};
};
const channelSavedWorkflows=async(identity:{accountId:string})=>{
  const scope=channelScope(identity.accountId);
  if(!scope.length)return [];
  const raw=await channelDotClient.managementRequest('/api/workflow-studio/workflows');
  return startableWorkflowItems(raw.workflows,scope);
};
const channelDirectModel=async(id:string)=>{
  assertAssistantTransport(modelAgent(id));
  const catalog=await assistantModelCatalog();
  const model=catalog.models.find(item=>item.model===id&&item.available!==false);
  if(!model)throw Error('配置的直连模型当前不可用，请在通道设置中重新选择');
  return model;
};
const channels:ChannelService=new ChannelService(channelStore,{
  prepareWorkspace:(requestId,previousThreadId)=>previousThreadId?channelProject(undefined,previousThreadId):channelWorkspaces.prepare(requestId),
  requiresNewThread:async(threadId,model)=>threadAgent(threadId)!==modelAgent(model||'antigravity::gemini-3.8-flash')||store.readAgentMeta(threadId)?.transport==='acp',
  validateProject:async projectPath=>{await assertProjectAccess(projectPath);},
  validateDirectModel:async model=>{await channelDirectModel(model);},
  validateThread:async threadId=>{
    assertControllableThread(threadId);
    assertAssistantTransport(threadAgent(threadId));
    await channelProject(undefined,threadId);
  },
  submit:async command=>{
    const model=command.model?await channelDirectModel(command.model):channelAssistantModel(await sessions.agents.models());
    const projectPath=await channelProject(command.projectPath,command.threadId);
    await sessions.handleClientCommand(channelAssistantCommand({...command,projectPath},model));
    return sessions.receipts.get(command.requestId);
  },
  receipt:requestId=>sessions.receipts.get(requestId),
  status:async threadId=>currentThreadStatus(threadId,store.recentEventsForThread(threadId)),
  result:async threadId=>{const events=threadAgent(threadId)==='codex'?await readCodexThreadEvents(threadId):await store.readThreadEvents(threadId);const latest=events.filter(event=>event.type==='message.delta').at(-1);return latest?.type==='message.delta'?latest.text:'';},
  interrupt:async(threadId,requestId)=>{if(threadAgent(threadId)==='codex')await interruptCodexThread(threadId,requestId);else await sessions.handleClientCommand({type:'turn.interrupt',threadId,requestId});},
  dot:{
    projects:identity=>channelProjects(identity),
    active:identity=>channelActiveOverview(identity),
    startWorkflow:async input=>{
      const scope=channelScope(input.identity.accountId);
      if(!scope.length)throw Error('当前账号没有授权项目');
      const raw=await channelDotClient.managementRequest('/api/workflow-studio/workflows');
      const workflow=(Array.isArray(raw.workflows)?raw.workflows:[]).find((row:any)=>row?.id===input.workflowId);
      if(!workflow)throw Error('工作流不存在');
      const projectPath=String(workflow.projectPath||'');
      if(!projectPath)throw Error('工作流没有项目目录');
      if(!inProjectScope(scope,projectPath))throw Error('该工作流不在当前账号的授权项目内');
      if(input.projectPath&&normalizeChannelProjectPath(input.projectPath)!==normalizeChannelProjectPath(projectPath))throw Error('项目与工作流不一致');
      await assertProjectAccess(projectPath);
      if(!channels.isAuthorized(input.identity.accountId,input.identity.senderId)||!inProjectScope(channelScope(input.identity.accountId),projectPath))throw Error('通道授权已改变');
      // startRun owns persistent idempotency: the same platform request ID
      // returns the same run, including after a gateway/console restart.
      const run=await channelDotClient.managementRequest('/api/workflow-studio/runs/start',{workflowId:String(workflow.id),requestId:input.requestId,expectedProjectPath:projectPath});
      return {requestId:input.requestId,state:'accepted',detail:startedRunId(run)};
    },
  },
});
channels.register(qqDriver(channels));
channels.register(weixinDriver(channels));
registerChannelRoutes(app,channels,()=>config.token);
registerMobileSessionsChannels(app,{channels});
app.addHook('onReady',async()=>{channels.restore();});
// No skipDeltas: channels/delivery accumulates message.delta text per
// binding and sends the accumulated answer when the turn completes.
const unsubscribeChannels=hub.subscribe(event=>channels.publish(event));
app.addHook('onClose',async()=>{unsubscribeChannels();await channels.close();});

registerThreadListRoutes(app,{store,sessions,cloudThreads,cloudSnapshots,sidebar:sidebarState,hub,gatewayGoals,crossHarnessTasks:()=>crossHarnessTasks,currentThreadStatus,assertCrossHarnessLocal});


app.get('/api/threads/:threadId/queue',async request=>{
  const {threadId}=request.params as {threadId:string};
  if(isCloudSnapshot(threadId))return {canSteer:false,messages:[],drafts:[]};
  const viaPublic=isPublicProxyRequest(request.headers);
  const history=store.recentEventsForThread(threadId);
  const status=await currentThreadStatus(threadId,history);
  const agent=threadAgent(threadId);
  // A desktop ZCode turn is guide-able whenever it is running. Do not gate the
  // queue entry's 改为引导 on a live backend probe: the probe is transient, and
  // its dip used to hide the only way to guide a ZCode turn. The steer itself
  // reports a real failure (and keeps the entry queued) when it cannot reach it.
  // AGY desktop turns are guided over the desktop's own RPC, so they take the
  // same path instead of being refused.
  // A live Claude Desktop peer takes guidance through its local inbox, the
  // same way AGY/ZCode desktop turns take theirs over the desktop's own IPC.
  let claudeInboxSteerable=false;
  if(agent==='claude'&&threadId.startsWith('claude-desktop-')){
    await claudeDesktopSessions.find(threadId).catch(()=>null);
    claudeInboxSteerable=Boolean(claudeDesktopSessions.livePeer(threadId)?.socketPath);
  }
  const agentCanSteer=status==='running'&&agent!=='codex'
    ?sessions.agents.owns(threadId)
      ?(await sessions.agents.settings(threadId)).canSteer===true
      :claudeInboxSteerable||agent==='zcode'||(agent==='antigravity'&&await agyDesktopSessions.isDesktopSessionAsync(threadId))||await sessions.agents.deepseekSteerable?.(threadId)===true
    :false;
  const canSteer=status==='running'&&(agent==='codex'||agentCanSteer);
  return {canSteer,messages:followups.list(threadId).map(message=>({...message,canSteer:canSteer&&(!viaPublic||message.sourcePublic===true)})),drafts:followups.drafts(threadId).filter(message=>!viaPublic||message.sourcePublic===true)};
});
app.post('/api/threads/:threadId/queue',async request=>{
  const {threadId}=request.params as {threadId:string};
  const sourcePublic=isPublicProxyRequest(request.headers);
  if(sourcePublic&&!publicAgentAllowed(threadAgent(threadId)))throw new Error('此助手的公网访问已关闭');
  const body=z.object({id:z.string().min(1).max(160),text:z.string().max(200000),model:z.string().optional(),effort:z.string().optional(),mode:z.enum(["plan","default"]).optional(),fast:z.boolean().optional(),permission:z.enum(['ask','auto','full','custom']).optional(),images:z.array(z.object({id:z.string(),name:z.string()})).default([]),files:z.array(fileSchema).max(8).default([])}).parse(request.body);
  if(!body.text.trim()&&!body.images.length&&!body.files.length)throw new Error('请输入消息或添加附件');
  const stored=store.threads.some(thread=>thread.id===threadId&&!thread.readOnly&&!store.isThreadHidden(threadId));
  if(!stored&&!(await agyDesktopSessions.isDesktopSessionAsync(threadId))&&!(await listThreadsWithCodexHistory(store.threads)).some(t=>t.id===threadId))throw new Error('找不到此任务');
  uploadStorage.assertAvailable(body);
  preparingClientSubmissions++;
  try{return {message:await followups.add({...body,threadId,sourcePublic,permission:body.permission})};}
  finally{preparingClientSubmissions--;}
});
function publicQueueAccess(request:{headers:Record<string,unknown>},threadId:string){
  const viaPublic=isPublicProxyRequest(request.headers);
  if(viaPublic&&!publicAgentAllowed(threadAgent(threadId)))throw new Error('此助手的公网访问已关闭');
  return viaPublic;
}
app.post('/api/threads/:threadId/queue/:id/restore',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  const viaPublic=publicQueueAccess(request,threadId);
  return {message:await followups.takeForEditing(id,threadId,viaPublic)};
});
app.post('/api/threads/:threadId/queue/:id/restore/complete',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  const viaPublic=publicQueueAccess(request,threadId);
  await followups.finishEditing(id,threadId,viaPublic);return {ok:true};
});
app.post('/api/threads/:threadId/queue/:id/move',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  const viaPublic=publicQueueAccess(request,threadId);
  const {direction}=z.object({direction:z.enum(['up','down'])}).parse(request.body);
  await followups.move(id,threadId,direction,viaPublic);return {ok:true};
});
app.patch('/api/threads/:threadId/queue/:id',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  const viaPublic=publicQueueAccess(request,threadId);
  const body=z.object({text:z.string().min(1).max(200000)}).parse(request.body);
  return {message:await followups.edit(id,threadId,body.text,viaPublic)};
});
app.delete('/api/threads/:threadId/queue/:id',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  const viaPublic=isPublicProxyRequest(request.headers);
  if(viaPublic&&!publicAgentAllowed(threadAgent(threadId)))throw new Error('此助手的公网访问已关闭');
  // Cancelling cannot execute a task. The authenticated phone may switch
  // between LAN and public transport after enqueueing the same message.
  await followups.cancel(id,threadId);return {ok:true};
});
app.post('/api/threads/:threadId/queue/:id/:action',async request=>{
  const {threadId,id,action}=request.params as {threadId:string;id:string;action:string};
  const viaPublic=isPublicProxyRequest(request.headers);
  if(viaPublic&&!publicAgentAllowed(threadAgent(threadId)))throw new Error('此助手的公网访问已关闭');
  if(action==='send-now'){
    if(threadAgent(threadId)!=='zcode'||!id||id.length>160)throw Error('找不到此 ZCode 待发消息');
    assertControllableThread(threadId);
    await assertProjectAccess(undefined,threadId);
    return zcodeDesktopSteer.sendQueuedNow(threadId,id,{ask:params=>sessions.agents.askQuestionsPublic(threadId,params),approve:params=>sessions.agents.approveToolCallPublic(threadId,params)});
  }
  if(viaPublic&&!followups.list(threadId).some(entry=>entry.id===id&&entry.sourcePublic))throw new Error('公网只能处理本机排队的消息');
  if(action==='steer'){
    const zcodeDesktop=threadAgent(threadId)==='zcode'&&!sessions.agents.owns(threadId);
    const history=store.recentEventsForThread(threadId);
    // A desktop ZCode turn can end between the phone rendering "引导" and this
    // request arriving. Its own projection is authoritative, so skip the cached
    // status guess and guarantee delivery below rather than refusing the tap.
    // The same projection also overrules the DB heuristic for gateway-owned
    // ZCode threads: a long turn's quiet stretch used to fail the tap with
    // "没有正在运行的任务" while ZCode was still running.
    const status=await currentThreadStatus(threadId,history);
    const running=status==='running'||threadAgent(threadId)==='zcode'&&await zcodeDesktopSteer.runtimeTurnActive(threadId);
    if(!running)throw new Error('当前没有正在运行的任务，消息已保留，请重试发送');
    const desktopTurnId=threadAgent(threadId)==='codex'?await sessions.currentTurnId(threadId):undefined;
    if(threadAgent(threadId)==='codex'&&!desktopTurnId)throw new Error('当前没有正在运行的任务，消息已保留，请重试发送');
    try{await followups.steer(id,threadId,desktopTurnId,viaPublic);}
    catch(error){
      if(!zcodeDesktop||!(error instanceof ZcodeTurnEnded))throw error;
      // The tap meant "guide", not "queue". Stop whatever is left of the turn
      // (a no-op when it already ended) and let the queue submit this text as
      // the next turn immediately.
      try{await zcodeDesktopSteer.stop(threadId);}catch{}
      await followups.retry(id,threadId,viaPublic);
      return {ok:true,delivery:'resume'};
    }
    return {ok:true,delivery:'guide'};
  }
  else if(action==='retry')await followups.retry(id,threadId,viaPublic);
  else throw new Error('未知队列操作');
  return {ok:true};
});

registerThreadReadingRoutes(app,{store,sessions,codex,cloudSnapshots,cloudThreads,sidebarStatuses,activityHistory,config,gatewayGoals,assertProjectAccess,currentThreadStatus,recoverPiHistory,contentTypeFor});



registerThreadToolsRoutes(app,{codex,sessions,store,authorize:async(request,threadId,agent)=>{
  assertControllableThread(threadId);
  if(threadAgent(threadId)!==agent)throw Error('此助手暂不支持此操作');
  if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed(agent))throw Error('此助手的公网访问已关闭');
  await assertProjectAccess(undefined,threadId);
}});
registerAgentInstructions(app,async(_request,threadId)=>assertProjectAccess(undefined,threadId));
registerDesktopBrowser(app,new DesktopBrowser(),request=>{
  if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed('codex'))throw Error('此助手的公网访问已关闭');
});
const remoteDesktop=new DesktopControl();
registerDesktopControl(app,remoteDesktop,request=>bearerToken(request)??new URL(request.url,'http://gateway').searchParams.get('token')??'');

app.post('/api/threads/:threadId/compact',async request=>{
  const {threadId}=request.params as {threadId:string};
  assertControllableThread(threadId);
  await assertProjectAccess(undefined,threadId);
  if(threadAgent(threadId)!=='codex'){
    if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed(threadAgent(threadId)))throw Error('此助手的公网访问已关闭');
    if(!sessions.agents.control)throw Error('执行器尚未提供会话控制，请更新网关');
    return sessions.agents.control(threadId,{kind:'compact'});
  }
  await sessions.resumeThread(threadId);
  await codex.request('thread/compact/start',{threadId});
  return {ok:true};
});

app.post("/api/threads/:threadId/resume", async (request) => {
  const params = request.params as { threadId: string };
  if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed(threadAgent(params.threadId)))throw new Error('此助手的公网访问已关闭');
  const body = resumeThreadSchema.parse(request.body ?? {});
  await validateAgentModel(body.model,params.threadId);
  body.projectPath = await assertProjectAccess(body.projectPath, params.threadId, true);
  await sessions.resumeThread(params.threadId, body);
  return { ok: true };
});

app.patch("/api/threads/:threadId", async (request) => {
  const params = request.params as { threadId: string };
  const body = updateThreadSchema.parse(request.body ?? {});
  if(threadAgent(params.threadId)==='codex')await codex.request('thread/name/set',{threadId:params.threadId,name:body.title});
  if (!store.threads.some(thread => thread.id === params.threadId)) {
    const historical = (await listThreadsWithCodexHistory([])).find(thread => thread.id === params.threadId);
    if (!historical || store.isThreadHidden(params.threadId)) throw new Error("会话不存在");
    await store.upsertThread(historical);
  }
  return { thread: await store.updateThread(params.threadId, body) };
});

app.post('/api/threads/:threadId/pin',async request=>{
  const {threadId}=request.params as {threadId:string};
  const {pinned}=z.object({pinned:z.boolean()}).parse(request.body);
  if(threadAgent(threadId)!=='codex'){
    await managedThread(threadId);await store.setThreadPinned(threadId,pinned);
    hub.publish({type:'thread.read-state.changed'},false);
    return {ok:true,pinned};
  }
  await codex.request('thread/section/move',{threadId,sectionId:pinned?PINNED_SECTION_ID:null});
  return {ok:true,pinned};
});

const goalEdits=new Set<string>();
app.patch('/api/threads/:threadId/goal',async (request,reply)=>{
  const {threadId}=request.params as {threadId:string};
  assertControllableThread(threadId);
  const {expectedObjective,...body}=z.object({expectedObjective:z.string().max(200000).optional(),objective:z.string().trim().min(1).max(200000).optional(),status:z.enum(['active','paused','complete']).optional(),maxRounds:z.number().int().min(1).max(200).optional(),durationMs:z.number().int().min(60_000).max(24*60*60_000).optional()}).refine(value=>value.objective!==undefined||value.status!==undefined).parse(request.body);
  await assertProjectAccess(undefined,threadId);
  if(threadAgent(threadId)!=='codex'){
    if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed(threadAgent(threadId)))throw Error('此助手的公网访问已关闭');
    if(usesGatewayGoal(threadAgent(threadId))){
      if(goalEdits.has(threadId))return reply.code(409).send({error:'目标正在更新，请稍后重试'});
      goalEdits.add(threadId);
      try{
        const current=gatewayGoals.get(threadId);
        if(body.objective!==undefined&&expectedObjective!==undefined){
          const original=current&&current.status!=='complete'?current.objective:'';
          if(original!==expectedObjective)return reply.code(409).send({error:'目标已更改，请核对最新内容后再保存'});
        }
        const saved=await gatewayGoals.save(threadId,body);
        const pub=toPublicGoal(saved);
        if(saved.status==='complete'&&current&&current.status!=='complete'){
          hub.publish({type:'goal.completed',threadId,title:'目标已结束',text:pub.objective,status:'complete',timeUsedSeconds:pub.timeUsedSeconds,eventId:`goal-completed:${threadId}:${saved.goalId}`});
        }
        hub.publish({type:'goal.changed',threadId});
        return {goal:pub};
      }finally{goalEdits.delete(threadId);}
    }
    if(!sessions.agents.control)throw Error('执行器尚未提供会话控制，请更新网关');
    return sessions.agents.control(threadId,{kind:'goal',...body});
  }
  if(goalEdits.has(threadId))return reply.code(409).send({error:'目标正在更新，请稍后重试'});
  goalEdits.add(threadId);
  try{
    if(body.objective!==undefined&&expectedObjective!==undefined){
      const current=await codexGoalSnapshot.forEdit(threadId);
      if(current===null)return reply.code(503).send({error:'暂时无法核对目标，请稍后重试'});
      if(current&&current.status!=='complete'&&body.objective===current.objective&&!body.status)return {goal:current};
      const original=current&&current.status!=='complete'?current.objective:'';
      if(original!==expectedObjective)return reply.code(409).send({error:'目标已更改，请核对最新内容后再保存'});
    }
    await sessions.cancelCapacityWork(threadId);
    if(body.status==='active')await huddleDelivery.beforeGoalResume(threadId);
    const result=await codex.request('thread/goal/set',{threadId,...body}) as {goal:CodexGoal};
    codexGoalSnapshot.saved(threadId,result.goal);
    return {goal:result.goal};
  }finally{goalEdits.delete(threadId);}
});

const automationEdit=z.object({name:z.string().trim().min(1).max(200).optional(),prompt:z.string().trim().min(1).max(200000).optional(),
  status:z.enum(['ACTIVE','PAUSED']).optional(),threadId:z.string().min(1).max(160).optional(),
  model:z.string().trim().min(1).max(2000).optional(),effort:z.string().max(100).optional(),
  schedule:automationScheduleSchema.optional()}).strict();
const automations=new HarnessAutomations({
  threads:async()=>{
    const desktop=await agyDesktopSessions.listAsync();
    const base=store.threads;
    const seen=new Set(base.map(t=>t.id));
    const extra=desktop
      .map(session=>session.thread)
      .filter(thread=>!seen.has(thread.id)&&!store.isThreadHidden(thread.id)&&!sessions.agents.owns(thread.id));
    return extra.length?[...base,...extra]:base;
  },
  harnessOf:sidebarHarness,
  recoverNativeZcode:async(task,requestId)=>{
    // A persisted receipt prevents a second send after a lost acknowledgement/restart.
    if(await sessions.receipts.get(requestId))return;
    const model=`zcode::${encodeURIComponent(task.modelSelection.providerId)}/${encodeURIComponent(task.modelSelection.modelId)}`;
    if(!(await zcodeFailedDispatchesAsync()).some(current=>current.runId===task.runId))return;
    const projectPath=await assertProjectAccess(task.workspacePath);
    await validateAgentModel(model);
    const settings={requestId,projectPath,model,effort:task.modelSelection.options.reasoningLevel,
      mode:task.mode==='plan'?'plan' as const:'default' as const,
      permission:task.mode==='yolo'?'full' as const:task.mode==='edit'?'auto' as const:'ask' as const};
    await sessions.handleClientCommand({type:'thread.start',...settings,initialText:task.prompt});
    app.log.info({automationId:task.automationId,runId:task.runId,requestId,threadId:(await sessions.receipts.get(requestId))?.threadId},'ZCode native selection failed before dispatch; resumed through direct transport');
  },
  target:async id=>{
    const harness=sidebarHarness(id);
    const thread=store.visibleThread(id)||(threadAgent(id)==='codex'?await managedThread(id).catch(()=>undefined)
      :harness==='agy-desktop'?(await agyDesktopSessions.readAsync(id,undefined,{threadOnly:true}))?.thread:undefined);
    if(!thread||thread.readOnly||thread.subagent||thread.ephemeral||thread.source==='cloudCodex')return;
    const metadata=store.readAgentMeta(id)||{};
    const isCodex=threadAgent(id)==='codex';
    const liveStatus=isCodex||harness==='agy-desktop'?(await currentThreadStatus(id,store.recentEventsForThread(id))==='running'?'running' as const:'idle' as const):thread.status;
    if(isCodex)return {...thread,...await desktopThreadSettings(id),status:liveStatus};
    return {...thread,...await sessions.agents.settings(id),status:liveStatus,sessionId:metadata.session};
  },
  run:async(task,requestId)=>{
    assertControllableThread(task.threadId);
    const projectPath=await assertProjectAccess(undefined,task.threadId,sidebarHarness(task.threadId)==='agy-desktop');
    const settings:{model?:string;effort?:string}=(threadAgent(task.threadId)==='codex'?await desktopThreadSettings(task.threadId):await sessions.agents.settings(task.threadId))||{};
    await validateAgentModel(settings.model,task.threadId,true);
    const escape=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    const text=`<heartbeat>\n<automation_id>${task.id}</automation_id>\n<current_time_iso>${new Date(task.pendingRunAt||task.nextRunAt).toISOString()}</current_time_iso>\n<instructions>${escape(task.prompt)}</instructions>\n</heartbeat>`;
    // A scheduled run inherits the target session's access, never the
    // scheduler process's own permissions.
    const sessionSettings=threadAgent(task.threadId)==='codex'?undefined:await sessions.agents.settings(task.threadId);
    const saved=threadAgent(task.threadId)==='codex'?undefined:sessionSettings?.permission??store.readAgentMeta(task.threadId)?.permission;
    const permission=threadAgent(task.threadId)==='codex'?undefined:saved==='full'||saved==='auto'?saved:'ask';
    const subagentPolicy=sessionSettings?.subagentPolicy;
    await sessions.handleClientCommand({type:'turn.start',threadId:task.threadId,requestId,projectPath,model:settings.model,effort:settings.effort,text,...(permission?{permission}:{}),...(subagentPolicy?{subagentPolicy}:{})});
  },
});
await automations.start();
app.addHook('onClose',async()=>automations.close());
const automationHarness=z.enum(['codex','claude','antigravity','agy-desktop','grok','deepseek','hermes','opencode','zcode','pi','commandcode','acp']);
const automationVisible=(harness:string)=>{
  const agent=automationHarness.safeParse(harness);
  return agent.success&&publicAgentAllowed(agent.data==='agy-desktop'?'antigravity':agent.data);
};
const publicAutomationAllowed=async(request:FastifyRequest,options:{id?:string;threadId?:string})=>{
  if(!isPublicProxyRequest(request.headers))return true;
  if(options.threadId&&!automationVisible(sidebarHarness(options.threadId)))return false;
  if(options.id){
    const listed=await automations.list().catch(()=>null);
    const row=listed?.automations.find((item:{id?:string;harness?:string})=>item.id===options.id);
    if(!row?.harness||!automationVisible(row.harness))return false;
  }
  return true;
};
app.get('/api/automations',async request=>{
  const query=z.object({harness:automationHarness.optional()}).parse(request.query);
  const remote=isPublicProxyRequest(request.headers);
  if(remote&&query.harness&&!automationVisible(query.harness))throw Error('此助手的公网访问已关闭');
  const result=await automations.list(query.harness);
  if(!remote)return result;
  return {...result,automations:result.automations.filter(row=>automationVisible(row.harness)),
    errors:result.errors.filter(row=>automationVisible(row.harness))};
});
app.get('/api/automations/targets',async request=>{
  const query=z.object({q:z.string().trim().max(200).default(''),limit:z.coerce.number().int().min(1).max(500).default(60),harness:automationHarness.optional()}).parse(request.query);
  const remote=isPublicProxyRequest(request.headers);
  if(remote&&query.harness&&!automationVisible(query.harness))throw Error('此助手的公网访问已关闭');
  const result=await automations.targets(query.q,query.limit,query.harness);
  return remote?{...result,threads:result.threads.filter(row=>automationVisible(row.harness))}:result;
});
app.post('/api/automations',async(request,reply)=>{
  if(isPublicProxyRequest(request.headers)&&!isPairedDeviceDailyRoute(request))return reply.code(403).send({error:'公网代理不能修改定时任务'});
  if(!await requireAdminOrPairedDevice(request,reply))return;
  const body=automationEdit.parse(request.body);
  if(!await publicAutomationAllowed(request,{threadId:body.threadId}))return reply.code(403).send({error:'此助手的公网访问已关闭'});
  if(body.threadId)assertControllableThread(body.threadId);
  return {automation:await automations.save(undefined,body)};
});
app.patch('/api/automations/:id',async(request,reply)=>{
  if(isPublicProxyRequest(request.headers)&&!isPairedDeviceDailyRoute(request))return reply.code(403).send({error:'公网代理不能修改定时任务'});
  if(!await requireAdminOrPairedDevice(request,reply))return;
  const id=(request.params as {id:string}).id;
  const body=automationEdit.parse(request.body);
  if(!await publicAutomationAllowed(request,{id,threadId:body.threadId}))return reply.code(403).send({error:'此助手的公网访问已关闭'});
  if(body.threadId)assertControllableThread(body.threadId);
  return {automation:await automations.save(id,body)};
});
app.delete('/api/automations/:id',async(request,reply)=>{
  if(isPublicProxyRequest(request.headers)&&!isPairedDeviceDailyRoute(request))return reply.code(403).send({error:'公网代理不能修改定时任务'});
  if(!await requireAdminOrPairedDevice(request,reply))return;
  const id=(request.params as {id:string}).id;
  if(!await publicAutomationAllowed(request,{id}))return reply.code(403).send({error:'此助手的公网访问已关闭'});
  await automations.delete(id);return {ok:true};
});
app.post('/api/automations/:id/run',async(request,reply)=>{
  if(isPublicProxyRequest(request.headers)&&!isPairedDeviceDailyRoute(request))return reply.code(403).send({error:'公网代理不能运行定时任务'});
  if(!await requireAdminOrPairedDevice(request,reply))return;
  const {id}=z.object({id:z.string().min(1).max(200)}).parse(request.params);
  if(!await publicAutomationAllowed(request,{id}))return reply.code(403).send({error:'此助手的公网访问已关闭'});
  const body=z.object({requestId:z.string().uuid(),expectedUpdatedAt:z.number().int().nonnegative()}).strict().parse(request.body);
  return automations.runNow(id,body.requestId,body.expectedUpdatedAt);
});

app.post('/api/threads/:threadId/goal/continue',async(request,reply)=>{
  const {threadId}=request.params as {threadId:string};
  assertControllableThread(threadId);
  const body=z.object({...projectFields,requestId:z.string().min(1).max(160)}).strict().parse(request.body);
  await validateAgentModel(body.model,threadId);
  body.projectPath=await assertProjectAccess(body.projectPath,threadId);
  const viaPublic=isPublicProxyRequest(request.headers);
  if(threadAgent(threadId)!=='codex'){
    if(viaPublic&&!publicAgentAllowed(threadAgent(threadId)))throw Error('此助手的公网访问已关闭');
    if(usesGatewayGoal(threadAgent(threadId))){
      const current=gatewayGoals.get(threadId);
      if(!current||current.status==='complete')throw Error('当前没有可继续的目标');
      let result:unknown;
      await sessions.receipts.run({type:'goal.continue',threadId,...body},async()=>{
        const saved=await gatewayGoals.save(threadId,{status:'active'});
        hub.publish({type:'goal.changed',threadId});
        autoContinueState.retryAfter.delete(threadId);
        result={goal:toPublicGoal(saved)};
      },()=>{});
      return reply.code(202).send({...result as object,request:await sessions.receipts.get(body.requestId)});
    }
    if(!sessions.agents.control)throw Error('执行器尚未提供会话控制，请更新网关');
    let result:unknown;
    await sessions.receipts.run({type:'goal.continue',threadId,...body},async()=>{result=await sessions.agents.control!(threadId,{kind:'goal',status:'active',model:body.model,effort:body.effort,permission:body.permission,mode:body.mode});},()=>{});
    return reply.code(202).send({...result as object,request:await sessions.receipts.get(body.requestId)});
  }
  await sessions.handleClientCommand({type:'turn.start',threadId,...body,text:'',continueGoal:true},viaPublic);
  // The write above changed Codex's goal database; answer with a post-write
  // refresh instead of the (up to 3s stale) background snapshot.
  await codexGoalSnapshot.refreshNow();
  const goal=codexGoalSnapshot.goals().get(threadId);
  return reply.code(202).send({request:await sessions.receipts.get(body.requestId),goal});
});

async function managedThread(threadId:string):Promise<ThreadRecord>{
  assertControllableThread(threadId);
  const threads=store.threads;
  // Native aliases stay within their harness. Keep the desktop visibility
  // checks, but don't wait for unrelated catalogs to authorize one session.
  const sources=nativeSidebarAgents(threadAgent(threadId));
  const active=threads.filter(row=>sessions.ownsThread(row.id)).map(row=>row.id);
  const thread=(await listThreadsWithCodexHistory(threads,false,active,sources)).find(row=>row.id===threadId);
  if(!thread||thread.readOnly||thread.source==='cloudCodex')throw new Error('本地会话不存在或不支持此操作');
  return thread;
}
app.get('/api/thread-sections',async(request,reply)=>{
  if(replyDirectReadPermit(request,reply))return;
  return {sections:await desktopThreadSections()};
});
app.post('/api/threads/:threadId/move',async request=>{
  const {threadId}=z.object({threadId:z.string().min(1)}).parse(request.params);
  await managedThread(threadId);
  if(threadAgent(threadId)!=='codex')throw new Error('此助手暂不支持移动项目或分区');
  const body=z.union([z.object({projectPath:z.string().min(1)}).strict(),z.object({sectionId:z.string().min(1).nullable()}).strict()]).parse(request.body);
  if('projectPath' in body){
    const cwd=await assertProjectAccess(body.projectPath);
    await codex.request('thread/settings/update',{threadId,cwd});
    await store.upsertThread({id:threadId,projectPath:cwd});
  }else{
    if(body.sectionId!==null&&!(await desktopThreadSections()).some(section=>section.id===body.sectionId))throw new Error('分区不存在，请刷新后重试');
    await codex.request('thread/section/move',{threadId,sectionId:body.sectionId});
  }
  return {ok:true};
});
app.post('/api/threads/:threadId/unread',async request=>{
  const {threadId}=z.object({threadId:z.string().min(1)}).parse(request.params);
  await managedThread(threadId);
  const native=await readCodexThreadCompletion(threadId).catch(()=>0);
  const completedAt=await store.markThreadUnreadAsync(threadId,Math.max(native,Date.now()));
  hub.publish({type:'thread.read-state.changed'},false);
  return {ok:true,unread:true,completedAt};
});
app.get('/api/threads/archived',async(request,reply)=>{
  if(replyDirectReadPermit(request,reply))return;
  const {agent}=z.object({agent:z.string().optional()}).parse(request.query);
  const [stored,desktop]=await Promise.all([store.archivedThreads(),desktopArchivedThreads()]);
  const threads=[...new Map([...stored,...desktop].map(thread=>[thread.id,thread])).values()];
  return {threads:threads.filter(thread=>!agent||sidebarHarness(thread.id)===agent).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).map(thread=>({...thread,harness:sidebarHarness(thread.id)}))};
});
const closingThreads=new Set<string>();
app.post('/api/threads/:threadId/unarchive',async(request,reply)=>{
  const {threadId}=z.object({threadId:z.string().min(1)}).parse(request.params);
  assertControllableThread(threadId);
  if(closingThreads.has(threadId))return reply.code(409).send({error:'会话正在关闭，请稍后刷新'});
  closingThreads.add(threadId);
  try{
    const thread=(await desktopArchivedThreads(threadId)).find(row=>row.id===threadId)??(await store.archivedThreads(threadId))[0];
    if(!thread)throw new Error('归档会话不存在');
    if(threadAgent(threadId)==='codex'&&thread.closureKind!=='gatewayClosed')await codex.request('thread/unarchive',{threadId});
    await store.restoreThread(threadId);
    return {ok:true,threadId,archived:false};
  }finally{closingThreads.delete(threadId);}
});
// 手动把已结束工作流步骤的原隐藏会话转入聊天：仅在该次明确动作内恢复
// store 可见性（hidden_threads），tasks.hidden 与 run.closed 原样保留，
// 不重开 peer 寻址、不发送任何消息；之后沿用原 turn.start/subscribe。
app.post('/api/threads/:threadId/open-workflow',async(request,reply)=>{
  const {threadId}=z.object({threadId:z.string().min(1).max(256)}).parse(request.params);
  const {runId,nodeId}=z.object({runId:z.string().trim().min(1).max(256),nodeId:z.string().trim().min(1).max(256)}).strict().parse(request.body);
  assertControllableThread(threadId);
  if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed(threadAgent(threadId)))throw Error('此助手的公网访问已关闭');
  if(closingThreads.has(threadId))return reply.code(409).send({error:'会话正在关闭，请稍后刷新'});
  closingThreads.add(threadId);
  try{
    const projects=await listProjects(config);
    const linked=crossHarnessTasks?.linked(threadId);
    if(!linked||linked.childId!==threadId||linked.workflowRunId!==runId||linked.workflowNodeId!==nodeId||linked.parentId!==crossHarnessTasks!.workflowRunScope(runId))throw Error('工作流步骤绑定不存在或已变更');
    if(!crossHarnessTasks!.workflowRunClosed(runId))throw Error('工作流运行尚未结束，不能转入聊天');
    const thread=store.findStoredThread(threadId);
    if(!thread)throw Error('原会话不存在或已归档');
    if(thread.readOnly||thread.closureKind||thread.ephemeral)throw Error('原会话不可用，不能转入聊天');
    if(!thread.projectPath||!linked.projectPath||dagNormalizeProject(thread.projectPath)!==dagNormalizeProject(linked.projectPath))throw Error('原会话项目与工作流步骤不一致');
    if(!projects.some(project=>dagNormalizeProject(project.path)===dagNormalizeProject(linked.projectPath)))throw Error('原会话项目未授权');
    if(store.isThreadHidden(threadId))await store.restoreThread(threadId);
    return {ok:true,threadId};
  }finally{closingThreads.delete(threadId);}
});
async function subagentClosePreview(threadId:string){
  const linked=crossHarnessTasks?.linked(threadId);
  if(linked){
    const task=await crossHarnessTasks!.inspect(linked.id);
    const thread=await managedThread(threadId);
    const subagent={parentThreadId:linked.parentId,role:'跨助手',nickname:linked.name||'',preset:linked.name||'',task:cleanTaskDisplayName(thread.title)||linked.name||'',harness:threadAgent(threadId),model:linked.model,effort:linked.effort||''};
    return {thread:{...thread,subagent},threadId,status:task.state,running:task.state==='running',canArchive:['completed','failed','interrupted'].includes(task.state),subagent};
  }
  if(threadAgent(threadId)==='zcode')return zcodeSubagents.preview(threadId);
  if(threadAgent(threadId)==='deepseek'){
    const native=(await deepseekNativeSessions.list()).find(row=>row.thread.id===threadId);
    // Native DSH children are ordinary sessions with parentSession set; only a
    // delegated run may be closed through this path.
    if(!native?.thread.subagent?.parentThreadId)throw Error('只能关闭有明确父会话的本地子代理');
    const running=native.thread.status==='running'||sessions.ownsThread(threadId);
    return {thread:native.thread,threadId,status:native.thread.status,running,
      canArchive:!running&&['idle','completed','interrupted','error'].includes(native.thread.status),subagent:native.thread.subagent};
  }
  const thread=await managedThread(threadId);
  if(threadAgent(threadId)!=='codex'||!thread.subagent?.parentThreadId)throw Error('只能关闭有明确父会话的本地子代理');
  const result=await codex.request('thread/read',{threadId,includeTurns:false}) as {thread?:{status?:string|{type?:string}}};
  const status=typeof result.thread?.status==='string'?result.thread.status:result.thread?.status?.type||'unknown';
  await sessions.currentThreadStatus(threadId,store.recentEventsForThread(threadId));
  const running=status==='active'||sessions.ownsThread(threadId)||codexGoalSnapshot.goals().get(threadId)?.status==='active';
  return {thread,threadId,status,running,canArchive:subagentCanArchive(status,running),subagent:thread.subagent};
}
app.get('/api/threads/:threadId/close-preview',async request=>{
  const {threadId}=z.object({threadId:z.string().min(1).max(256)}).parse(request.params);
  const {thread,...preview}=await subagentClosePreview(threadId);return preview;
});
app.post('/api/threads/:threadId/close',async(request,reply)=>{
  const {threadId}=z.object({threadId:z.string().min(1).max(256)}).parse(request.params);
  const {stopRunning,parentThreadId}=z.object({stopRunning:z.boolean(),parentThreadId:z.string().min(1).max(256)}).strict().parse(request.body);
  if(closingThreads.has(threadId))return reply.code(409).send({error:'子代理正在关闭，请稍后刷新'});
  closingThreads.add(threadId);
  try{
    const linked=crossHarnessTasks?.linked(threadId);
    if(linked){
      if(linked.parentId!==parentThreadId)return reply.code(409).send({error:'子任务所属会话已改变，请刷新后重试'});
      const task=await crossHarnessTasks!.inspect(linked.id);
      if(task.state==='running'||task.state==='waiting_approval'){
        if(!stopRunning)return reply.code(409).send({error:'子任务仍在运行，请确认停止后再关闭'});
        await crossHarnessTasks!.stop(linked.id);
      }
      const latest=await crossHarnessTasks!.inspect(linked.id);
      if(!['completed','failed','interrupted'].includes(latest.state))return reply.code(409).send({error:'尚未确认子任务停止，请稍后刷新'});
      await crossHarnessTasks!.hide(linked.id);
      hub.publish({type:'thread.history.changed',threadId},false);
      return {ok:true,threadId,closed:true,archived:false,closureKind:'gatewayClosed',closedThreadIds:[threadId]};
    }
    const saved=(await store.archivedThreads(threadId))[0];
    if(saved?.subagent?.parentThreadId===parentThreadId)
      return {ok:true,threadId,closed:true,archived:saved.closureKind!=='gatewayClosed',...(saved.closureKind?{closureKind:saved.closureKind}:{})};
    let preview=await subagentClosePreview(threadId);
    if(preview.subagent.parentThreadId!==parentThreadId||parentThreadId===threadId)return reply.code(409).send({error:'子代理所属会话已改变，请刷新后重试'});
    if(preview.running){
      if(!stopRunning)return reply.code(409).send({error:'子代理仍在运行，请确认停止该子代理后再关闭'});
      if(threadAgent(threadId)==='zcode')await zcodeSubagents.stopTree(threadId);
      else if(threadAgent(threadId)==='deepseek'){
        // The desktop owns a running DSH child; only its in-process bridge can
        // stop it. The native watcher then reports the terminal state.
        await sessions.handleClientCommand({type:'turn.interrupt',threadId});
      }else await interruptCodexThread(threadId);
      for(let attempt=0;attempt<10;attempt++){
        preview=await subagentClosePreview(threadId);
        if(preview.canArchive)break;
        await new Promise(resolve=>setTimeout(resolve,200));
      }
    }
    if(!preview.canArchive)return reply.code(409).send({error:'尚未确认子代理停止，未归档，请稍后刷新'});
    if(threadAgent(threadId)==='zcode'){
      const tree=await zcodeSubagents.tree(threadId);
      if(!(await zcodeSubagents.preview(threadId)).canArchive)return reply.code(409).send({error:'子代理状态已改变，请刷新后重试'});
      await store.closeSubagents(tree);
      hub.publish({type:'thread.history.changed',threadId},false);
      return {ok:true,threadId,closed:true,archived:false,closureKind:'gatewayClosed',closedThreadIds:tree.map(row=>row.id)};
    }
    if(threadAgent(threadId)==='deepseek'){
      // DSH keeps its own session files; like ZCode, closing only hides the
      // gateway's view and leaves the native transcript untouched.
      const native=(await deepseekNativeSessions.list()).filter(row=>row.thread.id===threadId||row.thread.subagent?.parentThreadId===threadId).map(row=>row.thread);
      await store.closeSubagents(native);
      hub.publish({type:'thread.history.changed',threadId},false);
      return {ok:true,threadId,closed:true,archived:false,closureKind:'gatewayClosed',closedThreadIds:native.map(row=>row.id)};
    }
    store.sessionUsage?.observeThread(preview.thread);
    await usageReader.capture(threadId);
    const result=await archiveOrCloseSubagent(preview.thread,{
      request:(method,params)=>codex.request(method,params),
      list:()=>listThreadsWithCodexHistory(store.threads),
      inspect:subagentClosePreview,
      saveClosed:threads=>store.closeSubagents(threads),
    });
    if(result.archived)await store.archiveThread(threadId,preview.thread);
    return {ok:true,threadId,...result};
  }finally{closingThreads.delete(threadId);}
});
app.post('/api/threads/:threadId/archive',async(request,reply)=>{
  const {threadId}=z.object({threadId:z.string().min(1).max(256)}).parse(request.params);
  assertControllableThread(threadId);
  if(closingThreads.has(threadId))return reply.code(409).send({error:'会话正在关闭，请稍后刷新'});
  closingThreads.add(threadId);
  try{
    const saved=(await store.archivedThreads(threadId))[0];
    if(saved&&saved.closureKind!=='gatewayClosed')return {ok:true,threadId,archived:true};
    if(saved&&threadAgent(threadId)!=='codex')return {ok:true,threadId,archived:false,closureKind:'gatewayClosed'};
    // Gateway-only closures are hidden from managedThread. Keep the saved
    // marker intact until the native archive has actually succeeded.
    const thread=saved??await managedThread(threadId);
    if(saved&&(saved.readOnly||saved.ephemeral||saved.source==='cloudCodex'||saved.source==='cloudSnapshot'))
      throw new Error('本地会话不存在或不支持此操作');
    if(saved&&(await desktopArchivedThreads(threadId)).some(row=>row.id===threadId)){
      await store.archiveThread(threadId,{...saved,closureKind:undefined});
      return {ok:true,threadId,archived:true};
    }
    let status:string|undefined=thread.status==='running'?'active':'idle';
    if(threadAgent(threadId)==='codex'){
      const before=codex.connectionState();
      try{
        const result=await codex.request('thread/read',{threadId,includeTurns:false}) as {thread?:{status?:string|{type?:string}}};
        status=typeof result.thread?.status==='string'?result.thread.status:result.thread?.status?.type;
      }catch(error){
        if(!before.initialized||status==='active'||!await missingDesktopThread(threadId,error,()=>codex.request('config/read',{includeLayers:true})))throw error;
        const after=codex.connectionState(),stored=saved??store.findStoredThread(threadId);
        if(!after.initialized||before.generation!==after.generation||!stored||stored.readOnly||stored.ephemeral||
          (!saved&&store.isThreadHidden(threadId))||stored.status==='running'||sessions.ownsThread(threadId)||codexGoalSnapshot.goals().get(threadId)?.status==='active')throw error;
        if(!saved)await store.closeSubagents([stored]);
        return {ok:true,threadId,archived:false,closureKind:'gatewayClosed'};
      }
    }
    if(sessions.ownsThread(threadId)||status==='active'||codexGoalSnapshot.goals().get(threadId)?.status==='active')
      return reply.code(409).send({error:thread.subagent?'子代理仍在运行，请先停止该子代理再关闭':'会话仍在运行，请先停止再归档'});
    if(status!=='idle'&&status!=='notLoaded')return reply.code(409).send({error:'暂时无法确认会话状态，请刷新后重试'});
    if(threadAgent(threadId)==='codex'){
      store.sessionUsage?.observeThread(thread);
      await usageReader.capture(threadId);
      try{await codex.request('thread/archive',{threadId});}
      catch(error){
        if(!isCrossVolumeArchiveError(error))throw error;
        if(!saved)await store.closeSubagents([thread]);
        return {ok:true,threadId,archived:false,closureKind:'gatewayClosed'};
      }
    }
    await store.archiveThread(threadId,{...thread,closureKind:undefined});
    return {ok:true,threadId,archived:true};
  }finally{closingThreads.delete(threadId);}
});

app.delete("/api/threads/:threadId", async (request) => {
  const params = request.params as { threadId: string };
  if(threadAgent(params.threadId)==='codex')await usageReader.capture(params.threadId);
  if(threadAgent(params.threadId)==='antigravity')await sessions.agents.forget(params.threadId);
  await store.deleteThread(params.threadId);
  return { ok: true };
});

const approvalReads=new Map<string,Promise<Awaited<ReturnType<typeof readCodexQuestionEvents>>[]>>();
app.get("/api/approvals", {compress:historyCompression}, async request => {
  const threadId=z.object({threadId:z.string().optional()}).parse(request.query).threadId;
  await sessions.reconcileApprovalMirrors();
  if(threadId&&isCloudSnapshot(threadId))return {approvals:[]};
  const resolvedIds=store.approvals.filter(item=>item.status!=='pending'&&(!item.id.startsWith('desktop-question:')||item.method==='desktop/questionReply')).map(item=>item.id);
  // Only revisit conversations with a known pending asynchronous prompt. This
  // recovers missed cross-thread notices without scanning every rollout.
  const questionThreads=threadId?new Set([threadId]):store.desktopQuestionThreadIds();
  for(const id of questionThreads){
    if(threadId&&threadAgent(id)==='codex')continue;
    if(!pendingDesktopQuestions(id,store.recentEventsForThread(id),resolvedIds).length)questionThreads.delete(id);
  }
  const ids=[...questionThreads];
  const key=ids.length?JSON.stringify([readFlightIdentity(request),isPublicProxyRequest(request.headers),threadId,ids]):'';
  let read=approvalReads.get(key);
  if(!read&&ids.length){
    read=Promise.all(ids.map(id=>readCodexQuestionEvents(id))).finally(()=>approvalReads.delete(key));
    approvalReads.set(key,read);
  }
  const histories=read?await read:[];
  const currentResolved=!read?resolvedIds:store.approvals.filter(item=>item.status!=='pending'&&(!item.id.startsWith('desktop-question:')||item.method==='desktop/questionReply')).map(item=>item.id);
  const desktop=histories.flatMap((events,i)=>pendingDesktopQuestions(ids[i],events,currentResolved));
  const pendingIds=new Set(desktop.map(item=>item.id));
  const approvals=store.approvals.filter(item=>(!threadId||item.threadId===threadId)&&!pendingIds.has(item.id)&&!(item.status==='pending'&&sessions.isApprovalBeingPrepared(item.id)));
  // The thread poll reconciles decisions. Android matches MCP mirrors by
  // method and turn; pending prompts and the audit list need the full record.
  return {approvals:[...approvals.map(item=>{
    if(!threadId||item.status==='pending')return item;
    const {id,threadId:owner,status,method,turnId,approvalType}=item;
    return {id,threadId:owner,status,method,turnId,approvalType};
  }),...desktop]};
});

app.post('/api/approvals/:approvalId/answer',async(request)=>{
  const {approvalId}=request.params as {approvalId:string};
  const approval=store.approvals.find(item=>item.id===approvalId);
  if(isPublicProxyRequest(request.headers)&&approval&&!publicAgentAllowed(threadAgent(approval.threadId)))throw new Error('此助手的公网访问已关闭');
  const body=z.object({threadId:z.string().optional(),answers:z.record(z.string(),z.object({answers:z.array(z.string().max(20000)).length(1)}))}).parse(request.body);
  if(approvalId.startsWith('desktop-question:')){
    const threadId=body.threadId;
    if(!threadId||threadAgent(threadId)!=='codex')throw new Error('无效的 Codex 会话');
    const events=await readCodexQuestionEvents(threadId);
    const pending=pendingDesktopQuestions(threadId,events,store.approvals.filter(item=>item.status!=='pending'&&(!item.id.startsWith('desktop-question:')||item.method==='desktop/questionReply')).map(item=>item.id)).find(item=>item.id===approvalId);
    if(!pending)throw new Error('问题已处理或不再可用，请刷新会话');
    const questions=JSON.parse(pending.detail||'{}').questions as {id:string;question:string}[];
    if(Object.keys(body.answers).length!==questions.length||questions.some(item=>!body.answers[item.id]?.answers[0]?.trim()))throw new Error('请回答所有问题');
    const text=formatDesktopQuestionReply(approvalId,pending.detail||'{}',body.answers);

    const lifecycle=events.filter(event=>event.type==='turn.started'||event.type==='turn.completed').at(-1);
    if(await currentThreadStatus(threadId,events)==='running'&&lifecycle?.type==='turn.started'&&lifecycle.turnId){
      await codex.request('turn/steer',{threadId,expectedTurnId:lifecycle.turnId,input:[{type:'text',text,text_elements:[]}]});
    }else{
      const cwd=await assertProjectAccess(undefined,threadId);
      await codex.request('turn/start',{threadId,cwd,input:[{type:'text',text,text_elements:[]}],approvalPolicy:'on-request',approvalsReviewer:'user',sandboxPolicy:{type:'workspaceWrite'}});
    }
    await store.addApproval({...pending,method:'desktop/questionReply'});
    await store.resolveApproval(approvalId,'accept');
    hub.publish({type:'approval.resolved',threadId,approvalId,decision:'accept'});
    return {ok:true};
  }
  await sessions.answerQuestions(approvalId,body.answers);return {ok:true};
});

app.post("/api/approvals/:approvalId/resolve", async (request) => {
  const params = request.params as { approvalId: string };
  const approval=store.approvals.find(item=>item.id===params.approvalId);
  if(isPublicProxyRequest(request.headers)&&approval&&!publicAgentAllowed(threadAgent(approval.threadId)))throw new Error('此助手的公网访问已关闭');
  const body = resolveApprovalSchema.parse(request.body);
  await sessions.resolveApproval(params.approvalId, body.decision);
  return { ok: true };
});

registerProjectCreationRoutes(app,{config,hub});

registerWorkspaceRoutes(app,{config,localTerminal,store,contentTypeFor});
registerNetworkRoutes(app);

app.get("/preview/proxy", async (request, reply) => {
  const parsed = proxyQuerySchema.safeParse(request.query);
  if (!parsed.success) {
    return reply.code(400).send({ error: "预览地址格式无效" });
  }
  return handleLegacyPreviewProxy(reply, parsed.data.url, {
    gatewayPorts: () => {
      const addr = app.server.address();
      const boundPort = addr && typeof addr === "object" ? addr.port : 0;
      return [config.port, boundPort];
    },
    forbiddenControlPorts: () => {
      const localConsolePort = Number(process.env.LOCAL_CONSOLE_UI_PORT || 25818);
      let mcpPort = 0;
      if (geminiMcp?.address) {
        try { mcpPort = Number(new URL(geminiMcp.address).port); } catch {}
      }
      return [localConsolePort, publicEntryPort ?? 0, mcpPort];
    },
  });
});

app.get("/api/settings/user", async () => ({
  settings: await readUserSettings(),
}));
app.get('/api/settings/public-access',async()=>({publicAccess:await readPublicAccessSettings()}));
app.put('/api/settings/public-access/config',async(request,reply)=>{
  if(!await requireAdmin(request,reply,{localOnly:true,localMessage:'请在本机控制台设置连接地址',message:'需要管理员权限才能修改公网连接配置'}))return;
  const body=z.object({password:z.string().min(6).max(128).optional(),publicUrl:z.string().max(2048).optional()}).strict().parse(request.body);
  try{return {publicAccess:await updatePublicAccessSettings(body)};}
  catch(error){if(isSanitizableSystemError(error))return reply.code(400).send({error:'公网访问配置暂不可用'});throw error;}
});
app.put('/api/settings/public-access/password',async(request,reply)=>{
  if(!await requireAdmin(request,reply,{message:'需要管理员权限才能修改公网密码'}))return;
  const {password}=z.object({password:z.string().min(6).max(128)}).parse(request.body);
  if(password.trim()!==password)throw new Error('密码首尾不能有空格');
  try{return {publicAccess:await updatePublicAccessPassword(password)};}
  catch(error){if(isSanitizableSystemError(error))return reply.code(400).send({error:'公网访问配置暂不可用'});throw error;}
});
// Fastify closes hooks in reverse order. Drain usage before stopping history workers.
app.addHook('onClose',async()=>{await closeHistoryWorkers().catch(error=>app.log.warn({error},'历史读取工作线程关闭失败'));});
const {usageReader}=registerUsageRoutes(app,{codex,hub,store,sessions,quotaService,sessionSpeedClient,crossHarnessTasks:()=>crossHarnessTasks});
registerSubagentRetention(app,{store,tasks:crossHarnessTasks,client:sessionSpeedClient,closing:closingThreads,
  busy:id=>sessions.ownsThread(id)||sessions.agents.owns(id)||codexGoalSnapshot.goals().get(id)?.status==='active'||
    followups.list(id).length>0||followups.drafts(id).length>0||store.approvals.some(a=>a.threadId===id&&a.status==='pending')});
registerModelDirectory(app,codex,sessions.agents,{agyEnabled:()=>harnessEnabled(config,'antigravity')});
const agentHealthMonitor=new AgentHealthMonitor();
// A switched-off harness must not be probed or update-checked: that is the
// whole point of turning it off.
const syncDisabledHarnesses=()=>agentHealthMonitor.setDisabled(enumerateHarnesses(config).filter(row=>!row.enabled).map(row=>row.agent));
syncDisabledHarnesses();
const agentUpdates=new AgentUpdates(agentHealthMonitor);
app.get('/api/agents/update-jobs',async()=>agentUpdates.status());
app.post('/api/agents/update',async request=>{const body=z.object({agent:z.string().max(32)}).parse(request.body);return agentUpdates.start(body.agent);});
app.get('/api/agents/updates',async request=>agentHealthMonitor.checkUpdates((request.query as any).refresh==='1'));
app.get('/api/agents/health',async request=>{
  const refresh=(request.query as any).refresh==='1';
  const viaPublic=isPublicProxyRequest(request.headers);
  const checks=Promise.allSettled([codex.status(),sessions.agents.health(refresh,viaPublic)]);
  const health=await agentHealthMonitor.enrich(checks.then(([status,agents])=>{
    const runtime=status.status==='fulfilled'?status.value:null;
    return [{agent:'codex',name:'Codex',publicAllowed:publicAgentAllowed('codex'),available:runtime?.initialized===true,installed:runtime?.cliAvailable===true||runtime?.running===true,state:runtime?.initialized?'ready':runtime?.running?'connecting':'unavailable',version:runtime?.cliVersion||'',reason:runtime?.lastError||(status.status==='rejected'?'Codex 状态读取失败':''),pendingRequests:runtime?.pendingRequests||0,supportsRestart:true,checkedAt:new Date().toISOString()},...(agents.status==='fulfilled'?agents.value:[])];
  }));
  const [,agents]=await checks;
  return {checkedAt:new Date().toISOString(),...health,error:agents.status==='rejected'?'助手状态读取失败，请重新检查':''};
});

registerHarnessRoutes(app,{config,agents:sessions.agents,watchers,syncDisabled:syncDisabledHarnesses});

app.get("/api/settings/approval-summary", async () => ({
  summary: await readApprovalPolicySummary(),
}));

registerGatewaySettings(app,config,codex,sessions);

app.put("/api/settings/user", async (request, reply) => {
  if (!await requireAdmin(request, reply, { message: "需要管理员权限才能修改系统设置" })) return;
  const body = settingsSchema.parse(request.body);
  await assertAvailableModel(codex, body.model);
  try {
    return { settings: await writeUserSettings(body) };
  } catch (error) {
    if (isSanitizableSystemError(error)) return reply.code(400).send({ error: "系统配置文件暂不可用" });
    throw error;
  }
});

app.get("/api/settings/user/raw", async (request, reply) => {
  if (!await requireAdmin(request, reply)) return;
  return { config: await readUserSettingsRaw() };
});

app.put("/api/settings/user/raw", async (request, reply) => {
  if (!await requireAdmin(request, reply, { message: "需要管理员权限才能修改系统配置" })) return;
  const body = rawSettingsSchema.parse(request.body);
  try {
    return { config: await writeUserSettingsRaw(body.content) };
  } catch (error) {
    if (isSanitizableSystemError(error)) return reply.code(400).send({ error: "系统配置文件暂不可用" });
    throw error;
  }
});

app.get("/api/codex/status", async () => ({
  codex: await codex.status(),
}));

app.get("/api/codex/compatibility", async () => ({
  compatibility: await codexCompatibilityReport(),
}));

app.get("/api/codex/upgrade-check", async () => {
  const status = await codex.status();
  return { upgrade: await checkCodexUpgrade(status.cliVersion) };
});

app.post("/api/codex/start", async () => {
  await codex.startFromUser();
  const status = await codex.status();
  hub.publish({ type: "codex.status", status: "running", detail: status.cliVersion ?? undefined });
  return { ok: true, codex: status };
});

app.post("/api/codex/restart", async () => {
  await codex.restart();
  const status = await codex.status();
  hub.publish({ type: "codex.status", status: "running", detail: status.cliVersion ?? undefined });
  return { ok: true, codex: status };
});

const geminiMcpOverride = process.env.CODEX_MOBILE_CONTROL_GEMINI_MCP_CONFIG;
const geminiMcpConfig = geminiMcpOverride || path.join(appHome(), 'gemini-mcp.json');
let geminiMcp: { address: string; close: () => Promise<void> } | undefined;
app.addHook('onReady', async () => {
  try {
    await fs.access(geminiMcpConfig);
    const { listenGeminiSubagentMcp } = await import('./services/geminiSubagentMcp.js');
    geminiMcp = await listenGeminiSubagentMcp(geminiMcpConfig, {
      huddle: {
        snapshot: () => agentBus.snapshot(),
        idleAgents: (projectPath, matches, limit) => huddleIdleMainSessions(projectPath,false,matches,limit),
        huddleExternalSend: (...args) => crossHarnessTasks!.huddleExternalSend(...args),
        huddleExternalMessages: (...args) => crossHarnessTasks!.huddleExternalMessages(...args),
      },
      tasks: crossHarnessTasks!,
      models: async () => (await crossHarnessModelCatalog(false)).models,
      validateProject: project => assertProjectAccess(project),
      // The remote peer reads and queues into the durable Gemini inbox. Every
      // call receives the one workspace it already named and validated as its
      // roots, so this connection can neither claim nor write another project's
      // exchange, and the virtual endpoint is never a sender on its own side.
      peer: {
        targets: async (parentId, projectPath, projectRoots) =>
          crossHarnessTasks!.geminiPeerTargets(parentId, projectPath, projectRoots),
        history: async (parentId, projectPath, options, projectRoots) =>
          crossHarnessTasks!.geminiPeerHistory(parentId, projectPath, options, projectRoots),
        claim: async (parentId, projectPath, options, projectRoots) =>
          crossHarnessTasks!.geminiPeerClaim(parentId, projectPath, options, projectRoots),
        send: async (parentId, projectPath, input, projectRoots) =>
          crossHarnessTasks!.geminiPeerSend(parentId, projectPath, input, projectRoots),
      },
    });
    app.log.info(`Gemini subagent MCP listening at ${geminiMcp.address}/mcp`);
  } catch (error) {
    if (!geminiMcpOverride && (error as NodeJS.ErrnoException).code === 'ENOENT' &&
      (error as NodeJS.ErrnoException).path === geminiMcpConfig) return;
    app.log.error({ error }, 'Gemini subagent MCP startup failed');
  }
});
app.addHook('preClose', async () => { await geminiMcp?.close(); });
// Register the /ws upgrade handler before listening: once /health answers,
// watcher startup must not be able to race the first websocket upgrade.
registerGatewayTransport({
  app,config,store,hub,authManager,rustGateway,remoteDesktop,followups,clientCommandSchema,
  validateAgentModel,
  assertProjectAccess,
  interruptCodexThread,
  handleClientCommand:(message,viaPublic,identity)=>sessions.handleClientCommand(message,viaPublic,false,identity),
  steer:(threadId,text,images,files,desktopTurnId,requestId,permission,model,effort)=>sessions.steer(threadId,text,images,files,desktopTurnId,requestId,permission,model,effort),
  saveReceipt:(message,work)=>sessions.receipts.run({...message,type:message.type},work,()=>{}),
  markGuided:(requestId,threadId)=>sessions.receipts.markGuided(requestId,threadId),
  markQueued:(requestId,threadId)=>sessions.receipts.markQueued(requestId,threadId),
  beginSubmission:message=>{uploadStorage.assertAvailable(message);preparingClientSubmissions++;},
  endSubmission:()=>{preparingClientSubmissions--;},
});
await app.listen({ host: '127.0.0.1', port: 0, listenTextResolver: () => `Server listening at ${rustTlsPaths ? 'https' : 'http'}://${config.host}:${config.port}` });
try{
  const bound = app.server.address();
  const upstreamPort = bound && typeof bound === 'object' ? bound.port : 0;
  if(!upstreamPort) throw new Error('Rust 网关内部端口未绑定');
  await rustGateway.start({
    host: config.host,
    port: config.port,
    upstreamPort,
    publicProxySecret,
    desktopIndexFile: desktopIndexFile(),
    commandReceiptsFile: sessions.receipts.databasePath,
    ...(rustTlsPaths ? { tls: rustTlsPaths } : {}),
  });
}catch(error){
  await app.close().catch(() => {});
  throw error;
}
let gatewaySignalClosing=false;
const onGatewaySignal=(signal:string)=>{
  try{writeSync(2,`[gateway-signal] ${new Date().toISOString()} pid=${process.pid} signal=${signal}\n`);}catch{}
  if(gatewaySignalClosing)process.exit(1);
  gatewaySignalClosing=true;
  void (async()=>{
    let timer:NodeJS.Timeout|undefined;
    try{await Promise.race([app.close(),new Promise<void>(resolve=>{timer=setTimeout(resolve,5000);})]);}catch{}
    finally{if(timer)clearTimeout(timer);}
    try {
      await store.shutdown();
    } catch (error) {
      app.log.error({err:error},'网关退出时未能写完事件或关闭状态存储');
      process.exitCode=1;
    }
    process.exit(process.exitCode??0);
  })();
};
process.on('SIGTERM',()=>onGatewaySignal('SIGTERM'));
process.on('SIGINT',()=>onGatewaySignal('SIGINT'));
process.on('SIGBREAK',()=>onGatewaySignal('SIGBREAK'));
// History discovery and CLI-host recovery can span hundreds of conversations.
// Let the listener and heartbeat serve clients while those snapshots warm up.
void hostedAgents.ready().catch(error=>app.log.warn({error},'执行器暂不可用，将自动重连'));
// Worker startup is ~500ms per lane. Boot them while the desktop reconnects so
// the first conversation open does not pay it.
void warmHistoryWorkers().catch(error=>app.log.warn({error},'历史读取线程预热失败'));
// Publish the switches before any background lane starts, so the console and
// supervisor never run one tick against a stale map after a gateway restart.
// CODEX_MOBILE_CONTROL_HARNESS_SWITCH_MIRROR=0 skips the write: profiling an
// isolated copy must not overwrite the mirror the live console reads.
if(process.env.CODEX_MOBILE_CONTROL_HARNESS_SWITCH_MIRROR!=='0')await writeHarnessSwitchMirror(config).catch(()=>{});
// A harness switched off before the restart must stay off: apply the stored
// switches to the agent-host scopes before any watcher or catalogue is mounted,
// otherwise the first message would start the host again.
for(const scope of ['zcode','opencode'] as const)sessions.agents.setScopeEnabled?.(scope,harnessEnabled(config,scope));
await watchers.mount();
if(codex.desktopApprovalStatus().bridgeConfigured)void codex.start().catch(error=>app.log.error(error,'Shared backend startup failed'));
setTimeout(()=>void usageReader.sampleQuota().catch(()=>{}),30000).unref();
setInterval(()=>void usageReader.sampleQuota().catch(()=>{}),300000).unref();
app.log.info(`Gateway listening at ${rustTlsPaths ? 'https' : 'http'}://${config.host}:${config.port}`);
app.log.info(`Config: ${serverConfigPath()}`);
app.log.info(`State: ${stateStorePath()}`);
app.log.info("Access token is stored in server.json");

async function assertProjectAccess(projectPath?: string, threadId?: string, allowProjectlessAgyDesktop = false): Promise<string> {
  const requested = projectPath || store.visibleThread(threadId)?.projectPath;
  const normalize = (value: string) => process.platform === "win32" ? canonicalProjectPath(value).toLowerCase() : canonicalProjectPath(value);
  const parent=threadId&&(store.sideParent(threadId)||(store.isEphemeral(threadId)?store.visibleThread(threadId)?.forkedFromId:undefined));
  if(parent){
    const directory=await assertProjectAccess(undefined,parent,allowProjectlessAgyDesktop);
    if(requested&&normalize(requested)!==normalize(directory))throw new Error('侧聊目录与主会话不一致');
    return directory;
  }
  if (requested && (await listProjects(config)).some(project => normalize(project.path) === normalize(requested))) return canonicalProjectPath(requested);
  // Only the directory recorded by the desktop for this exact task is auto-added.
  if (threadId) {
    const agyDesktopThread=threadAgent(threadId)==='antigravity'&&!sessions.agents.owns(threadId)
      ?(await agyDesktopSessions.listAsync(true)).find(session=>session.thread.id===threadId)?.thread
      :undefined;
    // A native desktop conversation already carries its recorded directory;
    // prefer it over the full Codex-history scan (hundreds of ms per send).
    const desktopThread = agyDesktopThread ?? (await listThreadsWithCodexHistory([], true)).find(thread => thread.id === threadId);
    if (desktopThread?.projectPath && (!requested || normalize(desktopThread.projectPath) === normalize(requested))) {
      const directory = canonicalProjectPath(desktopThread.projectPath);
      const stat = await fs.stat(directory).catch(() => null);
      if (!stat?.isDirectory()) {
        // The desktop app owns the workspace for its own conversations. A
        // temporarily unavailable folder (unplugged drive, moved directory)
        // must not block a send the desktop itself can still route.
        if (allowProjectlessAgyDesktop && threadAgent(threadId) === 'antigravity' &&
          (agyDesktopThread || (await agyDesktopSessions.isDesktopSessionAsync(threadId)))) return '';
        throw new Error('该任务的原目录已不存在或电脑当前无法访问');
      }
      await addProject(config, directory);
      hub.publish({type:'projects.changed'});
      return directory;
    }
    if (allowProjectlessAgyDesktop && !requested && !desktopThread?.projectPath && threadAgent(threadId) === 'antigravity') {
      const meta = store.readAgentMeta(threadId);
      if (agyDesktopThread || (await agyDesktopSessions.isDesktopSessionAsync(threadId)) || (!meta?.session && meta?.model?.startsWith('antigravity::desktop/'))) {
        return '';
      }
    }
  }
  throw new Error("该目录不在已连接项目或此桌面任务的原目录中");
}

function contentTypeFor(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".pdf")) return "application/pdf";
  return "text/plain; charset=utf-8";
}

async function codexCompatibilityReport() {
  const status = await codex.status();
  const sessionStats = sessions.compatibilityStats();
  const transportStats = codex.compatibilityStats();
  const recommendations: string[] = [];

  let compatibilityStatus: "ok" | "warning" | "error" = "ok";
  if (!status.cliAvailable) {
    compatibilityStatus = "error";
    recommendations.push("电脑端未找到 codex CLI，请先安装或把 codex 加入 PATH。");
  }
  if (status.cliAvailable && !status.running) {
    compatibilityStatus = maxCompatibilityStatus(compatibilityStatus, "warning");
    recommendations.push("app-server 当前未运行；启动后才能确认 initialize 握手和实时事件。");
  }
  if (status.running && !status.initialized) {
    compatibilityStatus = maxCompatibilityStatus(compatibilityStatus, "warning");
    recommendations.push("app-server 正在运行但 initialize 尚未确认，建议重启 app-server。");
  }
  if (status.pendingRequests > 0) {
    compatibilityStatus = maxCompatibilityStatus(compatibilityStatus, "warning");
    recommendations.push("存在未完成的 app-server 请求；如果长时间不变，可在手机端重启 app-server。");
  }
  if (sessionStats.totalUnknownNotifications > 0 || sessionStats.totalUnsupportedServerRequests > 0) {
    compatibilityStatus = maxCompatibilityStatus(compatibilityStatus, "warning");
    recommendations.push("发现当前适配器未覆盖的 app-server 方法，请升级 Gateway 或补充事件映射。");
  }
  if (transportStats.malformedMessages > 0) {
    compatibilityStatus = maxCompatibilityStatus(compatibilityStatus, "warning");
    recommendations.push("app-server 输出过无法解析的 JSON 行，建议检查 CLI 版本或 stderr 日志。");
  }
  if (recommendations.length === 0) {
    recommendations.push("当前 Gateway 覆盖了已知 app-server 核心事件和审批请求。");
  }

  return {
    status: compatibilityStatus,
    checkedAt: new Date().toISOString(),
    cliVersion: status.cliVersion,
    cliAvailable: status.cliAvailable,
    appServerRunning: status.running,
    initialized: status.initialized,
    initializedAt: status.initializedAt,
    pendingRequests: status.pendingRequests,
    adapter: {
      clientRequests: sessionStats.clientRequests,
      notifications: sessionStats.handledNotifications,
      serverRequests: sessionStats.handledServerRequests,
      clientCapabilities: ["experimentalApi"],
    },
    observations: {
      unknownNotifications: sessionStats.unknownNotifications,
      unsupportedServerRequests: sessionStats.unsupportedServerRequests,
      malformedMessages: transportStats.malformedMessages,
      lastMalformedAt: transportStats.lastMalformedAt,
    },
    recommendations,
  };
}

function maxCompatibilityStatus(left: "ok" | "warning" | "error", right: "ok" | "warning" | "error"): "ok" | "warning" | "error" {
  const order = { ok: 0, warning: 1, error: 2 };
  return order[left] >= order[right] ? left : right;
}

function readEventDetail(event: unknown, fallback: string): string {
  if (!event || typeof event !== "object") {
    return fallback;
  }
  const record = event as Record<string, unknown>;
  const attempt = typeof record.attempt === "number" ? `第 ${record.attempt} 次` : "";
  const delayMs = typeof record.delayMs === "number" ? `${Math.round(record.delayMs / 1000)} 秒后` : "";
  return [attempt, delayMs, fallback].filter(Boolean).join(" · ");
}
