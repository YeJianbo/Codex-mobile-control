import type {GatewayEvent} from '../types.js';

/**
 * ZCode dynamic workflow (DWF) run progress mapping.
 *
 * The native session event `dynamic_workflow_run_progress` reaches the gateway
 * over app-server stdio as the wire line
 * `{type:'workflow.run.progress',eventId,sessionId,seq,timestamp,traceId,payload}`
 * (bundle `mapWorkflowRunProgressStreamLine`). The payload carries one of the
 * DWF kinds enumerated below; the field set per kind was confirmed against the
 * `dwf_event` rows of the local ZCode database. Realtime runs flow through
 * zcodeClient → this module → agentProtocol → agentSessions; history replays
 * build the same event shape from the `dwf_run`/`dwf_event` tables.
 */

/** One DWF progress event as stored in `dwf_event` / delivered on the wire. */
export type ZcodeWorkflowProgressInput={
  runId?:string;
  runLabel?:string;
  kind:string;
  payload:Record<string,unknown>;
  seq?:number;
  traceId?:string;
  timestamp?:number;
  eventId?:string;
  turnId?:string;
};

const asRecord=(value:unknown):Record<string,any>|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:undefined;
/** `ask#3@2` — the same label the CLI bundle (instanceLabel) renders. */
const instanceLabel=(payload:Record<string,unknown>)=>{
  const instance=asRecord(payload.instance),siteId=instance?.siteId;
  if(typeof siteId!=='string')return undefined;
  return typeof instance?.ordinal==='number'?`${siteId}@${instance.ordinal}`:siteId;
};
const count=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:undefined;

export function zcodeWorkflowProgressSummary(kind:string,payload:Record<string,unknown>):string{
  const label=instanceLabel(payload);
  switch(kind){
    case 'run-launched':{
      const phases=Array.isArray(payload.phaseNames)?payload.phaseNames.filter(name=>typeof name==='string') as string[]:[];
      return phases.length?`启动工作流，共 ${phases.length} 个阶段：${phases.join('、')}`:'启动工作流';
    }
    case 'run-started':{
      const caps=count(asRecord(payload.caps)?.maxConcurrency);
      return `工作流开始${caps!==undefined?`（并发上限 ${caps}）`:''}`;
    }
    case 'phase-entered':return `进入阶段${count(payload.ordinal)!==undefined?` ${payload.ordinal}`:''}：${typeof payload.name==='string'?payload.name:''}`;
    case 'actor-created':return `参与者上线：${typeof payload.name==='string'&&payload.name?payload.name:instanceLabel({instance:payload.actor})||''}`;
    case 'node-queued':return `节点排队：${label||''}`;
    case 'node-dispatched':return `节点派发：${label||''}`;
    case 'node-executing':return `节点执行中：${label||''}`;
    case 'node-waiting':{
      const reason=typeof payload.reason==='string'?`：${payload.reason}`:'';
      const attempt=count(payload.attempt),delay=count(payload.delayMs);
      return `节点等待：${label||''}${typeof payload.cause==='string'?`（${payload.cause}${reason}${attempt!==undefined?`，第 ${attempt} 次`:''}${delay!==undefined?`，${delay}ms 后重试`:''}）`:''}`;
    }
    case 'node-progress':{
      const turn=count(payload.turn),toolCalls=count(payload.toolCalls);
      const lastTool=asRecord(payload.lastTool)?.name;
      return `节点进行中：${label||''}${turn!==undefined?` 第 ${turn} 轮`:''}${toolCalls!==undefined?` · ${toolCalls} 次工具调用`:''}${typeof lastTool==='string'&&lastTool?`（最近 ${lastTool}）`:''}`;
    }
    case 'node-settled':return `节点完成：${label||''}${typeof payload.outcome==='string'?`（${payload.outcome}）`:''}`;
    case 'node-repairing':return `节点修复中：${label||''}`;
    case 'node-nudged':return `节点被重新推动：${label||''}`;
    case 'concurrency-changed':return `并发调整：${typeof payload.key==='string'?payload.key:''} ${payload.previous} → ${payload.next}${typeof payload.reason==='string'?`（${payload.reason}）`:''}`;
    case 'usage-updated':return `工作流累计消耗 ${payload.spentTokens} tokens`;
    case 'log':return typeof payload.message==='string'?`工作流日志：${payload.message}`:'工作流日志';
    case 'run-settled':{
      const status=typeof payload.status==='string'?payload.status:'settled';
      const message=asRecord(payload.error)?.message;
      return `工作流结束：${status}${typeof message==='string'?`：${message}`:''}${typeof payload.stopReason==='string'?`（${payload.stopReason}）`:''}`;
    }
    case 'artifact-published':{
      const artifact=asRecord(payload.artifact)||{};
      const bytes=count(artifact.bytes);
      return `工作流产出：${typeof artifact.title==='string'&&artifact.title?artifact.title:typeof artifact.id==='string'?artifact.id:label||''}${bytes!==undefined?`（${bytes} 字节）`:''}`;
    }
    case 'import-cache-closed':return `导入缓存关闭：${label||''}${typeof payload.cause==='string'?`（${payload.cause}）`:''}`;
    default:return `工作流事件：${kind}`;
  }
}

export function zcodeWorkflowProgressTitle(kind:string):string{
  if(kind==='run-launched'||kind==='run-started')return '工作流';
  if(kind==='run-settled')return '工作流结束';
  if(kind==='phase-entered')return '工作流阶段';
  if(kind==='actor-created')return '工作流参与者';
  if(kind==='artifact-published')return '工作流产出';
  if(kind==='log')return '工作流日志';
  if(kind==='usage-updated'||kind==='concurrency-changed')return '工作流状态';
  return '工作流节点';
}

/** Wire session event → compact gateway timeline record (zcodeRun stdout). */
export function zcodeWorkflowProgressRecord(event:any,lastRunId?:string){
  const payload=asRecord(event?.payload)||{};
  const kind=typeof payload.type==='string'?payload.type:typeof event?.eventType==='string'?event.eventType:'unknown';
  const runId=typeof payload.runId==='string'&&payload.runId?payload.runId:lastRunId;
  return {type:'workflow.progress',...(runId?{runId}:{}),kind,payload,
    ...(typeof event?.eventId==='string'?{eventId:event.eventId}:{}),
    ...(typeof event?.seq==='number'?{seq:event.seq}:{}),
    ...(typeof event?.timestamp==='number'?{timestamp:event.timestamp}:{}),
    ...(typeof event?.traceId==='string'&&event.traceId?{traceId:event.traceId}:{})};
}

/**
 * The one gateway event shape shared by the realtime and the history paths so
 * `workflow.progress` consumers see identical fields. sessionId is carried by
 * threadId (the owning conversation); runId/actorId/traceId stay explicit and
 * the native payload passes through untouched.
 */
export function zcodeWorkflowProgressEvent(threadId:string,input:ZcodeWorkflowProgressInput):GatewayEvent{
  const actor=asRecord(input.payload.actor);
  const actorId=typeof actor?.siteId==='string'?actor.siteId:undefined;
  const instance=instanceLabel(input.payload);
  // Only the run terminal carries a status. Renderers use it to stop showing a
  // finished workflow as an in-flight activity; intermediate node states keep
  // driving the "still running" indicator.
  const settledStatus=input.kind==='run-settled'?(/fail|error|cancel|abort/i.test(String(input.payload.status||''))?'error':'ok'):undefined;
  // Repeatable states (executing/waiting/progress/usage) collapse onto one
  // item per subject; one-shot kinds and logs stay distinct.
  const subject=actorId||instance||
    (input.kind==='phase-entered'&&typeof input.payload.name==='string'?input.payload.name:undefined)||
    (input.kind==='concurrency-changed'&&typeof input.payload.key==='string'?input.payload.key:undefined)||
    (input.kind==='usage-updated'?'spent':undefined);
  const itemId=`workflow:${input.runId||'run'}:${input.kind}${subject?`:${subject}`:input.seq!==undefined?`:${input.seq}`:''}`;
  const event={type:'workflow.progress',threadId,...(input.turnId?{turnId:input.turnId}:{}),itemId,
    ...(input.runId?{runId:input.runId}:{}),kind:input.kind,payload:input.payload,
    ...(input.seq!==undefined?{seq:input.seq}:{}),...(input.traceId?{traceId:input.traceId}:{}),
    ...(actorId?{actorId}:{}),...(instance?{instance}:{}),...(input.runLabel?{runLabel:input.runLabel}:{}),
    ...(settledStatus?{status:settledStatus}:{}),
    ...(input.timestamp!==undefined&&Number.isFinite(input.timestamp)?{createdAt:new Date(input.timestamp).toISOString()}:{}),
    ...(input.eventId?{eventId:input.eventId}:{}),
    title:zcodeWorkflowProgressTitle(input.kind),text:zcodeWorkflowProgressSummary(input.kind,input.payload)};
  // `workflow.progress` is a new timeline record that types.ts does not
  // enumerate yet; the shape is deliberately stable for the renderers.
  return event as unknown as GatewayEvent;
}
