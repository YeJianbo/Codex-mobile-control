import {createHash,createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {existsSync,mkdirSync} from 'node:fs';
import {realpath} from 'node:fs/promises';
import path from 'node:path';
import {DatabaseSync,type StatementSync} from 'node:sqlite';
import {HostPeerProofIssuer,HuddleMailWriter,HuddleSubagents,type MailCursor} from './huddleSubagents.js';
import {z} from 'zod';
import type {GatewayEvent} from '../types.js';
import type {CommandReceipt} from './commandReceipts.js';
import {modelAgent,threadAgent} from './agentProtocol.js';
import {codexHome} from './paths.js';
import {assertSubagentCapability,intersectSubagentPolicies,narrowSubagentPolicy,unknownParentPolicy,defaultDelegationPolicy,canonicalPath,insidePath,geminiRemoteParentPrefix,geminiWorkspacePolicy,geminiHuddleDirectory,type SubagentPolicy} from './subagentPolicy.js';
import {buildSubagentTaskText,compactSubagentResult,receiptEvidence,fitReceiptLines,withQuestionChannel} from './subagentPrompt.js';
import {rustAdmission,rustBatchPlan,rustRead,rustSubmit,rustTerminal,rustTerminalNotice,rustBarrier,rustRecovery,rustProgress,warmAdmission,warmTaskReader} from './rustRead.js';
import {readTaskIndex,readTaskListing,projectQueueListing,projectPersistedListing,projectNativeListing,type TaskListingPeer as ListingPeer,type TaskListingRemote as ListingRemote,type TaskListingMail as ListingMail,type TaskListingRoundHeader as RoundHeader,type TaskListingItem,type TaskListingProjectionContext,type TaskListingQuery} from './crossHarnessTaskListing.js';
import {gatewayPolicy} from './gatewayPolicy.js';
import {SubagentContextBoard} from './subagentContextBoard.js';
import {rustReadSync} from './rustSync.js';
import {peerProofChildPattern} from './peerProofStore.js';
import type {EcnuSample} from './quotaService.js';
import {defaultPiDispatch,type PiBackoff,piFailureKind,isEcnuMax,deepseekModel,museModel,ecnuOffPeak,ecnuMaxModel,ecnuMaxSlots,generalModelFamily,buildConcurrencyStatus,evaluateConcurrency,getConcurrencyStatusProvider,normalizeConcurrencyPolicy,setConcurrencyStatusProvider,type ActiveTaskRef,type ConcurrencyPolicyInput,type ConcurrencyStatus,type QueuedTaskRef,type ResolvedConcurrencyPolicy} from './concurrencyScheduler.js';
import {decideDispatchRecovery,dispatchReceiptPlan,type DispatchRecoveryDecision} from './dispatchRetryPolicy.js';
import {OrchestrationMetricsTracker,type OrchestrationSummary} from './orchestrationMetrics.js';
import type {GroupGrantPair,HuddleBatchGroupSummary,RawWorkflowMessage} from './agentBus.js';
import {batchScopeKey,projectScopeKey,type ArtifactRegistry,type WriteLease,type WriteLeaseRegistry} from './collaborationArtifacts.js';
import {runDeterministicNode} from './deterministicNodes.js';
import {yieldToEventLoop} from './sqliteWriteRetry.js';
import {evaluateDagReadiness,type DagNodeInput,type DagNodeStatus,type DagReadinessResult} from './dagScheduler.js';

// Shared task/round/permission shapes for the unified subagent layer. This
// service owns them; adapters and catalogs only read these types.
export type CrossHarnessAccessMode='read'|'write';
// Local reuse estimates, based on the Dec 26–28 request gaps. Providers may
// evict earlier or keep the prefix longer. Only activity in a model round
// contributes to these windows.
export const cacheHotWindowMs=5*60_000;
export function cacheReuseWindowMs(model:string){
  if(/^codex::(?:[^/]+\/)?gpt-6\.(?:3-astra|2-sol|1-terra)(?:$|[-.])/i.test(model))return 30*60_000;
  const helium=/^antigravity::(?:.*[-/])?helium(?:$|[-.])/i.test(model);
  const glm=/^zcode::(?:[^/]+\/)?glm[-.]/i.test(model);
  if(generalModelFamily(model)||helium||glm)return 15*60_000;
  return cacheHotWindowMs;
}
const modelActivityTypes=new Set(['message.delta','reasoning.summary','tool.started']);
export type Task={reuse?:{lastModelAt?:string;cacheRemainingSec?:number;cacheAffinity?:'hot'|'recent'|'unconfirmed';idleSinceModelSec?:number;contextTokens?:number;cacheHitPct?:number;lastActivityAt?:string;lastRoundAt?:string};piAuto?:number|null;id:string;parentId:string;projectPath:string;workstream?:string|null;model:string;effort:string|null;execution?:'direct'|'native-schedule';childId:string|null;accessMode:string;writablePaths:string|null;taskPolicy?:string|null;roleContext?:string|null;name?:string|null;createdAt:string;hidden:number;workflowRunId?:string|null;workflowNodeId?:string|null};
type PoolCounts=Omit<ConcurrencyStatus,'policy'|'sampledAt'>;
type GrantPolicyTask=Pick<Task,'projectPath'|'taskPolicy'|'accessMode'|'model'|'writablePaths'>;
type DispatchRoundHead=Pick<Round,'id'|'taskId'|'requestId'|'queueState'|'dispatchReason'|'batchId'|'createdAt'>;
type StopTaskHead=Pick<Task,'id'|'parentId'|'childId'|'projectPath'>;
type StopRoundHead={id:string;requestId:string;queueState:string|null;batchId:string|null;hasCompletion:boolean;hasLocalError:boolean};
// Compact persisted-terminal facts from the batch plan snapshot. The host
// checks binding, dispatch and activity before reusing a receipt
// and falls back to the full inspect when any check is uncertain.
type PreparedFollowupFacts={state:'completed'|'failed'|'interrupted';version:string;childId:string;roundId:string;requestId:string;lastModelAt:string|null;hasDispatchReason:boolean};
export type Round={admittedAt?:number|null;promotionToken?:string|null;dispatchReason?:string|null;dispatchOutcome?:string|null;id:string;taskId:string;requestId:string;fingerprint:string;accessMode:string|null;taskPolicy?:string|null;createdAt:string;localError:string|null;localState:string|null;notifyParent:number;parentNotifiedAt:string|null;notificationError:string|null;completion:string|null;resultVersion?:string|null;batchId?:string|null;notificationId?:string|null;parentNotifiedVersion?:string|null;parentConsumedAt?:string|null;parentConsumedVersion?:string|null;deliveredAt?:string|null;deliveredVersion?:string|null;deliveryUncertainAt?:string|null;deliveryUncertainVersion?:string|null;wakePendingAt?:string|null;parentStopAt?:string|null;approvalNoticeAt?:string|null;approvalQuestionId?:string|null;leaseNoticeAt?:string|null;queueState?:string|null;queueReason?:string|null;queuePosition?:number|null;queuedAt?:string|null;dispatchAuth?:string|null;dispatchCommand?:string|null};
type DispatchSnapshot={task:Task;latest:DispatchRoundHead};
type PromotedDispatch={promotion:'stale'|'cancelled'}|({
  promotion:'owned';command:Submit&{cmcHandoffRound?:string};dispatchAuth?:string|null;admittedAt?:number|null;
}&(DispatchSnapshot|{task?:undefined;latest?:undefined;dispatchReason?:string|null}));
type PromotionRound=Pick<Round,'id'|'taskId'|'requestId'|'batchId'|'queueState'|'queueReason'|'queuePosition'|'queuedAt'|'promotionToken'|'notifyParent'|'leaseNoticeAt'>;
type NoticeTask=Pick<Task,'id'|'parentId'|'childId'|'model'|'name'>;
type RecoveryClaim=Pick<Round,'id'|'taskId'|'requestId'|'approvalQuestionId'|'approvalNoticeAt'>&{childId:string|null;parentId?:string;workflow?:boolean};
type RecoveryRow=RecoveryClaim&Pick<Round,'resultVersion'|'wakePendingAt'>&{
  parentId:string;hasCompletion:boolean;notificationError:boolean;urgent:boolean;needsInspection:boolean;
};
export type RoundNoticeFields=Pick<Round,'id'|'taskId'|'resultVersion'|'notificationId'|'approvalNoticeAt'|'approvalQuestionId'|'leaseNoticeAt'>;
type RecoveryPage={after:number;upper:number;rows:RecoveryRow[]};
type RecoveredPayload=Pick<CrossHarnessCompletion,'taskId'|'parentId'|'childId'|'model'|'state'|'result'|'error'>&{name:string|null};
type ReceiptActivity={roundId:string;inputTokens:number|null;cachedInputTokens:number|null;lastModelAt:string|null};
type NotificationHeader=Pick<Round,'id'|'batchId'|'notifyParent'|'notificationError'|'notificationId'|'resultVersion'|
  'parentConsumedAt'|'parentConsumedVersion'|'parentNotifiedAt'|'parentNotifiedVersion'|'deliveredAt'|'deliveredVersion'|
  'deliveryUncertainAt'|'deliveryUncertainVersion'|'wakePendingAt'|'parentStopAt'|'completion'>&{currentRound:number;noticeToken:string|null;rowid:number;roundInputTokens:number|null;roundCachedTokens:number|null};
export type CrossHarnessCompletion={reuseHint?:string;lastModelAt?:string;id:string;taskId:string;roundId:string;parentId:string;childId:string|null;model:string;state:string;result:string;error?:string;version:string;urgency?:'urgent';parentQuestion?:{id:string;question:string}};
// Parent-wake urgency is derived only from evidence already on the round:
// a terminal failure the dispatch recovery policy escalates (permission /
// config — no same-channel retry or authorized fallback can repair it) or
// an explicit corrupt-record fatal. Ordinary failures, rate limits,
// writer-occupied and uncertain submissions stay recoverable/probe-first
// and never interrupt a running parent. Approval blocks and write lease
// conflicts are not terminal completions; they ride synthetic urgent
// notices (see notifyRoundBlocked) on the same callback lane.
export function parentCompletionUrgency(state:string,error?:string|null):'urgent'|undefined{
  if(state!=='failed'||!error)return undefined;
  if(/权限[^.\n]{0,12}损坏|策略[^.\n]{0,12}损坏/.test(error))return 'urgent';
  try{return decideDispatchRecovery({errorMessage:error}).action==='escalate'?'urgent':undefined;}catch{return undefined;}
}
export function completionResultVersion(state:string,result:string,error?:string|null){
  return createHash('sha256').update(JSON.stringify([state,result,error||''])).digest('hex').slice(0,16);
}
// One-line, length-bounded summary of a task's own text. Stored as the task
// name at dispatch time (Gemini remote tasks) and reused as the list title,
// so a management list never has to read session content back.
//
// Naming fallback: an explicit label / preset role name always wins. When
// neither exists, the name is derived from the caller's ORIGINAL task text
// (the part after the gateway's `本轮任务：` marker in a wrapped dispatch
// prompt), never from the injected boilerplate (project directory,
// permission / approval lines, division-of-labour notices). The first
// meaningful sentence is kept so the real verb and object survive; a short
// topic-only first sentence is joined with a following verb sentence.
const taskNameBoilerplateLine=/^(项目目录：.*|本轮权限（父会话实际授予）：.*|继续同一子任务：.*|按分工执行.*|按约定格式回报.*|你是父会话派发的统一子代理.*|-\s*(审批|写入|只读)：.*|同批并行任务（网关分配.*|前置任务交接摘要.*)$/;
const taskNameVerbPrefixes=['修复','修正','修','修改','更新','实现','开发','新增','添加','删除','移除','重构','优化','调查','排查','分析','检查','核查','验证','测试','设计','撰写','编写','创建','处理','解决','补齐','完善','梳理','整理','生成','制作','部署','发布','调整','替换','迁移','接入','集成','Fix','fix','Implement','implement','Update','update','Refactor','refactor','Add','add','Remove','remove','Investigate','investigate','Analyze','analyse','Debug','debug','Create','create','Build','build','Write','write','Review','review','Test','test','Handle','handle','Resolve','resolve','Optimize','optimize','Improve','improve'];
function taskTextBody(raw:string):string{
  if(!raw.trim())return '';
  const marker='本轮任务：';
  let body=raw;
  const lineMarker=raw.search(/(^|\n)本轮任务：/);
  if(lineMarker>=0)body=raw.slice(raw.indexOf(marker,lineMarker)+marker.length);
  else if(raw.includes('本轮权限')&&raw.includes(marker))body=raw.slice(raw.indexOf(marker)+marker.length);
  for(const tail of ['\n同批并行任务（','\n前置任务交接摘要']){const cut=body.indexOf(tail);if(cut>=0)body=body.slice(0,cut);}
  if(body===raw){
    body=raw.split(/\r?\n/).map(line=>line.trim()).filter(line=>line&&!taskNameBoilerplateLine.test(line)&&!line.startsWith('```')).join('\n');
  }
  return body.trim();
}
export function isInternalTaskText(value:unknown):boolean{
  if(typeof value!=='string'||!value)return false;
  return value.includes('本轮任务：')
    ||value.includes('本轮权限（父会话实际授予）')
    ||value.includes('继续同一子任务：沿用原子会话与模型')
    ||value.includes('你是父会话派发的统一子代理')
    ||/项目目录：[^\n\r]*本轮权限（父会话实际授予）/.test(value);
}
export function deriveTaskName(value:unknown,limit=80):string{
  const body=taskTextBody(String(value??''));
  if(!body)return '';
  const sentences:string[]=[];
  for(const piece of body.split(/\r?\n/)){
    const line=piece.trim().replace(/^#{1,6}\s*/,'').replace(/^[-*+]\s+/,'').replace(/^>\s*/,'').replace(/^\d+[.)、]\s*/,'');
    if(!line||line.startsWith('```')||taskNameBoilerplateLine.test(line))continue;
    if(/^(任务|本任务|待办事项|请完成以下任务|任务如下|具体任务如下)[:：]?$/.test(line))continue;
    for(const part of line.split(/(?<=[。！？；;])\s*|(?<=\.)\s+(?=[A-Z(])|(?<=。)\s*/)){
      const sentence=part.replace(/\s+/g,' ').trim().replace(/[。！？；;]+$/,'').trim();
      if(sentence&&!taskNameBoilerplateLine.test(sentence))sentences.push(sentence);
    }
  }
  const first=sentences[0]??'';
  if(!first)return '';
  let name=first;
  const second=sentences[1]??'';
  const verbOf=(text:string)=>taskNameVerbPrefixes.some(prefix=>text.startsWith(prefix));
  if(second&&[...first].length<=12&&!verbOf(first)&&verbOf(second))name=`${first}：${second}`;
  const capped=Math.max(1,Math.floor(limit)||80);
  return [...name.replace(/\s+/g,' ').trim()].slice(0,capped).join('').trim().replace(/[，。！？；;：、.]+$/,'').trim();
}
// Display cleaning for an already-stored name/title: ordinary names pass
// through unchanged; wrapped dispatch boilerplate is replaced by the name
// derived from the original task body (or null when nothing meaningful
// survives, e.g. a title truncated before the original task starts).
export function cleanTaskDisplayName(value:unknown):string|null{
  if(typeof value!=='string')return null;
  const text=value.replace(/\s+/g,' ').trim();
  if(!text)return null;
  if(isInternalTaskText(text))return deriveTaskName(text)||null;
  return [...text].slice(0,240).join('').trim()||null;
}
export function boundedTaskTitle(value:unknown){
  return deriveTaskName(value);
}
export type RemoteMcpTaskSummary={taskId:string;sessionId?:string;harness:string;model:string;effort:string;title:string;status:string;updatedAt:string};
export type RemoteMcpTaskPage={tasks:RemoteMcpTaskSummary[];hasMore:boolean;nextCursor?:string};
// Local-admin conversation read over durable peer_messages: without a peer,
// one summary row per counterpart participant (peerId is the stored
// sender/target task id — the session id for live participants); with a
// peer, that pair's messages. peerId on the way in may be the counterpart's
// participant id or its session/child id; resolution maps between them.
export type HuddleConversationPeer={peerId:string;threadId?:string;threadTitle?:string;name:string;preview:string;createdAt:string;count:number};
export type HuddleConversationMessage={id:string;direction:'incoming'|'outgoing';text:string;createdAt:string;kind:PeerMessageKind;state:string;replyTo?:string;deliveryState?:string;processedAt?:string|null;repliedAt?:string|null;readAt?:string|null;injectedAt?:string|null};
export type HuddleConversationsPage={peers:HuddleConversationPeer[];nextCursor?:string}|{messages:HuddleConversationMessage[];nextCursor?:string};
// User-initiated send inside one authenticated main session's own Huddle
// conversation. peerId is resolved exactly like HuddleConversationPeer.peerId
// (participant/task id or its session alias); no Agent proof is involved.
export type HuddleThreadSendInput={peerId:string;kind:PeerMessageKind;text:string;replyTo?:string;clientRequestId:string};
export type HuddleThreadSendResult={message:{messageId:string;state:string;deliveryState?:string;autoWake?:boolean;wakePolicy?:string;deliveryHint?:string;kind?:PeerMessageKind;replyTo?:string|null;text?:string;createdAt?:string;direction?:'incoming'|'outgoing'};duplicate:boolean};
export function completionNotificationId(taskId:string,roundId:string,version:string){
  return 'cross-result-'+createHash('sha256').update(`${taskId}\0${roundId}\0${version}`).digest('hex');
}
// ---- Batches -------------------------------------------------------------
// A batch is one parent's fixed, ordered member set dispatched in a single
// durable transaction. Member identities are allocated before any dispatch
// (the sibling context injected into every member needs them) and each member
// keeps its own task/round record, so a fan-out can be collected once instead
// of waking the parent per member.
//
// wakeOn 'all' is a barrier: member completions land in their own rounds, but
// only the fixed member set being entirely terminal emits the one logical
// batch receipt that may continue the parent. 'each' keeps the historical
// per-member notification and still records the batch receipt for read-back.
export type BatchWakeOn='each'|'all';
export type BatchDelivery='wait'|'callback'|'passive'|'passive_then_barrier';
export type BatchMemberInput={taskId?:string;workstream?:string;model:string;effort?:string;text:string;execution?:'direct'|'native-schedule';accessMode?:CrossHarnessAccessMode;writablePaths?:string[];approval?:SubagentPolicy['approval'];roleContext?:string;name?:string;fallbackModels?:string[];maxRetries?:number;key?:string;dependsOn?:string[];afterTaskId?:string};
// A dependency resolved once at batch creation to the predecessor's fixed
// task+round: promotion and the failure cascade read that round only, so a
// follow-up round on the predecessor can never silently satisfy (or break)
// a downstream member that was frozen to an earlier round.
export type BatchResolvedDep={key:string|null;taskId:string;roundId:string};
export type BatchStartInput={id:string;parentId:string;projectPath:string;parentContext?:string;wakeOn?:BatchWakeOn;delivery?:BatchDelivery;tasks:Array<Omit<BatchMemberInput,'model'> & {model?:string}>;fallbackModels?:string[];maxRetries?:number};
export type Batch={id:string;parentId:string;clientRequestId:string;fingerprint:string;projectPath:string;wakeOn:BatchWakeOn;delivery:BatchDelivery;createdAt:string;receiptId:string|null;receiptVersion:string|null;receiptPayload:string|null;receiptCreatedAt:string|null;receiptNotifiedAt:string|null;receiptNotifiedVersion:string|null;receiptAckedAt:string|null;receiptAckedVersion:string|null;receiptWakePendingAt:string|null;receiptOutcome:string|null;receiptError:string|null};
export type BatchMemberRow={batchId:string;ordinal:number;taskId:string;roundId:string;parentId:string;label:string|null;createdAt:string;noticeAt:string|null;noticeState:string|null;key?:string|null;dependsOn?:string|null;afterTaskId?:string|null};
export type BatchReceiptMember={taskId:string;roundId:string;ordinal:number;label:string|null;state:string;resultVersion:string|null;result:string;error?:string};
export type BatchReceipt={id:string;version:string;batchId:string;parentId:string;wakeOn:BatchWakeOn;delivery:BatchDelivery;state:string;createdAt:string;members:BatchReceiptMember[]};
export type BatchMemberSnapshot={taskId:string;roundId:string;ordinal:number;label:string|null;model:string;state:string;result:string;resultVersion:string|null;error?:string;queueReason?:string|null;queuePosition?:number|null;queuedAt?:string|null;key?:string|null;dependsOn?:string[];afterTaskId?:string|null};
export type BatchSnapshot={batchId:string;parentId:string;wakeOn:BatchWakeOn;delivery:BatchDelivery;createdAt:string;members:BatchMemberSnapshot[];receipt?:{receiptId:string;version:string;state:string;createdAt:string|null;notifiedAt?:string;ackedAt?:string;members:BatchReceiptMember[]};duplicate?:boolean;concurrency?:ConcurrencyStatus;orchestrationMetrics?:OrchestrationSummary};
type NativeBatchMember=BatchMemberRow&{
  model:string|null;matchedRound:string|null;taskName:string|null;firstCommand?:string|null;roundCommand?:string|null;
  completion?:{state:string;result?:string;error?:string}|null;
}&Pick<Round,'queueState'|'queueReason'|'queuePosition'|'queuedAt'|'localError'|'resultVersion'|'localState'|'requestId'>;
type BarrierMember=BatchReceiptMember&Pick<NativeBatchMember,'taskName'|'firstCommand'|'roundCommand'>&{projectPath:string|null};
type NativeBatch=Pick<BatchSnapshot,'batchId'|'parentId'|'wakeOn'|'delivery'|'createdAt'|'receipt'>&{
  mode:'plan'|'full'|'unchanged';members:NativeBatchMember[];pool?:PoolCounts;
};
export type BatchWaitPlan={batchId:string;wakeOn:BatchWakeOn;delivery:BatchDelivery;createdAt:string;members:Array<{taskId:string;roundId:string;ordinal:number;label:string|null;key?:string|null;dependsOn?:string[];afterTaskId?:string|null}>;receipt?:{receiptId:string;version:string;state:string;createdAt:string|null;notifiedAt?:string;ackedAt?:string}};
export type BatchAck={receiptId:string;version:string;alreadyAcked:boolean;batchId?:string;taskId?:string;roundId?:string;consumed?:number};
export type DagPollProjection={taskId:string;roundId:string;state:string;writablePaths:string|null;result?:string;error?:string;queueReason?:string};
export const maxBatchMembers=16;
export type CreateTaskInput={id:string;parentId:string;projectPath:string;parentContext?:string;model?:string;effort?:string;execution?:'direct'|'native-schedule';text:string;accessMode?:CrossHarnessAccessMode;writablePaths?:string[];approval?:SubagentPolicy['approval'];roleContext?:string;name?:string;intent?:string;fallbackModels?:string[];maxRetries?:number};
export type FollowupRoundInput={id:string;text:string;model?:string;effort?:string;accessMode?:CrossHarnessAccessMode;writablePaths?:string[];approval?:SubagentPolicy['approval'];fallbackModels?:string[];maxRetries?:number};
// Explicit dispatch-time recovery authorization (P1-1). Absent fallbackModels
// means NO model may be switched to, whatever the failure looks like.
export type DispatchAuth={fallbackModels:string[];maxRetries:number};
// A peer message is a durably queued follow-up between two sibling tasks. The
// sender is always resolved from a trusted child session id, never accepted
// from the model, and delivery reuses the target's ordinary follow-up round.
export type PeerMessageState='queued'|'sending'|'inboxed'|'read'|'delivered'|'failed';
// ask: the recipient is expected to answer with a reply (async mailbox
// semantics, never a synchronous RPC and never a wake). tell: fire-and-forget
// notice, no reply expected. reply: an answer quoting a received message via
// replyTo. Legacy senders that
// omit kind default to tell, or to reply when they carry a replyTo.
export type PeerMessageKind='ask'|'tell'|'reply';
type PeerAckPolicy='none'|'received'|'completed';
type PeerAckStatus='received'|'completed'|'blocked';
export type PeerSendInput={targetTaskId:string;text:string;kind?:PeerMessageKind;ackPolicy?:PeerAckPolicy;ackStatus?:PeerAckStatus;replyTo?:string;clientRequestId?:string;expiresAt?:string;replaceMessageId?:string;rootAskId?:string;parentAskId?:string;budget?:number};
// Passive unread-inbox projection attached to peer tool returns. Pure read:
// computing it never marks mail read, never drains the delivery queue and
// never wakes the recipient. Only non-expired, still-authorized unread rows
// addressed to the resolved participant are counted.
type MailboxCounts={unread:number;asks:number;latest?:{id:string;senderTaskId:string|null;senderLabel?:string|null;kind:string;createdAt:string;text:string;expiresAt:string|null}|null};
export type PeerInboxSummary={unread:number;asks:number;latest?:{messageId:string;senderTaskId?:string;senderLabel?:string;kind:PeerMessageKind;createdAt:string;preview:string;expiresAt?:string}};
// Discovery options for peerTargets: query searches the full authorized
// history (idle participants included); without a query the default browse
// ranks active participants first and caps the result (see peerTargets).
export type PeerTargetsOptions={query?:string;limit?:number;includeIdle?:boolean};
// peerHistory options: markRead is set only when the recipient itself reads
// its inbox (its own peer-history tool call); management/activity reads and
// history searches never mark a message read on the recipient's behalf.
// markProcessed is the recipient's explicit handled confirmation (with
// messageId for one message, or the returned page otherwise): it stamps
// processedAt and, like a reply to an ask, clears the unread/wake state by
// moving the row out of 'inboxed' with readAt filled. Plain markRead and
// mailbox injection (injectedAt) never stamp processedAt.
export type PeerHistoryOptions={markRead?:boolean;markProcessed?:boolean;messageId?:string};
// Ordinary agent mail stays inboxed until read. Only explicit workflow
// handoffs and host control messages can use followup or steer.
export type PeerDeliveryMode='followup'|'mailbox'|'steer';
// One gateway-hosted ordinary session as the trusted host sees it. This list
// comes only from host wiring (the gateway's own session registry), never from
// a request body: a thread id the host does not host is not a peer sender or
// recipient, however the caller spells it.
export type LivePeerSession={sessionId:string;agent?:string;model?:string|null;name?:string|null;projectPath:string;running:boolean;mailboxIdle?:boolean;workflowRunId?:string|null;workflowNodeId?:string|null;canSteer?:boolean;hidden?:boolean;files?:string[];updatedAt?:string|null};
// Safe read-only projection for discovery/activity surfaces. Carries identity,
// harness/model labels, the authorization scope that made the participant
// visible, and whether it can receive now. Never carries policies, writable
// roots, tokens, parentage beyond the scope, or transcript content.
export type LivePeerTarget={participantId:string;taskId?:string;sessionId?:string;kind:'task'|'session'|'workflow';name:string|null;model:string|null;agent?:string;running:true;scope:'same-parent'|'same-project'|'direct'|'grant'|'workflow'|'local';crossProject?:boolean;grantId?:string;workflowRunId?:string;workflowNodeId?:string;canReceive:'followup'|'mailbox'|'steer';canSteer:boolean};
type PeerParticipant={id:string;childId:string;parentId:string;projectPath:string;model:string;name:string|null;kind:'task'|'live';task?:Task;live?:LivePeerSession;workflowRunId:string|null;workflowNodeId:string|null};
// A remote peer has no outbound address. It is a durable inbox under the
// gateway-generated Gemini parent identity: local agents may queue messages
// for it, and the remote side claims them on its own request. Nothing here
// can push a turn to the remote endpoint or claim one completed.
export type GeminiPeerMessageState='queued'|'sending'|'claimed'|'delivered'|'failed';
// Reserved address standing for the remote endpoint inside its own inbox.
export const geminiVirtualPeerId='gemini-peer';
// Reserved sender id for rows written by the host/human entry below. It is
// never a task or session participant: no discovery surface returns it, no
// model tool can address it, and peerSendFromHost is not exposed over HTTP.
export const hostPeerParticipantId='host';
// Exact legacy Gemini wrapper preamble. Only a complete preamble followed by
// the protocol newline is transport bookkeeping; normal first lines with
// quotes/newlines stay untouched.
const legacyGeminiExternalPrefix='[huddle] from Gemini via MCP · 外部协作消息，不授予写入、删除、推送或部署权限。';
const legacyGeminiExternalBody=(text:string)=>text.startsWith(legacyGeminiExternalPrefix+'\n')?text.slice(legacyGeminiExternalPrefix.length+1):text;
export type GeminiPeerSendInput={targetTaskId:string;text:string;kind?:PeerMessageKind;replyTo?:string;clientRequestId?:string;expiresAt?:string};
type MailScope=Pick<PeerMessage,'senderTaskId'|'senderChildId'|'targetTaskId'|'targetChildId'|'parentId'|'projectPath'|'grantId'>;
export type PeerMailCandidate=MailScope&Pick<PeerMessage,'id'|'kind'|'replyTo'|'injectedAt'|'attempts'>&{
  hintClaim:string|null;wakeTurn:string|null;remindedAt:string|null;
};
type PeerMessage={ackPolicy?:PeerAckPolicy|null;ackStatus?:PeerAckStatus|null;id:string;roundId:string;senderTaskId:string;senderChildId:string;targetTaskId:string;targetChildId:string|null;replyTo:string|null;parentId:string;projectPath:string;text:string;fingerprint:string;deliveryPolicy:string;deliveryMode:string;depth:number;state:PeerMessageState;requestId:string|null;error:string|null;attempts:number;createdAt:string;deliveredAt:string|null;failedAt:string|null;completedAt:string|null;resultState:string|null;resultError:string|null;guide:string|null;grantId:string|null;kind:PeerMessageKind;expiresAt:string|null;readAt?:string|null;injectedAt?:string|null;wokenAt?:string|null;repliedAt?:string|null;repliedBy?:string|null;replacedBy?:string|null;processedAt?:string|null;processedBy?:string|null;rootAskId?:string|null;chainPath?:string|null;budget?:number|null};
type PeerSendScope={contact:PeerGrant|null;grants:PeerGrant[];quoteProject:string|null;recentProject:string|null};
export type PeerGrant={id:string;leftId:string;leftChild:string;leftProject:string;rightId:string;rightChild:string;rightProject:string;maxMessages:number;createdAt:string;revokedAt:string|null;directUntil?:string|null};
// One row per remote-peer inbox entry. Both directions share this table so a
// remote-initiated task and a local agent's reply form one exchange; the
// remote party is never stored as a local child or task sender.
type GeminiPeerMessage={id:string;parentId:string;projectPath:string;direction:'outbound'|'inbound';taskId:string;senderTaskId:string|null;senderChildId:string|null;senderLabel:string;replyTo:string|null;text:string;fingerprint:string;depth:number;state:GeminiPeerMessageState;kind:PeerMessageKind;expiresAt:string|null;error:string|null;roundId:string|null;requestId:string|null;createdAt:string;deliveredAt:string|null;claimedAt:string|null;completedAt:string|null;resultState:string|null;resultError:string|null;clientRequestId:string|null};
type Submit={requestId:string;threadId?:string;projectPath:string;model:string;effort?:string;execution?:'direct'|'native-schedule';text:string;subagentPolicy?:SubagentPolicy};
type ProgressAckClaim={kind:'round';id:string;mark:string;previous:string|null}|{kind:'ask';id:string};
type InputUsage={input:number;cached:number};
type SubmitRow={
  taskId:string;roundId:string;digest:string;command:Submit;auth:DispatchAuth;accessMode:CrossHarnessAccessMode;
  previousRound?:string;previousVersion?:string;cacheUntilMs?:number;localPi?:boolean;dispatchReason?:string;label?:string|null;roleContext?:string;tokenBase?:number|null;usageBase?:InputUsage;autoTask?:boolean;
  workstream?:string;key?:string|null;afterTaskId?:string|null;deps?:BatchResolvedDep[];handoff?:(BatchResolvedDep&{label:string})[];
  depReason?:string;leaseReason?:string;
};
type DispatchOptions={peerMail?:boolean;workflowMail?:{claim:string;count:number};deadlineMs?:number;acceptEarly?:boolean;notifyParent?:boolean;dispatchAuth?:DispatchAuth};
function assertDispatchOpen(options:DispatchOptions){
  if(options.deadlineMs!==undefined&&Date.now()>=options.deadlineMs)throw Object.assign(Error('派发已超时，未创建新任务或轮次'),{statusCode:408});
}
export type AutoDispatchCandidate={model:string;supportedEfforts:string[]};
type AutoDispatchChoice={model:string;reason:string;effort?:string};
type Port={
  piMaxSessions?:()=>number;
  ecnuDispatchSample?:()=>Promise<EcnuSample>;
  autoDispatchCandidates?:(agents:('pi'|'zcode')[])=>Promise<AutoDispatchCandidate[]>;
  runningEcnu?:()=>string[]|Promise<string[]>;
  childInputUsage?:(id:string)=>InputUsage|undefined;
  childTokens?:(id:string)=>number|null|undefined;
  submit:(command:Submit)=>Promise<unknown>;
  receipt:(requestId:string)=>Promise<Partial<CommandReceipt>|undefined>;
  requestThread:(requestId:string)=>string|undefined;
  // Optional turns window: serve only the last N turns instead of the
  // child's whole transcript. Hosts that cannot honor it simply return
  // the full history, which callers already accept.
  events:(threadId:string,window?:{turns:number})=>Promise<GatewayEvent[]>;
  running:(threadId:string)=>boolean;
  ownedThreadIds?:()=>string[]|undefined;
  // Guidance into a turn that is already running. Only a real admission as
  // 'guide' counts; 'queue' means the target parked the text for later. Peer
  // guidance never preempts the target's own turn.
  steer?:(threadId:string,text:string,requestId:string,expectedTurnId?:string)=>Promise<{delivery:'guide'|'queue'}>;
  // Trusted host registry of gateway-hosted ordinary sessions. Synchronous on
  // purpose: peer discovery/history stay synchronous, and the host wiring
  // reads its in-memory session registry. Absence means no live sessions.
  liveSessions?:(scope:'running'|'recentIdle'|'all')=>LivePeerSession[];
  liveSession?:(childId:string)=>LivePeerSession|undefined;
  peerMailArrived?:(childId:string)=>void;
  workflowInputPending?:(childId:string)=>boolean;
  // The host verifies visible idle main-session identity for mailbox admission.
  // Wake eligibility is checked separately by the delivery worker.
  idleMainSessions?:(projectPath:string)=>Array<{sessionId:string;name?:string;harness:string;updatedAt:string}>;
  idleMainAdmitted?:(sessionId:string,projectPath:string)=>boolean;
  grantedIdleMain?:(sessionId:string)=>Promise<boolean>;
  /** Resolves an active Huddle room's dynamic seat policy for live enforcement (narrow-only). */
  seatPolicy?:(agentId:string,projectPath:string)=>Promise<SubagentPolicy|undefined>|SubagentPolicy|undefined;
  directMainAllowed?:(sessionId:string)=>boolean;
  connected?:(threadId:string)=>boolean;
  activity?:(threadId:string)=>Promise<'running'|'idle'|'unknown'>;
  onRecoveredInterruption?:(threadId:string,checkedAt:string)=>void;
  nativeState?:(task:Task,round:Round)=>Promise<{state:string;result:string;error?:string}|undefined>;
  // Approval wiring owned by the approval adapter: >0 pending native approvals
  // surfaces the task as waiting_approval instead of plain running.
  pendingApprovals?:(threadId:string)=>number;
  parentQuestion?:(threadId:string)=>{id:string;question:string}|undefined;
  allowsUnattributedStart:(threadId:string)=>boolean;
  interrupt:(threadId:string,turnId:string)=>Promise<unknown>;
  relate:(parentId:string,childId:string,model:string)=>void;
  // Best-effort sync of the display name to the real child session's
  // title (host-owned: Codex thread name + gateway thread title). Fired
  // once when a task first binds to its child session, and again after a
  // create dispatch completes; never on follow-ups, so a manual rename
  // by the user is not overwritten.
  nameThread?:(childId:string,name:string)=>void|Promise<void>;
  policy?:(parentId:string,projectPath:string)=>Promise<SubagentPolicy>;
  notifyParent?:(completion:CrossHarnessCompletion)=>Promise<void>;
  suppressNotification?:(notificationId:string,threadId:string)=>void;
  // True while the parent session itself is mid-turn (including blocked in a
  // wait/status call). A completion observed then stays in the durable round
  // inbox instead of being enqueued as a wake bubble immediately; the
  // parent's own status/wait consumption is the ACK. Absence keeps the
  // legacy immediate-notify behavior for hosts that cannot report this.
  parentActive?:(parentId:string)=>boolean;
  parentRetired?:(parentId:string)=>boolean;
  // Parent/target-visible runtime notice (hub event, never a turn): fired
  // when a completion lands in the parent inbox while the parent is still
  // running, and when a peer message lands in a live session's mailbox.
  // Delivery stays with wait/status consumption and the idle wake below;
  // this only makes the pending result visible without interrupting anyone.
  publishEvent?:(event:GatewayEvent)=>void;
  externalMailChanged?:()=>void;
  // Shared Huddle collaboration registries (host-owned single instances, the
  // same objects AgentBus reads): batch members with explicit writable
  // paths lease within their project scope, and a finished batch publishes
  // bounded self-reported handoffs through the deterministic handoff node.
  writeLeases?:WriteLeaseRegistry;
  artifacts?:ArtifactRegistry;
  contextRoots?:()=>readonly string[];
};
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item)).digest('hex');
const orphanedSubmissionTimeoutMs=5*60_000;
// How long a completed round may sit unconsumed in the parent inbox while
// the parent keeps running before one short wake is enqueued. Parent idle
// enqueues immediately; parent consumption (status/wait) cancels at any time.
const batchClaimMs=30_000;
const ReceiptPhase={Header:0,Stamped:1,Claimed:2} as const;
const ReceiptAction={Ignore:0,Consume:1,StampPending:2,Publish:3,PublishAndClaim:4,Claim:5,Release:6,Enqueue:7} as const;
const BarrierPhase={Existing:0,Partial:1,Claimed:2,Enqueued:3} as const;
const BarrierAction={Ignore:0,Proceed:1,Defer:2,WithdrawAndDefer:3} as const;
const parentWakeTimeoutMs=5*60_000;
// Existing task trees still inherit every ancestor's permission limits.
const legacyAncestorLimit=3;
// Share the exact predicate with SQLite's partial index: a new result
// version becomes eligible again even if the previous version was seen.
const unclaimedSql=`notifyParent=1
  AND (parentConsumedAt IS NULL OR parentConsumedVersion IS NOT resultVersion)
  AND (deliveredAt IS NULL OR deliveredVersion IS NOT resultVersion)
  AND (deliveryUncertainAt IS NULL OR deliveryUncertainVersion IS NOT resultVersion)`;
const pendingNotificationSql=`${unclaimedSql}
  AND (parentNotifiedAt IS NULL OR (resultVersion IS NOT NULL AND parentNotifiedVersion IS NOT resultVersion))`;
const pendingProgressSql=`${unclaimedSql}
  AND (resultVersion IS NULL OR progressSeen IS NOT resultVersion)
  AND (queueState IS NOT 'cancelled' OR progressSeen IS NOT 'cancelled')`;
// Sender reminders are independent of the recipient's injection/read cursor.
const pendingOwnerAskSql=`deliveryMode='mailbox' AND kind='ask' AND state='inboxed'
  AND senderTaskId=senderChildId AND targetTaskId<>targetChildId AND grantId IS NULL
  AND senderHintedAt IS NULL AND injectedAt IS NULL AND readAt IS NULL
  AND processedAt IS NULL AND repliedAt IS NULL AND replacedBy IS NULL`;
const peerTextLimit=20_000;
export const huddleSettingsSchema=z.object({
  tellWakeThreshold:z.number().int().min(1).max(16),
  askReminderSeconds:z.number().int().min(10).max(3600),
  askTtlHours:z.number().int().min(1).max(168),
  mergeDelayMs:z.number().int().min(100).max(5000),
  autoRead:z.boolean(),
}).strict();
type HuddleSettings=z.infer<typeof huddleSettingsSchema>;
type TaskStartupState={settingsPayload?:string|null;piBackoff?:PiBackoff[];ecnu?:{failedAt:number;recoveredAt:number}|null};
// Internal direct-contact marker; it is not an admission expiry or a message TTL.
const directIdleMs=24*60*60_000;
const peerMaxTtlMs=7*24*60*60_000;
// Recent activity orders idle discovery and supplies cross-project contact evidence.
export const idleLivePresenceWindowMs=30*60_000;
const peerMonitorIntervalMs=5_000;
const peerLaneSize=8;
const workflowAskDue="parentId GLOB 'workflow-run:*' AND deliveryMode='mailbox' AND kind='ask' AND state='inboxed' AND wokenAt IS NULL AND readAt IS NULL AND processedAt IS NULL AND repliedAt IS NULL";
const peerLanes={
  local:{table:'peer_messages',target:'targetTaskId',where:"state IN ('queued','sending') AND COALESCE(deliveryMode,'followup')!='mailbox'"},
  remote:{table:'gemini_peer_messages',target:'taskId',where:"direction='inbound' AND state IN ('queued','sending')"},
  workflow:{table:'peer_messages',target:'targetTaskId',where:workflowAskDue},
  outcome:{table:'peer_messages',target:'targetTaskId',where:"state='delivered' AND resultState IS NULL AND (guide IS NULL OR guide='failed')"},
} as const;
type PeerLane=keyof typeof peerLanes;
type DispatchHead={previous:string|null;busyChild:string|null;roundRequest:string|null;roundCreated:string|null;roundError:string|null};
type LocalHead=Pick<PeerMessage,'id'|'roundId'|'senderTaskId'|'senderChildId'|'targetTaskId'|'targetChildId'|'replyTo'|'parentId'|'projectPath'|'deliveryPolicy'|'deliveryMode'|'depth'|'state'|'grantId'|'guide'|'kind'|'expiresAt'|'requestId'>&DispatchHead&{senderBusy:number};
type RemoteHead=Pick<GeminiPeerMessage,'id'|'roundId'|'parentId'|'projectPath'|'direction'|'taskId'|'senderLabel'|'replyTo'|'depth'|'state'|'kind'|'expiresAt'|'requestId'>&DispatchHead;
type DispatchPage={cursors:Record<PeerLane,string>;rows:Array<{lane:PeerLane;recipient:string;childId:string|null;message?:LocalHead|RemoteHead}>};
type PeerSettlement={action:'delivered'|'failed'|'pending'|'queued'|'inbox';error?:string;requestId?:string|null;guide?:'live'|'native-queue'|'failed'};
type PeerDispatchMember={id:string;roundId:string;kind?:string|null;replyTo?:string|null;text:string;expiresAt?:string|null};

const peerLaneNames=Object.keys(peerLanes) as PeerLane[];
// A round is only "quiet" once its own turn has really started and then produced
// no attributable execution event for this long. This is an observation hint,
// never a lifecycle decision: silence cannot stop or re-dispatch a task.
const activityStaleAfterMs=90_000;
const activityEventTypes=new Set<string>([
  'turn.started','reasoning.summary','message.delta','tool.started','tool.output','tool.completed',
  'plan.updated','context.compaction','file.changed','diff.updated',
]);
// Real progress only. A turn start, a reasoning summary, a compaction notice or
// a repeated query is contact with the round, not new work: lastProgressAt must
// not move for those, or a parent polling status would look productive forever.
const progressEventTypes=new Set<string>([
  'message.delta','tool.started','tool.output','tool.completed','plan.updated','file.changed','diff.updated',
]);
type TaskBinding=Pick<Task,'id'|'parentId'|'childId'|'model'|'name'>;
type RoundActivity={binding?:TaskBinding&{roundId:string};taskId:string;roundId:string;requestId:string;parentId?:string;threadId?:string;turnId?:string;at?:number;modelAt?:number;progressAt?:number;seenAt?:number;done?:boolean};

// Storage, workers and engine discovery are all lazy: ordinary chat never
// opens this database or starts any work for this feature.
type BatchCascadeResult={valid:boolean;candidate:{status:string;waitingReason:string|null;missingDependencies:string[]}|null;cancelled:Array<{roundId:string;taskId:string;stoppedAt:string|null}>};

class LazyLinksView extends Map<string,Task>{
  constructor(private readonly resolve:(childId:string)=>Task|undefined){super();}
  override get(childId:string):Task|undefined{
    const cached=super.get(childId);
    if(cached!==undefined)return cached;
    const task=this.resolve(childId);
    if(task!==undefined)super.set(childId,task);
    return task;
  }
  override has(childId:string):boolean{
    return super.has(childId)||this.resolve(childId)!==undefined;
  }
}

export class CrossHarnessTasks {
  private db?:DatabaseSync;
  private readonly piBackoff=new Map<string,PiBackoff>();
  private ecnuFailureAt=0;
  private ecnuRecoveredAt=0;
  private hasDatabase:boolean;
  private settings:HuddleSettings={tellWakeThreshold:10,askReminderSeconds:90,askTtlHours:24,mergeDelayMs:900,autoRead:true};
  private readonly receiptReaders=new Map<string,number>();
  private readonly receiptTurns=new Map<string,{turnId:string;startedAt:string}>();

  get huddleSettings(){
    if(this.hasDatabase)this.database();
    return this.settings;
  }
  async updateHuddleSettings(patch:Partial<HuddleSettings>){
    this.database();
    const initial=huddleSettingsSchema.parse({...this.settings,...patch});
    const saved=await this.mailWriter.mailbox<{payload:string}>({op:'settingsPatch',initial,patch});
    const previous=this.settings,settings=huddleSettingsSchema.parse(JSON.parse(saved.payload));
    this.settings=settings;
    if(!settings.autoRead){this.receiptReaders.clear();this.receiptTurns.clear();}
    else if(!previous.autoRead)this.restoreReceiptReaders();
    if(previous.tellWakeThreshold!==settings.tellWakeThreshold||previous.mergeDelayMs!==settings.mergeDelayMs||previous.askReminderSeconds!==settings.askReminderSeconds)
      void this.pendingPeerMail().then(ids=>{if(!this.closed)for(const id of ids)this.port.peerMailArrived?.(id);}).catch(error=>console.warn('Huddle 调度刷新失败',error));
    return settings;
  }
  private restoreReceiptReaders(){
    if(!this.settings.autoRead)return;
    void this.mailWriter.mailbox<{ids:string[]}>({op:'receiptReaders'}).then(({ids})=>{
      if(!this.closed&&this.settings.autoRead)for(const id of ids)if(!this.receiptReaders.has(id))this.receiptReaders.set(id,Date.now());
    }).catch(error=>console.warn('Huddle 已读恢复失败',error));
  }
  async sidebarTerminalStates(childIds:string[]){
    if(this.closed||!this.hasDatabase||!childIds.length)return new Map<string,'completed'|'error'|'interrupted'>();
    this.database();
    const {rows}=await this.mailWriter.mailbox<{rows:[string,'completed'|'error'|'interrupted'][]}>({op:'terminalRounds',childIds});
    return new Map(rows);
  }
  private linksCacheStore?:Map<string,Task>;
  private linksGeneration=0;
  private linksWarm?:{generation:number;promise:Promise<void>};
  private linksColdView?:Map<string,Task>;
  // Every existing `linksCache=undefined` invalidation runs through this
  // setter: it bumps the generation so an in-flight Rust batch read cannot
  // repopulate a stale snapshot, and drops the derived child index / cold
  // lookup view together with the old synchronous cache.
  private get linksCache(){return this.linksCacheStore;}
  private set linksCache(value:Map<string,Task>|undefined){
    this.linksCacheStore=value;
    this.linksChildrenCache=undefined;
    this.linksColdView=undefined;
    if(value===undefined)this.linksGeneration++;
  }
  private linksChildrenCache?:{source:Map<string,Task>;byParent:Map<string,{idx:number;row:Task}[]>};
  private lastBatch?:{key:string;batch:NativeBatch};
  private readonly batchSummaries=new Map<string,NativeBatch>();
  private batchRows?:{limit:number;revision:string;groups:HuddleBatchGroupSummary[]};
  private activeSnapshot?:{revision:string;rows:(ActiveTaskRef&{taskId:string})[]};
  private poolSnapshot?:{revision:string;groups:ResolvedConcurrencyPolicy['sharedGroups'];counts:PoolCounts};
  private waitingRevision?:string;
  private queuePresent?:StatementSync;
  private listingRevision='';
  private listingClock?:StatementSync;
  private readonly listingPages=new Map<string,{id:string}[]>();
  private readonly snapshotListings=new Map<string,{requestId:string;validUntil:number;item:TaskListingItem}>();
  private linksUnavailable=false;
  // A persisted first round can have no dispatch text (e.g. a workflow
  // binding). Cache that result too, but never a missing round or a DB error.
  // An explicit task name still takes precedence over this projection.
  private readonly derivedNameCache=new Map<string,string|null>();
  private readonly dispatching=new Set<string>();
  private readonly peerStarts=new Map<string,{requestId:string;ready:Promise<boolean>;finish:(ok:boolean)=>void}>();
  private readonly peerBindWaiters=new Map<string,Set<()=>void>>();
  private readonly frozenRounds=new Set<string>();
  private readonly pendingStops=new Map<string,string>();
  private readonly stopping=new Set<string>();
  private startup?:Promise<void>;
  // Stop-tree snapshots freeze queue promotion and pre-submit retries only until the round IDs are known.
  private safetyGateCount=0;
  private safetyGatePromise:Promise<void>=Promise.resolve();
  private safetyGateRelease?:()=>void;
  private readonly backoffWaiters=new Map<string,Set<() => void>>();
  private readonly progressAckKey=randomBytes(32);
  private readonly watchedRequests=new Set<string>();
  private readonly notifying=new Set<string>();
  // One barrier pass per batch at a time: three members finishing in the same
  // tick must not each create/notify a receipt. The persisted receipt row is
  // the durable half of the same guard.
  private monitorGeneration=0;
  private batchMonitorCursor=0;
  private readonly batchSettling=new Map<string,{again:boolean;pending:Promise<void>}>();
  // Latest attributable execution time per active round. Memory only: event
  // observation must never query SQLite or a transcript, and losing it on
  // restart is fine because inspect backfills from the history it already reads.
  private readonly activities=new Map<string,RoundActivity>();
  private readonly activeThreadRounds=new Map<string,string>();
  private readonly activeRequestRounds=new Map<string,string>();
  // In-memory progress-stream subscribers keyed by the session id they
  // asked about (a parent for its children, a session for its own mail).
  // Callbacks are dirty bits only; claiming still goes through
  // takeParentProgress / claimPeerMail, so a notify never consumes.
  private readonly progressSubscribers=new Map<string,Set<()=>void>>();
  private readonly progressActivityAt=new Map<string,number>();
  private monitor?:ReturnType<typeof setInterval>;
  private monitoring=false;
  private peerMonitor?:ReturnType<typeof setInterval>;
  // One wedged dependency must not stop the rest of the mailbox: the guard is per
  // row, not a pass-wide mutex, so a row that never settles only blocks itself.
  private readonly delivering=new Map<string,Promise<void>>();
  private peerDrainScheduled=false;
  private peerScan?:Promise<void>;
  private peerRescan=false;
  private peerMonitorGeneration=0;
  private readonly peerCursors:Record<PeerLane,string>={local:'',remote:'',workflow:'',outcome:''};
  // One shared flight per concurrent list/overview read: overlapping polls
  // reuse the running read instead of inspecting the same tasks again.
  private readonly readFlights=new Map<string,Promise<unknown>>();
  // Same-file proof store the agent hosts issue through; this process only
  // verifies (and tests mint through the same delegate).
  private readonly peerProofs:HostPeerProofIssuer;
  private geminiPeerMonitor?:ReturnType<typeof setInterval>;
  private closed=false;
  // Batch D: multi-dimensional concurrency policy (global/per-parent/
  // per-harness/per-model/shared groups), resolved from constructor input,
  // then environment, then the 10/5/5 defaults. A runtime manual update
  // (POST concurrency-policy) is persisted in SQLite and restored on the
  // next open: constructor input > persisted manual > environment >
  // defaults. Runtime updates go through updateConcurrencyPolicy(),
  // which also re-drives the durable queue.
  private concurrencyPolicy:ResolvedConcurrencyPolicy;
  private readonly policyInput:ConcurrencyPolicyInput;
  private persistedPolicyLoaded=false;
  private concurrencyPolicyQueue:Promise<void>=Promise.resolve();
  private readonly concurrencyStatusProvider:()=>Promise<ConcurrencyStatus>;
  // P1-3: real-count orchestration accounting. Every record() call site is a
  // real delivered/coalesced wake, an issued retry or a terminal round; the
  // *Recorded sets keep repeated polls from recounting the same version.
  private readonly metrics=new OrchestrationMetricsTracker();
  private readonly metricTerminalRecorded=new Set<string>();
  private readonly contextBoard?:SubagentContextBoard;
  private readonly metricWakeRecorded=new Set<string>();
  private queueDrain?:Promise<string[]>;
  private queueDrainAgain=false;
  readonly huddle=new HuddleSubagents();
  private readonly mailWriter:HuddleMailWriter;
  static async open(file:string,port:Port){
    const tasks=new CrossHarnessTasks(file,port);
    // Followup recovery can synchronously inspect tasks before start() may
    // dispatch anything. Publish the store only after its settings are ready.
    try{
      if(tasks.hasDatabase)await tasks.prepareDatabase();
      return tasks;
    }catch(error){await tasks.close();throw error;}
  }
  constructor(private readonly file:string,private readonly port:Port,options?:ConcurrencyPolicyInput|{concurrency?:ConcurrencyPolicyInput;concurrencyPolicy?:ConcurrencyPolicyInput}){
    this.hasDatabase=existsSync(file);this.peerProofs=new HostPeerProofIssuer(file);
    this.mailWriter=new HuddleMailWriter(file);
    if(port.artifacts)this.contextBoard=new SubagentContextBoard(port.artifacts,port.contextRoots,file===':memory:'?undefined:path.resolve(file));
    const policyInput=(options&&('concurrency' in options||'concurrencyPolicy' in options)?(options.concurrency??options.concurrencyPolicy):options) as ConcurrencyPolicyInput|undefined;
    this.policyInput=policyInput??{};
    this.concurrencyPolicy=normalizeConcurrencyPolicy(policyInput??{});
    this.concurrencyStatusProvider=()=>this.readConcurrencyStatus();
    setConcurrencyStatusProvider(this.concurrencyStatusProvider);
  }
  private database(){
    if(this.closed)throw Error('子任务服务已关闭');
    if(this.db)return this.db;
    const db=this.openDatabase();
    try{return this.installDatabase(db);}
    finally{if(this.db!==db)db.close();}
  }
  private openDatabase(){
    mkdirSync(path.dirname(this.file),{recursive:true});
    const db=new DatabaseSync(this.file);
    try{
      db.exec('PRAGMA busy_timeout=100; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
      this.initializeSchema(db);
      db.exec('COMMIT');
    }catch(error){
      try{if(db.isTransaction)db.exec('ROLLBACK');}finally{db.close();}
      throw error;
    }
    return db;
  }
  private installDatabase(db:DatabaseSync,initial?:TaskStartupState){
    if(this.file!==':memory:'){
      const boot=initial??rustReadSync<TaskStartupState>('task_grants_read',{file:this.file,action:'startupState'});
      if(boot?.settingsPayload)this.settings=huddleSettingsSchema.parse(JSON.parse(String(boot.settingsPayload)));
      this.piBackoff.clear();
      for(const row of boot?.piBackoff??[])this.piBackoff.set(row.model,row);
      this.ecnuFailureAt=boot?.ecnu?.failedAt??0;
      this.ecnuRecoveredAt=boot?.ecnu?.recoveredAt??0;
    }else{
      const row=db.prepare('SELECT payload FROM huddle_settings WHERE id=1').get();
      if(row)this.settings=huddleSettingsSchema.parse(JSON.parse(String(row.payload)));
    }
    this.hasDatabase=true;this.db=db;
    this.loadPersistedConcurrencyPolicy();
    return db;
  }
  // A fresh task database requires dozens of DDL statements. Commit them
  // together so first dispatch pays for one durable write and migrations
  // cannot race another process between table_info and ALTER TABLE.
  private initializeSchema(db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,parentId TEXT NOT NULL,projectPath TEXT NOT NULL,model TEXT NOT NULL,effort TEXT,childId TEXT UNIQUE,accessMode TEXT NOT NULL DEFAULT 'write',writablePaths TEXT,createdAt TEXT NOT NULL,hidden INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parentId,createdAt);
      CREATE INDEX IF NOT EXISTS tasks_peer_projects ON tasks(projectPath) WHERE hidden=0 AND childId IS NOT NULL;
      CREATE TABLE IF NOT EXISTS retired_tasks(taskId TEXT PRIMARY KEY,retiredAt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rounds(id TEXT PRIMARY KEY,taskId TEXT NOT NULL,requestId TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,accessMode TEXT,createdAt TEXT NOT NULL,localError TEXT,localState TEXT);
      CREATE INDEX IF NOT EXISTS rounds_task ON rounds(taskId,createdAt);
      CREATE TABLE IF NOT EXISTS subagent_guidance(taskId TEXT NOT NULL,id TEXT NOT NULL,roundId TEXT NOT NULL,digest TEXT NOT NULL,delivery TEXT NOT NULL,PRIMARY KEY(taskId,id));
      CREATE TABLE IF NOT EXISTS pending_stops(roundId TEXT PRIMARY KEY,taskId TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_claims(directory TEXT NOT NULL,taskId TEXT NOT NULL UNIQUE,mode TEXT NOT NULL DEFAULT 'write',PRIMARY KEY(directory,taskId));
      CREATE TABLE IF NOT EXISTS peer_messages(id TEXT PRIMARY KEY,roundId TEXT NOT NULL UNIQUE,senderTaskId TEXT NOT NULL,senderChildId TEXT NOT NULL,targetTaskId TEXT NOT NULL,targetChildId TEXT,replyTo TEXT,parentId TEXT NOT NULL,projectPath TEXT NOT NULL,text TEXT NOT NULL,fingerprint TEXT NOT NULL,deliveryPolicy TEXT NOT NULL,depth INTEGER NOT NULL,state TEXT NOT NULL,requestId TEXT,error TEXT,attempts INTEGER NOT NULL DEFAULT 0,createdAt TEXT NOT NULL,deliveredAt TEXT,failedAt TEXT,completedAt TEXT,resultState TEXT,resultError TEXT,clientRequestId TEXT,guide TEXT,deliveryMode TEXT NOT NULL DEFAULT 'followup',readAt TEXT,kind TEXT NOT NULL DEFAULT 'tell',expiresAt TEXT,rootAskId TEXT,chainPath TEXT,budget INTEGER DEFAULT 16);
      CREATE INDEX IF NOT EXISTS peer_messages_target ON peer_messages(targetTaskId,createdAt);
      CREATE INDEX IF NOT EXISTS peer_history_sender ON peer_messages(senderChildId,senderTaskId);
      CREATE INDEX IF NOT EXISTS peer_history_target ON peer_messages(targetChildId,targetTaskId);
      CREATE INDEX IF NOT EXISTS peer_messages_sender ON peer_messages(senderTaskId,createdAt);
      CREATE INDEX IF NOT EXISTS peer_messages_external ON peer_messages(createdAt) WHERE senderTaskId GLOB 'gemini-remote:*' OR targetTaskId GLOB 'gemini-remote:*';
      CREATE INDEX IF NOT EXISTS peer_messages_state ON peer_messages(state,createdAt);
      CREATE INDEX IF NOT EXISTS peer_messages_parent ON peer_messages(parentId,createdAt);
      CREATE UNIQUE INDEX IF NOT EXISTS peer_messages_client ON peer_messages(senderTaskId,clientRequestId) WHERE clientRequestId IS NOT NULL;
      CREATE TABLE IF NOT EXISTS peer_grants(id TEXT PRIMARY KEY,leftId TEXT NOT NULL,leftChild TEXT NOT NULL,leftProject TEXT NOT NULL,rightId TEXT NOT NULL,rightChild TEXT NOT NULL,rightProject TEXT NOT NULL,maxMessages INTEGER NOT NULL,createdAt TEXT NOT NULL,revokedAt TEXT);
      CREATE TABLE IF NOT EXISTS peer_proofs(childId TEXT PRIMARY KEY,proofHash TEXT NOT NULL,createdAt TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS peer_grants_left ON peer_grants(leftId,revokedAt);
      CREATE INDEX IF NOT EXISTS peer_grants_right ON peer_grants(rightId,revokedAt);
      CREATE INDEX IF NOT EXISTS peer_grants_pair ON peer_grants(leftId,rightId);
      CREATE TABLE IF NOT EXISTS gemini_peer_messages(id TEXT PRIMARY KEY,parentId TEXT NOT NULL,projectPath TEXT NOT NULL,direction TEXT NOT NULL,taskId TEXT NOT NULL,senderTaskId TEXT,senderChildId TEXT,senderLabel TEXT NOT NULL,replyTo TEXT,text TEXT NOT NULL,fingerprint TEXT NOT NULL,depth INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,error TEXT,roundId TEXT,requestId TEXT,createdAt TEXT NOT NULL,deliveredAt TEXT,claimedAt TEXT,completedAt TEXT,resultState TEXT,resultError TEXT,clientRequestId TEXT,kind TEXT NOT NULL DEFAULT 'tell',expiresAt TEXT);
      CREATE INDEX IF NOT EXISTS gemini_peer_messages_task ON gemini_peer_messages(taskId,createdAt);
      CREATE INDEX IF NOT EXISTS gemini_peer_messages_parent ON gemini_peer_messages(parentId,createdAt);
      CREATE INDEX IF NOT EXISTS gemini_history_target ON gemini_peer_messages(direction,taskId);
      CREATE INDEX IF NOT EXISTS gemini_peer_messages_round ON gemini_peer_messages(roundId);
      CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY,parentId TEXT NOT NULL,clientRequestId TEXT NOT NULL,fingerprint TEXT NOT NULL,projectPath TEXT NOT NULL,wakeOn TEXT NOT NULL DEFAULT 'each',delivery TEXT NOT NULL DEFAULT 'callback',createdAt TEXT NOT NULL,receiptId TEXT,receiptVersion TEXT,receiptPayload TEXT,receiptCreatedAt TEXT,receiptNotifiedAt TEXT,receiptNotifiedVersion TEXT,receiptAckedAt TEXT,receiptAckedVersion TEXT,receiptWakePendingAt TEXT,receiptOutcome TEXT,receiptError TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS batches_client ON batches(parentId,clientRequestId);
      CREATE INDEX IF NOT EXISTS batches_pending ON batches(receiptOutcome) WHERE receiptOutcome IS NULL;
      CREATE TABLE IF NOT EXISTS batch_members(batchId TEXT NOT NULL,ordinal INTEGER NOT NULL,taskId TEXT NOT NULL,roundId TEXT NOT NULL,parentId TEXT NOT NULL,label TEXT,createdAt TEXT NOT NULL,noticeAt TEXT,noticeState TEXT,key TEXT,dependsOn TEXT,afterTaskId TEXT,PRIMARY KEY(batchId,ordinal));
      CREATE INDEX IF NOT EXISTS batch_members_task ON batch_members(taskId);
      CREATE UNIQUE INDEX IF NOT EXISTS batch_members_round ON batch_members(roundId);
      CREATE TABLE IF NOT EXISTS pi_dispatch_backoff(model TEXT PRIMARY KEY,kind TEXT NOT NULL,failedAt INTEGER NOT NULL,untilMs INTEGER NOT NULL,occupied INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ecnu_dispatch_state(id INTEGER PRIMARY KEY CHECK(id=1),failedAt INTEGER NOT NULL,recoveredAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS huddle_settings(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS concurrency_policy(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL,updatedAt TEXT NOT NULL);`);
    if(this.file===':memory:'){
      for(const row of db.prepare('SELECT * FROM pi_dispatch_backoff').all() as unknown as PiBackoff[])this.piBackoff.set(row.model,row);
      const ecnu=db.prepare('SELECT failedAt,recoveredAt FROM ecnu_dispatch_state WHERE id=1').get() as {failedAt:number;recoveredAt:number}|undefined;
      this.ecnuFailureAt=ecnu?.failedAt??0;
      this.ecnuRecoveredAt=ecnu?.recoveredAt??0;
    }
    // Remote-originated work carries the concrete local sender for outbound
    // drops. Migrate older rows, then key idempotency by that real sender.
    const geminiColumns=db.prepare('PRAGMA table_info(gemini_peer_messages)').all() as {name:string}[];
    if(!geminiColumns.some(column=>column.name==='senderTaskId'))db.exec('ALTER TABLE gemini_peer_messages ADD COLUMN senderTaskId TEXT');
    if(!geminiColumns.some(column=>column.name==='senderChildId'))db.exec('ALTER TABLE gemini_peer_messages ADD COLUMN senderChildId TEXT');
    if(!geminiColumns.some(column=>column.name==='kind'))db.exec("ALTER TABLE gemini_peer_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'tell'");
    if(!geminiColumns.some(column=>column.name==='expiresAt'))db.exec('ALTER TABLE gemini_peer_messages ADD COLUMN expiresAt TEXT');
    db.exec(`CREATE INDEX IF NOT EXISTS gemini_peer_messages_sender ON gemini_peer_messages(senderTaskId,createdAt);
      CREATE INDEX IF NOT EXISTS gemini_history_sender ON gemini_peer_messages(direction,senderTaskId);
      CREATE INDEX IF NOT EXISTS gemini_scope_history ON gemini_peer_messages(parentId,projectPath);
      CREATE INDEX IF NOT EXISTS gemini_scope_claim ON gemini_peer_messages(parentId,projectPath) WHERE direction='outbound' AND state='queued';`);
    const clientIndex=db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='gemini_peer_messages_client'").get() as {sql:string}|undefined;
    if(clientIndex&&!/COALESCE\s*\(\s*senderTaskId\s*,\s*taskId\s*\)/i.test(clientIndex.sql))db.exec('DROP INDEX gemini_peer_messages_client');
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS gemini_peer_messages_client ON gemini_peer_messages(parentId,direction,COALESCE(senderTaskId,taskId),clientRequestId) WHERE clientRequestId IS NOT NULL");
    // `guide` records that this row was written into a target turn that was
    // already running, rather than delivered as its own follow-up round.
    const grantColumns=db.prepare('PRAGMA table_info(peer_grants)').all() as {name:string}[];
    if(!grantColumns.some(column=>column.name==='directUntil'))db.exec('ALTER TABLE peer_grants ADD COLUMN directUntil TEXT');
    const peerColumns=db.prepare('PRAGMA table_info(peer_messages)').all() as {name:string}[];
    if(!peerColumns.some(column=>column.name==='hintedAt'))db.exec('ALTER TABLE peer_messages ADD COLUMN hintedAt TEXT');
    db.exec("CREATE INDEX IF NOT EXISTS peer_external_hint ON peer_messages(targetChildId,createdAt) WHERE state='inboxed' AND hintedAt IS NULL");
    for(const [table,columns] of [['peer_messages',peerColumns],['gemini_peer_messages',geminiColumns]] as const){
      if(!columns.some(column=>column.name==='dispatchToken'))db.exec(`ALTER TABLE ${table} ADD COLUMN dispatchToken TEXT`);
      if(!columns.some(column=>column.name==='dispatchUntil'))db.exec(`ALTER TABLE ${table} ADD COLUMN dispatchUntil INTEGER`);
    }
    if(!peerColumns.some(column=>column.name==='guide'))db.exec('ALTER TABLE peer_messages ADD COLUMN guide TEXT');
    if(!peerColumns.some(column=>column.name==='grantId'))db.exec('ALTER TABLE peer_messages ADD COLUMN grantId TEXT');
    if(!peerColumns.some(column=>column.name==='deliveryMode'))db.exec("ALTER TABLE peer_messages ADD COLUMN deliveryMode TEXT NOT NULL DEFAULT 'followup'");
    if(!peerColumns.some(column=>column.name==='readAt'))db.exec('ALTER TABLE peer_messages ADD COLUMN readAt TEXT');
    for(const name of ['repliedAt','repliedBy','replacedBy','injectedAt','hintClaim','hintUntil','wakeTurn','wokenAt','remindedAt','processedAt','processedBy','senderHintedAt','ackPolicy','ackStatus']){
      if(!peerColumns.some(column=>column.name===name))db.exec(`ALTER TABLE peer_messages ADD COLUMN ${name} TEXT`);
    }
    if(!peerColumns.some(column=>column.name==='kind'))db.exec("ALTER TABLE peer_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'tell'");
    if(!peerColumns.some(column=>column.name==='expiresAt'))db.exec('ALTER TABLE peer_messages ADD COLUMN expiresAt TEXT');
    if(!peerColumns.some(column=>column.name==='rootAskId'))db.exec('ALTER TABLE peer_messages ADD COLUMN rootAskId TEXT');
    if(!peerColumns.some(column=>column.name==='chainPath'))db.exec('ALTER TABLE peer_messages ADD COLUMN chainPath TEXT');
    if(!peerColumns.some(column=>column.name==='budget'))db.exec('ALTER TABLE peer_messages ADD COLUMN budget INTEGER DEFAULT 16');
    // Historical mailbox rows stayed 'queued' forever (until read), so a
    // bidirectional pair exhausted its 6-message transport slot permanently.
    // A mailbox row is readable from insert, so migrate queued mailbox rows
    // to 'inboxed': the transport name is released while the message stays
    // unread until its recipient explicitly reads it. Idempotent per open.
    db.exec("UPDATE peer_messages SET state='inboxed',deliveredAt=COALESCE(deliveredAt,createdAt) WHERE state='queued' AND deliveryMode='mailbox'");
    for(const lane of peerLaneNames){
      const {table,target,where}=peerLanes[lane];
      db.exec(`CREATE INDEX IF NOT EXISTS peer_due_${lane} ON ${table}(${target}) WHERE ${where}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS peer_owner_ask ON peer_messages(senderChildId,createdAt) WHERE ${pendingOwnerAskSql}`);
    db.exec("CREATE INDEX IF NOT EXISTS gemini_outbox_pending ON gemini_peer_messages(senderTaskId) WHERE direction='outbound' AND state='queued'");
    db.exec("CREATE INDEX IF NOT EXISTS gemini_inbox_unread ON gemini_peer_messages(taskId,createdAt) WHERE direction='inbound' AND state='queued'");
    db.exec("CREATE INDEX IF NOT EXISTS peer_inbox_unread ON peer_messages(targetTaskId,createdAt) WHERE state='inboxed'");
    db.exec("CREATE INDEX IF NOT EXISTS peer_pair_waiting ON peer_messages(senderTaskId,targetTaskId) WHERE state='inboxed' AND injectedAt IS NULL");
    db.exec("CREATE INDEX IF NOT EXISTS peer_mail_claim ON peer_messages(targetChildId,hintClaim) WHERE hintClaim IS NOT NULL");
    db.exec("CREATE INDEX IF NOT EXISTS peer_mail_pending ON peer_messages(targetChildId,createdAt) WHERE state='inboxed' AND wokenAt IS NULL");
    db.exec("CREATE INDEX IF NOT EXISTS peer_workflow_trace ON peer_messages(parentId) WHERE deliveredAt IS NOT NULL AND state!='failed' AND parentId GLOB 'workflow-run:*'");
    db.exec('CREATE INDEX IF NOT EXISTS peer_messages_grant ON peer_messages(grantId,createdAt) WHERE grantId IS NOT NULL');
    // A zero budget denotes an automatic live pair. Preserve explicit grants,
    // including ones linked (but not owned) by a room.
    db.prepare(`UPDATE peer_grants SET maxMessages=0,
      directUntil=MAX(directUntil,COALESCE((SELECT strftime('%Y-%m-%dT%H:%M:%fZ',MAX(createdAt),'+1 day')
        FROM peer_messages WHERE grantId=peer_grants.id),directUntil))
      WHERE directUntil>? AND revokedAt IS NULL AND maxMessages=48`).run(new Date().toISOString());
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='huddle_groups'").get()){
      db.exec(`UPDATE peer_grants SET maxMessages=0 WHERE revokedAt IS NULL AND directUntil IS NULL
        AND maxMessages=48 AND leftId=leftChild AND rightId=rightChild AND id IN (
          SELECT json_extract(link.value,'$.grantId') FROM huddle_groups h,json_each(h.grantLinks) link
          WHERE h.status='active' AND json_extract(link.value,'$.owned')=1 AND COALESCE(json_extract(link.value,'$.active'),1)=1
        )`);
    }
    const roundColumns=db.prepare('PRAGMA table_info(rounds)').all() as {name:string}[];
    if(!roundColumns.some(column=>column.name==='parentStopAt'))db.exec('ALTER TABLE rounds ADD COLUMN parentStopAt TEXT');
    if(!roundColumns.some(column=>column.name==='localState'))db.exec('ALTER TABLE rounds ADD COLUMN localState TEXT');
    if(!roundColumns.some(column=>column.name==='accessMode'))db.exec('ALTER TABLE rounds ADD COLUMN accessMode TEXT');
    if(!roundColumns.some(column=>column.name==='notifyParent'))db.exec('ALTER TABLE rounds ADD COLUMN notifyParent INTEGER NOT NULL DEFAULT 0');
    if(!roundColumns.some(column=>column.name==='parentNotifiedAt'))db.exec('ALTER TABLE rounds ADD COLUMN parentNotifiedAt TEXT');
    if(!roundColumns.some(column=>column.name==='completionState'))db.exec('ALTER TABLE rounds ADD COLUMN completionState TEXT');
    if(!roundColumns.some(column=>column.name==='noticeToken'))db.exec('ALTER TABLE rounds ADD COLUMN noticeToken TEXT');
    if(!roundColumns.some(column=>column.name==='noticeUntilMs'))db.exec('ALTER TABLE rounds ADD COLUMN noticeUntilMs INTEGER');
    if(!roundColumns.some(column=>column.name==='noticeUrgent'))db.exec('ALTER TABLE rounds ADD COLUMN noticeUrgent INTEGER');
    if(!roundColumns.some(column=>column.name==='notificationError'))db.exec('ALTER TABLE rounds ADD COLUMN notificationError TEXT');
    if(!roundColumns.some(column=>column.name==='completion'))db.exec('ALTER TABLE rounds ADD COLUMN completion TEXT');
    if(!roundColumns.some(column=>column.name==='resultVersion'))db.exec('ALTER TABLE rounds ADD COLUMN resultVersion TEXT');
    if(!roundColumns.some(column=>column.name==='notificationId'))db.exec('ALTER TABLE rounds ADD COLUMN notificationId TEXT');
    if(!roundColumns.some(column=>column.name==='parentNotifiedVersion'))db.exec('ALTER TABLE rounds ADD COLUMN parentNotifiedVersion TEXT');
    if(!roundColumns.some(column=>column.name==='parentConsumedAt'))db.exec('ALTER TABLE rounds ADD COLUMN parentConsumedAt TEXT');
    if(!roundColumns.some(column=>column.name==='parentConsumedVersion'))db.exec('ALTER TABLE rounds ADD COLUMN parentConsumedVersion TEXT');
    if(!roundColumns.some(column=>column.name==='deliveredAt'))db.exec('ALTER TABLE rounds ADD COLUMN deliveredAt TEXT');
    if(!roundColumns.some(column=>column.name==='deliveredVersion'))db.exec('ALTER TABLE rounds ADD COLUMN deliveredVersion TEXT');
    if(!roundColumns.some(column=>column.name==='deliveryUncertainAt'))db.exec('ALTER TABLE rounds ADD COLUMN deliveryUncertainAt TEXT');
    if(!roundColumns.some(column=>column.name==='deliveryUncertainVersion'))db.exec('ALTER TABLE rounds ADD COLUMN deliveryUncertainVersion TEXT');
    // First time a terminal result was observed but not yet enqueued as a
    // wake (parent still active). Persisted so a restart keeps the same
    // unconsumed-timeout clock instead of restarting it or losing the wake.
    if(!roundColumns.some(column=>column.name==='wakePendingAt'))db.exec('ALTER TABLE rounds ADD COLUMN wakePendingAt TEXT');
    // Durable one-shot stamps for urgent blocked notices (approval wait /
    // write lease conflict), cleared when the block lifts so a later block
    // of the same round notifies again. A restart keeps the stamp, so the
    // notice is never replayed; a crash after the claim loses at most the
    // in-flight callback, whose followup entry still owns retry semantics.
    if(!roundColumns.some(column=>column.name==='approvalQuestionId'))db.exec('ALTER TABLE rounds ADD COLUMN approvalQuestionId TEXT');
    if(!roundColumns.some(column=>column.name==='approvalNoticeAt'))db.exec('ALTER TABLE rounds ADD COLUMN approvalNoticeAt TEXT');
    if(!roundColumns.some(column=>column.name==='leaseNoticeAt'))db.exec('ALTER TABLE rounds ADD COLUMN leaseNoticeAt TEXT');
    if(!roundColumns.some(column=>column.name==='progressSeen'))db.exec('ALTER TABLE rounds ADD COLUMN progressSeen TEXT');
    // A member round belongs to exactly one batch; the barrier and its receipt
    // are read from that link instead of from any caller-supplied id.
    if(!roundColumns.some(column=>column.name==='batchId'))db.exec('ALTER TABLE rounds ADD COLUMN batchId TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS rounds_batch ON rounds(batchId)');
    // Batch dependencies are frozen onto the member row (fixed round):
    // key is the batch-local name other members reference, dependsOn is the
    // resolved JSON list [{key,taskId,roundId}] (in-batch and external
    // afterTaskId alike), afterTaskId keeps the caller's original field.
    if(!(db.prepare('PRAGMA table_info(batches)').all() as {name:string}[]).some(column=>column.name==='receiptClaimAt'))db.exec('ALTER TABLE batches ADD COLUMN receiptClaimAt TEXT');
    const batchMemberColumns=db.prepare('PRAGMA table_info(batch_members)').all() as {name:string}[];
    if(!batchMemberColumns.some(column=>column.name==='key'))db.exec('ALTER TABLE batch_members ADD COLUMN key TEXT');
    if(!batchMemberColumns.some(column=>column.name==='dependsOn'))db.exec('ALTER TABLE batch_members ADD COLUMN dependsOn TEXT');
    if(!batchMemberColumns.some(column=>column.name==='afterTaskId'))db.exec('ALTER TABLE batch_members ADD COLUMN afterTaskId TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS batch_members_batch_key ON batch_members(batchId,key) WHERE key IS NOT NULL');
    // Batch D durable concurrency queue: a round that could not be admitted
    // under any concurrency dimension waits here (queueState='queued' with
    // its reason/position and the exact dispatch command that promotion must
    // replay). 'cancelled' is a queued round the parent stopped before it
    // ever started. dispatchAuth carries the explicit fallback/retry
    // authorization (P1-1) so a restart replays it faithfully.
    if(!roundColumns.some(column=>column.name==='queueState'))db.exec('ALTER TABLE rounds ADD COLUMN queueState TEXT');
    if(!roundColumns.some(column=>column.name==='queueReason'))db.exec('ALTER TABLE rounds ADD COLUMN queueReason TEXT');
    if(!roundColumns.some(column=>column.name==='queuePosition'))db.exec('ALTER TABLE rounds ADD COLUMN queuePosition INTEGER');
    if(!roundColumns.some(column=>column.name==='cacheUntilMs'))db.exec('ALTER TABLE rounds ADD COLUMN cacheUntilMs INTEGER');
    if(!roundColumns.some(column=>column.name==='queuedAt'))db.exec('ALTER TABLE rounds ADD COLUMN queuedAt TEXT');
    if(!roundColumns.some(column=>column.name==='dispatchAuth'))db.exec('ALTER TABLE rounds ADD COLUMN dispatchAuth TEXT');
    for(const field of ['promotionToken TEXT','admittedAt INTEGER','dispatchReason TEXT','dispatchOutcome TEXT','dispatchTokens INTEGER','dispatchTokenBase INTEGER DEFAULT 0','roundInputBase INTEGER','roundCachedBase INTEGER','roundInputTokens INTEGER','roundCachedTokens INTEGER']){
      if(!roundColumns.some(column=>column.name===field.split(' ')[0]))db.exec('ALTER TABLE rounds ADD COLUMN '+field);
    }
    db.exec('DROP INDEX IF EXISTS rounds_agy_input');
    db.exec('CREATE INDEX IF NOT EXISTS rounds_automatic ON rounds(taskId,batchId) WHERE dispatchReason IS NOT NULL');
    if(!roundColumns.some(column=>column.name==='dispatchCommand'))db.exec('ALTER TABLE rounds ADD COLUMN dispatchCommand TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS rounds_queue ON rounds(queueState,createdAt)');
    // The partial index orders only pending rounds by rowid, including ties in createdAt.
    db.exec("CREATE INDEX IF NOT EXISTS rounds_queued_fifo ON rounds(queueState) WHERE queueState='queued'");
    db.exec(`CREATE INDEX IF NOT EXISTS rounds_unread_parent ON rounds(taskId,id,resultVersion,completionState,
        parentNotifiedAt,parentNotifiedVersion,deliveredAt,deliveredVersion,deliveryUncertainAt,deliveryUncertainVersion)
      WHERE notifyParent=1 AND completion IS NOT NULL AND resultVersion IS NOT NULL
        AND (parentConsumedAt IS NULL OR parentConsumedVersion IS NOT resultVersion)`);
    // Parent flushes seek by task; the monitor seeks by implicit rowid and
    // must stop at its page boundary without sorting all outstanding rows.
    db.exec(`CREATE INDEX IF NOT EXISTS rounds_due_notification ON rounds(taskId) WHERE ${pendingNotificationSql}`);
    db.exec(`CREATE INDEX IF NOT EXISTS rounds_notice_age ON rounds(notifyParent) WHERE ${pendingNotificationSql}`);
    // Keep the active cursor and blockers in the partial index: accessing a
    // column after a large completion would otherwise traverse overflow pages.
    if(db.prepare('PRAGMA index_info(rounds_pending_progress)').all().length===1)db.exec('DROP INDEX rounds_pending_progress');
    db.exec(`CREATE INDEX IF NOT EXISTS rounds_pending_progress ON rounds(taskId,id,batchId,approvalNoticeAt,approvalQuestionId,
      leaseNoticeAt,queueState,localState,resultVersion,progressSeen,completionState) WHERE ${pendingProgressSql}`);
    db.exec('CREATE INDEX IF NOT EXISTS batches_receipt_id ON batches(receiptId) WHERE receiptId IS NOT NULL');
    db.exec('CREATE INDEX IF NOT EXISTS rounds_notification_id ON rounds(notificationId)');
    if(!roundColumns.some(column=>column.name==='taskPolicy'))db.exec('ALTER TABLE rounds ADD COLUMN taskPolicy TEXT');
    const taskColumns=db.prepare('PRAGMA table_info(tasks)').all() as {name:string}[];
    if(!taskColumns.some(column=>column.name==='piAuto'))db.exec('ALTER TABLE tasks ADD COLUMN piAuto INTEGER');
    if(!taskColumns.some(column=>column.name==='accessMode'))db.exec("ALTER TABLE tasks ADD COLUMN accessMode TEXT NOT NULL DEFAULT 'write'");
    if(!taskColumns.some(column=>column.name==='writablePaths'))db.exec('ALTER TABLE tasks ADD COLUMN writablePaths TEXT');
    if(!taskColumns.some(column=>column.name==='taskPolicy'))db.exec('ALTER TABLE tasks ADD COLUMN taskPolicy TEXT');
    if(!taskColumns.some(column=>column.name==='roleContext'))db.exec('ALTER TABLE tasks ADD COLUMN roleContext TEXT');
    if(!taskColumns.some(column=>column.name==='name'))db.exec('ALTER TABLE tasks ADD COLUMN name TEXT');
    if(!taskColumns.some(column=>column.name==='workstream'))db.exec('ALTER TABLE tasks ADD COLUMN workstream TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS tasks_workspace_workstream ON tasks(parentId,projectPath,workstream) WHERE hidden=0 AND workstream IS NOT NULL');
    if(!taskColumns.some(column=>column.name==='execution'))db.exec("ALTER TABLE tasks ADD COLUMN execution TEXT NOT NULL DEFAULT 'direct'");
    // A workflow step's task row records which run and node it stands for, so the
    // run projection never has to infer an owner from a title or a prefix.
    if(!taskColumns.some(column=>column.name==='workflowRunId'))db.exec('ALTER TABLE tasks ADD COLUMN workflowRunId TEXT');
    if(!taskColumns.some(column=>column.name==='workflowNodeId'))db.exec('ALTER TABLE tasks ADD COLUMN workflowNodeId TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS tasks_workflow_run ON tasks(workflowRunId,workflowNodeId)');
    // A workflow step can only ever be bound from an intent this gateway wrote
    // before it dispatched the step. The intent carries no child id, so a binding
    // can never be produced by naming someone else's thread.
    db.exec('CREATE TABLE IF NOT EXISTS workflow_intents(requestId TEXT PRIMARY KEY,runId TEXT NOT NULL,nodeId TEXT NOT NULL,taskId TEXT NOT NULL,projectPath TEXT NOT NULL,model TEXT NOT NULL,effort TEXT,permission TEXT NOT NULL,title TEXT,createdAt TEXT NOT NULL)');
    db.exec('CREATE INDEX IF NOT EXISTS workflow_intents_node ON workflow_intents(runId,nodeId,createdAt)');
    const intentColumns=db.prepare('PRAGMA table_info(workflow_intents)').all() as {name:string}[];
    if(!intentColumns.some(column=>column.name==='generation'))db.exec('ALTER TABLE workflow_intents ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
    if(!intentColumns.some(column=>column.name==='revokedAt'))db.exec('ALTER TABLE workflow_intents ADD COLUMN revokedAt TEXT');
    // closedAt is the run's own terminal fact: it outranks any row's flags, so a
    // run that ended can never accept a new message even if a row was left open.
    db.exec('CREATE TABLE IF NOT EXISTS workflow_runs(runId TEXT PRIMARY KEY,createdAt TEXT NOT NULL,closedAt TEXT)');
    const workflowRunColumns=db.prepare('PRAGMA table_info(workflow_runs)').all() as {name:string}[];
    if(!workflowRunColumns.some(column=>column.name==='generation'))db.exec('ALTER TABLE workflow_runs ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
    db.exec('CREATE TABLE IF NOT EXISTS workflow_reopens(retryId TEXT PRIMARY KEY,runId TEXT NOT NULL,generation INTEGER NOT NULL,fingerprint TEXT NOT NULL,resultJson TEXT NOT NULL,createdAt TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS workflow_coordinator_intents(requestId TEXT PRIMARY KEY,workflowId TEXT NOT NULL,projectPath TEXT NOT NULL,createdAt TEXT NOT NULL)');
    db.exec('CREATE INDEX IF NOT EXISTS workflow_coordinator_intents_wf ON workflow_coordinator_intents(workflowId,createdAt)');
    db.exec('CREATE TABLE IF NOT EXISTS workflow_coordinators(workflowId TEXT PRIMARY KEY,threadId TEXT NOT NULL UNIQUE,projectPath TEXT NOT NULL,requestId TEXT NOT NULL,createdAt TEXT NOT NULL,updatedAt TEXT NOT NULL)');
    const claimColumns=db.prepare('PRAGMA table_info(directory_claims)').all() as {name:string}[];
    if(!claimColumns.some(column=>column.name==='mode')){
      // Migrate the original one-claim-per-directory table in place; every
      // legacy claim keeps its directory as a write claim.
      const rows=db.prepare('SELECT directory,taskId FROM directory_claims').all() as {directory:string;taskId:string}[];
      db.exec('DROP TABLE directory_claims');
      db.exec("CREATE TABLE directory_claims(directory TEXT NOT NULL,taskId TEXT NOT NULL UNIQUE,mode TEXT NOT NULL DEFAULT 'write',PRIMARY KEY(directory,taskId))");
      const insert=db.prepare("INSERT INTO directory_claims(directory,taskId,mode) VALUES(?,?,'write')");
      for(const row of rows)insert.run(row.directory,row.taskId);
    }
    // directory_claims serves as the active-task registry for capacity and
    // recovery; multiple tasks may run in the same or nested directories.
    db.exec('DROP INDEX IF EXISTS directory_claims_single_writer');
    // Shared contract for cmc-read and the local fallback. Rank batches
    // before joining members so the limit never cuts a batch in half.
    db.exec(`CREATE VIEW IF NOT EXISTS huddle_batch_rows_v1 AS
      WITH ranked AS (
        SELECT b.id,b.parentId,b.projectPath,b.wakeOn,b.delivery,b.createdAt,b.receiptCreatedAt,
          ROW_NUMBER() OVER (ORDER BY EXISTS(
          SELECT 1 FROM batch_members m2 LEFT JOIN rounds r2 ON r2.id=m2.roundId
          WHERE m2.batchId=b.id AND (r2.id IS NULL OR (COALESCE(r2.queueState,'')<>'cancelled'
            AND r2.completion IS NULL AND COALESCE(r2.localState,'') NOT IN ('failed','interrupted','cancelled','completed')))
        ) DESC,b.createdAt DESC,b.id DESC) AS priority FROM batches b
      )
      SELECT b.priority,b.id AS batchId,b.parentId,b.projectPath,b.wakeOn,b.delivery,b.createdAt AS batchCreatedAt,b.receiptCreatedAt,
        m.ordinal,m.taskId,m.roundId,m.label,m.key AS memberKey,m.dependsOn AS memberDependsOn,m.afterTaskId AS memberAfterTaskId,
        t.model,t.effort,t.childId,t.name AS taskName,t.hidden,t.workflowRunId,
        r.requestId,r.createdAt AS roundCreatedAt,r.queueState,r.queueReason,r.queuePosition,r.queuedAt,r.localState,r.localError,r.completion
      FROM ranked b JOIN batch_members m ON m.batchId=b.id
      LEFT JOIN tasks t ON t.id=m.taskId LEFT JOIN rounds r ON r.id=m.roundId`);
  }
  async close(){this.closed=true;const releaseSafety=this.safetyGateRelease;this.safetyGateRelease=undefined;this.safetyGatePromise=Promise.resolve();releaseSafety?.();const pending=this.pendingAdmission;if(pending)await this.fenceAdmission(pending.round,pending.token,true);for(const waiters of this.backoffWaiters.values())for(const wake of [...waiters])wake();this.backoffWaiters.clear();for(const start of this.peerStarts.values())start.finish(false);for(const taskId of this.peerBindWaiters.keys())this.resolvePeerBinding(taskId);const stopped=Promise.all([this.huddle.close(),this.mailWriter.close()]);clearInterval(this.monitor);this.monitor=undefined;clearInterval(this.peerMonitor);this.peerMonitor=undefined;clearInterval(this.geminiPeerMonitor);this.geminiPeerMonitor=undefined;this.emptyProgressParents.clear();this.activeSnapshot=undefined;this.poolSnapshot=undefined;this.lastBatch=undefined;this.batchSummaries.clear();this.queuePresent=undefined;this.listingClock=undefined;this.listingPages.clear();this.snapshotListings.clear();this.taskById=undefined;this.taskByChildId=undefined;this.roundById=undefined;this.waitMatch=undefined;this.latestIdByTask=undefined;this.db?.close();this.db=undefined;this.watchedRequests.clear();this.activities.clear();this.activeThreadRounds.clear();this.activeRequestRounds.clear();this.progressSubscribers.clear();this.progressActivityAt.clear();await this.peerProofs.close();if(getConcurrencyStatusProvider()===this.concurrencyStatusProvider)setConcurrencyStatusProvider(undefined);await stopped;await Promise.allSettled([...this.readFlights].filter(([key])=>key.startsWith('inspect:')).map(([,pending])=>pending));}
  start(){
    if(!this.hasDatabase||this.closed)return;
    if(this.startup)return this.startup;
    void warmTaskReader().catch(()=>{});
    this.startup=this.prepareDatabase().then(()=>this.closed?undefined:this.restoreQueue()).finally(()=>{this.startup=undefined;});
    return this.startup;
  }
  private async prepareDatabase(){
    if(!this.db&&this.file!==':memory:'){
      const db=this.openDatabase();
      try{
        const boot=await rustRead<TaskStartupState>('task_grants_read',{file:this.file,action:'startupState'});
        if(this.closed)return;
        // A synchronous lookup may have initialized the store during the read.
        if(!this.db)this.installDatabase(db,boot);
      }finally{if(this.db!==db)db.close();}
    }else this.database();
  }
  private async restoreQueue(){
    type Recovery={queued:boolean;pending:{roundId:string;taskId:string}[];leases:Pick<Task,'id'|'projectPath'|'writablePaths'|'name'>[]};
    const notifyParent=!!this.port.notifyParent,writeLeases=!!this.port.writeLeases;
    const snapshot=this.file===':memory:'?undefined:await this.queueWrite('queueWriteRecover',{notifyParent,writeLeases}).catch(()=>undefined);
    if(this.closed)return;
    let recovery:Recovery;
    if(snapshot?.status==='ok'&&typeof snapshot.queued==='boolean'&&Array.isArray(snapshot.pending)&&Array.isArray(snapshot.leases)){
      recovery={queued:snapshot.queued,pending:snapshot.pending,leases:snapshot.leases};
    }else{
      // In-memory databases and older writers cannot supply a recovery snapshot.
      // Only adoption mutates durable state and it is safe after a lost reply.
      const db=this.database();
      if(notifyParent)db.exec(`UPDATE rounds SET notifyParent=1 WHERE notifyParent=0 AND rowid IN
        (SELECT MAX(r.rowid) FROM rounds r JOIN directory_claims c ON c.taskId=r.taskId GROUP BY r.taskId)`);
      const pending=db.prepare('SELECT roundId,taskId FROM pending_stops ORDER BY rowid').all() as Recovery['pending'];
      const leases=writeLeases?db.prepare(`SELECT t.id,t.projectPath,t.writablePaths,t.name FROM rounds r JOIN tasks t ON t.id=r.taskId
        WHERE r.batchId IS NOT NULL AND r.queueState IS NULL AND r.completion IS NULL
          AND COALESCE(r.localState,'') NOT IN ('failed','interrupted','cancelled','completed') AND COALESCE(t.hidden,0)=0
          AND t.accessMode<>'read' AND t.writablePaths IS NOT NULL AND t.writablePaths NOT IN ('','[]') ORDER BY r.rowid`).all() as Recovery['leases']:[];
      for(const task of leases)task.name=this.effectiveTaskName(task);
      recovery={queued:this.hasQueued(),pending,leases};
    }
    // Lease ownership must be visible before a queued writer or a new batch
    // can contend for the same paths. Stops may release these leases again.
    for(const task of recovery.leases)this.tryAcquireBatchLeases(task.id,task.projectPath,this.persistedLeasePaths(task),'write',task.name||undefined);
    for(const {roundId,taskId} of recovery.pending)this.pendingStops.set(roundId,taskId);
    for(const {roundId,taskId} of recovery.pending)void this.resumeStop(taskId,roundId).catch(()=>{});
    this.watchCompletions(recovery.queued);
    this.ensurePeerMonitor();
    this.restoreReceiptReaders();
    if(recovery.queued)void this.promoteQueuedTasks().catch(()=>{});
  }
  private enterSafetyGate(){
    if(this.safetyGateCount===0){
      this.safetyGatePromise=new Promise<void>(resolve=>{this.safetyGateRelease=resolve;});
    }
    this.safetyGateCount++;
  }
  private leaveSafetyGate(){
    if(this.safetyGateCount===0)return;
    this.safetyGateCount--;
    if(this.safetyGateCount!==0)return;
    const release=this.safetyGateRelease;
    this.safetyGateRelease=undefined;
    this.safetyGatePromise=Promise.resolve();
    release?.();
    if(this.queueDrainAgain&&!this.closed){
      this.queueDrainAgain=false;
      void this.promoteQueuedTasks().catch(()=>{});
    }
  }
  private async waitSafetyGate(){
    while(!this.closed&&this.safetyGateCount>0)await this.safetyGatePromise;
  }
  private async withSafetyGate<T>(work:()=>Promise<T>):Promise<T>{
    this.enterSafetyGate();
    try{
      await this.settlePromotionDrain();
      return await work();
    }finally{this.leaveSafetyGate();}
  }
  private async settlePromotionDrain(){
    while(this.queueDrain){
      const drain=this.queueDrain;
      try{await drain;}catch{/* the durable queue stays as the source of truth */}
      if(this.queueDrain===drain)break;
    }
  }
  private watchCompletions(queued?:boolean){
    this.monitorGeneration++;
    if(this.closed||this.monitor)return;
    if(!this.port.notifyParent&&!this.pendingStops.size){
      try{if(!(queued??this.hasQueued()))return;}catch{return;}
    }
    this.monitor=setInterval(()=>void this.checkCompletions(),5000);this.monitor.unref();
  }
  // Queued peer messages are drained by the same 5s cadence as completion
  // notifications but on their own lane: a busy or locked target must not
  // delay result callbacks, and vice versa.
  private ensurePeerMonitor(){
    this.peerMonitorGeneration++;
    if(this.closed||this.peerMonitor)return;
    this.peerMonitor=setInterval(()=>void this.drainPeerMessages(),peerMonitorIntervalMs);this.peerMonitor.unref();
  }
  private schedulePeerDrain(){
    this.ensurePeerMonitor();
    if(this.peerDrainScheduled)return;
    this.peerDrainScheduled=true;
    setImmediate(()=>{this.peerDrainScheduled=false;void this.drainPeerMessages();});
  }
  private async drainPeerMessages(joinPending=false){
    if(this.closed||!this.hasDatabase)return;
    if(this.peerScan)this.peerRescan=true;
    this.peerScan??=(async()=>{
      do{
        this.peerRescan=false;
        try{await this.scanPeerMessages();}catch{/* A busy database leaves the monitor armed. */}
      }while(!this.closed&&this.peerRescan);
    })().finally(()=>{this.peerScan=undefined;});
    await this.peerScan;
    if(joinPending)await Promise.all([...this.delivering.values()]);
  }
  private async scanPeerMessages(){
    this.database();
    const generation=this.peerMonitorGeneration;
    const page=await this.mailWriter.dispatch<DispatchPage>({step:'scan',cursors:this.peerCursors,limit:peerLaneSize});
    if(this.closed)return;
    Object.assign(this.peerCursors,page.cursors);
    if(generation===this.peerMonitorGeneration&&!page.rows.length&&!this.peerRescan&&!this.peerDrainScheduled&&!this.delivering.size){
      clearInterval(this.peerMonitor);this.peerMonitor=undefined;
    }
    for(const {recipient:id,lane,childId,message} of page.rows){
      if(this.delivering.has(id)||this.delivering.size>=peerLaneSize*peerLaneNames.length)continue;
      if((lane==='local'||lane==='remote')&&!message)continue; // leased by another gateway
      const busyChild=lane==='outcome'?childId:message?.busyChild;
      if(busyChild&&this.port.running(busyChild))continue;
      const delivery=Promise.resolve().then(async()=>{
        if(this.closed)return;
        if(lane==='workflow')await this.wakeWorkflowAsks(id);
        else if(lane==='outcome')await this.inspect(id);
        else if(lane==='remote')await this.deliverGeminiPeerMessage(message as RemoteHead);
        else await this.deliverPeerMessage(message as LocalHead);
      }).catch(()=>{/* Durable rows remain eligible on the next pass. */}).finally(()=>this.delivering.delete(id));
      this.delivering.set(id,delivery);
    }
  }
  private async checkCompletions(){
    if(this.startup)await this.startup;
    if(this.closed||this.monitoring)return;
    this.monitoring=true;
    try{
      for(const [roundId,taskId] of this.pendingStops)void this.resumeStop(taskId,roundId).catch(()=>{});
      if(!this.port.notifyParent){
        try{await this.promoteQueuedTasks();}catch{/* the queue stays durable */}
        let hasQueued=false;try{hasQueued=this.hasQueued();}catch{}
        if(!this.pendingStops.size&&!hasQueued){clearInterval(this.monitor);this.monitor=undefined;}
        return;
      }
      const generation=this.monitorGeneration;
      const page=await rustRecovery(this.file,{action:'scan',after:0,batchAfter:this.batchMonitorCursor}) as
        (RecoveryPage&{status:'monitor';claimed:RecoveryClaim[];batches:{count:number;after:number;rows:{id:string;parentId:string;running:boolean}[]};queued:boolean})
        |{status:'failed'}|undefined;
      if(this.closed)return;
      if(page?.status!=='monitor'){
        // Recovery can try again next pass. A failed reader must not stall admission.
        await this.promoteQueuedTasks();
        return;
      }
      this.batchMonitorCursor=page.batches.after;
      const planRecovery=async(rows:RecoveryRow[],claimed:RecoveryClaim[],batches:{id:string;parentId:string;running:boolean}[])=>{
        if(!rows.length&&!claimed.length&&!batches.length)return undefined;
        const tasks=new Map<string,Task|undefined>();
        const taskOf=(taskId:string)=>{if(!tasks.has(taskId))tasks.set(taskId,this.task(taskId));return tasks.get(taskId);};
        // A recovery page is synchronous until lifecycle(). Re-read host facts
        // after each await. Older writers omit the joined ownership fields.
        const retiredParents=new Map<string,boolean>(),activeParents=new Map<string,boolean>();
        const retiredOf=(id:string)=>{
          if(!retiredParents.has(id))retiredParents.set(id,this.port.parentRetired?.(id)===true);
          return retiredParents.get(id)!;
        };
        const activeOf=(id:string)=>{
          if(!activeParents.has(id))activeParents.set(id,this.port.parentActive?.(id)===true);
          return activeParents.get(id)!;
        };
        const rowFacts=rows.map(row=>{
          const running=!!row.childId&&this.port.running(row.childId);
          const retired=retiredOf(row.parentId);
          const workflow=retired&&(row.parentId.startsWith('workflow-run:')||(row.workflow??!!taskOf(row.taskId)?.workflowRunId));
          const wakePendingAtMs=row.wakePendingAt?Date.parse(row.wakePendingAt):NaN;
          return {hasCompletion:row.hasCompletion,hasVersion:!!row.resultVersion,needsInspection:row.needsInspection,
            dispatched:this.dispatching.has(row.requestId),urgent:row.urgent,notificationError:row.notificationError,
            wakePendingAtMs:Number.isFinite(wakePendingAtMs)?wakePendingAtMs:null,
            running,hasChild:!!row.childId,parentActive:activeOf(row.parentId),
            parentRetired:retired,workflow};
        });
        const claimFacts=claimed.map(row=>{
          const parentId=row.parentId??taskOf(row.taskId)?.parentId??'';
          const running=!!row.childId&&this.port.running(row.childId);
          const retired=!!parentId&&retiredOf(parentId);
          const workflow=parentId.startsWith('workflow-run:')||(row.workflow??!!taskOf(row.taskId)?.workflowRunId);
          return {dispatched:this.dispatching.has(row.requestId),running,hasChild:!!row.childId,parentRetired:retired,workflow};
        });
        const batchFacts=batches.map(row=>{
          const retired=retiredOf(row.parentId);
          return {running:row.running,parentActive:activeOf(row.parentId),
            parentRetired:retired,workflow:row.parentId.startsWith('workflow-run:')};
        });
        return this.huddle.lifecycle({kind:'recoveryPlan',nowMs:Date.now(),wakeTimeoutMs:parentWakeTimeoutMs,rows:rowFacts,claimed:claimFacts,batches:batchFacts});
      };
      let current:RecoveryPage=page;
      let first=true;
      let claimedPlan:Array<{action:string}> = [];
      let batchReady:boolean[] = [];
      for(;;){
        const plan=await planRecovery(current.rows,first?page.claimed:[],first?page.batches.rows:[]);
        if(first){claimedPlan=plan?.claimed??[];batchReady=plan?.batches??[];first=false;}
        const decisions=plan?.rows??[];
        const pending:Promise<void>[]=[];
        for(let i=0;i<current.rows.length;i++){
          const row=current.rows[i];
          if(this.closed)return;
          this.watchedRequests.add(row.requestId);
          const decision=decisions[i];
          if(!decision)throw Error('恢复计划无效');
          try{
            switch(decision.action){
              case 'skip':break;
              case 'recover':
                // The pending clock survives a restart. A busy parent does not
                // need a transcript, prompt or result until the next wake is due.
                pending.push(this.recoverNotice(row).catch(()=>{}));
                if(pending.length===8)await Promise.all(pending.splice(0));
                break;
              case 'question':
                if(row.childId)this.checkParentQuestion(row.childId,row);
                break;
              case 'stop':
                pending.push(this.stop(row.taskId).then(()=>{},()=>{}));
                if(pending.length===8)await Promise.all(pending.splice(0));
                break;
              case 'settle':{
                const task=this.task(row.taskId);
                if(task&&row.resultVersion)await this.markParentConsumed(task,row.id,row.resultVersion,true);
                break;
              }
              case 'inspectOrphan':
                pending.push(this.inspect(row.taskId,{roundId:row.id,consumeByParentId:row.parentId}).then(()=>{},()=>{}));
                if(pending.length===8)await Promise.all(pending.splice(0));
                break;
              case 'inspect':
                try{await this.inspect(row.taskId,{roundId:row.id});}
                catch{if(decision.fallbackRecover&&row.hasCompletion&&row.resultVersion)await this.recoverNotice(row);}
                break;
              default:throw Error('恢复动作无效');
            }
          }catch{/* leave this exact version for the next pass */}
        }
        if(pending.length)await Promise.all(pending);
        if(this.closed)return;
        if(!current.after)break;
        const next=await rustRecovery(this.file,{action:'scan',after:current.after,upper:page.upper}) as
          (RecoveryPage&{status:'more'})|{status:'failed'}|undefined;
        if(next?.status!=='more')break;
        current=next;
      }
      for(let i=0;i<page.claimed.length;i++){
        const row=page.claimed[i];
        if(this.closed)return;
        this.watchedRequests.add(row.requestId);
        const decision=claimedPlan[i];
        if(!decision)throw Error('恢复计划无效');
        try{
          if(decision.action==='skip')continue;
          if(decision.action==='stop'){await this.stop(row.taskId).catch(()=>{});continue;}
          if(decision.action==='question'){if(row.childId)this.checkParentQuestion(row.childId,row);continue;}
          if(decision.action==='inspectOrphan'){
            const parentId=row.parentId??this.task(row.taskId)?.parentId;
            if(parentId)await this.inspect(row.taskId,{roundId:row.id,consumeByParentId:parentId});
            continue;
          }
          if(decision.action==='inspect'){try{await this.inspect(row.taskId,{roundId:row.id});}catch{}continue;}
          throw Error('恢复动作无效');
        }catch{/* retry the durable claim next pass */}
      }
      const ready=page.batches.rows.filter((_,index)=>batchReady[index]===true);
      for(let offset=0;offset<ready.length&&!this.closed;offset+=8){
        await Promise.allSettled(ready.slice(offset,offset+8).map(row=>this.settleBatchBarrier(row.id)));
      }
      if(this.closed)return;
      try{await this.promoteQueuedTasks();}catch{/* the queue stays durable */}
      // A submission can arm the monitor while the native snapshot is in flight.
      if(generation===this.monitorGeneration&&!page.rows.length&&!page.claimed.length&&!page.batches.count&&!page.queued&&!this.pendingStops.size){
        clearInterval(this.monitor);this.monitor=undefined;
      }
    }catch{/* Keep pending notifications durable if the database is temporarily busy. */}
    finally{this.monitoring=false;}
  }
  // The terminal payload and the submitted prompt can each be megabytes.
  // Wake decisions only need flags, except on pre-versioned legacy rows.
  private async deliveryHeader(taskId:string,roundId:string):Promise<(NotificationHeader&{barrierOnly:number})|undefined>{
    if(this.file!==':memory:'){
      const row=await rustRead<(NotificationHeader&{barrierOnly:number})|{missing:true}>('task_notices',{file:this.file,header:roundId,taskId});
      if(this.closed)return;
      if(row)return 'missing' in row?undefined:row;
    }
    const round=this.notificationHeader(roundId,taskId);
    if(!round)return;
    const batch=round.batchId?this.database().prepare('SELECT wakeOn,delivery FROM batches WHERE id=?').get(round.batchId):undefined;
    return {...round,barrierOnly:Number(batch?.wakeOn==='all'||batch?.delivery==='wait'||batch?.delivery==='passive')};
  }
  private notificationHeader(roundId:string,visibleTaskId?:string){
    return this.database().prepare(`SELECT rowid,roundInputTokens,roundCachedTokens,id,batchId,notifyParent,notificationError,notificationId,resultVersion,noticeToken,
      parentConsumedAt,parentConsumedVersion,parentNotifiedAt,parentNotifiedVersion,deliveredAt,deliveredVersion,
      deliveryUncertainAt,deliveryUncertainVersion,wakePendingAt,parentStopAt,
      CASE WHEN (parentNotifiedAt IS NOT NULL AND parentNotifiedVersion IS NULL)
        OR (parentConsumedAt IS NOT NULL AND parentConsumedVersion IS NULL) THEN completion END completion,
      rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId) AS currentRound
      FROM rounds r WHERE id=? AND (? IS NULL OR (r.taskId=? AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=r.taskId AND t.hidden=0)))`).get(roundId,visibleTaskId??null,visibleTaskId??null) as NotificationHeader|undefined;
  }
  private isRoundSettledForVersion(round:NotificationHeader,version:string,state?:string){
    if(round.parentConsumedAt&&round.parentConsumedVersion===version)return true;
    // Once the parent has already consumed a terminal result for this round
    // with meaningful content, minor delta reconstruction drifts on re-inspect
    // must not mint a new notification and re-wake the parent thread.
    if(round.parentConsumedAt&&round.completion&&state&&['completed','failed','interrupted'].includes(state)){
      try{
        const prev=JSON.parse(round.completion) as Partial<CrossHarnessCompletion>;
        // Only drift of the version the parent actually consumed settles
        // here. A later intentional version (persisted while its wake was
        // deferred in the inbox) has a different version and must still
        // enqueue its own wake even though an older version was consumed.
        const prevVersion=prev.version||(typeof prev.state==='string'&&typeof prev.result==='string'?completionResultVersion(prev.state,prev.result,prev.error):null);
        if(prev.roundId===round.id&&prev.state===state&&(prev.result||prev.error)&&(!round.parentConsumedVersion||prevVersion===round.parentConsumedVersion))return true;
      }catch{}
    }
    if(round.deliveredAt&&round.deliveredVersion===version)return true;
    if(round.deliveryUncertainAt&&round.deliveryUncertainVersion===version)return true;
    if(round.parentNotifiedAt&&round.parentNotifiedVersion===version)return true;
    if(!round.parentNotifiedVersion&&round.parentNotifiedAt&&round.completion){
      try{
        const prev=JSON.parse(round.completion) as Partial<CrossHarnessCompletion>;
        if(prev.version===version)return true;
        if(!prev.version&&typeof prev.state==='string'&&typeof prev.result==='string'&&completionResultVersion(prev.state,prev.result,prev.error)===version)return true;
      }catch{}
    }
    return false;
  }
  // One wake metric per notification id + kind: repeated status/wait polls
  // of an already-claimed version must never recount the same wake.
  private recordWakeMetric(kind:'delivered'|'coalesced',scope:{parentThreadId:string;batchId?:string|null;taskId?:string|null},key:string){
    if(key){if(this.metricWakeRecorded.has(key))return;this.metricWakeRecorded.add(key);}
    try{this.metrics.recordWakeEvent({parentThreadId:scope.parentThreadId,batchId:scope.batchId??undefined,taskId:scope.taskId??undefined,outcome:kind});}catch{/* metrics never block a claim */}
  }
  private notificationIdsForRound(round:RoundNoticeFields){
    const ids:string[]=[];
    const add=(id:string|null|undefined)=>{if(id&&!ids.includes(id))ids.push(id);};
    add(round.notificationId);
    if(round.resultVersion)add(completionNotificationId(round.taskId,round.id,round.resultVersion));
    if(round.approvalQuestionId)add(`cross-question-${encodeURIComponent(round.approvalQuestionId)}:${round.id}`);
    if(round.approvalNoticeAt||round.approvalQuestionId)add(this.blockedNoticeId('approval',round.id));
    if(round.leaseNoticeAt)add(this.blockedNoticeId('lease',round.id));
    return ids;
  }
  private withdrawNotifications(parentId:string,ids:Iterable<string>,keep?:ReadonlySet<string>){
    const seen=new Set<string>();
    for(const id of ids){
      if(!id||seen.has(id)||keep?.has(id))continue;
      seen.add(id);
      this.port.suppressNotification?.(id,parentId);
    }
  }
  private withdrawRoundNotifications(task:Pick<Task,'id'|'parentId'>,roundId:string,keep?:ReadonlySet<string>,extra?:Iterable<string>){
    const ids=extra?[...extra]:[];
    const row=this.round(roundId);
    if(row)ids.push(...this.notificationIdsForRound(row));
    this.withdrawNotifications(task.parentId,ids,keep);
  }
  private withdrawTaskNotifications(task:Pick<Task,'id'|'parentId'>,keep?:ReadonlySet<string>,extra?:Iterable<string>,captured?:RoundNoticeFields[]|null){
    if(!this.port.suppressNotification)return;
    // Recovery without a commit reply must still invalidate the durable mailbox.
    const rows=captured??this.database().prepare(`SELECT id,taskId,resultVersion,notificationId,approvalNoticeAt,approvalQuestionId,leaseNoticeAt
      FROM rounds WHERE taskId=?
        AND (deliveredAt IS NULL OR deliveredVersion IS NOT resultVersion OR resultVersion IS NULL)
        AND (resultVersion IS NOT NULL OR notificationId IS NOT NULL
          OR approvalNoticeAt IS NOT NULL OR approvalQuestionId IS NOT NULL OR leaseNoticeAt IS NOT NULL)`)
      .all(task.id) as RoundNoticeFields[];
    const ids=extra?[...extra]:[];
    for(const row of rows)ids.push(...this.notificationIdsForRound(row));
    this.withdrawNotifications(task.parentId,ids,keep);
  }
  private async markParentConsumed(task:Pick<Task,'id'|'parentId'>,roundId:string,version:string,withdraw=false){
    const reply=await rustTerminal({file:this.file,kind:'terminal',action:'consumeRound',taskId:task.id,roundId,version,withdraw:withdraw&&!!this.port.suppressNotification,now:new Date().toISOString()}) as unknown as
      {status:'written';row:RoundNoticeFields&{pending:boolean};batchId:string|null;withdrawals?:RoundNoticeFields[]}|{status:'missing'|'superseded'|'failed'}|undefined;
    if(reply?.status==='missing')throw Error('回执不存在或已失效');
    if(reply?.status==='superseded')throw Error('轮次结果版本已变化，请重新读取');
    if(reply?.status!=='written')throw Error('子任务回执确认失败');
    const row=reply.row,id=row.notificationId||completionNotificationId(task.id,roundId,version);
    if(row.pending)this.recordWakeMetric('coalesced',{parentThreadId:task.parentId,batchId:reply.batchId,taskId:task.id},`coalesced:${id}`);
    const ids=[id,...this.notificationIdsForRound(row)];
    if(withdraw)this.withdrawTaskNotifications(task,undefined,ids,reply.withdrawals);
    else this.withdrawNotifications(task.parentId,ids);
  }
  private resolveRoundByNotification(notificationId:string,text?:string){
    const direct=this.database().prepare('SELECT * FROM rounds WHERE notificationId=?').get(notificationId) as Round|undefined;
    if(direct)return direct;
    const roundMatch=text?.match(/(?:^|\n)轮次：([^\s\n]+)/);
    if(roundMatch?.[1]){
      const byText=this.round(roundMatch[1]);
      if(byText)return byText;
    }
    if(/^cross-result-[a-f0-9]{64}$/.test(notificationId)){
      const rows=this.database().prepare('SELECT * FROM rounds WHERE notifyParent=1').all() as Round[];
      for(const row of rows){
        if(row.resultVersion&&completionNotificationId(row.taskId,row.id,row.resultVersion)===notificationId)return row;
        if(`cross-result-${createHash('sha256').update(row.id).digest('hex')}`===notificationId)return row;
      }
    }
    return undefined;
  }
  // Synthetic urgent blocked notices (approval wait / write lease
  // conflict) carry every identity except a terminal completion: their id
  // embeds the round id (`cross-approval-<roundId>` / `cross-lease-<roundId>`)
  // so the delivery gate and suppression resolve the exact round without
  // ever minting a resultVersion for a round that has not finished.
  private blockedNoticeKind(notificationId:string):'approval'|'lease'|undefined{
    if(notificationId.startsWith('cross-approval-')||notificationId.startsWith('cross-question-'))return 'approval';
    if(notificationId.startsWith('cross-lease-'))return 'lease';
    return undefined;
  }
  private blockedNoticeId(kind:'approval'|'lease',roundId:string){return `cross-${kind==='approval'?'approval':'lease'}-${roundId}`;}
  private blockedNoticeDeliverable(notificationId:string):boolean|undefined{
    const kind=this.blockedNoticeKind(notificationId);if(!kind)return undefined;
    const question=notificationId.match(/^cross-question-([^:]+):(.+)$/);
    const roundId=question?.[2]??notificationId.slice(kind==='approval'?'cross-approval-'.length:'cross-lease-'.length);
    const round=this.round(roundId);if(!round)return false;
    const task=this.task(round.taskId);if(!task||task.hidden)return false;
    // A terminal completion supersedes any blocked notice for this round.
    if(round.completion||round.notifyParent!==1)return false;
    if(this.latestRoundId(task.id)!==round.id)return false;
    if(kind==='approval'){
      if(!task.childId||!round.approvalNoticeAt)return false;
      if(question)return !round.localState&&!round.queueState&&!!round.approvalQuestionId&&
        encodeURIComponent(round.approvalQuestionId)===question[1]&&
        encodeURIComponent(this.port.parentQuestion?.(task.childId)?.id??'')===question[1];
      if(round.approvalQuestionId)return false;
      const pending=this.port.pendingApprovals?.(task.childId);
      return pending===undefined?true:pending>0;
    }
    return !!round.leaseNoticeAt&&round.queueState==='queued'&&typeof round.queueReason==='string'&&round.queueReason.startsWith('写租约冲突');
  }
  // One narrow lookup replaces the task, batch and round SELECT * reads for
  // a blocked notice. Old readers return the plain header (no taskId), and
  // :memory: uses the same narrow projection locally.
  private async blockedNoticeHeader(taskId:string,parentId:string,roundId:string):Promise<(RoundNoticeFields&{delivery:string|null})|undefined>{
    type BlockedNotice=RoundNoticeFields&{delivery:string|null};
    const local=():BlockedNotice|undefined=>{
      const row=this.database().prepare(`SELECT r.id,r.taskId,r.resultVersion,r.notificationId,
          r.approvalNoticeAt,r.approvalQuestionId,r.leaseNoticeAt,b.delivery
        FROM rounds r
        JOIN tasks t ON t.id=r.taskId AND t.parentId=? AND t.hidden=0
        LEFT JOIN batches b ON b.id=r.batchId
        WHERE r.id=? AND r.taskId=?
          AND r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=r.taskId)
          AND (r.batchId IS NULL OR (b.id IS NOT NULL AND b.parentId=?))
        LIMIT 1`).get(parentId,roundId,taskId,parentId) as BlockedNotice|undefined;
      return row??undefined;
    };
    // A reader cooldown must not swallow a pending parent question. A
    // confirmed miss, unlike an unavailable reader, is authoritative.
    if(this.file!==':memory:'){
      const row=await rustRead<BlockedNotice|{missing:true}>('task_notices',{
        file:this.file,header:roundId,taskId,parentId,blocked:true
      }).catch(()=>undefined);
      if(this.closed||row&&'missing' in row)return;
      if(row&&'taskId' in row){
        if(row.taskId!==taskId||row.id!==roundId||!('delivery' in row))return;
        return row;
      }
    }
    return local();
  }
  // One urgent notice per blocked episode: the durable stamp is claimed
  // before the callback so concurrent inspects, promotion passes and a
  // restart collapse to a single callback-lane entry (the followup queue
  // also dedupes by this id). The stamp clears when the block lifts, so a
  // later block of the same round notifies again.
  private async notifyRoundBlocked(task:NoticeTask,round:Pick<Round,'id'|'batchId'|'notifyParent'>,kind:'approval'|'lease',reason:string,parentQuestion?:CrossHarnessCompletion['parentQuestion']){
    if(!this.port.notifyParent||round.notifyParent!==1||this.closed)return;
    const notice=await this.blockedNoticeHeader(task.id,task.parentId,round.id);
    if(!notice||this.closed)return;
    if(parentQuestion){
      const live=task.childId?this.port.parentQuestion?.(task.childId):undefined;
      if(!live||live.id!==parentQuestion.id)return;
    }
    const delivery=notice.delivery??undefined;
    const column=kind==='approval'?'approvalNoticeAt':'leaseNoticeAt';
    const questionId=parentQuestion?.id??null;
    const state=kind==='approval'?'waiting_approval':'lease_conflict';
    const id=parentQuestion?`cross-question-${encodeURIComponent(parentQuestion.id)}:${round.id}`:this.blockedNoticeId(kind,round.id);
    const previousIds=this.notificationIdsForRound(notice);
    const stamp=new Date().toISOString();
    const claim=await this.updateBlockedNotice('blockClaim',kind,round.id,notice[column],questionId,stamp);
    if(!claim||this.closed)return;
    let allowed=false;
    try{allowed=await this.shouldDeliverNotification(id);}finally{
      if(!allowed&&!this.closed)await this.updateBlockedNotice('blockRelease',kind,round.id,stamp,questionId);
    }
    if(!allowed||this.closed)return;
    this.withdrawTaskNotifications(task,new Set([id]),previousIds,claim.withdrawals);
    if(!parentQuestion)this.notifyProgress(task.parentId);
    if(!parentQuestion&&delivery&&delivery!=='callback')return;
    const completion:CrossHarnessCompletion={id,taskId:task.id,roundId:round.id,parentId:task.parentId,childId:task.childId,model:task.model,state,result:'',error:reason,version:completionResultVersion(state,'',reason),urgency:'urgent',...(parentQuestion?{parentQuestion}:{})};
    try{
      await this.port.notifyParent(completion);
      if(parentQuestion)this.notifyProgress(task.parentId);
      this.recordWakeMetric('delivered',{parentThreadId:task.parentId,batchId:round.batchId??null,taskId:task.id},`delivered:${id}`);
    }catch{
      // The callback never accepted the notice: release the claim so the
      // next inspect/promotion pass can retry instead of losing it.
      await this.updateBlockedNotice('blockRelease',kind,round.id,stamp,questionId);
    }
  }
  private async updateBlockedNotice(notice:'blockClaim'|'blockClear'|'blockRelease',block:'approval'|'lease',roundId:string,stamp:string|null|undefined,questionId?:string|null,now?:string){
    const result=await rustTerminal({file:this.file,kind:'terminal',notice,block,roundId,stamp,questionId,now,withdraw:notice==='blockClaim'&&!!this.port.suppressNotification}) as unknown as {status:string;withdrawals?:RoundNoticeFields[]}|undefined;
    return result?.status==='written'?result:undefined;
  }
  private async clearBlockedNotice(task:Pick<Task,'id'|'parentId'>,round:Pick<Round,'id'|'approvalQuestionId'|'approvalNoticeAt'|'leaseNoticeAt'>,kind:'approval'|'lease'){
    const questionId=kind==='approval'?round.approvalQuestionId:null;
    const stamp=kind==='approval'?round.approvalNoticeAt:round.leaseNoticeAt;
    if(!await this.updateBlockedNotice('blockClear',kind,round.id,stamp,questionId))return;
    if(questionId)this.port.suppressNotification?.(`cross-question-${encodeURIComponent(questionId)}:${round.id}`,task.parentId);
    this.port.suppressNotification?.(this.blockedNoticeId(kind,round.id),task.parentId);
  }
  private noticeRead?:{
    notices:Array<{id:string;blockedRound?:string;lease?:boolean;roundHint?:string}>;
    response:Promise<Array<boolean|{childId:string;question:string|null}>|undefined>;
  };
  async shouldDeliverNotification(notificationId:string,text?:string):Promise<boolean>{
    if(!this.hasDatabase||this.closed)return false;
    if(this.file===':memory:')return this.localNoticeDeliverable(notificationId,text);
    this.database();
    const kind=this.blockedNoticeKind(notificationId);
    const question=notificationId.match(/^cross-question-([^:]+):(.+)$/);
    const blockedRound=kind?(question?.[2]??notificationId.slice(kind==='approval'?'cross-approval-'.length:'cross-lease-'.length)):undefined;
    let batch=this.noticeRead;
    if(!batch||batch.notices.length>=64){
      const notices:NonNullable<typeof this.noticeRead>['notices']=[];
      const response=Promise.resolve().then(()=>{
        if(this.noticeRead?.notices===notices)this.noticeRead=undefined;
        if(this.closed)return undefined;
        return rustRead<Array<boolean|{childId:string;question:string|null}>>('task_notices',{file:this.file,notices});
      });
      batch=this.noticeRead={notices,response};
    }
    const index=batch.notices.push({id:notificationId,blockedRound,lease:kind==='lease',
      roundHint:text?.match(/(?:^|\n)轮次：([^\s\n]+)/)?.[1]})-1;
    const results=await batch.response;
    if(this.closed)return false;
    const decision=results?.[index];
    if(typeof decision==='boolean')return decision;
    if(!decision?.childId)throw Error('读取父会话投递状态失败');
    if(question)return !!decision.question&&encodeURIComponent(decision.question)===question[1]&&
      encodeURIComponent(this.port.parentQuestion?.(decision.childId)?.id??'')===question[1];
    if(decision.question)return false;
    const pending=this.port.pendingApprovals?.(decision.childId);
    return pending===undefined||pending>0;
  }
  private localNoticeDeliverable(notificationId:string,text?:string){
    if(!this.hasDatabase||this.closed)return false;
    const blocked=this.blockedNoticeDeliverable(notificationId);
    if(blocked!==undefined)return blocked;
    // A batch receipt rides the same internal lane as a single-round receipt,
    // so it is resolved (and suppressed) from its own persisted row, never from
    // an id shape.
    const batch=this.database().prepare(`SELECT receiptVersion IS NULL OR (
      receiptAckedVersion IS NOT receiptVersion AND (receiptOutcome IS NULL OR receiptOutcome='notified')
      AND (delivery!='passive_then_barrier' OR NOT EXISTS(
        SELECT 1 FROM batch_members m JOIN rounds r ON r.id=m.roundId WHERE m.batchId=b.id
          AND (r.deliveredAt IS NOT NULL OR r.deliveryUncertainAt IS NOT NULL)))
      AND EXISTS(SELECT 1 FROM batch_members m JOIN rounds r ON r.id=m.roundId WHERE m.batchId=b.id
        AND (r.parentConsumedAt IS NULL OR r.parentConsumedVersion IS NOT r.resultVersion)
        AND (r.parentStopAt IS NULL OR (r.queueState IS NOT 'cancelled' AND r.localState IS NOT 'cancelled'
          AND coalesce(CASE WHEN json_valid(r.completion) THEN json_extract(r.completion,'$.state') END,r.localState,'') NOT IN ('cancelled','interrupted'))))
      ) AS deliver FROM batches b WHERE receiptId=?`).get(notificationId);
    if(batch)return !!batch.deliver;
    const round=this.resolveRoundByNotification(notificationId,text);
    if(!round)return !/^cross-(?:result|batch)-[a-f0-9]{64}$/.test(notificationId);
    const task=this.task(round.taskId);
    if(!task||task.hidden||round.notifyParent!==1)return false;
    if(round.batchId&&this.database().prepare("SELECT 1 FROM batches WHERE id=? AND delivery='passive_then_barrier' AND receiptId IS NOT NULL").get(round.batchId))return false;
    if(this.latestRoundId(task.id)!==round.id||!round.completion)return false;
    if(round.notificationId){
      if(round.notificationId!==notificationId)return false;
      const version=round.resultVersion;
      if(version){
        if(round.parentConsumedAt&&round.parentConsumedVersion===version)return false;
        if(round.deliveredAt&&round.deliveredVersion===version)return false;
        if(round.deliveryUncertainAt&&round.deliveryUncertainVersion===version)return false;
        return true;
      }
      if(round.parentConsumedAt||round.deliveredAt||round.deliveryUncertainAt)return false;
      return true;
    }
    // Legacy round.id key before notificationId/resultVersion migration.
    if(round.parentConsumedAt||round.deliveredAt||round.deliveryUncertainAt||round.parentNotifiedAt)return false;
    return true;
  }
  // Read-only receipt query behind the parent's next-tool-result unread
  // summary: persisted terminal rounds (completion+resultVersion stored)
  // that this parent has not consumed for their current version, oldest
  // first and capped per round. Running rounds have no persisted receipt
  // and never appear, even though inspect labels their parentNotification
  // 'pending'. The query itself never consumes: only an explicit
  // status/wait read of that exact task+round+version claims a receipt
  // (markParentConsumed via inspect consumeByParentId).
  async unreadParentNotifications(parentId:string,limit=20){
    if(!this.hasDatabase||this.closed)return [];
    this.database();
    const capped=Math.max(1,Math.min(Math.floor(Number(limit))||20,100));
    const result=await rustProgress(this.file,parentId,{action:'unread',limit:capped}) as
      {status:'unread';rows:{taskId:string;roundId:string;taskName:string|null;state:string;notificationState:string;version:string;firstCommand?:string|null}[]}|{status:'failed'}|undefined;
    if(this.closed)return [];
    if(result?.status!=='unread')throw Object.assign(Error('读取未读回执失败'),{statusCode:503});
    return result.rows.map(({taskName,firstCommand,...row})=>{
      const name=cleanTaskDisplayName(taskName)||deriveTaskName(firstCommand);
      return {...row,...(name?{name}:{})};
    });
  }
  // The signed cursor is separate from the final receipt. An unacknowledged
  // response can be replayed. Immediate callers claim inside the native transaction.
  private async collectParentProgress(parentId:string,immediate:boolean,ack?:ProgressAckClaim[]){
    const lines:string[]=[],claims:ProgressAckClaim[]=[];
    if(this.closed||!this.hasDatabase)return {lines,claims};
    const now=Date.now(),live:Record<string,number>=Object.create(null);
    let active=false;
    for(const a of this.activities.values()){
      if(a.parentId!==parentId||!a.progressAt||a.done||now-a.progressAt>60_000)continue;
      live[a.roundId]=a.progressAt;
      active=true;
    }
    // A different process can publish while this request is awaiting the
    // worker. Cache only an empty result against the pre-read DB revision.
    const revision=this.listingRevisionNow();
    if(!active&&!ack?.length&&this.emptyProgressParents.has(parentId))return {lines,claims};
    const result=await rustProgress(this.file,parentId,{action:immediate?'take':'peek',claims:ack,live}) as
      {status:'progress';hints:{taskId:string;name:string|null;count:string;status:string;claim:ProgressAckClaim}[];asks:Array<MailScope&{id:string}>}
      |{status:'failed'}|undefined;
    if(this.closed)return {lines,claims};
    if(result?.status!=='progress')throw Object.assign(Error('读取子任务进度失败'),{statusCode:503});
    if(!active&&!ack?.length&&!result.hints.length&&!result.asks.length&&this.listingRevision===revision){
      this.emptyProgressParents.add(parentId);
    }
    for(const item of result.hints){
      const label=(item.name||item.taskId).replace(/\s+/g,' ').slice(0,28);
      lines.push(`[子任务${item.count}·${item.status}] ${label} (${item.taskId.slice(0,8)})`);
      if(!immediate)claims.push(item.claim);
    }
    // Running state and workspace authorization belong to the live host.
    const ask=result.asks.find(row=>row.targetChildId&&!this.port.running(row.targetChildId)&&this.mailScope(row));
    if(ask){
      if(immediate){
        const recorded=await rustProgress(this.file,parentId,{action:'owner',id:ask.id}) as {claimed?:boolean}|undefined;
        if(this.closed||!recorded?.claimed)return {lines,claims};
      }else claims.push({kind:'ask',id:ask.id});
      lines.push(`[Huddle] 子任务 ${ask.targetTaskId} 已结束，提问 ${ask.id} 仍未读。不会自动唤醒；如仍需处理，按原授权续派并引用该消息，不要重发或轮询。`);
    }
    return {lines,claims};
  }
  async takeParentProgress(parentId:string){return (await this.collectParentProgress(parentId,true)).lines;}
  private signProgressAck(parentId:string,claims:ProgressAckClaim[]){
    const payload=Buffer.from(JSON.stringify({p:parentId,c:claims})).toString('base64url');
    return payload+'.'+createHmac('sha256',this.progressAckKey).update(payload).digest('base64url');
  }
  private verifyProgressAck(parentId:string,token:string|undefined|null){
    if(typeof token!=='string'||!token||token.length>8192)return undefined;
    const dot=token.indexOf('.');if(dot<=0||dot!==token.lastIndexOf('.'))return undefined;
    const payload=token.slice(0,dot),supplied=token.slice(dot+1),expected=createHmac('sha256',this.progressAckKey).update(payload).digest('base64url');
    const a=Buffer.from(supplied),b=Buffer.from(expected);
    if(a.length!==b.length||!timingSafeEqual(a,b))return undefined;
    try{
      const parsed=JSON.parse(Buffer.from(payload,'base64url').toString('utf8')) as {p?:unknown;c?:unknown};
      if(parsed.p!==parentId||!Array.isArray(parsed.c))return undefined;
      const claims:ProgressAckClaim[]=[];
      for(const raw of parsed.c){
        if(!raw||typeof raw!=='object')return undefined;
        const item=raw as Record<string,unknown>;
        if(item.kind==='round'&&typeof item.id==='string'&&typeof item.mark==='string'&&(item.previous===null||typeof item.previous==='string'))claims.push({kind:'round',id:item.id,mark:item.mark,previous:item.previous as string|null});
        else if(item.kind==='ask'&&typeof item.id==='string')claims.push({kind:'ask',id:item.id});
        else return undefined;
      }
      return claims.slice(0,4);
    }catch{return undefined;}
  }
  // Two-phase parent progress: the first response carries an opaque signed
  // cursor; the next request confirms it before selecting new hints. A lost
  // response repeats the same hints instead of consuming them.
  async claimParentProgress(parentId:string,ack?:string|null){
    const {lines,claims}=await this.collectParentProgress(parentId,false,this.verifyProgressAck(parentId,ack));
    return {lines,progressAck:claims.length?this.signProgressAck(parentId,claims):null};
  }
  // Dirty-bit subscription for the progress stream: notify fires in memory
  // when this parent's children make progress (activity throttled to one
  // firing per 45s, matching takeParentProgress's run-claim window), reach
  // a terminal state, or block, and when new mail lands for the subscribed
  // session. Firing never consumes anything; the claim still happens in
  // takeParentProgress / claimPeerMail. On subscribe, an already-pending
  // delivery or possibly-unread progress (the same pending predicates
  // /progress reads) fires once, scheduled so a caller writing a ready
  // handshake first still sees the dirty bit after it.
  subscribeProgress(parentId:string,notify:()=>void):()=>void{
    let subscribers=this.progressSubscribers.get(parentId);
    if(!subscribers){subscribers=new Set();this.progressSubscribers.set(parentId,subscribers);}
    subscribers.add(notify);
    void this.hasProgressPending(parentId).then(pending=>{
      if(pending&&this.progressSubscribers.get(parentId)?.has(notify))this.notifyProgress(parentId);
    });
    return ()=>{
      subscribers.delete(notify);
      if(!subscribers.size){this.progressSubscribers.delete(parentId);this.progressActivityAt.delete(parentId);}
    };
  }
  private notifyProgress(parentId:string){
    const subscribers=this.progressSubscribers.get(parentId);
    if(!subscribers)return;
    for(const notify of[...subscribers]){try{notify();}catch{/* one bad listener must not block the others */}}
  }
  private notifyProgressActivity(parentId:string){
    if(!this.progressSubscribers.has(parentId))return;
    const now=Date.now(),last=this.progressActivityAt.get(parentId);
    if(last!==undefined&&now-last<45_000)return;
    this.progressActivityAt.set(parentId,now);
    this.notifyProgress(parentId);
  }
  private async hasProgressPending(parentId:string){
    if(this.closed||!this.hasDatabase)return false;
    try{
      if((await this.collectParentProgress(parentId,false)).lines.length)return true;
      if(this.closed)return false;
      return (await this.pendingPeerMail(parentId)).length>0;
    }catch{
      // A failed initial read must not silence an entire Pi turn. Signal once
      // so the next eligible tool boundary can attempt the normal claim.
      return !this.closed;
    }
  }
  async recordDeliveryOutcome(notificationId:string,outcome:'sent'|'uncertain',error?:string,text?:string){
    if(notificationId.startsWith('gemini-web-')||this.blockedNoticeKind(notificationId))return;
    if(!this.hasDatabase||this.closed)throw Error('子任务投递结果库不可用');
    const reply=await rustTerminal({file:this.file,kind:'terminal',action:'deliveryOutcome',notificationId,outcome,
      now:new Date().toISOString(),roundHint:text?.match(/(?:^|\n)轮次：([^\s\n]+)/)?.[1],
      error:outcome==='uncertain'?(error||'发送结果待确认').slice(0,500):undefined});
    if(!reply||reply.status==='failed')throw Error('子任务投递结果写入失败');
  }
  private publishRuntimeEvent(event:GatewayEvent){
    try{this.port.publishEvent?.(event);}catch{/* a notice must never block delivery */}
  }
  private async notifyCompletion(task:NoticeTask,source:Pick<Round,'id'>,state:string,result:string,error?:string,explicitVersion?:string,withdrawals?:RoundNoticeFields[]){
    const version=explicitVersion??completionResultVersion(state,result,error);
    let round=await this.deliveryHeader(task.id,source.id);
    if(!round||round.resultVersion!==version)return;
    if(round.batchId){
      await this.settleBatchBarrier(round.batchId);
      if(this.closed||round.barrierOnly)return;
      round=await this.deliveryHeader(task.id,source.id);
      if(!round||round.resultVersion!==version)return;
    }
    const notify=this.port.notifyParent;
    if(!notify)return;
    const urgency=parentCompletionUrgency(state,error);
    const decide=(row:NotificationHeader|undefined,phase:number,occupied:boolean)=>gatewayPolicy.parent_receipt_action(
      phase,+(!!row?.currentRound&&row.resultVersion===version),+(row?.notifyParent===1),+occupied,
      +(!!row&&this.isRoundSettledForVersion(row,version,state)),+(!!row?.parentStopAt&&state==='interrupted'),
      +!!this.port.parentActive?.(task.parentId),+!!urgency,
      row?.wakePendingAt?Date.now()-Date.parse(row.wakePendingAt):NaN,parentWakeTimeoutMs);
    let action=decide(round,ReceiptPhase.Header,this.notifying.has(round.id));
    if(action===ReceiptAction.Ignore)return;
    if(action===ReceiptAction.Consume){
      await this.markParentConsumed(task,round.id,version,true);
      return;
    }
    const id=round.notificationId||completionNotificationId(task.id,round.id,version);
    if(!withdrawals||withdrawals.length)this.withdrawTaskNotifications(task,new Set([id]),undefined,withdrawals);
    const completion:CrossHarnessCompletion={id,taskId:task.id,roundId:round.id,parentId:task.parentId,childId:task.childId,model:task.model,state,result,error,version,...(urgency?{urgency}:{})};
    this.notifying.add(round.id);
    try{
      if(action===ReceiptAction.StampPending){
        const recorded=await rustTerminalNotice(this.file,round.id,version,'pending');
        if(this.closed||recorded?.status!=='written')return;
        const fresh=await this.deliveryHeader(task.id,round.id);
        if(!fresh||this.closed)return;
        round=fresh;
        action=decide(round,ReceiptPhase.Stamped,false);
      }
      // Publication is a live event. Only the durable callback queue can
      // start a turn, and it checks the parent again before dispatch.
      if(action===ReceiptAction.Publish||action===ReceiptAction.PublishAndClaim){
        const title=state==='completed'?'子代理已完成':state==='interrupted'?'子代理已停止':'子代理执行失败';
        // Real receipt contract: roundId is the true round.id string (the
        // same identity /tasks/status and wait address), roundOrdinal is
        // the rounds.rowid (ordering only, omitted when the row somehow
        // has none — never a fabricated 0), version is the resultVersion
        // hash (idempotency identity only, never orderable). Ids/state/
        // hash only — never the result body or user content.
        this.publishRuntimeEvent({
          type:'tool.completed',threadId:task.parentId,itemId:`subagent-notification:${task.childId||task.id}`,
          title,status:state==='completed'?'ok':state==='interrupted'?'cancelled':'error',
          detail:[`子任务：${task.id}`,`轮次：${round.id}`,...(error?[`错误：${error.replace(/\s*\n\s*/g,' ').trim().slice(0,200)}`]:[])].join('\n'),
          messageSource:{kind:'thread',threadId:task.childId||task.id,name:this.effectiveTaskName(task)||'子代理'},
          subagentReceipt:{taskId:task.id,
            ...(round.roundInputTokens!=null&&round.roundCachedTokens!=null?
              {inputTokens:round.roundInputTokens,cachedInputTokens:round.roundCachedTokens}:{}),...(task.childId?{childId:task.childId}:{}),roundId:round.id,roundOrdinal:round.rowid,state:state==='completed'?'completed':state==='interrupted'?'interrupted':'failed',version},
        });
      }
      if(action!==ReceiptAction.Claim&&action!==ReceiptAction.PublishAndClaim)return;
      // The process-local set coalesces duplicate inspect calls. A short
      // durable claim arbitrates independent owners recovering the same row.
      let hint:string|undefined;
      try{hint=await this.acceptanceHint(task.id,round.id,result);}catch{/* advisory hint must not block notification */}
      if(this.closed)return;
      const token=randomUUID();
      const claimed=await rustTerminalNotice(this.file,round.id,version,'claim',token);
      if(claimed?.status!=='written'||this.closed)return;
      // No await between this live claim/visibility check and enqueue: a
      // simultaneous parent ACK, hide or follow-up must win over a stale claim.
      const before=this.notificationHeader(round.id,task.id);
      if(decide(before,ReceiptPhase.Claimed,before?.noticeToken!==token)!==ReceiptAction.Enqueue){
        await rustTerminalNotice(this.file,round.id,version,'release',token);
        return;
      }
      try{
        completion.reuseHint=this.reuseHint([claimed.lastModelAt]);
        await notify.call(this.port,hint?{...completion,result:hint+'\n'+result}:completion);
      }catch(error){
        if(!this.closed)await rustTerminalNotice(this.file,round.id,version,'failed',token,
          (String(error instanceof Error?error.message:error)||'发送失败').slice(0,500).replace(/[\uD800-\uDBFF]$/,''));
        return;
      }
      if(this.closed)return;
      const written=await rustTerminalNotice(this.file,round.id,version,'sent',token);
      if(this.closed)return;
      if(written?.status==='written'){
        this.recordWakeMetric('delivered',{parentThreadId:task.parentId,batchId:before?.batchId,taskId:task.id},`delivered:${id}`);
        return;
      }
      // A newer owner using the same notification id must keep its queue entry.
      const latest=await this.deliveryHeader(task.id,round.id);
      if(this.closed)return;
      const consumed=latest?.parentConsumedAt&&latest.parentConsumedVersion===version;
      if(consumed||!latest?.currentRound||latest.resultVersion!==version||
          (latest?.notificationId&&latest.notificationId!==id)){
        this.port.suppressNotification?.(id,task.parentId);
        if(consumed)this.recordWakeMetric('coalesced',{parentThreadId:task.parentId,batchId:latest.batchId,taskId:task.id},`coalesced:${id}`);
      }
    }finally{this.notifying.delete(round.id);}
  }
  // Idle-transition flush for one parent, driven by the parent's own
  // turn-end signal instead of the monitor's next 5s pass: every
  // already-persisted, unclaimed receipt for this parent — ordinary
  // single rounds, per-member 'each' callbacks and terminal wakeOn-'all'
  // batches — goes through the same notify/settle paths (and durable
  // claims) as the monitor, so each ready receipt wakes the parent
  // exactly once. Targeted by parentId over persisted rows only: it
  // never re-reads a transcript (inspect) for any task. Delivery modes
  // that stay passive ('wait'/'passive') are excluded, consumed/
  // delivered/uncertain/stale versions are filtered by
  // pendingNotificationSql and rechecked again at the delivery boundary,
  // and a parent that is active again is left to the pending-monitor
  // rules — never steered.
  async flushReadyReceiptsForParent(parentId:string){
    if(this.closed||!this.hasDatabase||!this.port.notifyParent)return;
    if(this.port.parentActive?.(parentId))return;
    let after=0,upper=0;
    do{
      const page=await rustRecovery(this.file,{action:'scan',after,upper,parentId}) as
        (RecoveryPage&{status:'parent';batches:string[]})|{status:'failed'}|undefined;
      if(this.closed||page?.status!=='parent')return;
      // Share one native reader connection across a bounded group. Each
      // notification still has its own claim and rechecks parent activity.
      for(let i=0;i<page.rows.length;i+=8){
        if(this.closed||this.port.parentActive?.(parentId))return;
        await Promise.allSettled(page.rows.slice(i,i+8).map(row=>this.recoverNotice(row)));
      }
      for(const batchId of page.batches){
        if(this.closed||this.port.parentActive?.(parentId))return;
        try{await this.settleBatchBarrier(batchId);}catch{/* the durable barrier stays pending */}
      }
      after=page.after;upper=page.upper;
    }while(after&&!this.closed&&!this.port.parentActive?.(parentId));
  }
  private async recoverNotice(row:RecoveryRow){
    if(this.closed||this.notifying.has(row.id)||!row.resultVersion)return;
    const response=await rustRecovery(this.file,{action:'payload',withdraw:!!this.port.suppressNotification,id:row.id,taskId:row.taskId,parentId:row.parentId,version:row.resultVersion}) as
      {status:'payload';value:RecoveredPayload|null;withdrawals?:RoundNoticeFields[]}|{status:'failed'}|undefined;
    if(this.closed||response?.status!=='payload'||!response.value)return;
    const c=response.value;
    await this.notifyCompletion({id:c.taskId,parentId:c.parentId,childId:c.childId,model:c.model,name:c.name},
      row,c.state,c.result,c.error||undefined,row.resultVersion,response.withdrawals);
  }
  // Every bind invalidates the sidebar snapshot. Point lookups must not
  // rebuild the entire task history just to check one parent or child.
  private taskByChildId?:StatementSync;
  private taskForChild(childId:string){
    if(!this.hasDatabase)return undefined;
    this.taskByChildId??=this.database().prepare('SELECT * FROM tasks WHERE childId=?');
    const task=this.taskByChildId.get(childId) as Task|undefined;
    if(task)return task;
    if(this.bindingHints.size)for(const [id,child] of this.bindingHints)if(child===childId)return this.task(id);
    return undefined;
  }
  // Merge in-process bindings exactly as the old links() scan did: database
  // rows first, then hints whose childId is not yet represented.
  private mergeLinkHints(rows:Task[]):Map<string,Task>{
    if(this.bindingHints.size){
      const known=new Set(rows.map(row=>row.childId));
      for(const [id,childId] of this.bindingHints){
        if(known.has(childId))continue;
        const task=this.task(id);
        if(task){rows.push(task);known.add(childId);}
      }
    }
    return new Map(rows.map(row=>[row.childId!,row]));
  }
  // Relation index snapshot from the Rust reader in one async batch. The
  // file-backed production path never runs the old full-table Node scan;
  // :memory: keeps the local synchronous connection because the native
  // reader cannot see it.
  async warmLinks():Promise<void>{
    if(this.closed||!this.hasDatabase||this.linksUnavailable||this.linksCache)return;
    if(this.linksWarm&&this.linksWarm.generation===this.linksGeneration){await this.linksWarm.promise;return;}
    const generation=this.linksGeneration;
    const promise=this.loadLinks(generation);
    this.linksWarm={generation,promise};
    try{await promise;}finally{if(this.linksWarm?.promise===promise)this.linksWarm=undefined;}
  }
  private async loadLinks(generation:number):Promise<void>{
    if(this.file===':memory:'){
      try{this.links();}catch{this.linksUnavailable=true;}
      return;
    }
    let rows:unknown;
    try{rows=await rustRead<Record<string,unknown>[]>('task_index',{file:this.file,scope:'links'});}
    catch{return;}
    if(!Array.isArray(rows)||this.closed||this.linksUnavailable||generation!==this.linksGeneration)return;
    const tasks:Task[]=[];
    for(const row of rows){
      if(!row||typeof row!=='object'||typeof (row as Partial<Task>).childId!=='string')continue;
      tasks.push(row as Task);
    }
    const map=this.mergeLinkHints(tasks);
    if(this.closed||this.linksUnavailable||generation!==this.linksGeneration)return;
    this.linksCache=map;
  }
  private kickLinksWarm(){
    if(this.closed||!this.hasDatabase||this.linksUnavailable||this.linksCache||this.file===':memory:')return;
    if(this.linksWarm&&this.linksWarm.generation===this.linksGeneration)return;
    void this.warmLinks().catch(()=>{});
  }
  async descendantsAsync(parentId:string):Promise<Task[]>{
    if(!this.hasDatabase||this.linksUnavailable)return [];
    if(!this.linksCache&&this.file!==':memory:')await this.warmLinks();
    return this.descendants(parentId);
  }
  private links():Map<string,Task>{
    if(!this.hasDatabase)return new Map();
    if(this.linksCache)return this.linksCache;
    if(this.file===':memory:'){
      const rows=this.database().prepare('SELECT * FROM tasks WHERE childId IS NOT NULL ORDER BY rowid').all() as unknown as Task[];
      const map=this.mergeLinkHints(rows);
      this.linksCache=map;
      return map;
    }
    // File-backed snapshots are loaded by warmLinks() from Rust.
    return new Map();
  }
  // Point lookups back the cold-cache revision view. They keep the exact
  // childId privacy check without ever deciding from an unloaded index.
  private coldLinksRevision():Map<string,Task>{
    if(!this.linksColdView){
      this.linksColdView=new LazyLinksView(childId=>{
        if(!this.hasDatabase||this.linksUnavailable)return undefined;
        try{return this.taskForChild(childId);}catch{this.linksUnavailable=true;return undefined;}
      });
    }
    return this.linksColdView;
  }
  sidebarLinksRevision():ReadonlyMap<string,Task>|undefined{
    if(!this.hasDatabase||this.linksUnavailable)return undefined;
    try{
      if(this.linksCache)return this.linksCache;
      if(this.file===':memory:')return this.links();
      this.kickLinksWarm();
      return this.coldLinksRevision();
    }catch{this.linksUnavailable=true;return undefined;}
  }
  linked(childId:string){
    if(!this.hasDatabase||this.linksUnavailable)return undefined;
    try{const task=this.linksCache?this.linksCache.get(childId):this.taskForChild(childId);return task?this.withDisplayName(task):undefined;}catch{this.linksUnavailable=true;return undefined;}
  }
  linkedTaskById(id:string){
    if(!this.hasDatabase||this.linksUnavailable)return;
    const task=this.task(id);
    return task?.childId?task:undefined;
  }
  // Children-per-parent index over a loaded links Map, keyed by that Map's
  // identity: every cache invalidation drops it together with the map.
  private linksByParent(links:Map<string,Task>){
    if(this.linksChildrenCache?.source!==links){
      const byParent=new Map<string,{idx:number;row:Task}[]>();
      let idx=0;
      for(const row of links.values()){
        if(row.childId){const entry={idx,row},list=byParent.get(row.parentId);if(list)list.push(entry);else byParent.set(row.parentId,[entry]);}
        idx++;
      }
      this.linksChildrenCache={source:links,byParent};
    }
    return this.linksChildrenCache.byParent;
  }
  // Sync cold-cache fallback for descendants: indexed by parentId and ordered
  // by rowid, with synthetic keys for hint-only rows after all DB rows so
  // ordering matches the full links scan without scanning the table.
  private linkRowsByParent(parentId:string){
    const rows=this.database().prepare('SELECT rowid AS _linksOrder, * FROM tasks WHERE parentId=? AND childId IS NOT NULL ORDER BY rowid').all(parentId) as unknown as (Task&{_linksOrder:number})[];
    const out=rows.map(({_linksOrder,...row})=>({key:Number(_linksOrder),row:row as Task}));
    if(this.bindingHints.size){
      const seen=new Set(out.map(entry=>entry.row.childId));
      this.taskByChildId??=this.database().prepare('SELECT * FROM tasks WHERE childId=?');
      const max=(this.database().prepare('SELECT COALESCE(MAX(rowid),0) AS value FROM tasks').get() as {value:number}).value;
      let offset=0;
      for(const [id,childId] of this.bindingHints){
        offset++;
        if(!childId||seen.has(childId))continue;
        // The original links() map keyed every DB row first; a hint whose
        // childId already belongs to any stored row never got appended.
        if(this.taskByChildId.get(childId))continue;
        const task=this.task(id);
        if(task&&task.parentId===parentId&&task.childId===childId){out.push({key:Number(max)+offset,row:task});seen.add(childId);}
      }
    }
    return out;
  }
  private descendantsFrom(entriesFor:(key:string)=>{key:number;row:Task}[],parentId:string):Task[]{
    // Same order as the former repeated full scans: a row emits in pass p at
    // its scan position, and a child shares its parent's pass only when it
    // sits after the parent row in that scan (otherwise it waits for the
    // next pass). Bucketing by pass and ordering each bucket by position
    // reproduces that sequence. Child ids are unique here because links are
    // keyed by them.
    const seen=new Set([parentId]),buckets=new Map<number,{key:number;row:Task}[]>(),queue:{entry:{key:number;row:Task};pass:number}[]=[];
    const enqueueKids=(key:string,pass:number,parentKey:number)=>{
      for(const entry of entriesFor(key)){
        const childId=entry.row.childId;
        if(!childId||seen.has(childId))continue;
        seen.add(childId);
        const childPass=pass+(entry.key<=parentKey?1:0);
        let bucket=buckets.get(childPass);
        if(!bucket){bucket=[];buckets.set(childPass,bucket);}
        bucket.push(entry);queue.push({entry,pass:childPass});
      }
    };
    enqueueKids(parentId,1,-1);
    for(let q=0;q<queue.length;q++)enqueueKids(queue[q].entry.row.childId!,queue[q].pass,queue[q].entry.key);
    const children:Task[]=[];
    for(const pass of [...buckets.keys()].sort((a,b)=>a-b)){
      const bucket=buckets.get(pass)!;
      if(bucket.length>1)bucket.sort((a,b)=>a.key-b.key);
      for(const entry of bucket)children.push(entry.row);
    }
    return children;
  }
  descendants(parentId:string){
    if(!this.hasDatabase||this.linksUnavailable)return [];
    try{
      const links=this.linksCache??(this.file===':memory:'?this.links():undefined);
      if(links){
        const byParent=this.linksByParent(links);
        return this.descendantsFrom(pid=>(byParent.get(pid)??[]).map(entry=>({key:entry.idx,row:entry.row})),parentId);
      }
      this.kickLinksWarm();
      return this.descendantsFrom(pid=>this.linkRowsByParent(pid),parentId);
    }catch{this.linksUnavailable=true;return [];}
  }
  async retentionCandidates(cutoff:string){
    if(!this.hasDatabase||this.closed)return [];
    this.database();
    const {rows}=await this.mailWriter.mailbox<{rows:{id:string;roundId:string;childId:string;parentId:string}[]}>({op:'retention',action:'inventory',cutoff});
    return rows;
  }
  async retireTask(task:{id:string;roundId:string;childId:string;parentId:string},cutoff:string,days:number,stateFile:string){
    if(this.closed)return false;
    const {ok}=await this.mailWriter.mailbox<{ok:boolean}>({
      op:'retention',action:'delegate',taskId:task.id,roundId:task.roundId,childId:task.childId,parentId:task.parentId,
      cutoff,cutoffMs:Date.parse(cutoff),days,stateFile,
    });
    if(ok)this.linksCache=undefined;
    return ok;
  }
  private readonly emptyProgressParents=new Set<string>();
  private taskById?:StatementSync;
  private roundById?:StatementSync;
  private task(id:string){
    this.taskById??=this.database().prepare('SELECT * FROM tasks WHERE id=?');
    const task=this.taskById.get(id) as Task|undefined;
    if(task&&!task.childId){
      const hint=this.bindingHints.get(id);
      if(hint)return {...task,childId:hint};
    }
    return task;
  }
  private dispatchCommandText(raw:unknown):string{
    if(typeof raw!=='string'||!raw)return '';
    try{const parsed=JSON.parse(raw) as {text?:unknown};return typeof parsed?.text==='string'?parsed.text:'';}catch{return raw;}
  }
  private derivedNameForTask(task:Pick<Task,'id'>):string|null{
    const cached=this.derivedNameCache.get(task.id);
    if(cached!==undefined)return cached;
    if(!this.hasDatabase||this.closed)return null;
    try{
      const row=this.database().prepare('SELECT dispatchCommand FROM rounds WHERE taskId=? ORDER BY rowid ASC LIMIT 1').get(task.id) as {dispatchCommand:string|null}|undefined;
      if(!row)return null;
      return this.cacheDerivedName(task.id,row.dispatchCommand);
    }catch{return null;}
  }
  private cacheDerivedName(taskId:string,command:unknown){
    return this.rememberDerivedName(taskId,deriveTaskName(this.dispatchCommandText(command))||null);
  }
  private rememberDerivedName(taskId:string,derived:string|null){
    if(this.derivedNameCache.size>=5000)this.derivedNameCache.delete(this.derivedNameCache.keys().next().value!);
    this.derivedNameCache.set(taskId,derived);
    return derived;
  }
  // Effective display name: explicit stored label / preset name first
  // (cleaned of any wrapped boilerplate), then the name derived from the
  // first round's original task text. Projection only — this never writes
  // to the task row, so historical rows and their prompt text stay intact.
  effectiveTaskName(task:Pick<Task,'id'|'name'>|undefined):string|null{
    if(!task)return null;
    return cleanTaskDisplayName(task.name)||this.derivedNameForTask(task);
  }
  withDisplayName(task:Task):Task{
    const name=this.effectiveTaskName(task);
    return name===task.name?task:{...task,name};
  }
  private nameThread(childId:string,name:string){
    try{const result=this.port.nameThread?.(childId,name);if(result&&typeof (result as Promise<void>).catch==='function')void (result as Promise<void>).catch(()=>{});}catch{/* title sync is best-effort display wiring */}
  }
  private round(id:string){
    this.roundById??=this.database().prepare('SELECT * FROM rounds WHERE id=?');
    return this.roundById.get(id) as Round|undefined;
  }
  private storedPolicy(task:Pick<Task,'taskPolicy'|'writablePaths'|'accessMode'>):SubagentPolicy{
    if(task.taskPolicy){try{return JSON.parse(task.taskPolicy) as SubagentPolicy;}catch{throw Error('子任务权限记录损坏，已停止派发');}}
    // Legacy tasks always used ask. Preserve their restrictions on resume.
    const paths=task.writablePaths?JSON.parse(task.writablePaths) as string[]:null;
    return {...unknownParentPolicy('legacy-task'),readOnly:task.accessMode==='read',writablePaths:task.accessMode==='read'?[]:paths?.length?paths:null};
  }
  private async effectivePolicy(parentId:string,project:string,request:{accessMode?:CrossHarnessAccessMode;writablePaths?:string[];approval?:SubagentPolicy['approval']},previous?:Task){
    let parent=await this.port.policy?.(parentId,project)??defaultDelegationPolicy();
    if(this.port.seatPolicy){
      const seatPolicy=await Promise.resolve(this.port.seatPolicy(parentId,project)).catch(()=>undefined);
      if(seatPolicy)parent=intersectSubagentPolicies(parent,seatPolicy);
    }
    for(const ancestor of this.ancestorChain(parentId))parent=intersectSubagentPolicies(parent,this.storedPolicy(ancestor));
    if(previous)parent=intersectSubagentPolicies(parent,this.storedPolicy(previous));
    return narrowSubagentPolicy(parent,project,{readOnly:request.accessMode===undefined?undefined:request.accessMode==='read',writablePaths:request.writablePaths,approval:request.approval});
  }
  private async inspectionRows(id:string,roundId?:string){
    if(this.file===':memory:'){
      const task=this.task(id);if(!task)throw Error('子任务不存在');
      const rounds=this.database().prepare('SELECT id,createdAt,accessMode FROM rounds WHERE taskId=? ORDER BY rowid').all(id) as RoundHeader[];
      const selected=roundId?rounds.find(r=>r.id===roundId):rounds.at(-1);
      return {task,rounds,round:selected?this.round(selected.id):undefined};
    }
    const revision=this.listingRevisionNow();
    const row=await this.flight('inspect:'+JSON.stringify([revision,id,roundId]),async()=>{
      const rows=await rustRead<({missing:true}|{task:Task;rounds:RoundHeader[];round?:Round;derivedName?:string|null})[]>('task_index',{file:this.file,scope:'inspect',taskId:id,roundId,needName:!this.derivedNameCache.has(id)});
      if(!rows?.[0])throw Object.assign(Error('读取子任务轮次失败'),{statusCode:503});
      if('missing' in rows[0])throw Error('子任务不存在');
      return rows[0];
    });
    if(this.closed)throw Error('子任务服务已关闭');
    // Inspect can bind a child and reconcile a late native terminal event.
    // Concurrent consumers share the read, never those mutable fields.
    const task={...row.task};
    if(row.derivedName!==undefined)this.rememberDerivedName(id,row.derivedName);
    task.childId??=this.bindingHints.get(id)??null;
    return {task,rounds:row.rounds,round:row.round?{...row.round}:undefined};
  }
  private latestRoundId(id:string){
    this.latestIdByTask??=this.database().prepare('SELECT id FROM rounds WHERE taskId=? ORDER BY rowid DESC LIMIT 1');
    return this.latestIdByTask.get(id)?.id as string|undefined;
  }
  private latestIdByTask?:StatementSync;
  private latestRound(id:string){return this.database().prepare('SELECT * FROM rounds WHERE taskId=? ORDER BY rowid DESC LIMIT 1').get(id) as Round|undefined;}
  matches(taskId:string,event:GatewayEvent){
    this.waitMatch??=this.database().prepare(`SELECT t.childId,r.requestId FROM tasks t JOIN rounds r ON r.rowid=(
      SELECT MAX(rowid) FROM rounds WHERE taskId=t.id) WHERE t.id=?`);
    const row=this.waitMatch.get(taskId);
    return Boolean(row&&(event.requestId===row.requestId||('threadId' in event&&event.threadId&&event.threadId===row.childId)));
  }
  private waitMatch?:StatementSync;
  private readonly bindingHints=new Map<string,string>();
  private readonly bindingWrites=new Map<string,{childId:string;pending:Promise<void>}>();
  private bind(task:TaskBinding,childId:string|undefined):Promise<void>|undefined{
    if(!childId||childId==='unknown')return;
    const known=task.childId??this.bindingHints.get(task.id);
    if(known&&known!==childId)throw Error('子任务会话身份不一致');
    let entry=this.bindingWrites.get(task.id);
    if(entry&&entry.childId!==childId)throw Error('子任务会话身份不一致');
    if(!known){
      this.bindingHints.set(task.id,childId);
      task.childId=childId;
      this.linksCache=undefined;
      const displayName=this.effectiveTaskName(task);if(displayName)this.nameThread(childId,displayName);
      const created:{childId:string;pending:Promise<void>}={childId,pending:Promise.resolve()};
      created.pending=this.dispatchWrite('bindTask',{taskId:task.id,childId}).then(result=>{
        if(result.status==='bound'){
          this.bindingHints.delete(task.id);
          return;
        }
        if(result.status==='conflict')throw Error('子任务会话身份不一致');
        throw Object.assign(Error('写入子任务会话身份失败'),{statusCode:503});
      }).catch(error=>{
        if(this.bindingHints.get(task.id)===childId)this.bindingHints.delete(task.id);
        if(task.childId===childId)task.childId=null;
        this.linksCache=undefined;
        throw error;
      }).finally(()=>{
        if(this.bindingWrites.get(task.id)===created)this.bindingWrites.delete(task.id);
      });
      this.bindingWrites.set(task.id,created);
      entry=created;
    }
    if(task.childId!==childId)task.childId=childId;
    this.resolvePeerBinding(task.id);
    this.port.relate(task.parentId,childId,task.model);
    if(!entry)return;
    return entry.pending.catch(error=>{
      if(task.childId===childId)task.childId=null;
      throw error;
    });
  }
  private resolvePeerBinding(taskId:string){
    const waiting=this.peerBindWaiters.get(taskId);
    if(!waiting)return;
    this.peerBindWaiters.delete(taskId);
    for(const complete of waiting)complete();
  }
  // A child awaiting ask_parent still owns a running turn. It cannot reach
  // the batch barrier until the parent answers. Check only live approvals
  // on recovery ticks, without fetching transcripts or polling the model.
  private async checkParentQuestion(childId:string,seen?:Pick<Round,'approvalQuestionId'|'approvalNoticeAt'>,resolvedId?:string){
    if(!this.hasDatabase||!this.port.notifyParent||!this.port.parentQuestion)return;
    type QRound=Pick<Round,'id'|'taskId'|'batchId'|'notifyParent'|'approvalNoticeAt'|'approvalQuestionId'>&{hasCompletion:boolean;localState:string|null;queueState:string|null};
    type QContext={task:NoticeTask;round:QRound};
    const hintForChild=()=>{
      for(const [id,child] of this.bindingHints)if(child===childId)return id;
      return undefined;
    };
    const local=():QContext|undefined=>{
      const hint=hintForChild();
      const row=this.database().prepare(`SELECT t.id,t.parentId,t.childId,t.model,t.name,
          r.id AS roundId,r.taskId AS roundTaskId,r.batchId,r.notifyParent,r.approvalNoticeAt,r.approvalQuestionId,
          (r.completion IS NOT NULL AND r.completion<>'') AS hasCompletion,r.localState,r.queueState
        FROM tasks t
        JOIN rounds r ON r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)
        WHERE t.hidden=0 AND t.id=COALESCE((SELECT id FROM tasks WHERE childId=?),?)
          AND (t.childId=? OR (t.childId IS NULL AND t.id=?))`).get(childId,hint??null,childId,hint??null) as
          (NoticeTask&QRound&{roundId:string;roundTaskId:string})|undefined;
      if(!row)return undefined;
      return {task:{id:row.id,parentId:row.parentId,childId:row.childId,model:row.model,name:row.name},
        round:{id:row.roundId,taskId:row.roundTaskId,batchId:row.batchId,notifyParent:Number(row.notifyParent??0),approvalNoticeAt:row.approvalNoticeAt,approvalQuestionId:row.approvalQuestionId,hasCompletion:!!row.hasCompletion,localState:row.localState,queueState:row.queueState}};
    };
    try{
      const initialQuestion=this.port.parentQuestion(childId);
      if(!initialQuestion&&!resolvedId||initialQuestion&&seen?.approvalNoticeAt&&seen.approvalQuestionId===initialQuestion.id)return;
      // Legacy readers handle the empty notice list without a failed request.
      const native=this.file===':memory:'?undefined:await rustRead<QContext|{missing:true}|[]>('task_notices',{
        file:this.file,childId,hintTaskId:hintForChild(),notices:[]
      }).catch(()=>undefined);
      if(this.closed||native&&'missing' in native)return;
      const context=!native||Array.isArray(native)?local():native;
      if(!context||context.task.id!==context.round.taskId)return;
      const task=context.task;
      const round=context.round;
      if(!task.childId){
        if(this.bindingHints.get(task.id)!==childId){
          const current=this.database().prepare('SELECT childId FROM tasks WHERE id=? AND hidden=0').get(task.id);
          if(current?.childId!==childId)return;
        }
        task.childId=childId;
      }else if(task.childId!==childId)return;
      if(this.closed||this.latestRoundId(task.id)!==round.id)return;
      let question=this.port.parentQuestion(childId);
      if(!question&&!resolvedId||question&&seen?.approvalNoticeAt&&seen.approvalQuestionId===question.id)return;
      if(round.notifyParent!==1||round.hasCompletion||round.localState||round.queueState)return;
      if(resolvedId&&round.approvalQuestionId===resolvedId){
        await this.clearBlockedNotice(task,round,'approval');
        if(this.closed)return;
        question=this.port.parentQuestion(childId);
        if(!question&&!resolvedId||question&&seen?.approvalNoticeAt&&seen.approvalQuestionId===question.id)return;
      }
      if(!question||question.id===resolvedId||round.approvalNoticeAt&&round.approvalQuestionId===question.id)return;
      const name=cleanTaskDisplayName(task.name)||this.derivedNameCache.get(task.id)||'子代理';
      void this.noteRoundBlocked({...task,name},round,'waiting_approval').catch(()=>{});
    }catch{/* A missed event or a late binding is retried by checkCompletions. */}
  }
  observe(event:GatewayEvent){
    // Restored history is not a live binding or a pending stop signal.
    if(this.closed||event.replayed)return;
    // thread.started publishes a usable address before the host owns a turn.
    // Hold the original send (never a mailbox row) only for this launch.
    if('threadId' in event&&event.threadId){
      const id=event.threadId;
      // A tool event may already be in flight when mail arrives. Only an output
      // from a later, identified turn can consume that turn's snapshot.
      const armed=this.receiptReaders.get(id);
      if(armed!==undefined){
        if(event.type==='turn.started'&&event.turnId){
          const startedAt=event.createdAt??new Date().toISOString();
          if(Date.parse(startedAt)>armed)this.receiptTurns.set(id,{turnId:event.turnId,startedAt});
        }else if(event.type==='turn.completed'){
          if(this.receiptTurns.get(id)?.turnId===event.turnId)this.receiptTurns.delete(id);
        }else if((event.type==='message.delta'&&event.text.trim())||
            (event.type==='tool.started'&&!event.itemId?.startsWith('peer-message:'))){
          const turn=this.receiptTurns.get(id);
          const at=event.createdAt??new Date().toISOString();
          if(turn&&turn.turnId===event.turnId&&Date.parse(at)>=Date.parse(turn.startedAt)){
            this.receiptTurns.delete(id);
            if(armed<Date.parse(turn.startedAt))this.receiptReaders.delete(id);
            void this.mailWriter.mailbox({op:'consumed',childId:id,at,before:turn.startedAt}).catch(()=>{
              if(!this.closed&&this.settings.autoRead&&!this.receiptReaders.has(id))this.receiptReaders.set(id,armed);
            });
          }
        }
      }
      if(event.type==='approval.requested'&&event.approvalType==='question')this.checkParentQuestion(id);
      if(event.type==='approval.resolved')this.checkParentQuestion(id,undefined,event.approvalId);
      if(event.type==='turn.completed'&&this.peerMonitor)this.schedulePeerDrain();
      if(event.type==='thread.started'&&event.requestId&&!event.subagent){
        const previous=this.peerStarts.get(id);
        if(previous?.requestId!==event.requestId){
          previous?.finish(false);
          let resolve!:(started:boolean)=>void;
          const ready=new Promise<boolean>(done=>{resolve=done;});
          const finish=(ok:boolean)=>{
            clearTimeout(timer);
            this.peerStarts.delete(id);
            resolve(ok);
          };
          const timer=setTimeout(()=>finish(false),10_000).unref();
          this.peerStarts.set(id,{requestId:event.requestId,ready,finish});
        }
      }else if(event.type==='turn.started'||event.type==='turn.completed'||event.type==='error'&&!event.willRetry){
        const start=this.peerStarts.get(id);
        if(start&&(!event.requestId||start.requestId===event.requestId))start.finish(event.type==='turn.started');
      }
    }
    if(!this.watchedRequests.size)return;
    if(this.hasDatabase&&event.type==='turn.completed'){
      const task=this.linked(event.threadId);if(task)void this.inspect(task.id).catch(()=>{});
    }
    // Activity bookkeeping is pure memory and runs before the binding path so a
    // live delta does not cost a lookup. Replayed events are history being
    // re-sent to a client, not new model work, and the gateway's own heartbeat
    // or status polls are not conversation events at all.
    this.noteActivity(event);
    if(!this.hasDatabase||!event.requestId||!this.watchedRequests.has(event.requestId)||!('threadId' in event)||!event.threadId||!['thread.started','turn.started','command.accepted'].includes(event.type))return;
    const roundId=this.activeRequestRounds.get(event.requestId);
    const active=roundId?this.activities.get(roundId):undefined;
    // The submitter already owns the guard-checked identity. Recovery and
    // workflow rebinds still resolve the persisted request in one lookup.
    const cached=active?.requestId===event.requestId?active.binding:undefined;
    const task=cached??this.database().prepare(`SELECT t.id,t.parentId,t.childId,t.model,t.name,r.id AS roundId
      FROM rounds r JOIN tasks t ON t.id=r.taskId WHERE r.requestId=?`).get(event.requestId) as (TaskBinding&{roundId:string})|undefined;
    if(!task)return;
    const binding=this.bind(task,event.threadId);
    if(binding)void binding.catch(()=>{});
    if(roundId)this.bindActivityThread(roundId,event.threadId);
    if(event.type==='turn.started'&&this.pendingStops.get(task.roundId)===task.id)void this.resumeStop(task.id,task.roundId).catch(()=>{});
  }
  private activityRound(requestId?:string,liveThreadId?:string){
    // Live deltas mostly carry only threadId; the thread slot is therefore the
    // primary index and the request id only resolves a round before binding.
    const slot=liveThreadId?this.activeThreadRounds.get(liveThreadId):undefined;
    const attached=slot?this.activities.get(slot):undefined;
    if(attached&&!attached.done&&(!requestId||attached.requestId===requestId))return attached;
    if(!requestId)return undefined;
    const byRequest=this.activeRequestRounds.get(requestId);
    const indexed=byRequest?this.activities.get(byRequest):undefined;
    if(!indexed||indexed.done)return undefined;
    if(liveThreadId&&indexed.threadId&&indexed.threadId!==liveThreadId)return undefined;
    return indexed;
  }
  private noteActivity(event:GatewayEvent){
    if(!activityEventTypes.has(event.type)||!('threadId' in event)||!event.threadId||event.threadId==='unknown')return;
    // requestId missing must not widen attribution to "any event on a watched
    // thread": live deltas carry only threadId, so the thread slot is the
    // authority, and an unobserved thread resolves to nothing.
    const activity=this.activityRound(event.requestId,event.threadId);
    if(!activity)return;
    if(!activity.threadId){activity.threadId=event.threadId;this.activeThreadRounds.set(event.threadId,activity.roundId);}
    const turnId='turnId' in event?event.turnId:undefined;
    if(!activity.turnId){
      // Only the round's own submission names its turn. A turn start on the
      // same session without this request id is the user or another caller
      // starting separate work, and must not be adopted as this round's turn.
      if(event.type!=='turn.started'||event.requestId!==activity.requestId||!turnId)return;
      activity.turnId=turnId;
    }
    else if(turnId&&turnId!==activity.turnId)return;
    if(event.type==='turn.completed'){activity.done=true;return;}
    const at=Date.parse(event.createdAt||'');
    // Some live emitters omit createdAt; the arrival time is then the only
    // evidence, which is still this round's activity rather than a guess.
    const observed=Number.isFinite(at)?Math.min(at,Date.now()+60_000):Date.now();
    if(activity.at===undefined||observed>activity.at)activity.at=observed;
    if(modelActivityTypes.has(event.type)&&turnId&&observed<=Date.now())activity.modelAt=Math.max(activity.modelAt??0,observed);
    // Progress is a separate clock: only real output/tool/file progress moves
    // it, so repeated status/wait reads cannot refresh a task's progress time.
    if(progressEventTypes.has(event.type)&&(activity.progressAt===undefined||observed>activity.progressAt)){
      activity.progressAt=observed;
      const parentId=activity.parentId??this.linksCache?.get(event.threadId)?.parentId;
      if(parentId){activity.parentId=parentId;this.notifyProgressActivity(parentId);}
    }
  }
  private trackRound(taskId:string,childId:string|null|undefined,round:Pick<Round,'id'|'requestId'>,parentId:string){
    const existing=this.activities.get(round.id);
    if(existing)return;
    for(const [roundId,activity] of this.activities)if(activity.taskId===taskId&&roundId!==round.id)this.forgetRound(roundId);
    const activity:RoundActivity={taskId,roundId:round.id,requestId:round.requestId,parentId,threadId:childId??undefined,done:false};
    this.activities.set(round.id,activity);this.activeRequestRounds.set(round.requestId,round.id);
    if(activity.threadId)this.activeThreadRounds.set(activity.threadId,round.id);
  }
  private bindActivityThread(roundId:string,threadId:string|undefined){
    if(!threadId)return;
    const activity=this.activities.get(roundId);
    if(!activity)return;
    if(activity.threadId&&activity.threadId!==threadId)return;
    if(!activity.threadId){activity.threadId=threadId;this.activeThreadRounds.set(threadId,activity.roundId);}
  }
  private backfillActivity(round:Round,events:GatewayEvent[],turnId:string|undefined,threadId:string|undefined){
    const activity=this.activities.get(round.id);
    if(!activity||activity.done)return;
    this.bindActivityThread(round.id,threadId);
    if(turnId&&!activity.turnId)activity.turnId=turnId;
    if(!activity.turnId)return;
    // Reuse the transcript inspect already read. Only events from the turn that
    // inspect confirmed for this round count; an older round's ids stay out.
    const now=Date.now(),ceiling=now+60_000;
    for(const event of events){
      if(!activityEventTypes.has(event.type)||event.type==='turn.completed')continue;
      if(!('turnId' in event)||event.turnId!==activity.turnId)continue;
      // A folded stream keeps its first fragment in createdAt and its last in updatedAt.
      const at=Date.parse(event.updatedAt||event.createdAt||'');
      if(!Number.isFinite(at))continue;
      const observed=Math.min(at,ceiling);
      if(modelActivityTypes.has(event.type)&&at<=now)activity.modelAt=Math.max(activity.modelAt??0,at);
      if(activity.at===undefined||observed>activity.at)activity.at=observed;
      if(progressEventTypes.has(event.type)&&(activity.progressAt===undefined||observed>activity.progressAt))activity.progressAt=observed;
    }
  }
  private forgetRound(roundId:string){
    const activity=this.activities.get(roundId);
    this.activities.delete(roundId);
    if(activity?.threadId&&this.activeThreadRounds.get(activity.threadId)===roundId)this.activeThreadRounds.delete(activity.threadId);
    if(activity&&this.activeRequestRounds.get(activity.requestId)===roundId)this.activeRequestRounds.delete(activity.requestId);
  }
  // Nesting = a gateway session that is itself a task's child session spawns
  // another task. The chain walks tasks by childId, not by task id.
  private ancestorChain(parentId:string){
    const chain:Task[]=[],seen=new Set<string>();
    for(let current=parentId;chain.length<legacyAncestorLimit;){
      const ancestor=this.taskForChild(current);
      if(!ancestor||seen.has(ancestor.id))break;
      seen.add(ancestor.id);chain.push(ancestor);current=ancestor.parentId;
    }
    return chain;
  }
  // The live ring can prepend older events to a partial disk page.
  // Look for this request's start, not just an early timestamp.
  private async roundEvents(childId:string,round:Pick<Round,'createdAt'|'requestId'>,nextCreatedAt?:string|null):Promise<GatewayEvent[]>{
    const since=(events:GatewayEvent[])=>events.filter(event=>event.createdAt&&event.createdAt>=round.createdAt&&(!nextCreatedAt||event.createdAt<nextCreatedAt));
    if(!nextCreatedAt&&this.port.allowsUnattributedStart?.(childId)===false){
      // The history window is a zero-based prompt offset. An extra prompt
      // here can pull in tens of thousands of rows from a previous round.
      const windowed=await this.port.events(childId,{turns:0});
      const recent=since(windowed);
      // A steer can add another user.message inside a turn. The ring may
      // still know its start even though the disk page lost its first half.
      for(let i=recent.length-1;i>=0;i--){
        const event=recent[i];
        if(event.type==='user.message')break;
        if(event.type==='turn.started'&&event.requestId===round.requestId)return recent;
      }
      if(!windowed.length)return recent;
    }
    return since(await this.port.events(childId));
  }
  async inspect(id:string,options?:{consumeByParentId?:string;roundId?:string;expectedVersion?:string;knownVersion?:string;reusePersistedTerminal?:boolean}){
    if(this.startup)await this.startup;
    const {task:taskRow,rounds,round}=await this.inspectionRows(id,options?.roundId);
    const task=this.withDisplayName(taskRow);
    const latestRound=rounds.at(-1);
    if(!round){
      if(options?.roundId)throw Error('轮次不存在');
      return {...task,state:'unknown',result:'',turnId:undefined,rounds:[]};
    }
    const isLatestRound=latestRound?.id===round.id;
    const roundIndex=isLatestRound?-1:rounds.findIndex(row=>row.id===round.id);
    const nextCreatedAt=roundIndex>=0?rounds[roundIndex+1]?.createdAt:undefined;
    if(isLatestRound&&task.childId)task.reuse={lastRoundAt:round.createdAt};
    // A later Pi turn can use a different provider in the same child session.
    if(!isLatestRound&&round.dispatchCommand){
      const submitted=JSON.parse(round.dispatchCommand) as Submit;
      task.model=submitted.model;
      task.effort=submitted.effort??null;
    }
    // A durably queued round has not been submitted anywhere: no receipt,
    // no child session, no events to read. Its snapshot is the queue fact
    // itself (state 'queued' with reason/position), cancelled likewise.
    if(round.queueState==='queued'||round.queueState==='cancelled'){
      const member=await this.batchMemberRowByRound(round.id);
      return projectQueueListing(task,round,rounds,{
        queueReason:round.queueReason,queuePosition:round.queueState==='queued'?this.liveQueuePosition(round.id):undefined,
        queuedAt:round.queuedAt||round.createdAt,batchId:round.batchId,key:member?.key,
        dependsOn:this.batchMemberDeps(member).map(dep=>dep.key??dep.taskId),afterTaskId:member?.afterTaskId,
      });
    }
    // An explicitly addressed older round is read from its persisted
    // terminal receipt, without touching the latest round's live activity,
    // directory claim or lifecycle. Only that round can be confirmed, and
    // only when expectedVersion (when given) matches its persisted version.
    if(!isLatestRound&&round.completion&&round.resultVersion){
      let persisted:Partial<CrossHarnessCompletion>;
      try{persisted=JSON.parse(round.completion) as Partial<CrossHarnessCompletion>;}catch{persisted={};}
      if(typeof persisted.state==='string'&&persisted.state){
        const pState=persisted.state,pResult=typeof persisted.result==='string'?persisted.result:'',pError=persisted.error||undefined;
        const pVersion=persisted.version||round.resultVersion;
        if(options?.consumeByParentId&&options.consumeByParentId===task.parentId){
          if(options.expectedVersion&&options.expectedVersion!==pVersion)throw Error('轮次结果版本已变化，请重新读取');
          if(!options.knownVersion||options.knownVersion!==completionResultVersion(pState,pResult,pError)){
            await this.markParentConsumed(task,round.id,pVersion);
            if(round.notificationId&&round.notificationId!==completionNotificationId(task.id,round.id,pVersion))this.port.suppressNotification?.(round.notificationId,task.parentId);
          }
        }
        const {peer,remotePeer,parentNotification}=await this.inspectionSummary(id,round.id);
        return {...task,state:pState,result:pResult,turnId:undefined,rounds,error:pError,
          ...(peer?{peer}:{}),...(remotePeer?{remotePeer}:{}),
          ...(parentNotification?{parentNotification}:{})};
      }
    }
    if(options?.reusePersistedTerminal&&!(options.consumeByParentId&&options.consumeByParentId===task.parentId)&&isLatestRound){
      const persisted=projectPersistedListing({task:taskRow,round,rounds,context:this.listingProjectionContext()});
      if(persisted)return persisted;
    }
    // Only the current round may contribute activity; a later round replaces it.
    if(isLatestRound)this.trackRound(task.id,task.childId,round,task.parentId);
    const dispatchPending=this.dispatching.has(round.requestId);
    const receipt=await this.port.receipt(round.requestId);
    const observedThread=(!task.childId||!receipt?.threadId)?this.port.requestThread(round.requestId):undefined;
    // Queue time is not a missing host receipt. A second gateway may see
    // the committed claim before the admitting process reaches submit().
    const createdAt=round.admittedAt??Date.parse(round.createdAt);
    const receiptUpdatedAt=Date.parse(receipt?.updatedAt||'');
    const workflow=!!task.workflowRunId||task.parentId.startsWith('workflow-run:');
    const parentRetired=!workflow&&this.port.parentRetired?.(task.parentId)===true;
    const candidateTarget=receipt?.threadId||observedThread;
    const candidateChild=task.childId||(candidateTarget&&candidateTarget!=='unknown'?candidateTarget:'');
    const planInspect=(overrides?:{hasBindingError?:boolean;hasLocalError?:boolean;localState?:string|null})=>{
      const orphanChild=task.childId||candidateChild;
      return this.huddle.lifecycle({kind:'inspectPlan',nowMs:Date.now(),timeoutMs:orphanedSubmissionTimeoutMs,
        dispatching:dispatchPending,hasLocalError:overrides?.hasLocalError??!!round.localError,
        localState:overrides?.localState===undefined?(round.localState||null):overrides.localState,
        hasReceipt:!!receipt,receiptState:receipt?.state||null,
        receiptUpdatedAtMs:Number.isFinite(receiptUpdatedAt)?receiptUpdatedAt:null,
        createdAtMs:Number.isFinite(createdAt)?createdAt:null,
        childId:task.childId??null,receiptThreadId:receipt?.threadId??null,observedThread:observedThread??null,
        hasBindingError:overrides?.hasBindingError??false,parentRetired,workflow,hasCompletion:!!round.completion,
        sessionRunning:parentRetired&&!workflow&&orphanChild?this.port.running(orphanChild):false});
    };
    let plan=await planInspect();
    // A failed attempt can be visible while the same round is still retrying.
    // Only the dispatch owner may settle that failure and release the claim.
    if(plan.dispatchStarting)return {...task,state:'starting',result:'',turnId:undefined,rounds};
    let bindingError:string|undefined;
    if(plan.bindingConflict)bindingError='子任务会话身份不一致';
    else try{await this.bind(task,receipt?.threadId||observedThread);}catch(error){bindingError=String(error instanceof Error?error.message:error);}
    if(bindingError&&!plan.bindingConflict)plan=await planInspect({hasBindingError:true});
    if(isLatestRound)this.bindActivityThread(round.id,task.childId??undefined);
    if(plan.failNoChild){
      round.localError=plan.localError||'';
      round.localState=plan.localState||'failed';
      await this.dispatchWrite('inspectFailNoChild',{taskId:task.id,roundId:round.id,requestId:round.requestId,localError:round.localError});
    }
    let state='unknown',result='',turnId:string|undefined,turnError:string|undefined;
    let recoveredInterruptionAt:string|undefined;
    let failedTurnAt=0;
    let completedEvents:GatewayEvent[]=[];
    const native=!bindingError&&task.execution==='native-schedule'&&!this.port.running(task.childId||'')?await this.port.nativeState?.(task,round):undefined;
    const hadLocalError=!!round.localError;
    if(round.localError&&task.childId){
      // A recovered round is not final until the native stream confirms it: if
      // the terminal event for this turn has since arrived, clear the recovery
      // verdict and report from the authoritative lifecycle instead.
      const childId=task.childId;
      const events=await this.roundEvents(childId,round,nextCreatedAt);
      const start=events.find((event):event is Extract<GatewayEvent,{type:'turn.started'}>=>event.type==='turn.started'&&(event.requestId===round.requestId||this.port.allowsUnattributedStart(childId)&&!event.requestId));
      const startTurnId=start?.turnId;
      const completed=startTurnId&&events.find((event):event is Extract<GatewayEvent,{type:'turn.completed'}>=>(event.type==='turn.started'||event.type==='turn.completed')&&event.type==='turn.completed'&&event.turnId===startTurnId);
      if(completed){
        await this.dispatchWrite('inspectClearRecovery',{taskId:task.id,roundId:round.id,requestId:round.requestId,previousError:round.localError,previousState:round.localState});
        round.localError=null;round.localState=null;
      }
    }
    if(hadLocalError&&!round.localError)plan=await planInspect({hasLocalError:false,localState:null,hasBindingError:!!bindingError});
    const observeRound=plan.observe===true;
    const lifecycleState=plan.state;
    if(native){state=native.state;result=native.result;}
    else if(observeRound&&task.childId){
      const events=await this.roundEvents(task.childId,round,nextCreatedAt);
      const observed=await this.huddle.observe(events,round.requestId,this.port.allowsUnattributedStart(task.childId),isLatestRound,this.port.running(task.childId));
      ({state,turnId,result,turnError}=observed);
      if(state==='failed'&&(isEcnuMax(task.model)||task.model===deepseekModel||task.model===museModel)){
        for(const event of events){
          if(event.type==='turn.completed'&&event.status==='failed'&&event.turnId===turnId)
            failedTurnAt=Date.parse(event.createdAt||'');
        }
      }
      if(state==='completed')completedEvents=events;
      this.backfillActivity(round,events,turnId,task.childId);
      // An accepted turn whose session left the running set will never receive
      // its native terminal event. Confirm with the harness connection and the
      // idle session before recovering; an offline or uncheckable host keeps
      // the conservative running/unknown verdict and the directory claim.
      // Activity/connected are queried once, only when a missing-terminal or
      // stale-with-child recovery could apply; lifecycle applies both
      // recoveries in the original order and names any verdict to persist.
      const sessionRunning=this.port.running(task.childId);
      const postObserveCandidate=!sessionRunning&&(state==='running'||state==='unknown')
        &&((!!turnId&&!!observed.open&&!this.dispatching.has(round.requestId))||((plan.stalePending||plan.staleMissing)&&!!task.childId));
      if(postObserveCandidate){
        const checkedAt=new Date().toISOString();
        const activity=await this.port.activity?.(task.childId);
        const connected=activity===undefined?this.port.connected?.(task.childId):undefined;
        const verdict=await this.huddle.lifecycle({kind:'postObserve',observedState:state,open:!!observed.open,hasTurnId:!!turnId,hasChild:!!task.childId,sessionRunning,dispatching:this.dispatching.has(round.requestId),stalePending:plan.stalePending,staleMissing:plan.staleMissing,activity:activity??null,connected:connected??null});
        if(verdict.state)state=verdict.state;
        if(verdict.localError){
          if(state==='interrupted'&&(activity==='idle'||connected===true))recoveredInterruptionAt=checkedAt;
          round.localError=verdict.localError;
          round.localState=verdict.localState||'interrupted';
          await this.dispatchWrite('inspectLocalState',{taskId:task.id,roundId:round.id,requestId:round.requestId,localError:round.localError,localState:round.localState});
        }
      }
    }else{
      state=lifecycleState||'unknown';
    }
    if(plan.orphanEligible===true&&!native&&!['completed','failed','interrupted'].includes(state)){
      // Confirmed retired/deleted parent, non-workflow round, no running
      // child and no in-flight dispatch: an unconfirmed turn cannot produce
      // another event, so reclaim it as an orphaned interruption.
      state=plan.orphanState||'interrupted';
      round.localError=plan.orphanError||'';
      round.localState=plan.orphanLocalState||'interrupted';
      await this.dispatchWrite('inspectLocalState',{taskId:task.id,roundId:round.id,requestId:round.requestId,localError:round.localError,localState:round.localState});
    }
    // A running session holding native approval requests is observable as
    // waiting_approval; it is still running, still owns its directory claim.
    // pendingApprovals is queried once here, only for a running bound
    // session (as before); lifecycle decides block vs clear, and only the
    // blocked/clear outcomes pay for that call.
    const pendingApprovals=state==='running'&&task.childId?(this.port.pendingApprovals?.(task.childId)??0):null;
    const approvalBlockedCandidate=state==='running'&&!!task.childId&&pendingApprovals!==null&&pendingApprovals>0;
    if(approvalBlockedCandidate||(!approvalBlockedCandidate&&round.approvalNoticeAt)){
      const verdict=await this.huddle.lifecycle({kind:'approval',state,hasChild:!!task.childId,pendingApprovals,hasApprovalNotice:!!round.approvalNoticeAt});
      if(verdict.state)state=verdict.state;
      if(verdict.blocked)await this.noteRoundBlocked(task,round,state);
      else if(verdict.clearApproval)await this.clearBlockedNotice(task,round,'approval');
    }
    // Write lease conflicts surface the same way: one urgent notice per
    // queued episode (claimed here, at batchStart and at promotion), and
    // the stamp clears as soon as the round leaves the lease queue.
    if(round.queueState==='queued'&&typeof round.queueReason==='string'&&round.queueReason.startsWith('写租约冲突'))await this.notifyRoundBlocked(task,round,'lease',round.queueReason);
    else if(round.leaseNoticeAt)await this.clearBlockedNotice(task,round,'lease');
    // Terminal states release only this task's own claims, never other tasks'.
    const error=native?native.error:round.localError||bindingError||receipt?.error||turnError;
    if(task.reuse){
      const activity=this.activities.get(round.id);
      const modelAt=activity?.turnId===turnId&&turnId?activity?.modelAt:undefined;
      const lastModelAt=modelAt?new Date(modelAt).toISOString():this.persistedCompletion(round)?.lastModelAt;
      if(lastModelAt)task.reuse.lastModelAt=lastModelAt;
    }
    if(['completed','failed','interrupted'].includes(state)){
      let tokens:number|null|undefined;
      if(round.dispatchReason&&round.dispatchOutcome!==state&&task.childId&&isLatestRound){
        try{tokens=this.port.childTokens?.(task.childId);}catch{/* Missing usage must not block delivery. */}
      }
      let outcome=await rustTerminal({file:this.file,kind:'terminal',withdraw:!!this.port.suppressNotification,taskId:id,roundId:round.id,requestId:round.requestId,
        parentId:task.parentId,childId:task.childId,model:task.model,localState:round.localState,observedVersion:round.resultVersion,
        state,result,lastModelAt:task.reuse?.lastModelAt,error:error||undefined,urgency:parentCompletionUrgency(state,error),accepted:receipt?.state==='accepted',
        usage:isLatestRound&&task.childId&&!round.resultVersion?this.inputUsage(task.childId):undefined,
        tokens:typeof tokens==='number'&&Number.isSafeInteger(tokens)&&tokens>=0?tokens:null,callbacks:!!this.port.notifyParent,
        consumeByParentId:options?.consumeByParentId,expectedVersion:options?.expectedVersion,knownVersion:options?.knownVersion,now:new Date().toISOString()});
      if(this.closed)throw Error('子任务服务已关闭');
      // If the pipe closed after COMMIT, confirm the exact durable receipt
      // before doing any callbacks. Never retry the write or infer success
      // from the absence of a claim alone.
      if(!outcome){
        const version=completionResultVersion(state,result,error);
        const notificationId=completionNotificationId(id,round.id,version);
        const saved=this.database().prepare(`SELECT parentConsumedVersion,parentStopAt,
          rowid=(SELECT max(rowid) FROM rounds WHERE taskId=r.taskId) AS currentRound,
          EXISTS(SELECT 1 FROM directory_claims WHERE taskId=r.taskId) AS held
          FROM rounds r WHERE id=? AND taskId=? AND requestId=? AND resultVersion=? AND notificationId=? AND completion IS NOT NULL`)
          .get(round.id,id,round.requestId,version,notificationId);
        const consumed=saved?.parentConsumedVersion===version;
        const requested=options?.consumeByParentId===task.parentId&&(options.knownVersion!==version||!!options.expectedVersion&&options.expectedVersion!==version)||state==='interrupted'&&saved?.parentStopAt;
        if(saved&&(!saved.currentRound||!saved.held)&&(!requested||consumed&&(!options?.expectedVersion||options.expectedVersion===version))){
          outcome={status:'committed',id:notificationId,version,latest:!!saved.currentRound,released:!!saved.currentRound,
            changed:round.resultVersion!==version,consumed,coalesced:consumed&&!!round.wakePendingAt,persisted:true,
            previousId:round.notificationId!==notificationId?round.notificationId:null};
        }
      }
      if(outcome?.status==='changed')throw Error('轮次结果版本已变化，请重新读取');
      if(outcome?.status!=='committed')throw Object.assign(Error('子任务结束状态写入未确认'),{statusCode:503});
      const {version}=outcome;
      // A follow-up may have acquired the same task's lease while the
      // writer reply was in flight. Never release it by task id alone.
      const latest=outcome.latest&&this.database().prepare('SELECT r.id,r.requestId,t.hidden FROM rounds r JOIN tasks t ON t.id=r.taskId WHERE r.taskId=? ORDER BY r.rowid DESC LIMIT 1').get(id);
      const current=latest&&latest.id===round.id&&latest.requestId===round.requestId;
      if(current&&recoveredInterruptionAt&&task.childId&&!this.port.running(task.childId)){
        this.port.onRecoveredInterruption?.(task.childId,recoveredInterruptionAt);
      }
      if(current&&outcome.released)this.releaseBatchLeases(id,task.projectPath);
      this.watchedRequests.delete(round.requestId);
      const staleIds:string[]=[];
      if(round.notificationId&&round.notificationId!==outcome.id)staleIds.push(round.notificationId);
      if(round.resultVersion&&round.resultVersion!==version)staleIds.push(completionNotificationId(id,round.id,round.resultVersion));
      if(outcome.previousId)staleIds.push(outcome.previousId);
      const hiddenTask=!!(latest&&latest.hidden);
      const keep=new Set<string>();
      if(current&&!outcome.consumed&&!hiddenTask)keep.add(outcome.id);
      if(current)this.withdrawTaskNotifications(task,keep,staleIds,outcome.withdrawals);
      else this.withdrawRoundNotifications(task,round.id,undefined,staleIds);
      if(outcome.consumed){
        if(outcome.coalesced)this.recordWakeMetric('coalesced',{parentThreadId:task.parentId,batchId:round.batchId,taskId:id},`coalesced:${outcome.id}`);
      }else if(outcome.changed)this.notifyProgress(task.parentId);
      if(state==='failed'&&current&&!bindingError&&error){
        const model=task.model;
        if(generalModelFamily(model)){
          const kind=piFailureKind(error);
          if(kind)await this.recordPiFailure(model,kind,failedTurnAt||receiptUpdatedAt||createdAt,task);
        }
      }
      if(state==='completed'&&!error&&current&&!this.metricTerminalRecorded.has(`terminal:${round.id}:${version}`)){
        const board=this.localContextBoard(task,round);
        if(board){
          await board.remember(task,round,result,version,completedEvents,turnId);
          if(this.closed)throw Error('子任务服务已关闭');
        }
      }
      // A consuming wait and its member outcome commit together, before
      // the barrier or callback lane can observe a deliverable version.
      if(outcome.consumed||!current||outcome.route==='barrier'){
        if(round.batchId&&(!hiddenTask||outcome.consumed||!current))await this.settleBatchBarrier(round.batchId);
      }else if(outcome.persisted&&outcome.route!=='none'&&!hiddenTask){
        await this.notifyCompletion(task,round,state,result,error||undefined,version,[]);
      }
      // P1-3: one terminal record per round+version, duration measured from
      // the round's own creation. Token usage the harness never reported
      // stays zero (unknown), never invented.
      this.recordTerminalMetric(task,round,version);
      // Batch D: this terminal transition freed its claim; atomically
      // promote every queued round that now fits (dispatch itself starts
      // in the background, the claim is already held).
      if(current)await this.promoteQueuedTasks();
    }
    else if(isLatestRound)this.watchedRequests.add(round.requestId);
    // Activity is evidence about one round only. Once that round reaches a
    // terminal state, or a newer round exists, its observation is dropped; a
    // quiet round keeps its last timestamp without changing its lifecycle.
    const activity=this.activityReport(round,state,turnId);
    if(task.reuse&&activity.lastActivityAt)task.reuse.lastActivityAt=activity.lastActivityAt;
    if(['completed','failed','interrupted'].includes(state))this.forgetRound(round.id);
    const {peer,remotePeer,parentNotification}=await this.inspectionSummary(id,this.port.notifyParent?round.id:undefined);
    return {...task,state,result,turnId,rounds,error,...activity,
      ...(peer?{peer}:{}),
      ...(remotePeer?{remotePeer}:{}),
      ...(parentNotification?{parentNotification}:{})};
  }
  private activityReport(round:Round,state:string,turnId:string|undefined):{lastActivityAt?:string;lastProgressAt?:string;lastSeenAt?:string;activityStale?:true}{
    const activity=this.activities.get(round.id);
    if(!activity)return {};
    // Contact (this observation) and progress (real output) are different
    // facts. lastSeenAt moves on every inspect, including pure status/wait
    // polls; lastActivityAt/lastProgressAt only ever describe the round's own
    // claimed turn and never advance just because someone asked.
    activity.seenAt=Date.now();
    const report:{lastActivityAt?:string;lastProgressAt?:string;lastSeenAt?:string;activityStale?:true}={lastSeenAt:new Date(activity.seenAt).toISOString()};
    // Evidence is only reported for the round that is confirmed running right
    // now. waiting_approval (approval pending), starting and unknown rounds
    // keep no activity claim, and the timestamp must belong to the very turn
    // inspect resolved rather than an earlier or replayed turn.
    if(activity.done||state!=='running')return report;
    if(!turnId||!activity.turnId||activity.turnId!==turnId)return report;
    if(activity.at){
      const quiet=Date.now()-activity.at>=activityStaleAfterMs;
      report.lastActivityAt=new Date(activity.at).toISOString();
      if(quiet)report.activityStale=true;
    }
    if(activity.progressAt)report.lastProgressAt=new Date(activity.progressAt).toISOString();
    return report;
  }
  private flight<T>(key:string,run:()=>Promise<T>):Promise<T>{
    const existing=this.readFlights.get(key) as Promise<T>|undefined;
    if(existing)return existing;
    const created=run().finally(()=>{if(this.readFlights.get(key)===created)this.readFlights.delete(key);});
    this.readFlights.set(key,created);
    return created;
  }
  private listingProjectionContext():TaskListingProjectionContext{
    return {displayName:task=>this.withDisplayName(task),
      peerSummary:(taskId,peers)=>this.peerSummary(taskId,peers),
      remotePeerSummary:(taskId,remote)=>this.geminiPeerSummary(taskId,remote),
      isDispatching:requestId=>this.dispatching.has(requestId)};
  }
  private listingRevisionNow(){
    const db=this.database();
    this.listingClock??=db.prepare("SELECT data_version||':'||total_changes() AS revision FROM pragma_data_version");
    const {revision}=this.listingClock.get() as {revision:string};
    if(revision!==this.listingRevision){
      this.emptyProgressParents.clear();
      this.activeSnapshot=undefined;this.poolSnapshot=undefined;this.lastBatch=undefined;this.batchSummaries.clear();this.snapshotListings.clear();this.listingPages.clear();this.listingRevision=revision;
    }
    return revision;
  }
  private async taskIndex(query:TaskListingQuery){
    const revision=this.listingRevisionNow(),key=JSON.stringify(query);
    const cached=this.listingPages.get(key);
    if(cached)return cached;
    return this.flight('index:'+revision+':'+key,async()=>{
      const rows=await readTaskIndex(this.file,query);
      if(!this.closed&&rows.length<=1024&&this.listingPages.size<16&&this.listingRevisionNow()===revision)this.listingPages.set(key,rows);
      return rows;
    });
  }
  private async listingBatch(ids:string[],parentId?:string){
    const revision=this.listingRevisionNow(),now=Date.now();
    const ready=new Map<string,TaskListingItem>(),tasks=new Map<string,Task>();
    const missing:string[]=[];
    for(const id of ids){
      const hit=this.snapshotListings.get(id);
      if(hit&&hit.validUntil>now&&!this.dispatching.has(hit.requestId)&&(!parentId||hit.item.parentId===parentId)){
        ready.set(id,hit.item);
      }else missing.push(id);
    }
    if(!missing.length)return {ready,tasks};
    const rows=await readTaskListing(this.file,missing,parentId,missing.filter(id=>!this.derivedNameCache.has(id)));
    // Updated versions belong to the next read. A slow IPC response must not
    // repopulate a cache invalidated meanwhile by another request or host.
    const stable=this.listingRevisionNow()===revision;
    const context=this.listingProjectionContext();
    for(const row of rows){
      const {task,rounds,latest,derivedName,dispatchCommand}=row;
      if(derivedName!==undefined)this.rememberDerivedName(task.id,derivedName);
      else if(!cleanTaskDisplayName(task.name)&&dispatchCommand!==undefined)this.cacheDerivedName(task.id,dispatchCommand);
      tasks.set(task.id,task);
      const {item,validUntil}=projectNativeListing(row,now,context);
      if(!item)continue;
      ready.set(task.id,item);
      if(stable&&this.snapshotListings.size<1024&&rounds.length<=32&&(latest.completion?.length??0)<=8192){
        this.snapshotListings.set(task.id,{requestId:latest.requestId,item,validUntil});
      }
    }
    return {ready,tasks};
  }
  private async readListings(rows:{id:string}[],options?:{consumeByParentId?:string},parentId?:string){
    const revision=this.listingRevisionNow();
    const results=[];
    let slice=performance.now();
    for(let offset=0;offset<rows.length;offset+=128){
      if(performance.now()-slice>=6){await yieldToEventLoop();slice=performance.now();}
      const page=rows.slice(offset,offset+128);
      const batch=options?.consumeByParentId?undefined:await this.listingBatch(page.map(row=>row.id),parentId);
      const ready=batch?.ready,tasks=batch?.tasks;
      if(ready?.size===page.length){
        for(const row of page)results.push(ready.get(row.id)!);
        continue;
      }
      // Preserve display order and cap actual live inspections at four.
      for(let i=0;i<page.length;i+=4){
        const group=await Promise.all(page.slice(i,i+4).map(async ({id})=>{
          const cached=ready?.get(id);
          if(cached)return cached;
          try{return await this.inspect(id,{...options,reusePersistedTerminal:true});}
          catch(error){
            let task=tasks?.get(id);
            if(!task&&this.file===':memory:')task=this.task(id);
            else if(!task){
              const [row]=await readTaskListing(this.file,[id],parentId,this.derivedNameCache.has(id)?[]:[id]);
              if(row){
                if(row.derivedName!==undefined)this.rememberDerivedName(id,row.derivedName);
                else if(!cleanTaskDisplayName(row.task.name)){
                  if(row.dispatchCommand!==undefined)this.cacheDerivedName(id,row.dispatchCommand);
                  else this.rememberDerivedName(id,null);
                }
                task=row.task;
              }
            }
            if(!task||task.hidden||(parentId!==undefined&&task.parentId!==parentId))return undefined;
            return {...this.withDisplayName(task),state:'unknown',result:'',turnId:undefined,rounds:[],error:`无法读取子任务状态：${String(error instanceof Error?error.message:error).slice(0,400)}`};
          }
        }));
        for(const item of group)if(item&&!item.hidden&&(parentId===undefined||item.parentId===parentId))results.push(item);
      }
    }
    if(results.length&&revision!==this.listingRevisionNow()){
      const visible=new Map(await readTaskIndex(this.file,{scope:'visible',ids:results.map(item=>item.id)}));
      return results.filter(item=>visible.get(item.id)===item.parentId);
    }
    return results;
  }
  async list(parentId:string,options?:{consumeByParentId?:string}){
    return this.flight(JSON.stringify(['list',parentId,options?.consumeByParentId]),async()=>{
      const rows=await this.taskIndex({scope:'parent',parentId});
      return this.readListings(rows,options,parentId);
    });
  }
  async listPage(parentId:string,limit:number,cursor?:string){
    return this.flight(JSON.stringify(['listPage',parentId,limit,cursor]),async()=>{
      // Anchor by task ID, even if it was hidden after the previous page.
      // New dispatches must not move the boundary of an open history list.
      const rows=await this.taskIndex({scope:'parent',parentId,cursor,limit:limit+1});
      const nextCursor=rows.length>limit?rows[limit-1].id:undefined;
      return {rows:await this.readListings(rows.slice(0,limit),undefined,parentId),nextCursor};
    });
  }
  async overview(limit=50){
    if(!this.hasDatabase)return [];
    return this.flight(`overview:${limit}`,async()=>{
      const rows=await this.taskIndex({scope:'overview',limit});
      return this.readListings(rows);
    });
  }
  /**
   * Local-admin management list of tasks delegated through the remote Gemini
   * MCP listener. A durable remote task is identified by its row alone: the
   * parent id is gateway-generated as geminiRemoteParentPrefix + the sha256
   * hex digest of the OAuth/workspace grant, so only that exact 64-hex shape
   * counts -- a forged look-alike prefix or an ordinary local task never
   * matches. The page is selected in SQL by parent range (served by
   * tasks_parent), newest first, and only that page is inspected for its
   * live status, four at a time like overview(); the whole table is never
   * loaded or inspected. sessionId is the row's real childId, never the
   * task id, and title is the bounded summary stored as the task name.
   */
  async remoteMcpTasks(options:{limit?:number;cursor?:string}={}):Promise<RemoteMcpTaskPage>{
    const limit=options.limit===undefined?20:Math.trunc(options.limit);
    if(!Number.isFinite(limit)||limit<1||limit>100)throw Error('limit 无效');
    let cursor:{createdAt:string;id:string}|undefined;
    if(options.cursor){
      try{
        const parsed=JSON.parse(Buffer.from(options.cursor,'base64url').toString('utf8')) as {c?:unknown;i?:unknown};
        if(typeof parsed?.c!=='string'||typeof parsed?.i!=='string'||!parsed.c||!parsed.i||parsed.c.length>64||parsed.i.length>160||!Number.isFinite(Date.parse(parsed.c)))throw Error('bad cursor');
        cursor={createdAt:parsed.c,id:parsed.i};
      }catch{throw Error('cursor 无效');}
    }
    if(!this.hasDatabase)return {tasks:[],hasMore:false};
    const revision=this.listingRevisionNow();
    const prefix=geminiRemoteParentPrefix;
    const rows=await readTaskIndex(this.file,{scope:'remote',prefix,cursor,limit:limit+1});
    const exact=new RegExp('^'+prefix+'[0-9a-f]{64}$');
    const matched=rows.filter(row=>exact.test(row.parentId));
    const hasMore=matched.length>limit;
    const page=matched.slice(0,limit);
    const tasks:RemoteMcpTaskSummary[]=[];
    const terminal=page.length?(await this.listingBatch(page.map(row=>row.id))).ready:undefined;
    for(let i=0;i<page.length;i+=4){
      tasks.push(...await Promise.all(page.slice(i,i+4).map(async row=>{
        let status='unknown',name=row.name,childId=row.childId,updatedAt=row.roundCreatedAt||row.createdAt;
        try{
          const snapshot=terminal?.get(row.id)??await this.inspect(row.id);
          status=snapshot.state;name=snapshot.name??row.name;childId=snapshot.childId??row.childId;
          const stamps=[row.roundCreatedAt,snapshot.createdAt,...snapshot.rounds.map(round=>round.createdAt),('lastProgressAt' in snapshot?snapshot.lastProgressAt:undefined),('lastActivityAt' in snapshot?snapshot.lastActivityAt:undefined)]
            .filter((value):value is string=>typeof value==='string'&&Number.isFinite(Date.parse(value)));
          if(stamps.length)updatedAt=stamps.reduce((latest,value)=>Date.parse(value)>Date.parse(latest)?value:latest,stamps[0]!);
        }catch{/* a row whose live read fails stays listed as unknown, like overview() */}
        return {
          taskId:row.id,
          ...(childId&&childId!=='unknown'?{sessionId:childId}:{}),
          harness:modelAgent(row.model),
          model:row.model,
          effort:row.effort||'',
          title:boundedTaskTitle(name)||cleanTaskDisplayName(name)||this.derivedNameCache.get(row.id)||'远程委派任务',
          status,
          updatedAt,
        };
      })));
    }
    if(tasks.length&&revision!==this.listingRevisionNow()){
      const visible=new Map(await readTaskIndex(this.file,{scope:'visible',ids:page.map(row=>row.id)}));
      for(let i=tasks.length-1;i>=0;i--)if(visible.get(page[i].id)!==page[i].parentId)tasks.splice(i,1);
    }
    const last=page.at(-1);
    return {tasks,hasMore,...(hasMore&&last?{nextCursor:Buffer.from(JSON.stringify({c:last.createdAt,i:last.id}),'utf8').toString('base64url')}:{})};
  }
  // ---- Batch D: multi-dimensional concurrency pool -----------------------
  // Active = tasks holding a directory claim (submitted and not yet known
  // terminal). Queued rounds hold no claim; admission is evaluated against
  // this set inside the same IMMEDIATE transaction that writes the round,
  // so two racing creates can never both take the last slot.
  // Reuse only the persisted membership. Live harness occupancy is sampled
  // by the caller and the writer rechecks capacity in its own transaction.
  private async readActiveTasks(){
    if(this.closed)throw Error('调度服务已关闭');
    if(this.file===':memory:')return this.activeTaskRefs();
    const revision=this.listingRevisionNow();
    if(this.activeSnapshot?.revision===revision)return this.activeSnapshot.rows;
    return this.flight('active:'+revision,async()=>{
      const rows=await rustRead<(ActiveTaskRef&{taskId:string})[]>('task_index',{file:this.file,scope:'active'});
      if(this.closed)throw Error('调度服务已关闭');
      if(!Array.isArray(rows))throw Object.assign(Error('读取子任务并发占用失败'),{statusCode:503});
      if(this.listingRevisionNow()===revision)this.activeSnapshot={revision,rows};
      return rows;
    });
  }
  hasPendingSubagentsForParent(parentId:string):boolean{
    if(!parentId)return false;
    try{
      const db=this.database();
      if(db.prepare('SELECT 1 FROM directory_claims c JOIN tasks t ON t.id=c.taskId WHERE t.parentId=? LIMIT 1').get(parentId))return true;
      return Boolean(db.prepare(`SELECT 1 FROM rounds r JOIN tasks t ON t.id=r.taskId
        WHERE t.parentId=?
          AND r.completion IS NULL
          AND COALESCE(r.localState,'') NOT IN ('failed','interrupted','cancelled','completed')
          AND COALESCE(r.queueState,'') NOT IN ('cancelled','failed')
        LIMIT 1`).get(parentId));
    }catch{return false;}
  }
  private activeTaskRefs(): (ActiveTaskRef&{taskId:string})[]{
    return this.database().prepare('SELECT t.id AS taskId,t.parentId,t.model,t.childId FROM directory_claims c JOIN tasks t ON t.id=c.taskId').all() as unknown as (ActiveTaskRef&{taskId:string})[];
  }
  private queuedTaskRefs():QueuedTaskRef[]{
    return this.database().prepare(`SELECT r.id AS roundId,r.taskId,t.parentId,t.model,r.queueReason,r.queuedAt
      FROM rounds r JOIN tasks t ON t.id=r.taskId WHERE r.queueState='queued' ORDER BY r.rowid`).all() as unknown as QueuedTaskRef[];
  }
  private liveQueuePosition(roundId:string):number|undefined{
    if(!this.hasDatabase||this.closed)return undefined;
    try{
      const row=this.database().prepare(`SELECT (SELECT COUNT(*) FROM rounds q WHERE q.queueState='queued' AND q.rowid<=r.rowid) AS position
        FROM rounds r WHERE r.id=? AND r.queueState='queued'`).get(roundId) as {position:number}|undefined;
      return row?.position;
    }catch{return undefined;}
  }
  private hasQueued(){
    this.queuePresent??=this.database().prepare("SELECT 1 FROM rounds WHERE queueState='queued' LIMIT 1");
    return !!this.queuePresent.get();
  }
  // Restore a manually-set policy persisted by an earlier
  // updateConcurrencyPolicy() call. Runs once, at first database open
  // (or first policy read/update): explicit constructor fields keep
  // winning per-field, the persisted manual values win over environment
  // and defaults, and a corrupt stored row falls back to the constructor
  // resolution instead of bricking startup.
  private loadPersistedConcurrencyPolicy(){
    if(this.persistedPolicyLoaded||this.closed)return;
    this.persistedPolicyLoaded=true;
    if(!existsSync(this.file))return;
    try{
      const row=this.database().prepare('SELECT payload FROM concurrency_policy WHERE id=1').get() as {payload:string}|undefined;
      if(!row)return;
      const persisted=JSON.parse(row.payload) as ConcurrencyPolicyInput;
      if(!persisted||typeof persisted!=='object'||Array.isArray(persisted))return;
      const explicit=this.policyInput;
      const merged:ConcurrencyPolicyInput={
        ...persisted,
        ...(explicit.globalMax!==undefined?{globalMax:explicit.globalMax}:{}),
        ...(explicit.perParentMax!==undefined?{perParentMax:explicit.perParentMax}:{}),
        ...(explicit.defaultPerHarness!==undefined?{defaultPerHarness:explicit.defaultPerHarness}:{}),
        ...(explicit.maxQueue!==undefined?{maxQueue:explicit.maxQueue}:{}),
        perHarness:{...(persisted.perHarness??{}),...(explicit.perHarness??{})},
        perModel:{...(persisted.perModel??{}),...(explicit.perModel??{})},
        ...(explicit.sharedGroups!==undefined?{sharedGroups:explicit.sharedGroups}:{}),
      };
      this.concurrencyPolicy=normalizeConcurrencyPolicy(merged);
    }catch{/* 一个损坏的持久策略行不能让网关启动失败：保留构造时策略 */}
  }
  private async persistConcurrencyPolicy(policy:ResolvedConcurrencyPolicy):Promise<void>{
    if(this.closed)throw Error('子任务服务已关闭');
    const db=this.database();
    const updatedAt=new Date().toISOString();
    if(this.file===':memory:'){
      db.prepare('INSERT INTO concurrency_policy(id,payload,updatedAt) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updatedAt=excluded.updatedAt')
        .run(JSON.stringify(policy),updatedAt);
      return;
    }
    await this.queueWrite('queueWriteConcurrencyPolicy',{policy,updatedAt});
  }
  // The operator's policy survives host upgrades. Both Rust preselection
  // and the transactional admission check must respect the live host limit.
  private admissionPolicy():ResolvedConcurrencyPolicy{
    const policy=this.concurrencyPolicy,limit=this.port.piMaxSessions?.();
    const pi=limit===undefined?policy.perHarness.pi:Math.min(policy.perHarness.pi??10,limit,10);
    const ceiling=Math.min(ecnuMaxSlots,policy.perModel[ecnuMaxModel]??ecnuMaxSlots);
    return {...policy,perModel:{...policy.perModel,[ecnuMaxModel]:ceiling},
      ...(pi===undefined?{}:{perHarness:{...policy.perHarness,pi}})};
  }
  private ecnuUsed(active:ActiveTaskRef[],running:string[],exclude?:string|null){
    const live=new Set(running);
    if(exclude)live.delete(exclude);
    let used=0;
    for(const task of active)if(isEcnuMax(task.model)){
      used++;
      if(task.childId)live.delete(task.childId);
    }
    return used+live.size;
  }
  private async recordPiFailure(model:string,kind:PiBackoff['kind'],failedAt:number,task:Task){
    if(!Number.isFinite(failedAt)||this.closed)return;
    const ecnuQuota=isEcnuMax(model)&&kind==='quota';
    let occupied=0;
    if(kind==='capacity'){
      const [active,running]=await Promise.all([this.readActiveTasks(),isEcnuMax(model)?this.port.runningEcnu?.():undefined]);
      if(this.closed)return;
      occupied=this.modelOccupancy(model,active.filter(t=>t.taskId!==task.id),running??[],task.childId);
    }
    // Persistence and every guard (mirror and stored monotonicity, the
    // per-kind backoff window, the already-expired check) are decided in
    // Rust; the reply row/state is adopted into the in-memory mirrors that
    // the synchronous hot read path consults.
    const reply=await rustTerminal({file:this.file,kind:'terminal',action:'cooldownWriteRecordFailure',model,failureKind:kind,failedAt,nowMs:Date.now(),occupied,ecnuQuota,
      currentFailedAt:this.piBackoff.get(model)?.failedAt??0,ecnuFailureAt:this.ecnuFailureAt,ecnuRecoveredAt:this.ecnuRecoveredAt}) as unknown as
      {status:string;failedAt?:number;recoveredAt?:number;row?:PiBackoff}|undefined;
    if(!reply||this.closed)return;
    if(ecnuQuota){
      if(typeof reply.failedAt==='number')this.ecnuFailureAt=reply.failedAt;
      if(typeof reply.recoveredAt==='number')this.ecnuRecoveredAt=reply.recoveredAt;
      return;
    }
    if(reply.row)this.piBackoff.set(model,reply.row);
  }
  private modelOccupancy(model:string,active:ActiveTaskRef[],running:string[],exclude?:string|null){
    return isEcnuMax(model)?this.ecnuUsed(active,running,exclude):active.filter(t=>t.model===model).length;
  }
  private currentBackoff(model:string,time:number,active:ActiveTaskRef[],running:string[]){
    const block=this.piBackoff.get(model);
    if(!block||block.untilMs<=time)return;
    if(block.kind==='capacity'&&this.modelOccupancy(model,active,running)<block.occupied){
      block.untilMs=0;
      // The read stays synchronous on the in-memory mirror. Persisting the
      // clear goes through the ordered terminal lane and is guarded in
      // Rust by failedAt, so it can never clear a newer failure.
      void rustTerminal({file:this.file,kind:'terminal',action:'cooldownWriteClearPiBackoff',model,failedAt:block.failedAt});
      return;
    }
    return block;
  }
  private async ecnuQuotaBlocked(sample?:EcnuSample){
    if(sample?.exhausted)return true;
    if(this.ecnuFailureAt<=this.ecnuRecoveredAt)return false;
    if(!sample||sample.availableAt<=this.ecnuFailureAt)return true;
    if(this.closed)return true;
    // The stored recovery sample stays time-ordered in Rust: recoveredAt
    // only advances to a sample after both the failure and the previous
    // recovery. Unconfirmed writes fail closed (still blocked).
    const reply=await rustTerminal({file:this.file,kind:'terminal',action:'cooldownWriteEcnuRecovered',availableAt:sample.availableAt}) as unknown as
      {status:string;failedAt?:number;recoveredAt?:number}|undefined;
    if(!reply||this.closed)return true;
    if(typeof reply.failedAt==='number')this.ecnuFailureAt=reply.failedAt;
    if(typeof reply.recoveredAt==='number')this.ecnuRecoveredAt=reply.recoveredAt;
    return reply.status!=='recovered';
  }
  // Read the enabled model IDs once per dispatch, before taking the live claims snapshot.
  private async autoCandidates(agents:('pi'|'zcode')[]){
    if(this.port.autoDispatchCandidates)return this.port.autoDispatchCandidates(agents);
    return [ecnuMaxModel,deepseekModel,museModel].map(model=>({model,supportedEfforts:['max']}));
  }
  // Resolve permissions and live provider state on the host. Send a single
  // snapshot for all picks, including the slots reserved by explicit members.
  private async autoDispatch(parentId:string,time:number,sample:EcnuSample|undefined,candidates:AutoDispatchCandidate[],
    requests:{model?:string;policy:SubagentPolicy;execution?:'direct'|'native-schedule';effort?:string;piOnly?:boolean;previous?:string;cacheHotUntilMs?:number;cacheUntilMs?:number}[],
    options:DispatchOptions){
    this.loadPersistedConcurrencyPolicy();
    const active=await this.readActiveTasks();
    const ecnuReady=ecnuOffPeak(time)&&!(await this.ecnuQuotaBlocked(sample));
    const tariff=defaultPiDispatch(time,0,ecnuReady?'ecnu_capacity':'ecnu_quota')();
    const running=ecnuReady&&candidates.some(c=>isEcnuMax(c.model))?await this.port.runningEcnu?.()??[]:[];
    assertDispatchOpen(options);
    const available=candidates.flatMap(({model,supportedEfforts})=>{
      const family=generalModelFamily(model);
      if(!family||family===ecnuMaxModel&&!ecnuReady||this.currentBackoff(model,time,active,running))return [];
      // Quota and rate limits apply to the upstream across both harnesses.
      const shared=[...this.piBackoff.values()].some(block=>block.untilMs>time&&
        (block.kind==='quota'||block.kind==='rate')&&generalModelFamily(block.model)===family);
      return shared?[]:[{model,family,supportedEfforts}];
    }).sort((a,b)=>a.model.localeCompare(b.model));
    const members=requests.map(({model,policy,execution,effort='max',piOnly,previous,cacheHotUntilMs,cacheUntilMs})=>{
      const allowed=(['pi','zcode'] as const).filter(agent=>{
        if(model||piOnly&&agent!=='pi')return false;
        if(execution==='native-schedule'&&(agent!=='zcode'||policy.approval!=='full'||policy.readOnly||policy.writablePaths!==null))return false;
        try{assertSubagentCapability(agent,policy);return true;}catch{return false;}
      });
      return {model,family:isEcnuMax(model)?ecnuMaxModel:model?generalModelFamily(model):undefined,effort,allowed,previous,cacheHotUntilMs,cacheUntilMs};
    });
    const result=await rustRead<{choices:(AutoDispatchChoice|null)[]}|{unavailable:number}>('scheduler',{
      mode:'auto_dispatch',parentId,nowMs:Date.now(),policy:this.admissionPolicy(),tariff,ecnuMaxModel,ecnuMaxSlots,
      ecnuUsed:this.ecnuUsed(active,running),active:active.map(({parentId,model})=>({parentId,model,family:generalModelFamily(model)})),
      candidates:available,members,
    });
    assertDispatchOpen(options);
    if(result&&'unavailable' in result){
      const context=requests[result.unavailable];
      throw Error(`通用池无可用的 ${context.piOnly?'Pi ':context.execution==='native-schedule'?'ZCode ':''}${context.effort??'max'} 入口，请检查模型配置、权限和额度`);
    }
    if(!result?.choices||result.choices.length!==members.length)throw Object.assign(Error('自动选型失败，请检查 cmc-read 版本或运行状态'),{statusCode:503});
    return result.choices;
  }
  /** Live pool + queue snapshot for catalogs and task routes. */
  // Monitoring reads never participate in the write transaction that admits
  // work. A single WAL snapshot supplies the counters and the FIFO order.
  async readConcurrencyStatus():Promise<ConcurrencyStatus>{
    this.loadPersistedConcurrencyPolicy();
    const policy=this.admissionPolicy();
    if(!this.hasDatabase||this.closed)return buildConcurrencyStatus(policy,[],[]);
    const revision=this.listingRevisionNow(),groups=policy.sharedGroups;
    const cached=this.poolSnapshot;
    const counts=cached?.revision===revision&&cached.groups===groups?cached.counts:
      await this.flight('pool:'+revision+':'+JSON.stringify(groups),async()=>{
        const result=await rustRead<PoolCounts>('task_pool',{file:this.file,sharedGroups:groups});
        if(!result)throw Object.assign(Error('读取子代理并发队列失败'),{statusCode:503});
        if(!this.closed&&this.listingRevisionNow()===revision)this.poolSnapshot={revision,groups,counts:result};
        return result;
      });
    return {...counts,policy,sampledAt:new Date().toISOString()};
  }
  getConcurrencyStatus():ConcurrencyStatus{
    this.loadPersistedConcurrencyPolicy();
    if(!this.hasDatabase||this.closed)return buildConcurrencyStatus(this.admissionPolicy(),[],[]);
    try{
      const cached=this.poolSnapshot,policy=this.admissionPolicy();
      if(cached&&cached.groups===policy.sharedGroups&&cached.revision===this.listingRevisionNow()){
        return {...cached.counts,policy,sampledAt:new Date().toISOString()};
      }
      return buildConcurrencyStatus(policy,this.activeTaskRefs(),this.queuedTaskRefs());
    }
    catch{return buildConcurrencyStatus(this.admissionPolicy(),[],[]);}
  }
  getConcurrencyPolicy():ResolvedConcurrencyPolicy{
    this.loadPersistedConcurrencyPolicy();
    return {...this.concurrencyPolicy,perHarness:{...this.concurrencyPolicy.perHarness},perModel:{...this.concurrencyPolicy.perModel},sharedGroups:this.concurrencyPolicy.sharedGroups.map(group=>({...group,models:[...group.models],harnesses:[...group.harnesses],members:[...group.members]}))};
  }
  /**
   * Replace/merge the concurrency policy at runtime and immediately promote
   * every queued round the new limits admit. Invalid values throw before
   * anything changes. Returns the status sampled after the update decision.
   */
  updateConcurrencyPolicy(input:ConcurrencyPolicyInput):Promise<ConcurrencyStatus>{
    const run=this.concurrencyPolicyQueue.then(()=>this.applyConcurrencyPolicy(input));
    this.concurrencyPolicyQueue=run.then(()=>{},()=>{});
    return run;
  }
  // Serialized per service so concurrent incremental updates merge against
  // the previous call's result instead of losing each other's fields.
  private async applyConcurrencyPolicy(input:ConcurrencyPolicyInput):Promise<ConcurrencyStatus>{
    this.loadPersistedConcurrencyPolicy();
    const merged:ConcurrencyPolicyInput={
      ...this.concurrencyPolicy,...input,
      perHarness:{...this.concurrencyPolicy.perHarness,...(input.perHarness??{})},
      perModel:{...this.concurrencyPolicy.perModel,...(input.perModel??{})},
      sharedGroups:input.sharedGroups??this.concurrencyPolicy.sharedGroups,
    };
    const resolved=normalizeConcurrencyPolicy(merged,{});
    // Persist before applying: validation and write failures reject and
    // leave the running policy untouched, instead of a manual setting
    // that silently vanishes at the next restart.
    await this.persistConcurrencyPolicy(resolved);
    this.concurrencyPolicy=resolved;
    try{
      return this.file===':memory:'?this.getConcurrencyStatus():await this.readConcurrencyStatus();
    }finally{
      // A failed monitoring read cannot undo a committed limit change.
      void this.promoteQueuedTasks().catch(()=>{});
    }
  }
  /**
   * Atomically promote queued rounds that fit now: for each candidate in
   * FIFO order, re-evaluate every dimension inside an IMMEDIATE transaction,
   * take its directory claim and clear the queue state, then start its
   * persisted dispatch in the background. Concurrent callers share one
   * drain pass; a call landing mid-drain schedules one more pass.
   */
  promoteQueuedTasks():Promise<string[]>{
    if(this.startup)return this.startup.then(()=>this.promoteQueuedTasks());
    if(this.closed||!this.hasDatabase)return Promise.resolve([]);
    if(this.safetyGateCount>0)return this.waitSafetyGate().then(()=>this.promoteQueuedTasks());
    if(this.queueDrain){this.queueDrainAgain=true;return this.queueDrain;}
    this.queueDrain=(async()=>{
      const promoted:string[]=[];
      try{
        let again=true;
        while(again&&!this.closed){
          again=false;
          if(this.safetyGateCount>0){this.queueDrainAgain=true;break;}
          promoted.push(...await this.promoteQueuedOnce());
          if(this.queueDrainAgain){this.queueDrainAgain=false;again=true;}
        }
        return promoted;
      }finally{this.queueDrain=undefined;}
    })();
    return this.queueDrain;
  }
  private pendingAdmission?:{round:PromotionRound;token:string};
  // A timeout may arrive on either side of COMMIT. Fence a late writer with
  // its expected token, never resubmit, and only unwind our own reservation
  // when stopping before the handoff to dispatchRound.
  private async queueWrite(action:string,args:Record<string,unknown>){
    const result=await rustTerminal({file:this.file,kind:'terminal',action,...args}) as unknown as {status:string;changes?:unknown;[key:string]:unknown}|undefined;
    if(!result||result.status==='failed')throw Object.assign(Error('写入子任务调度队列失败'),{statusCode:503});
    return result;
  }
  private async queueReason(roundId:string,reason:string):Promise<number>{
    if(this.file===':memory:')return Number(this.database().prepare("UPDATE rounds SET queueReason=? WHERE id=? AND queueState='queued'").run(reason,roundId).changes);
    const result=await this.queueWrite('queueWriteReason',{roundId,reason});
    return typeof result.changes==='number'?result.changes:0;
  }
  private async queueCancelDependent(roundId:string,queueReason:string,localError:string,stoppedAt:string|null):Promise<number>{
    if(this.file===':memory:')return Number(this.database().prepare(`UPDATE rounds SET queueState='cancelled',queueReason=?,localError=?,localState='cancelled',
      parentStopAt=?,progressSeen=CASE WHEN ? IS NOT NULL THEN 'cancelled' ELSE progressSeen END
      WHERE id=? AND queueState='queued'`).run(queueReason,localError,stoppedAt,stoppedAt,roundId).changes);
    const result=await this.queueWrite('queueWriteCancelDependent',{roundId,queueReason,localError,stoppedAt});
    return typeof result.changes==='number'?result.changes:0;
  }
  private async fenceAdmission(round:PromotionRound,token:string,undo:boolean){
    if(this.file===':memory:'){this.fenceAdmissionLocal(round,token,undo);return;}
    await this.queueWrite('queueWriteFence',{roundId:round.id,expectedToken:round.promotionToken??null,newToken:randomUUID(),token,undo,
      restoreToken:randomUUID(),queueReason:round.queueReason??null,queuePosition:round.queuePosition??null,queuedAt:round.queuedAt??null,taskId:round.taskId});
  }
  private fenceAdmissionLocal(round:PromotionRound,token:string,undo:boolean){
    const db=this.database();
    db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare("UPDATE rounds SET promotionToken=? WHERE id=? AND queueState='queued' AND promotionToken IS ?")
        .run(randomUUID(),round.id,round.promotionToken??null);
      if(undo){
        const restored=db.prepare(`UPDATE rounds SET queueState='queued',queueReason=?,queuePosition=?,queuedAt=?,admittedAt=NULL,promotionToken=?
          WHERE id=? AND promotionToken=? AND queueState IS NULL AND localState IS NULL AND completion IS NULL`)
          .run(round.queueReason??null,round.queuePosition??null,round.queuedAt??null,randomUUID(),round.id,token);
        if(restored.changes)db.prepare('DELETE FROM directory_claims WHERE taskId=?').run(round.taskId);
      }
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  // The writer may have committed even if its reply was lost. Only the
  // matching token on the latest eligible request can resume submission.
  private async promotedDispatch(round:PromotionRound,token:string):Promise<PromotedDispatch|undefined>{
    const {id:roundId,taskId,requestId}=round;
    if(this.file!==':memory:'){
      const rows=await rustRead<PromotedDispatch[]>('task_index',{
        file:this.file,scope:'dispatch',taskId,roundId,requestId,promotionToken:token
      }).catch(()=>undefined);
      if(this.closed)return;
      const row=rows?.[0];
      if(row?.promotion==='stale'||row?.promotion==='cancelled')return row;
      if(row?.promotion==='owned'&&row.task?.id===taskId&&row.latest?.id===roundId&&
          row.latest.requestId===requestId&&row.command?.requestId===requestId){
        row.task.childId??=this.bindingHints.get(taskId)??null;
        return row;
      }
    }
    // In-memory stores and older readers cannot return the promotion snapshot.
    const current=this.database().prepare(`SELECT queueState,dispatchReason,admittedAt,dispatchAuth,dispatchCommand
      FROM rounds WHERE id=? AND taskId=? AND requestId=? AND (queueState='cancelled' OR
        (promotionToken=? AND queueState IS NULL AND completion IS NULL AND localState IS NULL AND localError IS NULL
          AND rowid=(SELECT max(rowid) FROM rounds WHERE taskId=?)))`)
      .get(roundId,taskId,requestId,token,taskId);
    if(!current)return;
    if(current.queueState==='cancelled')return {promotion:'cancelled'};
    const command=JSON.parse(String(current.dispatchCommand)) as Submit;
    if(command.requestId!==requestId)throw Error('排队任务派发指令不匹配');
    return {promotion:'owned',command,dispatchAuth:current.dispatchAuth as string|null,
      admittedAt:current.admittedAt as number|null,dispatchReason:current.dispatchReason as string|null};
  }
  private async promoteQueuedOnce():Promise<string[]>{
    if(this.closed||!this.hasDatabase)return [];
    // The empty fast path uses the partial FIFO index. Only a snapshot in
    // which every item waits for a database dependency can be reused: model
    // cooldowns and live lease contention may clear without any SQLite write.
    if(!this.hasQueued())return [];
    const revision=this.listingRevisionNow();
    if(revision===this.waitingRevision)return [];
    type PromotionMember={batchId:string;dependsOn:string|null;deps:Array<BatchResolvedDep&{label:string}>};
    type PromotionFacts={round:PromotionRound;task:Pick<Task,'id'|'parentId'|'model'|'childId'|'projectPath'|'accessMode'|'writablePaths'>&{effectiveName:string|null};member?:PromotionMember|null};
    type Screen={candidates:(QueuedTaskRef&{blocked?:boolean;automatic?:boolean;facts?:PromotionFacts})[];failedBatches:string[];dependencyWait:boolean};
    warmAdmission();
    const screen=await rustRead<Screen>('task_promotion',{file:this.file,nowMs:Date.now(),policy:this.admissionPolicy()});
    if(this.closed)return [];
    if(!screen)throw Object.assign(Error('读取子任务调度队列失败'),{statusCode:503});
    if(this.safetyGateCount>0){this.queueDrainAgain=true;return [];}
    if(screen.dependencyWait){
      if(this.listingRevisionNow()===revision)this.waitingRevision=revision;
      return [];
    }
    for(const batchId of screen.failedBatches){
      if(this.closed)return [];
      if(this.safetyGateCount>0){this.queueDrainAgain=true;return [];}
      await this.cancelBatchDependents(batchId);
    }
    if(this.safetyGateCount>0){this.queueDrainAgain=true;return [];}
    const {candidates}=screen;
    if(this.closed||!candidates.length)return [];
    const sample=candidates.some(c=>isEcnuMax(c.model))?await this.port.ecnuDispatchSample?.():undefined;
    if(this.closed)return [];
    if(this.safetyGateCount>0){this.queueDrainAgain=true;return [];}
    let active:ActiveTaskRef[]|undefined;
    const started:string[]=[];
    const groups=new Map<string,string[]>(),cooling=new Set<string>();
    for(const c of candidates)if(c.automatic&&c.roundId&&!c.blocked){
      let ids=groups.get(c.model);
      if(!ids)groups.set(c.model,ids=[]);
      ids.push(c.roundId);
    }
    // Only the host can acquire process-local write leases. The native writer
    // owns the transaction and rechecks capacity after any wait on the pipe;
    // each screened candidate carries its compact round/task/batch facts.
    let sliceStartedAt=performance.now();
    for(let index=0;index<candidates.length;index++){
      if(performance.now()-sliceStartedAt>=8){await yieldToEventLoop();sliceStartedAt=performance.now();}
      if(this.closed)break;
      if(this.safetyGateCount>0){this.queueDrainAgain=true;break;}
      const candidate=candidates[index];
      if(candidate.automatic&&cooling.has(candidate.model))continue;
      if(active?!evaluateConcurrency(this.admissionPolicy(),active,candidate).admitted:candidate.blocked)continue;
      const {roundId,taskId}=candidate;
      if(!taskId||!roundId||this.frozenRounds.has(roundId)||this.pendingStops.has(roundId))continue;
      const facts=candidate.facts;
      if(!facts?.round||!facts.task)throw Object.assign(Error('读取子任务调度队列失败'),{statusCode:503});
      const round=facts.round;
      if(round.id!==roundId||round.taskId!==taskId){this.queueDrainAgain=true;continue;}
      if(round.queueState!=='queued'||this.dispatching.has(round.requestId))continue;
      const taskFact=facts.task;
      if(taskFact.id!==taskId||taskFact.model!==candidate.model||taskFact.parentId!==candidate.parentId){
        this.queueDrainAgain=true;continue;
      }
      const task=taskFact;
      const member=facts.member??undefined;
      const deps=member?.deps??[];
      if(member&&deps.length){
        const cascade=await this.batchCascade(member.batchId,roundId);
        if(cascade.candidate?.status!=='ready'){
          const waiting=cascade.candidate?.waitingReason;
          if(waiting){
            const reason=waiting.slice(0,200);
            if(round.queueReason!==reason&&round.queueReason!==waiting)await this.queueReason(roundId,reason);
          }
          await this.applyBatchCascade(member.batchId,cascade.cancelled);
          continue;
        }
      }
      const runningEcnu=isEcnuMax(candidate.model)?await this.port.runningEcnu?.()??[]:[];
      if(this.closed)break;
      if(this.safetyGateCount>0){this.queueDrainAgain=true;break;}
      if(this.frozenRounds.has(roundId)||this.pendingStops.has(roundId)||this.dispatching.has(round.requestId))continue;
      if(active&&isEcnuMax(candidate.model)&&this.ecnuUsed(active,runningEcnu)>=ecnuMaxSlots)continue;
      const token=randomUUID();
      const group=candidate.automatic?groups.get(candidate.model):undefined;
      const cooldownGroup=group&&group.length>1&&group.includes(roundId)?group:undefined;
      const input={file:this.file,candidate:{roundId,taskId,parentId:candidate.parentId,model:candidate.model},token,cooldownGroup,previousToken:round.promotionToken,requestId:round.requestId,
        projectPath:task.projectPath,directory:this.directoryKey(task.projectPath),accessMode:task.accessMode,writablePaths:task.writablePaths,
        batchId:round.batchId,dependsOn:member?.dependsOn,deps,
        policy:this.admissionPolicy(),runningEcnu,
        ecnuMaxSlots,ecnuMaxModel:isEcnuMax(candidate.model)?candidate.model:ecnuMaxModel,sample};
      if(round.batchId){
        const lease=this.tryAcquireBatchLeases(taskId,task.projectPath,this.persistedLeasePaths(task),task.accessMode,task.effectiveName||undefined);
        if(!lease.ok){
          const reason=lease.reason.slice(0,200);
          if(round.queueReason!==reason&&round.queueReason!==lease.reason){
            const changes=await this.queueReason(roundId,reason);
            if(changes)await this.notifyRoundBlocked(task,round,'lease',lease.reason);
          }else if(this.port.notifyParent&&round.notifyParent===1&&!round.leaseNoticeAt){
            await this.notifyRoundBlocked(task,round,'lease',lease.reason);
          }
          continue;
        }
      }
      let owned:Extract<PromotedDispatch,{promotion:'owned'}>|undefined;
      this.pendingAdmission={round,token};
      this.dispatching.add(round.requestId);
      try{
        const status=await rustAdmission(input);
        if(cooldownGroup)groups.delete(candidate.model);
        if(status==='cooldown'){cooling.add(candidate.model);continue;}
        if(this.closed)break;
        if(status==='failed')throw Object.assign(Error('写入子任务调度队列失败'),{statusCode:503});
        if(status==='blocked'||status==='stale')continue;
        if(status===undefined)await this.fenceAdmission(round,token,false);
        const current=await this.promotedDispatch(round,token);
        if(this.closed)break;
        if(this.pendingAdmission?.token!==token)continue;
        if(current?.promotion==='cancelled'){
          if(round.batchId){
            this.queueDrainAgain=true;
            await this.settleBatchBarrier(round.batchId);
          }
          continue;
        }
        if(current?.promotion!=='owned')continue;
        if(this.safetyGateCount>0||this.frozenRounds.has(roundId)||this.pendingStops.has(roundId)){
          await this.fenceAdmission(round,token,true);
          if(this.safetyGateCount>0)this.queueDrainAgain=true;
          continue;
        }
        if(current.latest?current.latest.dispatchReason:current.dispatchReason){
          const block=this.piBackoff.get(task.model);
          if(block?.kind==='capacity'&&block.failedAt<=(current.admittedAt??0))block.untilMs=0;
          if(isEcnuMax(task.model)&&sample&&!sample.exhausted&&sample.availableAt>this.ecnuFailureAt&&this.ecnuFailureAt>this.ecnuRecoveredAt)this.ecnuRecoveredAt=sample.availableAt;
        }
        owned=current;
      }finally{
        this.pendingAdmission=undefined;
        this.dispatching.delete(round.requestId);
        if(!owned&&round.batchId)this.releaseBatchLeases(taskId,task.projectPath);
      }
      const {command}=owned;
      delete command.cmcHandoffRound;
      started.push(taskId);
      this.linksCache=undefined;
      this.watchedRequests.add(command.requestId);
      this.trackRound(taskId,task.childId,round,task.parentId);
      this.watchCompletions();
      await this.launchEarly(taskId,roundId,command,this.dispatchAuthOf(owned),owned.task?owned:undefined);
      if(this.closed)break;
      if(index+1<candidates.length){
        // Dispatch can consume the last slot or finish another task. Drop
        // the old screen instead of opening transactions for the whole tail.
        active=await this.readActiveTasks();
        if(active.length>=this.concurrencyPolicy.globalMax)break;
      }
      // dispatchRound awaited (and therefore yielded) already: restart the
      // slice so the next iteration does not add a second pointless yield.
      sliceStartedAt=performance.now();
    }
    return started;
  }
  async automaticDispatchMetrics(scope:{parentId?:string;taskId?:string;batchId?:string}){
    type MetricsRow={model:string;reason:string;assigned:number;completed:number;failed:number;queued:number;cancelled:number;interrupted:number;measured:number;tokens:number|null};
    const rows=this.hasDatabase?await rustRead<MetricsRow[]>('dispatch_metrics',{...scope,file:this.database().location()}):[];
    if(!rows)throw Object.assign(Error('读取自动调度统计失败'),{statusCode:503});
    const total=rows.reduce((n,r)=>n+r.assigned,0),free=rows.reduce((n,r)=>n+(isEcnuMax(r.model)?r.assigned:0),0);
    const sample=await this.port.ecnuDispatchSample?.();
    return {assigned:total,ecnuShare:total?free/total:null,ecnuQuota:sample?.quota??null,
      byReason:rows.map(row=>({...row,failureRate:row.completed+row.failed?row.failed/(row.completed+row.failed):null}))};
  }
  private recordTerminalMetric(task:Task,round:Round,version:string){
    const key=`terminal:${round.id}:${version}`;
    if(this.metricTerminalRecorded.has(key))return;
    this.metricTerminalRecorded.add(key);
    const created=Date.parse(round.createdAt);
    const durationMs=Number.isFinite(created)?Math.max(0,Date.now()-created):0;
    try{this.metrics.recordTaskTerminal({parentThreadId:task.parentId,batchId:round.batchId??null,taskId:task.id,usage:{durationMs}});}catch{/* metrics never block a terminal read */}
  }
  /**
   * External wait metering (route layer calls once per actual external
   * wait request): an active poll is a wait that timed out while the
   * waited round was still running; a blocked wait is time the parent
   * genuinely spent blocked in a wait that did not spin. Never throws.
   */
  recordActivePoll(scope:{parentThreadId:string;batchId?:string|null;taskId?:string|null},blockedWaitMs?:number){
    try{this.metrics.recordActivePoll({parentThreadId:scope.parentThreadId,batchId:scope.batchId??undefined,taskId:scope.taskId??undefined,blockedWaitMs});}catch{/* metrics never block a wait */}
  }
  recordBlockedWait(scope:{parentThreadId:string;batchId?:string|null;taskId?:string|null},blockedWaitMs:number){
    try{this.metrics.recordBlockedWait({parentThreadId:scope.parentThreadId,batchId:scope.batchId??undefined,taskId:scope.taskId??undefined,blockedWaitMs});}catch{/* metrics never block a wait */}
  }
  /**
   * P1-3 summary query. With a scope it returns that task/batch/parent
   * aggregate; without one it aggregates every recorded parent. Counts are
   * real recorded events only (see OrchestrationMetricsTracker).
   */
  orchestrationMetrics(scope?:{parentThreadId?:string;batchId?:string;taskId?:string}):OrchestrationSummary{
    if(scope?.taskId)return this.metrics.getTaskSummary(scope.taskId);
    if(scope?.batchId)return this.metrics.getBatchSummary(scope.batchId);
    if(scope?.parentThreadId)return this.metrics.getParentSummary(scope.parentThreadId);
    const snapshot=this.metrics.toSnapshot();
    const parents=new Set<string>();
    for(const record of [...snapshot.tasks,...snapshot.batchRecords,...snapshot.parentRecords])parents.add(record.parentThreadId);
    const usage={input:0,cached:0,output:0,reasoning:0,total:0,durationMs:0};
    const total:OrchestrationSummary={taskCount:0,terminalTaskCount:0,parentWakeCount:0,coalescedWakeCount:0,totalWakeEvents:0,wakeReductionRatio:0,estimatedSavedWakes:0,savedWakeEstimate:0,activePollCount:0,blockedWaitMs:0,deterministicNodeCount:0,deterministicSavedTurns:0,autoRetryCount:0,fallbackSwitchCount:0,usage};
    const tasks=new Set<string>();
    for(const parent of parents){
      const summary=this.metrics.getParentSummary(parent);
      total.terminalTaskCount+=summary.terminalTaskCount;total.parentWakeCount+=summary.parentWakeCount;
      total.coalescedWakeCount+=summary.coalescedWakeCount;total.activePollCount+=summary.activePollCount;
      total.blockedWaitMs+=summary.blockedWaitMs;total.deterministicNodeCount+=summary.deterministicNodeCount;
      total.deterministicSavedTurns+=summary.deterministicSavedTurns;total.autoRetryCount+=summary.autoRetryCount;
      total.fallbackSwitchCount+=summary.fallbackSwitchCount;
      usage.input+=summary.usage.input;usage.cached+=summary.usage.cached;usage.output+=summary.usage.output;
      usage.reasoning+=summary.usage.reasoning;usage.total+=summary.usage.total;usage.durationMs+=summary.usage.durationMs;
    }
    // Task identities span parents; count distinct tasks from the snapshot.
    for(const record of snapshot.tasks)tasks.add(record.taskId);
    total.taskCount=tasks.size;
    total.totalWakeEvents=total.parentWakeCount+total.coalescedWakeCount;
    total.wakeReductionRatio=total.totalWakeEvents>0?total.coalescedWakeCount/total.totalWakeEvents:0;
    total.estimatedSavedWakes=total.coalescedWakeCount;total.savedWakeEstimate=total.coalescedWakeCount;
    return total;
  }
  private normalizeDispatchAuth(input?:{fallbackModels?:unknown;maxRetries?:unknown}):DispatchAuth{
    const raw=input?.fallbackModels;
    if(raw!==undefined&&!Array.isArray(raw))throw Error('备用模型配置无效：fallbackModels 必须是数组');
    const fallbackModels:string[]=[];
    for(const entry of (raw as unknown[]|undefined)??[]){
      if(typeof entry!=='string'||!entry.trim()||entry.length>512)throw Error('备用模型配置无效：请提供有效的模型编号');
      const model=entry.trim();
      if(modelAgent(model)==='antigravity')throw Error('AGY 消耗共享额度，不可作为自动备用模型。');
      if(!fallbackModels.includes(model))fallbackModels.push(model);
    }
    if(fallbackModels.length>8)throw Error('备用模型配置无效：最多可授权 8 个备用模型');
    const maxRetries=input?.maxRetries;
    if(maxRetries!==undefined&&(typeof maxRetries!=='number'||!Number.isInteger(maxRetries)||maxRetries<0||maxRetries>5))throw Error('重试配置无效：maxRetries 必须是 0 到 5 的整数');
    return {fallbackModels,maxRetries:maxRetries??2};
  }
  private dispatchAuthOf(round:Pick<Round,'dispatchAuth'>):DispatchAuth{
    if(round.dispatchAuth){try{return this.normalizeDispatchAuth(JSON.parse(round.dispatchAuth) as {fallbackModels?:unknown;maxRetries?:unknown});}catch{/* a corrupt stored auth must not invent fallback authorization */}}
    return {fallbackModels:[],maxRetries:2};
  }
  private assertFallbackCapabilities(fallbackModels:string[],policy:SubagentPolicy,options?:{sameHarnessAs?:string}){
    for(const model of fallbackModels){
      const agent=modelAgent(model);
      if(options?.sameHarnessAs&&agent!==options.sameHarnessAs)throw Error(`续轮备用模型仅限同一执行器：${model}`);
      assertSubagentCapability(agent,policy);
    }
  }
  private async submissionHeads(roundIds:string[],recover=false){
    type Head=Pick<Round,'taskId'|'requestId'|'fingerprint'|'queueState'|'queueReason'>&{held:boolean|number};
    this.database();
    if(this.file!==':memory:'){
      const rows=await rustRead<(Head|null)[]>('task_index',{file:this.file,scope:'submission',roundIds,recover});
      if(this.closed)throw Error('调度服务已关闭');
      if(rows?.length===roundIds.length)return rows;
    }
    const stmt=this.database().prepare(`SELECT taskId,requestId,fingerprint,queueState,queueReason,
      coalesce(queueState,'')<>'' OR coalesce(promotionToken,'')<>'' OR coalesce(localState,'')<>'' OR coalesce(completion,'')<>'' AS held
      FROM rounds WHERE id=?`);
    return roundIds.map(id=>stmt.get(id) as Head|undefined);
  }
  private async commitSubmission(plan:{
    parentId:string;projectPath:string;rows:SubmitRow[];batchId?:string;batchDigest?:string;
    wakeOn?:BatchWakeOn;delivery?:BatchDelivery;previousRound?:string;localPi?:boolean
  },options:DispatchOptions){
    const {rows,parentId,projectPath,batchId}=plan;
    const first=rows[0],mail=options.workflowMail;
    const rowsBusy=()=>{
      // The last persisted turn can be terminal while the host already owns
      // a new turn. Repeat this check just before writing to the Rust pipe.
      for(const row of rows){
        const prior=row.previousRound??plan.previousRound;
        if(prior&&(this.pendingStops.has(prior)||this.frozenRounds.has(prior)||this.port.running(row.command.threadId!)))
          throw Error('子任务仍在运行或正在停止，请先查看当前状态');
      }
    };
    const check=async()=>{
      if(this.closed)throw Error('调度服务已关闭');
      assertDispatchOpen(options);
      if(mail&&!await this.workflowWakeReady(first.command.threadId!,mail))throw Error('工作流收信条件已变化');
      rowsBusy();
    };
    // Runs inside sendNext immediately before the frame is written, so it must
    // stay synchronous: only host facts readable without a pipe round trip.
    // The mail claim itself is re-validated inside the Rust write transaction.
    const beforeSend=()=>{
      if(this.closed)throw Error('调度服务已关闭');
      assertDispatchOpen(options);
      if(mail&&!this.workflowWakeOpen(first.command.threadId!))throw Error('工作流收信条件已变化');
      rowsBusy();
    };
    await check();
    let runningEcnu:string[]=[];
    if(rows.some(row=>isEcnuMax(row.command.model))){
      runningEcnu=await this.port.runningEcnu?.()??[];
      await check();
    }
    // The schema is opened and migrated by the owning gateway before a
    // sidecar can write. No synchronous transaction spans the pipe wait.
    this.database();
    for(const row of rows)this.dispatching.add(row.command.requestId);
    let result:Awaited<ReturnType<typeof rustSubmit>>;
    try{
      result=await rustSubmit({...plan,withdraw:!!this.port.suppressNotification,nowMs:Date.now(),kind:'submit',file:this.file,directory:this.directoryKey(projectPath),
        createdAt:new Date().toISOString(),notifyParent:options.notifyParent===false?-1:1,
        deadlineMs:options.deadlineMs,followup:plan.previousRound!==undefined,workflowMail:!!mail,mailCount:mail?.count,mailClaim:mail?.claim,
        policy:this.admissionPolicy(),ecnuMaxSlots,runningEcnu},beforeSend,mail?undefined:this.file);
    }finally{
      for(const row of rows)this.dispatching.delete(row.command.requestId);
    }
    if(this.closed)throw Error('调度服务已关闭');
    if(!result){
      // A batch has deterministic round ids but each submitter minted fresh
      // request ids. Only the winning submitter may launch the stored work.
      const heads=await this.submissionHeads(rows.map(row=>row.roundId),true),saved=heads[0];
      if(saved?.taskId===first.taskId&&saved.requestId===first.command.requestId){
        const queued:string[]=[],conflicts:string[]=[];
        for(const [i,row] of rows.entries()){
          const stored=heads[i];
          if(stored?.requestId!==row.command.requestId||stored.taskId!==row.taskId)throw Error('派发记录不完整');
          if(stored.held)queued.push(row.roundId);
          if(stored.queueState==='queued'&&row.leaseReason&&stored.queueReason===row.leaseReason)conflicts.push(row.roundId);
        }
        result={status:'committed',queued,conflicts};
      }else if(batchId?await this.batchByClient(parentId,batchId):saved)result={status:'duplicate'};
      else assertDispatchOpen(options);
    }
    switch(result?.status){
      case 'committed':
        this.linksCache=undefined;
        if(this.port.suppressNotification){
          if(result.withdrawals){
            this.withdrawNotifications(parentId,result.withdrawals.flatMap(row=>this.notificationIdsForRound(row)));
          }else{
            // Lost writer replies are reconciled against the saved request above.
            for(const row of rows)if(row.previousRound||plan.previousRound)this.withdrawTaskNotifications({id:row.taskId,parentId});
          }
        }
        return {duplicate:false,queued:new Set(result.queued),conflicts:new Set(result.conflicts),handoffs:result.handoffs};
      case 'duplicate':return {duplicate:true,queued:new Set<string>(),conflicts:new Set<string>()};
      case 'conflict':throw Error(batchId?'批次 clientRequestId 已用于其他派发参数':'请求 ID 已用于其他任务');
      case 'full':throw Error('并发排队已满，请等待现有任务完成（队列溢出）');
      case 'changed':throw Error('子任务轮次已变化，请先查看当前状态');
      case 'retired':throw Error('子代理会话已清理，请新建子任务');
      case 'busy':throw Error('子任务仍在运行或状态未确认，不能重复派发');
      case 'workflow':throw Error('工作流收信条件已变化');
      case 'timeout':throw Object.assign(Error('派发已超时，未创建新任务或轮次'),{statusCode:408});
      default:throw Object.assign(Error('写入子任务派发记录失败'),{statusCode:503});
    }
  }
  private async refreshClaims(excludeTaskId?:string){
    // Re-inspect active registry entries concurrently so finished tasks release capacity quickly.
    // A gateway-owned running turn still occupies its slot. Replaying its
    // entire history cannot release it and delays every concurrent dispatch.
    const rows=await this.readActiveTasks();
    await Promise.all(rows.filter(row=>row.taskId!==excludeTaskId&&(!row.childId||!this.port.running(row.childId))).map(row=>this.inspect(row.taskId).catch(()=>undefined)));
  }
  private async acceptedRound(taskId:string){
    const {task:row,rounds:latest,round:active}=await this.inspectionRows(taskId);
    if(!active)throw Error('轮次不存在');
    const task=this.withDisplayName(row);
    const completion=active.completion?JSON.parse(active.completion) as CrossHarnessCompletion:undefined;
    if(active.queueState==='queued'||active.queueState==='cancelled'){
      const cancelled=active.queueState==='cancelled';
      return {...task,state:cancelled?'cancelled':'queued',
        result:'',error:cancelled?(active.localError||'已取消排队任务'):undefined,turnId:undefined,
        queueReason:active.queueReason||undefined,queuePosition:this.liveQueuePosition(active.id),queuedAt:active.queuedAt||active.createdAt,
        rounds:latest};
    }
    return {...task,state:completion?.state??active.localState??(this.dispatching.has(active.requestId)?'starting':'unknown'),
      result:completion?.result??'',error:completion?.error??active.localError??undefined,turnId:undefined,
      rounds:latest};
  }
  belongsTo(taskId:string,parentId:string){return this.task(taskId)?.parentId===parentId;}
  private inputUsage(childId:string){
    try{return this.port.childInputUsage?.(childId);}catch{return undefined;}
  }
  // Preparation finishes before reporting admission. A promotion has no
  // caller for a task view, so only an explicit early submit reads one.
  private launchEarly(taskId:string,roundId:string,command:Submit,auth:DispatchAuth,snapshot?:DispatchSnapshot){
    return new Promise<void>(ready=>{
      void this.dispatch(taskId,roundId,command,auth,ready,undefined,snapshot).catch(()=>ready());
    });
  }
  private async dispatchRound(taskId:string,roundId:string,command:Submit,options:DispatchOptions){
    const auth=options.dispatchAuth??this.dispatchAuthOf(this.round(roundId)!);
    if(options.acceptEarly){
      await this.launchEarly(taskId,roundId,command,auth);
      return this.acceptedRound(taskId);
    }
    await this.dispatch(taskId,roundId,command,auth,undefined,options.workflowMail);
    return this.inspect(taskId);
  }
  private checkDelegation(parentId:string,projectPath:string){
    const step=this.taskForChild(parentId);
    if(!step)return false;
    if(!step.workflowRunId)throw Error('子代理不能再派发子任务，请将需要的分工交给父会话');
    if(this.storedPolicy(step).approval!=='full')throw Error('工作流步骤不能创建普通子任务：需要完全访问权限');
    const grant=this.workflowPeerSubmitOptions({threadId:parentId,projectPath});
    if(!grant||!('workflowPeer' in grant)||!grant.workflowPeer)throw Error('工作流步骤未绑定');
    return true;
  }
  async create(request:CreateTaskInput,options:DispatchOptions={}){
    // Replay is identified by the caller's intent, not a newly sampled parent
    // policy: a lost response must not create another task after policy changes.
    const digest=fingerprint(request.intent?{id:request.id,parentId:request.parentId,intent:request.intent}:request);
    const [existing]=await this.submissionHeads([request.id]);
    if(existing){if(existing.fingerprint!==digest)throw Error('请求 ID 已用于其他任务');return options.acceptEarly?this.acceptedRound(existing.taskId):this.inspect(existing.taskId);}
    const dispatchTime=Date.now();
    const policy=await this.effectivePolicy(request.parentId,request.projectPath,request);
    const [candidates,sample]=request.model===undefined?await Promise.all([
      this.autoCandidates(request.execution==='native-schedule'?['zcode']:['pi','zcode']),
      ecnuOffPeak(dispatchTime)?this.port.ecnuDispatchSample?.():undefined,
    ]):[];
    await this.refreshClaims();
    while(this.admissionSliceSpent())await yieldToEventLoop();
    assertDispatchOpen(options);
    // Resolve against live claims after asynchronous checks, immediately before admission.
    const choice=candidates?(await this.autoDispatch(request.parentId,dispatchTime,sample,candidates,[
      {policy,execution:request.execution,effort:request.effort},
    ],options))[0]:undefined;
    const input={...request,model:choice?.model??request.model!,effort:request.effort??(choice?choice.effort??(modelAgent(choice.model)==='pi'?'max':undefined):undefined)};
    assertSubagentCapability(modelAgent(input.model),policy);
    if(input.execution==='native-schedule'&&(modelAgent(input.model)!=='zcode'||policy.approval!=='full'||policy.readOnly||policy.writablePaths!==null))throw Error('原生定时通道目前仅支持继承完全访问的 ZCode 子代理；范围受限任务请使用 direct 通道');
    const accessMode:CrossHarnessAccessMode=policy.readOnly?'read':'write';
    // A step must collect its own results before returning. An idle callback
    // would start an unrelated turn after the workflow advanced.
    if(this.checkDelegation(input.parentId,input.projectPath))options={...options,notifyParent:false};
    const auth=this.normalizeDispatchAuth(input);
    if(modelAgent(input.model)==='antigravity'){
      if(auth.fallbackModels.length)throw Error('AGY 不允许自动换模型。');
      auth.maxRetries=0;
    }
    this.assertFallbackCapabilities(auth.fallbackModels,policy);
    if(input.maxRetries===undefined&&(choice||modelAgent(input.model)==='pi'))auth.maxRetries=1;
    const command:Submit={requestId:randomUUID(),projectPath:input.projectPath,model:input.model,effort:input.effort,execution:input.execution,text:buildSubagentTaskText({round:'create',taskText:input.text,parentContext:input.parentContext,projectPath:input.projectPath,policy,roleContext:input.roleContext}),subagentPolicy:policy};
    const taskId=randomUUID();
    const result=await this.commitSubmission({parentId:input.parentId,projectPath:input.projectPath,rows:[{
      taskId,roundId:input.id,digest,accessMode,command,auth,dispatchReason:choice?.reason,
      label:cleanTaskDisplayName(input.name)||deriveTaskName(input.text)||null,roleContext:input.roleContext,
    }]},options);
    if(result.duplicate){
      const [duplicate]=await this.submissionHeads([input.id]);
      if(!duplicate||duplicate.fingerprint!==digest)throw Error('请求 ID 已用于其他任务');
      return options.acceptEarly?this.acceptedRound(duplicate.taskId):this.inspect(duplicate.taskId);
    }
    if(result.queued.has(input.id)){warmAdmission();this.watchCompletions();return this.inspect(taskId);}
    this.watchCompletions();
    this.watchedRequests.add(command.requestId);
    this.trackRound(taskId,null,{id:input.id,requestId:command.requestId},input.parentId);
    return this.dispatchRound(taskId,input.id,command,{...options,dispatchAuth:auth});
  }
  private async prepareFollowup(task:Task,input:Omit<FollowupRoundInput,'id'>,options:DispatchOptions,expected=this.latestRoundId(task.id),preparedFacts?:PreparedFollowupFacts){
    const taskId=task.id;
    const localPi=modelAgent(task.model)==='pi'&&!task.workflowRunId&&!options.workflowMail&&!options.peerMail
      &&!task.parentId.startsWith(geminiRemoteParentPrefix)&&!this.storedPolicy(task).geminiWorkspace;
    if((input.model!==undefined||input.effort!==undefined)&&!localPi)throw Error('只有本地 Pi 子任务可以在原会话更换模型或思考等级');
    if(input.model!==undefined&&input.model!=='auto'&&!/^pi::[^/\s]+\/\S+$/.test(input.model))throw Error('续派只能指定 Pi 模型或 auto');
    const policy=await this.effectivePolicy(task.parentId,task.projectPath,input,task);
    assertSubagentCapability(modelAgent(task.model),policy);
    const auth=this.normalizeDispatchAuth(input);
    if(modelAgent(task.model)==='antigravity'){
      if(auth.fallbackModels.length)throw Error('AGY 不允许自动换模型。');
      auth.maxRetries=0;
    }
    this.assertFallbackCapabilities(auth.fallbackModels,policy,{sameHarnessAs:modelAgent(task.model)});
    if(task.execution==='native-schedule'&&(policy.approval!=='full'||policy.readOnly||policy.writablePaths!==null))throw Error('原生定时通道不能代表本轮受限权限，请新建 direct 子任务');
    const accessMode:CrossHarnessAccessMode=policy.readOnly?'read':'write';
    // Only batch plans carry this snapshot. The writer compares both the
    // latest round and its terminal version inside the admission transaction.
    let facts=preparedFacts;
    if(facts){
      const {childId,roundId,requestId}=facts;
      if(options.workflowMail||options.peerMail||roundId!==expected||childId!==task.childId||
        this.dispatching.has(requestId)||this.bindingWrites.has(taskId)||this.bindingHints.has(taskId)||
        this.activities.has(roundId)||this.frozenRounds.has(roundId)||this.pendingStops.has(roundId))facts=undefined;
      else if(this.port.running(childId))throw Error('子任务仍在运行或正在停止，请先查看当前状态');
    }
    const snapshot=facts??await this.inspect(taskId);
    if(options.workflowMail&&snapshot.state!=='completed')throw Error('工作流步骤未自然结束');
    if(!snapshot.childId)throw Error('子任务仍在运行或状态未确认，请先查看当前状态');
    const snapshotChildId=snapshot.childId;
    await this.huddle.control({op:'send',state:snapshot.state});
    // Older tasks have no override. Only gateway-selected tasks have an automatic dispatch reason.
    const autoTask=localPi&&(input.model==='auto'||Boolean(task.piAuto??(facts?.hasDispatchReason??
      this.database().prepare('SELECT 1 FROM rounds WHERE taskId=? AND dispatchReason IS NOT NULL LIMIT 1').get(taskId))));
    const auto=autoTask&&(input.model===undefined||input.model==='auto');
    const previousRound='rounds' in snapshot?snapshot.rounds.at(-1)?.id:snapshot.roundId;
    if(!previousRound||previousRound!==expected)throw Error('子任务轮次已变化，请先查看当前状态');
    if(input.maxRetries===undefined&&['pi','zcode'].includes(modelAgent(task.model)))auth.maxRetries=1;
    const seen=Date.parse(('rounds' in snapshot?snapshot.reuse?.lastModelAt:snapshot.lastModelAt)??'');
    const now=Date.now();
    const previousModel=(!input.model||input.model==='auto'||input.model===task.model)
      &&(input.effort===undefined||input.effort===task.effort)?task.model:undefined;
    const windowEnd=seen+cacheReuseWindowMs(task.model);
    const cacheUntilMs=previousModel&&seen<=now&&windowEnd>now?windowEnd:undefined;
    const cacheHotUntilMs=cacheUntilMs!==undefined?seen+cacheHotWindowMs:undefined;
    return {task,localPi,policy,auth,accessMode,autoTask,auto,previousRound,previousVersion:facts?.version,previousModel,cacheHotUntilMs,cacheUntilMs,childId:snapshotChildId,restore:snapshot.state!=='completed'};
  }
  async followup(taskId:string,input:FollowupRoundInput,options:DispatchOptions={}){
    const task=this.task(taskId);if(!task)throw Error('子任务不存在');
    const digest=fingerprint({taskId,...input});
    const [previous]=await this.submissionHeads([input.id]);
    if(previous){if(previous.taskId!==taskId||previous.fingerprint!==digest)throw Error('请求 ID 已用于其他任务');return options.acceptEarly?this.acceptedRound(previous.taskId):this.inspect(taskId);}
    const {localPi,policy,auth,accessMode,autoTask,auto,previousRound,previousModel,cacheHotUntilMs,cacheUntilMs,childId,restore}=await this.prepareFollowup(task,input,options);
    const dispatchTime=Date.now();
    const [candidates,sample]=auto?await Promise.all([this.autoCandidates(['pi']),ecnuOffPeak(dispatchTime)?this.port.ecnuDispatchSample?.():undefined]):[];
    await this.refreshClaims(taskId);
    assertDispatchOpen(options);
    const choice=candidates?(await this.autoDispatch(task.parentId,dispatchTime,sample,candidates,[
      {policy,effort:input.effort??task.effort??undefined,piOnly:true,previous:previousModel,cacheHotUntilMs,cacheUntilMs},
    ],options))[0]:undefined;
    const model=choice?.model??input.model??task.model;
    const effort=input.effort??task.effort??(auto?'max':undefined);
    // A missing baseline must not charge previous turns to the newly selected model.
    let tokenBase:number|null=null;
    if(auto){
      try{tokenBase=this.port.childTokens?.(childId)??null;}catch{/* Usage is optional. */}
    }
    if(this.checkDelegation(task.parentId,task.projectPath))options={...options,notifyParent:false};
    // A completed turn already contains the selected role and skills. A failed
    // or interrupted turn may have ended before the worker received them.
    const roleContext=restore?task.roleContext:undefined;
    let command:Submit={requestId:randomUUID(),threadId:childId,projectPath:task.projectPath,model,effort,execution:task.execution,text:buildSubagentTaskText({round:'followup',taskText:input.text,projectPath:task.projectPath,policy,roleContext,restore}),subagentPolicy:policy};
    // A question may be answered during native preparation. Check the
    // prepared intent before admitting a round, so cancellation cannot
    // overwrite the node's last naturally completed turn with a failure.
    if(options.workflowMail){
      command={...command,...await this.huddle.prepare(task,{id:input.id,taskId,requestId:command.requestId,queueState:null},input.id,command)};
    }
    const result=await this.commitSubmission({parentId:task.parentId,projectPath:task.projectPath,previousRound,localPi,rows:[{
      taskId,roundId:input.id,digest,accessMode,command,auth,tokenBase,usageBase:this.inputUsage(childId),autoTask,cacheUntilMs:model===task.model?cacheUntilMs:undefined,dispatchReason:choice?.reason,
    }]},options);
    if(result.duplicate){
      const [duplicate]=await this.submissionHeads([input.id]);
      if(!duplicate||duplicate.fingerprint!==digest||duplicate.taskId!==taskId)throw Error('请求 ID 已用于其他任务');
      return options.acceptEarly?this.acceptedRound(duplicate.taskId):this.inspect(taskId);
    }
    if(result.queued.has(input.id)){warmAdmission();this.watchCompletions();return this.inspect(taskId);}
    this.watchedRequests.add(command.requestId);
    this.trackRound(taskId,childId,{id:input.id,requestId:command.requestId},task.parentId);
    this.watchCompletions();
    return this.dispatchRound(taskId,input.id,command,{...options,dispatchAuth:auth});
  }
  // ---- Batches -------------------------------------------------------------
  // Fixed member identities are derived from the batch id and the member
  // ordinal, so a retried batch (or two racing writers of the same batch)
  // always addresses the same task and round rows instead of minting new ones.
  private async batchByClient(parentId:string,clientRequestId:string){
    if(!this.hasDatabase||this.closed)return undefined;
    type Header=Pick<Batch,'id'|'fingerprint'|'delivery'>;
    this.database();
    if(this.file!==':memory:'){
      const rows=await rustRead<(Header|null)[]>('task_index',{file:this.file,scope:'submission',parentId,clientRequestId});
      if(this.closed)throw Error('调度服务已关闭');
      if(rows?.length===1)return rows[0];
    }
    return this.database().prepare('SELECT id,fingerprint,delivery FROM batches WHERE parentId=? AND clientRequestId=?').get(parentId,clientRequestId) as Header|undefined;
  }
  private batchMembers(batchId:string){
    this.database();
    if(this.file!==':memory:'){
      return (rustReadSync<{rows?:BatchMemberRow[]}>('task_grants_read',{file:this.file,action:'batchMembers',batchId})?.rows??[]) as BatchMemberRow[];
    }
    return this.database().prepare('SELECT * FROM batch_members WHERE batchId=? ORDER BY ordinal').all(batchId) as BatchMemberRow[];
  }
  // Batch dependency inputs (key/dependsOn/afterTaskId) are an additive
  // protocol surface: absent fields keep the historical all-parallel batch.
  // Normalization is strict at the service boundary so every caller (route,
  // MCP, direct service use) shares one validation outcome.
  private normalizeBatchMemberKey(value:unknown,ordinal:number):string|null{
    if(value===undefined||value===null)return null;
    const key=String(value).trim();
    if(!key||key.length>80||/\s/.test(key)||/[\u0000-\u001f\u007f]/.test(key))throw Error(`批次成员 #${ordinal+1} 的 key 无效`);
    return key;
  }
  private normalizeBatchDependsOn(value:unknown,ordinal:number):string[]{
    if(value===undefined||value===null)return [];
    if(!Array.isArray(value)||value.length>maxBatchMembers)throw Error(`批次成员 #${ordinal+1} 的 dependsOn 无效`);
    const deps:string[]=[];
    for(const raw of value){
      const dep=String(raw??'').trim();
      if(!dep||dep.length>256||/[\u0000-\u001f\u007f]/.test(dep))throw Error(`批次成员 #${ordinal+1} 的 dependsOn 无效`);
      if(!deps.includes(dep))deps.push(dep);
    }
    return deps;
  }
  private normalizeBatchAfterTaskId(value:unknown,ordinal:number):string|null{
    if(value===undefined||value===null)return null;
    const taskId=String(value).trim();
    if(!taskId||taskId.length>256||/[\u0000-\u001f\u007f]/.test(taskId))throw Error(`批次成员 #${ordinal+1} 的 afterTaskId 无效`);
    return taskId;
  }
  private batchMemberDeps(row:BatchMemberRow|undefined):BatchResolvedDep[]{
    if(!row?.dependsOn)return [];
    try{
      const parsed=JSON.parse(row.dependsOn) as unknown;
      if(!Array.isArray(parsed))return [];
      return parsed.filter((dep):dep is BatchResolvedDep=>Boolean(dep)&&typeof dep==='object'&&typeof (dep as BatchResolvedDep).taskId==='string'&&typeof (dep as BatchResolvedDep).roundId==='string')
        .map(dep=>({key:typeof dep.key==='string'?dep.key:null,taskId:dep.taskId,roundId:dep.roundId}));
    }catch{return [];}
  }
  private async batchMemberRowByRound(roundId:string):Promise<BatchMemberRow|undefined>{
    if(!this.hasDatabase||this.closed)return undefined;
    try{
      if(this.file!==':memory:'){
        // Runs on the resident reader: the completion monitor inspects queued
        // rounds every 5s and a one-shot process here stalled the event loop.
        return (await rustRead<{row?:BatchMemberRow|null}>('task_grants_read',{file:this.file,action:'batchMemberByRound',roundId}))?.row??undefined;
      }
      return this.database().prepare('SELECT * FROM batch_members WHERE roundId=?').get(roundId) as BatchMemberRow|undefined;
    }catch{return undefined;}
  }
  private batchDagNodeId(row:BatchMemberRow){return row.key||row.taskId;}
  // Fixed-round status in dagScheduler vocabulary. A queued predecessor is
  // still pending (never completed); a started-but-unfinished round is
  // running; only the frozen round's own persisted verdict is terminal.
  private roundDagStatus(round:Pick<Round,'queueState'|'localState'|'completion'>|undefined):DagNodeStatus{
    if(!round)return 'pending';
    if(round.queueState==='cancelled'||round.localState==='cancelled')return 'cancelled';
    if(round.queueState==='queued')return 'pending';
    const terminal:DagNodeStatus[]=['completed','failed','interrupted','cancelled','skipped'];
    if(round.completion){
      try{
        const state=(JSON.parse(round.completion) as Partial<CrossHarnessCompletion>).state;
        if(typeof state==='string'&&terminal.includes(state as DagNodeStatus))return state as DagNodeStatus;
      }catch{/* fall through to localState */}
    }
    if(round.localState&&terminal.includes(round.localState as DagNodeStatus))return round.localState as DagNodeStatus;
    return 'running';
  }
  // Every round the graph looks at, in one read. Readiness is rebuilt per
  // promotion candidate and again inside each member's claim transaction, so
  // resolving statuses one round at a time scaled as nodes × candidates.
  private roundStatuses(roundIds:Iterable<string>){
    const ids=[...new Set(roundIds)],statuses=new Map<string,DagNodeStatus>();
    for(let offset=0;offset<ids.length;offset+=400){
      const chunk=ids.slice(offset,offset+400);
      const rows=this.database().prepare(`SELECT id,queueState,localState,
        CASE WHEN queueState IS NOT 'queued' AND queueState IS NOT 'cancelled' AND json_valid(completion)
          THEN json_object('state',json_extract(completion,'$.state')) END AS completion
        FROM rounds WHERE id IN (${chunk.map(()=>'?').join(',')})`).all(...chunk);
      for(const row of rows as Pick<Round,'id'|'queueState'|'localState'|'completion'>[])statuses.set(row.id,this.roundDagStatus(row));
    }
    return statuses;
  }
  // Readiness for one batch through dagScheduler: in-batch predecessors are
  // member nodes, external afterTaskId predecessors are stub nodes keyed to
  // their frozen round. An invalid persisted graph yields undefined and the
  // caller keeps the member queued instead of dispatching past its deps.
  private batchReadiness(batchId:string,prefetched?:BatchMemberRow[]):DagReadinessResult|undefined{
    const rows=prefetched??this.batchMembers(batchId);
    if(!rows.length)return undefined;
    const byTaskId=new Map(rows.map(row=>[row.taskId,row]));
    // Parse each member's persisted dependencies once, and collect the rounds
    // whose status this graph needs before any node is built.
    const depsByRow=new Map<BatchMemberRow,BatchResolvedDep[]>(),roundIds:string[]=[];
    for(const row of rows){
      roundIds.push(row.roundId);
      const deps=this.batchMemberDeps(row);
      depsByRow.set(row,deps);
      for(const dep of deps)if(!byTaskId.has(dep.taskId))roundIds.push(dep.roundId);
    }
    const statuses=this.roundStatuses(roundIds);
    const statusOf=(roundId:string)=>statuses.get(roundId)??'pending';
    const nodes:DagNodeInput[]=[],states=new Map<string,DagNodeStatus>();
    const stubs=new Set<string>();
    for(const row of rows){
      const dependsOn:string[]=[];
      for(const dep of depsByRow.get(row)??[]){
        const predecessor=byTaskId.get(dep.taskId);
        if(predecessor)dependsOn.push(this.batchDagNodeId(predecessor));
        else{
          const stub=`external:${dep.taskId}`;
          dependsOn.push(stub);
          if(!stubs.has(stub)){stubs.add(stub);nodes.push({nodeId:stub,taskId:dep.taskId,dependsOn:[]});const status=statusOf(dep.roundId);states.set(stub,status);states.set(dep.taskId,status);}
        }
      }
      nodes.push({nodeId:this.batchDagNodeId(row),taskId:row.taskId,dependsOn,dependencyMode:'all_success'});
      const status=statusOf(row.roundId);
      states.set(this.batchDagNodeId(row),status);states.set(row.taskId,status);
    }
    try{return evaluateDagReadiness(nodes,new Map([...states].map(([id,status])=>[id,{status}])));}catch{return undefined;}
  }
  // One snapshot decides candidate readiness and the whole failure
  // cascade in Rust (single read, one write transaction when anything
  // cancels, no write lock when idle). The host only applies the returned
  // cancelled rows: lease release, drain re-arm and the barrier settle.
  private async batchCascade(batchId:string,candidateRoundId?:string):Promise<BatchCascadeResult>{
    if(this.closed||!this.hasDatabase)return {valid:false,candidate:null,cancelled:[]};
    if(this.file===':memory:')return this.batchCascadeLocal(batchId,candidateRoundId);
    const result=await this.queueWrite('queueWriteBatchCascade',{batchId,candidateRoundId:candidateRoundId??null,now:new Date().toISOString()}) as unknown as BatchCascadeResult|undefined;
    if(!result||typeof result.valid!=='boolean'||!Array.isArray(result.cancelled))throw Object.assign(Error('写入子任务调度队列失败'),{statusCode:503});
    return {valid:result.valid,candidate:result.candidate??null,cancelled:result.cancelled};
  }
  private async batchCascadeLocal(batchId:string,candidateRoundId?:string):Promise<BatchCascadeResult>{
    const rows=this.batchMembers(batchId);
    if(!rows.length)return {valid:false,candidate:null,cancelled:[]};
    const readiness=this.batchReadiness(batchId,rows);
    if(!readiness)return {valid:false,candidate:null,cancelled:[]};
    let candidate:BatchCascadeResult['candidate']=null;
    if(candidateRoundId){
      const member=rows.find(row=>row.roundId===candidateRoundId);
      const node=member?readiness.nodes.find(entry=>entry.nodeId===this.batchDagNodeId(member)):undefined;
      candidate=node?{status:node.status,waitingReason:node.waitingReason,missingDependencies:node.missingDependencies}:null;
      if(candidate?.status==='ready')return {valid:true,candidate,cancelled:[]};
    }
    const byNodeId=new Map<string,BatchMemberRow>();
    for(const row of rows){const nodeId=this.batchDagNodeId(row);if(!byNodeId.has(nodeId))byNodeId.set(nodeId,row);}
    const cancelled:BatchCascadeResult['cancelled']=[];
    for(let pass=0;pass<=maxBatchMembers;pass++){
      const current=pass===0?readiness:this.batchReadiness(batchId,rows);
      if(!current)break;
      let cancelledThisPass=false;
      for(const node of current.nodes){
        if(node.status!=='blocked_failed'&&node.status!=='unreachable')continue;
        const row=byNodeId.get(node.nodeId);
        if(!row)continue;
        const round=this.round(row.roundId);
        if(!round||round.queueState!=='queued')continue;
        const reason=`前置任务未成功完成，已取消下游：${node.waitingReason||node.missingDependencies.join(', ')}`.slice(0,500);
        const stoppedByParent=this.batchMemberDeps(row).some(dep=>{
          const prior=this.round(dep.roundId);
          return prior?.batchId===batchId&&prior.parentStopAt&&['interrupted','cancelled'].includes(this.roundDagStatus(prior));
        });
        const stoppedAt=stoppedByParent?new Date().toISOString():null;
        const changes=await this.queueCancelDependent(round.id,reason.slice(0,200),reason,stoppedAt);
        if(!changes)continue;
        cancelled.push({roundId:round.id,taskId:row.taskId,stoppedAt});
        cancelledThisPass=true;
      }
      if(!cancelledThisPass)break;
    }
    return {valid:true,candidate,cancelled};
  }
  private async applyBatchCascade(batchId:string,cancelled:BatchCascadeResult['cancelled']){
    if(!cancelled.length)return;
    for(const row of cancelled){
      const task=this.task(row.taskId);
      if(task)this.releaseBatchLeases(task.id,task.projectPath);
    }
    // A cancelled round can itself be an external predecessor in another batch.
    this.queueDrainAgain=true;
    await this.settleBatchBarrier(batchId);
  }
  // Batch-start preview in one snapshot: lease-readiness statuses for the
  // pinned dependency rounds plus display names for keyless dependencies.
  // In-batch rounds do not exist yet, so they simply return no status row
  // and stay not-completed, exactly as the former sync map behaved.
  private async batchDepPreview(roundIds:string[],taskIds:string[]){
    const statuses=new Map<string,DagNodeStatus>(),labels=new Map<string,string>();
    const rounds=[...new Set(roundIds)],tasks=[...new Set(taskIds)];
    if(this.file===':memory:'){
      for(const [roundId,status] of this.roundStatuses(rounds))statuses.set(roundId,status);
      for(const taskId of tasks){
        const name=this.effectiveTaskName(this.task(taskId));
        if(name)labels.set(taskId,name);
      }
      return {statuses,labels};
    }
    const rows=await rustRead<unknown>('task_index',{file:this.file,scope:'batch_preview',roundIds:rounds,taskIds:tasks});
    if(!Array.isArray(rows))throw Object.assign(Error('读取批次依赖预览失败'),{statusCode:503});
    for(const row of rows){
      if(!row||typeof row!=='object')throw Object.assign(Error('读取批次依赖预览失败'),{statusCode:503});
      const value=row as Record<string,unknown>;
      if(typeof value.roundId==='string'&&typeof value.status==='string'){
        statuses.set(value.roundId,value.status as DagNodeStatus);
        continue;
      }
      if(typeof value.taskId!=='string'||typeof value.hasFirst!=='boolean')throw Object.assign(Error('读取批次依赖预览失败'),{statusCode:503});
      const stored=cleanTaskDisplayName(value.name);
      let derived=this.derivedNameCache.get(value.taskId);
      if(!stored&&derived===undefined&&value.hasFirst)derived=this.cacheDerivedName(value.taskId,value.firstCommand);
      const name=stored||derived;
      if(name)labels.set(value.taskId,name);
    }
    return {statuses,labels};
  }
  // Failure cascade: a queued downstream whose predecessor finished without
  // success (blocked_failed/unreachable in dagScheduler terms) is cancelled
  // in place, never dispatched and never holding a lease. Passes repeat
  // until stable so a cancelled member cancels its own downstream too;
  // members already running are left alone (dep gating makes that
  // unreachable for rows written by batchStart).
  private async cancelBatchDependents(batchId:string):Promise<void>{
    if(this.closed||!this.hasDatabase)return;
    const cascade=await this.batchCascade(batchId);
    await this.applyBatchCascade(batchId,cascade.cancelled);
  }
  // Batch capacity (Batch D): every member is admitted against the live
  // pool plus the members admitted earlier in this same transaction. A
  // member that does not fit is durably queued instead of rejecting the
  // batch; only queue overflow rejects the whole batch (rolled back).
  // Batch write leases: only a batch member with an explicit writable-path
  // policy (and write access) leases, one lease per declared path under its
  // project scope. Acquisition is all-or-nothing, so a conflicting member
  // never runs half-leased; a conflict queues it exactly like a concurrency
  // rejection (no directory claim, no active slot) and promotion re-tries.
  // Leases are taken only at admission points where the member is about to
  // dispatch (batchStart's admitted branch, promoteQueuedOnce's claim
  // transaction) — a member still waiting on a dependency holds no lease.
  private batchLeasePaths(writablePaths:string[]|null,accessMode:string){
    return accessMode==='read'||!writablePaths?[]:writablePaths.filter(path=>typeof path==='string'&&Boolean(path.trim()));
  }
  private tryAcquireBatchLeases(taskId:string,projectPath:string,writablePaths:string[]|null,accessMode:string,holderLabel?:string):{ok:true}|{ok:false;reason:string;holderTaskId:string}{
    const leases=this.port.writeLeases;
    const paths=leases?this.batchLeasePaths(writablePaths,accessMode):[];
    if(!leases||!paths.length)return {ok:true};
    const scopeKey=projectScopeKey(projectPath),taken:WriteLease[]=[];
    for(const path of paths){
      const result=leases.acquire({scopeKey,holderTaskId:taskId,holderLabel:holderLabel||taskId,path,ttlMs:24*60*60_000});
      if(!result.acquired){
        for(const lease of taken)leases.release(lease.leaseId,taskId);
        return {ok:false,holderTaskId:result.conflict.holderTaskId,reason:`写租约冲突：${result.conflict.holderLabel||result.conflict.holderTaskId} 持有 ${result.conflict.path}`};
      }
      taken.push(result.lease);
    }
    return {ok:true};
  }
  private releaseBatchLeases(taskId:string,projectPath:string){
    try{this.port.writeLeases?.releaseByHolder(taskId,projectScopeKey(projectPath));}catch{/* a release never blocks terminal handling */}
  }
  private persistedLeasePaths(task:Pick<Task,'writablePaths'>):string[]|null{
    if(!task.writablePaths)return null;
    try{const parsed=JSON.parse(task.writablePaths) as unknown;return Array.isArray(parsed)?parsed.filter((path):path is string=>typeof path==='string'):null;}catch{return null;}
  }
  /**
   * Dispatch a fixed, ordered member set as one durable batch.
   *
   * All members are validated first (policy, capability, execution channel,
   * depth), then the batch row, member rows, task rows, rounds and directory
   * claims are written in one transaction. Only after that commit is anything
   * submitted, so a rejected member never leaves a partial batch behind and a
   * lost response can be replayed by clientRequestId with different parameters
   * refused as a conflict.
   */
  private readonly startingBatches=new Map<string,{digest:string;start:Promise<BatchSnapshot>}>();
  private admissionSliceEnd=0;
  // Several ready promises can otherwise run a whole burst of SQLite writes
  // in one microtask checkpoint. Never yield inside a claim transaction.
  private admissionSliceSpent(){
    if(this.closed)throw Error('子任务服务已关闭');
    if(!this.admissionSliceEnd){
      this.admissionSliceEnd=performance.now()+6;
      setImmediate(()=>{this.admissionSliceEnd=0;});
    }
    return performance.now()>=this.admissionSliceEnd;
  }
  async batchStart(input:BatchStartInput,options:DispatchOptions={}):Promise<BatchSnapshot>{
    if(this.startup)await this.startup;
    const id=String(input.id??'').trim();
    if(!id||id.length>160||/[\u0000-\u001f]/.test(id))throw Error('批次 clientRequestId 无效');
    const parentId=String(input.parentId??'').trim();
    if(!parentId||parentId.length>256)throw Error('批次父会话无效');
    const projectPath=input.projectPath;
    const wakeOn:BatchWakeOn=input.wakeOn==='each'?'each':'all';
    const existing=await this.batchByClient(parentId,id);
    const delivery:BatchDelivery=input.delivery??(wakeOn==='each'||existing?.delivery==='callback'?'callback':'passive_then_barrier');
    if(delivery==='passive_then_barrier'&&wakeOn==='each')throw Error('passive_then_barrier 仅支持 wakeOn=all');
    const requested=input.tasks??[];
    if(!Array.isArray(requested)||!requested.length)throw Error('批次至少需要一个成员任务');
    if(requested.length>maxBatchMembers)throw Error(`单个批次最多 ${maxBatchMembers} 个成员任务`);
    const batchAuth=this.normalizeDispatchAuth({fallbackModels:input.fallbackModels,maxRetries:input.maxRetries});
    const reuseIds=new Set<string>(),workstreams=new Set<string>();
    for(const member of requested){
      if(member.workstream!==undefined){
        if(member.taskId!==undefined||!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/.test(member.workstream))throw Error('工作线标识无效，不能与 taskId 同时指定');
        if(workstreams.has(member.workstream))throw Error('同一批内把同一工作线的步骤合并到一个成员');
        workstreams.add(member.workstream);
      }
      if(member.taskId===undefined)continue;
      if(typeof member.taskId!=='string'||!member.taskId.trim()||member.taskId!==member.taskId.trim()||member.taskId.length>256)throw Error('批次续派 taskId 无效');
      if(reuseIds.has(member.taskId))throw Error('同一任务不能在一批中续派两次');
      reuseIds.add(member.taskId);
    }
    const memberKeys=requested.map((member,ordinal)=>this.normalizeBatchMemberKey(member.key,ordinal));
    const memberDependsOn=requested.map((member,ordinal)=>this.normalizeBatchDependsOn(member.dependsOn,ordinal));
    const memberAfterTaskIds=requested.map((member,ordinal)=>this.normalizeBatchAfterTaskId(member.afterTaskId,ordinal));
    // Old clients (no dependency fields anywhere) keep the historical
    // fingerprint shape, so a pre-upgrade batch still replays as duplicate.
    const usesDeps=memberKeys.some(Boolean)||memberDependsOn.some(deps=>deps.length>0)||memberAfterTaskIds.some(Boolean);
    const digest=usesDeps
      ?fingerprint({parentId,projectPath,parentContext:input.parentContext,wakeOn,delivery,fallbackModels:input.fallbackModels??null,maxRetries:input.maxRetries??null,tasks:requested.map((member,ordinal)=>({taskId:member.taskId,model:member.model,effort:member.effort??null,text:member.text,execution:member.execution??'direct',accessMode:member.accessMode??null,writablePaths:member.writablePaths??null,approval:member.approval??null,roleContext:member.roleContext??null,name:member.name??null,...(member.workstream!==undefined?{workstream:member.workstream}:{}),fallbackModels:member.fallbackModels??null,maxRetries:member.maxRetries??null,key:memberKeys[ordinal],dependsOn:memberDependsOn[ordinal],afterTaskId:memberAfterTaskIds[ordinal]}))})
      :fingerprint({parentId,projectPath,parentContext:input.parentContext,wakeOn,delivery,fallbackModels:input.fallbackModels??null,maxRetries:input.maxRetries??null,tasks:requested.map(member=>({taskId:member.taskId,model:member.model,effort:member.effort??null,text:member.text,execution:member.execution??'direct',accessMode:member.accessMode??null,writablePaths:member.writablePaths??null,approval:member.approval??null,roleContext:member.roleContext??null,name:member.name??null,...(member.workstream!==undefined?{workstream:member.workstream}:{}),fallbackModels:member.fallbackModels??null,maxRetries:member.maxRetries??null}))});
    if(existing){
      if(existing.fingerprint!==digest)throw Error('批次 clientRequestId 已用于其他派发参数');
      return {...await this.batchSnapshot(existing.id,parentId),duplicate:true};
    }
    const key=JSON.stringify([parentId,id]);
    const pending=this.startingBatches.get(key);
    if(pending){
      if(pending.digest!==digest)throw Error('批次 clientRequestId 已用于其他派发参数');
      return {...await pending.start,duplicate:true};
    }
    const start=this.startNewBatch({...input,id,parentId,wakeOn,delivery},options,digest,batchAuth,memberKeys,memberDependsOn,memberAfterTaskIds);
    this.startingBatches.set(key,{digest,start});
    try{return await start;}finally{this.startingBatches.delete(key);}
  }
  private async startNewBatch(input:BatchStartInput&{wakeOn:BatchWakeOn;delivery:BatchDelivery},options:DispatchOptions,
    digest:string,batchAuth:DispatchAuth,memberKeys:(string|null)[],memberDependsOn:string[][],memberAfterTaskIds:(string|null)[]):Promise<BatchSnapshot>{
    const {id,parentId,projectPath,wakeOn,delivery}=input;
    const db=this.database();
    const owner=input.tasks.some(member=>member.workstream!==undefined)?db.prepare(
      'SELECT id,model,effort,roleContext,execution FROM tasks WHERE parentId=? AND projectPath=? AND workstream=? AND hidden=0'
    ):undefined;
    const resolvedIds=new Set(input.tasks.flatMap(member=>member.taskId?[member.taskId]:[]));
    const requested=input.tasks.map(member=>{
      if(!owner||member.workstream===undefined)return member;
      const existing=owner.get(parentId,projectPath,member.workstream) as Pick<Task,'id'|'model'|'effort'|'roleContext'|'execution'>|undefined;
      if(!existing)return member;
      if(resolvedIds.has(existing.id))throw Error('同一批内把同一工作线的步骤合并到一个成员');
      if((member.model!==undefined&&member.model!==existing.model)||(member.effort!==undefined&&member.effort!==existing.effort)||
         (member.roleContext!==undefined&&member.roleContext!==existing.roleContext)||(member.execution!==undefined&&member.execution!==(existing.execution??'direct')))
        throw Error('工作线已有执行者；沿用现有配置，或用 taskId 指定支持的调整');
      resolvedIds.add(existing.id);
      return {...member,taskId:existing.id,model:undefined,effort:undefined,roleContext:undefined,execution:undefined};
    });
    const plan=await rustBatchPlan<{taskId:string;roundId:string;previous?:Task&{previousRound:string;persistedTerminal?:PreparedFollowupFacts};deps:BatchResolvedDep[]}>({
      kind:'batchPlan',file:this.file,batchId:id,parentId,projectPath,
      members:requested.map((m,i)=>({taskId:m.taskId,key:memberKeys[i],dependsOn:memberDependsOn[i],afterTaskId:memberAfterTaskIds[i]}))
    });
    if(plan?.error)throw Error(plan.error);
    if(!plan?.members||plan.members.length!==requested.length)throw Object.assign(Error('读取批次计划失败，请检查 cmc-write 版本'),{statusCode:503});
    const memberIds=plan.members;
    type Follow=Awaited<ReturnType<CrossHarnessTasks['prepareFollowup']>>;
    const dispatchTime=Date.now();
    const planned:Array<{ordinal:number;taskId:string;roundId:string;follow?:Follow;dispatchReason?:string;member:BatchMemberInput;policy:SubagentPolicy;accessMode:CrossHarnessAccessMode;digest:string;label:string|null;auth:DispatchAuth;command:Submit;deps:BatchResolvedDep[];key:string|null;afterTaskId:string|null}>=[];
    const policies:SubagentPolicy[]=[],followups:(Follow|undefined)[]=[];
    for(const [i,m] of requested.entries()){
      const old=memberIds[i].previous;
      if(old&&(m.roleContext!=null||m.execution!==undefined&&m.execution!==(old.execution??'direct')))
        throw Error('续派沿用原任务的角色和执行方式');
      const follow=old?await this.prepareFollowup(old,{...m,maxRetries:m.maxRetries??input.maxRetries},options,old.previousRound,old.persistedTerminal):undefined;
      followups.push(follow);
      policies.push(follow?.policy??await this.effectivePolicy(parentId,projectPath,m));
      assertDispatchOpen(options);
    }
    const models=requested.map((m,i)=>followups[i]?.auto?undefined:m.model??followups[i]?.task.model);
    const needsAuto=models.some(m=>m===undefined);
    const [candidates,sample]=needsAuto?await Promise.all([
      this.autoCandidates(models.some((m,i)=>!m&&!followups[i])?['pi','zcode']:['pi']),
      ecnuOffPeak(dispatchTime)?this.port.ecnuDispatchSample?.():undefined,
    ]):[];
    await this.refreshClaims();
    while(this.admissionSliceSpent())await yieldToEventLoop();
    assertDispatchOpen(options);
    const choices=candidates?await this.autoDispatch(parentId,dispatchTime,sample,candidates,requested.map((request,i)=>({
      model:models[i],policy:policies[i],execution:request.execution,effort:request.effort??followups[i]?.task.effort??undefined,
      piOnly:!!followups[i],previous:followups[i]?.previousModel,cacheHotUntilMs:followups[i]?.cacheHotUntilMs,cacheUntilMs:followups[i]?.cacheUntilMs,
    })),options):undefined;
    for(const [ordinal,request] of requested.entries()){
      const follow=followups[ordinal];
      const fixed=models[ordinal];
      const choice=choices?.[ordinal];
      const member:BatchMemberInput={...request,model:choice?.model??fixed!,execution:follow?.task.execution??request.execution,
        effort:request.effort??follow?.task.effort??(choice?choice.effort??(modelAgent(choice.model)==='pi'?'max':undefined):undefined)};
      const text=String(member.text??'').trim();
      if(!text)throw Error(`批次成员 #${ordinal+1} 缺少任务内容`);
      if(text.length>200000)throw Error(`批次成员 #${ordinal+1} 任务内容过长`);
      if(!member.model)throw Error(`批次成员 #${ordinal+1} 未选择模型`);
      const policy=policies[ordinal];
      assertSubagentCapability(modelAgent(member.model),policy);
      if(member.execution==='native-schedule'&&(modelAgent(member.model)!=='zcode'||policy.approval!=='full'||policy.readOnly||policy.writablePaths!==null))
        throw Error(`批次成员 #${ordinal+1} 的原生定时通道需要继承完全访问的 ZCode 子代理`);
      const {taskId,roundId}=memberIds[ordinal];
      const agent=modelAgent(member.model);
      const maxRetries=agent==='antigravity'?0:member.maxRetries??input.maxRetries??(choice||agent==='pi'?1:batchAuth.maxRetries);
      const auth=follow?.auth??this.normalizeDispatchAuth({fallbackModels:member.fallbackModels??batchAuth.fallbackModels,maxRetries});
      if(modelAgent(member.model)==='antigravity'&&auth.fallbackModels.length)throw Error('AGY 不允许自动换模型。');
      if(!follow)this.assertFallbackCapabilities(auth.fallbackModels,policy);
      planned.push({ordinal,taskId,roundId,follow,dispatchReason:choice?.reason,member:{...member,text},policy,accessMode:policy.readOnly?'read':'write',
        digest:fingerprint({batchId:id,ordinal,text,model:member.model,accessMode:member.accessMode??null}),
        label:(member.name?.trim()?boundedTaskTitle(member.name):follow?.task.name||deriveTaskName(text))||null,auth,command:null as unknown as Submit,
        deps:memberIds[ordinal].deps,key:memberKeys[ordinal],afterTaskId:memberAfterTaskIds[ordinal]});
    }
    for(const plan of planned){
      // Dependencies receive the actual completed handoff on admission.
      // For concurrent writers only share explicitly overlapping resources.
      const lines:string[]=[];
      const paths=this.batchLeasePaths(plan.policy.writablePaths,plan.accessMode);
      if(plan.member.writablePaths?.length&&paths.length&&!plan.policy.geminiWorkspace&&!parentId.startsWith(geminiRemoteParentPrefix)){
        for(const other of planned){
          if(other===plan||!other.member.writablePaths?.length||plan.deps.some(d=>d.taskId===other.taskId)||other.deps.some(d=>d.taskId===plan.taskId))continue;
          const writes=this.batchLeasePaths(other.policy.writablePaths,other.accessMode);
          const shared=paths.filter(p=>writes.some(w=>insidePath(w,p)||insidePath(p,w)));
          if(shared.length)lines.push(`- ${other.label||other.key||'协作者'}（taskId: ${other.taskId}）：${shared.join('、')}`);
        }
      }
      const collaboration=lines.length?'同批写入范围重叠，保留对方改动：\n'+lines.join('\n'):undefined;
      const {follow,member,policy}=plan;
      const roleContext=follow?(follow.restore?follow.task.roleContext:undefined):member.roleContext;
      plan.command={requestId:randomUUID(),threadId:follow?.childId,projectPath,model:member.model,effort:member.effort,execution:member.execution,
        text:buildSubagentTaskText({round:follow?'followup':'create',restore:follow?.restore,taskText:member.text,parentContext:input.parentContext,
          projectPath,policy,roleContext,collaboration}),subagentPolicy:policy};
    }
    // Only the process-local lease registry needs a readiness preview.
    // Other dependencies are read once, inside the native transaction.
    const needsLease=(plan:typeof planned[number])=>this.port.writeLeases&&this.batchLeasePaths(plan.policy.writablePaths,plan.accessMode).length>0;
    const previewRounds=planned.filter(needsLease).flatMap(plan=>plan.deps.map(d=>d.roundId));
    const previewTasks=planned.flatMap(plan=>plan.deps.filter(d=>!d.key).map(d=>d.taskId));
    const preview=(previewRounds.length||previewTasks.length)?await this.batchDepPreview(previewRounds,previewTasks):undefined;
    const nestedStep=this.checkDelegation(parentId,projectPath);
    if(nestedStep)options={...options,notifyParent:false};
    const leased=new Set<string>();
    let result:Awaited<ReturnType<CrossHarnessTasks['commitSubmission']>>;
    const leaseConflicts:Array<{taskId:string;roundId:string;reason:string;holderTaskId:string}>=[];
    try{
      const rows=planned.map(plan=>{
        const handoff=plan.deps.map(dep=>({...dep,label:dep.key||preview?.labels.get(dep.taskId)||dep.taskId}));
        const waiting=needsLease(plan)?handoff.filter(d=>preview?.statuses.get(d.roundId)!=='completed'):[];
        const depReason=waiting.length?`等待前置任务完成：${waiting.map(d=>d.label).join('、')}`.slice(0,200):undefined;
        let leaseReason:string|undefined;
        if(!depReason&&needsLease(plan)){
          const lease=this.tryAcquireBatchLeases(plan.taskId,projectPath,plan.policy.writablePaths,plan.accessMode,plan.label||undefined);
          if(lease.ok)leased.add(plan.taskId);
          else{
            leaseReason=lease.reason;
            leaseConflicts.push({taskId:plan.taskId,roundId:plan.roundId,reason:lease.reason,holderTaskId:lease.holderTaskId});
          }
        }
        const follow=plan.follow;
        let tokenBase:number|null=null;
        if(follow?.auto){
          try{tokenBase=this.port.childTokens?.(follow.childId)??null;}catch{/* Usage is optional. */}
        }
        return {roundId:plan.roundId,taskId:plan.taskId,digest:plan.digest,command:plan.command,accessMode:plan.accessMode,
          ...(follow?{previousRound:follow.previousRound,previousVersion:follow.previousVersion,cacheUntilMs:plan.member.model===follow.task.model?follow.cacheUntilMs:undefined,localPi:follow.localPi,autoTask:follow.autoTask,tokenBase,usageBase:this.inputUsage(follow.childId)}:{}),
          auth:plan.auth,dispatchReason:plan.dispatchReason,label:plan.label,roleContext:plan.member.roleContext,
          workstream:plan.member.workstream,key:plan.key,afterTaskId:plan.afterTaskId,deps:plan.deps,handoff,depReason,leaseReason};
      });
      result=await this.commitSubmission({parentId,projectPath,batchId:id,batchDigest:digest,wakeOn,delivery:nestedStep?'wait':delivery,rows},options);
    }catch(error){
      for(const taskId of leased)this.releaseBatchLeases(taskId,projectPath);
      throw error;
    }
    for(const plan of planned)if(leased.has(plan.taskId)&&(result.duplicate||result.queued.has(plan.roundId))){
      this.releaseBatchLeases(plan.taskId,projectPath);
    }
    if(result.duplicate){
      const raced=await this.batchByClient(parentId,id);
      if(!raced||raced.fingerprint!==digest)throw Error('批次 clientRequestId 已用于其他派发参数');
      return {...await this.batchSnapshot(raced.id,parentId),duplicate:true};
    }
    this.watchCompletions();
    // The writer returns only the sections appended to committed commands.
    // Lost replies and older writers still need the stored post-commit heads.
    const handoffs=result.handoffs;
    const needsHeads=!handoffs||planned.some(p=>p.deps.length&&!result.queued.has(p.roundId)&&typeof handoffs[p.roundId]!=='string');
    const heads=needsHeads?await this.batchDispatchHeads(id,parentId):undefined;
    const headByRound=heads&&new Map(heads.map(head=>[head.roundId,head]));
    await Promise.all(planned.map(async plan=>{
      if(result.queued.has(plan.roundId))return;
      const round=headByRound?.get(plan.roundId);
      if(headByRound&&(!round||round.hasPromotionToken||round.queueState!==null||round.requestId!==plan.command.requestId))return;
      const {taskId,roundId,command:original}=plan;
      const {requestId}=original;
      let command=original;
      if(plan.deps.length){
        const section=handoffs?.[roundId];
        if(typeof section==='string')command={...original,text:original.text+'\n\n'+section};
        else{
          try{
            command=JSON.parse(round?.dispatchCommand??'') as Submit;
            if(command.requestId!==requestId||typeof command.text!=='string')throw Error();
          }catch{
            // Never run a dependent on its pre-commit prompt alone.
            const failed=await this.dispatchWrite('dispatchFailed',{taskId,roundId,requestId,error:'无法读取已提交的前置任务交接摘要'});
            if(failed.latest===true)this.releaseBatchLeases(taskId,projectPath);
            await this.inspect(taskId).catch(()=>{/* monitor reconciles the persisted failure */});
            return;
          }
        }
      }
      this.watchedRequests.add(requestId);
      this.trackRound(taskId,plan.follow?.childId,{id:roundId,requestId},parentId);
      try{
        await this.dispatchRound(plan.taskId,plan.roundId,command,{...options,dispatchAuth:plan.auth});
      }catch{/* this member's own round records the failure; the batch stays durable */}
    }));
    // A member queued on a write lease conflict needs the parent's decision
    // (wait for the holder, cancel it, or re-scope the paths): one urgent
    // notice per episode through the same callback lane as fatal failures.
    let leaseReleased=false;
    type LeaseNoticeTask=Pick<Task,'id'|'parentId'|'childId'|'model'|'name'>;
    type LeaseNoticeRow={queued:false}|{queued:true;notifyParent:number;batchId:string|null;holderHeld:boolean;task:LeaseNoticeTask|null};
    type LocalLeaseNoticeRow={notifyParent:number|null;batchId:string|null;holderHeld:number|boolean;
      taskId:string|null;taskParentId:string|null;taskChildId:string|null;taskModel:string|null;taskName:string|null};
    const parseLeaseNotice=(row:unknown):LeaseNoticeRow|undefined=>{
      if(!row||typeof row!=='object')return undefined;
      const value=row as Record<string,unknown>;
      if(value.queued===false)return {queued:false};
      const notifyParent=value.notifyParent,batchId=value.batchId,holderHeld=value.holderHeld;
      if(value.queued!==true||typeof notifyParent!=='number'||
        (batchId!==null&&typeof batchId!=='string')||typeof holderHeld!=='boolean')return undefined;
      let task:LeaseNoticeTask|null=null;
      if(value.task!==null&&value.task!==undefined){
        if(typeof value.task!=='object')return undefined;
        const entry=value.task as Record<string,unknown>;
        const id=entry.id,parentId=entry.parentId,childId=entry.childId??null,model=entry.model,name=entry.name??null;
        if(typeof id!=='string'||typeof parentId!=='string'||(childId!==null&&typeof childId!=='string')||
          typeof model!=='string'||(name!==null&&typeof name!=='string'))return undefined;
        task={id,parentId,childId:childId as string|null,model,name:name as string|null};
      }
      return {queued:true,notifyParent,batchId:batchId as string|null,holderHeld,task};
    };
    const leaseNotice=async(conflict:{taskId:string;roundId:string;holderTaskId:string}):Promise<LeaseNoticeRow|undefined>=>{
      if(this.file!==':memory:'){
        try{
          const rows=await rustRead<unknown>('task_index',{file:this.file,scope:'batch_dispatch',batchId:id,parentId,
            conflict:{roundId:conflict.roundId,taskId:conflict.taskId,holderTaskId:conflict.holderTaskId}});
          if(Array.isArray(rows)&&rows.length===1){
            const parsed=parseLeaseNotice(rows[0]);
            if(parsed)return parsed;
          }
        }catch{/* Old readers lack the narrow branch; use the local projection. */}
      }
      try{
        const row=this.database().prepare(`SELECT COALESCE(r.notifyParent,0) AS notifyParent,r.batchId,
            EXISTS(SELECT 1 FROM directory_claims WHERE taskId=?) AS holderHeld,
            t.id AS taskId,t.parentId AS taskParentId,t.childId AS taskChildId,t.model AS taskModel,t.name AS taskName
          FROM batches b
          JOIN batch_members m ON m.batchId=b.id AND m.parentId=b.parentId
          JOIN rounds r ON r.id=m.roundId AND r.taskId=m.taskId AND r.batchId=b.id
          JOIN tasks t ON t.id=m.taskId AND t.parentId=b.parentId AND t.hidden=0
          WHERE b.id=? AND b.parentId=? AND m.roundId=? AND m.taskId=?
            AND r.queueState='queued'
            AND r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=m.taskId)
          LIMIT 1`).get(conflict.holderTaskId,id,parentId,conflict.roundId,conflict.taskId) as LocalLeaseNoticeRow|undefined;
        if(!row)return {queued:false};
        return {queued:true,notifyParent:Number(row.notifyParent??0),batchId:row.batchId??null,holderHeld:!!row.holderHeld,
          task:typeof row.taskId==='string'?{
            id:row.taskId,parentId:row.taskParentId??'',childId:row.taskChildId??null,model:row.taskModel??'',name:row.taskName??null,
          }:null};
      }catch{return undefined;}
    };
    for(const conflict of leaseConflicts){
      if(!result.conflicts.has(conflict.roundId))continue;
      // Recheck just this conflict immediately before its notice: an earlier
      // member's dispatch may promote, cancel or complete it, and no batch
      // snapshot may be reused across awaits.
      const current=await leaseNotice(conflict);
      if(!current||current.queued!==true)continue;
      // The prospective holder may itself have been queued by Rust. Its
      // released lease must not generate a false urgent notice.
      if(leased.has(conflict.holderTaskId)&&!current.holderHeld){
        leaseReleased=true;
        continue;
      }
      let task=current.task;
      if(task&&!task.childId){
        const hint=this.bindingHints.get(task.id);
        if(hint)task={...task,childId:hint};
      }
      if(task)await this.notifyRoundBlocked(task,{id:conflict.roundId,notifyParent:current.notifyParent,batchId:current.batchId},'lease',conflict.reason);
    }
    // Settle dependency edges created by this batch: an external predecessor
    // that settled during dispatch now promotes (or cancels) its downstream
    // through the same gate as every later promotion.
    if(leaseReleased||planned.some(plan=>plan.deps.length))await this.promoteQueuedTasks().catch(()=>{/* the queue stays durable */});
    return this.batchSnapshot(id,parentId);
  }
  private async batchDispatchHeads(batchId:string,parentId:string):Promise<Array<{taskId:string;roundId:string;requestId:string;queueState:string|null;hasPromotionToken:boolean;notifyParent:number;batchId:string|null;dispatchCommand:string|null}>|undefined>{
    type Head={taskId:string;roundId:string;requestId:string;queueState:string|null;hasPromotionToken:boolean;notifyParent:number;batchId:string|null;dispatchCommand:string|null};
    const local=():Head[]=>{
      const rows=this.database().prepare(`SELECT m.taskId,m.roundId,r.requestId,r.queueState,
          (r.promotionToken IS NOT NULL AND r.promotionToken<>'') AS hasPromotionToken,
          COALESCE(r.notifyParent,0) AS notifyParent,r.batchId,
          CASE WHEN r.queueState IS NULL AND (r.promotionToken IS NULL OR r.promotionToken='')
                 AND m.dependsOn IS NOT NULL AND m.dependsOn NOT IN ('','[]')
               THEN r.dispatchCommand ELSE NULL END AS dispatchCommand
        FROM batches b
        JOIN batch_members m ON m.batchId=b.id AND m.parentId=b.parentId
        JOIN rounds r ON r.id=m.roundId AND r.taskId=m.taskId
        WHERE b.id=? AND b.parentId=? ORDER BY m.ordinal`).all(batchId,parentId) as unknown as Head[];
      return rows.map(row=>({...row,hasPromotionToken:!!row.hasPromotionToken,notifyParent:Number(row.notifyParent)}));
    };
    if(this.file===':memory:')return local();
    const valid=(rows:unknown):rows is Head[]=>Array.isArray(rows)&&rows.length>0&&rows.every((row:unknown)=>{
      if(!row||typeof row!=='object')return false;
      const value=row as Record<string,unknown>;
      return typeof value.taskId==='string'&&typeof value.roundId==='string'&&typeof value.requestId==='string'&&
        (value.queueState===null||typeof value.queueState==='string')&&
        typeof value.hasPromotionToken==='boolean'&&typeof value.notifyParent==='number'&&
        (value.batchId===null||typeof value.batchId==='string')&&
        (value.dispatchCommand===null||value.dispatchCommand===undefined||typeof value.dispatchCommand==='string');
    });
    try{
      const rows=await rustRead<unknown>('task_index',{file:this.file,scope:'batch_dispatch',batchId,parentId});
      if(valid(rows))return rows.map(row=>({...row,dispatchCommand:row.dispatchCommand??null,batchId:row.batchId??null}));
    }catch{/* Async reader failure must not strand committed members. */}
    // One narrow local snapshot of the same heads keeps admitted members
    // dispatchable even if the sidecar read failed after the commit.
    try{const rows=local();return rows.length?rows:undefined;}catch{return undefined;}
  }
  // Workflow recovery only needs the frozen binding. Reattaching a node must
  // not read member results, the global queue, or start a new dispatch.
  batchBinding(batchId:string,parentId:string,key:string,taskId?:string){
    if(!this.hasDatabase||this.closed)return undefined;
    if(this.file!==':memory:'){
      return (rustReadSync<{row?:{taskId:string;roundId:string}|null}>('task_grants_read',{file:this.file,action:'batchBinding',batchId,parentId,key,taskId:taskId??null})?.row??undefined);
    }
    return this.database().prepare(`SELECT m.taskId,m.roundId FROM batch_members m
      JOIN batches b ON b.id=m.batchId AND b.parentId=m.parentId
      WHERE m.batchId=? AND m.parentId=? AND (m.key=? OR m.taskId=?)
      ORDER BY CASE WHEN m.key=? THEN 0 ELSE 1 END,m.ordinal LIMIT 1`)
      .get(batchId,parentId,key,taskId??null,key) as {taskId:string;roundId:string}|undefined;
  }
  async batchBindings(items:Array<{batchId:string;parentId:string;key:string;taskId?:string}>){
    if(!items.length)return [];
    if(this.closed)throw Error('子任务服务已关闭');
    if(!this.hasDatabase)return items.map(()=>null);
    if(this.file===':memory:')return items.map(item=>this.batchBinding(item.batchId,item.parentId,item.key,item.taskId)??null);
    this.database();
    const rows=await rustRead<Array<{taskId:string;roundId:string}|null>>('task_index',{file:this.file,scope:'batch_bindings',items});
    if(this.closed)throw Error('子任务服务已关闭');
    if(!rows||rows.length!==items.length)throw Object.assign(Error('读取批次绑定失败'),{statusCode:503});
    return rows;
  }
  // DAG polling may reuse a persisted frozen-round projection only when it is
  // unambiguous without live evidence; null means authoritative inspect.
  async dagPollProjections(items:Array<{taskId:string;roundId:string;parentId?:string}>):Promise<Array<DagPollProjection|null>>{
    if(!items.length)return [];
    if(this.closed)throw Error('子任务服务已关闭');
    if(!this.hasDatabase||this.file===':memory:')return items.map(()=>null);
    this.database();
    const rows=await rustRead<Array<{
      taskId:string;roundId:string;requestId:string;state:string;writablePaths:string|null;
      result?:string|null;error?:string|null;localError?:string|null;queueReason?:string|null;
    }|null>>('task_index',{file:this.file,scope:'dag_polls',items});
    if(this.closed)throw Error('子任务服务已关闭');
    if(!Array.isArray(rows)||rows.length!==items.length)return items.map(()=>null);
    return items.map((item,index)=>{
      const row=rows[index];
      if(!row||row.taskId!==item.taskId||row.roundId!==item.roundId||typeof row.requestId!=='string')return null;
      if(this.dispatching.has(row.requestId))return null;
      const writablePaths=typeof row.writablePaths==='string'?row.writablePaths:null;
      if(row.state==='queued'){
        const queueReason=typeof row.queueReason==='string'&&row.queueReason?row.queueReason:undefined;
        return {taskId:item.taskId,roundId:item.roundId,state:'queued',writablePaths,...(queueReason?{queueReason}:{})};
      }
      if(row.state==='cancelled'){
        const localError=typeof row.localError==='string'&&row.localError?row.localError:undefined;
        return {taskId:item.taskId,roundId:item.roundId,state:'cancelled',writablePaths,result:'',error:localError||'已取消排队任务'};
      }
      if(row.state==='completed'||row.state==='failed'||row.state==='interrupted'){
        const result=typeof row.result==='string'?row.result:'';
        const error=typeof row.error==='string'&&row.error?row.error:undefined;
        return {taskId:item.taskId,roundId:item.roundId,state:row.state,writablePaths,result,...(error?{error}:{})};
      }
      return null;
    });
  }
  private projectedBatchLabel(row:Pick<NativeBatchMember,'label'|'taskName'|'firstCommand'|'roundCommand'>){
    return cleanTaskDisplayName(row.label)||cleanTaskDisplayName(row.taskName)||
      deriveTaskName(this.dispatchCommandText(row.firstCommand))||
      deriveTaskName(this.dispatchCommandText(row.roundCommand))||null;
  }
  private async readBatch(batchId:string,parentId:string,plan:boolean,knownVersion?:string){
    if(!this.hasDatabase||this.closed)throw Error('批次不存在或不属于当前会话');
    const revision=this.listingRevisionNow(),key=JSON.stringify([batchId,parentId,plan,knownVersion]);
    const cached=this.lastBatch?.key===key?this.lastBatch.batch:this.batchSummaries.get(key);
    if(cached)return cached;
    const groups=this.admissionPolicy().sharedGroups;
    return this.flight('batch:'+revision+':'+key,async()=>{
      const batch=await rustRead<NativeBatch|{missing:true}>('task_batch',{file:this.file,batchId,parentId,plan,knownVersion,sharedGroups:plan?undefined:groups});
      if(!batch)throw Object.assign(Error('读取批次快照失败'),{statusCode:503});
      if('missing' in batch)throw Error('批次不存在或不属于当前会话');
      if(!this.closed&&revision===this.listingRevisionNow()){
        if(batch.pool)this.poolSnapshot={revision,groups,counts:batch.pool};
        if(!batch.members.some(row=>row.firstCommand||row.roundCommand)){
          if(batch.mode!=='full'&&this.batchSummaries.size<32)this.batchSummaries.set(key,batch);
          // Full details are much larger than a plan. Keep at most one
          // completed batch and cap the combined result/error text at 2 Mi chars.
          if(batch.mode==='full'&&batch.receipt){
            const size=batch.members.reduce((n,row)=>n+(row.completion?.result?.length??0)+(row.completion?.error?.length??0)+(row.localError?.length??0),0)
              +batch.receipt.members.reduce((n,row)=>n+(row.result?.length??0)+(row.error?.length??0),0);
            if(size<=2*1024*1024)this.lastBatch={key,batch};
          }
        }
      }
      return batch;
    });
  }
  // Frozen member rounds and queue positions are from one read transaction.
  async batchSnapshot(batchId:string,parentId:string,knownVersion?:string):Promise<BatchSnapshot>{
    const batch=await this.readBatch(batchId,parentId,false,knownVersion);
    const concurrency=batch.pool?{...batch.pool,policy:this.admissionPolicy(),sampledAt:new Date().toISOString()}:undefined;
    const positions=new Map(concurrency?.queue.map(entry=>[entry.roundId,entry.queuePosition]));
    const members=batch.members.map(row=>{
      const round=row.matchedRound?row:undefined;
      let state='pending',result='',resultVersion:null|string=null,error:string|undefined;
      if(round?.queueState==='queued'||round?.queueState==='cancelled'){
        state=round.queueState;
        if(state==='cancelled')error=round.localError||'已取消排队任务';
      }else if(round?.completion){
        const completion=round.completion;
        state=completion.state;result=completion.result??'';error=completion.error;
        resultVersion=round.resultVersion??null;
      }else if(round?.localState)state=round.localState;
      else if(round)state=this.dispatching.has(round.requestId)?'starting':'running';
      return {taskId:row.taskId,roundId:row.roundId,ordinal:row.ordinal,label:this.projectedBatchLabel(row),model:row.model??'',state,result,resultVersion,...(error?{error}:{}),key:row.key??null,dependsOn:this.batchMemberDeps(row).map(dep=>dep.key??dep.taskId),afterTaskId:row.afterTaskId??null,
        ...(round?.queueState==='queued'||round?.queueState==='cancelled'?{queueReason:round.queueReason??null,queuePosition:positions.get(row.roundId)??round.queuePosition??null,queuedAt:round.queuedAt??null}:{})};
    });
    const labels=new Map(members.map(member=>[member.roundId,member.label]));
    const receipt=batch.receipt&&{...batch.receipt,members:batch.receipt.members.map(member=>({
      ...member,label:cleanTaskDisplayName(member.label)||labels.get(member.roundId)||null,
    }))};
    return {batchId,parentId,wakeOn:batch.wakeOn,delivery:batch.delivery,createdAt:batch.createdAt,members,
      ...(concurrency?{concurrency,orchestrationMetrics:this.orchestrationMetrics({batchId,parentThreadId:parentId})}:{}),
      ...(receipt?{receipt}:{})};
  }
  async batchWaitPlan(batchId:string,parentId:string):Promise<BatchWaitPlan>{
    const batch=await this.readBatch(batchId,parentId,true);
    const receipt=batch.receipt;
    return {batchId,wakeOn:batch.wakeOn,delivery:batch.delivery,createdAt:batch.createdAt,
      members:batch.members.map(row=>({taskId:row.taskId,roundId:row.roundId,ordinal:row.ordinal,label:this.projectedBatchLabel(row),key:row.key??null,dependsOn:this.batchMemberDeps(row).map(dep=>dep.key??dep.taskId),afterTaskId:row.afterTaskId??null})),
      ...(receipt?{receipt:{receiptId:receipt.receiptId,version:receipt.version,state:receipt.state,createdAt:receipt.createdAt,...(receipt.notifiedAt?{notifiedAt:receipt.notifiedAt}:{}),...(receipt.ackedAt?{ackedAt:receipt.ackedAt}:{})}}:{})};
  }
  /**
   * Explicit, idempotent acknowledgement of one result receipt version.
   *
   * Only the version the parent actually holds can be confirmed: an older
   * version never overwrites a newer result, a newer parameter never settles an
   * older unread one, and repeating the same acknowledgement is a no-op. The
   * historical single-task claim path (status/wait consumption) is untouched.
   */
  async ackReceipt(input:{receiptId:string;version:string;parentId:string}):Promise<BatchAck>{
    const receiptId=String(input.receiptId??'').trim(),version=String(input.version??'').trim(),parentId=String(input.parentId??'').trim();
    if(!receiptId||receiptId.length>256||/[\u0000-\u001f]/.test(receiptId))throw Error('回执编号无效');
    if(!version||version.length>128||/[\u0000-\u001f]/.test(version))throw Error('回执版本无效');
    if(!this.hasDatabase||this.closed)throw Error('回执不存在或已失效');
    this.database();
    type AckRow=RoundNoticeFields&{pending?:boolean};
    type AckReply={status:'acked';batchId?:string;settleBatch?:string|null;alreadyAcked:boolean;pending?:boolean;rows?:AckRow[]}
      |{error:string}|{status:'failed'};
    const reply=await rustTerminal({file:this.file,kind:'terminal',action:'ackReceipt',receiptId,version,parentId,now:new Date().toISOString()}) as unknown as AckReply|undefined;
    if(reply&&'error' in reply)throw Error(reply.error);
    if(!reply||reply.status==='failed')throw Object.assign(Error('写入回执确认状态失败'),{statusCode:503});
    const rows=reply.rows??[];
    const withdrawRow=(owner:string,row:AckRow,extra:string[])=>{
      const ids=[...extra,...this.notificationIdsForRound(row)];
      this.withdrawNotifications(owner,ids);
    };
    if(typeof reply.batchId==='string'){
      const batchId=reply.batchId;
      if(reply.alreadyAcked){
        this.port.suppressNotification?.(receiptId,parentId);
        return {receiptId,version,alreadyAcked:true,batchId,consumed:0};
      }
      if(reply.pending)this.recordWakeMetric('coalesced',{parentThreadId:parentId,batchId},`coalesced:${receiptId}`);
      this.port.suppressNotification?.(receiptId,parentId);
      for(const row of rows){
        const notificationId=row.notificationId||completionNotificationId(row.taskId,row.id,row.resultVersion??'');
        if(row.pending)this.recordWakeMetric('coalesced',{parentThreadId:parentId,batchId,taskId:row.taskId},`coalesced:${notificationId}`);
        withdrawRow(parentId,row,[notificationId]);
      }
      return {receiptId,version,alreadyAcked:false,batchId,consumed:rows.length};
    }
    const row=rows[0];
    if(!row)throw Error('回执不存在或已失效');
    const notificationId=row.notificationId||completionNotificationId(row.taskId,row.id,row.resultVersion??version);
    if(reply.alreadyAcked){
      withdrawRow(parentId,row,[receiptId]);
      return {receiptId,version,alreadyAcked:true,taskId:row.taskId,roundId:row.id};
    }
    if(row.pending)this.recordWakeMetric('coalesced',{parentThreadId:parentId,batchId:reply.settleBatch??null,taskId:row.taskId},`coalesced:${notificationId}`);
    withdrawRow(parentId,row,[notificationId]);
    // Claiming the last unconsumed member settles the batch receipt as
    // consumed (no lagging batch wake), exactly like a batch wait does.
    if(reply.settleBatch)void this.settleBatchBarrier(reply.settleBatch);
    return {receiptId,version,alreadyAcked:false,taskId:row.taskId,roundId:row.id};
  }
  // Compare two followups with their baseline. Unstructured or newly
  // changed evidence is not grounds for a stop, retry or reassignment.
  async acceptanceHint(taskId:string,roundId:string,result:string){
    const signature=(text:string)=>{
      const {gaps,checks}=receiptEvidence(text);
      if(!gaps.length)return;
      const refs=text.match(/[\w./-]+\.\w+:\d+|\b[0-9a-f]{7,40}\b/gi)??[];
      return JSON.stringify([gaps,checks,refs]);
    };
    const current=signature(result);
    if(!current)return;
    const match=(values:string[])=>{
      if(values.length!==2)return;
      for(const value of values)if(signature(value)!==current)return;
      return '同一验收缺口连续两轮未见新证据，请主控重判。';
    };
    if(this.file===':memory:'){
      const prior=this.database().prepare(`SELECT completion FROM rounds WHERE taskId=?
        AND rowid<(SELECT rowid FROM rounds WHERE taskId=? AND id=?) ORDER BY rowid DESC LIMIT 2`)
        .all(taskId,taskId,roundId) as Round[];
      const values:string[]=[];
      for(const row of prior){
        const last=this.persistedCompletion(row);
        if(!last)return;
        values.push(typeof last.result==='string'?last.result:'');
      }
      return match(values);
    }
    let prior:{result:string|null}[]|undefined;
    try{prior=await rustRead<{result:string|null}[]>('task_index',{file:this.file,scope:'acceptance',taskId,roundId});}catch{return;}
    if(!Array.isArray(prior))return;
    const values:string[]=[];
    for(const row of prior){
      if(!row||typeof row.result!=='string')return;
      values.push(row.result);
    }
    return match(values);
  }
  private persistedCompletion(round:Round){
    if(!round.completion)return undefined;
    try{return JSON.parse(round.completion) as CrossHarnessCompletion;}catch{return undefined;}
  }
  // Report the observed time: queued callbacks cannot predict provider cache expiry.
  private reuseHint(activity:(string|null|undefined)[]){
    const times:string[]=[];
    for(const [index,stamp] of activity.entries()){
      const seen=Date.parse(stamp??'');
      if(!Number.isFinite(seen))continue;
      const ordinal=activity.length>1?'#'+(index+1)+' ':'';
      times.push(ordinal+new Date(seen).toTimeString().slice(0,8));
    }
    if(times.length)return '最近模型活动（网关本地时间）'+times.join('、');
  }
  private batchReceiptText(receipt:BatchReceipt){
    const rows=receipt.members.map(member=>{
      const raw=[member.error,member.result].filter(Boolean).join('\n');
      const {label}=receiptEvidence(raw);
      const priority=member.state!=='completed'||member.error?0:label==='自报验证'?2:1;
      const name=(member.label||'').replace(/[\r\n·\[\]]/g,' ').trim().slice(0,16);
      const body=compactSubagentResult(raw,priority===2?62:225).text.replace(/\s+/g,' ').trim();
      return {priority,line:`#${member.ordinal+1} ${name}·${member.state}[${label}]：${body||'无结果'}`};
    });
    return fitReceiptLines(rows.sort((a,b)=>a.priority-b.priority).map(row=>row.line),1200);
  }
  private publishBatchReceiptEvent(receipt:BatchReceipt,activity:Map<string,ReceiptActivity>){
    const members=receipt.members.map(m=>{
      const counts=activity.get(m.roundId);
      return {roundId:m.roundId,name:m.label||('子任务 '+(m.ordinal+1)),
        ...(counts?.inputTokens!=null?{inputTokens:counts.inputTokens,cachedInputTokens:counts.cachedInputTokens??undefined}:{})};
    });
    this.publishRuntimeEvent({
      type:'tool.completed',threadId:receipt.parentId,itemId:`subagent-batch:${receipt.batchId}`,title:'批次已完成',
      status:receipt.state==='completed'?'ok':receipt.state==='interrupted'?'cancelled':'error',
      detail:[`批次：${receipt.batchId}`,`回执：${receipt.id}`,`成员：${receipt.members.length} 项已全部结束`,'结果摘要：',this.batchReceiptText(receipt)].join('\n'),
      subagentReceipt:{...(members.some(m=>m.inputTokens!=null)?{members}:{}),taskId:receipt.batchId,roundId:receipt.id,state:receipt.state==='completed'?'completed':receipt.state==='interrupted'?'interrupted':'failed',version:receipt.version},
    });
  }
  // Bounded self-reported handoff per finished batch member, published
  // through the deterministic handoff node (pure registry publish: no
  // command, diff or git execution). Scope is the batch, producer is the
  // member's real task id, the artifact id is frozen to the member round,
  // and an existing artifact makes every replay a no-op. Members that
  // never started (cancelled while queued) have no self-report to publish.
  private async publishBatchHandoffs(batchId:string,parentId:string,members:BarrierMember[]){
    const artifacts=this.port.artifacts;
    if(!artifacts||this.closed)return;
    const scopeKey=batchScopeKey(batchId);
    const pending=members.filter(member=>member.state!=='cancelled');
    // Already-published handoffs are read once, in batch, for existence
    // only; locations for members still to publish follow in one batch
    // (files/contracts only). Both reads hit the same persisted rows on a
    // restarted or replayed settle, keeping the expectedRevision:0
    // publish below idempotent.
    const published=await artifacts.getManyAsync(
      pending.map(member=>({scopeKey,artifactId:`handoff:${member.roundId}`})),
      {projection:'exists'},
    ).catch(()=>undefined);
    const locationRequests:{task:{parentId:string;projectPath:string};roundId:string}[]=[];
    for(const [index,member] of pending.entries()){
      const projectPath=member.projectPath;
      if(member.state==='completed'&&projectPath&&!(published&&published[index]))
        locationRequests.push({task:{parentId,projectPath},roundId:member.roundId});
    }
    const locationsList=this.contextBoard&&locationRequests.length
      ?await this.contextBoard.handoffsAsync(locationRequests).catch(()=>undefined):undefined;
    const locationsByRound=new Map<string,{files:string[];contracts:string[]}>();
    if(locationsList)locationRequests.forEach((request,index)=>locationsByRound.set(request.roundId,locationsList[index]));
    for(const [index,member] of pending.entries()){
      try{
        const artifactId=`handoff:${member.roundId}`;
        if(published?published[index]:await artifacts.getAsync(scopeKey,artifactId))continue;
        if(!member.projectPath)continue;
        const task={id:member.taskId,parentId,projectPath:member.projectPath};
        const body=(member.result||member.error||'').replace(/\s+/g,' ').trim().slice(0,480);
        const summary=body?`[自报] ${body}`:`[自报] ${this.projectedBatchLabel(member)||task.id} ${member.state}`;
        const locations=member.state==='completed'
          ?locationsByRound.get(member.roundId)??await this.contextBoard?.handoffAsync(task,{id:member.roundId})
          :undefined;
        await runDeterministicNode({id:`batch-handoff:${member.roundId}`,type:'handoff',handoff:{mode:'publish',scopeKey,artifactId,producerTaskId:task.id,summary,files:locations?.files??[],contracts:locations?.contracts??[],verification:{source:'subagent_self_report',state:member.state,roundId:member.roundId},expectedRevision:0}},{artifactRegistry:artifacts,holderTaskId:task.id,cwd:task.projectPath});
      }catch{/* the artifact board never blocks barrier settlement */}
    }
  }
  private async settleBatchBarrier(batchId:string){
    if(this.closed||!this.hasDatabase)return;
    // A concurrent terminal read must not return before its member has
    // participated in the barrier. Join the current pass and its rerun.
    const active=this.batchSettling.get(batchId);
    if(active){active.again=true;return active.pending;}
    const entry={again:false,pending:Promise.resolve()};
    this.batchSettling.set(batchId,entry);
    entry.pending=(async()=>{
      try{
        do{
          entry.again=false;
          await this.settleBatchBarrierOnce(batchId,entry);
        }while(!this.closed&&entry.again);
      }finally{this.batchSettling.delete(batchId);}
    })();
    return entry.pending;
  }
  private async settleBatchBarrierOnce(batchId:string,entry:{again:boolean}){
    const plan=await rustBarrier(this.file,batchId,'plan',{alert:!!this.port.notifyParent,expired:new Date(Date.now()-batchClaimMs).toISOString()}) as
      |{status:'ready'|'partial';parentId:string;members:BarrierMember[]}
      |{status:'existing';parentId:string;pending:string|null;delivery:BatchDelivery;unread:boolean}
      |{status:'idle'}|{status:'failed'}|undefined;
    if(this.closed||!plan||plan.status==='idle'||plan.status==='failed')return;
    const parentId=plan.parentId;
    const barrierAction=(phase:number,deliverable:boolean,wasActive=false,passive=false,urgent=false,pending?:string|null)=>
      gatewayPolicy.parent_barrier_action(phase,+deliverable,+wasActive,+!!this.port.parentActive?.(parentId),+passive,+urgent,
        pending?Date.now()-Date.parse(pending):NaN,parentWakeTimeoutMs);
    if(plan.status==='existing'&&barrierAction(BarrierPhase.Existing,plan.unread&&!!plan.pending,false,
      plan.delivery==='passive_then_barrier',false,plan.pending)===BarrierAction.Ignore)return;
    if(plan.status==='partial'){
      const fatal=plan.members.find(m=>parentCompletionUrgency(m.state,m.error)==='urgent');
      if(!fatal||!this.port.notifyParent||barrierAction(BarrierPhase.Partial,true,false,false,true)!==BarrierAction.Proceed)return;
      const now=new Date().toISOString();
      const result=await rustBarrier(this.file,batchId,'alert',{parentId,roundId:fatal.roundId,version:fatal.resultVersion,now,expired:new Date(Date.now()-batchClaimMs).toISOString()}) as
        {status:string;notice?:CrossHarnessCompletion}|undefined;
      if(this.closed)return;
      if(result?.status==='changed'){entry.again=true;return;}
      const notice=result?.notice;
      if(!notice)return;
      try{
        if(barrierAction(BarrierPhase.Partial,await this.shouldDeliverNotification(notice.id),false,false,true)===BarrierAction.Proceed){
          await this.port.notifyParent({...notice,error:`批次 ${batchId} 尚未全部结束；${notice.error||'子任务发生致命错误'}`});
          if(!this.closed&&!await this.shouldDeliverNotification(notice.id))this.port.suppressNotification?.(notice.id,parentId);
          return;
        }
      }catch{/* release this claim only; an actual delivery stamp always wins */}
      if(!this.closed)await rustBarrier(this.file,batchId,'release',{roundId:notice.roundId,version:notice.version,claim:now});
      return;
    }
    let members:BatchReceiptMember[]|undefined;
    let urgent=false;
    if(plan.status==='ready'){
      urgent=plan.members.some(m=>parentCompletionUrgency(m.state,m.error)==='urgent');
      members=plan.members.map(m=>({taskId:m.taskId,roundId:m.roundId,ordinal:m.ordinal,label:this.projectedBatchLabel(m),state:m.state,
        resultVersion:m.resultVersion,result:compactSubagentResult(m.result||'',4000).text,...(m.error?{error:m.error.slice(0,1000).replace(/[\uD800-\uDBFF]$/,'')}:{})}));
      await this.publishBatchHandoffs(batchId,parentId,plan.members);
      if(this.closed)return;
    }
    const active=!!this.port.parentActive?.(parentId);
    const time=Date.now(),claim=new Date(time).toISOString();
    const result=await rustBarrier(this.file,batchId,'settle',{parentId,members,urgent,active,callback:!!this.port.notifyParent,
      now:claim,expired:new Date(time-batchClaimMs).toISOString(),due:new Date(time-parentWakeTimeoutMs).toISOString()}) as
      {status:string;id:string;progress:boolean;suppress:string[];outcome?:string;receipt?:BatchReceipt;activity:ReceiptActivity[];publish?:boolean;notify?:boolean;errors?:string[]}|undefined;
    if(!result||this.closed)return;
    if(result.status==='changed'){entry.again=true;return;}
    if(result.status!=='settled')return;
    if(result.progress)this.notifyProgress(parentId);
    for(const id of result.suppress)this.port.suppressNotification?.(id,parentId);
    const scope={parentThreadId:parentId,batchId};
    if(result.outcome==='consumed')this.recordWakeMetric('coalesced',scope,`coalesced:${result.id}`);
    const receipt=result.receipt;
    if(!receipt)return;
    const activity=new Map(result.activity.map(row=>[row.roundId,row]));
    if(result.publish)this.publishBatchReceiptEvent(receipt,activity);
    if(!result.notify||!this.port.notifyParent)return;
    const {id,version}=receipt;
    urgent=urgent||!!result.errors?.some(error=>parentCompletionUrgency('failed',error)==='urgent');
    const finish=(action:'defer'|'sent'|'failed',error?:string)=>rustBarrier(this.file,batchId,action,{claim,id,version,error,now:new Date().toISOString()});
    // Never enqueue a stale claim after an intervening ack, final member wait
    // or transition back to a busy parent.
    if(barrierAction(BarrierPhase.Claimed,await this.shouldDeliverNotification(id),active,receipt.delivery==='passive_then_barrier',urgent)===BarrierAction.Defer){
      await finish('defer');
      entry.again=true;
      return;
    }
    try{
      await this.port.notifyParent({id,taskId:batchId,roundId:id,parentId,childId:null,model:'batch',state:receipt.state,
        reuseHint:this.reuseHint(receipt.members.map(m=>activity.get(m.roundId)?.lastModelAt)),result:this.batchReceiptText(receipt),version,...(urgent?{urgency:'urgent' as const}:{})});
    }catch(error){
      if(!this.closed)await finish('failed',String(error instanceof Error?error.message:error).slice(0,500));
      return;
    }
    if(this.closed)return;
    if(barrierAction(BarrierPhase.Enqueued,await this.shouldDeliverNotification(id))===BarrierAction.WithdrawAndDefer){
      this.port.suppressNotification?.(id,parentId);
      await finish('defer');
      entry.again=true;
      return;
    }
    const saved=await finish('sent') as {status:string}|undefined;
    if(this.closed)return;
    if(saved?.status==='recorded')this.recordWakeMetric('delivered',scope,`delivered:${id}`);
    else if(!await this.shouldDeliverNotification(id))this.port.suppressNotification?.(id,parentId);
  }
  // One approval notice per blocked round: a barrier batch must not sit
  // silently until every sibling finishes while one member waits for the
  // user, and a single task blocked on approval must reach its parent too.
  // The runtime event is the live-only visibility half (unchanged for
  // batches); the urgent callback notice below is the wake half, deduped
  // by the round's durable stamp and suppressed by the delivery gate once
  // the approval clears.
  private async noteRoundBlocked(task:NoticeTask,round:Pick<Round,'id'|'batchId'|'notifyParent'|'approvalNoticeAt'>,state:string){
    if(this.closed)return;
    const parentQuestion=task.childId?this.port.parentQuestion?.(task.childId):undefined;
    const title=parentQuestion?'子代理请示父会话':state==='waiting_approval'?'子任务等待审批':'子任务需要处理';
    try{
      if(round.batchId){
        const notice=await rustTerminal({file:this.file,kind:'terminal',notice:'batchBlocked',batchId:round.batchId,roundId:round.id,state,now:new Date().toISOString()}) as unknown as {status:string}|undefined;
        if(notice?.status==='written'){
          this.publishRuntimeEvent({
            type:'tool.completed',threadId:task.parentId,itemId:`subagent-batch-blocked:${task.id}`,
            title,status:'ok',
            detail:[`子任务：${task.id}`,`轮次：${round.id}`,`批次：${round.batchId}`].join('\n'),
            messageSource:{kind:'thread',threadId:task.childId||task.id,name:this.effectiveTaskName(task)||'子代理'},
          });
        }
      }else if(!round.approvalNoticeAt){
        this.publishRuntimeEvent({
          type:'tool.completed',threadId:task.parentId,itemId:`subagent-blocked:${task.id}`,
          title,status:'ok',
          detail:[`子任务：${task.id}`,`轮次：${round.id}`].join('\n'),
          messageSource:{kind:'thread',threadId:task.childId||task.id,name:this.effectiveTaskName(task)||'子代理'},
        });
      }
    }catch{/* a notice must never block the read it describes */}
    await this.notifyRoundBlocked(task,round,'approval',state==='waiting_approval'?'子任务正在等待审批处理，请决定是否批准或调整任务。':'子任务需要处理，请查看其状态。',parentQuestion);
  }
  // ---- Workflow run steps --------------------------------------------------
  // A workflow step is a real assistant session the local console started, not a
  // dispatched subagent. Two facts must never be supplied by a caller:
  //   * its identity — only the gateway's own thread id, taken at launch;
  //   * its scope — only the intent this gateway persisted before dispatching it.
  //
  // So a run is created in two steps. `intendWorkflowStep` runs in the trusted
  // local start route before the step is dispatched and records run/node/request
  // with no child id at all. `bindWorkflowStep` runs when that request's session
  // is created and attaches the gateway's own thread id. A session that has no
  // intent is not a workflow step and gets no peer surface (fail closed), which
  // is also why an arbitrary existing thread id can never be bound: naming one
  // does not produce an intent.
  //
  // Scope rules, all derived instead of supplied:
  //   - the parent is the run: two runs in one project never see each other,
  //   - the project is the one the intent recorded, canonicalized here,
  //   - one node has one session; a different thread id is an identity conflict.
  // Nested tasks use the real step session as parent, never the run scope.
  workflowRunScope(runId:string){return 'workflow-run:'+runId;}
  private workflowTaskId(runId:string,nodeId:string){
    // Stable across restarts so a re-submitted step re-uses one identity.
    const hex=createHash('sha256').update(`workflow-step\0${runId}\0${nodeId}`).digest('hex');
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
  }
  private workflowIds(input:{runId:string;nodeId:string;requestId:string}){
    const runId=input.runId.trim(),nodeId=input.nodeId.trim(),requestId=input.requestId.trim();
    for(const [label,value,max] of [['runId',runId,256],['nodeId',nodeId,256],['requestId',requestId,160]] as const){
      if(!value||value.length>max||/[\u0000-\u001f]/.test(value))throw Error(`工作流步骤参数无效：${label}`);
    }
    return {runId,nodeId,requestId};
  }
  workflowRunClosed(runId:string){
    if(!this.hasDatabase||this.closed)return false;
    if(this.file!==':memory:'){
      return Boolean(rustReadSync<{closed?:boolean}>('task_grants_read',{file:this.file,action:'workflowRunClosed',runId})?.closed);
    }
    const row=this.database().prepare('SELECT closedAt FROM workflow_runs WHERE runId=?').get(runId) as {closedAt:string|null}|undefined;
    return Boolean(row?.closedAt);
  }
  // The run's current generation (1 until an explicit reopen increments it).
  // Read-only counterpart of workflowRunClosed for consumers that must reject
  // artifacts recorded under an older generation; undefined when the run is
  // unknown here or no database exists yet, never a guessed number.
  workflowRunGeneration(runId:string):number|undefined{
    if(!this.hasDatabase||this.closed)return undefined;
    try{
      if(this.file!==':memory:'){
        const g=rustReadSync<{generation?:number|null}>('task_grants_read',{file:this.file,action:'workflowRunGeneration',runId})?.generation;
        return typeof g==='number'?g:undefined;
      }
      const row=this.database().prepare('SELECT generation FROM workflow_runs WHERE runId=?').get(runId) as {generation:number}|undefined;
      return row?row.generation:undefined;
    }catch{return undefined;}
  }
  /**
   * Record that this request is a workflow step of `runId`/`nodeId`. Written by
   * the trusted local start route before dispatch, so the later launch can prove
   * the scope came from the gateway and not from the caller of the session API.
   * Idempotent per request: a repeated submit keeps the first trusted values.
   */
  private async workflowWrite<T>(action:string,input:Record<string,unknown>){
    this.database();
    return this.mailWriter.mailbox<T>({...input,op:'workflowBinding',action,now:new Date().toISOString()});
  }
  async intendWorkflowStep(input:{runId:string;nodeId:string;requestId:string;projectPath:string;model:string;effort?:string;permission:'auto'|'full';title?:string}){
    const {runId,nodeId,requestId}=this.workflowIds(input);
    const projectPath=canonicalPath(input.projectPath),taskId=this.workflowTaskId(runId,nodeId);
    await this.workflowWrite('intendStep',{...input,runId,nodeId,requestId,projectPath,taskId,title:input.title??nodeId});
    return {taskId,parentId:this.workflowRunScope(runId)};
  }
  bindWorkflowStep(input:{runId:string;nodeId:string;requestId:string;threadId:string}){
    return this.bindWorkflowStepReceipt({...this.workflowIds(input),threadId:input.threadId});
  }
  // Only accept the host's thread-created receipt. Rust rechecks the run and
  // the attempt under the writer lock before moving the session address.
  async bindWorkflowStepReceipt(input:{requestId:string;threadId:string;runId?:string;nodeId?:string},includeCoordinator=false){
    const requestId=input.requestId.trim(),threadId=input.threadId.trim();
    if(!requestId||requestId.length>160)throw Error('工作流绑定参数无效：requestId');
    if(!this.hasDatabase||this.closed)return undefined;
    if(!threadId||threadId.length>256||/[\u0000-\u001f]/.test(threadId))throw Error('工作流绑定参数无效：threadId');
    const result=await this.workflowWrite<{taskId?:string;parentId:string;title?:string}>(
      includeCoordinator?'bind':'bindStep',{...input,requestId,threadId});
    if(!result.taskId)return undefined;
    this.linksCache=undefined;
    if(!this.closed){
      if(result.title)this.nameThread(threadId,cleanTaskDisplayName(result.title)||result.title);
      this.ensurePeerMonitor();
    }
    return {taskId:result.taskId,parentId:result.parentId};
  }
  private workflowCoordinatorIds(input:{workflowId:string;requestId?:string;threadId?:string}){
    const workflowId=input.workflowId.trim();
    if(!workflowId||workflowId.length>256||/[\u0000-\u001f]/.test(workflowId))throw Error('工作流规划参数无效：workflowId');
    let requestId:string|undefined;
    if(input.requestId!==undefined){
      requestId=input.requestId.trim();
      if(!requestId||requestId.length>160||/[\u0000-\u001f]/.test(requestId))throw Error('工作流规划参数无效：requestId');
    }
    let threadId:string|undefined;
    if(input.threadId!==undefined){
      threadId=input.threadId.trim();
      if(!threadId||threadId.length>256||/[\u0000-\u001f]/.test(threadId))throw Error('工作流规划参数无效：threadId');
    }
    return {workflowId,requestId,threadId};
  }
  /**
   * Record a local workflow planning turn intent before launch so the host's
   * `thread-created` callback binds `workflowId -> threadId` authoritatively.
   */
  async intendWorkflowCoordinator(input:{workflowId:string;requestId:string;projectPath:string}){
    const {workflowId,requestId}=this.workflowCoordinatorIds(input);
    const projectPath=canonicalPath(input.projectPath);
    if(!projectPath)throw Error('新建工作流规划需要项目目录');
    await this.workflowWrite('intendCoordinator',{workflowId,requestId,projectPath});
    return {workflowId,requestId:requestId!,projectPath};
  }
  private readLegacyWorkflowCoordinator(input:{workflowId:string;threadId:string;projectPath:string;legacyDbPath?:string}){
    const dbFile=input.legacyDbPath??path.join(codexHome(),'codexmate','local-console','workflow-studio','workflow-studio.sqlite');
    if(!existsSync(dbFile))return undefined;
    try{
      const res=rustReadSync<{found?:boolean;projectPath?:string|null;coordinatorThreadId?:string|null}>('legacy_links',{
        mode:'legacy_workflow_coordinator',
        file:dbFile,
        workflowId:input.workflowId,
        threadId:input.threadId,
      });
      if(!res?.found||!res.projectPath||res.coordinatorThreadId!==input.threadId)return undefined;
      if(!this.sameProject(input.projectPath,res.projectPath))return undefined;
      return {projectPath:canonicalPath(res.projectPath)};
    }catch{
      return undefined;
    }
  }
  /**
   * Verify that `threadId` belongs to `workflowId` and the same canonical
   * project. Falls back once to the existing WorkflowStudio SQLite table for
   * pre-upgrade coordinators; ordinary hidden threads without an exact workflow
   * binding are never adopted.
   */
  verifyWorkflowCoordinator(input:{workflowId:string;threadId:string;projectPath:string;legacyDbPath?:string}){
    const {workflowId,threadId}=this.workflowCoordinatorIds(input);
    const projectPath=canonicalPath(input.projectPath);
    if(!projectPath)throw Error('工作流规划续接需要提供原项目目录');
    this.database();
    let isChild=false,owned:{workflowId:string;threadId:string;projectPath:string}|undefined,otherOwner:{workflowId:string}|undefined;
    if(this.file!==':memory:'){
      const checked=rustReadSync<{isChild?:boolean;owned?:{workflowId:string;threadId:string;projectPath:string}|null;otherOwner?:string|null}>('task_grants_read',{file:this.file,action:'verifyWorkflowCoordinator',workflowId,threadId:threadId!});
      isChild=checked?.isChild===true;
      owned=checked?.owned??undefined;
      otherOwner=checked?.otherOwner?{workflowId:checked.otherOwner}:undefined;
    }else{
      const db=this.database();
      isChild=Boolean(db.prepare('SELECT 1 FROM tasks WHERE childId=? LIMIT 1').get(threadId!));
      if(!isChild){
        owned=db.prepare('SELECT workflowId,threadId,projectPath FROM workflow_coordinators WHERE workflowId=?').get(workflowId) as {workflowId:string;threadId:string;projectPath:string}|undefined;
        if(!owned)otherOwner=db.prepare('SELECT workflowId FROM workflow_coordinators WHERE threadId=?').get(threadId!) as {workflowId:string}|undefined;
      }
    }
    if(isChild){
      throw Error('该会话属于工作流步骤或子代理，不能作为规划协调器');
    }
    if(owned){
      if(owned.threadId!==threadId!)throw Error('工作流规划会话不匹配，请重新开始规划');
      if(!this.sameProject(projectPath,owned.projectPath))throw Error('工作流规划项目目录不匹配');
      return {workflowId,threadId:threadId!,projectPath:owned.projectPath,migrated:false};
    }
    if(otherOwner&&otherOwner.workflowId!==workflowId){
      throw Error('该规划会话属于其他工作流');
    }
    const legacy=this.readLegacyWorkflowCoordinator({workflowId,threadId:threadId!,projectPath,legacyDbPath:input.legacyDbPath});
    if(!legacy)throw Error('工作流规划会话未登记或已失效，请重新开始规划');
    return {workflowId,threadId:threadId!,projectPath:legacy.projectPath,migrated:true};
  }
  async adoptLegacyWorkflowCoordinator(input:{workflowId:string;threadId:string;projectPath:string}){
    const {workflowId,threadId}=this.workflowCoordinatorIds(input);
    const projectPath=canonicalPath(input.projectPath);
    if(!projectPath)throw Error('工作流规划项目目录无效');
    await this.workflowWrite('adopt',{workflowId,threadId,projectPath});
  }
  /**
   * Wait, briefly and exactly, for a step's binding to exist.
   *
   * A step's first turn can call a peer tool before the gateway has processed the
   * host's `thread-created` message. The wait is bounded and reads the row that
   * the trusted event writes; it never accepts an identity from the caller, so a
   * wrong or invented child id simply keeps failing.
   */
  async awaitPeerLinked(childId:string,timeoutMs=2_000){
    if(typeof childId!=='string'||!childId)return undefined;
    const deadline=Date.now()+Math.max(0,timeoutMs);
    for(;;){
      if(this.hasDatabase&&!this.closed){
        try{
          const row=this.taskForChild(childId);
          if(row){this.linksCache=undefined;return row;}
        }catch{/* A busy database is retried until the deadline. */}
        // A gateway-hosted ordinary session needs no task row to be linked:
        // presence in the trusted host registry is its binding.
        if(this.liveSessionById(childId))return undefined;
      }
      if(Date.now()>=deadline)return undefined;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  }
  // A single step stops accepting peer messages. Used when a step is superseded
  // before its run ends; the run's own close below is the normal path.
  async releaseWorkflowNode(runId:string,nodeId:string){
    const result=await this.workflowWrite<{released:boolean}>('release',{runId,nodeId});
    if(result.released)this.linksCache=undefined;
    return result;
  }
  /**
   * Resolve trusted submit options for an internal cross-harness dispatch.
   * Only an active, non-hidden workflow step binding inside an open run in the
   * same canonical project may receive workflowPeer + nativeAgy + hidden lookup;
   * ordinary subagents keep their plain subagentPolicy untouched.
   */
  workflowPeerSubmitOptions(command:{threadId?:string;projectPath?:string},subagentPolicy?:SubagentPolicy):{
    subagentPolicy?:SubagentPolicy;
    nativeAgy?:true;
    workflowPeer?:{runId:string;nodeId:string};
    allowHiddenWorkflowThread?:true;
  }|SubagentPolicy|undefined{
    const threadId=command.threadId?.trim();
    if(!threadId)return subagentPolicy;
    const cached=this.linked(threadId);
    if(!cached)return subagentPolicy;
    const current=this.task(cached.id);
    if(!current?.workflowRunId||!current.workflowNodeId)return subagentPolicy;
    if(current.childId!==threadId||current.hidden!==0||this.workflowRunClosed(current.workflowRunId)){
      throw Error('工作流步骤或运行已关闭，不能继续派发');
    }
    if(!command.projectPath||!this.sameProject(command.projectPath,current.projectPath)){
      throw Error('工作流步骤项目目录不匹配');
    }
    return {
      ...(subagentPolicy?{subagentPolicy}:{}),
      nativeAgy:true,
      workflowPeer:{runId:current.workflowRunId,nodeId:current.workflowNodeId},
      allowHiddenWorkflowThread:true,
    };
  }
  /**
   * The run reached a terminal state. Every step it owned stops being an address,
   * and traffic still queued inside the run is settled now instead of waiting for
   * a wake-up that must never happen: a composed run cannot leave a message that
   * might be delivered hours later.
   *
   * When `whenIdle` is true (used only after all steps completed normally), a
   * keep addresses open for outstanding follow-ups and valid same-run
   * mailbox asks. Reading a question is not handling it.
   */
  async closeWorkflowRun(runId:string,options?:{whenIdle?:boolean}){
    const id=runId.trim();
    if(!id||id.length>256)throw Error('运行编号无效');
    this.database();
    const {closed,pending,pendingCount,released,settled}=await this.mailWriter.dispatch<{
      closed:boolean;pending:boolean;pendingCount:number;released:boolean;settled:number
    }>({step:'closeRun',run:id,whenIdle:options?.whenIdle,generation:this.workflowRunGeneration(id)??1});
    if(closed)this.linksCache=undefined;
    return {closed,pending,pendingCount,released,settled};
  }
  /**
   * Explicitly reactivate an ended run for a trusted local retry. Keeps
   * preserved completed steps addressable, clears and hides reset steps, and
   * tombstones old intents of reset steps so late receipts or replays stay dead.
   * Replaying the same retryId within its live generation is idempotent, while
   * stale replays across a newer close or retry are refused.
   */
  async reopenWorkflowRun(runId:string,input:{retryId:string;keepNodeIds?:string[];resetNodeIds?:string[]}){
    const id=runId.trim();
    if(!id||id.length>256)throw Error('运行编号无效');
    const retryId=typeof input?.retryId==='string'?input.retryId.trim():'';
    if(!retryId||retryId.length>160||/[\u0000-\u001f]/.test(retryId))throw Error('重试控制编号无效');
    const resetSet=new Set((input.resetNodeIds??[]).map(value=>value.trim()).filter(Boolean));
    const keepSet=new Set((input.keepNodeIds??[]).map(value=>value.trim()).filter(value=>Boolean(value)&&!resetSet.has(value)));
    const reopenFingerprint=fingerprint({runId:id,keepNodeIds:[...keepSet].sort(),resetNodeIds:[...resetSet].sort()});
    this.database();
    const {result}=await this.mailWriter.dispatch<{result:{reopened:boolean;generation:number;restored:number;reset:number}}>({
      step:'reopenRun',run:id,retryId,fingerprint:reopenFingerprint,keep:[...keepSet],reset:[...resetSet]
    });
    this.linksCache=undefined;
    return result;
  }
  // The run's real peer traffic, mapped onto node ids. Only rows with a delivery
  // credential are projected; a queued or failed message never becomes a trace.
  async workflowRunMessages(runId:string,limit=64){
    if(!this.hasDatabase||this.closed)return [];
    this.database();
    const {rows}=await this.mailWriter.mailbox<{rows:(RawWorkflowMessage&{kind:PeerMessageKind;state:string})[]}>({
      op:'workflowHistory',id:runId,limit:Math.max(1,Math.min(200,Math.trunc(limit)||64))
    });
    return rows;
  }

  async addPeerGrant(input:{firstTaskId:string;secondTaskId:string;maxMessages:number}){
    return (await this.createPeerGrant(input,false)).grant;
  }

  // The grant a human-confirmed Huddle group creates for one member pair.
  // Unlike the cross-project grant above, group members may share one
  // project (the console grant exists to bridge projects; a group in one
  // repo still needs its own authorization when the members have different
  // parents). Everything else is identical: both sides must be eligible
  // participants with bound sessions, the row records both canonical
  // projects and child ids, matchesGrant re-validates on every send, and
  // revokePeerGrant closes it. `created` is false when a matching grant
  // already exists (for example an independent console grant): the group
  // must not record that id as group-created, or dissolving the group would
  // revoke an authorization it did not create.
  addHuddlePeerGrant(input:{firstTaskId:string;secondTaskId:string;maxMessages:number}){
    return this.createPeerGrant(input,true);
  }

  private async grantCandidates(pairs:readonly [string,string][]){
    if(this.file===':memory:')return (left:PeerParticipant,right:PeerParticipant)=>
      this.grantsFor(left.id).find(g=>this.matchesGrant(g,left,right))?.id;
    const byPair=new Map<string,PeerGrant[]>();
    const key=(a:string,b:string)=>a<b?a+'\0'+b:b+'\0'+a;
    const rows=pairs.length?await rustRead<PeerGrant[]>('huddle_bus',{file:this.file,mode:'grant_pairs',pairs}):[];
    if(this.closed||!Array.isArray(rows))throw Object.assign(Error('读取会话授权失败'),{statusCode:503});
    for(const row of rows){
      const pair=key(row.leftId,row.rightId);
      const prior=byPair.get(pair);
      if(prior)prior.push(row);else byPair.set(pair,[row]);
    }
    return (left:PeerParticipant,right:PeerParticipant)=>byPair.get(key(left.id,right.id))?.find(g=>this.matchesGrant(g,left,right))?.id;
  }

  // Resolve a live address once per member, not once for every pair. The
  // writer rechecks any existing grant and commits it with the group.
  async prepareGroupGrants(pairs:GroupGrantPair[]){
    this.database();
    const members=new Map<string,{peer:PeerParticipant;project:string;direct:boolean}>();
    const resolve=(id:string,child:string)=>{
      let member=members.get(id);
      if(!member){
        const peer=this.participantById(id);
        if(!peer||!peer.childId||!this.grantEligible(peer))throw Error('双方需要已建立会话的本地子任务或网关托管活动会话，并且具有可强制执行的项目目录权限');
        member={peer,project:canonicalPath(peer.projectPath),direct:this.directMain(peer)};
        members.set(id,member);
      }
      if(member.peer.childId!==child)throw Error('协作组成员会话已变化，请重试');
      return member;
    };
    const endpoints=pairs.map(pair=>{
      const first=resolve(pair.firstTaskId,pair.firstChild),second=resolve(pair.secondTaskId,pair.secondChild);
      if(first.peer.id===second.peer.id)throw Error('协作组成员不能指向同一会话');
      const [a,b]=first.peer.id<second.peer.id?[first,second]:[second,first];
      return {a,b,pair};
    });
    const prior=await this.grantCandidates(endpoints.map(({a,b})=>[a.peer.id,b.peer.id]));
    for(const [id,member] of members){
      const current=this.participantById(id);
      if(!current||current.id!==member.peer.id||current.childId!==member.peer.childId||
        !this.sameProject(current.projectPath,member.project)||!this.grantEligible(current))
        throw Error('协作组成员会话已变化，请重试');
      member.peer=current;
      member.direct=this.directMain(current);
    }
    return endpoints.map(({a,b,pair})=>{
      const left=a.peer,right=b.peer;
      return {id:randomUUID(),leftAgentId:pair.leftAgentId,rightAgentId:pair.rightAgentId,priorId:prior(left,right),
        leftId:left.id,leftChild:left.childId,leftProject:a.project,rightId:right.id,rightChild:right.childId,rightProject:b.project,
        direct:a.direct&&b.direct,maxMessages:pair.maxMessages};
    });
  }

  private async createPeerGrant(input:{firstTaskId:string;secondTaskId:string;maxMessages:number},allowSameProject:boolean){
    const [leftId,rightId]=[input.firstTaskId,input.secondTaskId].sort();
    const first=this.participantById(leftId),second=this.participantById(rightId);
    if(!first||!second)throw Error('请选择不同项目里的两个本地子任务或活动会话');
    const prior=await this.grantCandidates([[first.id,second.id]]);
    const left=this.participantById(leftId),right=this.participantById(rightId);
    if(!left||!right||first.id!==left.id||second.id!==right.id||first.childId!==left.childId||second.childId!==right.childId||
       !this.sameProject(first.projectPath,left.projectPath)||!this.sameProject(second.projectPath,right.projectPath))
      throw Error('跨项目通信授权已变化');
    if(left.id===right.id||!left.childId||!right.childId||(!allowSameProject&&this.sameProject(left.projectPath,right.projectPath)))throw Error('请选择不同项目里的两个本地子任务或活动会话');
    const leftProject=canonicalPath(left.projectPath),rightProject=canonicalPath(right.projectPath);
    if(!allowSameProject&&(insidePath(leftProject,rightProject)||insidePath(rightProject,leftProject)))throw Error('跨项目授权需要互不重叠的项目目录');
    if(!this.grantEligible(left)||!this.grantEligible(right))throw Error('双方需要已建立会话的本地子任务或网关托管活动会话，并且具有可强制执行的项目目录权限');
    const {grant,created}=await this.mailWriter.dispatch<{grant:PeerGrant;created:boolean}>({
      step:'createGrant',id:randomUUID(),priorId:prior(left,right),direct:this.peerDirectMainPair(left,right),
      leftId:left.id,leftChild:left.childId,leftProject,rightId:right.id,rightChild:right.childId,
      rightProject,maxMessages:input.maxMessages,
    });
    return {grant,created};
  }

  async listPeerGrantsAsync(limit=100):Promise<PeerGrant[]>{
    if(!this.hasDatabase||this.closed)return [];
    this.database();
    try{
      const {rows}=await this.mailWriter.mailbox<{rows:PeerGrant[]}>({op:'listGrants',limit});
      if(Array.isArray(rows))return rows;
    }catch{/* fall back to synchronous grant read when native op is unavailable */}
    return this.listPeerGrants();
  }
  listPeerGrants(){
    this.database();
    if(this.file!==':memory:'){
      return (rustReadSync<{rows?:PeerGrant[]}>('task_grants_read',{file:this.file,action:'listPeerGrants'})?.rows??[]) as PeerGrant[];
    }
    return this.database().prepare('SELECT * FROM peer_grants ORDER BY createdAt DESC LIMIT 100').all() as PeerGrant[];
  }

  async revokePeerGrant(id:string){
    this.database();
    await this.mailWriter.dispatch({step:'revoke',grant:id});
  }

  async readPeerGrantMessages(id:string,limit:number){
    this.database();
    type GrantMessage=ReturnType<CrossHarnessTasks['peerView']>&{senderLabel?:string;targetLabel?:string};
    const query={op:'grantHistory' as const,id,limit,project:true,prefix:geminiRemoteParentPrefix};
    const result=await this.mailWriter.mailbox<{
      messages?:GrantMessage[];
      rows?:PeerMessage[];labels?:{id:string;name:string|null;model:string;command:string|null}[];
    }>(query);
    if(Array.isArray(result.messages))return result.messages;
    const names=new Map((result.labels??[]).map(task=>{
      const label=task.name||task.model;
      return [task.id,cleanTaskDisplayName(task.name)||this.cacheDerivedName(task.id,task.command)||cleanTaskDisplayName(label)||label||undefined] as const;
    }));
    return (result.rows??[]).map(row=>({...this.peerView(row,row.senderTaskId),senderLabel:names.get(row.senderTaskId),targetLabel:names.get(row.targetTaskId)}));
  }

  private relationIndex(relations:PeerGrant[]){
    const latest=new Map<string,PeerGrant>();
    for(const row of relations){
      const key=`${row.leftId}\0${row.rightId}`;
      if(!latest.has(key))latest.set(key,row);
    }
    const grants=relations.filter(row=>!row.revokedAt)
      .sort((a,b)=>(a.createdAt<b.createdAt?1:a.createdAt>b.createdAt?-1:0));
    const contact=(leftId:string,rightId:string)=>{
      const [left,right]=leftId<rightId?[leftId,rightId]:[rightId,leftId];
      return latest.get(`${left}\0${right}`);
    };
    return {grants,contact};
  }
  private activeGrant(id:string){
    this.database();
    if(this.file!==':memory:'){
      return (rustReadSync<{row?:PeerGrant|null}>('task_grants_read',{file:this.file,action:'activeGrant',id})?.row??undefined) as PeerGrant|undefined;
    }
    return this.database().prepare('SELECT * FROM peer_grants WHERE id=? AND revokedAt IS NULL').get(id) as PeerGrant|undefined;
  }
  private grantsFor(taskId:string){
    this.database();
    if(this.file!==':memory:'){
      return (rustReadSync<{rows?:PeerGrant[]}>('task_grants_read',{file:this.file,action:'grantsFor',taskId})?.rows??[]) as PeerGrant[];
    }
    return this.database().prepare('SELECT * FROM peer_grants WHERE revokedAt IS NULL AND (leftId=? OR rightId=?) ORDER BY createdAt DESC').all(taskId,taskId) as PeerGrant[];
  }

  private localPeerGrantTask(task:Task){
    if(!task.childId||task.hidden||task.execution==='native-schedule'||task.parentId.startsWith(geminiRemoteParentPrefix)
      ||task.workflowRunId&&this.workflowRunClosed(task.workflowRunId))return false;
    return this.localGrantPolicy(task);
  }
  private localGrantPolicy(task:GrantPolicyTask){
    const policy=this.storedPolicy(task);
    if(policy.geminiWorkspace)return false;
    const project=canonicalPath(task.projectPath);
    if(!policy.readOnly&&(!policy.writablePaths?.length||!policy.writablePaths.every(root=>insidePath(project,canonicalPath(root)))))return false;
    try{assertSubagentCapability(modelAgent(task.model),policy);return true;}catch{return false;}
  }

  private grantEligible(participant:PeerParticipant){
    if(participant.kind==='task')return this.localPeerGrantTask(participant.task!);
    // A mailbox/steer grant carries no file scope of its own, so a hosted live
    // session needs only a host-known project scope; neither side's files are
    // widened by messaging (see peerSend's delivery policy).
    return Boolean(participant.live?.projectPath&&!participant.live.hidden);
  }

  private matchesGrant(grant:PeerGrant|undefined,first:PeerParticipant,second:PeerParticipant,sameProject?:(left:string,right:string)=>boolean){
    if(!grant)return false;
    const [left,right]=first.id===grant.leftId?[first,second]:[second,first];
    if(left.id!==grant.leftId||right.id!==grant.rightId)return false;
    if(grant.directUntil&&(!this.directMain(left)||!this.directMain(right)))return false;
    const sameProj=sameProject??((a:string,b:string)=>this.sameProject(a,b));
    return !grant.revokedAt&&grant.leftChild===left.childId&&grant.rightChild===right.childId
      &&sameProj(grant.leftProject,left.projectPath)&&sameProj(grant.rightProject,right.projectPath)
      &&this.grantEligible(left)&&this.grantEligible(right);
  }
  // Task mail never starts another round. Keep inactive tasks searchable,
  // but rank active peers and admitted idle main sessions ahead of them.
  private peerOverlapScore(senderFiles:string[],targetFiles:string[],sameParent:boolean,sharedRoot:boolean){
    const normalize=(value:string)=>value.replace(/\\/g,'/').replace(/^\.\//,'');
    const targetFilesNorm=targetFiles.map(normalize);
    const targetSet=new Set(targetFilesNorm);
    let score=0;
    for(const file of senderFiles)if(targetSet.has(normalize(file)))score+=10;
    const moduleOf=(file:string)=>{const parts=normalize(file).split('/').filter(Boolean);return parts.length>1?parts.slice(0,2).join('/'):null;};
    const senderModules=new Set(senderFiles.map(moduleOf).filter(Boolean));
    for(const covered of new Set(targetFilesNorm.map(moduleOf).filter(Boolean)))if(senderModules.has(covered))score+=2;
    score+=gatewayPolicy.peer_overlap_bonus(sameParent?1:0,sharedRoot?1:0);
    return score;
  }
  // Per-projection canonical-path cache shared by peerTargets and
  // liveProjection: each distinct project/root resolves once per
  // projection, never across requests.
  private peerPathCache(){
    const directoryKeys=new Map<string,string|undefined>(),canonicalRoots=new Map<string,string>();
    return {
      directoryKeyOf:(directory:string)=>{
        if(!directoryKeys.has(directory)){
          try{directoryKeys.set(directory,this.directoryKey(directory));}catch{directoryKeys.set(directory,undefined);}
        }
        return directoryKeys.get(directory);
      },
      resolveRoot:(root:string)=>{
        let canonical=canonicalRoots.get(root);
        if(canonical===undefined){canonical=canonicalPath(root);canonicalRoots.set(root,canonical);}
        return canonical;
      },
    };
  }
  private peerSharedRoot(left:string[]|null,right:string[]|null,resolveRoot:(root:string)=>string=canonicalPath){
    if(!left||!right)return false;
    try{
      return left.some(a=>right.some(b=>{const ca=resolveRoot(a),cb=resolveRoot(b);return ca===cb||insidePath(ca,cb)||insidePath(cb,ca);}));
    }catch{return false;}
  }
  async peerTargets(senderChildId:string,options?:PeerTargetsOptions){
    const sender=this.peerParticipant(senderChildId);
    // realpathSync is expensive on Windows. Resolve each project once in this
    // projection only; send and delivery re-check the current paths.
    const projects=new Map<string,boolean>(),paths=this.peerPathCache();
    const senderKey=paths.directoryKeyOf(sender.projectPath);
    const inProject=(project:string)=>{
      let match=projects.get(project);
      if(match===undefined){
        const key=paths.directoryKeyOf(project);
        match=key!==undefined&&senderKey!==undefined&&key===senderKey;
        projects.set(project,match);
      }
      return match;
    };
    const senderFiles=sender.live?.files||[];
    const senderRoots=sender.kind==='task'?(this.storedPolicy(sender.task!).writablePaths??[]):[];
    type Candidate={entry:Record<string,unknown>;running:boolean;workflow:boolean;overlap:number;crossProject:boolean;updatedAt:string;order:number};
    const candidates:Candidate[]=[];
    let order=0;
    const taskMeta=(task:Task,running:boolean)=>({
      running,
      workflow:Boolean(sender.workflowRunId&&task.workflowRunId===sender.workflowRunId),
      overlap:this.peerOverlapScore(senderFiles,[],sender.kind==='task'&&sender.task!.parentId===task.parentId,this.peerSharedRoot(senderRoots,this.storedPolicy(task).writablePaths??[],paths.resolveRoot)),
      updatedAt:task.createdAt||'',
    });
    // Same-project tasks are addressable whoever their parent is (the send
    // path re-checks authorization); a remote Gemini parent stays scoped to
    // its own tasks only. Cross-project tasks appear via grants below.
    const remote=sender.parentId.startsWith(geminiRemoteParentPrefix);
    this.database();
    type TargetRow=Task&{displayName?:string|null};
    const query=remote
      ?{op:'peerTargets' as const,project:sender.projectPath,parent:sender.parentId,projected:true}
      :{op:'peerTargets' as const,project:sender.projectPath,excludeId:sender.id,projected:true,includeRelations:true};
    const {rows,relations}=await this.mailWriter.mailbox<{rows:TargetRow[];relations?:PeerGrant[]}>(query);
    const relationView=Array.isArray(relations)?this.relationIndex(relations):undefined;
    const contactRow=(leftId:string,rightId:string)=>relationView?relationView.contact(leftId,rightId):this.directContactRow(leftId,rightId);
    const grants=relationView?relationView.grants:undefined;
    // Revalidate the requester after yielding to the reader, before exposing a directory.
    const active=this.peerParticipant(senderChildId);
    if(active.id!==sender.id||active.parentId!==sender.parentId||active.projectPath!==sender.projectPath||active.kind!==sender.kind)
      throw Error('会话绑定已变更，请重新查询');
    for(const row of rows){
      if(row.id===sender.id||!row.childId||!inProject(row.projectPath))continue;
      const running=Boolean(this.port.running(row.childId));
      if(!running&&options?.includeIdle===false)continue;
      const sameWorkflow=Boolean(sender.workflowRunId&&row.workflowRunId&&row.workflowRunId===sender.workflowRunId);
      const name=row.displayName!==undefined?row.displayName:this.effectiveTaskName(row as Task);
      candidates.push({entry:{taskId:row.id,name,model:row.model,childId:row.childId,virtual:false,running,
        kind:row.workflowRunId?'workflow':'task',canReceive:sameWorkflow?'followup':'mailbox',
        ...(!running&&!row.workflowRunId?{autoWake:false,...(row.parentId===sender.childId?{owner:true}:{})}:{}),
        ...(row.workflowRunId?{workflowRunId:row.workflowRunId,workflowNodeId:row.workflowNodeId??null}:{})},
        crossProject:false,order:order++,...taskMeta(row,running)});
    }
    const finish=()=>{
      const query=(options?.query||'').trim().toLowerCase();
      let pool=candidates;
      if(query){
        const matches=(entry:Record<string,unknown>)=>['taskId','childId','participantId','name','model','kind','scope','grantId','workflowRunId','workflowNodeId']
          .some(key=>String(entry[key]??'').toLowerCase().includes(query));
        pool=pool.filter(candidate=>matches(candidate.entry));
      }
      if(options?.includeIdle===false){
        pool=pool.filter(candidate=>candidate.running);
      }
      const limit=options?.limit===undefined?20:Math.max(1,Math.min(500,Math.floor(Number(options.limit))||20));
      // One native sort key per candidate; the comparator stays local.
      const keyed=pool.map(candidate=>({candidate,key:gatewayPolicy.peer_sort_key(candidate.workflow?1:0,candidate.running?1:0,candidate.entry.kind==='session'?1:0,candidate.overlap,candidate.crossProject?1:0)}));
      return keyed.sort((a,b)=>a.key-b.key
        ||(a.candidate.updatedAt<b.candidate.updatedAt?1:a.candidate.updatedAt>b.candidate.updatedAt?-1:0)
        ||a.candidate.order-b.candidate.order).slice(0,limit).map(({candidate})=>candidate.entry);
    };
    // The virtual Gemini peer is only visible from an already-authorized Gemini
    // parent, and only for its own project. Plain local sibling messaging is
    // unchanged and never gains a remote address, and ordinary live sessions
    // are not offered to the remote side either.
    if(!sender.parentId.startsWith(geminiRemoteParentPrefix)){
      const seenChildren=new Set<string>([sender.childId,...candidates.map(candidate=>candidate.entry.childId).filter((value):value is string=>typeof value==='string'&&Boolean(value))]);
      const senderDirect=this.directMain(sender);
      for(const session of this.liveSessionList('running')){
        if(!session.running||session.hidden||!session.projectPath||seenChildren.has(session.sessionId))continue;
        if(!inProject(session.projectPath)){
          if(!senderDirect)continue;
          const target=this.participantOfLive(session);
          if(!this.directMain(target)||contactRow(sender.id,target.id)?.revokedAt)continue;
          if(contactRow(sender.id,target.id))continue;
          seenChildren.add(session.sessionId);
          candidates.push({entry:{taskId:session.sessionId,name:cleanTaskDisplayName(session.name),model:session.model??null,childId:session.sessionId,virtual:false,kind:'session',scope:'direct',running:true,canReceive:'mailbox',crossProject:true},
            running:true,workflow:Boolean(sender.workflowRunId&&session.workflowRunId===sender.workflowRunId),crossProject:true,order:order++,
            overlap:this.peerOverlapScore(senderFiles,session.files||[],false,false),updatedAt:session.updatedAt||''});
          continue;
        }
        seenChildren.add(session.sessionId);
        candidates.push({entry:{taskId:session.sessionId,name:cleanTaskDisplayName(session.name),model:session.model??null,childId:session.sessionId,virtual:false,kind:'session',scope:'same-project',running:true,canReceive:'mailbox'},
          running:true,workflow:Boolean(sender.workflowRunId&&session.workflowRunId===sender.workflowRunId),crossProject:false,order:order++,
          overlap:this.peerOverlapScore(senderFiles,session.files||[],false,false),updatedAt:session.updatedAt||''});
      }
      if(options?.includeIdle!==false&&sender.kind==='live'&&!sender.workflowRunId){
        for(const idle of this.port.idleMainSessions?.(sender.projectPath)??[]){
          if(seenChildren.has(idle.sessionId))continue;
          seenChildren.add(idle.sessionId);
          candidates.push({entry:{taskId:idle.sessionId,childId:idle.sessionId,name:idle.name??null,agent:idle.harness,
            kind:'session',scope:'same-project',virtual:false,running:false,canReceive:'mailbox'},
            running:false,workflow:false,crossProject:false,order:order++,overlap:0,updatedAt:idle.updatedAt});
        }
        if(senderDirect){
          for(const session of this.liveSessionList('recentIdle')){
            if(session.running||session.hidden||!session.projectPath||seenChildren.has(session.sessionId)||inProject(session.projectPath))continue;
            const target=this.participantOfLive(session);
            if(!this.directMain(target)||contactRow(sender.id,target.id)?.revokedAt||!this.idleMainAdmitted(target))continue;
            if(contactRow(sender.id,target.id))continue;
            seenChildren.add(session.sessionId);
            candidates.push({entry:{taskId:session.sessionId,childId:session.sessionId,name:cleanTaskDisplayName(session.name),model:session.model??null,agent:session.agent,
              kind:'session',scope:'direct',virtual:false,running:false,canReceive:'mailbox',crossProject:true},
              running:false,workflow:false,crossProject:true,order:order++,overlap:0,updatedAt:session.updatedAt||''});
          }
        }
      }
      const seenIds=new Set(candidates.map(candidate=>String(candidate.entry.taskId)));
      for(const grant of grants??this.grantsFor(sender.id)){
        const target=this.participantById(grant.leftId===sender.id?grant.rightId:grant.leftId);
        if(!target||seenIds.has(target.id)||!this.matchesGrant(grant,sender,target))continue;
        seenIds.add(target.id);
        const running=target.kind==='live'?Boolean(target.live!.running):Boolean(target.childId&&this.port.running(target.childId));
        candidates.push({entry:{taskId:target.id,name:target.name??null,model:target.model,childId:target.childId,virtual:false,running,
          crossProject:true,
          canReceive:'mailbox',...(target.kind==='live'?{kind:'session',scope:'grant',grantId:grant.id}:{kind:'task',autoWake:false})},
          running,workflow:Boolean(sender.workflowRunId&&target.workflowRunId===sender.workflowRunId),crossProject:true,order:order++,
          overlap:this.peerOverlapScore(senderFiles,target.live?.files||[],sender.kind==='task'&&target.kind==='task'&&sender.task!.parentId===target.task!.parentId,false),updatedAt:target.task?.createdAt||target.live?.updatedAt||''});
      }
      return finish();
    }
    try{
      this.geminiPeerParent(sender.parentId);
      if(!rows.some(row=>row.id===sender.id&&row.childId===senderChildId&&inProject(row.projectPath)))return finish();
      candidates.push({entry:{taskId:geminiVirtualPeerId,name:'Gemini 远端',model:null,childId:null,virtual:true,running:true,canReceive:'mailbox'},
        running:true,workflow:false,overlap:0,crossProject:false,updatedAt:'',order:order++});
    }catch{/* no virtual address in this scope */}
    return finish();
  }
  // Running-only discovery for ordinary sessions and workflow nodes. Every
  // entry carries the scope that authorized its visibility to this sender:
  // same-parent siblings, the same canonical project (only when a live
  // ordinary session is one side), an explicit peer grant, or one open
  // workflow run. Idle, hidden, closed-run and unauthorized participants are
  // excluded, and the fields are the safe projection in LivePeerTarget.
  peerLiveTargets(senderChildId:string){return this.liveProjection(this.peerParticipant(senderChildId));}
  // The same projection without a sender, for the local activity surface:
  // every running participant visible to the local user, scope 'local'.
  peerLiveProjection(){return this.liveProjection(undefined);}
  async peerLiveTargetsAsync(senderChildId:string){
    const viewer=this.peerParticipant(senderChildId);
    const snapshot=await this.loadLiveSnapshot(viewer.id);
    const active=this.peerParticipant(senderChildId);
    if(active.id!==viewer.id||active.parentId!==viewer.parentId||active.projectPath!==viewer.projectPath||active.kind!==viewer.kind)
      throw Error('会话绑定已变更，请重新查询');
    return this.liveProjection(active,snapshot);
  }
  async peerLiveProjectionAsync(scope:'all'|'tasks'='all'){
    return this.liveProjection(undefined,await this.loadLiveSnapshot(undefined),scope);
  }
  private async loadLiveSnapshot(viewerId?:string){
    if(!this.hasDatabase||this.closed)return undefined;
    this.database();
    try{
      // The main-session directory deliberately excludes task children.
      // Use the same ownership sets as running(), then recheck at delivery.
      const childIds=this.port.ownedThreadIds?.();
      if(!viewerId&&childIds?.length===0)return {tasks:[],relations:this.relationIndex([])};
      const data=await this.mailWriter.mailbox<{rows:(Task&{displayName?:string|null})[];relations:PeerGrant[]}>({
        op:'liveTasks',viewerId,childIds,
      });
      if(!Array.isArray(data?.rows)||!Array.isArray(data?.relations))return undefined;
      return {tasks:data.rows,relations:this.relationIndex(data.relations)};
    }catch{return undefined;}
  }
  private liveProjection(viewer:PeerParticipant|undefined,snapshot?:{tasks:(Task&{displayName?:string|null})[];relations:ReturnType<CrossHarnessTasks['relationIndex']>},scope:'all'|'tasks'='all'):LivePeerTarget[]{
    const out:LivePeerTarget[]=[],seenChildren=new Set<string>();
    const meta:{sortKey:number;updatedAt:string;order:number}[]=[];
    // One synchronous projection sees one database state: resolve each run's
    // closed flag once instead of spawning a read per participant.
    const closedRuns=new Map<string,boolean>();
    const runClosed=(runId:string)=>{let closed=closedRuns.get(runId);if(closed===undefined){closed=this.workflowRunClosed(runId);closedRuns.set(runId,closed);}return closed;};
    const viewerFiles=viewer?.live?.files||[];
    const viewerRoots=viewer?.kind==='task'?(this.storedPolicy(viewer.task!).writablePaths??[]):[];
    const paths=this.peerPathCache();
    const viewerKey=viewer?paths.directoryKeyOf(viewer.projectPath):undefined;
    const sameProj=(project:string)=>{const key=paths.directoryKeyOf(project);return key!==undefined&&viewerKey!==undefined&&key===viewerKey;};
    // directMainAllowed queries the host store: resolve the viewer's own
    // eligibility at most once per projection, only when a cross-project
    // live/live pair reaches the direct check.
    let viewerDirect:boolean|undefined;
    const grants=viewer?(snapshot?snapshot.relations.grants:this.grantsFor(viewer.id)):[];
    const contactRow=(leftId:string,rightId:string)=>snapshot?snapshot.relations.contact(leftId,rightId):this.directContactRow(leftId,rightId);
    const scopeCodes=['','local','workflow','same-parent','same-project','direct','grant'] as const;
    // Scope priority is the native peer_live_scope decision over scalar
    // host facts; matchesGrant still re-checks authorization host-side.
    const scoped=(participant:PeerParticipant,sameProject:boolean):{scope:LivePeerTarget['scope'];grantId?:string}|undefined=>{
      if(!viewer)return {scope:'local'};
      if(viewer.id===participant.id)return undefined;
      const sameWorkflow=Boolean(viewer.workflowRunId&&participant.workflowRunId===viewer.workflowRunId);
      const bothTaskSameParent=viewer.kind==='task'&&participant.kind==='task'&&viewer.task!.parentId===participant.task!.parentId;
      let bothLiveDirect=false,contactRevoked=false,hasContact=false;
      if(!sameWorkflow&&!sameProject&&viewer.kind==='live'&&participant.kind==='live'){
        bothLiveDirect=(viewerDirect??=this.directMain(viewer))&&this.directMain(participant);
        if(bothLiveDirect){
          const row=contactRow(viewer.id,participant.id);
          contactRevoked=Boolean(row?.revokedAt);hasContact=Boolean(row);
        }
      }
      // Grant matching only when no earlier scope can apply.
      let hasGrant=false,grantId:string|undefined;
      if(!sameWorkflow&&!sameProject&&!(bothLiveDirect&&(contactRevoked||!hasContact))){
        const grant=grants.find(row=>this.matchesGrant(row,viewer,participant));
        hasGrant=Boolean(grant);grantId=grant?.id;
      }
      const code=gatewayPolicy.peer_live_scope(1,sameWorkflow?1:0,bothTaskSameParent?1:0,sameProject?1:0,bothLiveDirect?1:0,contactRevoked?1:0,hasContact?1:0,hasGrant?1:0);
      if(code===0)return undefined;
      const scope=scopeCodes[code] as LivePeerTarget['scope'];
      return code===6?{scope,grantId}:{scope};
    };
    const push=(participant:PeerParticipant)=>{
      if(!participant.childId||seenChildren.has(participant.childId))return;
      if(participant.workflowRunId&&runClosed(participant.workflowRunId))return;
      const sameProject=viewer?sameProj(participant.projectPath):false;
      const visible=scoped(participant,sameProject);if(!visible)return;
      seenChildren.add(participant.childId);
      out.push({
        participantId:participant.id,
        // Carried for every participant: a task's session (child) id is the
        // agent id Huddle discovery returns, so consumers never re-derive
        // task -> childId by scanning thread/task links themselves.
        sessionId:participant.childId,
        ...(participant.kind==='task'?{taskId:participant.id}:{}),
        kind:participant.workflowRunId?'workflow':participant.kind==='task'?'task':'session',
        name:participant.name,model:participant.model,
        agent:participant.kind==='live'?(participant.live?.agent||modelAgent(participant.model)):modelAgent(participant.model),
        running:true,scope:visible.scope,...(visible.grantId?{grantId:visible.grantId}:{}),
        ...(viewer&&!sameProject?{crossProject:true}:{}),
        ...(participant.workflowRunId?{workflowRunId:participant.workflowRunId}:{}),
        ...(participant.workflowNodeId?{workflowNodeId:participant.workflowNodeId}:{}),
        canSteer:false,
        canReceive:participant.kind==='task'&&visible.scope==='workflow'?'followup':'mailbox',
      });
      const overlap=viewer?this.peerOverlapScore(viewerFiles,participant.live?.files||[],viewer.kind==='task'&&participant.kind==='task'&&viewer.task!.parentId===participant.task!.parentId,viewer.kind==='task'&&participant.kind==='task'?this.peerSharedRoot(viewerRoots,this.storedPolicy(participant.task!).writablePaths??[],paths.resolveRoot):false):0;
      meta.push({
        sortKey:gatewayPolicy.peer_sort_key(visible.scope==='workflow'?1:0,1,0,overlap,viewer&&!sameProject?1:0),
        updatedAt:participant.task?.createdAt||participant.live?.updatedAt||'',
        order:meta.length,
      });
    };
    if(snapshot){
      for(const task of snapshot.tasks){
        if(!task.hidden&&task.childId&&this.port.running(task.childId)){
          push(this.participantOfTask(task,task.displayName));
        }
      }
    }else{
      const owned=this.port.ownedThreadIds?.();
      const tasks=(this.file!==':memory:'
        ? (rustReadSync<{rows?:{id:string;childId:string}[]}>('task_grants_read',{file:this.file,action:'visibleTasks',...(owned?{owned}:{})})?.rows??[])
        : (owned
          ?this.database().prepare('SELECT id,childId FROM tasks WHERE hidden=0 AND childId IN (SELECT value FROM json_each(?))').all(JSON.stringify(owned))
          :this.database().prepare('SELECT id,childId FROM tasks WHERE hidden=0 AND childId IS NOT NULL').all()) as {id:string;childId:string}[]);
      for(const row of tasks){
        if(!this.port.running(row.childId))continue;
        const task=this.task(row.id);
        if(task&&!task.hidden&&task.childId===row.childId)push(this.participantOfTask(task));
      }
    }
    // Activity builds ordinary host rows itself, including native subagents.
    if(scope==='all')for(const session of this.liveSessionList('running')){
      if(session.running&&!session.hidden&&session.projectPath)push(this.participantOfLive(session));
    }
    // Activity discovery ranks same-workflow first, then same-parent /
    // shared-file overlap, in-project before cross-project grants, most
    // recent first within a tier (every entry here is running, so the
    // continuable-idle tier only exists in peerTargets). No cap.
    return out.map((entry,index)=>({entry,meta:meta[index]})).sort((a,b)=>
      a.meta.sortKey-b.meta.sortKey
      ||(a.meta.updatedAt<b.meta.updatedAt?1:a.meta.updatedAt>b.meta.updatedAt?-1:0)
      ||a.meta.order-b.meta.order).map(row=>row.entry);
  }
  private mailboxIdentity(sender:PeerParticipant){
    return {task:sender.id,child:sender.childId,isTask:sender.kind==='task',prefix:geminiRemoteParentPrefix};
  }
  async peerHistory(senderChildId:string,limit=20,options?:PeerHistoryOptions){
    return (await this.peerHistoryPage(senderChildId,limit,options,false)).messages;
  }
  async peerHistoryPage(senderChildId:string,limit:number,options:PeerHistoryOptions={},summary=true){
    const sender=this.peerParticipant(senderChildId);
    type Target=Pick<Task,'id'|'childId'|'parentId'|'workflowRunId'|'hidden'>;
    type IdleAsk={index:number;childId:string;owner:boolean};
    type ProjectedMessage=(ReturnType<CrossHarnessTasks['peerViewGemini']>&{remote:true})|(ReturnType<CrossHarnessTasks['peerView']>&{remote:false});
    const query={
      ...this.mailboxIdentity(sender),op:'history' as const,id:options.messageId,limit,summary,
      markRead:options.markRead,processed:options.markProcessed,project:true,
    };
    const result=await this.mailWriter.mailbox<{
      messages?:ProjectedMessage[];idleAsks?:IdleAsk[];
      rows?:(PeerMessage|GeminiPeerMessage)[];targets?:Target[];
      external:boolean;summary:MailboxCounts|null;
    }>(query);
    if(result.external)this.port.externalMailChanged?.();
    let messages:ProjectedMessage[];
    if(Array.isArray(result.messages)){
      messages=result.messages;
      if(result.idleAsks?.length){
        for(const ask of result.idleAsks){
          if(this.port.running(ask.childId))continue;
          const message=messages[ask.index];
          if(!message||message.remote)continue;
          message.autoWake=false;
          message.deliveryHint=ask.owner
            ?'已入箱，子任务未运行。如需处理，请在原授权内用 cross_harness_followup 续派此任务，引用 messageId；不要重发或轮询。'
            :'已入箱，子任务未运行，不会自动唤醒。需要回复时请联系其父会话。';
          if(ask.owner)message.followupTaskId=message.targetTaskId;
        }
      }
    }else{
      const targets=new Map((result.targets??[]).map(task=>[task.id,task]));
      messages=(result.rows??[]).map(row=>'direction' in row
        ?{...this.peerViewGemini(row,sender.id),remote:true as const}
        :{...this.peerView(row,sender.id,targets.get(row.targetTaskId)),remote:false as const});
    }
    return {messages,inboxSummary:result.summary?this.formatInboxSummary(result.summary):undefined};
  }
  private geminiMailScopes=new Map<string,string>();
  bindGeminiMailScopes(workspaces:{parentId:string;path:string}[]){
    const previous=this.geminiMailScopes;
    this.geminiMailScopes=new Map(workspaces.map(w=>[w.parentId,w.path]));
    if(!workspaces.some(w=>previous.get(w.parentId)!==w.path)||this.closed||!this.hasDatabase)return;
    // The native host may have recovered before the OAuth listener was ready.
    this.database();
    void this.mailWriter.pending(undefined,true).then(targets=>{
      if(this.closed)return;
      for(const id of targets){this.port.peerMailArrived?.(id);this.notifyProgress(id);}
    }).catch(error=>{
      if(!this.closed)console.warn('[Huddle] Gemini mailbox recovery failed',error);
    });
  }
  // A remote sender is a workspace-bound virtual peer, not a local session.
  private mailScope(row:MailScope,target=this.participantByChild(row.targetChildId!),grantMap?:ReadonlyMap<string,PeerGrant>,sameProject?:(left:string,right:string)=>boolean){
    const sameProj=sameProject??((a:string,b:string)=>this.sameProject(a,b));
    if(!target||target.id!==row.targetTaskId||target.task?.hidden||target.workflowRunId&&this.workflowRunClosed(target.workflowRunId)
      ||!sameProj(target.projectPath,row.projectPath))return false;
    if(row.senderTaskId.startsWith(geminiRemoteParentPrefix)){
      const root=this.geminiMailScopes.get(row.senderTaskId);
      if(!root||row.grantId||row.senderChildId!==row.senderTaskId||row.parentId!==row.senderTaskId)return false;
      if(target.task&&!target.workflowRunId&&target.task.parentId!==row.senderTaskId)return false;
      try{return canonicalPath(root)===root&&geminiHuddleDirectory(root,target.projectPath);}catch{return false;}
    }
    const sender=this.peerSenderOf(row);
    if(!sender||sender.id!==row.senderTaskId||sender.childId!==row.senderChildId||
      sender.task?.hidden||sender.workflowRunId&&this.workflowRunClosed(sender.workflowRunId))return false;
    if(!row.grantId)return sameProj(sender.projectPath,target.projectPath);
    const grant=grantMap?grantMap.get(row.grantId):this.activeGrant(row.grantId);
    return !!grant&&this.matchesGrant(grant,sender,target,sameProj);
  }
  private authorizedMail<T extends MailScope>(childId:string,rows:T[],grantMap?:ReadonlyMap<string,PeerGrant>){
    if(!rows.length)return [];
    const target=this.participantByChild(childId);
    if(!target)return [];
    // Scope decisions and project comparisons live only for this synchronous
    // page. Never cache them across a worker call, where a session can close
    // or lose its grant; an unresolvable path never compares equal.
    const decisions=new Map<string,boolean>(),paths=this.peerPathCache();
    const sameProjectShared=(left:string,right:string)=>{
      const a=paths.directoryKeyOf(left);
      return a!==undefined&&a===paths.directoryKeyOf(right);
    };
    return rows.filter(row=>{
      if(row.targetChildId!==childId)return false;
      const key=JSON.stringify([row.targetTaskId,row.senderTaskId,row.senderChildId,row.parentId,row.projectPath,row.grantId]);
      if(!decisions.has(key))decisions.set(key,this.mailScope(row,target,grantMap,sameProjectShared));
      return decisions.get(key);
    });
  }
  async pendingPeerMail(childId?:string){
    if(this.closed||!this.hasDatabase)return [];
    this.database(); // Ensure legacy schema migrations precede the first native read.
    return this.mailWriter.pending(childId);
  }
  async peerMailSchedule(childId:string){
    if(this.closed||!this.hasDatabase)return;
    this.database();
    return this.mailWriter.schedule(childId,this.settings.askReminderSeconds*1000);
  }
  async claimPeerMail(childId:string,idle=false,native=false,eligible?:ReadonlySet<string>,freshOnly=false){
    if(this.closed||!this.hasDatabase)return;
    this.database();
    const rows:PeerMailCandidate[]=[];
    const reminderMs=this.settings.askReminderSeconds*1000;
    // A reader that batches grants returns them with the page; older
    // readers omit the field and keep the per-row activeGrant lookup.
    const grantMapOf=(grants:PeerGrant[]|undefined)=>grants?new Map(grants.map(grant=>[grant.id,grant])):undefined;
    let cursor:MailCursor|undefined;
    // Session visibility is a host fact. A page full of closed sessions or
    // out-of-scope senders must not hide the next authorized request.
    do{
      const page=await this.mailWriter.candidates(childId,idle,native,reminderMs,cursor);
      if(this.closed)return;
      for(const row of this.authorizedMail(childId,page.rows,grantMapOf(page.grants))){
        if(freshOnly&&row.injectedAt)continue;
        if(eligible&&!eligible.has(row.id))continue;
        rows.push(row);
        if(rows.length===6)break;
      }
      cursor=page.cursor;
    }while(cursor&&!rows.length);
    let threshold:number|undefined;
    // Explicit asks/replies keep priority. Workflow batches own their own wake policy.
    if(!rows.length&&idle&&native&&!eligible){
      do{
        const page=await this.mailWriter.candidates(childId,true,true,reminderMs,cursor,true);
        if(this.closed)return;
        for(const row of this.authorizedMail(childId,page.rows,grantMapOf(page.grants))){
          rows.push(row);
          if(rows.length===16)break;
        }
        cursor=page.cursor;
      }while(cursor&&rows.length<16);
      threshold=this.settings.tellWakeThreshold;
      if(rows.length<threshold){
        const reserved=rows.filter(row=>row.wakeTurn);
        if(!reserved.length)return;
        rows.splice(0,rows.length,...reserved);
      }
    }
    if(!rows.length)return;
    // Pass the authorized snapshot, never a session proof. One writer call
    // formats the batch and leases exactly the rows that fit its text budget.
    const claim=(native?'native:':'')+randomUUID();
    const plan=await this.mailWriter.claim(childId,claim,rows.map(row=>({
      id:row.id,
      fresh:!row.injectedAt,reserved:Boolean(idle&&row.wakeTurn&&!row.wakeTurn.startsWith('pi:native:')&&!row.wakeTurn.startsWith('hosted:')),
      pendingReply:idle&&row.kind==='reply',remind:!idle&&Boolean(row.injectedAt),
      hintClaim:row.hintClaim,injectedAt:row.injectedAt,wakeTurn:row.wakeTurn,
      remindedAt:row.remindedAt,attempts:row.attempts,grantId:row.grantId
    })),idle,randomUUID().slice(0,12),threshold);
    if(!plan||this.closed)return;
    const selected=plan.selected.map(i=>rows[i]);
    const ids=selected.map(row=>row.id);
    if(!await this.validMailClaimAsync(childId,claim,ids.length)){
      await this.finishPeerMail(childId,claim,'release');
      return;
    }
    return {claim,text:plan.text,ids,
      fresh:selected.filter(r=>!r.injectedAt).map(r=>r.id),
      receiptIds:selected.filter(row=>!row.injectedAt&&row.kind!=='ask').map(row=>row.id),
      turns:selected.flatMap(r=>r.wakeTurn?[r.wakeTurn]:[]),
      uncertain:selected.filter(r=>!r.injectedAt&&(r.hintClaim?.startsWith('native:')||r.attempts||r.wakeTurn?.startsWith('hosted:'))).map(r=>r.id)};
  }
  private validMailClaim(childId:string,claim:string,count:number){
    if(this.closed)return false;
    const now=new Date().toISOString();
    const rows=(this.file!==':memory:'
      ? (rustReadSync<{rows?:MailScope[]}>('task_grants_read',{file:this.file,action:'validMailClaimRows',childId,claim,now})?.rows??[])
      : this.database().prepare(`SELECT senderTaskId,senderChildId,targetTaskId,targetChildId,parentId,projectPath,grantId
      FROM peer_messages WHERE targetChildId=? AND hintClaim=?
      AND hintUntil>? AND state='inboxed' AND (wokenAt IS NULL OR (kind='ask' AND ackPolicy IS NOT NULL AND remindedAt IS NULL)) AND readAt IS NULL AND (expiresAt IS NULL OR expiresAt>?)`)
      .all(childId,claim,now,now) as MailScope[]);
    return rows.length===count&&this.authorizedMail(childId,rows).length===count;
  }
  async reconcilePiWake(childId:string,claim:string,turns:string[]){
    if(!this.closed)await this.mailWriter.execute({op:'reconcilePi',childId,claim,turns});
    if(!this.closed&&this.settings.autoRead)this.receiptReaders.set(childId,Date.now());
  }
  async reconcilePeerMail(childId:string,claim:string,ids:string[]){
    if(!this.closed)await this.mailWriter.execute({op:'reconcile',childId,claim,ids});
    if(!this.closed&&this.settings.autoRead)this.receiptReaders.set(childId,Date.now());
  }
  async confirmPeerMail(childId:string,claim:string,holdForWake=false){
    if(this.closed||!this.hasDatabase)return false;
    const ok=await this.mailWriter.execute({op:'confirm',childId,claim,holdForWake});
    if(ok&&this.settings.autoRead)this.receiptReaders.set(childId,Date.now());
    return ok;
  }
  async confirmNativePeerConsumption(childId:string,ids:string[],at:string){
    if(!this.closed&&this.settings.autoRead)
      await this.mailWriter.mailbox({op:'consumedNative',childId,ids,at});
  }
  private async validMailClaimAsync(childId:string,claim:string,count:number){
    if(this.closed)return false;
    try{
      const result=await this.mailWriter.mailbox<{rows:MailScope[];grants:PeerGrant[]}>({op:'claimScope',childId,claim});
      if(this.closed||!Array.isArray(result?.rows)||!Array.isArray(result?.grants))return false;
      const grantMap=new Map(result.grants.map(grant=>[grant.id,grant]));
      return result.rows.length===count&&this.authorizedMail(childId,result.rows,grantMap).length===count;
    }catch{return this.validMailClaim(childId,claim,count);}
  }
  async reservePeerWake(childId:string,claim:string,turnId:string|null,count:number){
    if(this.closed)return false;
    return await this.mailWriter.execute({op:'reserve',childId,claim,turnId,count})&&await this.validMailClaimAsync(childId,claim,count);
  }
  async finishPeerMail(childId:string,claim:string,outcome:'release'|'woken'|'retry',clearWake=false){
    if(this.closed)return;
    await this.mailWriter.execute({op:'finish',childId,claim,outcome,...(outcome==='release'&&clearWake?{clearWake:true}:{})});
    if(outcome==='woken'&&this.settings.autoRead&&!this.receiptReaders.has(childId))this.receiptReaders.set(childId,Date.now());
    // A tool may have hit its 200 ms deadline while the native claim was
    // committing. Re-arm the next boundary without starting a model turn.
    if(outcome==='release'&&!claim.startsWith('native:'))this.notifyProgress(childId);
  }
  async peerInboxSummary(childId:string):Promise<PeerInboxSummary>{
    const participant=this.peerParticipant(childId);
    return this.formatInboxSummary(await this.mailWriter.mailbox<MailboxCounts>({...this.mailboxIdentity(participant),op:'summary'}));
  }
  private formatInboxSummary({unread,asks,latest}:MailboxCounts):PeerInboxSummary{
    if(!latest||!unread)return {unread,asks};
    return {unread,asks,latest:{messageId:latest.id,...(latest.senderTaskId?{senderTaskId:latest.senderTaskId}:{}),...(latest.senderLabel?{senderLabel:latest.senderLabel}:{}),kind:latest.kind==='ask'||latest.kind==='reply'?latest.kind as PeerMessageKind:'tell',createdAt:latest.createdAt,preview:latest.text.slice(0,120),...(latest.expiresAt?{expiresAt:latest.expiresAt}:{})}};
  }
  // Kind/expiry resolution is the gateway's, over the declared input: a
  // replyTo makes a reply (an ask/tell tag on a quoted send is rejected so
  // the chain stays unambiguous), kind=reply without a quote is rejected,
  // Unquoted messages default to tell. Kind controls idle wake eligibility,
  // never authority to interrupt a peer.
  private resolvePeerKind(input:{kind?:PeerMessageKind;replyTo?:string;expiresAt?:string}):{kind:PeerMessageKind;expiresAt:string|null}{
    const now=Date.now();
    let expiresAt:string|null=null;
    if(input.expiresAt!==undefined){
      const parsed=Date.parse(input.expiresAt);
      if(!Number.isFinite(parsed))throw Error('expiresAt 不是有效的 ISO 时间');
      if(parsed<=now)throw Error('expiresAt 必须晚于当前时间');
      if(parsed>now+peerMaxTtlMs)throw Error('expiresAt 至多设置一周');
      expiresAt=new Date(parsed).toISOString();
    }
    if(input.replyTo){
      if(input.kind&&input.kind!=='reply')throw Error('带 replyTo 的消息 kind 必须是 reply；新提问请去掉 replyTo 并使用 kind=ask');
      if(input.expiresAt!==undefined)throw Error('reply 不能单独设置 expiresAt；有效期取决于被回复的消息');
      return {kind:'reply',expiresAt:null};
    }
    if(input.kind==='reply')throw Error('kind=reply 必须带 replyTo；无引用回应的消息请用 kind=ask 或 kind=tell');
    const kind=input.kind??'tell';
    return {kind,expiresAt:expiresAt??(kind==='ask'?new Date(now+this.settings.askTtlHours*3600000).toISOString():null)};
  }
  private peerMessageExpired(row:{expiresAt?:string|null}):boolean{
    return Boolean(row.expiresAt&&Date.parse(row.expiresAt)<=Date.now());
  }
  private idleMainAdmitted(target:PeerParticipant){
    return target.kind==='live'&&this.port.idleMainAdmitted?.(target.childId,target.projectPath)===true;
  }
  private directMain(side:PeerParticipant){
    return side.kind==='live'&&side.id===side.childId&&!side.workflowRunId&&!side.workflowNodeId&&
      !side.live?.hidden&&this.port.directMainAllowed?.(side.childId)===true;
  }
  private peerDirectMainPair(left:PeerParticipant,right:PeerParticipant){
    return left.id!==right.id&&this.directMain(left)&&this.directMain(right);
  }
  private directContactRow(leftId:string,rightId:string){
    const [left,right]=leftId<rightId?[leftId,rightId]:[rightId,leftId];
    if(this.file!==':memory:'){
      return (rustReadSync<{row?:PeerGrant|null}>('task_grants_read',{file:this.file,action:'directContactRow',leftId:left,rightId:right})?.row??undefined) as PeerGrant|undefined;
    }
    return this.database().prepare('SELECT * FROM peer_grants WHERE leftId=? AND rightId=? ORDER BY rowid DESC LIMIT 1')
      .get(left,right) as PeerGrant|undefined;
  }
  private async peerSendScope(sender:PeerParticipant,target:PeerParticipant,replyTo?:string,recentSince?:string):Promise<PeerSendScope>{
    const crossProject=!this.sameProject(sender.projectPath,target.projectPath);
    const senderFirst=sender.id<target.id;
    if(this.file!==':memory:'){
      const row=await rustRead<PeerSendScope>('huddle_bus',{file:this.file,mode:'send_scope',
        sender:sender.id,target:target.id,childId:sender.childId,senderFirst,crossProject,replyTo,recentSince});
      if(this.closed)throw Error('网关已关闭，消息未投递');
      if(!row)throw Object.assign(Error('读取会话通信范围失败'),{statusCode:503});
      return row;
    }
    const [left,right]=senderFirst?[sender.id,target.id]:[target.id,sender.id];
    const db=this.database();
    const grants=crossProject?db.prepare('SELECT * FROM peer_grants WHERE ((leftId=? AND rightId=?) OR (leftId=? AND rightId=?)) AND revokedAt IS NULL ORDER BY createdAt DESC,rowid').all(left,right,right,left) as PeerGrant[]:[];
    const quote=replyTo?db.prepare('SELECT projectPath FROM peer_messages WHERE id=? AND senderTaskId=? AND targetTaskId=? AND targetChildId=?')
      .get(replyTo,target.id,sender.id,sender.childId):undefined;
    const recent=recentSince?db.prepare("SELECT projectPath FROM peer_messages WHERE senderTaskId=? AND senderChildId=? AND targetTaskId=? AND targetChildId=? AND createdAt>=? AND deliveryMode='mailbox' AND grantId IS NULL AND state IN ('inboxed','read') ORDER BY createdAt DESC LIMIT 1")
      .get(target.id,target.id,sender.id,sender.id,recentSince):undefined;
    return {recentProject:(recent?.projectPath as string|undefined)??null,contact:crossProject?this.directContactRow(left,right)??null:null,grants,quoteProject:(quote?.projectPath as string|undefined)??null};
  }
  // Direct main-to-main chat is an ordinary peer mail scope. The row is
  // durable pair bookkeeping for revocation/review; it carries no message
  // budget or admission expiry, and no model turn or room is required.
  private directContactGrant(sender:PeerParticipant,target:PeerParticipant,existing:PeerGrant|null):{grant?:PeerGrant;offer?:PeerGrant}{
    if(existing?.revokedAt)throw Error('双方通信已撤销，不能自动重连');
    if(existing)return {grant:existing};
    const [left,right]=sender.id<target.id?[sender,target]:[target,sender];
    const leftProject=canonicalPath(left.projectPath),rightProject=canonicalPath(right.projectPath);
    const now=Date.now();
    return {offer:{id:randomUUID(),leftId:left.id,leftChild:left.childId,leftProject,rightId:right.id,rightChild:right.childId,rightProject,
      maxMessages:0,createdAt:new Date(now).toISOString(),directUntil:new Date(now+directIdleMs).toISOString(),revokedAt:null}};
  }
  async peerSend(senderChildId:string,input:PeerSendInput,proof?:string){
    const launch=!input.replyTo&&this.peerStarts.get(input.targetTaskId);
    if(launch&&senderChildId!==input.targetTaskId){
      const sender=this.peerParticipant(senderChildId);
      const target=this.participantById(input.targetTaskId);
      if(sender.kind==='live'&&target?.kind==='live'&&!sender.workflowRunId&&!target.workflowRunId&&
        (this.sameProject(sender.projectPath,target.projectPath)||this.directMain(sender)&&this.directMain(target))){
        if(!await launch.ready||this.closed)throw Error('目标会话未能在启动窗口内就绪，消息未投递');
        if(proof&&!await this.verifyPeerProof(senderChildId,proof))throw Error('会话证明无效');
      }
    }
    const sender=this.peerParticipant(senderChildId);
    const directTarget=this.participantById(input.targetTaskId);
    const pair=sender.kind==='live'&&directTarget?.kind==='live'&&!directTarget.workflowRunId&&
      !this.sameProject(sender.projectPath,directTarget.projectPath)?await this.peerSendScope(sender,directTarget):undefined;
    if(directTarget&&pair&&this.peerDirectMainPair(sender,directTarget)){
      const existing=pair.contact;
      if(existing?.revokedAt)throw Error('双方通信已撤销，不能自动重连');
      const boundedGrant=pair.grants.some(row=>row.maxMessages>0&&this.matchesGrant(row,sender,directTarget));
      // An active explicit bounded grant is handled by the ordinary grant
      // path below so direct chat never bypasses its quota or revocation.
      if(!boundedGrant&&(!existing||existing.maxMessages===0)){
        if(existing){if(proof&&!await this.verifyPeerProof(senderChildId,proof))throw Error('会话证明无效');}
        else if(!proof||!await this.verifyPeerProof(senderChildId,proof))throw Error('普通会话 peer 访问缺少有效的会话证明');
        if(this.closed)throw Error('网关已关闭，消息未投递');
        // An established conversation can take mail without a live executor.
        // HuddleDelivery separately checks native turn/goal state before waking.
        const inboxGrant=directTarget.live?.mailboxIdle&&existing&&this.matchesGrant(existing,sender,directTarget)?existing.id:undefined;
        if(!inboxGrant&&!directTarget.live?.running&&!this.idleMainAdmitted(directTarget)){
          if(!await this.port.grantedIdleMain?.(directTarget.childId))throw Error('目标会话尚未运行或不在可见范围，不能接收 peer 消息');
          if(proof&&!await this.verifyPeerProof(senderChildId,proof))throw Error('会话证明无效');
        }
        const refreshedSender=this.peerParticipant(senderChildId),refreshedTarget=this.participantById(input.targetTaskId);
        if(this.closed||!refreshedTarget||!this.peerDirectMainPair(refreshedSender,refreshedTarget)||
          !this.sameProject(refreshedSender.projectPath,sender.projectPath)||!this.sameProject(refreshedTarget.projectPath,directTarget.projectPath))
          throw Error('直聊期间会话或项目发生变化');
        return this.sendPeer(refreshedSender,senderChildId,input,false,{direct:true,idleGrant:inboxGrant});
      }
    }
    if(!input.replyTo&&(sender.kind==='live'||sender.kind==='task'&&this.dispatching.size)){
      const target=this.participantById(input.targetTaskId);
      // A start receipt can precede thread.started. Hold only the caller's
      // original request, not a follow-up turn or an unbound mailbox row.
      if(target?.kind==='task'&&!target.childId&&!target.task!.hidden&&
          (target.parentId===senderChildId||sender.kind==='task'&&target.parentId===sender.parentId)&&
          this.sameProject(sender.projectPath,target.projectPath)){
        const round=this.latestRound(target.id);
        if(round&&this.dispatching.has(round.requestId)&&!this.pendingStops.has(round.id)){
          await new Promise<void>(resolve=>{
            const waiting=this.peerBindWaiters.get(target.id)??new Set<()=>void>();
            const complete=()=>{
              clearTimeout(timer);
              waiting.delete(complete);
              if(!waiting.size)this.peerBindWaiters.delete(target.id);
              resolve();
            };
            const timer=setTimeout(complete,10_000).unref();
            waiting.add(complete);
            this.peerBindWaiters.set(target.id,waiting);
          });
          if(this.closed)throw Error('网关已关闭，消息未投递');
          if(proof&&!await this.verifyPeerProof(senderChildId,proof))throw Error('会话证明无效');
          if(this.latestRoundId(target.id)!==round.id||this.pendingStops.has(round.id))throw Error('目标子任务轮次已变化或取消，消息未投递');
          return this.sendPeer(this.peerParticipant(senderChildId),senderChildId,input);
        }
      }
      if(sender.kind==='live'&&target?.kind==='live'&&!target.workflowRunId&&!this.sameProject(sender.projectPath,target.projectPath)){
        const grant=pair?.grants.find(row=>this.matchesGrant(row,sender,target));
        if(grant&&!target.live!.running&&await this.port.grantedIdleMain?.(target.childId)){
          if(proof&&!await this.verifyPeerProof(senderChildId,proof))throw Error('会话证明无效');
          return this.sendPeer(this.peerParticipant(senderChildId),senderChildId,input,false,{idleGrant:grant.id});
        }
      }
    }
    return this.sendPeer(sender,senderChildId,input);
  }
  // Host/human sender entry for in-process gateway wiring only (the Huddle
  // human operator path). There is deliberately no HTTP route for this: the
  // HTTP peer entry stays the only model-reachable send path with its
  // childId+proof gate. A hosted caller that already verified group
  // membership (AgentBus) sends through the exact same queue, idempotency,
  // depth/expiry bounds and delivery drain as agent senders. The sender is
  // the fixed host participant, never a caller-named agent, and the target
  // resolves and validates exactly as in sendPeer. The host participant
  // carries the target's project (and workflow run, when the target is a
  // workflow node) so the ordinary same-project/workflow scope and closed-run
  // checks apply unchanged.
  async peerSendFromHost(input:PeerSendInput){
    const target=this.participantById(input.targetTaskId);
    if(!target)throw Error('目标子任务不存在');
    return this.sendPeer(this.hostPeerParticipant(target.projectPath,target.workflowRunId),hostPeerParticipantId,input);
  }
  // User-initiated send inside one authenticated main session's own Huddle
  // conversation. The HTTP route already verified an authenticated local user
  // manages that thread, so no Agent session proof is minted or accepted.
  // The sender stays that session's own mailbox (same reference and ACL as
  // its conversation reads), so sendPeer keeps the ordinary same-project
  // scope, reply binding, limits, idempotency and real receipt. Subagent or
  // non-main senders, other owners' subagents and other workspaces are
  // refused before a row is written.
  private userThreadPeerSender(threadId:string){
    if(this.closed)throw Object.assign(Error('网关已关闭，消息未投递'),{statusCode:503});
    const sender=this.participantByChild(threadId);
    if(!sender||sender.kind!=='live'||sender.id!==threadId||sender.childId!==threadId||
      sender.workflowRunId||sender.live?.hidden||!this.directMain(sender))
      throw Object.assign(Error('仅普通主会话可以发送会话内 Huddle 消息'),{statusCode:403});
    return sender;
  }
  async userThreadPeerTargets(threadId:string){
    this.userThreadPeerSender(threadId);
    const entries=await this.peerTargets(threadId,{limit:500});
    const sender=this.userThreadPeerSender(threadId);
    const peers:{peerId:string;name:string}[]=[];
    for(const entry of entries){
      if(entry.kind!=='session'||entry.scope!=='same-project'||typeof entry.taskId!=='string')continue;
      const target=this.participantById(entry.taskId);
      if(!target||!this.directMain(target)||target.live?.agent==='host'||!this.sameProject(sender.projectPath,target.projectPath))continue;
      peers.push({peerId:target.id,name:cleanTaskDisplayName(target.name)||target.id});
      if(peers.length===100)break;
    }
    return peers;
  }
  async peerSendFromUserThread(threadId:string,input:HuddleThreadSendInput):Promise<HuddleThreadSendResult>{
    const sender=this.userThreadPeerSender(threadId);
    const target=this.participantById(input.peerId);
    if(!target||target.id===geminiVirtualPeerId||target.childId.startsWith(geminiRemoteParentPrefix))
      throw Object.assign(Error('目标会话不存在'),{statusCode:404});
    if(target.id===hostPeerParticipantId||target.live?.agent==='host')
      throw Object.assign(Error('不能向该目标发送会话内 Huddle 消息'),{statusCode:403});
    if(target.kind==='live'&&(target.workflowRunId||!this.directMain(target)))
      throw Object.assign(Error('目标不是可直达的主会话'),{statusCode:403});
    if(target.kind==='task'&&target.parentId!==sender.childId)
      throw Object.assign(Error('只能联系当前会话负责的目标'),{statusCode:403});
    if(!this.sameProject(target.projectPath,sender.projectPath))
      throw Object.assign(Error('只能联系当前会话所在工作区内的目标'),{statusCode:403});
    return this.sendPeer(sender,threadId,{targetTaskId:target.id,kind:input.kind,text:input.text,
      ...(input.replyTo?{replyTo:input.replyTo}:{}),clientRequestId:input.clientRequestId});
  }
  async externalMailPreviewsAsync(){
    if(!this.hasDatabase||this.closed)return [];
    this.database();
    try{
      const {rows}=await this.mailWriter.mailbox<{rows:{sessionId:string|null;workspace:string;preview:string}[]}>({
        op:'externalPreviews',prefix:geminiRemoteParentPrefix,limit:60,
      });
      if(Array.isArray(rows))return rows;
    }catch{/* fall back to synchronous preview read when native op is unavailable */}
    return this.externalMailPreviews();
  }
  externalMailPreviews(){
    if(!this.hasDatabase||this.closed)return [];
    const rows=(this.file!==':memory:'
      ? (rustReadSync<{rows?:PeerMessage[]}>('task_grants_read',{file:this.file,action:'externalMailPreviewRows'})?.rows??[])
      : this.database().prepare(`SELECT id,senderTaskId,senderChildId,targetChildId,projectPath,substr(text,1,340) AS text,state
      FROM peer_messages WHERE senderTaskId GLOB 'gemini-remote:*' OR targetTaskId GLOB 'gemini-remote:*'
      ORDER BY createdAt DESC,rowid DESC LIMIT 60`).all() as PeerMessage[]);
    return rows.map(row=>{
      const incoming=row.senderTaskId.startsWith(geminiRemoteParentPrefix);
      return {sessionId:incoming?row.targetChildId:row.senderChildId,workspace:row.projectPath,
        preview:(incoming?'Gemini → 我':'我 → Gemini')+(row.state==='read'?' · 已读':' · 已入箱')+'：'+
          (incoming?legacyGeminiExternalBody(row.text):row.text).slice(0,200)};
    });
  }
  async takeExternalHint(childId:string){
    if(!this.hasDatabase||this.closed)return;
    const target=this.participantByChild(childId);
    if(!target)return;
    const identity=this.mailboxIdentity(target);
    const {row}=await this.mailWriter.mailbox<{row:(MailScope&{id:string;kind:string})|null}>({...identity,op:'hint'});
    if(!row||this.closed||!this.mailScope(row))return;
    const {ok}=await this.mailWriter.mailbox<{ok:boolean}>({...identity,op:'claimHint',id:row.id});
    if(ok)return '[huddle] from Gemini via MCP · '+row.kind+' '+row.id+' 已入箱，请用 cross_harness_peer_history 查看。';
  }
  private externalPeer(parentId:string,projectPath:string):PeerParticipant{
    const id=this.geminiPeerParent(parentId);
    return {id,childId:id,parentId:id,projectPath,model:'gemini',name:'Gemini via MCP',kind:'live',
      live:{sessionId:id,projectPath,running:true},workflowRunId:null,workflowNodeId:null};
  }
  async huddleExternalSend(parentId:string,projectPath:string,input:PeerSendInput,urgent:boolean){
    const project=this.geminiPeerProject(projectPath);
    const target=this.participantById(input.targetTaskId);
    if(!target||target.childId!==input.targetTaskId||!geminiHuddleDirectory(project,target.projectPath))throw Error('Agent is no longer available in this workspace.');
    // The OAuth parent is bound to the allowlisted root. Keep the actual
    // session directory on both ends so local replyTo checks stay exact.
    const sender=this.externalPeer(parentId,target.projectPath);
    const {message,duplicate}=await this.sendPeer(sender,parentId,input,true);
    let guide='guide' in message?message.guide:undefined;
    // The mailbox is authoritative. An urgent hint never creates a new turn
    // and is never replayed after restart or an uncertain transport result.
    const wakePolicy = 'wakePolicy' in message ? (message as { wakePolicy?: string }).wakePolicy : undefined;
    if (urgent && !duplicate && target.live?.running && target.live?.canSteer && this.port.steer) {
      const binding={id:message.messageId,parent:parentId,child:target.childId};
      const claim=await this.mailWriter.mailbox<{ok:boolean}>({op:'claimGuide',...binding});
      if(claim.ok){
        try{
          const result=await this.port.steer(target.childId,'[huddle] from Gemini via MCP · 紧急纠偏，请查收外部信箱消息 '+message.messageId+'。',message.messageId);
          guide=result.delivery==='guide'?'live':'native-queue';
        }catch{guide='failed';}
        await this.mailWriter.mailbox({op:'finishGuide',...binding,guide});
      }
    } else if (!duplicate && target.kind === 'live' && !target.live?.running && target.childId && wakePolicy !== 'passive') {
      // Non-running workspace session: trigger HuddleDelivery wake check after enqueue.
      this.port.peerMailArrived?.(target.childId);
    }
    return {
      message_id:message.messageId,
      state:message.state,
      duplicate,
      guide,
      ...(wakePolicy ? { wakePolicy } : {}),
    };
  }
  async huddleExternalMessages(parentId:string,projectPath:string,opts:{limit:number;afterMessageId?:string;unreadOnly?:boolean;readMessageIds?:string[]}){
    const id=this.geminiPeerParent(parentId),project=this.geminiPeerProject(projectPath);
    this.database();
    const candidates=await this.mailWriter.mailbox<{paths:string[]}>({op:'externalPaths',parent:id});
    // Same lexical and physical boundary as geminiHuddleDirectory, without
    // blocking other callers on every directory of a historical workspace.
    const paths:string[]=[];
    await Promise.all(candidates.paths.map(async dir=>{
      if(!path.isAbsolute(dir)||!insidePath(project,dir))return;
      if(!path.relative(project,dir)){paths.push(dir);return;}
      const actual=await realpath(dir).catch(()=>undefined);
      if(actual&&insidePath(project,actual))paths.push(dir);
    }));
    if(this.closed)throw Error('网关已关闭');
    const {rows,marked}=await this.mailWriter.mailbox<{rows:PeerMessage[];marked:string[]}>({
      op:'externalPage',parent:id,paths,limit:opts.limit,afterMessageId:opts.afterMessageId,
      unreadOnly:opts.unreadOnly,readMessageIds:opts.readMessageIds
    });
    if(marked.length)this.port.externalMailChanged?.();
    return {marked,messages:rows.map(r=>{const text=this.peerMessageBody(r);return {message_id:r.id,agentId:r.senderTaskId===id?r.targetChildId:r.senderChildId,direction:r.senderTaskId===id?'outgoing':'incoming',
      kind:r.kind,replyTo:r.replyTo,state:r.state,text:text.slice(0,500),truncated:text.length>500,createdAt:r.createdAt,readAt:r.readAt,...(r.processedAt?{processedAt:r.processedAt,processedBy:r.processedBy}:{}),...(r.repliedAt?{repliedAt:r.repliedAt,repliedBy:r.repliedBy}:{}),...(r.injectedAt?{injectedAt:r.injectedAt}:{}),guide:r.guide};})};
  }
  private sendBinding(p:PeerParticipant){
    return {id:p.id,child:p.childId,task:p.kind==='task',parent:p.parentId,project:p.projectPath,
      run:p.workflowRunId,node:p.workflowNodeId,generation:p.workflowRunId?this.workflowRunGeneration(p.workflowRunId):undefined};
  }
  private async sendPeer(sender:PeerParticipant,senderChildId:string,input:PeerSendInput,allowRecentIdleLive=false,contact?:{idleGrant?:string;direct?:boolean}){
    const text=input.text.trim();
    if(!text)throw Error('peer 消息不能为空');
    if(text.length>peerTextLimit)throw Error(`peer 消息不能超过 ${peerTextLimit} 字`);
    if(input.clientRequestId!==undefined&&(input.clientRequestId.length<1||input.clientRequestId.length>160))throw Error('clientRequestId 长度无效');
    if(input.replaceMessageId!==undefined&&!input.replaceMessageId.trim())throw Error('replaceMessageId 不能为空');
    const ackPolicy=input.ackPolicy&&input.ackPolicy!=='none'?input.ackPolicy:undefined;
    if(input.ackStatus&&!input.replyTo)throw Error('ackStatus 仅用于带 replyTo 的回复');
    if(ackPolicy&&(input.replyTo||input.kind==='reply'))throw Error('回复不能要求再次回执');
    const {kind:peerKind,expiresAt:peerExpiresAt}=this.resolvePeerKind(ackPolicy?{...input,kind:'ask'}:input);
    // The virtual address is resolved from the trusted child link, never from
    // caller-supplied identity: parent and canonical project come from the task
    // that owns this child session. Ordinary live sessions never gain it.
    if(input.targetTaskId===geminiVirtualPeerId){
      if(ackPolicy||input.ackStatus)throw Error('远端虚拟地址不支持交接回执');
      if(input.replaceMessageId)throw Error('远端虚拟地址不支持替换');
      if(sender.kind!=='task')throw Error('当前会话不是由网关管理的子任务，不能使用远端 peer 地址');
      return this.peerSendToVirtual(sender,text,input);
    }
    const externalReply=input.targetTaskId.startsWith(geminiRemoteParentPrefix);
    let candidate=externalReply?this.externalPeer(input.targetTaskId,sender.projectPath):this.participantById(input.targetTaskId);
    if(!candidate)throw Error('目标子任务不存在');
    const hostSender=sender.id===hostPeerParticipantId;
    let scope:PeerSendScope|undefined;
    const local=this.sameProject(candidate.projectPath,sender.projectPath);
    const recentSince=local&&!input.replyTo&&!hostSender&&!candidate.live?.running&&candidate.live?.mailboxIdle&&
      this.peerDirectMainPair(sender,candidate)&&!this.idleMainAdmitted(candidate)
      ?new Date(Date.now()-idleLivePresenceWindowMs).toISOString():undefined;
    if(!local||(input.replyTo&&!hostSender)||recentSince){
      scope=await this.peerSendScope(sender,candidate,input.replyTo,recentSince);
      // Reading the grant yields to the host. Re-resolve session ownership
      // before using the pair, including aliases for a workflow participant.
      const currentSender=hostSender||sender.id.startsWith(geminiRemoteParentPrefix)?sender:this.peerParticipant(senderChildId);
      const currentTarget=externalReply?candidate:this.participantById(input.targetTaskId);
      if(!currentTarget||currentSender.id!==sender.id||currentSender.childId!==sender.childId||currentTarget.id!==candidate.id||currentTarget.childId!==candidate.childId||
          !this.sameProject(currentSender.projectPath,sender.projectPath)||!this.sameProject(currentTarget.projectPath,candidate.projectPath))
        throw Error('直聊期间会话或项目发生变化');
      sender=currentSender;
      candidate=currentTarget;
    }
    const target=candidate;
    if(externalReply&&(!input.replyTo||scope?.quoteProject!==sender.projectPath))throw Error('只能回复发给本会话的外部消息');
    if(target.id===sender.id)throw Error('不能向自己发送 peer 消息');
    const targetTask=target.kind==='task'?target.task!:undefined;
    const sameParent=sender.kind==='task'&&target.kind==='task'&&sender.task!.parentId===target.task!.parentId;
    const sameWorkspace=this.sameProject(target.projectPath,sender.projectPath);
    const workflowPeer=Boolean(sender.workflowRunId&&target.workflowRunId===sender.workflowRunId);
    const contactRow=scope?.contact;
    if(contactRow?.revokedAt&&this.peerDirectMainPair(sender,target))throw Error('双方通信已撤销，不能自动重连');
    const matchingGrants=scope?.grants.filter(row=>this.matchesGrant(row,sender,target))??[];
    const explicitGrant=matchingGrants.find(row=>row.maxMessages>0);
    const boundedContact=Boolean(contactRow&&!contactRow.revokedAt&&contactRow.maxMessages>0)||Boolean(explicitGrant);
    const directPair=!sameWorkspace&&!boundedContact&&this.peerDirectMainPair(sender,target);
    if(contact?.direct&&(!directPair||!scope))throw Error('跨项目通信授权已变化');
    const direct=contact?.direct?this.directContactGrant(sender,target,contactRow??null):undefined;
    const existingGrant=direct?.grant??explicitGrant??matchingGrants[0];
    const offer=direct?.offer;
    if(contact?.idleGrant&&existingGrant?.id!==contact.idleGrant)throw Error('跨项目通信授权已变化');
    if(direct?.grant&&!this.matchesGrant(direct.grant,sender,target)||offer&&(sameWorkspace||!this.matchesGrant(offer,sender,target)))throw Error('直聊期间会话或项目发生变化');
    const grant=existingGrant??offer;
    if(targetTask&&targetTask.hidden!==0)throw Error('目标子任务已关闭，不能接收 peer 消息');
    // A closed run outranks any row flag: even a step that looks open must not
    // accept new traffic once its run reached a terminal state.
    if(target.workflowRunId&&this.workflowRunClosed(target.workflowRunId))throw Error('目标运行已结束，不能接收 peer 消息');
    if(!target.childId)throw Error('目标子任务尚未建立会话，暂时不能接收 peer 消息');
    if(!sameWorkspace&&!grant&&!directPair)throw Error('peer 消息只能发给同一项目下的子任务或会话，跨项目需要本机授权');
    const digest=fingerprint({senderTaskId:sender.id,targetTaskId:target.id,text,kind:peerKind,...(ackPolicy?{ackPolicy}:{}),...(input.ackStatus?{ackStatus:input.ackStatus}:{}),expiresAt:input.expiresAt??null,replyTo:input.replyTo??null,...(input.replaceMessageId?{replaceMessageId:input.replaceMessageId}:{})});
    // Only the host can resolve filesystem aliases. Bind the actual stored
    // spelling to the recipient and grant again inside the writer transaction.
    const quoteProject=scope?.quoteProject&&this.sameProject(scope.quoteProject,sender.projectPath)?scope.quoteProject:undefined;
    // A reply is bound to its original message again in the writer transaction.
    // The host's recent-turn map can be empty immediately after a gateway swap.
    const idlePair=target.live?.mailboxIdle&&this.peerDirectMainPair(sender,target);
    const admittedContact=contact?.direct&&contact.idleGrant?idlePair:!!contact;
    const idleDenied=target.kind==='live'&&!target.live!.running&&!admittedContact&&
      !(sameWorkspace&&idlePair&&(quoteProject||scope?.recentProject&&this.sameProject(scope.recentProject,sender.projectPath)))&&
      !((allowRecentIdleLive||(!hostSender&&!input.replyTo))&&this.idleMainAdmitted(target));
    const roundId=input.clientRequestId
      ?'peer-'+createHash('sha256').update(`${sender.id}\0${input.clientRequestId}`).digest('hex').slice(0,40)
      :randomUUID();
    // Only an explicit node address requests a workflow handoff.
    const handoff=workflowPeer&&input.targetTaskId===`workflow:${target.workflowRunId}:${target.workflowNodeId}`;
    const deliveryMode:PeerDeliveryMode=target.kind==='live'
      ?(hostSender&&this.port.steer&&target.live!.canSteer&&workflowPeer?'steer':'mailbox')
      :(handoff||hostSender?'followup':'mailbox');
    if((ackPolicy||input.ackStatus)&&(deliveryMode!=='mailbox'||externalReply||workflowPeer))throw Error('交接回执仅支持本地普通信箱');
    if(input.replaceMessageId&&deliveryMode!=='mailbox')throw Error('仅允许替换未投递的信箱消息');
    // The dispatched round keeps the target's own inherited policy and can
    // only be narrowed by the sender's scope. Nothing here grants permissions.
    // Mailbox/steer rows create no round, so no policy is widened either: the
    // stored value only bounds any later followup-shaped handling. A host
    // message keeps the target's own policy exactly (the host holds no
    // sender scope to narrow by, and the delegation default would widen it).
    let deliveryPolicy=sender.id===hostPeerParticipantId&&target.kind==='task'
      ?this.storedPolicy(target.task!)
      :sender.kind==='task'&&target.kind==='task'
      // Cross-parent in-project pairs are message-only communication: the
      // sender contributes no writable scope to the target's round, exactly
      // like a grant pair. Same-parent/workflow pairs keep the historical
      // intersection unchanged.
      ?intersectSubagentPolicies(this.storedPolicy(target.task!),(grant||(!sameParent&&!workflowPeer))?{...this.storedPolicy(sender.task!),writablePaths:null}:this.storedPolicy(sender.task!))
      :sender.kind==='task'?{...this.storedPolicy(sender.task!),writablePaths:null}:defaultDelegationPolicy();
    if(target.childId&&this.port.seatPolicy){
      const seatPolicy=await Promise.resolve(this.port.seatPolicy(target.childId,target.projectPath)).catch(()=>undefined);
      if(seatPolicy)deliveryPolicy=intersectSubagentPolicies(deliveryPolicy,seatPolicy);
    }
    const stamp=new Date().toISOString();
    const row:PeerMessage={ackPolicy,ackStatus:input.ackStatus,id:randomUUID(),roundId,senderTaskId:sender.id,senderChildId,targetTaskId:target.id,targetChildId:target.childId,replyTo:input.replyTo??null,parentId:sender.parentId,projectPath:target.projectPath,text,fingerprint:digest,deliveryPolicy:JSON.stringify(deliveryPolicy),deliveryMode,depth:0,state:deliveryMode==='mailbox'?'inboxed':'queued',requestId:null,error:null,attempts:0,createdAt:stamp,deliveredAt:deliveryMode==='mailbox'?stamp:null,failedAt:null,completedAt:null,resultState:null,resultError:null,guide:null,grantId:grant?.id??null,kind:peerKind,expiresAt:peerExpiresAt,readAt:null};
    const result=await this.mailWriter.send<PeerMessage>({
      op:'send',row:{...row,clientRequestId:input.clientRequestId,rootAskId:input.rootAskId??null,budget:input.budget??null},sender:this.sendBinding(sender),target:this.sendBinding(target),
      rootAskId:input.rootAskId,parentAskId:input.parentAskId,budget:input.budget,
      quoteProject,idleDenied,grant,offer:!!offer&&!existingGrant,replace:input.replaceMessageId,
      workflowScope:sender.workflowRunId?(sender.kind==='task'?sender.parentId:this.workflowRunScope(sender.workflowRunId)):undefined,
      senderHinted:targetTask?.parentId===senderChildId&&!!this.idleTaskAsk(row,targetTask)
    });
    // Describe the policy at enqueue time. Only the delivery worker can establish a wake.
    const receipt=(sent:PeerMessage)=>{
      const message=this.peerView(sent,sender.id,targetTask);
      if(message.deliveryState!=='inboxed'||sent.deliveryMode!=='mailbox'||externalReply||
        target.kind!=='live'||target.workflowRunId||target.workflowNodeId||target.live?.hidden)return message;
      const agent=target.live?.agent||threadAgent(target.childId);
      const wakeableHarnesses=new Set(['codex','pi','antigravity','claude','zcode','opencode','grok','deepseek','hermes','commandcode','acp']);
      if(!wakeableHarnesses.has(agent))return {...message,wakePolicy:'passive',autoWake:false,
        deliveryHint:message.deliveryHint??'已入箱，该会话不会自动唤醒。'};
      if(sent.kind==='tell'){
        const tellWakeThreshold=this.settings.tellWakeThreshold;
        return {...message,wakePolicy:'threshold',tellWakeThreshold,
          deliveryHint:`已入箱。告知攒满 ${tellWakeThreshold} 条才触发空闲唤醒。需对方接手或确认时，未投递前可用 kind=ask 和 replaceMessageId 替换。`};
      }
      return {...message,wakePolicy:sent.kind==='ask'?'whenIdle':'replyToAsk',
        deliveryHint:sent.kind==='ask'?'已入箱，正常结束后可合并唤醒。以回复确认接手。':'已入箱，回复有效请求时可在空闲后合并唤醒。'};
    };
    if(result.duplicate)return {message:receipt(result.row),duplicate:true as const};
    row.createdAt=result.createdAt;
    row.deliveredAt=deliveryMode==='mailbox'?result.createdAt:null;
    row.depth=result.depth;
    row.ackStatus=result.ackStatus??row.ackStatus;
    row.grantId=result.grantId;
    row.expiresAt=result.expiresAt;
    if(externalReply){this.port.externalMailChanged?.();return {message:this.peerView(row,sender.id),duplicate:false as const};}
    if(deliveryMode==='mailbox'){
      if(workflowPeer&&peerKind==='ask')this.schedulePeerDrain();
      this.port.peerMailArrived?.(target.childId);
      const childId=target.childId;
      if(this.progressSubscribers.has(childId)){
        void this.mailWriter.warm(childId).then(()=>this.notifyProgress(childId));
      }
      // Runtime visibility without a turn: a mailbox row is readable by the
      // target in its own current turn, so announce its arrival as a hub
      // event on the target thread instead of steering or starting a turn.
      this.publishRuntimeEvent({type:'tool.completed',threadId:target.childId,itemId:`peer-message:${row.id}`,title:'peer 消息',status:'ok',detail:text.slice(0,500),messageSource:{kind:'thread',threadId:senderChildId,name:sender.name||'peer 会话'}});
    }else{
      // A busy node without an eligible guide can only progress on a turn
      // boundary. Do not race the workflow's failure/stop handling with an
      // asynchronous pass that sees the node just after it became idle.
      if(targetTask&&this.port.running(target.childId)&&
          !(this.port.steer&&this.guideAllowed(row,targetTask,sender,deliveryPolicy)))this.ensurePeerMonitor();
      else this.schedulePeerDrain();
    }
    return {message:receipt(row),duplicate:false as const};
  }
  // A Gemini child writing to its virtual peer. Sender task, parent and
  // canonical project all come from the verified child link; the row records
  // that concrete sender so the local history and reply checks stay scoped to
  // this child rather than the whole OAuth project.
  private async peerSendToVirtual(participant:PeerParticipant,text:string,input:PeerSendInput){
    const sender=participant.task!;
    const parent=this.geminiPeerParent(sender.parentId),project=this.geminiPeerProject(sender.projectPath);
    const {kind:peerKind,expiresAt:peerExpiresAt}=this.resolvePeerKind(input);
    const digest=fingerprint({parentId:parent,projectPath:project,direction:'outbound',senderTaskId:sender.id,text,kind:peerKind,expiresAt:input.expiresAt??null,replyTo:input.replyTo??null});
    const row:GeminiPeerMessage={id:randomUUID(),parentId:parent,projectPath:project,direction:'outbound',taskId:geminiVirtualPeerId,senderTaskId:sender.id,senderChildId:sender.childId,senderLabel:sender.name||sender.id,replyTo:input.replyTo??null,text,fingerprint:digest,depth:0,state:'queued',kind:peerKind,expiresAt:peerExpiresAt,error:null,roundId:null,requestId:null,createdAt:new Date().toISOString(),deliveredAt:null,claimedAt:null,completedAt:null,resultState:null,resultError:null,clientRequestId:input.clientRequestId??null};
    const result=await this.mailWriter.send<GeminiPeerMessage>({op:'sendVirtual',row,sender:this.sendBinding(participant)});
    if(result.duplicate)return {message:this.peerViewGemini(result.row,sender.id),duplicate:true as const};
    row.createdAt=result.createdAt;
    row.depth=result.depth;
    return {message:this.peerViewGemini(row,sender.id),duplicate:false as const};
  }
  private peerViewGemini(row:GeminiPeerMessage,viewerTaskId:string){
    const direction=row.direction==='outbound'?'outgoing' as const:'incoming' as const;
    return {messageId:row.id,roundId:row.roundId??undefined,direction,remote:true as const,
      senderTaskId:row.senderTaskId??undefined,senderChildId:row.senderChildId??undefined,
      senderLabel:row.senderLabel,targetTaskId:row.direction==='outbound'?geminiVirtualPeerId:row.taskId,
      replyTo:row.replyTo??undefined,depth:row.depth,state:row.state,kind:row.kind==='ask'||row.kind==='reply'?row.kind:'tell' as PeerMessageKind,...(row.expiresAt?{expiresAt:row.expiresAt,expired:this.peerMessageExpired(row)}:{}),text:row.text,
      error:row.error??undefined,resultState:row.resultState??undefined,resultError:row.resultError??undefined,
      createdAt:row.createdAt,deliveredAt:row.deliveredAt??undefined,claimedAt:row.claimedAt??undefined,completedAt:row.completedAt??undefined};
  }
  // Delivery pass for queued peer messages. The wait itself is the capacity
  // contract: the target's follow-up is only submitted after its running turn
  // released its directory claim, and the same stable round id is reused.
  async peerTick(){await this.drainPeerMessages(true);}
  private participantOfTask(task:Task,name=this.effectiveTaskName(task)):PeerParticipant{
    return {id:task.id,childId:task.childId||'',parentId:task.parentId,projectPath:task.projectPath,model:task.model,name,kind:'task',task,workflowRunId:task.workflowRunId??null,workflowNodeId:task.workflowNodeId??null};
  }
  private participantOfLive(session:LivePeerSession):PeerParticipant{
    return {id:session.sessionId,childId:session.sessionId,parentId:`live:${session.sessionId}`,projectPath:session.projectPath,model:session.model||session.agent||'unknown',name:cleanTaskDisplayName(session.name),kind:'live',live:session,workflowRunId:session.workflowRunId??null,workflowNodeId:session.workflowNodeId??null};
  }
  private hostPeerParticipant(projectPath:string,workflowRunId:string|null):PeerParticipant{
    return {id:hostPeerParticipantId,childId:hostPeerParticipantId,
      parentId:workflowRunId?this.workflowRunScope(workflowRunId):'host',
      projectPath,model:'host',name:'人类操作者',kind:'live',
      live:{sessionId:hostPeerParticipantId,agent:'host',model:'host',name:'人类操作者',projectPath,running:true,canSteer:false,hidden:false},
      workflowRunId,workflowNodeId:null};
  }
  // The sender a stored row was written by, reconstructed for delivery. Host
  // rows have no task/live participant to look up, so they rebuild the fixed
  // host participant from the row's own project and run scope.
  private peerSenderOf(row:MailScope):PeerParticipant|undefined{
    const senderTask=this.task(row.senderTaskId);
    if(senderTask)return this.participantOfTask(senderTask);
    if(row.senderTaskId===hostPeerParticipantId)
      return this.hostPeerParticipant(row.projectPath,row.parentId.startsWith('workflow-run:')?row.parentId.slice('workflow-run:'.length):null);
    return this.participantById(row.senderTaskId);
  }
  private liveSessionList(scope:'running'|'recentIdle'|'all'='all'):LivePeerSession[]{
    try{return this.port.liveSessions?.(scope)||[];}catch{return [];}
  }
  private liveSessionById(id:string){
    return this.port.liveSession?this.port.liveSession(id):this.liveSessionList().find(row=>row.sessionId===id&&!row.hidden);
  }
  private participantByChild(childId:string):PeerParticipant|undefined{
    const task=this.linked(childId);
    if(task&&task.childId===childId)return this.participantOfTask(task);
    const session=this.liveSessionById(childId);
    return session?this.participantOfLive(session):undefined;
  }
  private participantById(id:string):PeerParticipant|undefined{
    const task=this.task(id);
    if(task)return this.participantOfTask(task);
    // A running participant is also addressable by its session (child) id:
    // Huddle discovery returns the session id as the agent id, while the
    // historical peer tools return the task id. Resolution only finds the
    // participant; every authorization check in peerSend still runs on it.
    const linkedTask=this.linked(id);
    if(linkedTask?.childId===id)return this.participantOfTask(linkedTask);
    // An unstarted workflow node carries the stable synthetic id
    // workflow:<runId>:<nodeId>; resolve it to that node's one task row so
    // peerSend can reject it for the real reason (no session yet, closed run)
    // instead of reporting a missing target. One node has one task row.
    if(id.startsWith('workflow:')){
      const rest=id.slice('workflow:'.length),split=rest.indexOf(':');
      if(split>0){
        const runId=rest.slice(0,split),nodeId=rest.slice(split+1);
        const row=(this.file!==':memory:'
          ? (rustReadSync<{row?:Task|null}>('task_grants_read',{file:this.file,action:'workflowNodeTask',runId,nodeId})?.row??undefined)
          : (this.database().prepare('SELECT * FROM tasks WHERE workflowRunId=? AND workflowNodeId=? ORDER BY rowid DESC LIMIT 1').get(runId,nodeId) as Task|undefined));
        if(row)return this.participantOfTask(row);
      }
    }
    const session=this.liveSessionById(id);
    return session?this.participantOfLive(session):undefined;
  }
  // The only sender resolution peer messaging uses. A child task resolves
  // through its stored session link; an ordinary session resolves only when
  // the trusted host lists it as a gateway-hosted session. An invented or
  // foreign thread id resolves nowhere, whatever the caller claims.
  private peerParticipant(senderChildId:string):PeerParticipant{
    const sender=this.participantByChild(senderChildId);
    if(!sender)throw Error('当前会话不是由网关管理的子任务或网关托管活动会话，不能发送 peer 消息');
    return sender;
  }
  // ---- Per-session peer proof ------------------------------------------------
  // Standalone issuers and AgentHost share a hash-only ledger. No route
  // exposes issuance. Never interpret a failed lookup as an unbound child.
  issuePeerProof(childId:string){return this.peerProofs.issue(childId);}
  private async readProof(childId:string,proof?:string){
    if(this.closed||!peerProofChildPattern.test(childId))throw Error('会话证明无效');
    this.database();
    const hash=proof?createHash('sha256').update(proof).digest('hex'):undefined;
    const verdict=await this.mailWriter.mailbox<{valid:boolean;issued:boolean}>({op:'peerProof',childId,hash});
    if(this.closed||typeof verdict.valid!=='boolean'||typeof verdict.issued!=='boolean')throw Error('会话证明验证失败');
    return verdict;
  }
  async verifyPeerProof(childId:string,proof?:string){
    if(!proof||typeof proof!=='string'||proof.length>512||!peerProofChildPattern.test(childId))return false;
    return (await this.readProof(childId,proof)).valid;
  }
  async peerProofRequired(childId:string,proof?:string){
    if(proof||this.participantByChild(childId)?.kind==='live')return true;
    return (await this.readProof(childId)).issued;
  }
  async assertPeerProof(childId:string,proof?:string){
    const ok=proof!==undefined?await this.verifyPeerProof(childId,proof):!await this.peerProofRequired(childId);
    if(!ok)throw Error('普通会话 peer 访问缺少有效的会话证明');
  }
  // Local management read for the activity surface: the given session's peer
  // history (newest first, at most 24; never marks mail read) with labels
  // resolved from task rows or the hosted-session registry. Returns undefined
  // for an unknown or unbound session so the route can answer 404.
  async peerActivityFor(sessionKey:string,limit=24){
    const participant=this.participantByChild(sessionKey)||this.participantById(sessionKey);
    if(!participant?.childId||participant.task?.hidden)return undefined;
    const capped=Math.max(1,Math.min(24,Number(limit)||24));
    const rows=await this.peerHistory(participant.childId,capped);
    const labels=new Map<string,string>();
    const labelFor=(id?:string)=>{
      if(!id)return '';
      if(id===geminiVirtualPeerId||id.startsWith(geminiRemoteParentPrefix))return 'Gemini 远端';
      if(id===hostPeerParticipantId)return '人类操作者';
      const cached=labels.get(id);
      if(cached)return cached;
      const session=this.liveSessionById(id);
      const owner=session?undefined:this.task(id);
      const label=cleanTaskDisplayName(session?.name)||session?.model||this.effectiveTaskName(owner)||owner?.model||id;
      labels.set(id,label);
      return label;
    };
    return {sessionId:participant.childId,messages:rows.map(row=>({
      ...row,
      senderLabel:((row as {senderLabel?:string}).senderLabel??labelFor((row as {senderTaskId?:string}).senderTaskId))||undefined,
      targetLabel:((row as {targetLabel?:string}).targetLabel??labelFor((row as {targetTaskId?:string}).targetTaskId))||undefined,
    }))};
  }
  // Local-admin conversation read over durable peer_messages, strictly
  // read-only: it never marks mail read, claims hints, or drains delivery.
  // A row is visible only when the requested session is its resolved
  // participant on one side (participant id + child/session id, exactly as
  // peerHistory scopes a participant's own history; the participant column
  // alone when no child id is known for that participant) and the row is
  // still active under the same rule peerHistory applies to a single
  // scoped read: not past expiresAt and its grant, when it carries one,
  // is not revoked. No shared Huddle room is required.
  //
  // Apply live session display names only for contacts that Rust could not
  // resolve from huddle_me or tasks/rounds. Fallback (taskModel or 未命名会话)
  // is already populated on each peer row.
  private fillLivePeerNames(peers:HuddleConversationPeer[],unresolved:Array<{index:number;childId:string}>){
    const liveById=new Map<string,LivePeerSession|undefined>();
    let liveList:Map<string,LivePeerSession>|undefined;
    const liveFor=(id:string)=>{
      if(!liveById.has(id)){
        liveById.set(id,this.port.liveSession?this.liveSessionById(id)
          :(liveList??=new Map(this.liveSessionList().filter(session=>!session.hidden).map(session=>[session.sessionId,session]))).get(id));
      }
      return liveById.get(id);
    };
    for(const {index,childId} of unresolved){
      const peer=peers[index];
      if(!peer||!childId)continue;
      const session=liveFor(childId);
      const name=cleanTaskDisplayName(session?.name)||session?.model;
      if(name)peer.name=name;
    }
  }
  private conversationCursor(cursor:string|undefined,shape:'peers'|'messages'):
    {createdAt:string;id:string;pos:number}|undefined{
    if(!cursor)return undefined;
    try{
      const parsed=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')) as {c?:unknown;i?:unknown;r?:unknown};
      if(typeof parsed?.c!=='string'||typeof parsed?.i!=='string'||!parsed.c||!parsed.i||parsed.c.length>64||parsed.i.length>512
        ||!Number.isFinite(Date.parse(parsed.c)))throw Error('bad cursor');
      if(shape==='messages'&&!(typeof parsed.r==='number'&&Number.isInteger(parsed.r)&&parsed.r>=0))throw Error('bad cursor');
      return {createdAt:parsed.c,id:parsed.i,pos:typeof parsed.r==='number'?parsed.r:0};
    }catch{throw Error('cursor 无效');}
  }
  async huddleConversations(options:{sessionId:string;peerId?:string;limit?:number;cursor?:string},visibleThread?:(id:string)=>{title:string}|undefined):Promise<HuddleConversationsPage>{
    const limit=options.limit===undefined?50:Math.trunc(options.limit);
    if(!Number.isFinite(limit)||limit<1||limit>100)throw Error('limit 无效');
    const cursor=this.conversationCursor(options.cursor,options.peerId?'messages':'peers');
    if(this.closed)return options.peerId?{messages:[]}:{peers:[]};
    this.database();
    type NativePeers={peers?:HuddleConversationPeer[];threadCandidates?:Array<{index:number;childId:string}>;nextCursor?:string;unresolvedPeers?:Array<{index:number;childId:string}>};
    type NativeMessages={messages?:HuddleConversationMessage[];nextCursor?:string};
    const native=await rustRead<NativePeers|NativeMessages>('huddle_conversations',{
      file:this.file,sessionId:options.sessionId,peerId:options.peerId,cursor,limit,
      viewerLive:!!this.liveSessionById(options.sessionId),peerLive:!!options.peerId&&!!this.liveSessionById(options.peerId)
    });
    if(this.closed)return options.peerId?{messages:[]}:{peers:[]};
    if(!options.peerId){
      const page=native as NativePeers|undefined;
      if(!Array.isArray(page?.peers))throw Error('Huddle 会话读取引擎不可用');
      if(page.unresolvedPeers?.length)this.fillLivePeerNames(page.peers,page.unresolvedPeers);
      if(visibleThread)for(const {index,childId} of page.threadCandidates??[]){
        const thread=visibleThread(childId);
        if(!thread)continue;
        const peer=page.peers[index];
        peer.threadId=childId;
        const title=thread.title?.trim();
        if(title&&!isInternalTaskText(title))peer.threadTitle=title;
      }
      return {peers:page.peers,...(page.nextCursor?{nextCursor:page.nextCursor}:{})};
    }
    const page=native as NativeMessages|undefined;
    if(!Array.isArray(page?.messages))throw Error('Huddle 会话读取引擎不可用');
    return {messages:page.messages,...(page.nextCursor?{nextCursor:page.nextCursor}:{})};
  }
  private sameProject(left:string,right:string){
    try{return this.directoryKey(left)===this.directoryKey(right);}catch{return false;}
  }
  // One display state per record, in precedence order: a reply outranks an
  // explicit processed confirmation, which outranks read, which outranks
  // injection. Timestamps stay available alongside it, so a replied ask
  // still shows both repliedAt and processedAt.
  private peerDeliveryState(row:{state:string;repliedAt?:string|null;processedAt?:string|null;injectedAt?:string|null;expiresAt?:string|null}){
    return row.state==='failed'?'failed':row.repliedAt?'replied':row.processedAt?'processed':row.state==='read'?'read':this.peerMessageExpired(row)?'expired':row.injectedAt?'injected':row.state;
  }
  private idleTaskAsk(row:PeerMessage,target?:Pick<Task,'childId'|'workflowRunId'|'hidden'>){
    return row.kind==='ask'&&target&&target.childId===row.targetChildId&&!target.hidden&&!target.workflowRunId&&
      row.targetChildId&&!this.port.running(row.targetChildId);
  }
  private peerMessageBody(row:{senderTaskId:string;text:string}){
    return row.senderTaskId.startsWith(geminiRemoteParentPrefix)?legacyGeminiExternalBody(row.text):row.text;
  }
  private peerView(row:PeerMessage,viewerTaskId:string,target?:Pick<Task,'id'|'childId'|'parentId'|'workflowRunId'|'hidden'>){
    const expired=this.peerMessageExpired(row);
    const deliveryState=this.peerDeliveryState(row);
    // An inbox receipt is not a promise of a new turn. Give the owner a
    // concrete next step without converting peer text into a paid dispatch.
    const waiting=deliveryState==='inboxed'&&row.deliveryMode==='mailbox'&&row.senderTaskId===viewerTaskId;
    const idleTask=waiting&&this.idleTaskAsk(row,target);
    const owner=idleTask&&target?.parentId===row.senderChildId;
    return {deliveryState,
      ...(idleTask?{autoWake:false,
      deliveryHint:owner?'已入箱，子任务未运行。如需处理，请在原授权内用 cross_harness_followup 续派此任务，引用 messageId；不要重发或轮询。':'已入箱，子任务未运行，不会自动唤醒。需要回复时请联系其父会话。',
      ...(owner?{followupTaskId:row.targetTaskId}:{})}:{}),messageId:row.id,roundId:row.roundId,direction:row.senderTaskId===viewerTaskId?'outgoing' as const:'incoming' as const,
      senderTaskId:row.senderTaskId,targetTaskId:row.targetTaskId,replyTo:row.replyTo,depth:row.depth,state:row.state,
      ...(row.grantId?{grantId:row.grantId}:{}),
      text:this.peerMessageBody(row),error:row.error??undefined,resultState:row.resultState??undefined,resultError:row.resultError??undefined,
      ...((row.deliveryMode??'followup')!=='followup'?{deliveryMode:row.deliveryMode as 'mailbox'|'steer'}:{}),
      ...((row.deliveryMode??'followup')==='mailbox'&&row.deliveredAt?{inboxedAt:row.deliveredAt}:{}),
      kind:row.kind==='ask'||row.kind==='reply'?row.kind:'tell' as PeerMessageKind,...(row.expiresAt?{expiresAt:row.expiresAt,expired}:{}),
      ...(row.injectedAt?{injectedAt:row.injectedAt}:{}),
      ...(row.wokenAt?{wokenAt:row.wokenAt}:{}),
      ...(row.ackPolicy?{ackPolicy:row.ackPolicy}:{}),...(row.ackStatus?{ackStatus:row.ackStatus}:{}),
      ...(row.repliedAt?{repliedAt:row.repliedAt,repliedBy:row.repliedBy}:{}),
      ...(row.processedAt?{processedAt:row.processedAt,processedBy:row.processedBy}:{}),
      ...(row.replacedBy?{replacedBy:row.replacedBy}:{}),
      ...(row.readAt?{readAt:row.readAt}:{}),
      ...(row.guide?{guide:row.guide}:{}),
      createdAt:row.createdAt,deliveredAt:row.deliveredAt??undefined,completedAt:row.completedAt??undefined};
  }
  private async inspectionSummary(taskId:string,roundId?:string){
    type ParentNotice={state:'delivered'|'consumed'|'uncertain'|'queued'|'pending';error?:string};
    let summary:(ListingMail&{parentNotification?:ParentNotice|null})|undefined;
    if(this.hasDatabase&&!this.closed){
      try{summary=await this.mailWriter.mailbox({op:'taskPeerSummary',taskId,roundId});}
      catch{/* Memory databases and an unavailable reader retain the local projection. */}
    }
    let parentNotification=summary?.parentNotification;
    if(roundId&&parentNotification===undefined&&!this.closed){
      const row=this.notificationHeader(roundId);
      if(row?.notifyParent===1)parentNotification={
        state:row.deliveredAt&&row.deliveredVersion===row.resultVersion?'delivered'
          :row.parentConsumedAt&&row.parentConsumedVersion===row.resultVersion?'consumed'
          :row.deliveryUncertainAt&&row.deliveryUncertainVersion===row.resultVersion?'uncertain'
          :row.parentNotifiedAt?'queued':'pending',
        ...(row.notificationError?{error:row.notificationError}:{})
      };
    }
    return {peer:this.peerSummary(taskId,summary?.peers),remotePeer:this.geminiPeerSummary(taskId,summary?.remote),parentNotification};
  }
  private peerSummary(taskId:string,projection?:ListingPeer[]){
    if(!this.hasDatabase||this.closed)return undefined;
    try{
      const rows=projection??this.database().prepare('SELECT * FROM peer_messages WHERE senderTaskId=? OR targetTaskId=? ORDER BY rowid DESC LIMIT 8').all(taskId,taskId) as PeerMessage[];
      if(!rows.length)return undefined;
      const latest=(direction:'outgoing'|'incoming')=>rows.find(row=>(row.senderTaskId===taskId?'outgoing':'incoming')===direction);
      const view=(row:ListingPeer|undefined)=>row?{messageId:row.id,state:row.state,deliveryState:this.peerDeliveryState(row),...(row.processedAt?{processedAt:row.processedAt}:{}),...(row.guide?{guide:row.guide}:{}),...(row.error?{error:row.error.slice(0,400)}:{}),...(row.resultState?{resultState:row.resultState}:{}),...(row.resultError?{resultError:row.resultError.slice(0,400)}:{}),createdAt:row.createdAt}:undefined;
      return {...(latest('outgoing')?{outgoing:view(latest('outgoing'))}:{}),...(latest('incoming')?{incoming:view(latest('incoming'))}:{})};
    }catch{return undefined;}
  }
  private async peerEvidence(requestId:string,childId:string,localError?:string|null):Promise<PeerSettlement&{missingReceipt?:boolean}>{
    try{
      const receipt=await this.port.receipt(requestId);
      if(receipt?.state==='failed')return {action:'failed',error:receipt.error||'目标轮次派发失败'};
      if(receipt?.state==='accepted')return {action:'delivered',requestId};
      const events=await this.port.events(childId);
      if(events.some(event=>event.type==='turn.started'&&event.requestId===requestId))return {action:'delivered',requestId};
      if(localError)return {action:'failed',error:localError};
      return {action:'pending',requestId,missingReceipt:!receipt};
    }catch{return {action:'pending',requestId};}
  }
  private peerSnapshot(row:LocalHead|RemoteHead){
    return {lane:'direction' in row?'remote':'local',id:row.id,roundId:row.roundId,state:row.state,
      previous:row.previous,priorGuide:'guide' in row?row.guide:null,priorRequest:row.requestId};
  }
  // Observations may settle unclaimed rows, but must never overwrite another
  // process's in-flight work or a terminal result committed since the scan.
  private async settleObserved(row:LocalHead|RemoteHead,result:PeerSettlement){
    if(this.closed)return;
    if(result.action==='pending'&&row.state==='sending'&&row.requestId===result.requestId&&!row.previous)return;
    const {ok}=await this.mailWriter.dispatch<{ok:boolean}>({
      ...this.peerSnapshot(row),step:'finish',observed:true,token:randomUUID(),...result
    });
    if(ok&&result.action==='inbox'&&'targetChildId' in row&&row.targetChildId)this.notifyProgress(row.targetChildId);
  }
  private async dispatchPeer(row:LocalHead|RemoteHead,child:string,mode:'guide'|'followup'|'resume',
    submit:(text:string,claimed?:PeerDispatchMember[])=>Promise<PeerSettlement>,merge=false){
    if(this.closed)return;
    const owner={...this.peerSnapshot(row),token:randomUUID(),...(merge||mode==='resume'?{batch:true}:{})};
    const claim=await this.mailWriter.dispatch<{ok:boolean;text?:string;batch?:PeerDispatchMember[]}>({step:'start',...owner,mode,child,roundRequest:row.roundRequest});
    if(!claim.ok||this.closed)return;
    // Renew only while a host operation actually holds the claim. A crashed
    // owner cannot keep a message locked, and an uncertain steer is never retried.
    const keep=setInterval(()=>{
      if(!this.closed)void this.mailWriter.dispatch({...owner,step:'renew'}).catch(()=>{});
    },30_000).unref();
    try{
      const result=await submit(claim.text!,claim.batch);
      if(this.closed)return;
      const {ok}=await this.mailWriter.dispatch<{ok:boolean}>({step:'finish',...owner,...result});
      if(ok&&mode==='guide'&&(result.action==='delivered'||result.action==='inbox'))this.notifyProgress(child);
    }finally{clearInterval(keep);}
  }
  private async submitPeerRound(row:LocalHead|RemoteHead,target:Task,policy:SubagentPolicy,text:string):Promise<PeerSettlement>{
    const remote='direction' in row;
    const child=target.childId!;
    let error:string|undefined;
    try{
      await this.followup(target.id,{id:row.roundId!,text,accessMode:policy.readOnly?'read':'write',approval:policy.approval,
        ...(policy.writablePaths===null?{}:{writablePaths:policy.writablePaths.map(p=>path.relative(target.projectPath,p)||'.')})},
        {peerMail:true,notifyParent:remote||target.workflowRunId||row.grantId?false:undefined});
    }catch(e){error=String(e instanceof Error?e.message:e);}
    if(this.closed)return {action:'pending'};
    const round=await this.mailWriter.dispatch<{requestId?:string;localError?:string}>({step:'receipt',roundId:row.roundId,task:target.id});
    if(round.requestId){
      const result=await this.peerEvidence(round.requestId,child,round.localError);
      if(result.action==='pending'&&error)result.error=error;
      return result;
    }
    if(!error)return {action:'pending'};
    return /仍在运行|状态未确认|并发上限/.test(error)?{action:'queued'}:{action:'failed',error};
  }
  // Host facts that decide whether a workflow node may still be woken. Kept
  // synchronous so the same predicate guards the awaited pre-check and the
  // synchronous beforeSend boundary right before the pipe write.
  private workflowWakeOpen(childId:string){
    return !this.closed&&!this.port.running(childId)&&!this.port.pendingApprovals?.(childId)&&
      !this.port.workflowInputPending?.(childId);
  }
  private async workflowWakeReady(childId:string,mail:NonNullable<DispatchOptions['workflowMail']>){
    // The claim scope is read asynchronously; the host can start a turn or
    // park input meanwhile, so the open facts are checked again after it.
    if(!this.workflowWakeOpen(childId))return false;
    if(!await this.validMailClaimAsync(childId,mail.claim,mail.count))return false;
    return this.workflowWakeOpen(childId);
  }
  private async wakeWorkflowAsks(taskId:string){
    const task=this.task(taskId),childId=task?.childId;
    if(!task?.workflowRunId||!childId||task.hidden||this.workflowRunClosed(task.workflowRunId)||
       this.port.running(childId)||this.port.pendingApprovals?.(childId)||this.port.workflowInputPending?.(childId))return;
    const {group}=await this.mailWriter.dispatch<{group:{policy:string;ids:string[]}|null}>({
      step:'workflow',task:taskId,child:childId,parent:task.parentId,run:task.workflowRunId
    });
    if(!group||this.closed||this.port.running(childId)||this.port.pendingApprovals?.(childId)||this.port.workflowInputPending?.(childId))return;
    const policy=JSON.parse(group.policy) as SubagentPolicy;
    const ids=new Set(group.ids);
    const mail=await this.claimPeerMail(childId,true,true,ids);
    if(!mail)return;
    try{
      await this.followup(taskId,{id:'workflow-mail-'+randomUUID(),text:mail.text,maxRetries:0,
        approval:policy.approval,accessMode:policy.readOnly?'read':'write',
        ...(policy.writablePaths===null?{}:{writablePaths:policy.writablePaths.map(p=>path.relative(task.projectPath,p)||'.')})},
        {notifyParent:false,workflowMail:{claim:mail.claim,count:mail.ids.length}});
    }finally{
      await this.finishPeerMail(childId,mail.claim,'release');
    }
  }
  private async deliverPeerMessage(row:LocalHead){
    const fail=(error:string)=>this.settleObserved(row,{action:'failed',error});
    if(row.guide==='pending')return fail('引导结果待确认，未自动重发');
    if(!row.roundRequest&&this.peerMessageExpired(row))return fail('消息已过期，未送达');
    if(row.deliveryMode==='steer')return this.steerLivePeerMessage(row);
    const target=this.task(row.targetTaskId);
    if(!target)return fail('目标子任务已不存在');
    if(target.workflowRunId&&this.workflowRunClosed(target.workflowRunId))return fail('运行已结束，消息未送达');
    if(target.hidden||!target.childId||target.childId!==row.targetChildId||target.projectPath!==row.projectPath)
      return fail('目标子任务已关闭或范围已改变，消息未送达');
    const sender=this.peerSenderOf(row);
    if(!sender||sender.childId!==row.senderChildId)return fail('发送方子任务已不存在或绑定已改变');
    if(row.grantId&&!this.matchesGrant(this.activeGrant(row.grantId),sender,this.participantOfTask(target)))
      return fail('跨项目通信授权已撤销或子任务范围已改变');
    let policy=JSON.parse(row.deliveryPolicy) as SubagentPolicy;
    if(this.port.seatPolicy){
      const liveSeatPolicy=await Promise.resolve(this.port.seatPolicy(target.childId,target.projectPath)).catch(()=>undefined);
      if(liveSeatPolicy)policy=intersectSubagentPolicies(policy,liveSeatPolicy);
    }
    const envelope=(member:{id:string;kind?:string|null;replyTo?:string|null},text:string)=>[
      row.senderTaskId===hostPeerParticipantId?'来自人类操作者（协作台群聊）':`来自 ${sender.name||row.senderTaskId}（${row.senderTaskId}）`,
      `消息编号：${member.id}`,
      ...(member.kind?[`类型：${member.kind}`]:[]),
      ...(member.replyTo?[`回复消息：${member.replyTo}`]:[]),
      '',text,
    ].join('\n');
    const render=(text:string,members?:PeerDispatchMember[])=>{
      if(!members||members.length<2)return envelope(row,text);
      const tag=randomUUID().slice(0,8);
      return [
        `[huddle] ${members.length} 条 peer 消息合并为本轮一次投递，不是各自独立结果。每条从带随机标记和 messageId 的分隔线开始，请在同一轮处理并在回应中注明 messageId。`,
        ...members.flatMap((member,index)=>[
          `--- huddle ${tag} ${index+1}/${members.length} messageId=${member.id} ---`,
          envelope(member,member.text),
        ]),
      ].join('\n\n');
    };
    const requestId=row.roundRequest;
    if(requestId){
      const evidence=await this.peerEvidence(requestId,target.childId,row.roundError);
      if(!evidence.missingReceipt||this.dispatching.has(requestId))return this.settleObserved(row,evidence);
      if(Date.now()-Date.parse(row.roundCreated!)>=orphanedSubmissionTimeoutMs)return fail('peer 消息提交回执长期未确认，目标轮次没有启动');
      if(this.peerMessageExpired(row))return fail('消息已过期，未送达');
      return this.dispatchPeer(row,target.childId,'resume',async (text,members)=>{
        if(members?.some(m=>m.expiresAt&&Date.parse(m.expiresAt)<=Date.now()))return {action:'failed',error:'合并消息已过期，未重新提交'};
        const command:Submit={requestId,threadId:target.childId!,projectPath:target.projectPath,model:target.model,effort:target.effort??undefined,
          execution:target.execution,text:buildSubagentTaskText({round:'followup',taskText:render(text,members),projectPath:target.projectPath,policy,roleContext:undefined}),subagentPolicy:policy};
        try{await this.dispatchRound(target.id,row.roundId,command,{});}
        catch(e){
          const error=String(e instanceof Error?e.message:e);
          if(!/仍在运行|状态未确认|并发上限/.test(error))return {action:'failed',error};
        }
        return {action:'pending',requestId};
      });
    }
    if(row.state==='queued'&&this.port.steer&&this.guideAllowed(row,target,sender,policy))
      return this.guidePeerMessage(row,target.childId,text=>envelope(row,text));
    if(row.senderBusy||this.port.running(target.childId))return;
    if(!this.latestRoundId(target.id))return fail('目标子任务没有可继续的轮次');
    const snapshot=await this.inspect(target.id).catch(()=>undefined);
    if(snapshot?.childId!==target.childId||!['completed','failed','interrupted'].includes(snapshot.state))return;
    if(target.workflowRunId&&snapshot.state!=='completed')return;
    const mergeable=row.state==='queued'&&row.guide===null&&row.deliveryMode==='followup'&&!row.requestId&&!row.roundRequest&&
      row.senderTaskId!==hostPeerParticipantId&&!target.workflowRunId&&!sender.workflowRunId&&
      !row.parentId.startsWith('workflow-run:')&&!String(row.targetChildId||'').startsWith('gemini-remote:')&&
      !String(row.senderChildId||'').startsWith('gemini-remote:');
    return this.dispatchPeer(row,target.childId,'followup',async (text,claimed)=>{
      const members=mergeable&&claimed&&claimed.length?claimed:[{id:row.id,roundId:row.roundId,kind:row.kind,replyTo:row.replyTo,text}];
      if(members.some(member=>!member.id||!member.text))return {action:'failed',error:'合并的 peer 消息内容缺失'};
      if(members.some(member=>member.expiresAt&&Date.parse(member.expiresAt)<=Date.now()))return {action:'queued'};
      return this.submitPeerRound(row,target,policy,render(text,members));
    },mergeable);
  }
  // ---- Live peer guidance ---------------------------------------------------
  // Two workflow nodes that are both running can talk to each other without
  // waiting for a turn boundary. A guide writes into the target's live turn, so
  // it must not be able to carry anything the turn does not already hold: the
  // stored sender/target intersection has to equal the target's own grant.
  private sameGrant(left:SubagentPolicy,right:SubagentPolicy){
    if(left.readOnly!==right.readOnly||left.approval!==right.approval)return false;
    if(left.geminiWorkspace||right.geminiWorkspace)return left.geminiWorkspace===right.geminiWorkspace;
    const roots=(value:string[]|null)=>value===null?'*':[...new Set(value.map(canonicalPath))].sort().join('\n');
    return roots(left.writablePaths)===roots(right.writablePaths);
  }
  private guideAllowed(row:Pick<PeerMessage,'parentId'|'guide'>,target:Task,sender:PeerParticipant,policy:SubagentPolicy){
    // Same open run, same node binding, direct execution: the only shape where
    // both sides are live members of one workflow and steering is expressible.
    if(!target.workflowRunId||!sender.workflowRunId||target.workflowRunId!==sender.workflowRunId)return false;
    if(row.parentId!==this.workflowRunScope(target.workflowRunId))return false;
    if((target.execution??'direct')!=='direct')return false;
    if(!['pi','zcode'].includes(modelAgent(target.model)))return false;
    // One guide attempt per row. A transient refusal falls back to the ordinary
    // queued follow-up instead of re-writing text that may already be in the
    // running turn.
    if(row.guide!==null)return false;
    if(!target.childId||!this.port.running(target.childId))return false;
    if(!this.sameProject(target.projectPath,sender.projectPath))return false;
    return this.sameGrant(policy,this.storedPolicy(target));
  }
  private async guidePeerMessage(row:LocalHead,child:string,envelope:(text:string)=>string){
    return this.dispatchPeer(row,child,'guide',async text=>{
      try{
        const result=await this.port.steer!(child,envelope(text),row.id);
        return {action:'delivered',guide:result.delivery==='guide'?'live':'native-queue'};
      }catch(e){
        const error=String(e instanceof Error?e.message:e);
        // Only a refusal before writing permits another delivery path.
        if(/不可引导|消息仍保留在队列中|找不到 .*会话/.test(error)){
          if(row.deliveryMode==='steer')return {action:'inbox'};
          return {action:'queued',guide:'failed',error};
        }
        return {action:'failed',error:'引导未确认送达，未自动重发：'+error};
      }
    });
  }
  private async steerLivePeerMessage(row:LocalHead){
    const sender=this.peerSenderOf(row);
    const target=this.participantById(row.targetTaskId);
    if(row.grantId&&(!sender||!target||!this.matchesGrant(this.activeGrant(row.grantId),sender,target)))
      return this.settleObserved(row,{action:'failed',error:'跨项目通信授权已撤销或会话范围已改变'});
    if(!sender||!target||target.kind!=='live'||!target.live?.running||!target.live.canSteer||!this.port.steer||
       target.workflowRunId&&this.workflowRunClosed(target.workflowRunId))return this.settleObserved(row,{action:'inbox'});
    if(target.childId!==row.targetChildId||!this.sameProject(target.projectPath,row.projectPath))
      return this.settleObserved(row,{action:'failed',error:'目标会话范围已变化'});
    return this.guidePeerMessage(row,target.childId,text=>[
      row.senderTaskId===hostPeerParticipantId?'来自人类操作者（协作台群聊）':`来自 ${sender.name||row.senderTaskId}（${row.senderTaskId}）`,
      `消息编号：${row.id}`,
      ...(row.kind?[`类型：${row.kind}`]:[]),
      ...(row.replyTo?[`回复消息：${row.replyTo}`]:[]),
      '',text,
    ].join('\n'));
  }
  // ---- Virtual Gemini peer inbox -------------------------------------------
  // The remote endpoint has no callable address. Its counterpart is a durable
  // inbox keyed by the gateway-generated Gemini parent identity: a local agent
  // can drop a message for it, and the remote side claims entries on its own
  // request. An external party can never claim a local child id or act as a
  // local task sender; nothing here pushes a turn to the remote endpoint or
  // marks a remote task complete.
  //
  // direction='outbound' records local -> remote drops.
  // direction='inbound' records remote -> local work mirrored from a real
  // follow-up round, so one exchange is readable from both sides.
  private geminiPeerParent(parentId:string){
    if(typeof parentId!=='string'||!parentId.startsWith(geminiRemoteParentPrefix))throw Error('虚拟 peer 只服务于网关生成的 Gemini 远程父身份');
    if(!/^[a-f0-9]{64}$/.test(parentId.slice(geminiRemoteParentPrefix.length)))throw Error('Gemini 远程父身份格式无效');
    return parentId;
  }
  // projectRoots is the caller's authorized workspace scope. A project outside
  // it is refused here, so a connection authorized for one workspace cannot
  // address another through the peer surface.
  private geminiPeerProject(projectPath:string,projectRoots?:string[]){
    let canonical:string;
    try{canonical=canonicalPath(projectPath);}catch{throw Error('peer 项目目录不可用');}
    if(projectRoots&&!projectRoots.some(root=>this.sameProject(root,canonical)))throw Error('peer 项目不在当前 Gemini 授权范围');
    return canonical;
  }
  // Only tasks this exact remote parent already owns in the same canonical
  // project are discoverable. The virtual endpoint is one extra address and is
  // not a local child.
  async geminiPeerTargets(parentId:string,projectPath:string,projectRoots?:string[]){
    const parent=this.geminiPeerParent(parentId),project=this.geminiPeerProject(projectPath,projectRoots);
    this.database();
    type TargetRow=Task&{displayName?:string|null};
    const query={op:'peerTargets' as const,parent,project,projected:true};
    const {rows}=await this.mailWriter.mailbox<{rows:TargetRow[]}>(query);
    const projects=new Map<string,boolean>();
    const scoped=rows.filter(row=>{
      if(!projects.has(row.projectPath))projects.set(row.projectPath,this.sameProject(row.projectPath,project));
      return projects.get(row.projectPath);
    });
    // Discovery exists only inside an exchange that already exists: the parent
    // must own at least one task in this exact project. A valid-looking but
    // unbound scope learns nothing, not even the virtual address.
    if(!scoped.length)throw Error('该项目不属于当前 Gemini 父项');
    return [{taskId:geminiVirtualPeerId,label:'Gemini 远端',virtual:true as const,childId:null,model:null},
      ...scoped.filter(row=>row.childId)
        .map(row=>({taskId:row.id,label:(row.displayName!==undefined?row.displayName:this.effectiveTaskName(row as Task))??row.id,virtual:false as const,childId:row.childId,model:row.model}))];
  }
  async geminiPeerHistory(parentId:string,projectPath:string,options?:{limit?:number},projectRoots?:string[]){
    const parent=this.geminiPeerParent(parentId),project=this.geminiPeerProject(projectPath,projectRoots);
    const limit=Math.max(1,Math.min(options?.limit??20,100));
    this.database();
    const {rows}=await this.mailWriter.mailbox<{rows:ReturnType<CrossHarnessTasks['geminiPeerView']>[]}>({
      op:'virtualHistory',parent,project,limit
    });
    return rows;
  }
  // The remote side reads its inbox here. Claiming is one-way and idempotent:
  // a queued outbound drop becomes 'claimed' exactly once, and a repeat claim
  // returns nothing new, so the remote cannot replay a message as two turns.
  async geminiPeerClaim(parentId:string,projectPath:string,options?:{limit?:number},projectRoots?:string[]){
    const parent=this.geminiPeerParent(parentId),project=this.geminiPeerProject(projectPath,projectRoots);
    const limit=Math.max(1,Math.min(options?.limit??10,20));
    this.database();
    const {rows}=await this.mailWriter.mailbox<{rows:ReturnType<CrossHarnessTasks['geminiPeerView']>[]}>({
      op:'virtualClaim',parent,project,limit
    });
    return rows;
  }
  // One entry point for both directions:
  // - targetTaskId = the virtual peer id: durable inbox drop, never a turn.
  // - targetTaskId = an existing allowed local task: a real follow-up under the
  //   intersected policy and the target's directory claim/capacity rules; the
  //   remote source never widens approval or workspace.
  // Remote-originated work only ever targets an existing authorized local task.
  // The virtual address is reserved for the local agent side; a remote caller
  // cannot use it to fabricate a local reply or write into its own inbox.
  async geminiPeerSend(parentId:string,projectPath:string,input:GeminiPeerSendInput,projectRoots?:string[]){
    const parent=this.geminiPeerParent(parentId),project=this.geminiPeerProject(projectPath,projectRoots);
    const text=input.text.trim();
    if(!text)throw Error('peer 消息不能为空');
    if(text.length>peerTextLimit)throw Error(`peer 消息不能超过 ${peerTextLimit} 字`);
    if(input.clientRequestId!==undefined&&(input.clientRequestId.length<1||input.clientRequestId.length>160))throw Error('clientRequestId 长度无效');
    if(input.targetTaskId===geminiVirtualPeerId)throw Error('远端不能直接写入虚拟收件箱；请指定已授权的本地子任务');
    const target=this.task(input.targetTaskId);
    if(!target||target.parentId!==parent||target.hidden!==0||!target.childId||!this.sameProject(target.projectPath,project))throw Error('peer 目标必须是当前 Gemini 父项该项目下已授权的子任务');
    const direction='inbound' as const;
    const {kind:peerKind,expiresAt:peerExpiresAt}=this.resolvePeerKind(input);
    const digest=fingerprint({parentId:parent,projectPath:project,direction,taskId:target.id,text,kind:peerKind,expiresAt:input.expiresAt??null,replyTo:input.replyTo??null});
    const roundId=input.clientRequestId?'gemini-peer-'+createHash('sha256').update(`${parent}\0${target.id}\0${input.clientRequestId}`).digest('hex').slice(0,40):randomUUID();
    const row:GeminiPeerMessage={id:randomUUID(),parentId:parent,projectPath:project,direction,taskId:target.id,senderTaskId:null,senderChildId:null,senderLabel:'gemini-remote',replyTo:input.replyTo??null,text,fingerprint:digest,depth:0,state:'queued',kind:peerKind,expiresAt:peerExpiresAt,error:null,roundId,requestId:null,createdAt:new Date().toISOString(),deliveredAt:null,claimedAt:null,completedAt:null,resultState:null,resultError:null,clientRequestId:input.clientRequestId??null};
    const result=await this.mailWriter.send<GeminiPeerMessage>({
      op:'receiveVirtual',row,child:target.childId,taskProject:target.projectPath
    });
    if(result.duplicate)return {message:this.geminiPeerView(result.row),duplicate:true as const};
    row.createdAt=result.createdAt;
    row.depth=result.depth;
    // Deliver outside the caller's request so a queued entry is durable even
    // when the target is still running; the same round id resumes it.
    this.ensurePeerMonitor();
    this.schedulePeerDrain();
    return {message:this.geminiPeerView(row),duplicate:false as const};
  }
  private geminiPeerView(row:GeminiPeerMessage){
    return {messageId:row.id,parentId:row.parentId,projectPath:row.projectPath,direction:row.direction,
      taskId:row.taskId,targetTaskId:row.direction==='outbound'?geminiVirtualPeerId:row.taskId,
      senderTaskId:row.senderTaskId??undefined,senderChildId:row.senderChildId??undefined,
      senderLabel:row.senderLabel,replyTo:row.replyTo??undefined,depth:row.depth,state:row.state,kind:row.kind==='ask'||row.kind==='reply'?row.kind:'tell' as PeerMessageKind,...(row.expiresAt?{expiresAt:row.expiresAt,expired:this.peerMessageExpired(row)}:{}),text:row.text,
      error:row.error??undefined,resultState:row.resultState??undefined,resultError:row.resultError??undefined,
      createdAt:row.createdAt,deliveredAt:row.deliveredAt??undefined,claimedAt:row.claimedAt??undefined,completedAt:row.completedAt??undefined};
  }
  private geminiPeerRow(roundId:string){
    if(!this.hasDatabase||this.closed)return undefined;
    if(this.file!==':memory:'){
      return (rustReadSync<{row?:GeminiPeerMessage|null}>('task_grants_read',{file:this.file,action:'geminiPeerRow',roundId})?.row??undefined);
    }
    return this.database().prepare("SELECT * FROM gemini_peer_messages WHERE direction='inbound' AND roundId=?").get(roundId) as GeminiPeerMessage|undefined;
  }
  // Remote work uses the target's own inherited policy intersected with the
  // remote workspace grant. It must never widen approval or write scope.
  private async deliverGeminiPeerMessage(row:RemoteHead){
    const target=this.task(row.taskId);
    if(!target?.childId||target.hidden||target.parentId!==row.parentId||!this.sameProject(target.projectPath,row.projectPath))
      return this.settleObserved(row,{action:'failed',error:'目标子任务已不存在或范围已改变'});
    if(row.roundRequest)return this.settleObserved(row,await this.peerEvidence(row.roundRequest,target.childId,row.roundError));
    if(this.peerMessageExpired(row))return this.settleObserved(row,{action:'failed',error:'消息已过期，未送达'});
    if(this.port.running(target.childId))return;
    const snapshot=await this.inspect(target.id).catch(()=>undefined);
    if(snapshot?.childId!==target.childId||!['completed','failed','interrupted'].includes(snapshot.state))return;
    const policy=intersectSubagentPolicies(geminiWorkspacePolicy(row.projectPath),this.storedPolicy(target));
    return this.dispatchPeer(row,target.childId,'followup',text=>this.submitPeerRound(row,target,policy,[
      `来自：${row.senderLabel}`,
      `消息编号：${row.id}`,
      ...(row.kind?[`类型：${row.kind}`]:[]),
      ...(row.replyTo?[`回复消息：${row.replyTo}`]:[]),
      '',text,
    ].join('\n')));
  }
  // Terminal round state lands on the peer record so the remote side can read
  // the real outcome rather than an inferred one.
  private geminiPeerSummary(taskId:string,projection?:ListingRemote[]){
    if(!this.hasDatabase||this.closed)return undefined;
    try{
      const rows=projection??this.database().prepare("SELECT * FROM gemini_peer_messages WHERE taskId=? AND direction='inbound' ORDER BY rowid DESC LIMIT 6").all(taskId) as GeminiPeerMessage[];
      if(!rows.length)return undefined;
      const latest=rows[0];
      return {latest:{messageId:latest.id,state:latest.state,...(latest.error?{error:latest.error.slice(0,400)}:{}),...(latest.resultState?{resultState:latest.resultState}:{}),...(latest.resultError?{resultError:latest.resultError.slice(0,400)}:{}),createdAt:latest.createdAt}};
    }catch{return undefined;}
  }
  private localContextBoard(task:Task,round:Pick<Round,"id">){
    if(!this.contextBoard||!path.isAbsolute(task.projectPath)||task.hidden||task.workflowRunId||task.parentId.startsWith(geminiRemoteParentPrefix)
      ||this.storedPolicy(task).geminiWorkspace||this.database().prepare('SELECT 1 FROM peer_messages WHERE roundId=?').get(round.id)
      ||this.geminiPeerRow(round.id))return;
    return this.contextBoard;
  }
  private async dispatchWrite(action:string,args:Record<string,unknown>){
    const result=await rustTerminal({file:this.file,kind:'terminal',action,...args}) as unknown as {status:string;latest?:boolean;[key:string]:unknown}|undefined;
    if(!result||result.status==='failed')throw Object.assign(Error('写入子任务派发状态失败'),{statusCode:503});
    return result;
  }
  private async rotateDispatchRequest(current:Submit,roundId:string,taskId:string,model?:string):Promise<Submit|undefined>{
    const previous=current.requestId;
    const next:Submit={...current,requestId:randomUUID(),...(model!==undefined?{model,effort:undefined}:{})};
    const rotated=await this.dispatchWrite('dispatchRotate',{taskId,roundId,expectedRequestId:previous,nextRequestId:next.requestId,dispatchCommand:JSON.stringify(next),...(model!==undefined?{model}:{})});
    if(rotated.status==='stale')return undefined;
    if(rotated.status!=='rotated')throw Object.assign(Error('写入子任务派发状态失败'),{statusCode:503});
    this.linksCache=undefined;
    this.dispatching.delete(previous);
    this.dispatching.add(next.requestId);
    this.watchedRequests.delete(previous);
    this.watchedRequests.add(next.requestId);
    const activity=this.activities.get(roundId);
    if(activity){
      if(this.activeRequestRounds.get(activity.requestId)===roundId)this.activeRequestRounds.delete(activity.requestId);
      activity.binding=undefined;
      activity.requestId=next.requestId;
      this.activeRequestRounds.set(next.requestId,roundId);
    }
    return next;
  }
  private backoffSleep(roundId:string,delayMs:number):Promise<void>{
    if(this.closed||this.pendingStops.has(roundId)||delayMs<=0)return Promise.resolve();
    return new Promise(resolve=>{
      let waiters=this.backoffWaiters.get(roundId);
      if(!waiters){waiters=new Set();this.backoffWaiters.set(roundId,waiters);}
      let timer:ReturnType<typeof setTimeout>|undefined;
      const done=()=>{
        if(timer)clearTimeout(timer);
        const current=this.backoffWaiters.get(roundId);
        if(current){current.delete(done);if(!current.size)this.backoffWaiters.delete(roundId);}
        resolve();
      };
      timer=setTimeout(done,delayMs);timer.unref?.();
      waiters!.add(done);
    });
  }
  private wakeBackoff(roundId:string){
    const waiters=this.backoffWaiters.get(roundId);
    if(!waiters)return;
    for(const wake of [...waiters])wake();
  }
  private async dispatchRows(taskId:string,roundId:string){
    if(this.file===':memory:'){
      const task=this.task(taskId);
      const latest=this.database().prepare(`SELECT r.id,r.taskId,r.requestId,r.queueState,r.dispatchReason,d.batchId,d.createdAt
      FROM rounds r JOIN rounds d ON d.id=? AND d.taskId=r.taskId WHERE r.taskId=? ORDER BY r.rowid DESC LIMIT 1`)
      .get(roundId,taskId) as DispatchRoundHead|undefined;
      return {task,latest};
    }
    const rows=await rustRead<({missing:true}|{task:Task;latest:DispatchRoundHead})[]>('task_index',{file:this.file,scope:'dispatch',taskId,roundId});
    const row=rows?.[0];
    if(!row)throw Object.assign(Error('读取子任务派发轮次失败'),{statusCode:503});
    if('missing' in row)throw Error('子任务轮次不存在');
    row.task.childId??=this.bindingHints.get(taskId)??null;
    return row;
  }
  private async dispatch(taskId:string,roundId:string,command:Submit,auth?:DispatchAuth,ready?:()=>void,workflowMail?:DispatchOptions['workflowMail'],snapshot?:DispatchSnapshot){
    this.dispatching.add(command.requestId);
    let submissionFailed=false;
    let unconfirmedSubmitError:unknown;
    let taskForMeta:Task|undefined,batchId:string|undefined;
    const maxRetries=auth?.maxRetries??2;
    const fallbackModels=auth?.fallbackModels??[];
    let current:Submit={...command};
    let attemptsUsed=0;
    let dispatchState=gatewayPolicy.dispatch_state_init();
    const attemptedModels=[command.model];
    const affectedFiles=new Set<string>();
    const recoveryActionCode:Record<DispatchRecoveryDecision['action'],number>={
      retry_same:1,switch_fallback:2,backoff_queue:3,probe_original:4,resume_original:5,escalate:6,fail:7,
    };
    const dispatchPhase=(state:number)=>{
      const phase=gatewayPolicy.dispatch_state_phase(state);
      return phase===2?'rpc_inflight':phase===3?'after_effect':phase===4?'uncertain':'before_submit';
    };
    try{
      const {task,latest}=snapshot??await this.dispatchRows(taskId,roundId);
      if(this.closed){ready?.();return;}
      if(!task||!latest)throw Error('子任务轮次不存在');
      taskForMeta=task;
      batchId=latest.batchId??undefined;
      const parentId=task.parentId;
      if(!workflowMail)current={...command,...await this.huddle.prepare(taskForMeta,latest,roundId,command)};
      if(ready){
        ready();
        await new Promise<void>(resolve=>setImmediate(resolve));
      }
      if(this.closed)return;
      // Enrich only the outgoing copy after queue admission. A replay keeps
      // the original intent fingerprint and retries use the same prompt.
      const board=command.threadId?undefined:this.localContextBoard(taskForMeta,latest);
      if(board){
        let source:StatementSync|undefined;
        const hints=await board.suggest(taskForMeta,current.text,(producer,sourceRound,version)=>{
          source??=this.database().prepare(`SELECT 1 FROM tasks t JOIN rounds r ON r.taskId=t.id
            WHERE t.id=? AND t.parentId=? AND t.projectPath=? AND t.hidden=0 AND r.id=?
            AND r.localError IS NULL AND r.localState IS NULL AND (r.resultVersion=? OR r.resultVersion IS NULL)`);
          return !!source.get(producer,parentId,task.projectPath,sourceRound,version);
        });
        if(this.closed)return;
        if(hints)current={...current,text:current.text.replace('\n\n本轮任务：',marker=>hints+marker)};
      }
      // P1-1 recovery loop: only a proven before-submit failure retries the
      // same channel; a switch needs dispatch-time fallback authorization;
      // 429 waits in backoff; observed file effects resume the original.
      while(true){
        if(this.closed)return;
        if(this.safetyGateCount>0)await this.waitSafetyGate();
        if(this.closed)return;
        const gate=await this.dispatchWrite('dispatchGuard',{taskId,roundId,requestId:current.requestId,threadId:current.threadId,
          stop:this.pendingStops.has(roundId)||this.frozenRounds.has(roundId)});
        if(this.closed)return;
        if(gate.status==='denied')throw Error(String(gate.reason));
        if(gate.status==='stale'||gate.status==='stopped'||gate.status==='cancelled')return;
        if(gate.status!==(current.threadId?'followup':'proceed'))throw Object.assign(Error('派发校验结果无效'),{statusCode:503});
        if(this.safetyGateCount>0)continue;
        if(gate.scopes){
          const scopes=gate.scopes as Array<GrantPolicyTask&{grantProject:string}>;
          if(scopes.length!==2||!scopes.every(side=>this.sameProject(side.grantProject,side.projectPath)&&this.localGrantPolicy(side)))
            throw Error('跨项目通信授权已撤销或子任务范围已改变');
        }
        if(this.pendingStops.has(roundId)||this.frozenRounds.has(roundId))continue;
        this.checkDelegation(parentId,taskForMeta.projectPath);
        attemptedModels.push(current.model);
        dispatchState=gatewayPolicy.dispatch_state_attempt(dispatchState);
        try{
          const text=withQuestionChannel(current.text,modelAgent(current.model),current.execution==='native-schedule',
            Boolean(current.subagentPolicy?.geminiWorkspace||taskForMeta.workflowRunId||parentId.startsWith(geminiRemoteParentPrefix)));
          if(workflowMail){
            // Claim the single wake immediately before submitting, after all
            // asynchronous checks. A lost host response cannot start it again.
            const child=current.threadId!;
            if(!await this.workflowWakeReady(child,workflowMail))throw Error('工作流收信条件已变化');
            const stamp=new Date().toISOString();
            const reserved=await this.dispatchWrite('dispatchWorkflowClaim',{childId:child,claim:workflowMail.claim,count:workflowMail.count,wakeTurn:current.requestId,now:stamp});
            if(reserved.status!=='claimed')throw Error('工作流收信记录已变化');
            if(this.closed)return;
            if(this.safetyGateCount>0)await this.waitSafetyGate();
            if(this.closed)return;
            if(this.pendingStops.has(roundId)||this.frozenRounds.has(roundId))continue;
          }
          const activity=this.activities.get(roundId);
          if(activity?.requestId===current.requestId&&!task.workflowRunId){
            activity.binding={id:taskId,roundId,parentId,childId:task.childId,model:current.model,name:task.name};
          }
          await this.port.submit({...current,text});
          break;
        }catch(error){
          let receipt:Partial<CommandReceipt>|undefined;
          let lookupFailed=false;
          try{receipt=await this.port.receipt(current.requestId);}catch{lookupFailed=true;}
          const outcome=dispatchReceiptPlan(receipt,lookupFailed,modelAgent(current.model),!!(current.threadId||latest.dispatchReason),error);
          if(outcome==='observe'){
            if(lookupFailed)unconfirmedSubmitError=error;
            break;
          }
          if(outcome==='reject')throw error;
          const provenNotSubmitted=outcome==='before_submit';
          const roundStartedAt=latest.createdAt;
          const threadId=receipt?.threadId||this.port.requestThread(current.requestId)||this.task(taskId)?.childId;
          if(!provenNotSubmitted){
            let files:string[]=[];
            if(threadId){
              try{
                const events=await this.port.events(threadId);
                // A native turn can be visible before its receipt is persisted.
                if(events.some(event=>event.type==='turn.started'&&event.requestId===current.requestId))break;
                const currentEvents=roundStartedAt?events.filter(event=>!event.createdAt||event.createdAt>=roundStartedAt):events;
                files=[...new Set(currentEvents.filter(event=>event.type==='file.changed').flatMap(event=>('files' in event&&Array.isArray(event.files)?event.files:[])).filter((file):file is string=>typeof file==='string'&&Boolean(file)))];
              }catch{/* receipt evidence below still marks submission when present */}
            }
            if(files.length)for(const file of files)affectedFiles.add(file);
            dispatchState=gatewayPolicy.dispatch_state_evidence(dispatchState,+(files.length>0),+!!receipt);
          }
          const decision:DispatchRecoveryDecision=decideDispatchRecovery({
            error,attempt:attemptsUsed,maxRetries,
            authorizedFallbackModels:fallbackModels.length?fallbackModels:undefined,
            fallbackAuthorized:fallbackModels.length?true:undefined,
            model:current.model,
            attemptedModels:[...attemptedModels],
            phase:dispatchPhase(dispatchState),
            submittedToUpstream:gatewayPolicy.dispatch_state_submitted(dispatchState)===1,
            hasSideEffects:gatewayPolicy.dispatch_state_effects(dispatchState)===1,
            affectedFiles:[...affectedFiles],
          });
          const retryPlan=gatewayPolicy.dispatch_retry_plan(recoveryActionCode[decision.action],attemptsUsed,maxRetries,+(!!decision.nextModel),+(decision.failureKind==='rate_limited'));
          const control=retryPlan&7;
          if(control===2||control===3||control===4){
            if(parentId){
              try{this.metrics.recordRetry({parentThreadId:parentId,batchId,taskId,action:decision.action,model:current.model,nextModel:decision.nextModel});}catch{}
            }
          }
          if(control===2){
            attemptsUsed=(retryPlan>>>3)&7;
            const wait=gatewayPolicy.dispatch_retry_wait_ms(2,+(provenNotSubmitted),decision.delayMs??Number.NaN,decision.retryAfterMs??Number.NaN);
            if(wait>0)await this.backoffSleep(roundId,wait);
            continue;
          }
          if(this.safetyGateCount>0)await this.waitSafetyGate();
          if(this.closed||this.pendingStops.has(roundId)||this.frozenRounds.has(roundId))continue;
          if(control===0)throw error;
          if(control===1)break;
          if(control===3){
            const nextModel=decision.nextModel;
            if(!nextModel)throw error;
            this.assertFallbackCapabilities([nextModel],this.storedPolicy(taskForMeta));
            const rotated=await this.rotateDispatchRequest(current,roundId,taskId,nextModel);
            if(!rotated)return;
            current=rotated;
            attemptsUsed=0;
            continue;
          }
          if(control===4){
            attemptsUsed=(retryPlan>>>3)&7;
            const delay=gatewayPolicy.dispatch_retry_wait_ms(4,0,decision.delayMs??Number.NaN,decision.retryAfterMs??Number.NaN);
            if(delay>0)await this.backoffSleep(roundId,delay);
            if(this.safetyGateCount>0)await this.waitSafetyGate();
            if(this.closed||this.pendingStops.has(roundId)||this.frozenRounds.has(roundId))continue;
            if((retryPlan&64)!==0){
              const rotated=await this.rotateDispatchRequest(current,roundId,taskId);
              if(!rotated)return;
              current=rotated;
            }
            continue;
          }
          throw error;
        }
      }
    }
    catch(error){
      ready?.();
      submissionFailed=true;
      try{
        const receipt=await this.port.receipt(current.requestId);
        const rollback=gatewayPolicy.dispatch_failure_plan(+!this.closed,+!!receipt,+(!!batchId&&!!taskForMeta));
        if((rollback&1)!==0){
          const failed=await this.dispatchWrite('dispatchFailed',{taskId,roundId,requestId:current.requestId,error:String(error instanceof Error?error.message:error)});
          if((rollback&2)!==0&&failed.latest===true)this.releaseBatchLeases(taskForMeta!.id,taskForMeta!.projectPath);
        }
      }catch{/* Keep the original submission error. */}
      throw error;
    }finally{
      try{
        if(!this.closed){
          const receipt=await this.port.receipt(current.requestId);
          if(!this.closed){
            const late=gatewayPolicy.dispatch_late_plan(1,+(!!workflowMail),+(receipt?.state==='accepted'),+(receipt?.state==='failed'),+(!!receipt?.threadId&&receipt.threadId!=='unknown'));
            if((late&2)!==0){
              const now=new Date().toISOString();
              await this.dispatchWrite('dispatchWorkflowInjected',{childId:command.threadId!,claim:workflowMail!.claim,wakeTurn:current.requestId,now});
            }
            const task=this.task(taskId);
            if(task&&(late&4)!==0)await this.bind(task,receipt?.threadId);
            // After a create dispatch settles, re-sync the real session
            // title: the session layer may have titled the new thread from
            // the wrapped prompt during thread/start, after the bind-time
            // sync above. Follow-ups (command.threadId) never re-sync.
            if(task&&!command.threadId&&task.childId){const displayName=this.effectiveTaskName(task);if(displayName)this.nameThread(task.childId,displayName);}
            if((late&8)!==0)this.dispatching.delete(current.requestId);
            await this.inspect(taskId);
          }
        }
      }catch(error){if(!submissionFailed)throw unconfirmedSubmitError??error;}
      finally{
        const activity=this.activities.get(roundId);
        if(activity?.requestId===current.requestId)activity.binding=undefined;
        this.dispatching.delete(current.requestId);
        this.resolvePeerBinding(taskId);
        if(this.pendingStops.has(roundId))await this.resumeStop(taskId,roundId).catch(()=>{/* retried by the monitor */});
      }
    }
  }
  private directoryKey(directory:string){const value=canonicalPath(directory);return process.platform==='win32'?value.toLowerCase():value;}
  async peek(taskId:string,input:{parentId:string;roundId?:string;lines?:number}){
    type PeekTask={id:string;parentId:string;childId:string|null};
    type PeekRound={id:string;taskId:string;requestId:string;createdAt:string;queueState:string|null;localState:string|null;localError:string|null;queueReason:string|null;isLatest:boolean;hasCompletion:boolean;state:string;resultTail:string|null;nextCreatedAt:string|null};
    const roundId=input.roundId?input.roundId:null;
    const local=():{task:PeekTask;round:PeekRound|undefined}|undefined=>{
      const row=this.database().prepare(`SELECT t.id,t.parentId,t.childId,
          r.id AS roundId,r.taskId AS roundTaskId,r.requestId,r.createdAt,r.queueState,r.localState,r.localError,r.queueReason,
          CASE WHEN r.id IS NULL THEN 0 ELSE (r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)) END AS isLatest,
          CASE WHEN r.id IS NULL THEN 0
               WHEN r.completion IS NULL OR r.completion='' THEN 0
               WHEN json_valid(r.completion) THEN (json_type(r.completion)<>'null')
               ELSE 1 END AS hasCompletion,
          COALESCE(NULLIF(r.queueState,''),NULLIF(r.localState,''),
            NULLIF(CASE WHEN json_valid(r.completion) THEN json_extract(r.completion,'$.state') END,''),
            'unknown') AS state,
          CASE WHEN json_valid(r.completion) THEN substr(json_extract(r.completion,'$.result'),-8000) END AS resultTail,
          CASE WHEN r.id IS NULL THEN NULL ELSE (
            SELECT n.createdAt FROM rounds n
            WHERE n.taskId=t.id AND n.rowid>r.rowid ORDER BY n.rowid LIMIT 1) END AS nextCreatedAt
        FROM tasks t
        LEFT JOIN rounds r ON r.taskId=t.id AND r.id=COALESCE(?,(
          SELECT id FROM rounds WHERE taskId=t.id ORDER BY rowid DESC LIMIT 1))
        WHERE t.id=? AND t.parentId=?`).get(roundId,taskId,input.parentId) as
          (PeekTask&PeekRound&{roundId:string|null;roundTaskId:string})|undefined;
      if(!row)return undefined;
      const task:PeekTask={id:row.id,parentId:row.parentId,childId:row.childId};
      if(row.roundId==null)return {task,round:undefined};
      return {task,round:{id:row.roundId,taskId:row.roundTaskId,requestId:row.requestId,createdAt:row.createdAt,queueState:row.queueState,localState:row.localState,localError:row.localError,queueReason:row.queueReason,isLatest:!!row.isLatest,hasCompletion:!!row.hasCompletion,state:typeof row.state==='string'?row.state:String(row.state??'unknown'),resultTail:row.resultTail,nextCreatedAt:row.nextCreatedAt??null}};
    };
    type PeekReply={peek:true;missing?:boolean;task?:PeekTask;round?:PeekRound|null};
    const replies=this.file===':memory:'?undefined:await rustRead<PeekReply[]>('task_index',{
      file:this.file,scope:'inspect',taskId,parentId:input.parentId,peek:true,roundId
    }).catch(()=>undefined);
    if(this.closed)throw Error('子任务服务已关闭');
    const row=replies?.[0];
    const fresh=row?.peek===true&&(row.missing===true||!row.round||row.round.nextCreatedAt!==undefined);
    const {task,round}=(fresh?row:local())??{};
    if(!task||task.id!==taskId||task.parentId!==input.parentId)throw Error('子任务不存在或不属于当前会话');
    if(!round||round.taskId!==taskId||roundId&&round.id!==roundId)throw Error('轮次不存在');
    const lines=input.lines??20;
    let state=round.state;
    const tail:string[]=[];
    let child=task.childId;
    if(!child){const hint=this.bindingHints.get(taskId);if(hint)child=hint;}
    if(child&&!round.queueState){
      const events=await this.roundEvents(child,round,round.nextCreatedAt);
      const observation=await this.huddle.observe(events,round.requestId,this.port.allowsUnattributedStart(child),round.isLatest,this.port.running(child));
      if(observation.turnId){
        if(!round.hasCompletion&&!round.localState)state=observation.state;
        if(state==='running'&&round.isLatest&&this.port.pendingApprovals?.(child))state='waiting_approval';
        for(const event of events){
          if(!('turnId' in event)||event.turnId!==observation.turnId)continue;
          if(event.type==='tool.started')tail.push('开始：'+event.title.slice(0,512));
          if(event.type==='tool.completed')tail.push(event.status+'：'+(event.title||event.toolName||'工具').slice(0,512));
          if(event.type==='file.changed')tail.push('文件：'+event.files.join(', ').slice(0,1024));
          if(event.type==='approval.requested')tail.push('待确认：'+event.title.slice(0,512));
          if(tail.length>lines)tail.shift();
        }
        if(observation.result)tail.push(observation.result.slice(-8000));
      }
    }
    if(!tail.length)tail.push((round.resultTail||round.localError||round.queueReason||'').slice(-8000));
    const view=await this.huddle.control({op:'peek',state,screen:tail.join('\n').slice(-12000),lines});
    return {parentId:task.parentId,taskId,roundId:round.id,state,screen:view.screen,...(view.terminal||state==='waiting_approval'?{exitCode:view.exitCode}:{})};
  }
  async steer(taskId:string,input:{parentId:string;roundId:string;text:string;id:string}){
    const {parentId,roundId,id,text}=input;
    const task=this.task(taskId);
    if(!task||task.parentId!==parentId)throw Error('子任务不存在或不属于当前会话');
    const db=this.database(),digest=fingerprint({roundId,text});
    type Guidance={digest:string;delivery:string};
    let row:Guidance|null|undefined;
    if(this.file===':memory:'){
      row=db.prepare('SELECT digest,delivery FROM subagent_guidance WHERE taskId=? AND id=?').get(taskId,id) as Guidance|undefined;
    }else{
      const replay=await rustRead<{row:Guidance|null}>('task_grants_read',{file:this.file,action:'subagentGuidance',taskId,id});
      if(replay?.row===undefined)throw Object.assign(Error('读取子任务引导记录失败'),{statusCode:503});
      row=replay.row;
    }
    if(row){
      if(row.digest!==digest)throw Error('请求 ID 已用于其他指令');
      return {parentId,taskId,roundId,id,delivery:row.delivery,duplicate:true};
    }
    if(!this.port.steer||task.execution==='native-schedule')throw Error('该通道不支持运行中引导');
    if(task.hidden||this.latestRoundId(taskId)!==roundId)throw Error('子任务当前轮次已变化');
    const snapshot=await this.inspect(taskId);
    const {note}=await this.huddle.control({op:'steer',state:snapshot.state,parentId,text});
    const {childId,turnId}=snapshot;
    if(!note||!childId||!turnId||!this.port.running(childId)||this.latestRoundId(taskId)!==roundId||this.task(taskId)?.childId!==childId)throw Error('当前轮次已变化或不在运行中');
    // Reserve before crossing the host boundary. After a crash the same id
    // reports uncertainty rather than silently injecting the instruction twice.
    const reserved=await this.dispatchWrite('steerReserve',{taskId,id,roundId,digest,childId});
    if(reserved.status==='conflict')throw Error('请求 ID 已用于其他指令');
    if(reserved.status==='duplicate')return {parentId,taskId,roundId,id,delivery:String(reserved.delivery),duplicate:true};
    if(reserved.status!=='reserved')throw Error('当前轮次已变化或不在运行中');
    const {delivery}=await this.port.steer(childId,note,randomUUID(),turnId);
    await this.dispatchWrite('steerDelivery',{taskId,id,roundId,digest,delivery});
    return {parentId,taskId,roundId,id,delivery,duplicate:false};
  }
  private async stopWrite(action:string,args:Record<string,unknown>){
    const result=await rustTerminal({file:this.file,kind:'terminal',action,...args}) as unknown as {status:string;[key:string]:unknown}|undefined;
    if(!result||result.status==='failed')throw Object.assign(Error('写入子任务停止状态失败'),{statusCode:503});
    return result;
  }
  // Minimal task+latest-round snapshot for stop paths: one Rust reader
  // transaction on the file DB (or the same narrow columns on :memory:),
  // carrying presence flags instead of the full completion text.
  private async stopRows(taskId:string):Promise<{task:StopTaskHead|undefined;latest:StopRoundHead|undefined}>{
    if(this.file===':memory:'){
      const task=this.database().prepare('SELECT id,parentId,childId,projectPath FROM tasks WHERE id=?').get(taskId) as StopTaskHead|undefined;
      if(!task)return {task:undefined,latest:undefined};
      task.childId??=this.bindingHints.get(taskId)??null;
      const latest=this.database().prepare(`SELECT id,requestId,queueState,batchId,completion IS NOT NULL AND completion<>'' AS hasCompletion,localError IS NOT NULL AND localError<>'' AS hasLocalError FROM rounds WHERE taskId=? ORDER BY rowid DESC LIMIT 1`).get(taskId) as StopRoundHead|undefined;
      return {task,latest:latest?{...latest,hasCompletion:!!latest.hasCompletion,hasLocalError:!!latest.hasLocalError}:undefined};
    }
    const rows=await rustRead<({missing:true}|{task:StopTaskHead;latest:StopRoundHead|null})[]>('task_index',{file:this.file,scope:'stop',taskId});
    const row=rows?.[0];
    if(!row)throw Object.assign(Error('读取子任务停止快照失败'),{statusCode:503});
    if('missing' in row)return {task:undefined,latest:undefined};
    row.task.childId??=this.bindingHints.get(taskId)??null;
    return {task:row.task,latest:row.latest??undefined};
  }
  private async deferStop(taskId:string,roundId:string,byParent=false){
    const stoppedAt=byParent?new Date().toISOString():null;
    const result=await this.stopWrite('stopDefer',{taskId,roundId,byParent,now:stoppedAt});
    if(result.status!=='deferred')throw Object.assign(Error('写入子任务停止状态失败'),{statusCode:503});
    this.pendingStops.set(roundId,taskId);
    this.wakeBackoff(roundId);
    this.watchCompletions();
  }
  private async resumeStop(taskId:string,roundId:string){
    if(this.closed||!this.pendingStops.has(roundId)||this.stopping.has(roundId))return;
    this.stopping.add(roundId);
    try{
      const {latest}=await this.stopRows(taskId);
      if(latest?.id===roundId){
        const snapshot=await this.inspect(taskId,{roundId});
        if(this.closed)return;
        if(!['interrupted','completed','failed','cancelled'].includes(snapshot.state)){
          if(!snapshot.childId||!snapshot.turnId||!['running','waiting_approval'].includes(snapshot.state))return;
          if(!this.closed&&this.latestRoundId(taskId)===roundId)await this.port.interrupt(snapshot.childId,snapshot.turnId);
        }
      }
      if(this.closed)return;
      const cleared=await this.stopWrite('stopClearPending',{taskId,roundId});
      if(cleared.status!=='cleared')throw Object.assign(Error('写入子任务停止状态失败'),{statusCode:503});
      this.pendingStops.delete(roundId);
    }finally{this.stopping.delete(roundId);}
  }
  private async descendantsOf(childId:string,taskId:string){
    if(this.file===':memory:'){
      return this.database().prepare(`WITH RECURSIVE tree(id,childId) AS (
        SELECT id,childId FROM tasks WHERE parentId=? AND hidden=0
        UNION SELECT t.id,t.childId FROM tasks t JOIN tree p ON t.parentId=p.childId WHERE t.hidden=0
      ) SELECT t.id,r.id AS roundId FROM tree t JOIN rounds r ON r.rowid=(SELECT MAX(rowid) FROM rounds WHERE taskId=t.id)
        WHERE t.id<>? AND r.completion IS NULL AND r.localError IS NULL AND r.queueState IS NOT 'cancelled'
        ORDER BY r.rowid DESC`).all(childId,taskId) as {id:string;roundId:string}[];
    }
    let rows:unknown;
    try{rows=await rustRead<{id:string;roundId:string}[]>('task_index',{file:this.file,scope:'descendants',parentId:childId,excludeTaskId:taskId});}
    catch{rows=undefined;}
    if(!Array.isArray(rows))throw Object.assign(Error('读取子任务停止范围失败'),{statusCode:503});
    const out:{id:string;roundId:string}[]=[];
    for(const row of rows){
      if(!row||typeof row!=='object'||typeof (row as {id?:unknown}).id!=='string'||typeof (row as {roundId?:unknown}).roundId!=='string'){
        throw Object.assign(Error('读取子任务停止范围失败'),{statusCode:503});
      }
      out.push({id:(row as {id:string}).id,roundId:(row as {roundId:string}).roundId});
    }
    return out;
  }
  async stop(taskId:string,requestingParentId?:string){
    const {task,latest:root}=await this.stopRows(taskId);
    if(!task||requestingParentId!==undefined&&task.parentId!==requestingParentId)throw Error('子任务不存在');
    const rootId=root?.id;
    const children:{id:string;roundId:string}[]=[];
    // A parent interrupt can synchronously release a slot. Do not let the
    // promoter start frozen descendants before their own cancel is applied.
    const frozen=new Set<string>();
    const freeze=(rows:{id:string;roundId:string}[])=>{
      if(this.latestRoundId(taskId)!==rootId)return;
      for(const child of rows){
        if(frozen.has(child.id))continue;
        frozen.add(child.id);
        children.push(child);
        this.frozenRounds.add(child.roundId);
      }
    };
    try{
      if(task.childId){
        await this.withSafetyGate(async()=>{freeze(await this.descendantsOf(task.childId!,taskId));});
      }
      const result=await this.stopRound(taskId,rootId,requestingParentId!==undefined);
      const childId=result.childId||task.childId;
      if(childId&&this.latestRoundId(taskId)===rootId){
        await this.withSafetyGate(async()=>{freeze(await this.descendantsOf(childId!,taskId));});
      }
      const unresolved:string[]=[];
      for(const child of children){
        try{await this.stopRound(child.id,child.roundId);}
        catch{
          const {latest:current}=await this.stopRows(child.id);
          if(current?.id===child.roundId&&!current.hasCompletion&&!current.hasLocalError)unresolved.push(child.id);
        }
      }
      if(unresolved.length)throw Error('父任务已请求停止，以下子任务未确认停止：'+unresolved.join(', '));
      return result;
    }finally{
      for(const child of children)this.frozenRounds.delete(child.roundId);
    }
  }
  private async stopRound(taskId:string,expectedRound?:string,byParent=false){
    const initial=await this.stopRows(taskId);if(!initial.task)throw Error('子任务不存在');
    const task=initial.task;
    const pending=this.pendingAdmission;
    let latest=initial.latest;
    if(pending?.round.taskId===taskId&&(!expectedRound||expectedRound===pending.round.id)){
      await this.fenceAdmission(pending.round,pending.token,true);
      // Invalidate even a snapshot already read but not yet returned by Rust.
      if(this.pendingAdmission===pending)this.pendingAdmission=undefined;
      latest=(await this.stopRows(taskId)).latest;
    }
    if(expectedRound&&latest?.id!==expectedRound)return this.inspect(taskId);
    if(latest?.queueState==='queued'){
      const stoppedAt=byParent?new Date().toISOString():null;
      const stopped=await this.stopWrite('stopCancelQueued',{taskId,expectedRound:latest.id,byParent,now:stoppedAt});
      if(stopped.status==='cancelled'){
        this.releaseBatchLeases(task.id,task.projectPath);
        const batchId=typeof stopped.batchId==='string'?stopped.batchId:latest.batchId;
        if(batchId)await this.settleBatchBarrier(batchId);
        await this.promoteQueuedTasks().catch(()=>{/* the queue stays durable */});
        return this.inspect(taskId);
      }
      if(stopped.status!=='not_queued'||stopped.roundId!==latest.id||this.latestRoundId(taskId)!==latest.id)return this.inspect(taskId);
    }
    const snapshot=await this.inspect(taskId);
    if(latest&&this.latestRoundId(taskId)===latest.id&&
      (snapshot.state==='starting'||snapshot.state==='unknown'&&this.dispatching.has(latest.requestId))){
      await this.deferStop(taskId,latest.id,byParent);
      await this.resumeStop(taskId,latest.id);
      return {...snapshot,stopPending:this.pendingStops.has(latest.id)};
    }
    await this.huddle.control({op:'stop',state:snapshot.state});
    if(!snapshot.childId||!snapshot.turnId||this.latestRoundId(taskId)!==latest?.id)throw Error('子任务未确认运行，无法停止');
    // interrupt() can synchronously publish turn.completed. Persist intent
    // first, and withdraw it on refusal so a later external stop stays visible.
    const stoppedAt=byParent?new Date().toISOString():null;
    if(stoppedAt){
      const marked=await this.stopWrite('stopMarkParent',{taskId,roundId:latest!.id,now:stoppedAt});
      if(this.closed)throw Error('子任务服务已关闭');
      const current=(await this.stopRows(taskId)).latest;
      if(marked.changes!==1||!current||current.id!==latest!.id||current.hasCompletion||current.hasLocalError)return this.inspect(taskId);
    }
    if(this.closed)throw Error('子任务服务已关闭');
    if(this.latestRoundId(taskId)!==latest?.id)return this.inspect(taskId);
    try{await this.port.interrupt(snapshot.childId,snapshot.turnId);}
    catch(error){
      if(stoppedAt&&!this.closed)await this.stopWrite('stopWithdrawParent',{taskId,roundId:latest!.id,now:stoppedAt});
      throw error;
    }
    if(latest?.batchId&&this.latestRoundId(taskId)===latest.id){
      await this.stopWrite('stopMarkInterrupted',{taskId,roundId:latest.id});
    }
    return this.inspect(taskId);
  }
  /**
   * Atomically cancel one still-queued round of a batch member (the Huddle
   * sessionless synthetic-id path). Scoped by (batchId, taskId) through
   * batch_members: only that member's original round can be cancelled, and
   * only while it is still queued — the conditional UPDATE is the atomic
   * guard, so a round promoted or finished meanwhile (or any later round
   * of the same task) is never touched and never interrupted. Side effects
   * mirror stop()'s queued branch.
   */
  async cancelQueuedBatchRound(batchId:string,taskId:string){
    const result=await this.stopWrite('stopCancelBatchQueued',{batchId,taskId});
    if(result.status==='missing')throw Error('批次排队任务不存在');
    if(result.status!=='cancelled')throw Error('排队轮次已晋升或已结束，无法取消');
    const resolvedTaskId=String(result.taskId),roundId=String(result.roundId),projectPath=String(result.projectPath);
    this.releaseBatchLeases(resolvedTaskId,projectPath);
    await this.settleBatchBarrier(batchId);
    // Cancelling a queued predecessor cancels its queued downstream too.
    await this.promoteQueuedTasks().catch(()=>{/* the queue stays durable */});
    return {taskId:resolvedTaskId,batchId,roundId,state:'cancelled' as const};
  }
  async hide(taskId:string){
    const snapshot=await this.inspect(taskId);
    if(!['completed','failed','interrupted','cancelled'].includes(snapshot.state))throw Error('子任务仍在运行或状态未确认，不能关闭');
    const hidden=await rustTerminal({file:this.file,kind:'terminal',notice:'hide',withdraw:!!this.port.suppressNotification,taskId,roundId:snapshot.rounds.at(-1)?.id}) as unknown as {status:string;withdrawals?:RoundNoticeFields[]}|undefined;
    if(hidden?.status!=='written')throw Error('子任务轮次已变化或状态未确认，不能关闭');
    this.linksCache=undefined;
    const task=this.task(taskId);
    if(task)this.withdrawTaskNotifications(task,undefined,undefined,hidden.withdrawals);
  }
  // Read-only batch projection for the Huddle snapshot (AgentBus batchGroups
  // port): one bounded JOIN over the persisted batch/member/task/round rows,
  // newest batches first with batches holding a non-terminal member ahead of
  // purely terminal ones inside the same cap, plus one queued-rounds query
  // for live queue positions. No inspect(): that call can consume receipts,
  // settle barriers and dispatch, and per-batch calls would be N+1. Member
  // state mirrors batchSnapshot's persisted derivation (queue state, stored
  // completion/localState, otherwise starting/running); approvals, endedAt
  // and changed files are not persisted per round and stay with their host
  // overlays in AgentBus. Hidden and workflow-owned members are excluded:
  // workflow members belong to their workflow group, never a batch group.
  // Dependencies ride the same JOIN (bm.key/dependsOn/afterTaskId, parsed via
  // batchMemberDeps) and waitingReason distinguishes dependency waiting
  // (predecessor not completed, judged against the statuses already in this
  // bounded result set) from lease waiting and ordinary queueing, so the
  // desktop topology sees real edges without any per-batch query.
  async huddleBatchGroups(limit=100):Promise<HuddleBatchGroupSummary[]>{
    if(!this.hasDatabase||this.closed)return [];
    const capped=Math.max(1,Math.min(100,Math.floor(Number(limit))||100));
    let rows:Array<Record<string,unknown>>;
    const db=this.database(),localProjection=this.file===':memory:';
    if(localProjection){
      rows=db.prepare(`WITH queued AS (SELECT id,ROW_NUMBER() OVER (ORDER BY rowid) AS pos FROM rounds WHERE queueState='queued')
        SELECT v.*,q.pos AS livePosition,r.dispatchCommand FROM huddle_batch_rows_v1 v
        LEFT JOIN queued q ON q.id=v.roundId LEFT JOIN rounds r ON r.id=v.roundId
        WHERE v.priority<=? ORDER BY v.batchCreatedAt DESC,v.batchId DESC,v.ordinal`).all(capped) as Array<Record<string,unknown>>;
    }else{
      // Sample both local and external changes before the reader takes its snapshot.
      const {revision}=db.prepare("SELECT data_version||':'||total_changes() AS revision FROM pragma_data_version").get() as {revision:string};
      let groups=this.batchRows?.limit===capped&&this.batchRows.revision===revision?this.batchRows.groups:undefined;
      if(!groups){
        groups=await this.flight('huddle-batches:'+capped+':'+revision,()=>
          rustRead<HuddleBatchGroupSummary[]>('huddle_batches',{file:this.file,limit:capped,view:'groups'}));
        if(this.closed)return [];
        if(!groups||groups.some(group=>!Array.isArray(group.members)))throw Error('读取协作批次失败');
        this.batchRows={limit:capped,revision,groups};
      }
      // The row snapshot is immutable. Starting vs running is a live host fact.
      return groups.map(group=>({...group,members:group.members.map(member=>{
        const {liveRequestId,...rest}=member as typeof member&{liveRequestId?:string};
        return {...rest,...(rest.model?{harness:modelAgent(rest.model)}:{}),
          ...(liveRequestId&&this.dispatching.has(liveRequestId)?{status:'starting'}:{})};
      })}));
    }
    const terminal=new Set(['completed','failed','interrupted','cancelled','canceled','skipped']);
    const text=(value:unknown,max:number)=>typeof value==='string'?value.slice(0,max):undefined;
    const statusOf=(row:Record<string,unknown>)=>{
      let status='pending',resultSummary:string|undefined,error:string|undefined;
      const queueState=typeof row.queueState==='string'?row.queueState:'';
      if(queueState==='queued'||queueState==='cancelled'){
        status=queueState;
        if(queueState==='cancelled')error=text(row.localError,600)||'已取消排队任务';
      }else if(row.completion){
        try{
          const completion=(typeof row.completion==='string'?JSON.parse(row.completion):row.completion) as {state?:unknown;result?:unknown;error?:unknown};
          status=typeof completion.state==='string'&&completion.state?completion.state:'unknown';
          resultSummary=text(completion.result,600);error=text(completion.error,600);
        }catch{status='unknown';}
      }else if(typeof row.localState==='string'&&row.localState){
        status=row.localState;error=text(row.localError,600);
      }else if(typeof row.roundId==='string'&&row.roundId){
        status=typeof row.requestId==='string'&&this.dispatching.has(row.requestId)?'starting':'running';
      }
      return {status,resultSummary,error};
    };
    // Predecessor statuses for dependency classification come only from rows
    // already fetched above (in-projection predecessors); a predecessor
    // outside the bounded projection falls back to the member's own
    // persisted queue reason, which promotion rewrites on every gate check.
    const statusByTask=new Map<string,string>(),statusByRound=new Map<string,string>();
    const statuses=rows.map(statusOf);
    for(const [index,row] of rows.entries()){
      const predecessorTaskId=String(row.taskId||'');
      if(!predecessorTaskId)continue;
      const predecessorStatus=statuses[index].status;
      statusByTask.set(predecessorTaskId,predecessorStatus);
      if(typeof row.roundId==='string'&&row.roundId)statusByRound.set(row.roundId,predecessorStatus);
    }
    const groups:HuddleBatchGroupSummary[]=[];
    const byId=new Map<string,HuddleBatchGroupSummary>();
    for(const [index,row] of rows.entries()){
      const batchId=String(row.batchId||'');
      if(!batchId||Number(row.hidden||0)===1||row.workflowRunId)continue;
      const taskId=String(row.taskId||'');
      if(!taskId)continue;
      const {status,resultSummary,error}=statuses[index];
      const queueState=typeof row.queueState==='string'?row.queueState:'';
      const childId=typeof row.childId==='string'&&row.childId&&row.childId!=='unknown'?row.childId:undefined;
      const queued=queueState==='queued';
      const taskName=cleanTaskDisplayName(row.taskName);
      const label=cleanTaskDisplayName(row.label)||taskName||
        deriveTaskName(this.dispatchCommandText(row.dispatchCommand))||null;
      const roundId=typeof row.roundId==='string'?row.roundId:undefined;
      const deps=this.batchMemberDeps({batchId,ordinal:Number(row.ordinal||0),taskId,roundId:roundId||'',parentId:String(row.parentId||''),label:typeof row.label==='string'?row.label:null,createdAt:'',noticeAt:null,noticeState:null,key:typeof row.memberKey==='string'?row.memberKey:null,dependsOn:typeof row.memberDependsOn==='string'?row.memberDependsOn:null,afterTaskId:typeof row.memberAfterTaskId==='string'?row.memberAfterTaskId:null});
      const queueReasonText=typeof row.queueReason==='string'?row.queueReason:'';
      const reasonSaysDependencyWaiting=queueReasonText.startsWith('等待前置任务完成')||queueReasonText.startsWith('Waiting for predecessor')||queueReasonText.startsWith('Predecessor(s)');
      const hasIncompleteDependency=queued&&deps.length>0&&deps.some(dep=>{
        const predecessorStatus=statusByRound.get(dep.roundId)??statusByTask.get(dep.taskId);
        return predecessorStatus!==undefined?predecessorStatus!=='completed':reasonSaysDependencyWaiting;
      });
      const memberWaitingReason:'waiting_dependency'|'waiting_lease'|'queued'|undefined=queued
        ?hasIncompleteDependency?'waiting_dependency':queueReasonText.startsWith('写租约冲突')?'waiting_lease':'queued'
        :undefined;
      const member:HuddleBatchGroupSummary['members'][number]={
        taskId,...(roundId?{roundId}:{}),ordinal:Number(row.ordinal||0),label,participantId:taskId,
        ...(childId?{agentId:childId,sessionId:childId,childId}:{}),
        ...(typeof row.model==='string'&&row.model?{harness:modelAgent(row.model),model:row.model}:{}),
        workspace:String(row.projectPath||''),status,
        name:taskName||label,currentTask:label,
        ...(typeof row.effort==='string'&&row.effort?{effort:row.effort}:{}),
        parentId:String(row.parentId||''),
        startedAt:typeof row.roundCreatedAt==='string'?row.roundCreatedAt:null,
        updatedAt:typeof row.roundCreatedAt==='string'?row.roundCreatedAt:(typeof row.batchCreatedAt==='string'?row.batchCreatedAt:null),
        ...(deps.length?{dependsOn:deps.map(dep=>dep.taskId),dependencyMode:'all_success'}:{}),
        ...(queued&&memberWaitingReason?{waitingReason:memberWaitingReason,waitingSince:typeof row.queuedAt==='string'?row.queuedAt:null,queuePosition:typeof row.livePosition==='number'?row.livePosition:typeof row.queuePosition==='number'?row.queuePosition:undefined}:{}),
        ...(resultSummary?{resultSummary}:{}),...(error?{error}:{}),
      };
      let group=byId.get(batchId);
      if(!group){
        group={batchId,parentId:String(row.parentId||''),projectPath:String(row.projectPath||''),status:'running',
          createdAt:String(row.batchCreatedAt||''),updatedAt:String(row.batchCreatedAt||''),wakeOn:String(row.wakeOn||''),delivery:String(row.delivery||''),members:[]};
        byId.set(batchId,group);groups.push(group);
      }
      group.members.push(member);
      const stamp=typeof row.roundCreatedAt==='string'?row.roundCreatedAt:'';
      if(stamp&&stamp>group.updatedAt)group.updatedAt=stamp;
      if(typeof row.receiptCreatedAt==='string'&&row.receiptCreatedAt>group.updatedAt)group.updatedAt=row.receiptCreatedAt;
    }
    for(const group of groups){
      if(group.members.length&&group.members.every(member=>terminal.has(String(member.status||'').toLowerCase()))){
        group.status=group.members.some(member=>['failed','interrupted','cancelled','canceled'].includes(String(member.status||'').toLowerCase()))?'failed':'completed';
        group.finishedAt=group.updatedAt||null;
      }
    }
    return groups.filter(group=>group.members.length>0);
  }
}
