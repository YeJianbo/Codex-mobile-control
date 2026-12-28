import {RustChannel,rustCount} from './rustTransport.js';
import {isMainThread} from 'node:worker_threads';

type ReadOp='agent_meta_batch'|'agy_turn_result'|'task_promotion'|'dispatch_metrics'|'task_batch'|'task_pool'|'task_meta'|'task_index'|'task_notices'|'task_listing'|'active_followups'|'upload_list'|'state_snapshot'|'state_archives'|'usage_meta'|'event_details'|'terminal_history'|'event_search'|'desktop_threads'|'desktop_sidebar'|'desktop_pinned'|'desktop_archived'|'desktop_sections'|'desktop_usage_relations'|'runtime_revision'|'history'|'completion'|'archives'|'archive_cache'|'retention_inventory'|'stored_history'|'agent_turns'|'usage'|'usage_files'|'approval'|'catalog'|'cli_paths'|'quota'|'quota_trend'|'mobile_statistics'|'ledger_family'|'sidebar_state'|'sidebar_meta'|'speed'|'opencode'|'claude'|'claude_desktop_index'|'claude_desktop_events'|'zcode'|'zcode_tokens'|'pi_tokens'|'pi_branch_entries'|'pi_session_read'|'agy_windows'|'agy_session_tokens'|'agy_desktop_index'|'agy_desktop_stamp'|'agy_desktop_summary'|'agy_desktop_steps'|'thread_summary'|'workspace_directory'|'project_roots'|'workspace_diff'|'agy_inventory'|'agy_models'|'agy_status'|'agy_page_stamp'|'dsh_inventory'|'deepseek_session'|'session_files'|'thread_index'|'calendar'|'external_usage_summary'|'external_usage_scan'|'external_usage_speed'|'research_and_opencode_activity'|'codex_analytics_summary'|'activity'|'sidebar_family'|'scheduler'|'desktop_unread'|'huddle_batches'|'huddle_bus'|'huddle_delivery'|'huddle_conversations'|'collaboration_read'|'workflow_dag_read'|'codex_goals'|'codex_automations'|'pi_usage_total'|'peer_proof_check'|'task_grants_read'|'zcode_sqlite'|'channels_store';
type WorkerOp=ReadOp|'terminal'|'submit'|'admission'|'followup'|'upload_write'|'device_write'|'receipt_store'|'sidebar_write'|'usage_relations'|'usage_notifications'|'yesterday_snapshot';
type ChunkSink=(rows:unknown[])=>void;
let nextId=0,keepWarm=false;
type Lane='dshInventory'|'agyTurn'|'progress'|'terminal'|'admission'|'promotion'|'taskList'|'followups'|'uploadList'|'uploadWrite'|'sidebar'|'sidebarWrite'|'devices'|'receipts'|'events'|'desktop'|'history'|'control'|'ledger'|'usageMeta'|'usageSummary'|'usageScan'|'usageSpeed'|'codexAnalytics'|'revision'|'goals'|'metrics'|'zcodeTokens'|'piTokens'|'agyModels'|'agyStatus'|'agyHost'|'huddle'|'collaboration'|'conversations'|'cliPaths'|'workspaceDiff'|'grants'|'huddleBatches'|'workflowDag'|'zcodeSqlite'|'channels'|'retention';
const retryAfter:Partial<Record<Lane,number>>={};
const readers:Partial<Record<Lane,ReturnType<typeof openWorker>>>={};
// timeout remains the single settled total; the phase keys are diagnostic
// breakdowns exposed by rustDiagnostics and ignored by its settled sum.
function countTimeout(op:WorkerOp,queued:boolean){
  rustCount(op,'timeout');
  rustCount(op,queued?'timeout_queued':'timeout_sent');
}

// Logical lanes preserve submission order while sharing the two native processes.
function openWorker(lane:Lane){
  const mode=lane==='terminal'||lane==='progress'?'--terminal':lane==='admission'?'--admission':lane==='followups'?'--followups':lane==='uploadWrite'?'--uploads':lane==='devices'?'--devices':lane==='receipts'?'--receipts':lane==='sidebarWrite'?'--sidebar':undefined;
  // Pi scans keep their own FIFO and deadline, on the native history pool
  // used by the former metadata worker, away from control requests.
  const channel=new RustChannel({kind:mode?'write':'read',lane:lane==='piTokens'?'history':lane,args:mode?[mode]:[]});
  const pending=new Map<number,{op:WorkerOp;timer:NodeJS.Timeout;resolve:(value:unknown)=>void;reject:(reason:unknown)=>void;beforeSend?:()=>void;group?:string;onChunk?:ChunkSink;hasRows?:boolean;rowParts?:string[];settled?:boolean;line:string;deadline:number;sentAt?:number}>();
  let idle:NodeJS.Timeout|undefined,closed=false,ready=false;
  function close(failed=true,reason:string='invalid'){
    if(closed)return;
    closed=true;delete readers[lane];clearTimeout(idle);
    // A detached host's next request starts its own reader after gateway exit.
    if(failed&&reason!=='owner_exit')retryAfter[lane]=Date.now()+1000;
    for(const request of pending.values()){
      clearTimeout(request.timer);
      if(!request.settled&&reason==='timeout'&&performance.now()>=request.deadline){
        countTimeout(request.op,request.sentAt===undefined);
      }else if(!request.settled)rustCount(request.op,reason==='capacity'||reason==='queue_full'||reason==='overloaded'?'rejected':reason==='invalid'?'invalid':'unavailable');
      // A closed writer can still be committing its accepted frame. Readers
      // reconciling a missing reply must observe the final database state.
      if((mode||request.op==='dsh_inventory')&&request.sentAt!==undefined&&!channel.stopped){
        channel.once('stop',()=>request.resolve(undefined));
      }else request.resolve(undefined);
    }
    pending.clear();channel.close();
  }
  channel.once('stop',(reason:string)=>close(true,reason));
  // Bound contiguous submissions to one small frame. State-sensitive
  // workflow and AGY requests retain an individual beforeSend boundary.
  function sendNext(){
    const lines:string[]=[];
    let shared:string|undefined,size=0;
    for(const [id,request] of pending){
      if(request.sentAt!==undefined)return;
      if(lines.length&&(!shared||request.group!==shared||size+request.line.length>262144))break;
      const now=performance.now();
      if(now>=request.deadline){
        pending.delete(id);clearTimeout(request.timer);countTimeout(request.op,true);request.resolve(request.op==='workspace_diff'?{error:'git_timeout'}:undefined);
        continue;
      }
      try{request.beforeSend?.();}catch(error){
        pending.delete(id);clearTimeout(request.timer);request.reject(error);continue;
      }
      rustCount(request.op,'sent');request.sentAt=now;
      shared=request.group;
      size+=request.line.length;
      lines.push(request.line);
      request.line='';
      if(!shared||lines.length>=8)break;
    }
    if(lines.length)channel.send(lines.length===1?lines[0]:'['+lines.join(',')+']');
  }
  channel.on('line',(line:string)=>{
    let reply;
    try{reply=JSON.parse(line);}catch{return close();}
    const request=pending.get(reply?.id);
    if(!request||request.sentAt===undefined)return close();
    if(reply.rowPart!==undefined){
      if(!request.onChunk||typeof reply.rowPart!=='string'||typeof reply.last!=='boolean')return close();
      if(request.settled)return;
      (request.rowParts??=[]).push(reply.rowPart);
      if(reply.last){
        try{request.onChunk([JSON.parse(request.rowParts.join(''))]);}catch{return close();}
        request.hasRows=true;
        request.rowParts=undefined;
      }
      request.timer.refresh();
      return;
    }
    if(request.rowParts)return close();
    if(reply.chunk!==undefined){
      if(!request.onChunk||!Array.isArray(reply.chunk))return close();
      if(request.settled)return;
      try{request.onChunk(reply.chunk);}catch{return close();}
      if(reply.chunk.length)request.hasRows=true;
      request.timer.refresh();
      return;
    }
    ready=true;
    pending.delete(reply.id);clearTimeout(request.timer);
    sendNext();
    const status=reply.value?.status;
    // A streamed DeepSeek response must end with the drained events array.
    const invalid=request.op==='deepseek_session'&&request.hasRows&&
      (!Array.isArray(reply.value?.events)||reply.value.events.length!==0);
    const outcome=reply.reason==='sqlite_busy'||status==='busy'?'busy':
      reply.error||status==='failed'||status==='constraint'||!('value' in reply)?'failed':invalid?'invalid':'success';
    // A late reply describes the original timeout, never a second settlement.
    if(request.settled)rustCount(request.op,outcome==='success'?'late_success':'late_failure');
    else{
      rustCount(request.op,outcome);
      request.resolve(invalid?undefined:reply.value);
    }
    if((!keepWarm||(lane!=='history'&&lane!=='control'&&lane!=='ledger'&&lane!=='usageMeta'&&lane!=='goals'&&lane!=='desktop'&&lane!=='taskList'))&&!pending.size)idle=setTimeout(()=>close(false),45000).unref();
  });
  if(lane==='admission'||lane==='progress')idle=setTimeout(()=>close(false),45000).unref();
  const read=(op:WorkerOp,input:unknown,onChunk?:ChunkSink,beforeSend?:()=>void,group?:string):Promise<unknown>=>{
    const savingSummaries=op==='dsh_inventory'&&(input as {action?:string}).action==='cache_save';
    if(pending.size>=64){rustCount(op,'rejected');return Promise.resolve(undefined);}
    clearTimeout(idle);
    const id=++nextId;
    const line=JSON.stringify({id,op,input,streamRows:onChunk&&op!=='zcode'||undefined});
    return new Promise((resolve,reject)=>{
      // AGY runs on a dedicated worker with a 2s user-facing budget. Leave
      // time for its SQLite fallback if the helper stalls on cold start.
      // The picker has its own response budget. Give a cold PATH reader
      // time to finish before falling back to a burst of where.exe probes.
      // Host discovery has no synchronous fallback. Allow a cold reader to
      // start while the sidebar keeps its own 120 ms live-status deadline.
      const hostProbe=lane==='agyHost';
      const history=op==='history'?input as {kind?:string;file?:string}:undefined;
      // usage_meta and codex_goals read their databases on dedicated lanes
      // with a 3s budget: usage_meta's Rust read waits up to 1.5s for SQLite
      // busy_timeout; codex_goals' Rust busy wait is only 50ms but the 200ms
      // hot-lane budget loses to startup event-loop stalls and queueing
      // behind prior goal reads. Neither inherits a hot lane's 200ms.
      const timeout=op==='usage_meta'||op==='codex_goals'?3000:op==='external_usage_scan'?30000:op==='external_usage_summary'||op==='external_usage_speed'||op==='research_and_opencode_activity'?15000:op==='codex_analytics_summary'?20000:op==='agy_turn_result'?(ready?1500:3000):hostProbe&&!ready?1500:op==='agy_status'?100:op==='agy_desktop_summary'?1500:
        history?.kind==='archive_events'||((history?.kind==='lines'||history?.kind==='image')&&history.file?.endsWith('.jsonl.zst'))?15000:
        lane==='metrics'&&(op==='usage'||op==='quota_trend')?3000:
        lane==='metrics'?(ready?200:1500):op==='dsh_inventory'&&!savingSummaries?200:op==='deepseek_session'||op==='stored_history'?25000:(lane==='huddle'||lane==='collaboration'||lane==='control'||lane==='ledger')?(ready?200:3000):op==='agy_windows'?800:op==='agy_session_tokens'?1500:op==='cli_paths'?3000:10000;
      const deadline=performance.now()+timeout;
      pending.set(id,{op,resolve,reject,beforeSend,group,onChunk,line,deadline,timer:setTimeout(()=>{
        const request=pending.get(id);
        if(!request)return;
        const sentAt=request.sentAt;
        request.settled=true;countTimeout(op,sentAt===undefined);
        if(sentAt!==undefined&&!ready)rustCount(op,'timeout_before_ready');
        if(sentAt===undefined){
          pending.delete(id);request.resolve(op==='workspace_diff'?{error:'git_timeout'}:undefined);return;
        }
        // Respect the caller's original budget, but charge only execution
        // time to the lane watchdog. A late reply still drains the pipe.
        const grace=timeout<=200?2800:timeout-(performance.now()-sentAt);
        // Never fan a timed-out native diff back out to five Node Git processes.
        if(op==='workspace_diff'){
          request.settled=true;request.resolve({error:'git_timeout'});
          if(grace<=0)return close(true,'timeout');
          request.timer=setTimeout(()=>close(true,'timeout'),grace);return;
        }
        if(grace<=0||savingSummaries||mode)return close(true,'timeout');
        request.rowParts=undefined;request.settled=true;request.resolve(undefined);
        request.timer=setTimeout(()=>close(true,'timeout'),grace);
      },timeout)});
      if(pending.size===1){
        if(op==='terminal'&&group&&!beforeSend)queueMicrotask(sendNext);
        else sendNext();
      }
    });
  };
  read.canScreen=()=>!closed&&(pending.size===0||(pending.size===1&&pending.values().next().value?.op==='usage'));
  read.idleReady=()=>ready&&!closed&&!pending.size;
  return read;
}

// Mutations use ordered writer channels. A missing reply must
// never resubmit a possibly committed mutation on another pipe.
export async function rustSubmit(input:unknown,beforeSend:()=>void,group?:string){
  if(Date.now()<(retryAfter.admission??0)){rustCount('submit','unavailable');return;}
  const worker=readers.admission??=openWorker('admission');
  return await worker('submit',input,undefined,beforeSend,group) as {
    status:'committed'|'duplicate'|'conflict'|'full'|'workflow'|'timeout'|'failed'|'changed'|'retired'|'busy';
    queued?:string[];conflicts?:string[];handoffs?:Record<string,string>;withdrawals?:import('./crossHarnessTasks.js').RoundNoticeFields[];
  }|undefined;
}

// Large terminal results must not sit ahead of new dispatches.
export async function rustTerminal(input:{file:string;[key:string]:unknown}){
  if(Date.now()<(retryAfter.terminal??0)){rustCount('terminal','unavailable');return;}
  const worker=readers.terminal??=openWorker('terminal');
  return await worker('terminal',input,undefined,undefined,input.file) as
    {status:'committed';route?:'none'|'barrier'|'callback';version:string;id:string;latest:boolean;released:boolean;consumed:boolean;coalesced:boolean;persisted:boolean;changed:boolean;previousId?:string|null;withdrawals?:import('./crossHarnessTasks.js').RoundNoticeFields[]|null}
    |{status:'changed'|'failed'}|undefined;
}

export async function rustBarrier(file:string,batchId:string,action:string,args:Record<string,unknown>){
  if(Date.now()<(retryAfter.terminal??0)){rustCount('terminal','unavailable');return;}
  const worker=readers.terminal??=openWorker('terminal');
  return worker('terminal',{kind:'barrier',file,batchId,action,...args},undefined,undefined,file);
}

export async function rustProgress(file:string,parentId:string,args:Record<string,unknown>){
  if(Date.now()<(retryAfter.progress??0)){rustCount('terminal','unavailable');return;}
  const worker=readers.progress??=openWorker('progress');
  const nowMs=Date.now();
  return worker('terminal',{kind:'progress',file,parentId,nowMs,now:new Date(nowMs).toISOString(),...args},undefined,undefined,file);
}

export async function rustRecovery(file:string,args:Record<string,unknown>){
  if(Date.now()<(retryAfter.terminal??0)){rustCount('terminal','unavailable');return;}
  const worker=readers.terminal??=openWorker('terminal');
  return worker('terminal',{kind:'recovery',file,...args},undefined,undefined,file);
}

export async function rustTerminalNotice(file:string,roundId:string,version:string,notice:'pending'|'claim'|'sent'|'failed'|'release',token?:string,error?:string){
  if(Date.now()<(retryAfter.terminal??0)){rustCount('terminal','unavailable');return;}
  const worker=readers.terminal??=openWorker('terminal');
  const nowMs=Date.now();
  const reply=await worker('terminal',{kind:'terminal',file,roundId,version,notice,token,error,now:new Date(nowMs).toISOString(),
    ...(notice==='claim'?{nowMs,untilMs:nowMs+30_000}:{})},undefined,undefined,`notice:${file}`) as
    {status:'written'|'superseded'|'busy'|'failed';lastModelAt?:string|null}|undefined;
  return reply;
}

export async function rustBatchPlan<T>(input:unknown){
  if(Date.now()<(retryAfter.admission??0)){rustCount('admission','unavailable');return;}
  const worker=readers.admission??=openWorker('admission');
  return await worker('admission',input) as {members?:T[];error?:string}|undefined;
}

export async function rustAdmission(input:unknown){
  if(Date.now()<(retryAfter.admission??0)){rustCount('admission','unavailable');return 'failed';}
  const worker=readers.admission??=openWorker('admission');
  const reply=await worker('admission',input) as {status:'admitted'|'cooldown'|'blocked'|'stale'|'cancelled'|'failed'}|undefined;
  return reply?.status;
}

export async function rustDeviceWrite<T>(input:unknown):Promise<T|undefined>{
  if(Date.now()<(retryAfter.devices??0)){rustCount('device_write','unavailable');return;}
  const worker=readers.devices??=openWorker('devices');
  return await worker('device_write',input) as T|undefined;
}

export async function rustFollowup(input:unknown){
  if(Date.now()<(retryAfter.followups??0)){rustCount('followup','unavailable');return;}
  const worker=readers.followups??=openWorker('followups');
  return await worker('followup',input) as {status:'ok'|'failed';results?:{status:'ok'|'failed'|'conflict';row?:Record<string,unknown>|null}[]}|undefined;
}

export async function rustUploadWrite<T>(input:unknown){
  if(Date.now()<(retryAfter.uploadWrite??0)){rustCount('upload_write','unavailable');return;}
  const worker=readers.uploadWrite??=openWorker('uploadWrite');
  return await worker('upload_write',input) as {status:'ok';result:T}|{status:'failed'}|undefined;
}

export type ZcodeImageUploadItem={id:string;sourcePath?:string;artifactName?:string;filePath?:string};
export type ZcodeImageUploadInput={action:'zcode_images';file:string;zcodeHome:string;sessionId:string;items:ZcodeImageUploadItem[]};
export type ZcodeImageUploadResult={items:boolean[]};
export async function rustZcodeImageUpload(input:ZcodeImageUploadInput){
  return await rustUploadWrite<ZcodeImageUploadResult>(input);
}

export async function rustReceiptStore<T>(input:unknown):Promise<T|undefined>{
  if(Date.now()<(retryAfter.receipts??0)){rustCount('receipt_store','unavailable');return;}
  const worker=readers.receipts??=openWorker('receipts');
  return await worker('receipt_store',input) as T|undefined;
}

export async function rustSidebarWrite(input:unknown){
  if(Date.now()<(retryAfter.sidebarWrite??0)){rustCount('sidebar_write','unavailable');return;}
  const worker=readers.sidebarWrite??=openWorker('sidebarWrite');
  return await worker('sidebar_write',input) as {status:'ok'|'failed';pins?:string[];results?:unknown[];claimed?:boolean;roundsUsed?:number|null}|undefined;
}

// Batch usage-relation writes share the sidebar write channel (same state
// database, on-demand pipe) instead of a new resident worker.
export async function rustUsageRelations(input:unknown){
  if(Date.now()<(retryAfter.sidebarWrite??0)){rustCount('usage_relations','unavailable');return;}
  const worker=readers.sidebarWrite??=openWorker('sidebarWrite');
  return await worker('usage_relations',input) as {status:'ok'|'busy'|'failed';changed?:number}|undefined;
}

// Notification batches share the same sidebar write channel as relations.
export async function rustUsageNotifications(input:unknown,beforeSend?:()=>void){
  if(Date.now()<(retryAfter.sidebarWrite??0)){rustCount('usage_notifications','unavailable');return;}
  const worker=readers.sidebarWrite??=openWorker('sidebarWrite');
  return await worker('usage_notifications',input,undefined,beforeSend) as {
    status:'ok'|'busy'|'failed'|'constraint';
    ancestors?:Record<string,string[]>;
    failed?:number;
    sync?:{changed:number;committedRevision:number|null;parentsComplete:boolean};
  }|undefined;
}

// The sidebar-write lane backs off for 1s after its channel dies; a
// caller reconciling a lost acknowledgement may wait out that deadline
// and send its separate reconcile write once, never replaying the
// original frame inside the backoff window.
export function sidebarWriteRetryAfter(){
  return retryAfter.sidebarWrite??0;
}

// Yesterday snapshot cache shares the same sidebar write channel. The
// action is injected here so callers cannot misroute into sidebar_write.
export async function rustYesterdaySnapshot(input:unknown){
  if(Date.now()<(retryAfter.sidebarWrite??0)){rustCount('yesterday_snapshot','unavailable');return;}
  const worker=readers.sidebarWrite??=openWorker('sidebarWrite');
  return await worker('yesterday_snapshot',{...(input as Record<string,unknown>),action:'yesterdaySnapshot'}) as {status:'ok'|'failed';body?:string|null;nextCheckAt?:number|null;claimed?:boolean}|undefined;
}

export async function rustRead<T>(op:ReadOp,input:unknown,onChunk?:ChunkSink):Promise<T|undefined>{
  // A quota decision, family refresh or model picker must never queue behind a transcript scan.
  const desktopLookup=(op==='desktop_threads'&&!(input as {pathsOnly?:boolean}).pathsOnly)||op==='desktop_pinned'||op==='desktop_sections'||(op==='desktop_archived'&&typeof (input as {threadId?:string}).threadId==='string');
  // Never put an admission read behind a large result page. An idle,
  // warmed list reader can accept it immediately without another process.
  const scope=op==='task_index'?(input as {scope?:string}).scope:undefined;
  const priority=op==='task_promotion'||scope==='active'||scope==='dispatch'||scope==='batch_dispatch'||scope==='batch_preview'||scope==='stop'||scope==='descendants'||scope==='pending_stops';
  // Keep inventory and its summary cache ordered, independent of transcript reads.
  const inventory=op==='dsh_inventory'||(op==='deepseek_session'&&(input as {action?:string}).action==='cache_load');
  const lane=op==='task_grants_read'?'grants':op==='zcode_sqlite'?'zcodeSqlite':op==='channels_store'?'channels':op==='retention_inventory'?'retention':inventory?'dshInventory':op==='agy_turn_result'?'agyTurn':priority?(readers.taskList?.canScreen()?'taskList':'promotion'):op==='dispatch_metrics'||op==='task_batch'||op==='task_pool'||op==='task_meta'||op==='task_index'||op==='task_notices'||op==='task_listing'?'taskList':op==='upload_list'?'uploadList':op==='agent_meta_batch'||op==='sidebar_meta'||op==='sidebar_state'?'sidebar':op==='thread_summary'||op==='terminal_history'||op==='event_details'||(op==='state_archives'&&(input as {threadId?:string}).threadId!==undefined)?'events':op==='desktop_sidebar'||op==='desktop_usage_relations'?'desktop':op==='cli_paths'?'cliPaths':
    // Artifact snapshots must not consume the deadline for live peer messages.
    op==='collaboration_read'?'collaboration':op==='huddle_conversations'?'conversations':
    // A batch summary or DAG read can outlast the 200ms Huddle budget; it must
    // not head-of-line block bus reads queued on the same FIFO.
    op==='huddle_batches'?'huddleBatches':op==='workflow_dag_read'?'workflowDag':
    op==='huddle_bus'||op==='huddle_delivery'?'huddle':
    // A slow Git child must not hold up history pages or the control worker.
    op==='workspace_diff'?'workspaceDiff':
    op==='project_roots'?(readers.history?.idleReady()?'history':'desktop'):
    // Pi has no local reader. Choose a pipe before submitting the scan so
    // a history cooldown cannot turn a valid session into a failed read.
    (op==='pi_branch_entries'||op==='pi_session_read')&&Date.now()<(retryAfter.history??0)?'workspaceDiff':
    // Reuse an idle workspace reader if a transcript is already in flight.
    (op==='workspace_directory'||op==='pi_branch_entries'||op==='pi_session_read')&&!readers.history?.idleReady()&&readers.workspaceDiff?.idleReady()?'workspaceDiff':
    op==='desktop_unread'?'desktop':
    op==='agy_models'&&isMainThread?'agyModels':
    // Discovery can take longer than a sidebar refresh. Keep independent FIFOs in the same process.
    op==='agy_status'?((input as {kind?:string}).kind==='host'?'agyHost':'agyStatus'):
    op==='pi_tokens'||op==='pi_usage_total'?'piTokens':op==='zcode_tokens'?'zcodeTokens':
    op==='codex_automations'?'desktop':
    op==='quota_trend'||op==='speed'||op==='mobile_statistics'?'metrics':
    op==='external_usage_summary'?'usageSummary':
    op==='external_usage_scan'?'usageScan':
    op==='external_usage_speed'?'usageSpeed':
    op==='research_and_opencode_activity'?((input as {mode?:string}).mode==='research'?'usageScan':'usageSummary'):
    op==='codex_analytics_summary'?'codexAnalytics':
    // Goal reads must not spend their entire deadline waiting for usage or scheduler replies.
    op==='runtime_revision'?'revision':
    op==='codex_goals'?'goals':
    // A tiny usage metadata read must not queue behind a locked family reread.
    op==='usage_meta'?'usageMeta':
    // A locked usage database can outlast the entire desktop and scheduler budget.
    op==='ledger_family'?'ledger':
    desktopLookup||op==='scheduler'||op==='sidebar_family'?'control':'history';
  if(Date.now()<(retryAfter[lane]??0)){rustCount(op,'unavailable');return;}
  const reader=readers[lane]??=openWorker(lane);
  if(op==='task_batch'){
    const members:unknown[]=[],receipt:unknown[]=[],queue:unknown[]=[];
    const header=await reader(op,input,chunk=>{
      for(const [kind,row] of chunk as [string,unknown][]){
        if(kind==='member')members.push(row);
        else if(kind==='queue')queue.push(row);
        else if(kind==='receipt')receipt.push(row);
        else throw Error('未知批次数据');
      }
    }) as {pool?:{queue:unknown[]};receipt?:{members:unknown[]};members:unknown[]}|undefined;
    if(!header)return;
    if(header.pool)header.pool.queue=queue;
    if(header.receipt)header.receipt.members=receipt;
    header.members=members;
    return header as T;
  }
  if(op==='pi_branch_entries'||op==='project_roots'||op==='workspace_directory'||op==='workspace_diff'||op==='agy_desktop_steps'||
    lane==='promotion'||lane==='taskList'||op==='active_followups'||op==='upload_list'||lane==='sidebar'||op==='state_archives'||op==='event_details'||op==='terminal_history'||op==='event_search'||op==='desktop_sidebar'||op==='desktop_archived'||op==='retention_inventory'||op==='codex_goals'||op==='deepseek_session'||op==='stored_history'||op==='claude_desktop_events'){
    const rows:unknown[]=[];
    const result=await reader(op,input,chunk=>{for(const row of chunk)rows.push(row);});
    if(result&&op==='task_promotion'){
      (result as {candidates:unknown[]}).candidates=rows;
      return result as T;
    }
    if(result&&op==='task_pool'){
      (result as {queue:unknown[]}).queue=rows;
      return result as T;
    }
    if(!result||!rows.length)return result as T|undefined;
    if(op==='workspace_diff'||op==='agy_desktop_steps'){
      // Only publish complete batches. A failed last frame leaves no usable page.
      const page=result as Record<string,unknown>;
      const key=op==='agy_desktop_steps'
        ?(Array.isArray(page.events)?'events':'steps')
        :Array.isArray(page.files)?'files':Array.isArray(page.items)?'items':'hunks';
      if(!Array.isArray(page[key]))return;
      page[key]=rows;
      return result as T;
    }
    if(op==='codex_goals'||op==='deepseek_session'){
      (result as Record<string,unknown>)[op==='codex_goals'?'goals':'events']=rows;
      return result as T;
    }
    if(lane==='sidebar'||op==='task_meta'||op==='stored_history'){
      (result as {rows:unknown[]}).rows=rows;
      return result as T;
    }
    if(op==='desktop_sidebar'){
      const snapshot=result as {threads:unknown[]};
      snapshot.threads=rows;
      return snapshot as T;
    }
    return rows as T;
  }
  return await reader(op,input,onChunk) as T|undefined;
}

// Start the writer while the queued work is still waiting for a slot.
// No database handle or write transaction is held while the pipe is idle.
export function warmAdmission(){
  if(Date.now()>=(retryAfter.admission??0))readers.admission??=openWorker('admission');
}

export function warmStatisticsReader(){
  if(readers.metrics||Date.now()<(retryAfter.metrics??0))return;
  // Defer the statistics warmup until source requests have left.
  setImmediate(()=>{
    if(readers.metrics||Date.now()<(retryAfter.metrics??0))return;
    const reader=readers.metrics=openWorker('metrics');
    void reader('usage',{files:[]}).catch(()=>{});
  });
}

export async function warmTaskReader(){
  if(Date.now()>=(retryAfter.progress??0))readers.progress??=openWorker('progress');
  if(Date.now()<(retryAfter.taskList??0)){rustCount('usage','unavailable');return;}
  const worker=readers.taskList??=openWorker('taskList');
  await worker('usage',{files:[]});
}

export async function warmRustReader(){
  keepWarm=true;
  const history=rustRead('usage',{files:[]});
  if(isMainThread&&Date.now()>=(retryAfter.control??0)){
    const control=readers.control??=openWorker('control');
    const desktop=readers.desktop??=openWorker('desktop');
    const events=Date.now()>=(retryAfter.events??0)?(readers.events??=openWorker('events')):undefined;
    // The ledger channel is opened here but deliberately not warmed with a
    // throwaway read: the lane is one FIFO, and a real ledger_family arriving
    // behind that read spent its 3000ms cold budget waiting instead of reading.
    if(Date.now()>=(retryAfter.ledger??0))readers.ledger??=openWorker('ledger');
    const usageMeta=Date.now()>=(retryAfter.usageMeta??0)?(readers.usageMeta??=openWorker('usageMeta')):undefined;
    await Promise.all([history,usageMeta?.('usage',{files:[]}),control('usage',{files:[]}),desktop('usage',{files:[]}),events?.('usage',{files:[]})]);
  }else await history;
}
