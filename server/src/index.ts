import {registerWorkspaceRoutes} from "./routes/workspace.js";
import {readAndroidRelease} from './services/androidUpdates.js';
import {agyDesktopHost,agyDesktopUsage} from './services/agyDesktopSend.js';
import {registerThreadToolsRoutes} from './services/threadToolsRoutes.js';
import {registerAgentInstructions} from './services/agentInstructions.js';
import {DesktopBrowser,registerDesktopBrowser} from './services/desktopBrowser.js';
import {DesktopControl,registerDesktopControl,isLocalDesktopSocket} from './services/desktopControl.js';
import {registerGatewaySettings} from './routes/gatewaySettings.js';
import {enumerateHarnesses,harnessEnabled,setHarnessEnabled,writeHarnessSwitchMirror} from './services/harnessSwitches.js';
import {registerModelDirectory} from './routes/modelDirectory.js';
import {registerNetworkRoutes} from './routes/network.js';
import {AssistantModelCatalog} from './services/assistantModelCatalog.js';
import {CrossHarnessTasks} from './services/crossHarnessTasks.js';
import {defaultDelegationPolicy,readNativeParentPolicy,isScopedPolicy,narrowSubagentPolicy,type SubagentPolicy} from './services/subagentPolicy.js';
import {readZcodeScheduledRun} from './services/zcodeScheduledRun.js';
import {readZcodeSessionTokens} from './services/zcodeUsage.js';
import {readPiThreadTokens} from './services/piSessionTokens.js';
import {readPiTerminalEvents} from './services/piSessionFork.js';
import {SubagentRoles,renderSubagentRole} from './services/subagentRoles.js';
import {readCodexActivityEventsByIds,readCodexHistoryImageSource,readCodexOutputSourceEventById} from './services/codexSessions.js';
import {registerThreadFast} from './services/threadFast.js';
import {ChannelStore} from './channels/store.js';
import {ChannelService} from './channels/service.js';
import {ChannelWorkspaces} from './channels/workspace.js';
import {channelDefaultModel,channelAssistantModel,channelAssistantCommand} from './channels/model.js';
import {registerChannelRoutes} from './channels/routes.js';
import {qqDriver} from './channels/qq.js';
import {weixinDriver} from './channels/weixin.js';
import {CloudSnapshots,isCloudSnapshot,assertControllableThread} from './services/cloudSnapshots.js';
import {HarnessAutomations} from './services/harnessAutomations.js';
import {automationScheduleSchema} from './services/automationSchedule.js';
import {CloudThreads,isCloudThread} from './services/cloudThreads.js';
import {cloudSourceAvatar,enrichMessageSources,resumedSubagentNotification} from './services/messageSource.js';
import {confirmedToolChanges} from './services/fileChanges.js';
import type {ClientCommand} from './services/sessionManager.js';
import {sidebarPage,sidebarPageQuery,nativeSidebarAgents,buildSidebarThreadsResponse,normalizeProjectPath} from './services/sidebarPage.js';
import {SidebarDeltaCache} from './services/sidebarDelta.js';
import {SidebarStatusCache} from './services/sidebarStatus.js';
import {subagentSidebarPage,subagentThreadScope} from './services/subagentThreads.js';
import {archiveOrCloseSubagent,isCrossVolumeArchiveError,subagentCanArchive} from './services/subagentClose.js';
import {desktopThreadIsSubagent,desktopArchivedThreads,desktopThreadSections} from './services/desktopSidebar.js';
import {GoalCompletionTracker,readCodexGoalSnapshot} from './services/codexGoals.js';
import {constantTimeEquals} from './routes/auth.js';
import Fastify from "fastify";
import cors from "@fastify/cors";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID, X509Certificate } from "node:crypto";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { WebSocketServer } from "ws";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { loadServerConfig, rotateServerToken, serverConfigPath } from "./services/configStore.js";
import { addProject, addProjectRoot, listProjectRootsWithStatus, listProjects, removeProjectRoot, canonicalProjectPath } from "./services/projects.js";
import { readApprovalPolicySummary, readUserSettings, readUserSettingsRaw, writeUserSettings, writeUserSettingsRaw } from "./services/codexSettings.js";
import { EventHub } from "./services/eventHub.js";
import { CodexAppServerClient } from "./codex/appServerClient.js";
import {
  type AuthenticatedIdentity,
  bearerToken,
  GatewayAuthManager,
} from "./routes/auth.js";
import { SessionManager } from "./services/sessionManager.js";
import { projectHostedLifecycleEvent, RemoteAgentSessions } from "./services/remoteAgentSessions.js";
import {withCurrentZcodeContext} from './services/zcodeModelContext.js';
import { StateStore, stateStorePath } from "./services/stateStore.js";
import { LocalTerminal } from "./services/localTerminal.js";
import { httpsListenOptions, readHttpsConfig, updateHttpsConfig } from "./services/httpsConfig.js";
import { protocolMetadata } from "./protocol.js";
import { checkCodexUpgrade } from "./services/codexUpgrade.js";
import { AgentUpdates } from "./services/agentUpdates.js";
import { formatDesktopQuestionReply, listThreadsWithCodexHistory, listThreadsWithSources, pendingDesktopQuestions, readCodexThreadEvents, readCodexQuestionEvents, readRecentSearchEvents, selectConversationWindow, selectConversationPage, readCodexConversationPreview, selectConversationTurns, deferMobileActivityDetails, readCodexActivityEventById, mobileDeferredActivityTypes } from "./services/codexSessions.js";
import {readCodexThreadCompletion} from './services/codexSessions.js';
import {withThreadReadState,watchDesktopReadState} from './services/threadReadState.js';
import {activityOutputImageText,listThreadOutputDirectory,OutputDirectoryError,resolveMarkdownOutputImage,resolvePublicOutputImage,resolveThreadDirectoryFile,resolveThreadOutputFile,storedOutputMessage} from './services/threadOutputFiles.js';
import {readCodexOutputEventById} from './services/codexSessions.js';
import type { GatewayEvent, ThreadRecord } from "./types.js";
import { registerPreviewProxy, handlePreviewUpgrade } from "./services/previewProxy.js";
import {readModelCatalog,assertAvailableModel} from './services/modelCatalog.js';
import {modelAgent,threadAgent,publicAgentAllowed,configurePublicAgentAccess,agentNames} from './services/agentProtocol.js';
import {pairAddresses} from './services/pairAddresses.js';
import {registerImageUploads} from './services/imageUploads.js';
import {UploadStorage} from './services/uploadStorage.js';
import {registerFileUploads, type FileAttachment} from './services/fileUploads.js';
import {desktopSidebar,desktopThreadSettings,desktopPinnedThreads,desktopThreadRollout,PINNED_SECTION_ID} from './services/desktopSidebar.js';
import {appHome} from './services/paths.js';
import {createCodexProjectlessWorkspace} from './services/codexWorkspace.js';
import {FollowupQueue} from './services/followupQueue.js';
import {isWriterOccupied,userFacingError} from './services/userFacingError.js';
import {UsageReader} from './services/usage.js';
import {watchDeepSeekSessions,deepseekNativeSessions} from './services/deepseekNativeSessions.js';
import {readZcodeMobileQueueInputs,watchZcodeSessions,zcodeNativeSessions} from './services/zcodeNativeSessions.js';
import {watchAgyDesktopSessions,agyDesktopSessions,agySessionHarness,agyDesktopRunningTaskCount} from './services/agyDesktopSessions.js';
import {refreshZcodeDesktop} from './services/zcodeDesktopRefresh.js';
import {zcodeFailedDispatches} from './services/zcodeAutomations.js';
import {watchClaudeDesktopSessions,claudeDesktopSessions} from './services/claudeDesktopSessions.js';
import {zcodeSubagents} from './services/zcodeSubagents.js';
import {zcodeDesktopSteer,ZcodeTurnEnded} from './services/zcodeDesktopSteer.js';
import {codexGoalSnapshot} from './services/codexGoalSnapshot.js';
import {verifyDeviceProof,deviceProofTarget} from './services/deviceProof.js';
import {normalizePublicAccessUrl} from './services/publicAccessUrl.js';
import {historyWorkerStatus,warmHistoryWorkers} from './services/historyWorkers.js';
import {readPublicAccessSettings,updatePublicAccessPassword,updatePublicAccessSettings} from './services/publicAccessSettings.js';
import {mergeMobileThreadEvents,mergeDeepSeekThreadEvents,mergeZcodeThreadEvents,latestMobileThreadLifecycle,recoverMobileUploadFiles,recoverMobileUploadImages} from './services/mobileHistory.js';
import {latestContinueTurn,continueRequestId,zcodeTerminalKey,planAutoContinue} from './services/autoContinue.js';
import {registerLocalConsole,LocalConsoleClient} from './services/localConsole.js';
import {ZcodeUsageQuota} from './services/zcodeUsageQuota.js';
import {AgyUsageQuota} from './services/agyUsageQuota.js';
import {OpenCodeUsageQuota} from './services/opencodeUsageQuota.js';
import {QuotaService} from './services/quotaService.js';
import {BoundedSourceCache} from './services/sourceSnapshotCache.js';
import {readAgyThreadTokens} from './services/agySessionTokens.js';
import {registerConsoleManagement,consoleManagementPublicPaths} from './services/consoleManagement.js';
import {registerMobileMaintenance} from './services/mobileMaintenance.js';
import {registerMobileStatistics} from './services/mobileStatistics.js';
import {registerMobileSessionsChannels} from './services/mobileSessionsChannels.js';
import {registerMobileAssistant} from './services/mobileAssistant.js';
import {readSubmissionStatus} from './services/messageSubmissions.js';
import {MobileActivityHistory} from './services/mobileActivityHistory.js';
import {coalesceMessageDeltas} from './services/historyEventFold.js';
import {deferLiveActivityDetails,isVisibleMobileThreadEvent} from './services/mobileActivityDetails.js';
import {historyCompression,registerHistoryCompression} from './services/historyCompression.js';
import {AgentHealthMonitor} from './services/agentHealthMonitor.js';
import {piProviderStore} from './services/piProviderStore.js';

const addProjectSchema = z.object({ path: z.string().min(1), create:z.boolean().optional() });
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
const pairDeviceSchema = z.object({
  code: z.string().min(4),
  name: z.string().optional(),
  certificate: z.string().min(100).max(12000).optional(),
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
const requestFields = { requestId: z.string().optional() };
const projectFields = { projectPath: z.string().optional(), model: z.string().optional(), effort:z.string().optional(), mode:z.enum(["plan","default"]).optional(),fast:z.boolean().optional(), permission:z.enum(["ask","auto","full","custom"]).optional() };
const fileSchema=z.object({id:z.string().uuid(),name:z.string().max(160),mime:z.string().max(120),size:z.number().int().nonnegative()});
const imageFields={images:z.array(z.object({id:z.string(),name:z.string().max(160)})).optional(),files:z.array(fileSchema).max(8).optional()};
const clientCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thread.start"), ...requestFields, ...projectFields, ...imageFields, initialText: z.string().optional() }),
  z.object({ type: z.literal("thread.resume"), ...requestFields, ...projectFields, threadId: z.string().min(1) }),
  z.object({ type: z.literal("turn.start"), ...requestFields, ...projectFields, ...imageFields, threadId: z.string().min(1), text: z.string().trim(),replaceTurnId:z.string().min(1).max(160).optional(),keepAttachmentPaths:z.array(z.string().max(8192)).max(100).optional() }),
  z.object({ type: z.literal("turn.interrupt"), ...requestFields, threadId: z.string().min(1) }),
  z.object({ type: z.literal("approval.resolve"), ...requestFields, approvalId: z.string().min(1), decision: z.enum(["accept", "decline"]) }),
  z.object({ type: z.literal("debug.echo"), ...requestFields, threadId: z.string().optional(), text: z.string() }),
]);

const config = await loadServerConfig();
configurePublicAgentAccess(config.publicAgents);
const publicProxySecret=await fs.readFile(path.join(appHome(),'public-access.json'),'utf8').then(raw=>(JSON.parse(raw) as {proxySecret?:string}).proxySecret).catch(()=>undefined);
const store = new StateStore();
await store.load();
await store.closeDanglingTerminalCommands();
// Agent-host approvals are still live while the gateway restarts.
await store.expirePendingApprovals(approval=>approval.id.startsWith('agent-'));
const httpsOptions = await httpsListenOptions(config);
const app = Fastify({ logger: { serializers: { req: (request: { method: string; url: string }) => ({ method: request.method, url: request.url.replace(/([?&](?:token|ticket)=)[^&]*/g, "$1[redacted]") }) } }, ...(httpsOptions ? { https: httpsOptions } : {}) } as any) as unknown as FastifyInstance;
await registerHistoryCompression(app);
let crossHarnessTasks:CrossHarnessTasks|undefined;
const hub = new EventHub(store,id=>desktopThreadIsSubagent(id)||Boolean(crossHarnessTasks?.linked(id)),connection=>app.log.info({connection},'Gateway event connection'),stall=>app.log.warn({stall},'Gateway event loop stalled'));
const closeDesktopReadWatcher=watchDesktopReadState(()=>hub.publish({type:'thread.read-state.changed'},false));
app.addHook('onClose',async()=>closeDesktopReadWatcher());
const goalCompletions=new GoalCompletionTracker(readCodexGoalSnapshot());
setInterval(()=>{
  // The goals database is read on a background lane; the tracker consumes the
  // last completed snapshot, so completion events may trail by one refresh.
  for(const {threadId,goal} of goalCompletions.accept(codexGoalSnapshot.snapshot())){
    hub.publish({type:'goal.completed',threadId,title:'目标已结束',text:goal.objective,status:'complete',
      timeUsedSeconds:goal.timeUsedSeconds,eventId:`goal-completed:${threadId}:${goal.goalId||goal.createdAtMs||goal.updatedAtMs||Date.now()}`});
  }
},5000).unref();
const codex = new CodexAppServerClient();
// CLI assistants run in a separate long-lived host so restarting the gateway only
// drops the event connection instead of killing their child processes.
const hostedAgents=new RemoteAgentSessions((event,meta)=>{
    const {suppressBroadcast}=projectHostedLifecycleEvent(store,event,meta,(error,label)=>app.log.error({error},label));
    if(!suppressBroadcast)hub.publish(event);
  },undefined,id=>Boolean(crossHarnessTasks?.linked(id)),id=>store.approvals.find(approval=>approval.id===id)?.threadId,dropped=>{
    for(const threadId of dropped)store.refreshThreadProjection(threadId);
  });
// A closed harness must be refused at the agent layer too, not only in the UI.
hostedAgents.setHarnessEnabledCheck(agent=>harnessEnabled(config,agent as import('./services/agentProtocol.js').Agent));
const sessions = new SessionManager(codex, hub, store,undefined,async prompt=>{
  const workspace=await createCodexProjectlessWorkspace(prompt);
  await addProject(config,workspace);
  hub.publish({type:'projects.changed'});
  return workspace;
},hostedAgents);
// Workflow dispatches are ordinary assistant turns with two differences: they
// may select a native AGY CLI model without a cross-harness policy, and their
// threads are hidden from the chat list. Track the request ids so the thread
// can be hidden before the first sidebar projection is published.
type SubmitOptions={subagentPolicy?:SubagentPolicy;nativeAgy?:boolean;permission?:'ask'|'auto'|'full';mode?:'plan'|'default';hidden?:boolean};
const hiddenWorkflowRequests=new Set<string>();
const previousOnThreadCreated=sessions.agents.onThreadCreated;
sessions.agents.onThreadCreated=async(requestId,threadId)=>{
  await previousOnThreadCreated?.(requestId,threadId);
  if(requestId&&hiddenWorkflowRequests.has(requestId))store.hideThread(threadId);
};
sessions.setCapacityAutoRetry(config.capacityAutoRetry===true);
app.addHook('onClose',async()=>sessions.closeCapacityRetries());
app.addHook('onClose',async()=>sessions.receipts.close());
// Protect attachments during preflight, before the execution ledger owns the request.
let preparingClientSubmissions=0;
const activityHistory=new MobileActivityHistory();
async function validateAgentModel(model?:string,id?:string){
  if(id&&model&&threadAgent(id)!==modelAgent(model))throw Error('请在新会话中切换助手，当前会话继续使用原助手');
  if((id?threadAgent(id):modelAgent(model))!=='codex')await sessions.agents.validate(model,id);
  else await assertAvailableModel(codex,model);
}
const currentThreadStatus=async(id:string,events:GatewayEvent[])=>{
  const status=await sessions.currentThreadStatus(id,events);
  await sessions.pauseInterruptedGoal(id,status);
  return status;
};
const followups=new FollowupQueue(store,sessions,async id=>{
  const events=store.recentEventsForThread(id);
  const status=await currentThreadStatus(id,events);
  // A desktop ZCode turn can run quietly for minutes without writing a session
  // row, which the native DB heuristic reads as idle — delivering then failed
  // with -32010 "A prompt is already running". The session's own runtime
  // projection is authoritative, so ask it before the queue hands text over.
  if(status!=='running'&&id.startsWith('zcode-')&&!sessions.agents.owns(id)&&await zcodeDesktopSteer.runtimeTurnActive(id))return 'running';
  return status;
},async entry=>{
  await validateAgentModel(entry.model,entry.threadId);
  const projectPath=await assertProjectAccess(undefined,entry.threadId,true);
  const text=entry.internal==='subagent-result'?resumedSubagentNotification(entry.text):entry.text;
  await sessions.handleClientCommand({type:'turn.start',threadId:entry.threadId,text,images:entry.images,files:entry.files,model:entry.model,effort:entry.effort,mode:entry.mode,fast:entry.fast,permission:entry.permission,requestId:entry.id,projectPath},entry.sourcePublic===true,true);
},{
  shouldDeliverInternal:entry=>crossHarnessTasks?crossHarnessTasks.shouldDeliverNotification(entry.id,entry.text):true,
  onInternalOutcome:(entry,outcome,error)=>{crossHarnessTasks?.recordDeliveryOutcome(entry.id,outcome,error,entry.text);},
});
app.addHook('onClose',async()=>followups.close());
app.addHook('onClose',async()=>sessions.agents.close());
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
const autoContinueState={active:new Set<string>(),retryAfter:new Map<string,number>(),checking:new Set<string>()};
for(const thread of store.threads){
  const until=store.readAgentMeta(thread.id)?.autoContinue?.until;
  if(typeof until==='number'&&until>Date.now())autoContinueState.active.add(thread.id);
}
const autoContinueEnabled=(threadId:string)=>{
  const until=store.readAgentMeta(threadId)?.autoContinue?.until??0;
  return typeof until==='number'&&until>Date.now()?until:0;
};
const autoContinueTimer=setInterval(()=>{
  void (async()=>{
    for(const threadId of [...autoContinueState.active]){
      if(autoContinueState.checking.has(threadId))continue;
      if(!autoContinueEnabled(threadId)){autoContinueState.active.delete(threadId);continue;}
      if(Date.now()<(autoContinueState.retryAfter.get(threadId)??0))continue;
      autoContinueState.checking.add(threadId);
      try{
        const snapshot=()=>{
          const nativeZcode=threadAgent(threadId)==='zcode'&&!sessions.agents.owns(threadId)?zcodeNativeSessions.find(threadId):undefined;
          return {events:store.recentEventsForThread(threadId),
            // ZCode's live completion event carries no turn id; its native
            // completion marker is the stable identity. A native row that is
            // still running cannot provide a terminal one.
            nativeKey:nativeZcode?((status:string)=>zcodeTerminalKey(nativeZcode,status)):undefined};
        };
        const said=await planAutoContinue({
          threadId,
          snapshot,
          switchOn:()=>autoContinueEnabled(threadId)>0,
          // Only pending deliveries hold the thread; failed entries must not
          // block the continuation (they stay for the user to retry).
          pendingDelivery:()=>followups.list(threadId).some(entry=>entry.status==='queued'||entry.status==='sending'),
          status:()=>currentThreadStatus(threadId,store.recentEventsForThread(threadId)),
          // A desktop turn can run for minutes without writing a native row, so
          // the cached status is not proof of idle. A failed probe must read as
          // "cannot confirm", never as idle.
          probeRuntime:threadAgent(threadId)==='zcode'&&!sessions.agents.owns(threadId)
            ?()=>zcodeDesktopSteer.runtimeTurnState(threadId):undefined,
          // Read the ledger only: the runtime already answered "idle", and a
          // backend round-trip here would just widen the race being checked.
          ledgerStatus:()=>sessions.currentThreadStatus(threadId,store.recentEventsForThread(threadId),false),
        });
        if(!said)continue;
        autoContinueState.retryAfter.set(threadId,Date.now()+10000);
        // The request id is derived from the terminal turn, so a lost response
        // resolves to the same receipt instead of sending twice.
        await sessions.handleClientCommand({type:'turn.start',threadId,text:'继续',requestId:said});
      }catch{/* submit failure retries on the next tick with the same request id */}
      finally{autoContinueState.checking.delete(threadId);}
    }
  })();
},3000);
autoContinueTimer.unref?.();
app.addHook('onClose',()=>clearInterval(autoContinueTimer));
app.get('/api/threads/:threadId/usage',async request=>{
  const {threadId}=request.params as {threadId:string};
  if(!threadId.startsWith('antigravity-'))return {available:false};
  const dbTokens=readAgyThreadTokens(threadId);
  const meta=store.readAgentMeta(threadId);
  const modelHint=meta?.actualModel||meta?.model||agyDesktopSessions.summary(threadId)?.model;
  const host=agyDesktopHost();
  const usage=host?await agyDesktopUsage(threadId.slice('antigravity-'.length),host,modelHint).catch(()=>null):null;
  if(usage){
    if(dbTokens?.contextWindow!==null&&dbTokens?.contextWindow!==undefined&&(usage.contextWindow===null||dbTokens.contextWindow>usage.contextWindow)){
      return {available:true,...usage,contextWindow:dbTokens.contextWindow,contextState:'estimated'};
    }
    return {available:true,...usage};
  }
  if(dbTokens){
    return {available:true,inputTokens:dbTokens.context??0,outputTokens:dbTokens.output,thinkingTokens:dbTokens.reasoning,steps:0,...dbTokens};
  }
  return {available:false};
});
app.get('/api/threads/:threadId/auto-continue',async request=>{  const {threadId}=request.params as {threadId:string};
  const until=store.readAgentMeta(threadId)?.autoContinue?.until??0;
  if(typeof until!=='number'||until<=Date.now())return {enabled:false,until:0};
  return {enabled:true,until};
});
app.post('/api/threads/:threadId/auto-continue',async request=>{
  const {threadId}=request.params as {threadId:string};
  const body=z.object({enabled:z.boolean(),minutes:z.number().int().min(1).max(720).optional()}).parse(request.body??{});
  const meta=(store.readAgentMeta(threadId)||{}) as Record<string,any>;
  if(body.enabled){
    const until=Date.now()+(body.minutes??60)*60000;
    meta.autoContinue={until};store.writeAgentMeta(threadId,meta);
    autoContinueState.active.add(threadId);autoContinueState.retryAfter.delete(threadId);
    return {enabled:true,until};
  }
  delete meta.autoContinue;store.writeAgentMeta(threadId,meta);
  autoContinueState.active.delete(threadId);
  return {enabled:false,until:0};
});
const localTerminal = new LocalTerminal(config, hub);
app.addHook('onClose',async()=>localTerminal.close());
const serverRoot = fileURLToPath(new URL("../", import.meta.url));
const consoleHtmlPath = path.join(serverRoot, "public", "console.html");
const assets: Record<string, [string, string]> = {
  'file-links.js':['public/file-links.js','text/javascript'],
  'file-citation.js':['dist/services/fileCitation.js','text/javascript'],
  'compat.js':['node_modules/core-js-bundle/minified.js','text/javascript'],
  'math.js':['public/math.js','text/javascript'],
  'katex.js':['node_modules/katex/dist/katex.mjs','text/javascript'],
  'katex.css':['node_modules/katex/dist/katex.min.css','text/css'],
  'pdf.js':['node_modules/pdfjs-dist/legacy/build/pdf.mjs','text/javascript'],
  'pdf.worker.js':['node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs','text/javascript'],
  "custom-controls.js": ["public/custom-controls.js", "text/javascript"],
  "preview-runtime.js": ["public/preview-runtime.js", "text/javascript"],
  "console.css": ["public/console.css", "text/css"],
  "harness-hermes.svg": ["public/harness-hermes.svg", "image/svg+xml"],
  "harness-opencode.svg": ["public/harness-opencode.svg", "image/svg+xml"],
  "harness-deepseek.svg": ["public/harness-deepseek.svg", "image/svg+xml"],
  "harness-commandcode.svg": ["public/harness-commandcode.svg", "image/svg+xml"],
  "console.js": ["public/console.js", "text/javascript"],
  "channels-ui.js": ["public/channels-ui.js", "text/javascript"],
  "console-core.js": ["public/console-core.js", "text/javascript"],
  "console-process.js": ["public/console-process.js", "text/javascript"],
  "console-thread-tools.js": ["public/console-thread-tools.js", "text/javascript"],
  "automation-schedule.js": ["public/automation-schedule.js", "text/javascript"],
  "model-identity.js": ["public/model-identity.js", "text/javascript"],
  "model-controls.js": ["public/model-controls.js", "text/javascript"],
  "settings-controller.js": ["public/settings-controller.js", "text/javascript"],
  "pi-provider-manager.js": ["public/pi-provider-manager.js", "text/javascript"],
  "management-controller.js": ["public/management-controller.js", "text/javascript"],
  // Sources live in public/model-config/; the copy in this map is authoritative so a
  // clean delivery without leftover flat files still resolves all four modules.
  "model-config-state.js": ["public/model-config/state.js", "text/javascript"],
  "model-config-adapters.js": ["public/model-config/adapters.js", "text/javascript"],
  "model-config-validate.js": ["public/model-config/validate.js", "text/javascript"],
  "model-config-render.js": ["public/model-config/render.js", "text/javascript"],
  "model-config.css": ["public/model-config.css", "text/css"],
  "attachments-controller.js": ["public/attachments-controller.js", "text/javascript"],
  "compaction-events.js": ["public/compaction-events.js", "text/javascript"],
  "thread-family.js": ["public/thread-family.js", "text/javascript"],
  "thread-cache.js": ["public/thread-cache.js", "text/javascript"],
  "patch-view.js": ["public/patch-view.js", "text/javascript"],
  "highlight.js": ["public/highlight.js", "text/javascript"],
  "xterm.js": ["node_modules/@xterm/xterm/lib/xterm.js", "text/javascript"],
  "xterm.css": ["node_modules/@xterm/xterm/css/xterm.css", "text/css"],
  "xterm-fit.js": ["node_modules/@xterm/addon-fit/lib/addon-fit.js", "text/javascript"],
  "marked.js": ["node_modules/marked/lib/marked.esm.js", "text/javascript"],
  "purify.js": ["node_modules/dompurify/dist/purify.es.mjs", "text/javascript"],
};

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

app.get("/health", async () => ({
  ok: true,
  ...protocolMetadata(),
  historyPersistence: {ok:hub.persistenceStatus().ok},
}));

app.get("/", async (_request, reply) => reply.redirect("/console"));
app.get("/console/assets/:asset", async (request, reply) => {
  const entry = assets[(request.params as { asset: string }).asset];
  if (!entry) return reply.code(404).send({ error: "not_found" });
  return reply.header("Cache-Control", "no-cache").type(entry[1]).send(await fs.readFile(path.join(serverRoot, entry[0])));
});
app.get('/console/assets/fonts/:font',async(request,reply)=>{
  const name=(request.params as {font:string}).font;
  if(!/^KaTeX_[A-Za-z0-9_-]+\.(woff2?|ttf)$/.test(name))return reply.code(404).send();
  return reply.type(name.endsWith('woff2')?'font/woff2':name.endsWith('woff')?'font/woff':'font/ttf').send(await fs.readFile(path.join(serverRoot,'node_modules/katex/dist/fonts',name)));
});

app.get("/console", async (_request, reply) => {
  return reply.type("text/html; charset=utf-8").send(await fs.readFile(consoleHtmlPath, "utf8"));
});

app.get("/console/", async (_request, reply) => {
  return reply.type("text/html; charset=utf-8").send(await fs.readFile(consoleHtmlPath, "utf8"));
});

app.get('/downloads/android.json',async(_request,reply)=>{
  try{return reply.header('Cache-Control','no-store').send(await readAndroidRelease(path.join(serverRoot,'public','downloads')));}
  catch(error){return reply.code(503).send({error:error instanceof Error?error.message:'应用更新暂不可用'});}
});
app.get('/downloads/android.apk',async(_request,reply)=>{
  const apk=path.join(serverRoot,'public','downloads','android.apk');
  const stat=await fs.stat(apk);
  if(!stat.isFile())return reply.code(404).send({error:'not_found'});
  return reply.type('application/vnd.android.package-archive')
    .header('Content-Disposition','attachment; filename="Codex-Control.apk"')
    .header('Content-Length',String(stat.size))
    .header('Cache-Control','no-store')
    .send((await import('node:fs')).createReadStream(apk));
});

const authManager = new GatewayAuthManager(() => config.token, store);

app.addHook("preHandler", async (request, reply) => {
  const pathname = new URL(request.url, `http://${request.headers.host ?? "localhost"}`).pathname;
  if(consoleManagementPublicPaths.has(pathname))return;
  if (pathname === "/" || pathname === "/health" || pathname === "/console" || pathname === "/console/" || pathname === "/downloads/android.apk" || pathname === "/downloads/android.json" || pathname.startsWith("/console/assets/") || pathname.startsWith("/preview/site/") || pathname.startsWith("/preview/file/") || pathname === "/api/pair/claim") {
    return;
  }
  const url = new URL(request.url, `http://${request.headers.host ?? "localhost"}`);
  const queryToken = url.searchParams.get("token");
  const identity = authManager.authenticateHttpRequest(request, queryToken);
  if (!identity) {
    await reply.code(401).send({ error: "unauthorized" });
    return;
  }
  (request as typeof request & { gatewayIdentity?: AuthenticatedIdentity }).gatewayIdentity = identity;
  const proxyHeader=request.headers['x-public-proxy-secret'];
  const viaPublic=typeof proxyHeader==='string'&&publicProxySecret!=null&&proxyHeader===publicProxySecret;
  if(proxyHeader&&!viaPublic){await reply.code(401).send({error:'unauthorized'});return;}
  const certificate=identity.isAdmin?undefined:identity.certificate;
  if((viaPublic&&!certificate)||(certificate&&!verifyDeviceProof(certificate,request.method,deviceProofTarget(request.url,request.headers,publicProxySecret),request.headers))){
    await reply.code(401).send({error:'device_certificate_required'});
    return;
  }
});

app.get('/api/diagnostics/performance',async(_request,reply)=>reply.header('Cache-Control','no-store').send({
  history:historyWorkerStatus(),events:hub.performanceStatus(),
}));

app.get("/api/projects", async () => ({
  projects: await listProjects(config),
}));
const sidebarDeltas=new SidebarDeltaCache();
const sidebarStatuses=new SidebarStatusCache();
app.get('/api/sidebar/pins',async()=>({pinned:await desktopPinnedThreads()}));
app.get('/api/sidebar',async(request)=>{
  const query=sidebarPageQuery.parse(request.query);
  const [desktop,allowed]=await Promise.all([desktopSidebar(400),listProjects(config)]);
  const normCache=new Map<string,string>();
  const normalize=(value:string)=>{
    let hit=normCache.get(value);
    if(hit===undefined){hit=normalizeProjectPath(value);normCache.set(value,hit);}
    return hit;
  };
  const allowedByNorm=new Map(allowed.map(p=>[normalize(p.path),p]));
  const projects=desktop.projects.map(project=>({...project,...allowedByNorm.get(normalize(project.path)),name:project.name}));
  const seenProjects=new Set(projects.map(p=>normalize(p.path)));
  for(const project of allowed){
    const key=normalize(project.path);
    if(!seenProjects.has(key)){seenProjects.add(key);projects.push(project);}
  }
  if(query.limit!==undefined){
    const recency=new Map<string,number>();
    for(const thread of desktop.threads)if(thread.cwd){const key=normalize(thread.cwd);const ts=Number(thread.recency_at_ms||thread.updated_at_ms||0);if(ts>(recency.get(key)||0))recency.set(key,ts);}
    // Mobile-created threads carry their own workspace path and timestamps.
    for(const thread of store.threads)if(thread.projectPath){const key=normalize(thread.projectPath);const at=Date.parse(thread.updatedAt||thread.createdAt||'')||0;if(at>(recency.get(key)||0))recency.set(key,at);}
    // Projects without any usage stay reachable: newest-added roots first, then name.
    const addedAt=new Map<string,number>();
    (config.projectRoots||[]).forEach((root,index)=>addedAt.set(normalize(root),index));
    projects.sort((a,b)=>{
      const na=normalize(a.path),nb=normalize(b.path);
      const diff=(recency.get(nb)||0)-(recency.get(na)||0);
      if(diff)return diff;
      const added=(addedAt.get(nb)??-1)-(addedAt.get(na)??-1);
      return added||(a.name<b.name?-1:a.name>b.name?1:0);
    });
  }
  const selectedPath=query.threadId?(desktop.threads.find(t=>t.id===query.threadId)?.cwd||store.threads.find(t=>t.id===query.threadId)?.projectPath):undefined;
  const selectedNorm=selectedPath?normalize(selectedPath):undefined;
  const retained=new Set(query.keep?.split(',').filter(Boolean)||[]);
  const page=sidebarPage(projects,query.limit,p=>p.id===query.include||retained.has(p.id)||Boolean(selectedNorm&&normalize(p.path)===selectedNorm));
  const visibleNorms=new Set(page.rows.map(row=>normalize(row.path)));
  const result={projects:page.rows,allowedProjects:allowed.filter(p=>p.id===query.include||visibleNorms.has(normalize(p.path))),pinned:desktop.pinned,hasMore:page.hasMore};
  return query.delta?sidebarDeltas.reply('projects:'+JSON.stringify({...query,since:undefined}),result,['projects','allowedProjects'],query.since):result;
});

registerPreviewProxy(app, config);
const uploadStorage=new UploadStorage(store,async()=>{
  if(preparingClientSubmissions||sessions.receipts.hasProcessing())return '消息正在提交，完成后再清理';
  const threads=await listThreadsWithCodexHistory(store.threads,false,store.threads.filter(thread=>sessions.ownsThread(thread.id)).map(thread=>thread.id));
  for(const thread of threads.filter(thread=>!thread.readOnly&&(thread.status==='running'||sessions.ownsThread(thread.id))))
    if(await currentThreadStatus(thread.id,store.recentEventsForThread(thread.id))==='running')return '电脑有任务正在运行，结束后再清理附件';
  return preparingClientSubmissions||sessions.receipts.hasProcessing()?'消息正在提交，完成后再清理':'';
});
const nativeWatchers:Promise<()=>Promise<void>>[]=[];
app.addHook('onClose',async()=>{
  for(const watcher of await Promise.allSettled(nativeWatchers))if(watcher.status==='fulfilled')await watcher.value();
});
/**
 * Harness session watchers, keyed by the harness they synchronize. A disabled
 * harness must stop its watcher, and re-enabling it has to hot-mount without a
 * gateway restart, so each lane is registered as a start/stop pair instead of
 * one startup-time fire-and-forget.
 */
type HarnessWatcherLane={agent:'deepseek'|'zcode'|'claude-desktop'|'antigravity-desktop';start:()=>Promise<()=>Promise<void>>;stop?:()=>Promise<void>;};
// Desktop watchers follow the same harness switch as their CLI counterpart:
// turning off Claude or Antigravity must also stop the desktop session sync.
const laneHarness=(agent:HarnessWatcherLane['agent']) => agent==='claude-desktop'?'claude':agent==='antigravity-desktop'?'antigravity':agent;
const harnessWatcherLanes:HarnessWatcherLane[]=[
  {agent:'deepseek',start:async()=>watchDeepSeekSessions(store,hub,id=>sessions.agents.owns(id))},
  {agent:'zcode',start:async()=>watchZcodeSessions(store,hub,id=>sessions.agents.owns(id))},
  {agent:'claude-desktop',start:async()=>watchClaudeDesktopSessions(store,hub,id=>sessions.agents.owns(id))},
  {agent:'antigravity-desktop',start:async()=>watchAgyDesktopSessions(store,hub,id=>sessions.agents.owns(id))},
];
async function mountHarnessWatchers(){
  for(const lane of harnessWatcherLanes){
    if(!harnessEnabled(config,laneHarness(lane.agent)))continue;
    if(lane.stop)continue;
    const watcher=Promise.resolve().then(lane.start);
    watcher.catch(error=>app.log.error({error},'会话同步初始化失败'));
    nativeWatchers.push(watcher);
    lane.stop=await watcher.then(stop=>stop,()=>undefined);
  }
}
async function unmountHarnessWatchers(agent:'deepseek'|'zcode'|'claude'|'antigravity'){
  for(const lane of harnessWatcherLanes.filter(row=>laneHarness(row.agent)===agent)){
    if(!lane.stop)continue;
    const stop=lane.stop;lane.stop=undefined;
    await stop().catch(error=>app.log.warn({error},'会话同步停止失败'));
  }
}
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
  if(publicProxySecret&&request.headers['x-public-proxy-secret']===publicProxySecret&&!publicAgentAllowed(agent))throw Error('此助手的公网访问已关闭');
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

app.get("/api/config/project-roots", async () => ({
  roots: await listProjectRootsWithStatus(config),
}));

app.post("/api/config/project-roots", async (request) => {
  const body = addProjectSchema.parse(request.body);
  const root = await addProjectRoot(config, body.path);
  hub.publish({ type: "projects.changed" });
  return {
    root,
    roots: await listProjectRootsWithStatus(config),
  };
});

app.delete("/api/config/project-roots", async (request) => {
  const query = projectRootQuerySchema.parse(request.query);
  const root = await removeProjectRoot(config, query.path);
  hub.publish({ type: "projects.changed" });
  return {
    root,
    roots: await listProjectRootsWithStatus(config),
  };
});

app.get("/api/config/https", async () => ({
  https: await readHttpsConfig(config),
}));

app.put("/api/config/https", async (request) => {
  const body = z.object({
    enabled: z.boolean().optional(),
    generateSelfSigned: z.boolean().optional(),
    certPath: z.string().optional(),
    keyPath: z.string().optional(),
  }).parse(request.body ?? {});
  return { https: await updateHttpsConfig(config, body) };
});

app.get("/api/devices", async () => ({
  devices: store.devices,
}));

async function createPairingResponse(request: {query: unknown}) {
  const pairing = await store.createPairing();
  const addresses=pairAddresses(config.host,config.port,Boolean(config.https?.enabled));
  const requested=(request.query as {baseUrl?:string})?.baseUrl;
  const baseUrl = addresses.find(a=>a.url===requested)?.url || publicBaseUrl();
  const certificateSha256=config.https?.enabled?new X509Certificate(await fs.readFile(config.https.certPath!)).fingerprint256.replaceAll(':',''):'';
  const remote=await fs.readFile(path.join(appHome(),'public-access.json'),'utf8').then(value=>(JSON.parse(value) as {publicUrl?:string}).publicUrl).catch(()=>undefined);
  let publicUrl='';
  if(remote)try{publicUrl=normalizePublicAccessUrl(remote);}catch{}
  const setupUrl = `codex-control://pair?baseUrl=${encodeURIComponent(baseUrl)}&code=${encodeURIComponent(pairing.code)}${certificateSha256?`&certSha256=${certificateSha256}`:''}${publicUrl?`&publicUrl=${encodeURIComponent(publicUrl)}`:''}`;
  return {
    code: pairing.code,
    addresses,
    baseUrl,
    expiresAt: pairing.expiresAt,
    setupUrl,
    certificateSha256,
    publicUrl,
    qrSvg: await QRCode.toString(setupUrl, {
      type: "svg",
      margin: 4,
      width: 220,
      errorCorrectionLevel: "M",
    }),
  };
}

app.get("/api/pair/start", createPairingResponse);
app.post("/api/pair/start", createPairingResponse);

app.post("/api/pair/claim", async (request) => {
  const body = pairDeviceSchema.parse(request.body);
  if(body.certificate&&!verifyDeviceProof(body.certificate,request.method,deviceProofTarget(request.url,request.headers,publicProxySecret),request.headers))throw new Error('手机证书签名无效');
  if(request.headers['x-public-proxy-secret']&&!body.certificate)throw new Error('公网配对需要手机证书');
  const result = await store.consumePairing({
    code: body.code,
    name: body.name,
    userAgent: request.headers["user-agent"],
  });
  if(body.certificate)store.bindDeviceCertificate(result.device.id,body.certificate);
  return result;
});

app.delete("/api/devices/:deviceId", async (request) => {
  const params = request.params as { deviceId: string };
  const device = await store.revokeDevice(params.deviceId);
  hub.closeUnauthorized();
  return { device };
});

app.post("/api/auth/session", async (request, reply) => {
  const identity = (request as typeof request & { gatewayIdentity?: AuthenticatedIdentity }).gatewayIdentity;
  if (!identity) {
    return reply.code(401).send({ error: "unauthorized" });
  }
  const secure = Boolean(config.https?.enabled || request.protocol === "https");
  const { cookie, expiresAt } = authManager.createWebSession(identity, { secure });
  return reply
    .header("Set-Cookie", cookie)
    .header("Cache-Control", "no-store")
    .send({ ok: true, kind: identity.isAdmin ? "admin" : "device", expiresAt });
});

app.get("/api/auth/session", async (request, reply) => {
  const identity = (request as typeof request & { gatewayIdentity?: AuthenticatedIdentity }).gatewayIdentity;
  if (!identity) {
    return reply.code(401).send({ error: "unauthorized" });
  }
  return reply
    .header("Cache-Control", "no-store")
    .send({ authenticated: true, kind: identity.isAdmin ? "admin" : "device", authSource: identity.authSource });
});

app.post("/api/auth/logout", async (request, reply) => {
  const identity = (request as typeof request & { gatewayIdentity?: AuthenticatedIdentity }).gatewayIdentity;
  if (identity?.sessionId) {
    authManager.revokeWebSession(identity.sessionId);
    hub.closeUnauthorized();
  }
  const secure = Boolean(config.https?.enabled || request.protocol === "https");
  return reply
    .header("Set-Cookie", authManager.expiredCookieHeader(secure))
    .header("Cache-Control", "no-store")
    .send({ ok: true });
});

app.post("/api/auth/ws-ticket", async (request, reply) => {
  const identity = (request as typeof request & { gatewayIdentity?: AuthenticatedIdentity }).gatewayIdentity;
  if (!identity) {
    return reply.code(401).send({ error: "unauthorized" });
  }
  const { ticket, expiresAt } = authManager.issueWsTicket(identity);
  return reply.header("Cache-Control", "no-store").send({ ticket, expiresAt });
});

app.post("/api/auth/token/rotate", async (request, reply) => {
  const identity = (request as typeof request & { gatewayIdentity?: AuthenticatedIdentity }).gatewayIdentity;
  const headerToken = bearerToken(request);
  if (!headerToken && identity?.authSource !== "cookie") {
    return reply.code(400).send({ error: "rotation_requires_authorization_header" });
  }
  if ((headerToken && constantTimeEquals(headerToken, config.token)) || (!headerToken && identity?.isAdmin)) {
    const token = await rotateServerToken(config);
    hub.closeUnauthorized();
    return {
      kind: "admin",
      token,
    };
  }
  const rotated = headerToken
    ? await store.rotateDeviceToken(headerToken, { userAgent: request.headers["user-agent"] })
    : identity
      ? await store.rotateDeviceByTokenHash(identity.tokenHash, { userAgent: request.headers["user-agent"] })
      : null;
  if (!rotated) {
    return reply.code(401).send({ error: "unauthorized" });
  }
  hub.closeUnauthorized();
  return {
    kind: "device",
    token: rotated.token,
    device: rotated.device,
  };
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
app.get('/api/local-tasks',async()=>({requests:await sessions.receipts.list()}));
app.get('/api/local-tasks/:requestId',async(request,reply)=>{
  const {requestId}=request.params as {requestId:string};
  const receipt=await sessions.receipts.get(requestId);
  return receipt?{request:receipt}:reply.code(404).send({error:'未找到此请求的提交记录。'});
});
const assistantTransports:Record<string,'app-server'|'acp'|'unavailable'>={codex:'app-server',zcode:'app-server',grok:'acp',deepseek:'acp',hermes:'acp',opencode:'acp',claude:'acp',antigravity:'acp',pi:'acp',commandcode:'acp',acp:'acp'};
function assertAssistantLocal(request:{headers:Record<string,unknown>}){
  if(publicProxySecret!=null&&request.headers['x-public-proxy-secret']===publicProxySecret)throw Error('个人助理执行接口仅支持本地连接');
}
function assertCrossHarnessLocal(request:{headers:Record<string,unknown>;raw:{socket:{remoteAddress?:string}}}){
  assertAssistantLocal(request);
  if(request.headers['x-forwarded-for']||request.headers.forwarded||request.headers['x-public-proxy-secret'])throw Error('跨 Harness 子任务仅允许本机 MCP 调用');
  const address=(request.raw.socket.remoteAddress||'').split('%')[0]!.toLowerCase().replace(/^::ffff:/,'');
  if(address!=='::1'&&!address.startsWith('127.'))throw Error('跨 Harness 子任务仅允许本机 MCP 调用');
}
function assertAssistantTransport(agent:string){
  if(!assistantTransports[agent]||assistantTransports[agent]==='unavailable')throw Error('该助手尚未配置 ACP 适配器，个人助理不会回退到 CLI 文本协议');
}
const assistantCatalog=new AssistantModelCatalog({
  codex:async refresh=>(await readModelCatalog(codex,refresh)).models,
  external:async refresh=>({models:await sessions.agents.models(refresh),backends:await sessions.agents.backends()}),
  claude:refresh=>sessions.agents.officialModels('claude',refresh),
  antigravity:refresh=>sessions.agents.officialModels('antigravity',refresh),
});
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
async function crossHarnessModelCatalog(refresh:boolean){
  const catalog=await assistantModelCatalog(refresh);
  return {...catalog,models:[...catalog.models.filter(model=>model.harness!=='antigravity'),...catalog.nativeAgyModels]};
}
app.get('/api/cross-harness/models',async request=>{
  assertCrossHarnessLocal(request);
  return crossHarnessModelCatalog((request.query as any).refresh==='1');
});
app.get('/api/subagents/models',async request=>{
  assertAssistantLocal(request);
  return crossHarnessModelCatalog((request.query as any).refresh==='1');
});
app.get('/api/assistant-tasks/:requestId',async(request,reply)=>{
  assertAssistantLocal(request);
  const {requestId}=z.object({requestId:z.string().min(1).max(160)}).parse(request.params);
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
  if(command.threadId)await managedThread(command.threadId);
  if(!command.model){
    const settings=command.threadId?(threadAgent(command.threadId)==='codex'?desktopThreadSettings(command.threadId):await sessions.agents.settings(command.threadId)):null;
    command.model=settings?.model||(await assistantModelCatalog()).defaultModel||undefined;
  }
  if(!command.model)throw Error('当前目录没有可用的 Sol 模型，请先选择模型');
  const agent=modelAgent(command.model);
  assertAssistantTransport(agent);
  if(command.threadId&&threadAgent(command.threadId)!==agent)throw Error('已有任务不能切换助手，请创建新任务');
  // A workflow may explicitly choose the native AGY CLI without pretending to
  // be a cross-harness subagent. The flag changes only catalog validation and
  // transport selection; it does not install subagent policy or MCP servers.
  const nativeAgy=(Boolean(subagentPolicy)||opts.nativeAgy===true)&&agent==='antigravity';
  const official=agent==='claude'||agent==='antigravity'&&!nativeAgy?await sessions.agents.officialModels(agent as 'claude'|'antigravity'):null;
  if(official&&!official.available)throw Error(official.reason);
  if(!official)await validateAgentModel(command.model,command.threadId);
  const entry=(official?official.models:agent==='codex'?(await readModelCatalog(codex)).models:await sessions.agents.models()).find(model=>model.model===command.model);
  if(!entry)throw Error('此模型不在该助手当前可用目录中');
  // Generic ACP catalogs may omit levels for models outside the bounded bulk
  // probe. Their adapter validates the selected model's live options pre-prompt.
  const nativeEffortValidation=['deepseek','hermes','opencode','pi','commandcode','acp'].includes(agent);
  if(command.effort&&!nativeEffortValidation&&!entry.supportedReasoningEfforts.some(level=>level.reasoningEffort===command.effort))throw Error('此模型不支持所选思考等级');
  command.effort||=entry?.defaultReasoningEffort;
  command.projectPath=await assertProjectAccess(command.projectPath,command.threadId);
  const permission=opts.permission??(subagentPolicy?(isScopedPolicy(subagentPolicy)?'ask':subagentPolicy.approval):agent!=='codex'?'ask' as const:undefined);
  const agentTransport=agent==='codex'||agent==='zcode'||nativeAgy?undefined:'acp' as const;
  if(opts.mode&&!command.mode)command.mode=opts.mode;
  if(opts.hidden)hiddenWorkflowRequests.add(command.requestId);
  try{
    if(command.threadId)await sessions.handleClientCommand({type:'turn.start',...command,threadId:command.threadId,permission,agentTransport,subagentPolicy},false,false,identity);
    else{const {threadId,text,...fields}=command;await sessions.handleClientCommand({type:'thread.start',...fields,initialText:text,permission,agentTransport,subagentPolicy},false,false,identity);}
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
app.post('/api/workflow-tasks',async(request,reply)=>{
  assertCrossHarnessLocal(request);
  const body=z.object({requestId:z.string().min(1).max(160),threadId:z.string().min(1).max(256).optional(),projectPath:z.string().min(1).max(4096).optional(),text:z.string().min(1).max(200000),model:z.string().min(1).max(400),effort:z.string().min(1).max(40).optional(),permission:workflowPermission.default('auto'),mode:z.enum(['plan','default']).optional()}).strict().parse(request.body??{});
  if(!body.threadId&&!body.projectPath)throw Error('新建工作流会话需要项目目录');
  const agent=modelAgent(body.model);
  if(['pi','commandcode','acp'].includes(agent)&&body.permission!=='full')throw Error(`${agentNames[agent]} 需要完全访问权限`);
  const {permission,...command}=body;
  const receipt=await submitAssistantTask(command,{nativeAgy:true,permission,hidden:true});
  return reply.code(202).send({request:receipt});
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
const crossHarnessPortExtras={pendingApprovals:(threadId:string)=>store.approvals.filter(approval=>approval.threadId===threadId&&approval.status==='pending').length};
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
crossHarnessTasks=new CrossHarnessTasks(path.join(appHome(),'cross-harness.sqlite'),{
  submit:({subagentPolicy,...command})=>submitAssistantTask(command,subagentPolicy),
  nativeState:async(task,round)=>{
    if(!task.childId)return undefined;
    const meta=store.readAgentMeta(task.childId) as {session?:string;tokens?:Record<string,number|null>;zcodeSchedule?:{automationId:string;requestId?:string;status?:string;label?:string}}|undefined;
    if(!meta?.zcodeSchedule||meta.zcodeSchedule.requestId!==round.requestId)return undefined;
    try{
      const snapshot=readZcodeScheduledRun(meta.zcodeSchedule.automationId,meta.session);
      if(meta.zcodeSchedule.status!==snapshot.status){
        const tokens=meta.session?readZcodeSessionTokens(meta.session,meta.tokens):null;
        store.writeAgentMeta(task.childId,{...meta,...(tokens?{tokens}:{}),zcodeSchedule:{...meta.zcodeSchedule,status:snapshot.status,label:snapshot.label}});
      }
      const state=({completed:'completed',failed:'failed',cancelled:'interrupted',skipped:'interrupted'} as Record<string,string>)[snapshot.status]||'running';
      return {state,result:snapshot.result||'',error:snapshot.error};
    }catch{return {state:'unknown',result:'',error:'原生任务状态暂时不可读，未重复派发'};}
  },
  policy:async(parentId,project)=>{
    const saved=store.readAgentMeta(parentId) as {permission?:'ask'|'auto'|'full';subagentPolicy?:SubagentPolicy}|undefined;
    if(saved?.subagentPolicy)return saved.subagentPolicy;
    if(threadAgent(parentId)==='codex'){
      const native=await readNativeParentPolicy(desktopThreadRollout(parentId),project);
      if(native)return native;
    }
    return {...defaultDelegationPolicy(),...(saved?.permission?{approval:saved.permission,source:'parent-session'}:{})};
  },
  receipt:requestId=>sessions.receipts.get(requestId),
  requestThread:requestId=>store.findThreadForRequest(requestId),
  events:async threadId=>threadAgent(threadId)==='codex'?readCodexThreadEvents(threadId):recoverPiHistory(threadId,await store.readThreadEvents(threadId)),
  running:threadId=>sessions.ownsThread(threadId),
  connected:threadId=>threadAgent(threadId)==='codex'?codex.connectionState().initialized:hostedAgents.connected(threadId),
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
  notifyParent:async completion=>{
    await managedThread(completion.parentId);
    const key=completion.state==='completed'?'completed':completion.state==='interrupted'?'interrupted':'errored';
    const detail=[`模型：${completion.model}`,`子任务：${completion.taskId}`,`轮次：${completion.roundId}`,
      completion.result.slice(-6000),completion.error?`错误：${completion.error}`:'',
      '请根据这份子任务结果接续父任务；需要完整结果时读取上述子任务，不重复派发已完成的工作。'].filter(Boolean).join('\n\n');
    const agentName=completion.childId?crossHarnessTasks?.linked(completion.childId)?.name:undefined;
    const text='<subagent_notification>\n'+JSON.stringify({agent_id:completion.childId||completion.taskId,...(agentName?{agent_name:agentName}:{}),status:{[key]:detail}})+'\n</subagent_notification>';
    // The internal delivery lane dedupes by id and guides the active native
    // turn when supported. Retain the parent's model, effort and permissions.
    followups.add({id:completion.id,threadId:completion.parentId,text,images:[],files:[],sourcePublic:false,internal:'subagent-result'});
  },
  suppressNotification:(notificationId,threadId)=>followups.suppressInternal(notificationId,threadId),
  // 统一层归属接线（子代理B）：审批待办计数，供 CrossHarnessTasks.inspect 报 waiting_approval。
  ...crossHarnessPortExtras,
});
// 子代理B接线：给统一层审批事件附上 rootParentId/parentTaskId（agent-host 进程内由
// agentSessions 的共享库回退解析，无需网关侧注入）。
sessions.agents.annotateApproval=threadId=>{
  const linked=crossHarnessTasks?.linked(threadId);
  return linked?{rootParentId:linked.parentId,parentTaskId:linked.id}:undefined;
};
let unsubscribeCrossTasks:(()=>void)|undefined;
function observeCrossTasks(){unsubscribeCrossTasks??=hub.subscribe(event=>crossHarnessTasks?.observe(event));}
crossHarnessTasks.start();
observeCrossTasks();
app.addHook('onClose',async()=>{unsubscribeCrossTasks?.();crossHarnessTasks?.close();});
const crossTaskId=z.string().uuid();
const crossRequestId=z.string().min(1).max(160);
async function assertCrossTaskParent(taskId:string,parentId:string){
  await managedThread(parentId);
  if(!crossHarnessTasks!.belongsTo(taskId,parentId))throw Error('子任务不存在或不属于当前会话');
}
// Task detail enrichment: expose the child session's real token usage and the
// model the harness actually ran. Missing values stay absent so clients can
// show 未上报/未知 instead of inventing a zero.
function crossTaskDetail(task:Awaited<ReturnType<NonNullable<typeof crossHarnessTasks>['inspect']>>){
  if(!task.childId)return task;
  const meta=store.readAgentMeta(task.childId) as {tokens?:Record<string,number|null>;actualModel?:string;zcodeSchedule?:unknown}|undefined;
  return {...task,...(meta?.actualModel?{actualModel:meta.actualModel}:{}),...(meta?.tokens?{usage:meta.tokens}:{}),...(meta?.zcodeSchedule?{schedule:meta.zcodeSchedule}:{})};
}
app.get('/api/subagents/overview',async request=>{
  assertAssistantLocal(request);
  const {limit}=z.object({limit:z.coerce.number().int().min(1).max(50).default(50)}).strict().parse(request.query);
  return {tasks:(await crossHarnessTasks!.overview(limit)).map(task=>({...crossTaskDetail(task),result:task.result.slice(-2000)}))};
});
// Console clients use the normal authenticated LAN channel; MCP stays loopback
// only. Both entry points share one task service and parent ownership checks.
for(const prefix of ['/api/cross-harness','/api/subagents']){
const assertTaskCaller=prefix==='/api/cross-harness'?assertCrossHarnessLocal:assertAssistantLocal;
const isMcpPrefix=prefix==='/api/cross-harness';
app.get(`${prefix}/tasks`,async request=>{
  assertTaskCaller(request);
  const {parentId,consume}=z.object({parentId:z.string().min(1).max(256),consume:z.enum(['0','1']).optional()}).strict().parse(request.query);
  await managedThread(parentId);
  const consumeOptions=isMcpPrefix&&consume!=='0'?{consumeByParentId:parentId}:undefined;
  return {tasks:(await crossHarnessTasks!.list(parentId,consumeOptions)).map(crossTaskDetail)};
});
app.get(`${prefix}/tasks/:taskId`,async request=>{
  assertTaskCaller(request);
  const {taskId}=z.object({taskId:crossTaskId}).parse(request.params);
  const {parentId,consume}=z.object({parentId:z.string().min(1).max(256),consume:z.enum(['0','1']).optional()}).strict().parse(request.query);
  await assertCrossTaskParent(taskId,parentId);
  const consumeOptions=isMcpPrefix&&consume!=='0'?{consumeByParentId:parentId}:undefined;
  return {task:crossTaskDetail(await crossHarnessTasks!.inspect(taskId,consumeOptions))};
});
app.get(`${prefix}/tasks/:taskId/wait`,async(request,reply)=>{
  assertTaskCaller(request);
  const {taskId}=z.object({taskId:crossTaskId}).parse(request.params);
  const {timeoutMs,parentId,consume}=z.object({timeoutMs:z.coerce.number().int().min(1).max(30000).default(15000),parentId:z.string().min(1).max(256),consume:z.enum(['0','1']).optional()}).strict().parse(request.query);
  await assertCrossTaskParent(taskId,parentId);
  await crossHarnessTasks!.inspect(taskId);
  await new Promise<void>(resolve=>{
    let done=false,checking=false,dirty=false,debounce:NodeJS.Timeout|undefined;
    const finish=()=>{if(done)return;done=true;clearTimeout(deadline);if(debounce)clearTimeout(debounce);unsubscribe();reply.raw.removeListener('close',finish);resolve();};
    const check=async()=>{
      if(done)return;if(checking){dirty=true;return;}checking=true;
      try{const current=await crossHarnessTasks!.inspect(taskId);if(['completed','failed','interrupted'].includes(current.state))finish();}
      catch{finish();}
      finally{checking=false;if(dirty&&!done){dirty=false;void check();}}
    };
    const unsubscribe=hub.subscribe(event=>{
      if(!crossHarnessTasks?.matches(taskId,event))return;
      if(debounce)clearTimeout(debounce);debounce=setTimeout(()=>void check(),150);
    });
    const deadline=setTimeout(finish,timeoutMs);
    reply.raw.once('close',finish);
    void check();
  });
  const consumeOptions=isMcpPrefix&&consume!=='0'?{consumeByParentId:parentId}:undefined;
  return {task:crossTaskDetail(await crossHarnessTasks!.inspect(taskId,consumeOptions))};
});
app.post(`${prefix}/tasks`,async(request,reply)=>{
  assertTaskCaller(request);
  const body=z.object({
    id:crossRequestId.optional(),clientRequestId:crossRequestId.optional(),
    parentId:z.string().min(1).max(256),model:z.string().min(1).max(512).optional(),effort:z.string().max(80).optional(),role:z.string().max(64).optional(),
    text:z.string().trim().min(1).max(200000),
    approval:z.enum(['ask','auto','full']).optional(),
    readOnly:z.boolean().optional(),writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional(),
    execution:z.enum(['direct','native-schedule']).optional(),
  }).strict().parse(request.body);
  if(/^\/goal\s/i.test(body.text))throw Error('子任务请直接描述任务内容');
  const parent=await managedThread(body.parentId);
  if(!parent.projectPath)throw Error('父会话没有可用的项目目录');
  const projectPath=await assertProjectAccess(parent.projectPath,body.parentId);
  const role=await subagentRoles.resolve(body.role);
  const model=body.model??role?.model;if(!model)throw Error('请选择模型，或使用已指定模型的角色');
  const rolePolicy=role?narrowSubagentPolicy(defaultDelegationPolicy(),projectPath,role):undefined;
  const writablePaths=rolePolicy&&body.writablePaths!==undefined?narrowSubagentPolicy(rolePolicy,projectPath,{writablePaths:body.writablePaths}).writablePaths??undefined:body.writablePaths??role?.writablePaths;
  if(role?.readOnly&&body.readOnly===false)throw Error('本次任务不能扩大所选角色的只读权限');
  const readOnly=role?.readOnly===true?true:body.readOnly;
  observeCrossTasks();
  return reply.code(202).send({task:await crossHarnessTasks!.create({
    id:body.id??body.clientRequestId??randomUUID(),parentId:body.parentId,projectPath,
    model,effort:body.effort??role?.effort,text:body.text,execution:body.execution,
    accessMode:readOnly===undefined?undefined:readOnly?'read':'write',writablePaths,approval:body.approval,
    roleContext:role?renderSubagentRole(role):undefined,name:role?.name,
    intent:JSON.stringify(body),
  },{acceptEarly:isMcpPrefix})});
});
app.post(`${prefix}/tasks/:taskId/followup`,async(request,reply)=>{
  assertTaskCaller(request);
  const {taskId}=z.object({taskId:crossTaskId}).parse(request.params);
  const body=z.object({
    id:crossRequestId.optional(),clientRequestId:crossRequestId.optional(),
    parentId:z.string().min(1).max(256),text:z.string().trim().min(1).max(200000),
    approval:z.enum(['ask','auto','full']).optional(),
    readOnly:z.boolean().optional(),
    writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional(),
  }).strict().parse(request.body);
  await assertCrossTaskParent(taskId,body.parentId);
  if(/^\/goal\s/i.test(body.text))throw Error('子任务请直接描述任务内容');
  return reply.code(202).send({task:crossTaskDetail(await crossHarnessTasks!.followup(taskId,{id:body.id??body.clientRequestId??randomUUID(),text:body.text,accessMode:body.readOnly===undefined?undefined:body.readOnly?'read':'write',writablePaths:body.writablePaths,approval:body.approval},{acceptEarly:isMcpPrefix}))});
});
app.post(`${prefix}/tasks/:taskId/stop`,async request=>{
  assertTaskCaller(request);
  const {taskId}=z.object({taskId:crossTaskId}).parse(request.params);
  const {parentId}=z.object({parentId:z.string().min(1).max(256)}).strict().parse(request.body);
  await assertCrossTaskParent(taskId,parentId);
  return {task:crossTaskDetail(await crossHarnessTasks!.stop(taskId))};
});
app.post(`${prefix}/tasks/:taskId/hide`,async request=>{
  assertTaskCaller(request);
  const {taskId}=z.object({taskId:crossTaskId}).parse(request.params);
  const {parentId}=z.object({parentId:z.string().min(1).max(256)}).strict().parse(request.body);
  await assertCrossTaskParent(taskId,parentId);
  await crossHarnessTasks!.hide(taskId);return {ok:true};
});
}
async function submitLocalTask(raw:unknown,viaPublic:boolean,resolveProject=assertProjectAccess){
  const command=z.object({requestId:z.string().min(1).max(160),threadId:z.string().optional(),projectPath:z.string().optional(),text:z.string().min(1).max(200000),model:z.string().optional(),effort:z.string().optional(),mode:z.enum(['default','plan']).optional(),fast:z.boolean().optional()}).strict().parse(raw);
  assertControllableThread(command.threadId||'');
  const identity={...(raw as object),type:command.threadId?'turn.start':'thread.start'} as ClientCommand;
  const settings=command.threadId?desktopThreadSettings(command.threadId):undefined;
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
async function interruptCodexThread(threadId:string,requestId?:string){
  if(sessions.isCapacityRetryPending(threadId)){await sessions.interrupt(threadId,undefined,requestId);return;}
  const turnId=await sessions.currentTurnId(threadId);
  if(!turnId){
    const status=await currentThreadStatus(threadId,store.recentEventsForThread(threadId));
    if(status!=='running')return {type:'turn.completed' as const,threadId,requestId,status:status==='idle'?'completed':status};
    throw new Error('当前任务状态尚未同步，请重试停止');
  }
  await sessions.interrupt(threadId,turnId,requestId);
}
app.post('/api/local-tasks',async(request,reply)=>{
  const viaPublic=request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null;
  return reply.code(202).send({request:await submitLocalTask(request.body,viaPublic)});
});
app.post('/api/threads/:threadId/interrupt',async(request,reply)=>{
  const viaPublic=publicProxySecret!=null&&request.headers['x-public-proxy-secret']===publicProxySecret;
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
  const directory=projectPath||store.threads.find(thread=>thread.id===threadId)?.projectPath;
  return directory&&channelWorkspaces.owns(directory)?channelWorkspaces.validate(directory):assertProjectAccess(projectPath,threadId);
};
const channels=new ChannelService(new ChannelStore(),{
  prepareWorkspace:(requestId,previousThreadId)=>previousThreadId?channelProject(undefined,previousThreadId):channelWorkspaces.prepare(requestId),
  requiresNewThread:async threadId=>threadAgent(threadId)!=='antigravity'||store.readAgentMeta(threadId)?.transport==='acp',
  validateProject:async projectPath=>{await assertProjectAccess(projectPath);},
  validateThread:async threadId=>{
    assertControllableThread(threadId);
    if(!['codex','antigravity'].includes(threadAgent(threadId)))throw Error('消息通道支持 AGY 助理会话；原 Codex 会话在下一条新消息时切换');
    await channelProject(undefined,threadId);
  },
  submit:async command=>{
    const model=channelAssistantModel(await sessions.agents.models());
    const projectPath=await channelProject(command.projectPath,command.threadId);
    await sessions.handleClientCommand(channelAssistantCommand({...command,projectPath},model));
    return sessions.receipts.get(command.requestId);
  },
  receipt:requestId=>sessions.receipts.get(requestId),
  status:async threadId=>currentThreadStatus(threadId,store.recentEventsForThread(threadId)),
  result:async threadId=>{const events=threadAgent(threadId)==='codex'?await readCodexThreadEvents(threadId):await store.readThreadEvents(threadId);const latest=events.filter(event=>event.type==='message.delta').at(-1);return latest?.type==='message.delta'?latest.text:'';},
  interrupt:async(threadId,requestId)=>{if(threadAgent(threadId)==='codex')await interruptCodexThread(threadId,requestId);else await sessions.handleClientCommand({type:'turn.interrupt',threadId,requestId});},
});
channels.register(qqDriver(channels));
channels.register(weixinDriver(channels));
registerChannelRoutes(app,channels,config.token);
registerMobileSessionsChannels(app,{channels});
app.addHook('onReady',async()=>{channels.restore();});
const unsubscribeChannels=hub.subscribe(event=>channels.publish(event));
app.addHook('onClose',async()=>{unsubscribeChannels();await channels.close();});

function sidebarHarness(id:string):string{
  return threadAgent(id)==='antigravity'?agySessionHarness(store.readAgentMeta(id)):threadAgent(id);
}
app.get("/api/threads", async (request) => {
  const query=sidebarPageQuery.parse(request.query);
  const included=new Set(query.include?.split(',').filter(Boolean)||[]);
  const nativeAgents=nativeSidebarAgents(query.agent,included);
  const activeIds=store.threads.filter(t=>sessions.ownsThread(t.id)).map(t=>t.id);
  return buildSidebarThreadsResponse(query,{
    listSources:()=>listThreadsWithSources(store.threads,false,activeIds,nativeAgents,{onBackgroundReady:()=>hub.publish({type:'thread.read-state.changed'},false)}),
    cloudList:async()=>{const threads=await cloudThreads.cachedList();return {threads,error:cloudThreads.error,status:cloudThreads.error?'unavailable':'fresh'};},
    cloudSnapshotsList:()=>cloudSnapshots.list(),
    isHidden:id=>store.isThreadHidden(id),
    sideParent:id=>store.sideParent(id),
    ownsThread:id=>sessions.ownsThread(id),
    linkedTask:id=>crossHarnessTasks?.linked(id),
    readAgentMetaBatch:ids=>store.readAgentMetaBatch(ids),
    hasAgentHistoryBatch:ids=>store.hasAgentHistoryBatch(ids),
    readStatus:thread=>sidebarStatuses.read(thread,async()=>currentThreadStatus(thread.id,store.recentEventsForThread(thread.id))),
    withReadState:threads=>withThreadReadState(threads,store),
    readGoals:()=>codexGoalSnapshot.goals(),
    deltaCache:sidebarDeltas,
  });
});

app.post('/api/threads/:threadId/read',async request=>{
  const {threadId}=z.object({threadId:z.string().min(1).max(200)}).parse(request.params);
  const {completedAt}=z.object({completedAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER)}).parse(request.body);
  const latest=Math.max(store.threadCompletion(threadId),await readCodexThreadCompletion(threadId).catch(()=>0));
  const manual=store.manualUnread(threadId);
  if((!latest||completedAt>latest)&&(manual===undefined||completedAt> manual))return {readThrough:store.threadReadThrough(threadId)};
  const readThrough=store.markThreadRead(threadId,completedAt);
  hub.publish({type:'thread.read',threadId,readThrough});
  return {readThrough};
});

function threadSearchSnippet(text: string, needle: string): string {
  const lowered = text.toLowerCase();
  const index = lowered.indexOf(needle);
  const compact = (value: string) => value.replace(/\s+/g, " ").trim();
  if (index < 0) return compact(text).slice(0, 120);
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, index + needle.length + 80);
  return (start > 0 ? "…" : "") + compact(text.slice(start, end)) + (end < text.length ? "…" : "");
}

app.get("/api/threads/search", async (request,reply) => {
  const query = z.object({
    q: z.string().trim().min(1).max(120),
    agent: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(30).optional(),
  }).parse(request.query);
  const controller=new AbortController();
  const closed=()=>{if(!reply.raw.writableEnded)controller.abort();};
  reply.raw.once('close',closed);
  if(reply.raw.destroyed||request.raw.aborted)controller.abort();
  try{
  const needle = query.q.toLowerCase();
  const limit = query.limit ?? 12;
  const candidates = [...await cloudSnapshots.list(),...await cloudThreads.cachedList(),...await listThreadsWithCodexHistory(store.threads,false,[],nativeSidebarAgents(query.agent))]
    .filter((thread) => !thread.subagent && !store.isThreadHidden(thread.id) && !store.sideParent(thread.id) && (!query.agent || sidebarHarness(thread.id) === query.agent))
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  controller.signal.throwIfAborted();
  const matches: { threadId: string; title: string; snippet: string; updatedAt: string }[] = [];
  const seen = new Set<string>();
  for(const thread of candidates.filter(t=>isCloudThread(t.id)&&t.title.toLowerCase().includes(needle)).slice(0,limit)){matches.push({threadId:thread.id,title:thread.title,snippet:thread.title,updatedAt:thread.updatedAt});seen.add(thread.id);}
  for (const event of store.searchMessageEvents(needle, 200)) {
    if (matches.length >= limit) break;
    if (event.type !== "user.message" && event.type !== "message.delta") continue;
    if (!event.text.toLowerCase().includes(needle)) continue;
    if (!event.threadId || seen.has(event.threadId)) continue;
    const thread = candidates.find((candidate) => candidate.id === event.threadId);
    if (!thread) continue;
    seen.add(thread.id);
    matches.push({ threadId: thread.id, title: thread.title, snippet: threadSearchSnippet(event.text, needle), updatedAt: thread.updatedAt });
  }
  if (matches.length < limit) {
    const rest = candidates.filter((thread) => !isCloudThread(thread.id)&&!seen.has(thread.id) && threadAgent(thread.id) === "codex").slice(0, 24);
    for (let offset = 0; offset < rest.length && matches.length < limit; offset += 6) {
      controller.signal.throwIfAborted();
      const found = await Promise.all(rest.slice(offset, offset + 6).map(async (thread) => {
        try {
          const history = isCloudSnapshot(thread.id)?(await cloudSnapshots.read(thread.id)).events:await readRecentSearchEvents(thread.id,controller.signal);
          controller.signal.throwIfAborted();
          let hit: { threadId: string; text: string } | null = null;
          for (let index = history.length - 1; index >= 0; index--) {
            const event = history[index];
            if (event.type === "user.message" || event.type === "message.delta") {
              if (event.text.toLowerCase().includes(needle)) {
                hit = { threadId: event.threadId, text: event.text };
                break;
              }
            }
          }
          return hit ? { thread, text: hit.text } : null;
        } catch(error) {
          if(controller.signal.aborted)throw error;
          return null;
        }
      }));
      for (const result of found) {
        if (!result || matches.length >= limit) continue;
        seen.add(result.thread.id);
        matches.push({ threadId: result.thread.id, title: result.thread.title, snippet: threadSearchSnippet(result.text, needle), updatedAt: result.thread.updatedAt });
      }
    }
  }
  matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { matches: matches.slice(0, limit).map(match=>({...match,harness:sidebarHarness(match.threadId)})) };
  }catch(error){if(controller.signal.aborted){reply.hijack();return;}throw error;}
  finally{reply.raw.off('close',closed);}
});

app.get('/api/threads/:threadId/queue',async request=>{
  const {threadId}=request.params as {threadId:string};
  if(isCloudSnapshot(threadId))return {canSteer:false,messages:[],drafts:[]};
  const viaPublic=request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null;
  const history=store.recentEventsForThread(threadId);
  const status=await currentThreadStatus(threadId,history);
  const agent=threadAgent(threadId);
  // A desktop ZCode turn is guide-able whenever it is running. Do not gate the
  // queue entry's 改为引导 on a live backend probe: the probe is transient, and
  // its dip used to hide the only way to guide a ZCode turn. The steer itself
  // reports a real failure (and keeps the entry queued) when it cannot reach it.
  // AGY desktop turns are guided over the desktop's own RPC, so they take the
  // same path instead of being refused.
  const agentCanSteer=status==='running'&&agent!=='codex'
    ?sessions.agents.owns(threadId)
      ?(await sessions.agents.settings(threadId)).canSteer??(agent==='antigravity'&&store.readAgentMeta(threadId)?.transport!=='acp')
      :agent==='zcode'||agent==='antigravity'&&agyDesktopSessions.isDesktopSession(threadId)||await sessions.agents.deepseekSteerable?.(threadId)===true
    :false;
  const canSteer=status==='running'&&(agent==='codex'||agentCanSteer);
  return {canSteer,messages:followups.list(threadId).map(message=>({...message,canSteer:canSteer&&(!viaPublic||message.sourcePublic===true)})),drafts:followups.drafts(threadId).filter(message=>!viaPublic||message.sourcePublic===true)};
});
app.post('/api/threads/:threadId/queue',async request=>{
  const {threadId}=request.params as {threadId:string};
  const sourcePublic=request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null;
  if(sourcePublic&&!publicAgentAllowed(threadAgent(threadId)))throw new Error('此助手的公网访问已关闭');
  const body=z.object({id:z.string().min(1).max(160),text:z.string().max(200000),model:z.string().optional(),effort:z.string().optional(),mode:z.enum(["plan","default"]).optional(),fast:z.boolean().optional(),permission:z.enum(['ask','auto','full','custom']).optional(),images:z.array(z.object({id:z.string(),name:z.string()})).default([]),files:z.array(fileSchema).max(8).default([])}).parse(request.body);
  if(!body.text.trim()&&!body.images.length&&!body.files.length)throw new Error('请输入消息或添加附件');
  if(!(await listThreadsWithCodexHistory(store.threads)).some(t=>t.id===threadId)&&!agyDesktopSessions.isDesktopSession(threadId))throw new Error('找不到此任务');
  return {message:followups.add({...body,threadId,sourcePublic,permission:body.permission})};
});
function assertPublicQueueEntry(request:{headers:Record<string,unknown>},threadId:string,id:string,allowMissing=false){
  if(request.headers['x-public-proxy-secret']!==publicProxySecret||publicProxySecret==null)return;
  if(!publicAgentAllowed(threadAgent(threadId)))throw new Error('此助手的公网访问已关闭');
  const entry=followups.entry(id,threadId);
  if(!entry&&allowMissing)return;
  if(!entry?.sourcePublic)throw new Error('公网只能处理本机排队的消息');
}
app.post('/api/threads/:threadId/queue/:id/restore',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  assertPublicQueueEntry(request,threadId,id);
  return {message:followups.takeForEditing(id,threadId)};
});
app.post('/api/threads/:threadId/queue/:id/restore/complete',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  assertPublicQueueEntry(request,threadId,id,true);
  followups.finishEditing(id,threadId);return {ok:true};
});
app.post('/api/threads/:threadId/queue/:id/move',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  assertPublicQueueEntry(request,threadId,id);
  const {direction}=z.object({direction:z.enum(['up','down'])}).parse(request.body);
  followups.move(id,threadId,direction);return {ok:true};
});
app.patch('/api/threads/:threadId/queue/:id',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  assertPublicQueueEntry(request,threadId,id);
  const body=z.object({text:z.string().min(1).max(200000)}).parse(request.body);
  return {message:followups.edit(id,threadId,body.text)};
});
app.delete('/api/threads/:threadId/queue/:id',async request=>{
  const {threadId,id}=request.params as {threadId:string;id:string};
  const viaPublic=publicProxySecret!=null&&request.headers['x-public-proxy-secret']===publicProxySecret;
  if(viaPublic&&!publicAgentAllowed(threadAgent(threadId)))throw new Error('此助手的公网访问已关闭');
  // Cancelling cannot execute a task. The authenticated phone may switch
  // between LAN and public transport after enqueueing the same message.
  followups.cancel(id,threadId);return {ok:true};
});
app.post('/api/threads/:threadId/queue/:id/:action',async request=>{
  const {threadId,id,action}=request.params as {threadId:string;id:string;action:string};
  const viaPublic=request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null;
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
    try{await followups.steer(id,threadId,desktopTurnId);}
    catch(error){
      if(!zcodeDesktop||!(error instanceof ZcodeTurnEnded))throw error;
      // The tap meant "guide", not "queue". Stop whatever is left of the turn
      // (a no-op when it already ended) and let the queue submit this text as
      // the next turn immediately.
      try{await zcodeDesktopSteer.stop(threadId);}catch{}
      followups.retry(id,threadId);
      return {ok:true,delivery:'resume'};
    }
    return {ok:true,delivery:'guide'};
  }
  else if(action==='retry')followups.retry(id,threadId);
  else throw new Error('未知队列操作');
  return {ok:true};
});

app.get("/api/threads/:threadId/events",{compress:historyCompression}, async (request,reply) => {
  const params = request.params as { threadId: string };
  if(store.isEphemeral(params.threadId)||store.sideParent(params.threadId)){
    await assertProjectAccess(undefined,params.threadId);
    let events=store.isEphemeral(params.threadId)?store.eventsForThread(params.threadId,1000):await store.readThreadEvents(params.threadId);
    if(store.sideParent(params.threadId)){
      // A gateway restart can miss the tail of a running reply. The durable
      // fork rollout fills that gap, while turn IDs exclude inherited parent turns.
      const ownTurns=new Set(events.flatMap(event=>'turnId' in event&&event.turnId?[event.turnId]:[]));
      if(ownTurns.size){
        const history=await readCodexThreadEvents(params.threadId,20000,'interactive');
        events=mergeMobileThreadEvents(history.filter(event=>'turnId' in event&&!!event.turnId&&ownTurns.has(event.turnId)),events);
      }
    }
    const status=await currentThreadStatus(params.threadId,events);
    return {events,status,hasMore:false};
  }
  const {count,turns,activityDetails}=z.object({count:z.coerce.number().int().min(20).max(20000).optional(),turns:z.coerce.number().int().min(1).max(2000).optional(),activityDetails:z.enum(['deferred']).optional()}).parse(request.query);
  if(isCloudSnapshot(params.threadId))return cloudSnapshots.read(params.threadId,count,turns);
  if(isCloudThread(params.threadId))return cloudThreads.read(params.threadId,turns??Math.max(10,Math.ceil((count??200)/20)));
  const controller=new AbortController();
  const closed=()=>{if(!reply.raw.writableEnded)controller.abort();};
  reply.raw.once('close',closed);
  if(reply.raw.destroyed||request.raw.aborted)controller.abort();
  try{
  // Only Codex rollouts and the four native mirrors live outside agent_history.
  // Other CLIs (Pi, AGY, OpenCode…) have no Codex rollout, and asking for one
  // made the first page scan every Codex session file (~600ms) just to return [].
  const historyAgent=threadAgent(params.threadId);
  const nativePreview=historyAgent==='codex'||historyAgent==='zcode'||historyAgent==='claude'||historyAgent==='antigravity'||historyAgent==='deepseek';
  const historicalEvents = turns===undefined?await readCodexThreadEvents(params.threadId,count,'interactive',controller.signal):nativePreview?await readCodexConversationPreview(params.threadId,turns,controller.signal):[];
  // History is already available locally. A backend status RPC can wait 60s;
  // reconcile it in the existing cache without holding the transcript response.
  const snapshotStatus=await sessions.currentThreadStatus(params.threadId,historicalEvents,false);
  const storedThread=store.threads.find(thread=>thread.id===params.threadId);
  // Native history and gateway receipts are cut at the same turn boundary so
  // attachment receipt recovery still sees the whole overlap. Reading the
  // entire stored log here cost ~2s on a 23MB thread and every row outside the
  // page was discarded by the selection below anyway. One extra turn keeps the
  // hasMore probe and merge mapping intact.
  const storedWindow=turns!==undefined?{turns:turns+1}:count!==undefined?{count}:
    historicalEvents.length?undefined:(threadAgent(params.threadId)!=='codex')?{count:200}:undefined;
  const storedEvents = await recoverPiHistory(params.threadId,await store.readThreadEvents(params.threadId,turns!==undefined?true:activityDetails==='deferred'?'live':false,controller.signal,storedWindow));
  const lifecycle=latestMobileThreadLifecycle(historicalEvents,storedEvents);
  const status=lifecycle?.type==='turn.completed'&&lifecycle.eventId?.startsWith('pi-recovered:')?lifecycle.status:
    sidebarStatuses.read({id:params.threadId,status:snapshotStatus as ThreadRecord['status'],updatedAt:[storedThread?.updatedAt,lifecycle?.createdAt].filter(Boolean).sort().at(-1)||''},()=>currentThreadStatus(params.threadId,historicalEvents));
  const expiredApprovals=new Set(store.approvals.filter(a=>a.threadId===params.threadId&&a.status==='expired').map(a=>a.id));
  const nativeDeepSeek=params.threadId.startsWith('deepseek-')?(await deepseekNativeSessions.list()).find(session=>session.thread.id===params.threadId):null;
  const nativeZcode=params.threadId.startsWith('zcode-')?(await zcodeNativeSessions.list()).find(session=>session.thread.id===params.threadId):null;
  const nativeClaude=params.threadId.startsWith('claude-desktop-')?await claudeDesktopSessions.find(params.threadId):null;
  // Desktop AGY conversations send natively through the desktop host; steering
  // mid-turn stays desktop-only, so canSteer remains false.
  const nativeAgy=params.threadId.startsWith('antigravity-')&&!sessions.agents.owns(params.threadId)?agyDesktopSessions.read(params.threadId):null;
  const merged=confirmedToolChanges((nativeAgy?mergeDeepSeekThreadEvents(historicalEvents,storedEvents,sessions.agents.owns(params.threadId),true):nativeZcode?mergeZcodeThreadEvents(historicalEvents,storedEvents,sessions.agents.owns(params.threadId)):nativeDeepSeek?mergeDeepSeekThreadEvents(historicalEvents,storedEvents,sessions.agents.owns(params.threadId)):mergeMobileThreadEvents(historicalEvents, storedEvents)).filter(isVisibleMobileThreadEvent).map(event=>event.type==='approval.resolved'&&event.decision==='decline'&&expiredApprovals.has(event.approvalId)?{...event,decision:'resolved' as const}:event));
  const external=(threadAgent(params.threadId)!=='codex');
  const selected=turns!==undefined?selectConversationTurns(merged,turns):count===undefined&&!external?selectConversationWindow(merged):selectConversationPage(merged,count??200);
  const nativeInputs=nativeZcode?readZcodeMobileQueueInputs(nativeZcode.sessionId,selected.flatMap(event=>event.type==='user.message'&&event.status==='queued'&&event.requestId?[event.requestId]:[])):undefined;
  const resolvedQueue=nativeInputs?.size?selected.map(event=>{
    if(event.type!=='user.message'||event.status!=='queued'||!event.requestId)return event;
    const input=nativeInputs.get(event.requestId);
    if(input==='admitted')return {...event,canSendNow:true as const};
    if(input==='promoted')return {...event,status:undefined,canSendNow:undefined};
    if(input==='cancelled'||input==='discarded')return {...event,status:'queue.cancelled',canSendNow:undefined};
    if(input==='failed')return {...event,status:'queue.failed',canSendNow:undefined};
    return event;
  }):selected;
  const restoredAttachments=await recoverMobileUploadImages(await recoverMobileUploadFiles(resolvedQueue.map(event=>event.type==='user.message'&&event.eventId?.startsWith('history:')?{
    ...event,attachments:event.attachments?.map((file,index)=>({
      ...file,url:/\.(png|jpe?g|webp|gif)$/i.test(file.path)
        ?`/api/threads/${encodeURIComponent(params.threadId)}/history-image?eventId=${encodeURIComponent(event.eventId!)}&index=${index}`
        :undefined,
    })),
  }:event)));
  return {
    status,
    // AGY desktop conversations run in the desktop's language server and accept
    // native guidance, so canSteer follows the running status instead of being
    // hard-disabled. Desktop ZCode turns guide the same way: without the field
    // the composer read it as false and parked the send in the queue even while
    // the turn was visibly running. Only a read-only (native Claude) mirror
    // stays non-steerable.
    settings:nativeAgy?{...await sessions.agents.settings(params.threadId),...(nativeAgy.model?{actualModel:nativeAgy.model}:{}),canSteer:status==='running'}:nativeDeepSeek?{...await sessions.agents.settings(params.threadId),model:nativeDeepSeek.model,effort:nativeDeepSeek.effort||''}:(nativeClaude||nativeZcode)&&!sessions.agents.owns(params.threadId)?{model:(nativeClaude||nativeZcode)!.model,effort:(nativeClaude||nativeZcode)!.effort||'',...(nativeClaude?{modelLabel:nativeClaude.modelLabel,canSteer:false,readOnly:true}:{canSteer:status==='running'})}:external?await sessions.agents.settings(params.threadId):desktopThreadSettings(params.threadId),
    hasMore:merged.length>selected.length,
    ...(nativeAgy?{runningTasks:agyDesktopRunningTaskCount(nativeAgy,status)}:{}),
    // A streaming harness stores one row per token fragment. Send the folded
    // text instead: the phone folds the same runs back together, so both sides
    // paid for thousands of rows that never render on their own.
    events: await enrichMessageSources(coalesceMessageDeltas(turns!==undefined?activityHistory.compact(restoredAttachments):activityDetails==='deferred'?restoredAttachments.map(deferLiveActivityDetails):restoredAttachments)),
  };
  }catch(error){if(controller.signal.aborted){reply.hijack();return;}throw error;}
  finally{reply.raw.off('close',closed);}
});

app.get('/api/threads/:threadId/activity',{compress:historyCompression},async(request,reply)=>{
  const {threadId}=request.params as {threadId:string};
  const {eventIds,groupId}=z.object({eventIds:z.string().max(32000).optional(),groupId:z.string().max(4000).optional()}).parse(request.query);
  if(groupId){
    const events=activityHistory.group(threadId,groupId);
    return events?{events}:reply.code(404).send({error:'这组操作记录已更新，请重新加载后重试'});
  }
  if(!eventIds)return reply.code(400).send({error:'请选择需要读取的操作'});
  const ids=z.array(z.string().min(1).max(2000)).min(1).max(100).parse(JSON.parse(eventIds));
  const controller=new AbortController();
  const closed=()=>{if(!reply.raw.writableEnded)controller.abort();};
  reply.raw.once('close',closed);
  if(reply.raw.destroyed||request.raw.aborted)controller.abort();
  try{
    const stored=new Map(store.eventsForIds(threadId,ids).filter(event=>mobileDeferredActivityTypes.has(event.type)).map(event=>[event.eventId,event]));
    const missing=[...new Set(ids.filter(id=>!stored.has(id)))];
    const historical=await readCodexActivityEventsByIds(threadId,missing,controller.signal);
    const resolved=new Map(missing.map((id,index)=>[id,historical[index]]));
    const events=ids.map(id=>stored.get(id)??resolved.get(id)??null);
    if(events.some(event=>!event))return reply.code(404).send({error:'这条命令记录暂不可用，请重新加载后重试'});
    return {events};
  }finally{reply.raw.off('close',closed);}
});
app.get('/api/threads/:threadId/submission',async request=>{
  const {threadId}=request.params as {threadId:string};
  const {requestId}=z.object({requestId:z.string().min(1).max(200)}).parse(request.query);
  const submission=await readSubmissionStatus(requestId,store.events,sessions.receipts,threadId==='_new'?undefined:threadId);
  return {submission,...(submission.state==='accepted'&&submission.threadId?{status:await currentThreadStatus(submission.threadId,store.recentEventsForThread(submission.threadId))}:{})};
});

app.get('/api/threads/:threadId/output-file/:name',async(request,reply)=>{
  const viaPublic=publicProxySecret!=null&&request.headers['x-public-proxy-secret']===publicProxySecret;
  const {threadId,name}=request.params as {threadId:string;name:string};
  if(viaPublic&&!/\.(png|jpe?g|webp|gif)$/i.test(name))return reply.code(403).send({error:'公网会话输出只支持已授权项目中的图片'});
  if(threadId.startsWith('cloud-snapshot:')||isCloudThread(threadId))return reply.code(403).send({error:'云端会话不提供电脑文件访问'});
  const query=z.object({eventId:z.string().min(1),path:z.string().max(4096),source:z.string().min(1).max(4096).optional(),directory:z.string().min(1).max(4096).optional(),browse:z.literal('1').optional()}).parse(request.query);
  if(!query.path&&!query.directory)throw new Error('文件路径不能为空');
  if(viaPublic&&(query.source||query.directory||query.browse))return reply.code(403).send({error:'关联文件请通过已授权项目或内网读取'});
  if(query.source&&(query.directory||query.browse))throw new Error('文件来源参数不兼容');
  const controller=new AbortController();
  const closed=()=>{if(!reply.raw.writableEnded)controller.abort();};
  reply.raw.once('close',closed);
  if(reply.raw.destroyed||request.raw.aborted)controller.abort();
  try{
  const stored=await store.readThreadEvents(threadId,false,controller.signal);
  const event=storedOutputMessage(stored,query.eventId)||stored.find(item=>item.eventId===query.eventId)
    ||await readCodexOutputSourceEventById(threadId,query.eventId,controller.signal);
  const activityText=event?.type==='message.delta'?null:activityOutputImageText(
    event);
  const text=event?.type==='message.delta'?event.text:activityText;
  if(text==null)return reply.code(404).send({error:'找不到这条回复或图片操作记录'});
  if(activityText&&(!/\.(png|jpe?g|webp|gif)$/i.test(name)||query.source||query.directory||query.browse))return reply.code(403).send({error:'操作预览仅支持该记录中的图片'});
  const cwd=store.threads.find(thread=>thread.id===threadId)?.projectPath
    ||(await desktopSidebar()).threads.find(thread=>thread.id===threadId)?.cwd
    ||(threadId.startsWith('antigravity-')?agyDesktopSessions.read(threadId)?.thread.projectPath:'')
    ||(threadId.startsWith('zcode-')?zcodeNativeSessions.find(threadId)?.thread.projectPath:'')||'';
  if(viaPublic){
    try{
      const file=await resolvePublicOutputImage(text,query.path,cwd,(await listProjects(config)).map(project=>project.path));
      return reply.type(file.mime).header('X-Content-Type-Options','nosniff').header('Cache-Control','private, no-store').send(await fs.readFile(file.absolutePath,{signal:controller.signal}));
    }catch(error){return reply.code(403).send({error:error instanceof Error?error.message:'图片不可读取'});}
  }
  if(query.browse)return reply.header('Cache-Control','private, no-store').send(await listThreadOutputDirectory(text,query.directory??query.path,cwd,query.directory?query.path:''));
  const file=query.directory?await resolveThreadDirectoryFile(text,query.directory,cwd,query.path):query.source?await resolveMarkdownOutputImage(text,query.source,query.path,cwd):await resolveThreadOutputFile(text,query.path,cwd);
  return reply.type(contentTypeFor(file.fileName)).header('Cache-Control','private, no-store').send(await fs.readFile(file.absolutePath,{signal:controller.signal}));
  }finally{reply.raw.off('close',closed);}
});

app.get('/api/threads/:threadId/history-image',async(request,reply)=>{
  const {threadId}=request.params as {threadId:string};
  const {eventId,index}=z.object({eventId:z.string().min(1),index:z.coerce.number().int().min(0).max(20)}).parse(request.query);
  const controller=new AbortController();
  const closed=()=>{if(!reply.raw.writableEnded)controller.abort();};
  reply.raw.once('close',closed);
  if(reply.raw.destroyed||request.raw.aborted)controller.abort();
  try{
  const source=await readCodexHistoryImageSource(threadId,eventId,index,(await listProjects(config)).map(project=>project.path),controller.signal);
  if(!source)return reply.code(404).send({error:'not_found'});
  if(source.embedded)return reply.type(source.embedded.mime).header('Content-Length',String(source.embedded.bytes.length))
    .header('Cache-Control','private, max-age=300').send(source.embedded.bytes);
  const file=source.file!;
  return reply.type(contentTypeFor(file.absolutePath)).header('Content-Length',String(file.size))
    .header('Cache-Control','private, max-age=300')
    .send((await import('node:fs')).createReadStream(file.absolutePath));
  }finally{reply.raw.off('close',closed);}
});

registerThreadToolsRoutes(app,{codex,sessions,store,authorize:async(request,threadId)=>{
  assertControllableThread(threadId);
  if(threadAgent(threadId)!=='codex')throw Error('此助手暂不支持此操作');
  if(publicProxySecret!=null&&request.headers['x-public-proxy-secret']===publicProxySecret&&!publicAgentAllowed('codex'))throw Error('此助手的公网访问已关闭');
  await assertProjectAccess(undefined,threadId);
}});
registerAgentInstructions(app,async(_request,threadId)=>assertProjectAccess(undefined,threadId),publicProxySecret);
registerDesktopBrowser(app,new DesktopBrowser(),request=>{
  if(publicProxySecret!=null&&request.headers['x-public-proxy-secret']===publicProxySecret&&!publicAgentAllowed('codex'))throw Error('此助手的公网访问已关闭');
});
const remoteDesktop=new DesktopControl();
registerDesktopControl(app,remoteDesktop,request=>bearerToken(request)??new URL(request.url,'http://gateway').searchParams.get('token')??'');

app.post('/api/threads/:threadId/compact',async request=>{
  const {threadId}=request.params as {threadId:string};
  assertControllableThread(threadId);
  await assertProjectAccess(undefined,threadId);
  if(threadAgent(threadId)!=='codex'){
    if(request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null&&!publicAgentAllowed(threadAgent(threadId)))throw Error('此助手的公网访问已关闭');
    if(!sessions.agents.control)throw Error('执行器尚未提供会话控制，请更新网关');
    return sessions.agents.control(threadId,{kind:'compact'});
  }
  await sessions.resumeThread(threadId);
  await codex.request('thread/compact/start',{threadId});
  return {ok:true};
});

app.post("/api/threads/:threadId/resume", async (request) => {
  const params = request.params as { threadId: string };
  if(request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null&&!publicAgentAllowed(threadAgent(params.threadId)))throw new Error('此助手的公网访问已关闭');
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
    await managedThread(threadId);store.setThreadPinned(threadId,pinned);
    hub.publish({type:'thread.read-state.changed'},false);
    return {ok:true,pinned};
  }
  await codex.request('thread/section/move',{threadId,sectionId:pinned?PINNED_SECTION_ID:null});
  return {ok:true,pinned};
});

app.patch('/api/threads/:threadId/goal',async request=>{
  const {threadId}=request.params as {threadId:string};
  assertControllableThread(threadId);
  const body=z.object({objective:z.string().trim().min(1).max(200000).optional(),status:z.enum(['active','paused','complete']).optional()}).refine(value=>value.objective!==undefined||value.status!==undefined).parse(request.body);
  await assertProjectAccess(undefined,threadId);
  if(threadAgent(threadId)!=='codex'){
    if(request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null&&!publicAgentAllowed(threadAgent(threadId)))throw Error('此助手的公网访问已关闭');
    if(!sessions.agents.control)throw Error('执行器尚未提供会话控制，请更新网关');
    return sessions.agents.control(threadId,{kind:'goal',...body});
  }
  await sessions.cancelCapacityWork(threadId);
  const result=await codex.request('thread/goal/set',{threadId,...body}) as {goal:unknown};
  codexGoalSnapshot.invalidate();
  return {goal:result.goal};
});

const automationEdit=z.object({name:z.string().trim().min(1).max(200).optional(),prompt:z.string().trim().min(1).max(200000).optional(),
  status:z.enum(['ACTIVE','PAUSED']).optional(),threadId:z.string().min(1).max(160).optional(),
  model:z.string().trim().min(1).max(2000).optional(),effort:z.string().max(100).optional(),
  schedule:automationScheduleSchema.optional()}).strict();
const automations=new HarnessAutomations({
  threads:()=>{
    const base=store.threads;
    const seen=new Set(base.map(t=>t.id));
    const extra=agyDesktopSessions.list()
      .map(session=>session.thread)
      .filter(thread=>!seen.has(thread.id)&&!store.isThreadHidden(thread.id)&&!sessions.agents.owns(thread.id));
    return extra.length?[...base,...extra]:base;
  },
  harnessOf:sidebarHarness,
  recoverNativeZcode:async(task,requestId)=>{
    // A persisted receipt prevents a second send after a lost acknowledgement/restart.
    if(await sessions.receipts.get(requestId))return;
    const model=`zcode::${encodeURIComponent(task.modelSelection.providerId)}/${encodeURIComponent(task.modelSelection.modelId)}`;
    if(!zcodeFailedDispatches().some(current=>current.runId===task.runId))return;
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
    const desktopThread=harness==='agy-desktop'?agyDesktopSessions.read(id)?.thread:undefined;
    const thread=store.threads.find(row=>row.id===id)||(threadAgent(id)==='codex'?await managedThread(id).catch(()=>undefined):desktopThread);
    if(!thread||thread.readOnly||thread.subagent||thread.ephemeral||thread.source==='cloudCodex')return;
    const metadata=store.readAgentMeta(id)||{};
    const isCodex=threadAgent(id)==='codex';
    const liveStatus=isCodex||harness==='agy-desktop'?(await currentThreadStatus(id,store.recentEventsForThread(id))==='running'?'running' as const:'idle' as const):thread.status;
    if(isCodex)return {...thread,...desktopThreadSettings(id),status:liveStatus};
    return {...thread,...await sessions.agents.settings(id),status:liveStatus,sessionId:metadata.session};
  },
  run:async(task,requestId)=>{
    assertControllableThread(task.threadId);
    const projectPath=await assertProjectAccess(undefined,task.threadId,sidebarHarness(task.threadId)==='agy-desktop');
    const settings:{model?:string;effort?:string}=(threadAgent(task.threadId)==='codex'?desktopThreadSettings(task.threadId):await sessions.agents.settings(task.threadId))||{};
    await validateAgentModel(settings.model,task.threadId);
    const escape=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    const text=`<heartbeat>\n<automation_id>${task.id}</automation_id>\n<current_time_iso>${new Date(task.pendingRunAt||task.nextRunAt).toISOString()}</current_time_iso>\n<instructions>${escape(task.prompt)}</instructions>\n</heartbeat>`;
    // Native scheduled ZCode tasks run yolo; gateway-managed ones keep the same
    // access mode instead of falling back to the interactive ask sandbox.
    const permission=threadAgent(task.threadId)!=='codex'?'full' as const:undefined;
    await sessions.handleClientCommand({type:'turn.start',threadId:task.threadId,requestId,projectPath,model:settings.model,effort:settings.effort,text,...(permission?{permission}:{})});
  },
});
await automations.start();
app.addHook('onClose',async()=>automations.close());
const automationHarness=z.enum(['codex','claude','antigravity','agy-desktop','grok','deepseek','hermes','opencode','zcode','pi','commandcode','acp']);
app.get('/api/automations',async request=>{
  const query=z.object({harness:automationHarness.optional()}).parse(request.query);
  return automations.list(query.harness);
});
app.get('/api/automations/targets',async request=>{
  const query=z.object({q:z.string().trim().max(200).default(''),limit:z.coerce.number().int().min(1).max(500).default(60),harness:automationHarness.optional()}).parse(request.query);
  return automations.targets(query.q,query.limit,query.harness);
});
app.post('/api/automations',async request=>{
  const body=automationEdit.parse(request.body);if(body.threadId)assertControllableThread(body.threadId);
  return {automation:await automations.save(undefined,body)};
});
app.patch('/api/automations/:id',async request=>{
  const body=automationEdit.parse(request.body);if(body.threadId)assertControllableThread(body.threadId);
  return {automation:await automations.save((request.params as {id:string}).id,body)};
});
app.delete('/api/automations/:id',async request=>{
  await automations.delete((request.params as {id:string}).id);return {ok:true};
});
app.post('/api/automations/:id/run',async request=>{
  const {id}=z.object({id:z.string().min(1).max(200)}).parse(request.params);
  const body=z.object({requestId:z.string().uuid(),expectedUpdatedAt:z.number().int().nonnegative()}).strict().parse(request.body);
  return automations.runNow(id,body.requestId,body.expectedUpdatedAt);
});

app.post('/api/threads/:threadId/goal/continue',async(request,reply)=>{
  const {threadId}=request.params as {threadId:string};
  assertControllableThread(threadId);
  const body=z.object({...projectFields,requestId:z.string().min(1).max(160)}).strict().parse(request.body);
  await validateAgentModel(body.model,threadId);
  body.projectPath=await assertProjectAccess(body.projectPath,threadId);
  const viaPublic=request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null;
  if(threadAgent(threadId)!=='codex'){
    if(viaPublic&&!publicAgentAllowed(threadAgent(threadId)))throw Error('此助手的公网访问已关闭');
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
  const thread=(await listThreadsWithCodexHistory(threads,false,threads.filter(row=>sessions.ownsThread(row.id)).map(row=>row.id))).find(row=>row.id===threadId);
  if(!thread||thread.readOnly||thread.source==='cloudCodex')throw new Error('本地会话不存在或不支持此操作');
  return thread;
}
app.get('/api/thread-sections',async()=>({sections:desktopThreadSections()}));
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
    if(body.sectionId!==null&&!desktopThreadSections().some(section=>section.id===body.sectionId))throw new Error('分区不存在，请刷新后重试');
    await codex.request('thread/section/move',{threadId,sectionId:body.sectionId});
  }
  return {ok:true};
});
app.post('/api/threads/:threadId/unread',async request=>{
  const {threadId}=z.object({threadId:z.string().min(1)}).parse(request.params);
  const thread=await managedThread(threadId);
  const completedAt=Math.max(await readCodexThreadCompletion(threadId).catch(()=>0),store.threadCompletion(threadId),Date.now(),store.threadReadThrough(threadId)+1,(store.manualUnread(threadId)||0)+1);
  store.markThreadUnread(threadId,completedAt);
  hub.publish({type:'thread.read-state.changed'},false);
  return {ok:true,unread:true,completedAt};
});
app.get('/api/threads/archived',async request=>{
  const {agent}=z.object({agent:z.string().optional()}).parse(request.query);
  const threads=[...new Map([...store.archivedThreads(),...desktopArchivedThreads()].map(thread=>[thread.id,thread])).values()];
  return {threads:threads.filter(thread=>!agent||sidebarHarness(thread.id)===agent).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).map(thread=>({...thread,harness:sidebarHarness(thread.id)}))};
});
app.post('/api/threads/:threadId/unarchive',async request=>{
  const {threadId}=z.object({threadId:z.string().min(1)}).parse(request.params);
  assertControllableThread(threadId);
  const thread=desktopArchivedThreads().find(row=>row.id===threadId)??store.archivedThreads().find(row=>row.id===threadId);
  if(!thread)throw new Error('归档会话不存在');
  if(threadAgent(threadId)==='codex'&&thread.closureKind!=='gatewayClosed')await codex.request('thread/unarchive',{threadId});
  store.restoreThread(threadId);
  return {ok:true,threadId,archived:false};
});
async function subagentClosePreview(threadId:string){
  const linked=crossHarnessTasks?.linked(threadId);
  if(linked){
    const task=await crossHarnessTasks!.inspect(linked.id);
    const thread=await managedThread(threadId);
    const subagent={parentThreadId:linked.parentId,role:'跨助手',nickname:linked.name||'',preset:linked.name||'',task:thread.title,harness:threadAgent(threadId),model:linked.model,effort:linked.effort||''};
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
const closingSubagents=new Set<string>();
app.get('/api/threads/:threadId/close-preview',async request=>{
  const {threadId}=z.object({threadId:z.string().min(1).max(256)}).parse(request.params);
  const {thread,...preview}=await subagentClosePreview(threadId);return preview;
});
app.post('/api/threads/:threadId/close',async(request,reply)=>{
  const {threadId}=z.object({threadId:z.string().min(1).max(256)}).parse(request.params);
  const {stopRunning,parentThreadId}=z.object({stopRunning:z.boolean(),parentThreadId:z.string().min(1).max(256)}).strict().parse(request.body);
  if(closingSubagents.has(threadId))return reply.code(409).send({error:'子代理正在关闭，请稍后刷新'});
  closingSubagents.add(threadId);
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
    const saved=store.archivedThreads().find(row=>row.id===threadId);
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
      store.closeSubagents(tree);
      hub.publish({type:'thread.history.changed',threadId},false);
      return {ok:true,threadId,closed:true,archived:false,closureKind:'gatewayClosed',closedThreadIds:tree.map(row=>row.id)};
    }
    if(threadAgent(threadId)==='deepseek'){
      // DSH keeps its own session files; like ZCode, closing only hides the
      // gateway's view and leaves the native transcript untouched.
      const native=(await deepseekNativeSessions.list()).filter(row=>row.thread.id===threadId||row.thread.subagent?.parentThreadId===threadId).map(row=>row.thread);
      store.closeSubagents(native);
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
    if(result.archived)store.archiveThread(threadId,preview.thread);
    return {ok:true,threadId,...result};
  }finally{closingSubagents.delete(threadId);}
});
app.post('/api/threads/:threadId/archive',async(request,reply)=>{
  const {threadId}=z.object({threadId:z.string().min(1).max(256)}).parse(request.params);
  assertControllableThread(threadId);
  if(store.archivedThreads().some(thread=>thread.id===threadId&&thread.closureKind!=='gatewayClosed'))return {ok:true,threadId,archived:true};
  const thread=await managedThread(threadId);
  let status:string|undefined=thread.status==='running'?'active':'idle';
  if(threadAgent(threadId)==='codex'){
    const result=await codex.request('thread/read',{threadId,includeTurns:false}) as {thread?:{status?:string|{type?:string}}};
    status=typeof result.thread?.status==='string'?result.thread.status:result.thread?.status?.type;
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
      store.closeSubagents([thread]);
      return {ok:true,threadId,archived:false,closureKind:'gatewayClosed'};
    }
  }
  store.archiveThread(threadId,thread);
  return {ok:true,threadId,archived:true};
});

app.delete("/api/threads/:threadId", async (request) => {
  const params = request.params as { threadId: string };
  if(threadAgent(params.threadId)==='codex')await usageReader.capture(params.threadId);
  if(threadAgent(params.threadId)==='antigravity')await sessions.agents.forget(params.threadId);
  await store.deleteThread(params.threadId);
  return { ok: true };
});

app.get("/api/approvals", {compress:historyCompression}, async request => {
  await sessions.reconcileApprovalMirrors();
  const threadId=z.object({threadId:z.string().optional()}).parse(request.query).threadId;
  if(threadId&&isCloudSnapshot(threadId))return {approvals:[]};
  const resolvedIds=store.approvals.filter(item=>item.status!=='pending'&&(!item.id.startsWith('desktop-question:')||item.method==='desktop/questionReply')).map(item=>item.id);
  // Only revisit conversations with a known pending asynchronous prompt. This
  // recovers missed cross-thread notices without scanning every rollout.
  const questionThreads=new Set(store.events.flatMap(event=>event.type==='approval.requested'&&event.approvalType==='question'&&event.approvalId?.startsWith('desktop-question:')&&(!threadId||event.threadId===threadId)?[event.threadId]:[]));
  for(const id of questionThreads)if(!pendingDesktopQuestions(id,store.recentEventsForThread(id),resolvedIds).length)questionThreads.delete(id);
  if(threadId&&threadAgent(threadId)==='codex')questionThreads.add(threadId);
  const desktop=(await Promise.all([...questionThreads].map(async id=>pendingDesktopQuestions(id,await readCodexQuestionEvents(id),resolvedIds)))).flat();
  const pendingIds=new Set(desktop.map(item=>item.id));
  return {approvals:[...store.approvals.filter(item=>(!threadId||item.threadId===threadId)&&!pendingIds.has(item.id)&&!(item.status==='pending'&&sessions.isApprovalBeingPrepared(item.id))),...desktop]};
});

app.post('/api/approvals/:approvalId/answer',async(request)=>{
  const {approvalId}=request.params as {approvalId:string};
  const approval=store.approvals.find(item=>item.id===approvalId);
  if(request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null&&approval&&!publicAgentAllowed(threadAgent(approval.threadId)))throw new Error('此助手的公网访问已关闭');
  const body=z.object({threadId:z.string().optional(),answers:z.record(z.string(),z.object({answers:z.array(z.string().max(20000)).length(1)}))}).parse(request.body);
  if(approvalId.startsWith('desktop-question:')){
    const threadId=body.threadId;
    if(!threadId||threadAgent(threadId)!=='codex')throw new Error('无效的 Codex 会话');
    const events=await readCodexThreadEvents(threadId);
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
  if(request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null&&approval&&!publicAgentAllowed(threadAgent(approval.threadId)))throw new Error('此助手的公网访问已关闭');
  const body = resolveApprovalSchema.parse(request.body);
  await sessions.resolveApproval(params.approvalId, body.decision);
  return { ok: true };
});

app.post("/api/projects", async (request) => {
  const body = addProjectSchema.parse(request.body);
  const project = await addProject(config, body.path,body.create);
  hub.publish({ type: "project.changed", project });
  hub.publish({ type: "projects.changed" });
  return { project };
});

registerWorkspaceRoutes(app,{config,localTerminal,store,contentTypeFor});
registerNetworkRoutes(app);

app.get("/preview/proxy", async (request, reply) => {
  const query = proxyQuerySchema.parse(request.query);
  const target = new URL(query.url);
  if (!["127.0.0.1", "localhost"].includes(target.hostname)) {
    return reply.code(400).send({ error: "只允许代理电脑本机 localhost 预览服务" });
  }
  const response = await fetch(target);
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  reply.code(response.status).type(contentType);
  return reply.send(Buffer.from(await response.arrayBuffer()));
});

app.get("/api/settings/user", async () => ({
  settings: await readUserSettings(),
}));
app.get('/api/settings/public-access',async()=>({publicAccess:await readPublicAccessSettings()}));
app.put('/api/settings/public-access/config',async(request,reply)=>{
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.ip)||request.headers['x-public-proxy-secret'])return reply.code(403).send({error:'请在本机控制台设置连接地址'});
  const body=z.object({password:z.string().min(6).max(128).optional(),publicUrl:z.string().max(2048).optional()}).strict().parse(request.body);
  return {publicAccess:await updatePublicAccessSettings(body)};
});
app.put('/api/settings/public-access/password',async request=>{
  const {password}=z.object({password:z.string().min(6).max(128)}).parse(request.body);
  if(password.trim()!==password)throw new Error('密码首尾不能有空格');
  return {publicAccess:await updatePublicAccessPassword(password)};
});
const usageReader=new UsageReader(codex,threadId=>hub.publish({type:'usage.updated',threadId}),store.sessionUsage??undefined);
const sessionSpeedClient=new LocalConsoleClient();
// Quota history answers with hundreds of kilobytes of five-minute samples; the
// phone already sends Accept-Encoding: gzip, so compressing this one response is
// the difference between 407KB and ~34KB on every statistics open. Thresholds
// match the history routes: tiny payloads skip the compressor entirely.
const usageCompression={threshold:16*1024,syncThreshold:0,encodings:['gzip' as const]};
// One quota reader for the whole gateway: the console already owns the provider
// adapters and their sampling, so callers get one normalized sample instead of
// four independent re-reads.
const quotaService=new QuotaService(config,sessionSpeedClient);
type ProviderQuotaSource={source:string;accounts?:Array<Record<string,unknown>>;refreshing?:boolean;error?:string|null};
const providerQuotaCache=new BoundedSourceCache<ProviderQuotaSource[]>();
const zcodeUsageQuota=new ZcodeUsageQuota(quotaService);
const agyUsageQuota=new AgyUsageQuota();
const openCodeUsageQuota=new OpenCodeUsageQuota();
app.get('/api/quotas',{compress:usageCompression},async request=>{
  const query=z.object({source:z.string().regex(/^[a-z]{3,20}$/).optional()}).strict().parse(request.query);
  return quotaService.read(query.source);
});
app.get('/api/quotas/catalog',async()=>quotaService.catalog());
app.post('/api/quotas/refresh',async request=>{
  const body=z.object({source:z.string().regex(/^[a-z]{3,20}$/).optional()}).strict().parse(request.body??{});
  return quotaService.refresh(body.source);
});
app.get('/api/quotas/history',{compress:usageCompression},async request=>{
  const query=z.object({source:z.string().regex(/^[a-z]{3,20}$/).default('all'),accountId:z.string().max(200).optional(),days:z.coerce.number().int().min(1).max(90).default(7)}).strict().parse(request.query);
  return sessionSpeedClient.managementRequest('/api/quotas/history?'+new URLSearchParams({source:query.source,...(query.accountId?{accountId:query.accountId}:{}),days:String(query.days)}));
});
app.get('/api/usage',{compress:usageCompression},async request=>{
  const query=z.object({threadId:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional(),agent:z.enum(['codex','claude','antigravity','agy-desktop','grok','deepseek','hermes','opencode','zcode','pi','commandcode','acp']).optional(),model:z.string().max(200).optional(),days:z.coerce.number().int().min(1).max(90).optional(),refreshQuota:z.literal('1').optional(),speed:z.literal('1').optional(),tokensOnly:z.literal('1').optional()}).parse(request.query);
  const agent=query.threadId?threadAgent(query.threadId):query.agent==='agy-desktop'?'antigravity':query.agent||'codex';
  if(query.speed==='1'){
    if(!query.threadId)throw new Error('请选择会话');
    const sessionId=store.readAgentMeta(query.threadId)?.session||query.threadId.replace(/^(?:claude-desktop-|deepseek-|zcode-|antigravity-|claude-|grok-|hermes-|opencode-|pi-)/,'');
    return sessionSpeedClient.sessionSpeed(agent==='antigravity'?'agy':agent,sessionId);
  }
  const delegated=query.threadId?crossHarnessTasks?.descendants(query.threadId)??[]:[];
  for(const child of delegated){
    if(!child.childId||threadAgent(child.childId)==='codex')continue;
    const tokens=store.readAgentMeta(child.childId)?.tokens;
    if(tokens)store.sessionUsage?.record(child.childId,tokens,new Date().toISOString());
  }
  if(agent==='codex')return usageReader.read(query.threadId,query.days);
  if(agent==='antigravity'){
    const isDesktop=query.threadId?agyDesktopSessions.isDesktopSession(query.threadId):query.agent==='agy-desktop';
    const selectedModel=query.model||(query.threadId?store.readAgentMeta(query.threadId)?.model||(isDesktop?'antigravity::desktop/':undefined):query.agent==='agy-desktop'?'antigravity::desktop/':undefined);
    const snapshot=query.tokensOnly==='1'?{}:await agyUsageQuota.read(query.days,query.refreshQuota==='1',selectedModel);
    let tokens:any=query.threadId?readAgyThreadTokens(query.threadId)||store.readAgentMeta(query.threadId)?.tokens||null:null;
    if((!tokens||tokens.contextWindow==null)&&query.threadId&&isDesktop){
      const host=agyDesktopHost();
      if(host){
        const modelHint=store.readAgentMeta(query.threadId)?.model||agyDesktopSessions.summary(query.threadId)?.model||selectedModel;
        const desktop=await agyDesktopUsage(query.threadId.slice('antigravity-'.length),host,modelHint).catch(()=>null);
        if(desktop)tokens=tokens?{...tokens,context:desktop.context,last:desktop.last,contextWindow:tokens.contextWindow??desktop.contextWindow,contextState:tokens.contextState||desktop.contextState}:desktop;
      }
    }
    return {...snapshot,tokens:delegated.length&&query.threadId?store.sessionUsage?.combine(query.threadId,tokens)||tokens:tokens};
  }
  const usage=await sessions.agents.usage(query.threadId||'',agent,query.model);
  // Pi's session file is the durable per-request record. Prefer it over the
  // host snapshot, which older hosts inflated by adding a growing session total
  // on every turn.
  const nativePi=agent==='pi'&&query.threadId?readPiThreadTokens(query.threadId):null;
  const currentTokens=(nativePi?{...(usage.tokens||{}),...nativePi,cacheAccounting:'in-input',
    // The request log carries tokens, not the model window; keep the window the
    // host reported instead of letting the native snapshot blank it.
    contextWindow:nativePi.contextWindow??(usage.tokens as any)?.contextWindow??null}:usage.tokens) as typeof usage.tokens;
  if(query.tokensOnly==='1'){
    const tokens=agent==='zcode'&&query.threadId?await withCurrentZcodeContext(query.threadId,currentTokens,query.model):currentTokens;
    return {tokens:query.threadId?store.sessionUsage?.combine(query.threadId,tokens)||tokens:tokens};
  }
  // Provider balances belong to the account, not to a harness's session total.
  const providerQuotasReading=['pi','opencode','zcode'].includes(agent)
    ? providerQuotaCache.read(agent,async()=>{
      const raw=await sessionSpeedClient.managementRequest('/api/quota-overview?'+new URLSearchParams({harness:agent}),undefined,2500);
      if(!Array.isArray(raw?.sources))throw Error('供应商额度响应不完整');
      const sources=(raw.sources as ProviderQuotaSource[]).filter(row=>row.source!==agent);
      const missing=(row:ProviderQuotaSource)=>!row.accounts?.length&&(row.error||row.refreshing);
      if(sources.some(missing)){
        const previous=new Map((providerQuotaCache.peek(agent)?.value??[]).map(row=>[row.source,row.accounts??[]]));
        return sources.map(row=>missing(row)?{...row,accounts:previous.get(row.source)?.map(account=>({...account,stale:true}))??[]}:row);
      }
      return sources;
    },{fallbackEmpty:[] as ProviderQuotaSource[],ttlMs:5000,budgetMs:950}).then(result=>({
      sources:result.status==='stale'?result.value.map(row=>({...row,accounts:row.accounts?.map(account=>({...account,stale:true}))})):result.value,
      ...(result.error?{error:result.value.some(row=>row.accounts?.length)?'供应商额度暂不可读取，显示上次记录':'供应商额度暂不可读取'}:{}),
    }))
    : Promise.resolve(undefined);
  if(agent==='zcode'){
    const [quota,tokens,providerQuotas]=await Promise.all([zcodeUsageQuota.read(query.refreshQuota==='1'),query.threadId?withCurrentZcodeContext(query.threadId,usage.tokens,query.model):usage.tokens,providerQuotasReading]);
    return {...usage,quota,providerQuotas,tokens:query.threadId?store.sessionUsage?.combine(query.threadId,tokens)||tokens:tokens};
  }
  if(agent==='opencode'){
    const [quota,tokens,providerQuotas]=await Promise.all([openCodeUsageQuota.read(query.refreshQuota==='1'),usage.tokens,providerQuotasReading]);
    return {...usage,quota,providerQuotas,tokens:query.threadId?store.sessionUsage?.combine(query.threadId,tokens)||tokens:tokens};
  }
  const tokens=delegated.length&&query.threadId?store.sessionUsage?.combine(query.threadId,currentTokens)||currentTokens:currentTokens;
  const providerQuotas=await providerQuotasReading;
  return {...usage,providerQuotas,tokens};
});
registerModelDirectory(app,codex,sessions.agents,publicProxySecret);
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
  const viaPublic=request.headers['x-public-proxy-secret']===publicProxySecret&&publicProxySecret!=null;
  const checks=Promise.allSettled([codex.status(),sessions.agents.health(refresh,viaPublic)]);
  const health=await agentHealthMonitor.enrich(checks.then(([status,agents])=>{
    const runtime=status.status==='fulfilled'?status.value:null;
    return [{agent:'codex',name:'Codex',publicAllowed:publicAgentAllowed('codex'),available:runtime?.initialized===true,installed:runtime?.cliAvailable===true||runtime?.running===true,state:runtime?.initialized?'ready':runtime?.running?'connecting':'unavailable',version:runtime?.cliVersion||'',reason:runtime?.lastError||(status.status==='rejected'?'Codex 状态读取失败':''),pendingRequests:runtime?.pendingRequests||0,supportsRestart:true,checkedAt:new Date().toISOString()},...(agents.status==='fulfilled'?agents.value:[])];
  }));
  const [,agents]=await checks;
  return {checkedAt:new Date().toISOString(),...health,error:agents.status==='rejected'?'助手状态读取失败，请重新检查':''};
});

/**
 * Harness switches. Reading is open to any paired device (the phone shows the
 * same state); changing one is an administrative action and runs locally.
 * Disabling a harness releases its agent host scope and stops its session
 * watcher, and refuses while that harness still has a running turn.
 */
const harnessSwitchLocal=(request:any)=>['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.ip)&&!request.headers['x-public-proxy-secret']&&constantTimeEquals(bearerToken(request)??'',config.token);
app.get('/api/settings/harnesses',async()=>({harnesses:enumerateHarnesses(config)}));
// Both verbs: the console's /manage forwarder only relays GET and POST, while
// direct console and phone callers use PUT.
for(const method of ['PUT','POST'] as const)app.route({method,url:'/api/settings/harnesses',handler:async(request:any,reply:any)=>{
  if(!harnessSwitchLocal(request))return reply.code(403).send({error:'请在电脑本机管理 Harness 开关'});
  const body=z.object({agent:z.string().max(32),enabled:z.boolean(),force:z.boolean().optional()}).strict().parse(request.body);
  const agent=body.agent as import('./services/agentProtocol.js').Agent;
  if(!agentNames[agent])return reply.code(400).send({error:'未知的 Harness'});
  if(!body.enabled){
    const scope:null|'zcode'|'opencode'=agent==='zcode'?'zcode':agent==='opencode'?'opencode':null;
    // ZCode/OpenCode turns run inside their scoped agent host; disabling the
    // harness without resolving them would orphan the turn and its approvals.
    const active=scope?sessions.agents.scopeActive?.(scope)??0:0;
    if(active>0&&!body.force)return reply.code(409).send({error:`${agentNames[agent]} 仍有 ${active} 个运行中会话，请结束后再关闭`,active});
  }
  const harnesses=await setHarnessEnabled(config,agent,body.enabled);
  syncDisabledHarnesses();
  const scopeAgent=agent==='zcode'||agent==='opencode'?agent:null;
  if(body.enabled){
    await mountHarnessWatchers();
    if(scopeAgent)sessions.agents.setScopeEnabled?.(scopeAgent,true);
  }else{
    if(agent==='deepseek'||agent==='zcode'||agent==='claude'||agent==='antigravity')await unmountHarnessWatchers(agent);
    if(scopeAgent){
      sessions.agents.setScopeEnabled?.(scopeAgent,false);
      sessions.agents.releaseScope?.(scopeAgent);
    }
  }
  app.log.info({agent,enabled:body.enabled},'harness switch changed');
  return {harnesses};
}});

app.get("/api/settings/approval-summary", async () => ({
  summary: await readApprovalPolicySummary(),
}));

registerGatewaySettings(app,config,codex,sessions);

app.put("/api/settings/user", async (request) => {
  const body = settingsSchema.parse(request.body);
  await assertAvailableModel(codex,body.model);
  return { settings: await writeUserSettings(body) };
});

app.get("/api/settings/user/raw", async () => ({
  config: await readUserSettingsRaw(),
}));

app.put("/api/settings/user/raw", async (request) => {
  const body = rawSettingsSchema.parse(request.body);
  return { config: await writeUserSettingsRaw(body.content) };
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

const address = await app.listen({ host: config.host, port: config.port });
// History discovery and CLI-host recovery can span hundreds of conversations.
// Let the listener and heartbeat serve clients while those snapshots warm up.
void hostedAgents.ready().catch(error=>app.log.warn({error},'执行器暂不可用，将自动重连'));
// Worker startup is ~500ms per lane. Boot them while the desktop reconnects so
// the first conversation open does not pay it.
void warmHistoryWorkers().catch(error=>app.log.warn({error},'历史读取线程预热失败'));
// Publish the switches before any background lane starts, so the console and
// supervisor never run one tick against a stale map after a gateway restart.
await writeHarnessSwitchMirror(config).catch(()=>{});
// A harness switched off before the restart must stay off: apply the stored
// switches to the agent-host scopes before any watcher or catalogue is mounted,
// otherwise the first message would start the host again.
for(const scope of ['zcode','opencode'] as const)sessions.agents.setScopeEnabled?.(scope,harnessEnabled(config,scope));
await mountHarnessWatchers();
if(codex.desktopApprovalStatus().bridgeConfigured)void codex.start().catch(error=>app.log.error(error,'Shared backend startup failed'));
setTimeout(()=>void usageReader.sampleQuota().catch(()=>{}),30000).unref();
setInterval(()=>void usageReader.sampleQuota().catch(()=>{}),300000).unref();
const wss = new WebSocketServer({ noServer: true });
const desktopWss=new WebSocketServer({noServer:true,maxPayload:2*1024*1024});
app.server.on("upgrade", (request, socket, head) => {
  if (handlePreviewUpgrade(request, socket, head)) return;
  const url=new URL(request.url??'/', 'http://gateway');
  if(url.pathname==='/ws/desktop'){
    const header=request.headers.authorization;
    const token=typeof header==='string'&&header.startsWith('Bearer ')?header.slice(7):url.searchParams.get('token')||'';
    // Constant-time before any local-only gate: the upgrade path must not
    // leak the admin token's bytes to a timing probe from remote sockets.
    const cert=constantTimeEquals(token,config.token)?undefined:store.certificateForToken(token);
    if(!isLocalDesktopSocket(request)||!token||(!constantTimeEquals(token,config.token)&&!store.isValidDeviceToken(token))||(cert&&!verifyDeviceProof(cert,'GET',deviceProofTarget(request.url??'/ws/desktop',request.headers,publicProxySecret),request.headers))){socket.destroy();return;}
    desktopWss.handleUpgrade(request,socket,head,client=>remoteDesktop.attach(url.searchParams.get('session')||'',token,request.socket.remoteAddress||'',client,()=>constantTimeEquals(token,config.token)||store.isValidDeviceToken(token)));
    return;
  }
  if (url.pathname !== "/ws") { socket.destroy(); return; }
  wss.handleUpgrade(request, socket, head, client => wss.emit("connection", client, request));
});

wss.on("connection", (socket, request) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
  const identity = authManager.authenticateWsUpgrade(request);
  if (!identity) {
    socket.close(1008, "unauthorized");
    return;
  }
  const proxyHeader=request.headers['x-public-proxy-secret'];
  const viaPublic=typeof proxyHeader==='string'&&publicProxySecret!=null&&proxyHeader===publicProxySecret;
  const certificate=identity.isAdmin?undefined:identity.certificate;
  if((proxyHeader&&!viaPublic)||(viaPublic&&!certificate)||(certificate&&!verifyDeviceProof(certificate,'GET',deviceProofTarget(request.url??'/ws',request.headers,publicProxySecret),request.headers))){socket.close(1008,'device_certificate_required');return;}

  if (!identity.isAdmin) {
    void store.touchDeviceByTokenHash(identity.tokenHash, {
      name: url.searchParams.get("device") ?? undefined,
      userAgent: request.headers["user-agent"],
    });
  } else {
    void store.rememberDevice({
      name: url.searchParams.get("device") ?? undefined,
      userAgent: request.headers["user-agent"],
    });
  }

  const authorized = () => authManager.isIdentityActive(identity);
  const streamThread=url.searchParams.get('streamThread');
  if(streamThread!==null&&streamThread.length>512){socket.close(1008,'invalid_stream_thread');return;}
  hub.add(socket, authorized,url.searchParams.get('activityDetails')==='deferred',streamThread??undefined,viaPublic?'public':'local');
  socket.on("message", (raw) => {
    if (!authorized()) { socket.close(1008, "unauthorized"); return; }
    let preparing=false;
    void (async () => {
      const identity=JSON.parse(raw.toString()) as ClientCommand|{type:'connection.ping';requestId?:unknown}|{type:'thread.focus';threadId?:unknown;requestId?:unknown};
      if(identity.type==='connection.ping'){
        if(typeof identity.requestId!=='string'||!identity.requestId||identity.requestId.length>128)throw new Error('Invalid connection probe');
        socket.send(JSON.stringify({type:'connection.pong',requestId:identity.requestId}));
        return;
      }
      if(identity.type==='thread.focus'){
        if(typeof identity.threadId!=='string'||identity.threadId.length>512||typeof identity.requestId!=='string'||!identity.requestId||identity.requestId.length>128)throw new Error('Invalid thread subscription');
        hub.focusStream(socket,identity.threadId,identity.requestId);
        return;
      }
      const message = clientCommandSchema.parse(identity);
      if(message.type==='thread.start'||message.type==='turn.start'){preparing=true;preparingClientSubmissions++;}
      if('threadId' in message)assertControllableThread(message.threadId||'');
      if(viaPublic&&(message.type==='debug.echo'||(message.type==='thread.start'&&!publicAgentAllowed(modelAgent(message.model)))||((message.type==='turn.start'||message.type==='thread.resume')&&!publicAgentAllowed(threadAgent(message.threadId)))))throw new Error('此助手的公网访问已关闭');

      if (message.type === "thread.start" || message.type === "thread.resume" || message.type === "turn.start") {
        await validateAgentModel(message.model,'threadId' in message?message.threadId:undefined);
        if (message.type !== 'thread.start' || message.projectPath) {
          message.projectPath = await assertProjectAccess(message.projectPath, "threadId" in message ? message.threadId : undefined, true);
        }
      }
      if(message.type==='turn.interrupt'&&threadAgent(message.threadId)==='codex'){
        const completed=await interruptCodexThread(message.threadId,message.requestId);
        if(completed){
          socket.send(JSON.stringify(completed));
          return;
        }
      }else await sessions.handleClientCommand(message,viaPublic,false,identity);
    })().catch(async(error) => {
      const message = (() => {
        try {
          return JSON.parse(raw.toString()) as { type?:string; replaceTurnId?:string;threadId?: string; requestId?: string; text?:string; images?:{id:string;name:string}[]; files?:FileAttachment[]; model?:string; effort?:string; mode?:"plan"|"default"; fast?:boolean; permission?:'ask'|'auto'|'full'|'custom' };
        } catch {
          return {};
        }
      })();
      // A send onto a live turn means "并入当前回复", not "排队等下一轮".
      // Try the guide path first, exactly like the 改为引导 action, and only
      // fall back to the retained queue when the agent cannot be steered. The
      // runtime can briefly refuse commands mid-tool; retry before queueing.
      if(message.type==='turn.start'&&!message.replaceTurnId&&message.threadId&&isWriterOccupied(error)
        &&!(message.mode==='plan'||message.fast===true)){
        const threadId=message.threadId;
        const zcode=threadAgent(threadId)==='zcode';
        const guide=async()=>{
          let lastSteerError:unknown=error;
          for(const gap of [0,1200,2600]){
            if(gap)await new Promise(resolve=>setTimeout(resolve,gap));
            try {
              await sessions.steer(threadId,message.text||'',message.images||[],message.files||[],
                undefined,message.requestId,message.permission,message.model,message.effort);
              return;
            }catch(steerError){
              lastSteerError=steerError;
              if(zcode&&steerError instanceof ZcodeTurnEnded)break;
              if(!isWriterOccupied(steerError))throw steerError;
            }
          }
          if(zcode){
            if(isWriterOccupied(lastSteerError)){
              try{await zcodeDesktopSteer.stop(threadId);}catch{}
            }
            if(await zcodeDesktopSteer.deliver(threadId,message.text||'',message.images||[],message.files||[],
              message.requestId,message.model,message.effort))return;
          }
          throw lastSteerError;
        };
        try{
          // Reuse the original submission receipt so reconnects await the same
          // fallback and an unknown delivery stays recorded as uncertain.
          if(zcode)await sessions.receipts.run({...message,type:message.type},guide,()=>{});
          else{
            await guide();
            if(message.requestId)await sessions.receipts.markGuided(message.requestId,threadId);
          }
          socket.send(JSON.stringify({type:'message.steered',threadId,requestId:message.requestId}));
          return;
        }catch(steerError){error=steerError;}
      }
      if(message.type==='turn.start'&&!message.replaceTurnId&&message.threadId&&isWriterOccupied(error)){
        try {
          const queued=followups.add({id:message.requestId||randomUUID(),threadId:message.threadId,text:message.text||'',images:message.images||[],files:message.files||[],model:message.model,effort:message.effort,mode:message.mode,fast:message.fast,permission:message.permission,sourcePublic:viaPublic,resume:true,error:userFacingError(error)});
          if(message.requestId)await sessions.receipts.markQueued(message.requestId,message.threadId);
          socket.send(JSON.stringify({type:'message.queued',threadId:message.threadId,requestId:message.requestId,queueId:queued.id,message:queued.error}));
          return;
        }catch(queueError){error=queueError;}
      }
      socket.send(JSON.stringify({
        type: "error",
        threadId: message.threadId,
        requestId: message.requestId,
        message: userFacingError(error),
      }));
    }).finally(()=>{if(preparing)preparingClientSubmissions--;});
  });
});

app.log.info(`Gateway listening at ${address}`);
app.log.info(`Config: ${serverConfigPath()}`);
app.log.info(`State: ${stateStorePath()}`);
app.log.info("Access token is stored in server.json");

async function assertProjectAccess(projectPath?: string, threadId?: string, allowProjectlessAgyDesktop = false): Promise<string> {
  const requested = projectPath || store.threads.find(thread => thread.id === threadId)?.projectPath;
  const normalize = (value: string) => process.platform === "win32" ? canonicalProjectPath(value).toLowerCase() : canonicalProjectPath(value);
  const parent=threadId&&(store.sideParent(threadId)||(store.isEphemeral(threadId)?store.threads.find(thread=>thread.id===threadId)?.forkedFromId:undefined));
  if(parent){
    const directory=await assertProjectAccess(undefined,parent,allowProjectlessAgyDesktop);
    if(requested&&normalize(requested)!==normalize(directory))throw new Error('侧聊目录与主会话不一致');
    return directory;
  }
  if (requested && (await listProjects(config)).some(project => normalize(project.path) === normalize(requested))) return canonicalProjectPath(requested);
  // Only the directory recorded by the desktop for this exact task is auto-added.
  if (threadId) {
    const agyDesktopThread=threadAgent(threadId)==='antigravity'&&!sessions.agents.owns(threadId)
      ?agyDesktopSessions.list().find(session=>session.thread.id===threadId)?.thread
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
          (agyDesktopThread || agyDesktopSessions.isDesktopSession(threadId))) return '';
        throw new Error('该任务的原目录已不存在或电脑当前无法访问');
      }
      await addProject(config, directory);
      hub.publish({type:'projects.changed'});
      return directory;
    }
    if (allowProjectlessAgyDesktop && !requested && !desktopThread?.projectPath && threadAgent(threadId) === 'antigravity') {
      const meta = store.readAgentMeta(threadId);
      if (agyDesktopThread || agyDesktopSessions.isDesktopSession(threadId) || (!meta?.session && meta?.model?.startsWith('antigravity::desktop/'))) {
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

function publicBaseUrl(): string {
  const preferred=pairAddresses(config.host,config.port,Boolean(config.https?.enabled))[0];
  if(preferred) return preferred.url;
  const scheme = config.https?.enabled ? "https" : "http";
  if (config.host !== "0.0.0.0") {
    return `${scheme}://${config.host}:${config.port}`;
  }
  const address = Object.values(os.networkInterfaces()).flat().find((item) => item && !item.internal && item.family === "IPv4" && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address));
  return `${scheme}://${address?.address ?? "127.0.0.1"}:${config.port}`;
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
