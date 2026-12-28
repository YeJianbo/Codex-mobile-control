import {rustCount} from './rustTransport.js';
import {HuddleMailWriter} from './huddleSubagents.js';
import {threadAgent} from './agentProtocol.js';
import {rustRead,rustDeviceWrite,rustSidebarWrite,rustUploadWrite,rustFollowup} from './rustRead.js';
import {rustReadSync,rustWriteSync} from './rustSync.js';
import {gatewayThreadRowBase} from './harnessReader.js';
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { nanoid } from "nanoid";
import type { Device, GatewayEvent, PairingSession, PendingApproval, PersistentState, TerminalCommandHistory, TerminalCommandOutputPage, ThreadRecord } from "../types.js";
import { appHome } from "./paths.js";
import {CodexLiveHistory,isCodexLiveThread} from './codexLiveHistory.js';
import type {HostEventCursor} from './agentHostProtocol.js';
import {RustEventWriter,EVENT_FRAME_BYTES,encodeEventRow,eventFrameBytes,type EncodedEventRow,type EventWriteRow} from './rustEventWriter.js';
import {ParsedEventHistory} from './parsedEventHistory.js';
import {SessionTokenLedger} from './sessionTokenLedger.js';
import {metadataWorkerCall} from './historyWorkers.js';
import {runSqliteWrite,runSqliteWriteSync,yieldToEventLoop} from './sqliteWriteRetry.js';
import {readStoredThreadEvents,type StoredOutputEvent} from './storedThreadHistory.js';
import {storedOutputMessage} from './threadOutputFiles.js';
import {deferMobileActivityDetails,deferLiveActivityDetails,isVisibleMobileThreadEvent} from './mobileActivityDetails.js';
import {confirmedToolChanges} from './fileChanges.js';
import {filterUncoveredRecentEvents} from './historyEventFold.js';

// Spread copies retain the revision. JSON clients and host commands never see it.
const queueRevision=Symbol('queueRevision');
type QueueRow={id:string;threadId:string;[queueRevision]?:string};
function decodeQueueRow(row:Record<string,unknown>){
  if(typeof row._queueRev==='string'){
    Object.assign(row,{[queueRevision]:row._queueRev});
    delete row._queueRev;
  }
  return row;
}
const sqlitePath = () => path.join(appHome(), "state.sqlite");
const legacyJsonPath = () => path.join(appHome(), "state.json");
const maxEvents = 1000;
type EventWrite={event:GatewayEvent;cursor?:HostEventCursor;historyOnly?:boolean};
type PendingEventWrite=EventWrite&{resolve:()=>void;reject:(error:unknown)=>void};
type EventWriteEntry={entry:PendingEventWrite;index:number;row:EventWriteRow;payloadBytes:number};
type SerializedEventWrite=EventWriteEntry&{encoded:EncodedEventRow|undefined};
const LARGE_EVENT_PAYLOAD_BYTES=1024*1024;
type EventBatchOutcome={kind:'ok'}|{kind:'error';error:unknown;halt?:boolean};
function hostCursors(batch:EventWrite[]){
  let latest:Map<string,HostEventCursor>|undefined;
  for(const {cursor} of batch){
    if(!cursor)continue;
    latest??=new Map();
    const previous=latest.get(cursor.scope);
    if(!previous||previous.hostId!==cursor.hostId||previous.seq<cursor.seq)latest.set(cursor.scope,cursor);
  }
  return latest&&[...latest.values()];
}

type DeviceRow = {
  id: string;
  name: string;
  first_seen_at: string;
  last_seen_at: string;
  token_hash: string | null;
  revoked_at: string | null;
  user_agent: string | null;
};
type ThreadRow = {
  id: string;
  project_path: string | null;
  title: string;
  status: ThreadRecord["status"];
  created_at: string;
  updated_at: string;
  source?: ThreadRecord["source"] | null;
  subagent_payload?: string | null;
};
const threadProjectionSql = `SELECT t.*, ts.source, ta.payload AS subagent_payload FROM threads t
  LEFT JOIN thread_sources ts ON ts.thread_id=t.id
  LEFT JOIN thread_subagents ta ON ta.thread_id=t.id`;
type ApprovalRow = {
  id: string;
  rpc_id: string;
  method: string;
  thread_id: string;
  turn_id: string | null;
  item_id: string | null;
  approval_id: string | null;
  approval_type: PendingApproval["approvalType"];
  title: string;
  detail: string | null;
  status: PendingApproval["status"];
  created_at: string;
  resolved_at: string | null;
};

/** Small-field sidebar projection of an agent_sessions payload. */
export interface SidebarAgentMetaProjection {
  session?:string;
  transport?:string;
  actualModel?:string;
  model?:string;
  effort?:string;
  tokens?:{total?:number};
}

type ThreadMark=
  | {action:'read';id:string;completedAt:number;nativeAt:number}
  | {action:'unread'|'nativeComplete';id:string;completedAt:number}
  | {action:'desktopSeen';entries:readonly [string,number][]};
type ThreadMarkReply={status:'ok'|'failed';applied?:boolean;readThrough?:number;completedAt?:number;advanced?:boolean};
type SidebarReadState={
  completions:Map<string,{completedAt:number;unreadSeen:boolean}>;
  manual:Map<string,number>;
  readThrough:Map<string,number>;
};
type ProjectionCache<T>={current?:{key:number;values:Map<string,T>;missing:Set<string>}};
type SidebarRow={
  task_meta:[string,{actualModel?:string;tokens?:Record<string,number|null>;zcodeSchedule?:unknown}];
  sidebar_state:[string,number|null,boolean,number|null,number|null];
  sidebar_meta:[string,SidebarAgentMetaProjection];
};
type SidebarRows<K extends keyof SidebarRow>={revision:number;rows:SidebarRow[K][]};

export class StateStore {
  constructor(private readonly streamWriter?:RustEventWriter,private readonly seedCodexHistory=true){}
  static forGateway(){return new StateStore(new RustEventWriter());}
  static forAgentHost(){return new StateStore(undefined,false);}
  sessionUsage:SessionTokenLedger|null=null;
  private readonly transientThreads=new Map<string,{thread:ThreadRecord;events:GatewayEvent[]}>();
  private readonly closedTransientThreads=new Set<string>();
  private sideParents=new Map<string,string>();
  private activeSides=new Map<string,string>();
  // Sidebar refreshes read this list several times per request; every writer
  // goes through the methods below, so a revision counter keeps it correct.
  private threadsSnapshot:ThreadRecord[]|null=null;
  // O(1) point lookup over the persistent threads above. Every mutation of
  // state.threads goes through the sync update points below (load,
  // refreshThreadProjection, upsertThread, delete/forget, findStoredThread
  // pruning), each of which keeps this index in step; in-place
  // Object.assign updates keep the same object and id, so they need none.
  private readonly threadsById=new Map<string,ThreadRecord>();
  private readonly runningIds=new Set<string>();
  private indexThread(thread:ThreadRecord){
    this.threadsById.set(thread.id,thread);
    if(thread.status==='running')this.runningIds.add(thread.id);
    else this.runningIds.delete(thread.id);
  }
  // Sidebar status refresh asks for each thread's recent events. Filtering the
  // whole ring per thread made a 1,500-thread list rescan the same array 1,500
  // times every status tick. The index is built once and then maintained
  // incrementally: appended events join their thread's list, a ring trim or an
  // explicit delete removes just those entries. Rebuilding it per committed
  // batch re-scanned 1,000 events after every write.
  private recentEventsByThread?:Map<string,GatewayEvent[]>;
  private recentEventsDirty=false;
  // Failed or unconfirmed writes keep later sequence numbers for the same
  // host away from a newer commit until the failed sequence commits.
  private hostCursorGaps=new Map<string,{hostId:string;seq:number}>();
  private rebuildThreadIndex():void{
    this.threadsById.clear();this.runningIds.clear();
    for(const thread of this.state.threads)if(!this.threadsById.has(thread.id))this.indexThread(thread);
  }
  // Every bearer-token check during a handshake, and every certificate lookup
  // on a WebSocket upgrade, used to walk the whole device list and (for the
  // certificate) run a synchronous SQLite prepare+get on the main thread. Both
  // become map reads; the writers below are the only mutators of the list.
  private credentialRevision=0;
  get deviceCredentialRevision(){return this.credentialRevision;}
  deviceCredentials(){
    const entries:{hash:string;id:string}[]=[];
    for(const hash of this.devicesByTokenHash.keys()){
      const device=this.deviceByTokenHash(hash);
      if(device)entries.push({hash,id:device.id});
    }
    return entries;
  }
  private readonly devicesByTokenHash=new Map<string,Device[]>();
  private deviceCertificates=new Map<string,string>();
  private rebuildDeviceIndex():void{
    this.credentialRevision++;
    this.devicesByTokenHash.clear();
    for(const device of this.state.devices)this.indexDevice(device);
  }
  private indexDevice(device:Device):void{
    this.credentialRevision++;
    if(!device.tokenHash)return;
    const group=this.devicesByTokenHash.get(device.tokenHash);
    if(group){if(!group.includes(device))group.push(device);}
    else this.devicesByTokenHash.set(device.tokenHash,[device]);
  }
  private unindexDevice(device:Device):void{
    this.credentialRevision++;
    if(!device.tokenHash)return;
    const group=this.devicesByTokenHash.get(device.tokenHash);
    if(!group)return;
    const index=group.indexOf(device);
    if(index>=0)group.splice(index,1);
    if(!group.length)this.devicesByTokenHash.delete(device.tokenHash);
  }
  private deviceByTokenHash(tokenHash:string):Device|undefined{
    const group=this.devicesByTokenHash.get(tokenHash);
    return group?.find(device=>!device.revokedAt);
  }
  isEphemeral(threadId:string){return this.transientThreads.has(threadId)||this.closedTransientThreads.has(threadId);}
  dropEphemeral(threadId:string){
    this.transientThreads.delete(threadId);this.closedTransientThreads.add(threadId);this.threadsSnapshot=null;
    if(this.closedTransientThreads.size>128)this.closedTransientThreads.delete(this.closedTransientThreads.values().next().value!);
  }
  private state: PersistentState = emptyState();
  private db: DatabaseSync | null = null;
  private hiddenThreads = new Set<string>();
  private threadPins=new Map<string,number>();
  private codexLiveHistory:CodexLiveHistory|null=null;
  private parsedHistory:ParsedEventHistory|null=null;
  private eventSql:{cursor:StatementSync;insert:StatementSync;trim:StatementSync;archiveAgent:StatementSync}|null=null;
  private threadSql:StatementSync|null=null;
  private threadSaveTails=new Map<string,Promise<void>>();
  private threadSaveBatch?:{commands:unknown[];response:Promise<unknown[]|undefined>};
  private threadSaveDrain:Promise<void>=Promise.resolve();
  private completionSql:StatementSync|null=null;
  private agentMetaSql:{read:StatementSync;write:StatementSync;revision:StatementSync}|null=null;
  // A repeated identical agent_sessions payload cannot change any reader of
  // that row, so the write is skipped instead of taking the write lock again.
  private readonly agentMetaPayloads=new Map<string,string>();
  private approvalTail?:Promise<void>;
  private pendingEvents:PendingEventWrite[]=[];
  private eventWriteBarrier:Promise<void>|null=null;
  private eventBarrierTail:Promise<void>|null=null;
  private eventDeferred?:PendingEventWrite[];
  private readonly threadWrites=new Map<string,Promise<void>>();
  private lastEventWrite?:Promise<void>;
  private eventFlushTimer?:NodeJS.Timeout;
  private readStateClock?:StatementSync;
  private dataVersionSql?:StatementSync;
  private static readonly eventBatchSize=300;
  // One synchronous commit transaction may process at most this many pending
  // events before the flush yields to the event loop. A full 300-event commit
  // measured up to 17.8s on the main thread (stateStore.flushEvents slow-write
  // log), freezing steer and every poll behind it; chunking bounds each native
  // block while preserving order and per-chunk atomicity.
  private static readonly eventFlushChunkSize=25;
  // A 25-row native batch takes ~65ms to fill even at 384 events/s.
  // Bound sparse-stream latency too; a full chunk still flushes immediately.
  private static readonly eventBatchMs=20;
  // Trimming the ring on every batch ran a full `DELETE` plus index seek per
  // commit. At most eventTrimEvery extra rows can remain between trims.
  private static readonly eventTrimEvery=100;
  private durableEventInserts=0;
  // Turn boundaries, prompts, approvals and failures must be durable before
  // the next frame; every other thread event may wait for the batch window.
  private static readonly immediateFlushTypes=new Set<GatewayEvent['type']>(['user.message','approval.requested','approval.resolved','turn.completed','error']);
  private eventFlushPromise:Promise<void>|null=null;
  private shutdownPromise?:Promise<void>;
  private shutdownWriteError?:unknown;

  async load(): Promise<void> {
    this.shutdownPromise=undefined;this.shutdownWriteError=undefined;
    await fs.mkdir(appHome(), { recursive: true });
    this.threadsSnapshot=null;
    this.db = new DatabaseSync(sqlitePath());
    try{
      await this.initializeState();
    }catch(error){
      this.streamWriter?.close();
      this.db.close();
      this.db=null;
      this.dataVersionSql=undefined;
      throw error;
    }
  }

  private async initializeState():Promise<void>{
    const db=this.requireDb();
    // The assistant host and the gateway keep separate connections to this file.
    // Cap the native busy wait at 100ms: cross-process contention must surface
    // as SQLITE_BUSY to the async retry helpers, never as a multi-second
    // main-thread freeze (the previous 5000ms budget starved /health).
    db.exec("PRAGMA busy_timeout=100");
    // The default 8MB page cache thrashes against multi-GB history tables:
    // random index probes for agent_history inserts then go to disk on the
    // synchronous writer. 64MB keeps the hot B-tree levels resident.
    db.exec("PRAGMA cache_size=-65536");
    if(process.env.CODEX_MOBILE_CONTROL_AGENT_HOST==='1')db.exec("PRAGMA journal_mode=WAL");
    this.eventSql=null;
    this.threadSql=null;
    this.completionSql=null;this.durableEventInserts=0;
    this.agentMetaPayloads.clear();this.sidebarCache.current=undefined;this.taskMetaCache.current=undefined;
    await runSqliteWrite('stateStore.loadSchema',()=>{
    this.initSchema();
    // PRAGMA data_version also advances on every unrelated stream commit.
    // Track only session changes, including writes by an already-running host.
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_sessions (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_sessions_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO agent_sessions_revision VALUES(1,0);
      CREATE TRIGGER IF NOT EXISTS agent_sessions_insert_revision AFTER INSERT ON agent_sessions
        BEGIN UPDATE agent_sessions_revision SET revision=revision+1; END;
      CREATE TRIGGER IF NOT EXISTS agent_sessions_update_revision AFTER UPDATE ON agent_sessions
        BEGIN UPDATE agent_sessions_revision SET revision=revision+1; END;
      CREATE TRIGGER IF NOT EXISTS agent_sessions_delete_revision AFTER DELETE ON agent_sessions
        BEGIN UPDATE agent_sessions_revision SET revision=revision+1; END;
    `);
    this.agentMetaSql={read:db.prepare('SELECT payload FROM agent_sessions WHERE id=?'),
      revision:db.prepare('SELECT revision FROM agent_sessions_revision WHERE id=1'),
      write:db.prepare('INSERT INTO agent_sessions(id,payload) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')};
    this.sessionUsage=new SessionTokenLedger(db,this.agentMetaSql.revision,sqlitePath());
    this.parsedHistory=new ParsedEventHistory(db);
    this.codexLiveHistory=new CodexLiveHistory(db,this.parsedHistory);
    db.exec("CREATE TABLE IF NOT EXISTS thread_sources (thread_id TEXT PRIMARY KEY, source TEXT NOT NULL)");
    // Bounded native-subagent display metadata (parent/nickname/role/task),
    // side-table like thread_sources so existing threads tables stay put.
    db.exec("CREATE TABLE IF NOT EXISTS thread_subagents (thread_id TEXT PRIMARY KEY, payload TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS thread_read_receipts (thread_id TEXT PRIMARY KEY, completed_at_ms INTEGER NOT NULL)");
    db.exec('CREATE TABLE IF NOT EXISTS thread_completions (thread_id TEXT PRIMARY KEY,completed_at_ms INTEGER NOT NULL,desktop_unread_seen INTEGER NOT NULL DEFAULT 0)');
    db.exec('CREATE TABLE IF NOT EXISTS thread_pins (thread_id TEXT PRIMARY KEY,pinned_at INTEGER NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS child_retention (id INTEGER PRIMARY KEY CHECK(id=1),days INTEGER NOT NULL CHECK(days BETWEEN 1 AND 3650))');
    db.exec("CREATE TABLE IF NOT EXISTS archived_threads (id TEXT PRIMARY KEY,payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS unread_threads (id TEXT PRIMARY KEY,completed_at_ms INTEGER NOT NULL)");
    // Every writer, including an already-running AgentHost and cmc-write,
    // advances the clock in the same transaction as the read-state change.
    db.exec(`CREATE TABLE IF NOT EXISTS thread_read_revision(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO thread_read_revision VALUES(1,0);`);
    for(const table of ['thread_completions','unread_threads','thread_read_receipts']){
      for(const op of ['INSERT','UPDATE','DELETE']){
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_revision_${op} AFTER ${op} ON ${table}
          BEGIN UPDATE thread_read_revision SET revision=revision+1 WHERE id=1; END;`);
      }
    }
    this.readStateClock=db.prepare('SELECT revision FROM thread_read_revision WHERE id=1');
    this.readStatesCache=undefined;
    db.exec('CREATE TABLE IF NOT EXISTS side_chats (child_id TEXT PRIMARY KEY,parent_id TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1); CREATE UNIQUE INDEX IF NOT EXISTS side_chat_active_parent ON side_chats(parent_id) WHERE active=1');
    });
    this.streamWriter?.warm(db.location()!);
    const version=this.dataVersion();
    let snapshot=await this.loadSqliteState();
    let imported=false;
    if(!snapshot.hasPairings&&!hasState(snapshot.state)){
      const legacy=await this.loadLegacyJsonState();
      if(legacy&&hasState(legacy))imported=await this.importLegacyState(legacy);
      // The host may have committed first while the file was being read.
      if(legacy||version!==this.dataVersion())snapshot=await this.loadSqliteState();
    }
    this.hiddenThreads=snapshot.hidden;
    this.threadPins=snapshot.pins;
    this.sideParents=snapshot.parents;
    this.activeSides=snapshot.active;
    this.deviceCertificates=snapshot.certificates;
    this.state=snapshot.state;
    this.recentEventsByThread=undefined;
    this.recentEventsDirty=false;
    this.hostCursorGaps.clear();
    this.rebuildThreadIndex();
    this.rebuildDeviceIndex();
    if(snapshot.archived.length)await runSqliteWrite('stateStore.archivedUsage',()=>this.sessionUsage!.relateMany(snapshot.archived));
    if(this.state.events.length){
      const conversation=this.state.events.filter(isThreadConversationEvent);
      // Startup history backfill goes through the Rust write channel by
      // events.seq: TS keeps the per-thread agent/conversation checks and
      // sends only seqs; Rust re-reads each original payload in one
      // IMMEDIATE transaction and archives it under its original key. A
      // reader without seq-gap support is an incomplete snapshot, never a
      // fallback to scanning the events table from JS.
      const seqs=snapshot.historyGapSeqs;
      const requests:number[]=[];
      this.state.events.forEach((event,index)=>{
        if(!isThreadConversationEvent(event)||!('threadId' in event)||!event.threadId||threadAgent(event.threadId)==='codex')return;
        const seq=seqs?.get(index);
        if(seq===undefined){
          if(!seqs)throw Error('未能完整读取网关数据库，请检查 cmc-read 和 state.sqlite');
          return;
        }
        requests.push(seq);
      });
      if(requests.length){
        const restoreFailed=()=>Object.assign(new Error('历史补写未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
        const requested=new Set(requests);
        const result=await rustSidebarWrite({file:db.location(),action:'restoreAgentHistory',requests}).catch(()=>undefined) as {status?:unknown;restored?:unknown}|undefined;
        if(result?.status!=='ok'||!Array.isArray(result.restored))throw restoreFailed();
        const seen=new Set<number>();
        for(const row of result.restored){
          const seq=(row as {seq?:unknown})?.seq,threadId=(row as {threadId?:unknown})?.threadId;
          if(typeof seq!=='number'||!requested.has(seq)||seen.has(seq)||typeof threadId!=='string'||!threadId)throw restoreFailed();
          seen.add(seq);
          this.parsedHistory?.markDirty('agent_history',threadId);
        }
      }
      await this.seedCodexLiveHistory(imported?this.state.events.filter(event=>isThreadConversationEvent(event)||event.type==='turn.started'):conversation);
      if(imported)await this.trimLoadedEvents();
    }
  }

  private async seedCodexLiveHistory(events:GatewayEvent[]):Promise<void>{
    if(!this.seedCodexHistory)return;
    const candidateSet=new Set<string>(),typeSet=new Set<string>();
    for(const event of events){
      if(!('threadId' in event)||!event.threadId||!isCodexLiveThread(event.threadId))continue;
      candidateSet.add(event.threadId);typeSet.add(event.type);
    }
    if(!candidateSet.size)return;
    const file=this.requireDb().location()!;
    const writer=this.streamWriter??new RustEventWriter();
    try{
      for(const id of await writer.seedCodexWindows(file,[...candidateSet],[...typeSet]))this.parsedHistory?.invalidate('codex_live_events',id);
    }finally{
      if(writer!==this.streamWriter)writer.close();
    }
  }

  get devices(): Device[] {
    return this.state.devices.map(({ tokenHash, ...device }) => ({ ...device }));
  }

  private dataVersion():number {
    this.dataVersionSql??=this.requireDb().prepare('PRAGMA data_version');
    return (this.dataVersionSql.get() as {data_version:number}).data_version;
  }
  sidebarReadStateRevision():string {
    // A full page also depends on other processes' agent metadata and history.
    return this.readStateRevision()+':'+this.dataVersion();
  }
  private readStateRevision():number {
    return (this.readStateClock!.get() as {revision:number}).revision;
  }
  // One native transaction per burst. Keep caller order for read/unread races
  // and resolve each operation only after SQLite acknowledges the commit.
  private markBatch?:{commands:ThreadMark[];response:Promise<ThreadMarkReply[]>};
  private async writeMark(command:ThreadMark):Promise<ThreadMarkReply>{
    const db=this.requireDb();
    let batch=this.markBatch;
    if(!batch||batch.commands.length>=256){
      const commands:ThreadMark[]=[];
      const response=new Promise<void>(resolve=>setImmediate(resolve)).then(async()=>{
        if(this.markBatch?.commands===commands)this.markBatch=undefined;
        if(this.db!==db)throw Error('会话状态库已关闭');
        const result=await rustSidebarWrite({file:db.location(),action:'marks',commands});
        if(this.db!==db||result?.status!=='ok'||!Array.isArray(result.results)||result.results.length!==commands.length){
          throw Object.assign(new Error('会话标记写入未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
        }
        return result.results as ThreadMarkReply[];
      });
      batch=this.markBatch={commands,response};
    }
    const index=batch.commands.push(command)-1;
    const reply=(await batch.response)[index];
    if(reply?.status!=='ok')throw Object.assign(new Error('会话标记写入失败'),{statusCode:503});
    return reply;
  }

  async recordNativeCompletion(id:string,completedAt:number):Promise<boolean>{
    const {advanced}=await this.writeMark({action:'nativeComplete',id,completedAt});
    if(typeof advanced!=='boolean')throw Error('会话完成回执缺失');
    return advanced;
  }

  async markThreadReadAsync(id:string,completedAt:number,nativeAt=0){
    const {applied,readThrough}=await this.writeMark({action:'read',id,completedAt,nativeAt});
    if(typeof applied!=='boolean'||typeof readThrough!=='number')throw Error('已读回执缺失');
    return {applied,readThrough};
  }

  async markThreadUnreadAsync(id:string,completedAt:number):Promise<number>{
    const reply=await this.writeMark({action:'unread',id,completedAt});
    if(typeof reply.completedAt!=='number')throw Error('未读标记回执缺失');
    return reply.completedAt;
  }

  async markDesktopUnreadSeenBatch(entries:readonly [string,number][]):Promise<void>{
    if(entries.length)await this.writeMark({action:'desktopSeen',entries});
  }

  // Resource accounting includes hidden sessions, without the sidebar's pin/sort pass.
  runningThreadIds(){
    if(!this.transientThreads.size)return [...this.runningIds];
    const ids=new Set(this.runningIds);
    for(const {thread} of this.transientThreads.values())if(thread.status==='running')ids.add(thread.id);
    return [...ids];
  }
  get threads(): ThreadRecord[] {
    if(this.threadsSnapshot)return this.threadsSnapshot;
    const pins=this.threadPins;
    return this.threadsSnapshot=[...this.state.threads,...[...this.transientThreads.values()].map(value=>value.thread)].filter(thread => !this.hiddenThreads.has(thread.id)).map(thread=>pins.has(thread.id)?{...thread,pinnedIndex:pins.get(thread.id)}:thread).sort((a, b) => (b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : 0));
  }
  sideChat(parentId:string):string|undefined {
    return this.activeSides.get(parentId);
  }
  sideParent(childId:string):string|undefined {
    return this.sideParents.get(childId);
  }
  bindSideChat(parentId:string,childId:string):Promise<void> {
    return this.writeSidebar({action:'bindSide',parentId,childId});
  }
  closeSideChat(childId:string):Promise<void> {
    return this.writeSidebar({action:'closeSide',childId});
  }
  setThreadPinned(threadId:string,pinned:boolean):Promise<void>{
    return this.writeSidebar({action:'pin',id:threadId,pinned,pinnedAt:Date.now()});
  }

  async readActiveFollowups(includePendingOutcomes=false){
    const rows=await rustRead<Record<string, unknown>[]>('active_followups',{file:this.requireDb().location(),includePendingOutcomes});
    if(!rows)throw Error('读取发送队列失败');
    return rows.map(decodeQueueRow);
  }
  private followupBatch?:{commands:object[];response:ReturnType<typeof rustFollowup>};
  private async followup(command:object){
    const db=this.requireDb();
    let batch=this.followupBatch;
    if(!batch||batch.commands.length>=64){
      const commands:object[]=[];
      const response=new Promise<void>(resolve=>setImmediate(resolve)).then(()=>{
        if(this.followupBatch?.commands===commands)this.followupBatch=undefined;
        if(this.db!==db)throw Error('发送队列已关闭');
        return rustFollowup({file:db.location(),commands});
      });
      batch=this.followupBatch={commands,response};
    }
    const index=batch.commands.push(command)-1;
    const result=await batch.response;
    const reply=result?.results?.[index];
    if(reply?.status==='conflict')throw Object.assign(Error('排队消息已变化，请刷新后检查'),{statusCode:409,code:'QUEUE_CONFLICT'});
    if(this.db!==db||result?.status!=='ok'||result.results?.length!==batch.commands.length||reply?.status!=='ok')
      throw Object.assign(Error('排队消息操作未确认，请刷新后检查'),{statusCode:503});
    return reply.row?decodeQueueRow(reply.row):undefined;
  }
  readFollowup(id:string){return this.followup({action:'read',id});}
  confirmFollowupOutcome(row:QueueRow){
    return this.followup({action:'confirmOutcome',id:row.id,threadId:row.threadId,revision:row[queueRevision]});
  }
  private async writeQueueRows(rows:QueueRow[],insert:boolean,claim?:'auto'|'steer'){
    const revision=crypto.randomUUID();
    const prior=await this.followup({
      action:insert?'insert':claim?'claim':'update',id:rows[0].id,steer:claim==='steer',pid:claim?process.pid:undefined,
      expected:rows.map(row=>row[queueRevision]??null),
      rows:rows.map(row=>({...row,_queueRev:revision})),
    });
    if(!prior)for(const row of rows)row[queueRevision]=revision;
    return prior;
  }
  writeFollowup(id:string,row:QueueRow,insert=false,claim?:'auto'|'steer'){
    if(id!==row.id)throw Error('消息编号冲突');
    return this.writeQueueRows([row],insert,claim);
  }
  async writeFollowupOrder(rows:QueueRow[],claim?:'auto'|'steer'){
    if(rows.length)await this.writeQueueRows(rows,false,claim);
  }
  async removeFollowup(id:string,threadId:string,row:object){
    await this.followup({action:'remove',id,threadId,expected:(row as QueueRow)[queueRevision]??null});
  }
  async listUploads(){
    type Item={kind:'image'|'file';id:string;name:string;size:number;protectedReason:string;createdAt:string};
    type Summary={summary:true;totalBytes:number};
    const result=await rustRead<(Item|Summary)[]>('upload_list',{
      file:this.requireDb().location(),format:2,eventWindow:this.state.events.length
    }).catch(()=>undefined);
    // format:2 terminates with the total from the same scan as the items.
    const summary=Array.isArray(result)?result.pop():undefined;
    if(!summary||typeof summary!=='object'||!('summary' in summary)||summary.summary!==true||!Number.isSafeInteger(summary.totalBytes)||summary.totalBytes<0)
      throw Object.assign(new Error('读取附件目录失败'),{statusCode:503});
    return {items:result as Item[],totalBytes:summary.totalBytes};
  }
  private async writeUpload<T>(command:object){
    const reply=await rustUploadWrite<T>({...command,file:this.requireDb().location()});
    if(reply?.status!=='ok')throw Error('附件操作未确认，请刷新后检查');
    return reply.result;
  }
  setUploadDrafts(owner:string,items:{kind:'image'|'file';id:string}[]){
    return this.writeUpload<void>({action:'draft',owner,items});
  }
  addUploadDraft(owner:string,item:{kind:'image'|'file';id:string}){
    return this.writeUpload<void>({action:'draft',owner,item});
  }
  cleanupUploads(items:{kind:'image'|'file';id:string}[]){
    return this.writeUpload<{deletedCount:number;deletedBytes:number;skipped:{id:string;reason:string}[];failed:{id:string;reason:string}[]}>({action:'cleanup',items});
  }
  readAgentMeta(id:string):any {
    const row=this.agentMetaSql!.read.get(id) as {payload:string}|undefined;
    return row?JSON.parse(row.payload):undefined;
  }
  async readUsageMeta(id:string):Promise<any> {
    const result=await rustRead<Record<string,unknown>|null>('usage_meta',{file:sqlitePath(),id});
    if(result===undefined)throw Error('读取会话用量元数据失败');
    return result;
  }
  async readAgentMetaBatch(ids:readonly string[]):Promise<Map<string,any>> {
    const out=new Map<string,any>();
    const unique=[...new Set(ids)].filter(Boolean);
    if(!unique.length)return out;
    const file=this.requireDb().location();
    const result=await rustRead<{rows?:[string,any][]}>('agent_meta_batch',{file,ids:unique});
    if(!result||!Array.isArray(result.rows))throw Object.assign(new Error('读取会话元数据失败'),{statusCode:503});
    for(const [id,payload] of result.rows)out.set(id,payload);
    return out;
  }
  // Missing rows and rows with no projected fields are distinct. Cache both per revision.
  private readonly sidebarCache:ProjectionCache<SidebarAgentMetaProjection>={};
  private readonly taskMetaCache:ProjectionCache<SidebarRow['task_meta'][1]>={};
  private readonly sidebarReads=new Map<keyof SidebarRow,{
    ids:Set<string>;
    result:Promise<SidebarRows<keyof SidebarRow>|undefined>;
    index?:Map<string,SidebarRow[keyof SidebarRow]>;
  }>();

  // Concurrent pages often overlap. Collect their missing IDs before crossing
  // the pipe, then hand each caller only the rows it requested.
  private async sidebarPageRows<K extends keyof SidebarRow>(op:K,requested:string[]):Promise<SidebarRows<K>|undefined>{
    const db=this.requireDb();
    let batch=this.sidebarReads.get(op);
    if(!batch||batch.ids.size+requested.length>65536){
      const ids=new Set<string>();
      const result=new Promise<void>(resolve=>setImmediate(resolve)).then(()=>{
        if(this.sidebarReads.get(op)?.ids===ids)this.sidebarReads.delete(op);
        if(this.db!==db)return;
        return rustRead<SidebarRows<K>>(op,{file:db.location(),ids:[...ids]});
      });
      batch={ids,result};
      this.sidebarReads.set(op,batch);
    }
    for(const id of requested)batch.ids.add(id);
    const result=await batch.result as SidebarRows<K>|undefined;
    if(!result||batch.ids.size===requested.length)return result;
    const index=batch.index??=new Map(result.rows.map(row=>[row[0],row]));
    const rows:SidebarRow[K][]=[];
    for(const id of requested){
      const row=index.get(id);
      if(row)rows.push(row as SidebarRow[K]);
    }
    return {revision:result.revision,rows};
  }

  // If another writer changed the snapshot, a partial page can no longer
  // reuse its cached prefix. Refresh just the requested IDs in one transaction.
  private async readSidebarRows<K extends keyof SidebarRow>(op:K,key:number,ids:string[],missing:string[]):Promise<SidebarRows<K>>{
    const db=this.requireDb();
    for(let attempt=0;attempt<2;attempt++){
      const requested=attempt?ids:missing;
      const result=await this.sidebarPageRows(op,requested);
      if(this.db!==db||!result)break;
      const latest=op==='sidebar_state'?this.readStateRevision():(this.agentMetaSql!.revision.get() as {revision:number}).revision;
      // A complete page is coherent as of its own WAL snapshot even if
      // unrelated sessions continue changing. Never combine generations.
      if(attempt===1||result.revision===latest&&(result.revision===key||requested.length===ids.length))return result;
      key=latest;
    }
    throw Object.assign(new Error('侧栏状态暂不可用，请刷新'),{statusCode:503});
  }

  sidebarAgentMeta(ids:readonly string[]){
    return this.projectedMeta('sidebar_meta',ids,this.sidebarCache);
  }
  taskAgentMeta(ids:readonly string[]){
    return this.projectedMeta('task_meta',ids,this.taskMetaCache);
  }
  private async projectedMeta<K extends 'sidebar_meta'|'task_meta'>(op:K,ids:readonly string[],bucket:ProjectionCache<SidebarRow[K][1]>){
    const out=new Map<string,SidebarRow[K][1]>();
    if(!ids.length)return out;
    const key=(this.agentMetaSql!.revision.get() as {revision:number}).revision;
    const existing=bucket.current;
    let cache=existing?.key===key?existing:{key,values:new Map<string,SidebarRow[K][1]>(),missing:new Set<string>()};
    const unique=[...new Set(ids)].filter(Boolean);
    if(existing!==cache)bucket.current=cache;
    const missing=unique.filter(id=>!cache.values.has(id)&&!cache.missing.has(id));
    if(missing.length){
      const {revision,rows}=await this.readSidebarRows(op,key,unique,missing);
      if(cache.key!==revision){
        const current=bucket.current;
        cache=current?.key===revision?current:{key:revision,values:new Map(),missing:new Set()};
      }
      for(const [id,fields] of rows)cache.values.set(id,fields);
      for(const id of unique)if(!cache.values.has(id))cache.missing.add(id);
      if((this.agentMetaSql!.revision.get() as {revision:number}).revision===revision){
        if(cache.values.size+cache.missing.size<=4096)bucket.current=cache;
        else if(cache===bucket.current)bucket.current=undefined;
      }
    }
    for(const id of unique){const value=cache.values.get(id);if(value)out.set(id,value);}
    return out;
  }
  async hasAgentHistoryBatch(ids:readonly string[]):Promise<Set<string>> {
    const unique=[...new Set(ids)].filter(Boolean);
    if(!unique.length)return new Set<string>();
    const db=this.requireDb(),file=db.location();
    const result=await rustRead<{action?:string;rows?:unknown}>('sidebar_state',{file,ids:unique,action:'agent_history'});
    const unavailable=()=>Object.assign(new Error('侧栏状态暂不可用，请刷新'),{statusCode:503});
    // An older reader ignores the action and returns a read-state page without
    // this marker, so a missing marker must fail instead of looking like no history.
    if(!result||result.action!=='agent_history'||!Array.isArray(result.rows)||this.db!==db)throw unavailable();
    const out=new Set<string>();
    for(const id of result.rows){
      if(typeof id!=='string')throw unavailable();
      out.add(id);
    }
    return out;
  }
  writeAgentMeta(id:string,value:unknown):void {
    const payload=JSON.stringify(value);
    if(this.agentMetaPayloads.get(id)===payload)return;
    runSqliteWriteSync('stateStore.writeAgentMeta',()=>{this.agentMetaSql!.write.run(id,payload);});
    this.agentMetaPayloads.set(id,payload);
    if(this.agentMetaPayloads.size>4096)this.agentMetaPayloads.delete(this.agentMetaPayloads.keys().next().value!);
  }
  // Patch only the watcher-owned model/effort keys in one Rust transaction.
  // The full payload is never read back into JS, so concurrent field writes survive.
  async mergeAgentMetaBatch(updates:readonly {id:string;model:string;effort:string}[]):Promise<void> {
    if(!updates.length)return;
    const db=this.requireDb();
    return this.withThreadSaves(updates.map(update=>update.id),async()=>{
      if(this.db!==db)throw this.threadSaveClosedError();
      const commands=updates.map(({id,model,effort})=>({id,model,effort}));
      const result=await rustSidebarWrite({file:db.location(),action:'mergeAgentModels',commands}).catch(()=>undefined) as {status?:unknown}|undefined;
      for(const {id} of updates)this.agentMetaPayloads.delete(id);
      if(this.db!==db)throw this.threadSaveClosedError();
      if(result?.status!=='ok')throw Object.assign(new Error('会话元数据保存未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
    });
  }
  // ZCode watcher sync: one ordered Rust transaction patches only the
  // session/model/effort fields per changed session (absence preserves the
  // durable value) and returns the ids that actually changed. A lost ack
  // throws 503 like other device writes; the caller retries next tick and
  // the durable compare makes that retry converge without rewriting.
  async mergeAgentSessionMetaBatch(updates:readonly {id:string;session?:string;model?:string;effort?:string}[],eligible?:(id:string)=>boolean):Promise<string[]> {
    if(!updates.length)return [];
    const db=this.requireDb();
    return this.withThreadSaves(updates.map(update=>update.id),async()=>{
      if(this.db!==db)throw this.threadSaveClosedError();
      // Eligibility is judged here, after the ordered-save wait: ownership,
      // visibility or closed state may have changed while queued.
      const locked=eligible?updates.filter(update=>eligible(update.id)):updates;
      if(!locked.length)return [];
      const commands=locked.map(({id,session,model,effort})=>({id,...(session!==undefined?{session}:{}),...(model!==undefined?{model}:{}),...(effort!==undefined?{effort}:{})}));
      const result=await rustSidebarWrite({file:db.location(),action:'mergeAgentMeta',commands}).catch(()=>undefined) as {status?:unknown;results?:unknown}|undefined;
      for(const update of locked)this.agentMetaPayloads.delete(update.id);
      if(this.db!==db)throw this.threadSaveClosedError();
      if(result?.status!=='ok'||!Array.isArray(result.results))throw Object.assign(new Error('会话元数据保存未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
      return result.results.filter((id):id is string=>typeof id==='string');
    });
  }
  // Auto-continue lives in its own table (thread_auto_continue), isolated
  // from whole-payload agent meta writes. The Rust load action runs in the
  // write process's transaction and also performs the one-time migration
  // from legacy agent_sessions payloads when the table is first created.
  async loadAutoContinue():Promise<Map<string,number>> {
    const db=this.requireDb();
    const result=await rustSidebarWrite({file:db.location(),action:'loadAutoContinue'}).catch(()=>undefined) as {status?:unknown;results?:unknown}|undefined;
    if(this.db!==db)throw this.threadSaveClosedError();
    if(result?.status!=='ok'||!Array.isArray(result.results))throw Object.assign(new Error('自动续轮设置读取失败'),{statusCode:503});
    const out=new Map<string,number>();
    const now=Date.now();
    for(const row of result.results){
      const id=(row as {threadId?:unknown})?.threadId;
      const until=(row as {until?:unknown})?.until;
      if(typeof id==='string'&&typeof until==='number'&&until>now)out.set(id,until);
    }
    return out;
  }
  async setAutoContinue(threadId:string,until:number|null):Promise<void> {
    const db=this.requireDb();
    const result=await rustSidebarWrite({file:db.location(),action:'setAutoContinue',threadId,until}).catch(()=>undefined) as {status?:unknown}|undefined;
    if(this.db!==db)throw this.threadSaveClosedError();
    if(result?.status!=='ok')throw Object.assign(new Error('自动续轮设置保存未确认'),{statusCode:503});
  }
  isThreadHidden(id: string): boolean { return this.hiddenThreads.has(id); }
  // Visibility also covers archives, closed tabs and unloaded mirrors. Only
  // explicit deletion or a confirmed retention record ends ownership.
  parentRetired(id:string){
    if(!this.hiddenThreads.has(id))return false;
    if(this.retiredChild(id))return true;
    const db=this.requireDb(),file=db.location();
    if(file){
      const result=rustReadSync<{deleted?:boolean}>('retention_inventory',{action:'parentDeleted',file,id});
      return result?.deleted===true;
    }
    return !!db.prepare('SELECT 1 FROM deleted_parents WHERE id=?').get(id);
  }
  /** Exact lookup of an existing stored or transient thread, for trusted internal workflow checks only. */
  findStoredThread(id: string): ThreadRecord | undefined {
    const db = this.db;
    const file = db?.location();
    if (file) {
      if (rustReadSync<{archived?: boolean}>('sidebar_state', {file, action: 'is_archived', id})?.archived) return undefined;
    } else if (db?.prepare('SELECT 1 FROM archived_threads WHERE id=? LIMIT 1').get(id)) {
      return undefined;
    }
    return this.storedThreadRecord(id);
  }
  /** Same lookup on the resident reader; the hourly retention sweep calls it per candidate. */
  async findStoredThreadAsync(id: string): Promise<ThreadRecord | undefined> {
    const db = this.db;
    const file = db?.location();
    if (file) {
      const archived = await rustRead<{archived?: boolean}>('sidebar_state', {file, action: 'is_archived', id});
      if (archived === undefined) throw Error('读取会话归档状态未得到结果');
      if (archived.archived) return undefined;
    } else if (db?.prepare('SELECT 1 FROM archived_threads WHERE id=? LIMIT 1').get(id)) {
      return undefined;
    }
    return this.storedThreadRecord(id);
  }
  private storedThreadRecord(id: string): ThreadRecord | undefined {
    const transient = this.transientThreads.get(id)?.thread;
    if (transient) return transient;
    if (this.db) {
      const row = this.refreshThreadProjection(id);
      if (!row) {this.state.threads = this.state.threads.filter(thread => thread.id !== id);this.threadsById.delete(id);this.runningIds.delete(id);}
      return row;
    }
    return this.threadsById.get(id);
  }
  // Workflow nodes and coordinator threads are real conversations, but they
  // belong to the workflow page rather than the phone's chat list. Hiding is
  // reversible (restoreThread) and keeps history/events addressable by id.
  hideThread(id: string): void {
    this.hiddenThreads.add(id);this.threadsSnapshot=null;
    const db=this.requireDb(),file=db.location();
    if(file){
      const raw=rustWriteSync(['--sidebar'],{id:1,input:{file,action:'hideThread',id}});
      const parsed=JSON.parse(raw) as {value?:{status?:string}};
      if(parsed.value?.status!=='ok')throw Object.assign(new Error('隐藏会话写入未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
      return;
    }
    runSqliteWriteSync('stateStore.hideThread',()=>db.prepare("INSERT OR IGNORE INTO hidden_threads (id) VALUES (?)").run(id));
  }

  get events(): GatewayEvent[] {
    return [...this.state.events];
  }

  /** 仅返回内存中出现过桌面问询事件的 threadId 集合，避免调用方复制全量 events 数组。 */
  desktopQuestionThreadIds(): Set<string> {
    const ids = new Set<string>();
    for (const event of this.state.events) {
      if (event.type === 'approval.requested' && event.approvalType === 'question' && event.approvalId?.startsWith('desktop-question:')) {
        ids.add(event.threadId);
      }
    }
    return ids;
  }

  cachedThread(id: string): ThreadRecord | undefined {
    return this.threadsById.get(id);
  }

  /**
   * Visible point lookup with the same visibility as the `threads` snapshot,
   * without building the snapshot: hidden ids are excluded (hide, archive and
   * closeSubagents all record into hiddenThreads; restoreThread removes
   * them), and the candidate is the persistent threadsById entry or the
   * transient entry. When both exist the snapshot order decides: updatedAt
   * descending, and on a tie the persistent entry (the snapshot lists
   * persistent threads before transient ones and Array.sort is stable).
   * Pure in-memory (no DB read, no sort); returns the live record, i.e.
   * without the snapshot's pinnedIndex projection — callers needing that
   * projection read the snapshot instead.
   */
  visibleThread(threadId: string | undefined): ThreadRecord | undefined {
    if (!threadId || this.hiddenThreads.has(threadId)) return undefined;
    const persistent = this.threadsById.get(threadId);
    const transient = this.transientThreads.get(threadId)?.thread;
    if (!persistent) return transient;
    if (!transient || transient.updatedAt <= persistent.updatedAt) return persistent;
    return transient;
  }

  // Add/delete replace the array; decisions update existing records in place
  // without changing createdAt. Only host refresh replaces rows in that array.
  private approvalOrder?:{source:PendingApproval[];sorted:PendingApproval[]};
  get approvals(): PendingApproval[] {
    const source=this.state.approvals;
    if(this.approvalOrder?.source!==source){
      this.approvalOrder={source,sorted:[...source].sort((a,b)=>b.createdAt.localeCompare(a.createdAt))};
    }
    return this.approvalOrder.sorted.slice();
  }
  refreshApproval(id:string):void {
    // AgentHost commits approvals on its own connection before publishing the
    // notification. Refresh only that row; never rewrite its settled decision.
    const db=this.requireDb(),file=db.location();
    const row=file
      ? (rustReadSync<{row?:ApprovalRow|null}>('sidebar_state',{file,action:'refresh_approval',id})?.row??undefined)
      : (db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as ApprovalRow|undefined);
    if(!row)return;
    const approval=rowToApproval(row),index=this.state.approvals.findIndex(item=>item.id===id);
    if(index<0)this.state.approvals.push(approval);else this.state.approvals[index]=approval;
    this.approvalOrder=undefined;
  }

  async reconcileInterruptedThread(id:string,checkedAt:string):Promise<boolean>{
    const db=this.requireDb();
    return this.withThreadSave(id,async()=>{
      if(this.db!==db)throw this.threadSaveClosedError();
      // Preserve the actual activity time and never overwrite a newer turn or a native terminal.
      const result=await rustSidebarWrite({file:db.location(),action:'reconcileInterrupted',id,checkedAt}).catch(()=>undefined) as {status?:unknown;changed?:unknown}|undefined;
      if(this.db!==db)throw this.threadSaveClosedError();
      if(result?.status!=='ok'||typeof result.changed!=='boolean'){
        // A lost acknowledgement can hide a commit. Refresh the current projection
        // instead of replaying, and only trust a confirmed boolean reply.
        if(result?.status!=='failed')this.refreshThreadProjection(id);
        throw this.threadSaveError();
      }
      if(result.changed)this.refreshThreadProjection(id);
      return result.changed;
    });
  }

  refreshThreadProjection(id:string):ThreadRecord|undefined {
    const db=this.requireDb();
    const sql=this.threadSql??=db.prepare(threadProjectionSql+' WHERE t.id=?');
    const row=sql.get(id) as ThreadRow|undefined;
    if(!row)return undefined;
    const projected=rowToThread(row);
    const previous=this.threadsById.get(id);
    if(previous)Object.assign(previous,projected);
    else this.state.threads.push(projected);
    this.indexThread(previous??projected);
    this.threadsSnapshot=null;
    return previous??projected;
  }

  private async writeDevice(command:
    | ({action:'create'} & PairingSession)
    | {action:'claim';id:string;name:string;code:string;userAgent?:string;certificate?:string}
    | {action:'remember';id:string;name:string;userAgent?:string;tokenHash?:string}
    | {action:'rotate';id:string;tokenHash:string;nextHash:string;userAgent?:string}
    | {action:'revoke';id:string}
    | {action:'touch';id:string;tokenHash:string;name?:string;userAgent?:string}
  ){
    const db=this.requireDb();
    type Reply={status:'failed'|'invalid'}|{status:'ok';device?:DeviceRow;token?:string};
    const result=await rustDeviceWrite<Reply>({file:db.location(),...command});
    if(db!==this.db)throw new Error('设备状态库已关闭');
    if(!result||result.status==='failed'){
      // An interrupted pipe can lose the acknowledgement after COMMIT.
      // Keep uncertain credentials out of the local authorization index.
      if(!result&&(command.action==='rotate'||command.action==='revoke')){
        const device=this.state.devices.find(d=>d.id===command.id);
        if(device&&(command.action==='revoke'||device.tokenHash===command.tokenHash))this.unindexDevice(device);
      }
      throw Object.assign(new Error('设备状态写入未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
    }
    if(result.status!=='ok'){
      if(command.action==='rotate'){
        const stale=this.deviceByTokenHash(command.tokenHash);
        if(stale)this.unindexDevice(stale);
      }else if(command.action==='touch'){
        // The credential is gone, revoked, or rotated away in the durable
        // store: drop the stale local index entry for this id+hash so token
        // checks stop succeeding against an old snapshot.
        const stale=this.deviceByTokenHash(command.tokenHash);
        if(stale&&stale.id===command.id)this.unindexDevice(stale);
      }
      return null;
    }
    if(command.action==='create')return null;
    if(!result.device)throw Error('设备写入回执缺失');
    const device=rowToDevice(result.device);
    if(command.action==='touch'){
      // Publish only into the still-current local credential: mutate the
      // indexed record in place (no revision growth for a normal touch).
      // Any other receipt shape is stale and must never fall through to
      // the full rebuild below, which would re-admit the credential.
      const current=this.deviceByTokenHash(command.tokenHash);
      if(current?.id!==command.id)return null;
      current.name=device.name;
      current.userAgent=device.userAgent;
      current.lastSeenAt=device.lastSeenAt;
      return {device:publicDevice(current),token:result.token};
    }
    const index=this.state.devices.findIndex(row=>row.id===device.id);
    if(index>=0){
      this.unindexDevice(this.state.devices[index]);
      this.state.devices[index]=device;
    }else this.state.devices.push(device);
    this.indexDevice(device);
    if(command.action==='claim'&&command.certificate)this.deviceCertificates.set(device.id,command.certificate);
    return {device:publicDevice(device),token:result.token};
  }

  async createPairing(): Promise<PairingSession> {
    const now = new Date();
    const pairing: PairingSession = {
      code: createPairingCode(),
      deviceToken: nanoid(40),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 5 * 60 * 1000).toISOString(),
    };
    await this.writeDevice({action:'create',...pairing});
    return pairing;
  }

  async consumePairing(input: { code: string; name?: string; userAgent?: string; certificate?:string }): Promise<{ device: Device; token: string }> {
    const result=await this.writeDevice({
      action:'claim',id:nanoid(12),code:input.code.trim().toUpperCase(),name:input.name?.trim()||'Android',
      userAgent:input.userAgent,certificate:input.certificate,
    });
    if(!result?.token)throw new Error('配对码无效或已过期');
    return {device:result.device,token:result.token};
  }

  async rememberDevice(input: { name?: string; userAgent?: string; token?: string }): Promise<Device> {
    const result=await this.writeDevice({
      action:'remember',id:nanoid(12),name:input.name?.trim()||'Android',userAgent:input.userAgent,
      tokenHash:input.token?hashToken(input.token):undefined,
    });
    if(!result)throw new Error('设备已撤销');
    return result.device;
  }

  async touchDeviceToken(token: string, input: { name?: string; userAgent?: string } = {}): Promise<Device | null> {
    return this.touchDeviceByTokenHash(hashToken(token), input);
  }

  async touchDeviceByTokenHash(tokenHash: string, input: { name?: string; userAgent?: string } = {}): Promise<Device | null> {
    const local=this.deviceByTokenHash(tokenHash);
    if(!local)return null;
    const result=await this.writeDevice({
      action:'touch',id:local.id,tokenHash,
      name:input.name?.trim()||undefined,
      userAgent:input.userAgent,
    });
    return result?.device??null;
  }

  async revokeDevice(deviceId: string): Promise<Device> {
    const result=await this.writeDevice({action:'revoke',id:deviceId});
    if(!result)throw new Error('设备不存在');
    return result.device;
  }

  async rotateDeviceToken(token: string, input: { userAgent?: string } = {}): Promise<{ device: Device; token: string } | null> {
    return this.rotateDeviceByTokenHash(hashToken(token), input);
  }

  async rotateDeviceByTokenHash(tokenHash: string, input: { userAgent?: string } = {}): Promise<{ device: Device; token: string } | null> {
    const device = this.deviceByTokenHash(tokenHash);
    if (!device) {
      return null;
    }
    const token=nanoid(40);
    const result=await this.writeDevice({action:'rotate',id:device.id,tokenHash,nextHash:hashToken(token),userAgent:input.userAgent});
    return result?{device:result.device,token}:null;
  }

  isValidDeviceToken(token: string): boolean {
    return this.isValidDeviceTokenHash(hashToken(token));
  }

  isValidDeviceTokenHash(tokenHash: string): boolean {
    return Boolean(this.deviceByTokenHash(tokenHash));
  }

  deviceForTokenHash(tokenHash: string): Device | undefined {
    const found = this.deviceByTokenHash(tokenHash);
    return found ? publicDevice(found) : undefined;
  }

  certificateForToken(token:string):string|undefined {
    return this.certificateForTokenHash(hashToken(token));
  }

  certificateForTokenHash(tokenHash:string):string|undefined {
    const device=this.deviceByTokenHash(tokenHash);
    if(!device)return undefined;
    return this.deviceCertificates.get(device.id);
  }

  async upsertThread(input: { id: string; projectPath?: string; title?: string; status?: ThreadRecord["status"]; source?: ThreadRecord["source"];subagent?:ThreadRecord["subagent"];ephemeral?:boolean;forkedFromId?:string },nativeTimes?:Pick<ThreadRecord,'createdAt'|'updatedAt'>): Promise<ThreadRecord> {
    const now = new Date().toISOString();
    const updatedAt=nativeTimes?.updatedAt&&Number.isFinite(Date.parse(nativeTimes.updatedAt))?nativeTimes.updatedAt:now;
    const createdAt=nativeTimes?.createdAt&&Number.isFinite(Date.parse(nativeTimes.createdAt))?nativeTimes.createdAt:updatedAt;
    if(this.closedTransientThreads.has(input.id))return {id:input.id,title:'侧聊已结束',status:'completed',createdAt:now,updatedAt:now,ephemeral:true};
    if(input.ephemeral||this.transientThreads.has(input.id)){
      const previous=this.transientThreads.get(input.id);
      const thread:ThreadRecord={createdAt:now,updatedAt:now,title:'侧聊',status:'idle',...previous?.thread,...Object.fromEntries(Object.entries(input).filter(([,value])=>value!==undefined)),id:input.id,ephemeral:true};
      thread.updatedAt=now;
      this.transientThreads.set(input.id,{thread,events:previous?.events??[]});
      this.threadsSnapshot=null;
      return thread;
    }
    const db=this.requireDb();
    return this.withThreadSave(input.id,async()=>{
      if(this.db!==db)throw this.threadSaveClosedError();
      const previous = this.threadsById.get(input.id);
      const cleanSubagentInput=cleanSubagent(input.subagent);
      const thread:ThreadRecord = previous ? {
        ...previous,
        source:input.source??previous.source,
        projectPath:input.projectPath??previous.projectPath,
        title:input.title??previous.title,
        status:input.status??previous.status,
        ...(cleanSubagentInput?{subagent:{...previous.subagent,...cleanSubagentInput}}:{}),
        updatedAt,
      } : {
          id: input.id,
          source: input.source,
          projectPath: input.projectPath,
          title: input.title ?? "新对话",
          status: input.status ?? "idle",
          ...(cleanSubagentInput?{subagent:cleanSubagentInput}:{}),
          createdAt,
          updatedAt,
        };
      await this.persistThreadRecord(thread,db);
      if(previous)Object.assign(previous,thread);else this.state.threads.push(thread);
      this.indexThread(previous??thread);
      this.threadsSnapshot=null;
      return previous??thread;
    });
  }

  async updateThread(id: string, input: { title?: string }): Promise<ThreadRecord> {
    const title = input.title?.trim();
    const updatedAt=new Date().toISOString();
    const db=this.requireDb();
    return this.withThreadSave(id,async()=>{
      if(this.db!==db)throw this.threadSaveClosedError();
      const thread = this.threadsById.get(id);
      if (!thread) {
        throw new Error("会话不存在");
      }
      const next={...thread,title:title?title.slice(0,160):thread.title,updatedAt};
      await this.persistThreadRecord(next,db);
      Object.assign(thread,next);this.threadsSnapshot=null;
      return thread;
    });
  }

  private threadSaveError():Error&{statusCode:number;code:string}{
    return Object.assign(new Error('会话保存未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503,code:'save_failed'});
  }
  private threadSaveClosedError():Error&{statusCode:number;code:string}{
    return Object.assign(new Error('会话状态库已关闭'),{statusCode:503,code:'save_failed'});
  }
  // Same-id thread writes (save/delete/forget/reconcile) run in entry
  // order: every entry point registers its tail synchronously and the
  // whole operation, memory updates included, stays inside it.
  private async withThreadSave<T>(id:string,operation:()=>Promise<T>):Promise<T>{
    return this.withThreadSaves([id],operation);
  }
  // Batch entries also run in entry order per id; every caller registers its
  // tails synchronously and memory updates stay inside the locked operation.
  private async withThreadSaves<T>(ids:readonly string[],operation:()=>Promise<T>):Promise<T>{
    const db=this.requireDb();
    const locks=[...new Set(ids)].map(id=>{
      const previous=this.threadSaveTails.get(id);
      let release!:()=>void;
      const tail=new Promise<void>(resolve=>{release=resolve;});
      this.threadSaveTails.set(id,tail);
      return {id,previous,tail,release};
    });
    try{
      for(const lock of locks)if(lock.previous)await lock.previous;
      if(this.db!==db)throw this.threadSaveClosedError();
      return await operation();
    }finally{
      for(const lock of locks){
        lock.release();
        if(this.threadSaveTails.get(lock.id)===lock.tail)this.threadSaveTails.delete(lock.id);
      }
    }
  }
  private async persistThreadRecord(thread:ThreadRecord,db:DatabaseSync):Promise<void>{
    let batch=this.threadSaveBatch;
    if(!batch||batch.commands.length>=128){
      const commands:unknown[]=[];
      const response=this.threadSaveDrain.then(async()=>{
        if(this.threadSaveBatch?.commands===commands)this.threadSaveBatch=undefined;
        if(this.db!==db)throw this.threadSaveClosedError();
        const result=await rustSidebarWrite({file:db.location(),action:'saveThreads',commands}).catch(()=>undefined);
        if(this.db!==db)throw this.threadSaveClosedError();
        if(result?.status==='failed')throw this.threadSaveError();
        if(!Array.isArray(result?.results)||result.results.length!==commands.length)return;
        return result.results;
      });
      this.threadSaveDrain=response.then(()=>{},()=>{});
      batch=this.threadSaveBatch={commands,response};
    }
    const subagent=cleanSubagent(thread.subagent);
    const parentId=subagent?.parentThreadId;
    const relation=parentId&&parentId!==thread.id
      ?{parentId,name:thread.title||'子代理',agent:threadAgent(thread.id)}:undefined;
    const index=batch.commands.push({
      thread:{id:thread.id,projectPath:thread.projectPath,title:thread.title,status:thread.status,
        createdAt:thread.createdAt,updatedAt:thread.updatedAt,source:thread.source},
      subagent,relation,
    })-1;
    const result=(await batch.response)?.[index] as {status?:string}|undefined;
    if(this.db!==db)throw this.threadSaveClosedError();
    if(result?.status==='ok')return;
    // A lost acknowledgement can hide a commit. Never replay the old title.
    if(result?.status!=='failed')this.refreshThreadProjection(thread.id);
    throw this.threadSaveError();
  }

  // Stream-only commits must not evict these maps. Treat them as immutable.
  private readStatesCache?:{key:number;covered:Set<string>;value:SidebarReadState};
  /** Only merge rows from the same database revision, including negative lookups. */
  async threadReadStates(ids:readonly string[]):Promise<SidebarReadState>{
    const empty=():SidebarReadState=>({completions:new Map(),manual:new Map(),readThrough:new Map()});
    if(!ids.length)return empty();
    const db=this.requireDb(),key=this.readStateRevision();
    const cached=this.readStatesCache?.key===key?this.readStatesCache:undefined;
    const unique=[...new Set(ids)];
    const missing=cached?unique.filter(id=>!cached.covered.has(id)):unique;
    if(cached&&!missing.length)return cached.value;
    const {revision,rows}=await this.readSidebarRows('sidebar_state',key,unique,missing);
    if(db!==this.db)throw Error('会话状态库已关闭');
    const current=this.readStatesCache?.key===revision?this.readStatesCache:undefined;
    const base=cached?.key===revision?cached:current;
    const value=base?.value??empty();
    const covered=base?.covered??new Set<string>();
    for(const [id,at,seen,manual,receipt] of rows){
      if(at!==null)value.completions.set(id,{completedAt:at,unreadSeen:seen});
      if(manual!==null)value.manual.set(id,manual);
      if(receipt!==null)value.readThrough.set(id,receipt);
    }
    for(const id of unique)covered.add(id);
    if(this.readStateRevision()===revision)this.readStatesCache=covered.size<=4096?{key:revision,covered,value}:undefined;
    return value;
  }
  async archivedThreads(threadId?:string):Promise<ThreadRecord[]>{
    const rows=await rustRead<ThreadRecord[]>('state_archives',{file:this.requireDb().location(),threadId});
    if(!rows)throw Object.assign(new Error('暂时无法读取已归档会话'),{statusCode:503});
    return rows;
  }
  private async writeSidebar(command:
    | {action:'pin';id:string;pinned:boolean;pinnedAt:number}
    | {action:'restore';id:string}
    | {action:'archive';rows:{id:string;payload?:string;relation?:{parentId:string;name:string;agent:string}}[]}
    | {action:'bindSide';parentId:string;childId:string}
    | {action:'closeSide';childId:string}
  ):Promise<void>{
    const db=this.requireDb();
    const result=await rustSidebarWrite({file:db.location(),...command});
    if(this.db!==db||result?.status!=='ok'||(command.action==='pin'&&!result.pins)){
      throw Object.assign(new Error('侧栏状态写入未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
    }
    switch(command.action){
      case 'pin':
        this.threadPins=new Map(result.pins!.map((id,i)=>[id,i+1]));
        break;
      case 'restore':
        this.hiddenThreads.delete(command.id);
        break;
      case 'archive':
        for(const row of command.rows)this.hiddenThreads.add(row.id);
        break;
      case 'bindSide':
        this.sideParents.set(command.childId,command.parentId);
        this.activeSides.set(command.parentId,command.childId);
        break;
      case 'closeSide': {
        const parent=this.sideParents.get(command.childId);
        if(parent&&this.activeSides.get(parent)===command.childId)this.activeSides.delete(parent);
        break;
      }
    }
    this.threadsSnapshot=null;
  }

  restoreThread(id:string):Promise<void>{
    return this.writeSidebar({action:'restore',id});
  }

  private archiveRow(id:string,thread?:ThreadRecord){
    const parentId=thread?.subagent?.parentThreadId;
    const relation=parentId&&parentId!==id?{parentId,name:thread?.title||'子代理',agent:threadAgent(id)}:undefined;
    return {id,payload:thread&&JSON.stringify(thread),relation};
  }

  archiveThread(id:string,thread?:ThreadRecord):Promise<void>{
    return this.writeSidebar({action:'archive',rows:[this.archiveRow(id,thread)]});
  }

  async closeSubagents(threads:ThreadRecord[]):Promise<void>{
    if(!threads.length)return;
    const rows=threads.map(thread=>this.archiveRow(thread.id,{...thread,closureKind:'gatewayClosed'}));
    await this.writeSidebar({action:'archive',rows});
  }

  retentionDays(){
    const db=this.requireDb(),file=db.location();
    if(file){
      const result=rustReadSync<{days?:number}>('retention_inventory',{action:'retentionDays',file});
      return Number(result?.days??7);
    }
    return Number(db.prepare('SELECT days FROM child_retention WHERE id=1').get()?.days??7);
  }
  /** Resident-reader variant: the hourly retention sweep re-reads this per candidate. */
  async retentionDaysAsync():Promise<number>{
    const db=this.requireDb(),file=db.location();
    if(file){
      const result=await rustRead<{days?:number}>('retention_inventory',{action:'retentionDays',file});
      if(result===undefined)throw Error('读取子代理保留天数未得到结果');
      return Number(result.days??7);
    }
    return Number(db.prepare('SELECT days FROM child_retention WHERE id=1').get()?.days??7);
  }
  async setRetentionDays(days:number){
    const db=this.requireDb();
    const result=await rustSidebarWrite({file:db.location(),action:'setRetentionDays',days});
    if(this.db!==db||result?.status!=='ok'){
      throw Object.assign(new Error('保留天数写入未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
    }
  }
  retiredChild(id:string){
    return !!this.sessionUsage?.retired(id);
  }
  private childWriter?:HuddleMailWriter;
  retentionFile(){return this.requireDb().location()!;}
  private retentionWriter(){return this.childWriter??=new HuddleMailWriter(this.retentionFile());}
  async canRetireChild(childId:string,parentId:string,cutoff:string){
    return (await this.retentionWriter().mailbox<{ok:boolean}>({op:'retention',action:'eligible',childId,parentId,cutoff,cutoffMs:Date.parse(cutoff)})).ok;
  }
  async retireChild(childId:string,parentId:string){
    return (await this.retentionWriter().mailbox<{ok:boolean}>({op:'retention',action:'native',childId,parentId})).ok;
  }
  private pruneCursor=0;
  async pruneRetiredChildren(){
    const file=this.requireDb().location();
    if(!file)return;
    // A blocked or very large child must not monopolize the first page.
    const result=await rustRead<unknown[]>('retention_inventory',{action:'pruneCandidates',file,cursor:this.pruneCursor})
      .catch(error=>{console.warn('[retention] candidate read deferred',(error as Error).message);return undefined;});
    if(!Array.isArray(result)||result.length>32)return;
    const rows:{rowid:number;thread_id:string}[]=[];
    for(const row of result){
      if(!row||typeof row!=='object')return;
      const {rowid,thread_id}=row as {rowid?:unknown;thread_id?:unknown};
      if(typeof rowid!=='number'||!Number.isSafeInteger(rowid)||typeof thread_id!=='string'||!thread_id)return;
      rows.push({rowid,thread_id});
    }
    if(!rows.length)return;
    this.pruneCursor=rows[rows.length-1].rowid;
    await this.flushEventsAsync();
    for(const {thread_id:id} of rows){
      if(this.threadsById.get(id)?.status==='running')continue;
      this.hideThread(id);
      try{
        if(!await metadataWorkerCall<boolean>('pruneRetiredHistory',[id]))continue;
      }catch(error){console.warn('[retention] history deferred',id,(error as Error).message);continue;}
      if(this.threadsById.get(id)?.status==='running')continue;
      const finished=await this.retentionWriter().mailbox<{ok:boolean}>({op:'retention',action:'finish',childId:id});
      if(!finished.ok)continue;
      this.state.threads=this.state.threads.filter(t=>t.id!==id);this.threadsById.delete(id);this.runningIds.delete(id);
      this.state.events=this.state.events.filter(e=>!('threadId' in e)||e.threadId!==id);
      this.state.approvals=this.state.approvals.filter(a=>a.threadId!==id);
      this.agentMetaPayloads.delete(id);this.recentEventsByThread?.delete(id);
      this.parsedHistory?.markDirty('agent_history',id);this.parsedHistory?.markDirty('codex_live_events',id);
      await yieldToEventLoop();
    }
  }

  private async removeThreadRows(db:DatabaseSync,commands:readonly {id:string;mode:'delete'|'forget'|'forgetIfUnused'}[]):Promise<boolean[]>{
    const result=await rustSidebarWrite({file:db.location(),action:'removeThreads',commands}).catch(()=>undefined) as {status?:unknown;results?:unknown}|undefined;
    if(this.db!==db)throw this.threadSaveClosedError();
    if(result?.status!=='ok'||!Array.isArray(result.results)||result.results.length!==commands.length)throw this.threadSaveError();
    const removed:boolean[]=[];
    for(const entry of result.results){
      const row=entry as {status?:unknown;removed?:unknown}|null;
      if(!row||row.status!=='ok'||typeof row.removed!=='boolean')throw this.threadSaveError();
      removed.push(row.removed);
    }
    return removed;
  }
  private clearThreadStates(ids:ReadonlySet<string>):void{
    if(!ids.size)return;
    this.threadsSnapshot=null;
    this.state.threads=this.state.threads.filter(item=>!ids.has(item.id));
    for(const id of ids){this.threadsById.delete(id);this.runningIds.delete(id);}
    this.state.events=this.state.events.filter(event=>!("threadId" in event)||!event.threadId||!ids.has(event.threadId));
    for(const id of ids){this.recentEventsByThread?.delete(id);this.codexLiveHistory?.remove(id);}
    this.state.approvals=this.state.approvals.filter(approval=>!ids.has(approval.threadId));
  }

  async deleteThread(id: string): Promise<void> {
    const db=this.requireDb();
    return this.withThreadSave(id,async()=>{
      await this.flushEventsAsync();
      if(this.db!==db)throw this.threadSaveClosedError();
      const [removed]=await this.removeThreadRows(db,[{id,mode:'delete'}]);
      if(!removed)throw this.threadSaveError();
      this.hiddenThreads.add(id);
      this.clearThreadStates(new Set([id]));
    });
  }

  // Remove a native mirror row without the permanent hidden flag: the
  // conversation was deleted on its own device, and if the same native id ever
  // reappears the watcher must stay able to re-import it (deleteThread would
  // archive it forever).
  async forgetNativeMirror(id: string): Promise<void> {
    await this.forgetMirror(id);
  }
  // Watcher variant: re-check metadata, history and visibility inside the
  // final Rust transaction so writes arriving during async reads survive.
  async forgetNativeMirrorsIfUnused(ids:readonly string[]):Promise<Set<string>>{
    const unique=[...new Set(ids)];
    if(!unique.length)return new Set();
    const db=this.requireDb();
    return this.withThreadSaves(unique,async()=>{
      await this.flushEventsAsync();
      if(this.db!==db)throw this.threadSaveClosedError();
      const rows=await this.removeThreadRows(db,unique.map(id=>({id,mode:'forgetIfUnused' as const})));
      const removed=new Set<string>();
      for(let index=0;index<unique.length;index++)if(rows[index])removed.add(unique[index]);
      this.clearThreadStates(removed);
      return removed;
    });
  }
  private async forgetMirror(id:string):Promise<boolean>{
    const db=this.requireDb();
    return this.withThreadSave(id,async()=>{
      await this.flushEventsAsync();
      if(this.db!==db)throw this.threadSaveClosedError();
      const [removed]=await this.removeThreadRows(db,[{id,mode:'forget'}]);
      if(!removed)return false;
      this.clearThreadStates(new Set([id]));
      return true;
    });
  }

  async removeTurnEvents(threadId:string,turnId:string):Promise<void>{
    const db=this.requireDb();
    return this.withThreadSave(threadId,async()=>{
      await this.withEventWriteBarrier(async()=>{
        if(this.db!==db)throw this.threadSaveClosedError();
        const result=await rustSidebarWrite({file:db.location(),action:'removeTurnEvents',threadId,turnId}).catch(()=>undefined) as {status?:unknown;cutoff?:unknown}|undefined;
        if(this.db!==db)throw this.threadSaveClosedError();
        const success=result?.status==='ok'&&(result.cutoff===null||typeof result.cutoff==='string');
        if(success){
          const cutoff=typeof result.cutoff==='string'?result.cutoff:undefined;
          const removed=(event:GatewayEvent)=>'threadId' in event&&event.threadId===threadId&&
            ('turnId' in event&&event.turnId===turnId||Boolean(cutoff&&event.createdAt&&event.createdAt>=cutoff));
          this.state.events=this.state.events.filter(event=>!removed(event));
          this.rebuildRecentEventsForThread(threadId);
          this.parsedHistory?.invalidate('codex_live_events',threadId);
          return;
        }
        // A known failure rolled back the Rust transaction. A lost or
        // malformed reply may hide a commit: reload instead of replaying.
        if(result?.status==='failed')throw this.threadSaveError();
        let recoveryError:unknown;
        try{await this.reloadRecentEventsFromSqlite();}
        catch(error){recoveryError=error;}
        finally{this.parsedHistory?.invalidate('codex_live_events',threadId);}
        const error=this.threadSaveError();
        if(recoveryError!==undefined){
          try{Object.defineProperty(error,'cause',{value:recoveryError,configurable:true,writable:true});}catch{}
        }
        throw error;
      });
    });
  }

  async addApproval(input: Omit<PendingApproval, "status" | "createdAt">): Promise<PendingApproval> {
    const approval: PendingApproval = {
      ...input,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    const db=this.requireDb();
    return this.withApprovalWrite(async()=>{
      if(this.db!==db)throw this.approvalClosedError();
      await this.persistApprovals([approval],db);
      this.state.approvals = this.state.approvals.filter((item) => item.id !== approval.id);
      this.state.approvals.push(approval);
      return approval;
    });
  }

  async resolveApproval(id: string, decision: "accept" | "decline"): Promise<PendingApproval> {
    const approval = this.state.approvals.find((item) => item.id === id);
    if (!approval) {
      throw new Error("审批不存在");
    }
    if (approval.status !== "pending") throw new Error("审批已经处理，请刷新状态");
    const next:PendingApproval={...approval,status:decision==="accept"?"accepted":"declined",resolvedAt:new Date().toISOString()};
    const db=this.requireDb();
    return this.withApprovalWrite(async()=>{
      if(this.db!==db)throw this.approvalClosedError();
      const [result]=await this.transitionApprovalsAsync([next],db);
      this.applyApprovalTransition(approval,next,result);
      if(!result.changed)throw new Error("审批已经处理，请刷新状态");
      return approval;
    });
  }

  async expirePendingApprovals(keep?: (approval: PendingApproval) => boolean): Promise<PendingApproval[]> {
    const pending = this.state.approvals.filter(approval => approval.status === "pending" && !keep?.(approval));
    if (!pending.length) return [];
    const next=pending.map(approval=>({...approval,status:"expired" as const,resolvedAt:new Date().toISOString()}));
    const db=this.requireDb();
    return this.withApprovalWrite(async()=>{
      if(this.db!==db)throw this.approvalClosedError();
      const results=await this.transitionApprovalsAsync(next,db);
      const expired:PendingApproval[]=[];
      pending.forEach((approval,index)=>{
        this.applyApprovalTransition(approval,next[index],results[index]);
        if(results[index].changed)expired.push(approval);
      });
      return expired;
    });
  }

  async expireApproval(id:string):Promise<void> {
    const approval=this.state.approvals.find(a=>a.id===id&&a.status==='pending');
    if(!approval)return;
    const next:PendingApproval={...approval,status:'expired',resolvedAt:new Date().toISOString()};
    const db=this.requireDb();
    return this.withApprovalWrite(async()=>{
      if(this.db!==db)throw this.approvalClosedError();
      const [result]=await this.transitionApprovalsAsync([next],db);
      this.applyApprovalTransition(approval,next,result);
    });
  }

  // Apply a committed CAS result only to the captured cached object. If the
  // slot was meanwhile replaced (id reused), leave the new record untouched;
  // on zero rows refresh that slot from the row read in the same transaction.
  private applyApprovalTransition(approval:PendingApproval,next:PendingApproval,result:{changed:boolean;row:ApprovalRow|undefined}):void {
    if(result.changed){Object.assign(approval,next);return;}
    const index=this.state.approvals.indexOf(approval);
    if(index<0)return;
    if(result.row)this.state.approvals[index]=rowToApproval(result.row);
    else this.state.approvals.splice(index,1);
    this.approvalOrder=undefined;
  }

  private approvalError():Error&{statusCode:number;code:string}{
    return Object.assign(new Error('审批保存未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503,code:'save_failed'});
  }
  private approvalClosedError():Error&{statusCode:number;code:string}{
    return Object.assign(new Error('会话状态库已关闭'),{statusCode:503,code:'save_failed'});
  }
  // All approval writes serialize on one tail (the old 'approvals'
  // orderKey); entries register it synchronously before any await.
  private async withApprovalWrite<T>(operation:()=>Promise<T>):Promise<T>{
    const previous=this.approvalTail;
    let release!:()=>void;
    const tail=new Promise<void>(resolve=>{release=resolve;});
    this.approvalTail=tail;
    try{
      if(previous)await previous;
      return await operation();
    }finally{
      release();
      if(this.approvalTail===tail)this.approvalTail=undefined;
    }
  }
  private async persistApprovals(approvals:readonly PendingApproval[],db:DatabaseSync):Promise<void>{
    const result=await rustSidebarWrite({file:db.location(),action:'saveApprovals',commands:approvals}).catch(()=>undefined);
    if(this.db!==db)throw this.approvalClosedError();
    if(result?.status!=='ok')throw this.approvalError();
  }
  // CAS transition in one Rust transaction: only the still-pending row
  // carrying the captured createdAt may reach a terminal status; a miss
  // reads the authoritative row inside the same transaction. Memory is
  // touched by callers only after commit.
  private async transitionApprovalsAsync(next:readonly PendingApproval[],db:DatabaseSync):Promise<{changed:boolean;row:ApprovalRow|undefined}[]> {
    const result=await rustSidebarWrite({file:db.location(),action:'transitionApprovals',
      commands:next.map(approval=>({id:approval.id,status:approval.status,resolvedAt:approval.resolvedAt??null,createdAt:approval.createdAt,threadId:approval.threadId,rpcId:approval.rpcId}))}).catch(()=>undefined);
    if(this.db!==db)throw this.approvalClosedError();
    if(result?.status!=='ok'||!Array.isArray(result.results)||result.results.length!==next.length)throw this.approvalError();
    const entries=result.results as {changed?:unknown;row?:ApprovalRow|null}[];
    return entries.map((entry,index)=>{
      if(typeof entry?.changed!=='boolean'||(entry.row!==null&&(entry.changed||entry.row?.id!==next[index].id)))throw this.approvalError();
      return {changed:entry.changed,row:entry.row??undefined};
    });
  }

  private isStreamEvent(event:GatewayEvent):boolean {
    if(event.type==='terminal.output'){
      // Only bare running fragments may batch. Start frames (command/cwd)
      // and final frames (stopped/completed/error/timeout) are control
      // events: if they sat in the batch across a forced restart they
      // would be lost, leaving the command dangling with no record (or
      // an undefined/unknown status) after the restart.
      if(event.command||event.cwd)return false;
      if(event.status&&event.status!=='running')return false;
      return true;
    }
    return event.type==='message.delta'||event.type==='reasoning.summary'||event.type==='tool.output';
  }

  async readHostCursor(scope:string):Promise<HostEventCursor|null>{
    const file=this.requireDb().location();
    if(!file)return this.hostCursor(scope);
    const result=await rustRead<{row:HostEventCursor|null}>('sidebar_state',{file,action:'host_cursor',scope});
    if(!result)throw Error('Host cursor read unavailable');
    return result.row;
  }

  hostCursor(scope:string):HostEventCursor|null{
    const db=this.requireDb(),file=db.location();
    if(file){
      return rustReadSync<{row?:HostEventCursor|null}>('sidebar_state',{file,action:'host_cursor',scope})?.row??null;
    }
    return db.prepare('SELECT scope,host_id AS hostId,seq FROM host_event_cursors WHERE scope=?').get(scope) as HostEventCursor|undefined??null;
  }

  private hostCursorKey(scope:string,hostId:string){return `${scope}\u0000${hostId}`;}
  private recordHostCursorFailure(cursor?:HostEventCursor):void{
    if(!cursor?.hostId)return;
    const key=this.hostCursorKey(cursor.scope,cursor.hostId);
    const existing=this.hostCursorGaps.get(key);
    if(!existing||cursor.seq<existing.seq)this.hostCursorGaps.set(key,{hostId:cursor.hostId,seq:cursor.seq});
  }
  private clearHostCursorFailure(cursor?:HostEventCursor):void{
    if(!cursor?.hostId)return;
    const key=this.hostCursorKey(cursor.scope,cursor.hostId);
    const existing=this.hostCursorGaps.get(key);
    if(existing&&cursor.seq>=existing.seq)this.hostCursorGaps.delete(key);
  }
  private hostCursorBlocked({cursor}:EventWrite):Error|undefined{
    if(!cursor?.hostId)return;
    const key=this.hostCursorKey(cursor.scope,cursor.hostId);
    const failed=this.hostCursorGaps.get(key);
    if(!failed||cursor.seq<=failed.seq)return;
    let persisted:HostEventCursor|null=null;
    try{persisted=this.hostCursor(cursor.scope);}catch{}
    if(persisted?.hostId===cursor.hostId&&persisted.seq>=failed.seq)this.hostCursorGaps.delete(key);
    if(!this.hostCursorGaps.has(key))return;
    return Object.assign(new Error('同一宿主上一事件写入失败，后续事件等待重试'),{code:'HOST_CURSOR_GAP'});
  }

  appendEvent(event:GatewayEvent,cursor?:HostEventCursor,historyOnly=false):Promise<void> {
    if(this.shutdownPromise)return Promise.reject(this.threadSaveClosedError());
    if('threadId' in event&&this.isEphemeral(event.threadId??'')){
      this.appendEventNow(event);
      return Promise.resolve();
    }
    const write=new Promise<void>((resolve,reject)=>{
      const entry:PendingEventWrite={event,cursor,historyOnly,resolve,reject};
      const deferred=this.eventDeferred;
      if(deferred){deferred.push(entry);return;}
      this.pendingEvents.push(entry);
      // Only a turn boundary, prompt, approval or failure has to be durable
      // before the next frame. Every other event (tool frames, diffs, usage,
      // stream fragments) waits for the batch window, so concurrent sessions
      // share one transaction instead of one transaction per event.
      // Dispatch a full writer chunk without waiting for the batch timer.
      if(this.eventFlushPromise)return; // The active loop already drains the FIFO.
      const flushSize=this.streamWriter?.available?StateStore.eventFlushChunkSize:StateStore.eventBatchSize;
      if(this.needsImmediateFlush(event)||this.pendingEvents.length>=flushSize){
        void this.flushPendingEventsAsync();
      }else{
        this.eventFlushTimer??=setTimeout(()=>{void this.flushPendingEventsAsync();},StateStore.eventBatchMs);
        this.eventFlushTimer.unref?.();
      }
    });
    this.lastEventWrite=write;
    const id='threadId' in event?event.threadId:undefined;
    if(id){
      this.threadWrites.set(id,write);
      const clear=()=>{if(this.threadWrites.get(id)===write)this.threadWrites.delete(id);};
      void write.then(clear,clear);
    }
    return write;
  }

  private needsImmediateFlush(event:GatewayEvent):boolean{
    // Start and final terminal frames are control events: if they sat in the
    // batch across a forced restart they would be lost, leaving a command
    // dangling with no record after the restart.
    if(event.type==='terminal.output')return !this.isStreamEvent(event);
    if(StateStore.immediateFlushTypes.has(event.type))return true;
    // Connection and global status events carry no thread stream and arrive
    // rarely; they keep their write-through behaviour.
    return !('threadId' in event)||!event.threadId;
  }

  hasPendingEvents():boolean{return this.pendingEvents.length>0||this.eventFlushPromise!==null||this.eventWriteBarrier!==null||(this.eventDeferred?.length??0)>0;}

  private takeEventBatch(){
    // One transaction per flush, up to the batch size, regardless of event
    // type. Cutting the batch at the first non-stream event committed a single
    // event per transaction whenever sessions interleaved tool or diff frames.
    return this.pendingEvents.splice(0,StateStore.eventBatchSize);
  }

  private async reloadRecentEventsFromSqlite():Promise<void> {
    const db=this.db;
    if(!db)return;
    try{
      const file=db.location();
      const incomplete=()=>Error('未能完整读取网关事件，请检查 cmc-read 和 state.sqlite');
      if(!file)throw incomplete();
      const events:GatewayEvent[]=[];
      let received=0,valid=true;
      const end=await rustRead<{rows?:number;recentEvents?:boolean}>('state_snapshot',{file,recentEvents:true,limit:maxEvents},batch=>{
        if(!Array.isArray(batch)){valid=false;return;}
        for(const entry of batch){
          received++;
          if(!Array.isArray(entry)||entry.length!==2){valid=false;continue;}
          const [kind,row]=entry as [unknown,unknown];
          if(kind!=='events'||!row||typeof row!=='object'||Array.isArray(row)||typeof (row as {type?:unknown}).type!=='string'||!(row as {type:string}).type){
            valid=false;continue;
          }
          events.push(row as GatewayEvent);
        }
      });
      if(this.db!==db)return;
      if(!end||end.recentEvents!==true||typeof end.rows!=='number'||!Number.isSafeInteger(end.rows)||end.rows<0||end.rows!==received||received>maxEvents||!valid||events.length!==received)throw incomplete();
      this.state.events=events;
      this.recentEventsDirty=false;
    }catch(error){
      this.recentEventsDirty=true;
      this.parsedHistory?.clear();
      throw error;
    }finally{
      this.recentEventsByThread=undefined;
    }
  }

  private commitPendingEvents(pending:EventWrite[]):void {
    const durable=pending.filter(({event})=>!('threadId' in event&&this.isEphemeral(event.threadId??'')));
    if(!durable.length)return;
    const db=this.requireDb();
    const cursors=hostCursors(durable)??[];
    // Streaming writes retry in JS so SQLite never sleeps on the main thread.
    db.exec('PRAGMA busy_timeout=0');
    try{
      db.exec('BEGIN IMMEDIATE');
      for(const {event,historyOnly} of durable){
        if(historyOnly)this.archiveAgentEvent(event);
        else this.appendEventNow(event);
      }
      for(const {scope,hostId,seq} of cursors)this.eventWrites().cursor.run(scope,hostId,seq);
      this.durableEventInserts+=durable.length;
      if(this.durableEventInserts>=StateStore.eventTrimEvery){this.durableEventInserts=0;this.eventWrites().trim.run(maxEvents);}
      db.exec('COMMIT');
    }catch(error){
      if(db.isTransaction)try{db.exec('ROLLBACK');}catch{}
      for(const entry of durable)this.recordHostCursorFailure(entry.cursor);
      throw error;
    }finally{
      db.exec('PRAGMA busy_timeout=100');
    }
    for(const cursor of cursors)this.clearHostCursorFailure(cursor);
    this.publishCommittedEvents(durable.filter(entry=>!entry.historyOnly));
  }

  private publishCommittedEvents(durable:{event:GatewayEvent}[]){
    for(const {event} of durable)this.state.events.push(event);
    if(this.state.events.length>maxEvents){
      const dropped=this.state.events.splice(0,this.state.events.length-maxEvents);
      this.dropRecentEvents(dropped);
    }
    this.appendRecentEvents(durable.map(({event})=>event));
  }

  private async commitEventChunk(pending:PendingEventWrite[]):Promise<Map<PendingEventWrite,unknown>|undefined>{
    if(this.recentEventsDirty)await this.reloadRecentEventsFromSqlite();
    const writer=this.streamWriter;
    if(writer){
      type RowEntry=EventWriteEntry;
      type Serialized=SerializedEventWrite;
      let bytes=0;
      const entries:RowEntry[]=[];
      // Re-filter at dequeue: a thread queued as persistent may have turned
      // ephemeral (or closed transient) since; those entries are skipped
      // here and resolve as never-persisted, exactly as the local path did.
      const durablePending=pending.filter(entry=>{
        const threadId='threadId' in entry.event?entry.event.threadId:undefined;
        return !threadId||!this.isEphemeral(threadId);
      });
      if(!durablePending.length)return undefined;
      const encode=(entry:PendingEventWrite,index:number):RowEntry=>{
        const {event,historyOnly}=entry;
        const threadId=('threadId' in event?event.threadId:undefined)??null;
        const thread=threadId||undefined;
        const payload=JSON.stringify(event);
        const payloadBytes=Buffer.byteLength(payload);
        // Settings, usage and queue notices belong only in the replay ring.
        const archive=isThreadConversationEvent(event);
        const completedAt=thread&&!historyOnly&&event.type==='turn.completed'&&event.status==='completed'?Date.parse(event.createdAt||''):0;
        const row:EventWriteRow={kind:event.type,threadId,payload,key:event.eventId||undefined,
          historyOnly:historyOnly||undefined,completedAtMs:completedAt>0?completedAt:undefined,
          agent:Boolean(archive&&thread&&(threadAgent(thread)!=='codex'||(!historyOnly&&!!this.sideParent(thread)))),
          codex:Boolean(!historyOnly&&archive&&thread&&!this.hiddenThreads.has(thread)&&isCodexLiveThread(thread)),
          threadActive:thread&&event.type==='thread.started'&&event.thread?.status?event.thread.status==='running':undefined,
          active:event.type==='message.delta'||event.type==='reasoning.summary'};
        return {entry,index,row,payloadBytes};
      };
      for(const entry of durablePending){const encoded=encode(entry,entries.length);entries.push(encoded);bytes+=encoded.payloadBytes;}
      // Only coalesce an existing backlog; never wait for more events. Bound
      // the extra serialization work without reordering control events.
      let extra=0;
      while(entries.length<100&&bytes<128*1024&&extra<this.pendingEvents.length){
        const next=this.pendingEvents[extra];
        const nextThreadId='threadId' in next.event?next.event.threadId:undefined;
        if(nextThreadId&&this.isEphemeral(nextThreadId))break;
        const encoded=encode(next,entries.length);
        if(bytes+encoded.payloadBytes>128*1024)break;
        entries.push(encoded);
        bytes+=encoded.payloadBytes;
        extra++;
      }
      if(extra)pending.push(...this.pendingEvents.splice(0,extra));
      const failures=new Map<PendingEventWrite,unknown>();
      const fits=(items:Serialized[])=>items.every(item=>item.encoded!==undefined)&&eventFrameBytes(items.map(item=>item.encoded!),maxEvents,hostCursors(items.map(item=>item.entry)))<=EVENT_FRAME_BYTES;
      const frameOverhead=eventFrameBytes([],null);
      const prefix:Serialized[]=[];
      let prefixRowBytes=0;
      let needSplit=false;
      for(let index=0;index<entries.length;index++){
        if(entries[index].payloadBytes>=LARGE_EVENT_PAYLOAD_BYTES){needSplit=true;break;}
        const encoded=encodeEventRow(entries[index].row);
        const item:Serialized={...entries[index],encoded};
        prefix.push(item);
        prefixRowBytes+=encoded.bytes+(prefix.length>1?1:0);
        if(frameOverhead+prefixRowBytes>EVENT_FRAME_BYTES){needSplit=true;break;}
      }
      const file=this.requireDb().location()!;
      let channelUnavailable=false;
      const unavailableError=()=>Object.assign(new Error('事件写入器不可用，事件未提交'),{statusCode:503});
      const commitBatch=async(items:Serialized[]):Promise<EventBatchOutcome>=>{
        const batchPending=items.map(item=>item.entry);
        const rows=items.map(item=>item.row);
        const encoded=items.map(item=>item.encoded).filter((row):row is EncodedEventRow=>row!==undefined);
        const count=this.durableEventInserts+rows.length;
        const trim=count>=StateStore.eventTrimEvery?maxEvents:null;
        const cursors=hostCursors(batchPending);
        if(channelUnavailable)return {kind:'error',error:unavailableError()};
        let result;
        try{
          if(rows.length===1&&(items[0].payloadBytes>=LARGE_EVENT_PAYLOAD_BYTES||!items[0].encoded||eventFrameBytes(encoded,trim,cursors)>EVENT_FRAME_BYTES)){
            result=await writer.commitLarge(file,rows[0],rows[0].payload,items[0].payloadBytes,trim,cursors);
          }else{
            result=await writer.commit(file,rows,trim,cursors,encoded);
          }
        }catch(error){
          // A lost ACK may hide a committed trim or eviction of any idle thread.
          // Reload cached histories and the replay ring from SQLite, without
          // replaying the batch.
          let recoveryError:unknown;
          try{await this.reloadRecentEventsFromSqlite();}
          catch(readError){recoveryError=readError;}
          finally{
            this.parsedHistory?.clear();
            this.recentEventsByThread=undefined;
          }
          if(recoveryError!==undefined&&error&&typeof error==='object'){
            try{Object.defineProperty(error,'cause',{value:recoveryError,configurable:true,writable:true});}catch{}
          }
          return {kind:'error',error,halt:true};
        }
        if(result==='busy')return {kind:'error',error:Object.assign(new Error('事件写入等待数据库锁超时，事务未提交'),{code:'SQLITE_BUSY'})};
        if(result==='rejected')return {kind:'error',error:new Error('事件写入事务被拒绝，未提交')};
        if(result===false){
          channelUnavailable=true;
          rustCount('event_commit','unavailable');
          return {kind:'error',error:unavailableError()};
        }
        this.durableEventInserts=trim===null?count:0;
        for(const id of result.evicted)this.parsedHistory?.invalidate('codex_live_events',id);
        for(const row of rows){
          const threadId=row.threadId;
          if(row.agent&&threadId)this.parsedHistory?.markDirty('agent_history',threadId);
          if(row.codex&&threadId){
            if(row.kind==='user.message'||row.kind==='turn.started')this.parsedHistory?.invalidate('codex_live_events',threadId);
            else this.parsedHistory?.markDirty('codex_live_events',threadId);
          }
        }
        for(const cursor of cursors??[])this.clearHostCursorFailure(cursor);
        this.publishCommittedEvents(batchPending.filter(entry=>!entry.historyOnly));
        return {kind:'ok'};
      };
      // Fast path: one fit check and one frame for the common batch. Serialize
      // lazily and stop as soon as the minimal frame proves a split is needed.
      if(!this.hostCursorGaps.size&&!needSplit&&prefix.length===entries.length){
        if(fits(prefix)){
          const outcome=await commitBatch(prefix);
          if(outcome.kind!=='ok')this.failEventBatch(prefix,failures,outcome);
          return failures.size?failures:undefined;
        }
        needSplit=true;
      }
      const takeSerialized=(index:number):Serialized=>{
        if(index<prefix.length){
          const item=prefix[index];
          prefix[index]=undefined as unknown as Serialized;
          return item;
        }
        const entry=entries[index];
        return entry.payloadBytes>=LARGE_EVENT_PAYLOAD_BYTES?{...entry,encoded:undefined}:{...entry,encoded:encodeEventRow(entry.row)};
      };
      const requeued=await this.commitSplitEventChunk(entries,failures,commitBatch,takeSerialized,fits);
      if(requeued.length){
        const tail=new Set(requeued);
        for(let i=pending.length-1;i>=0;i--)if(tail.has(pending[i]))pending.splice(i,1);
        this.pendingEvents.unshift(...requeued);
      }
      return failures.size?failures:undefined;
    }
    const failures=new Map<PendingEventWrite,unknown>();
    if(this.hostCursorGaps.size){
      for(const entry of pending){
        const blocked=this.hostCursorBlocked(entry);
        if(blocked){failures.set(entry,blocked);continue;}
        try{
          await runSqliteWrite('stateStore.flushEvents',()=>this.commitPendingEvents([entry]));
        }catch(error){failures.set(entry,error);}
      }
      return failures.size?failures:undefined;
    }
    await runSqliteWrite('stateStore.flushEvents',()=>this.commitPendingEvents(pending));
    return undefined;
  }

  private failEventBatch(items:SerializedEventWrite[],failures:Map<PendingEventWrite,unknown>,outcome:{error:unknown}):void{
    for(const item of items){
      failures.set(item.entry,outcome.error);
      this.recordHostCursorFailure(item.entry.cursor);
    }
  }

  private async commitSplitEventChunk(
    entries:EventWriteEntry[],
    failures:Map<PendingEventWrite,unknown>,
    commitBatch:(items:SerializedEventWrite[])=>Promise<EventBatchOutcome>,
    takeSerialized:(index:number)=>SerializedEventWrite,
    fits:(items:SerializedEventWrite[])=>boolean,
  ):Promise<PendingEventWrite[]>{
    let batch:SerializedEventWrite[]=[];
    let index=0;
    let item:SerializedEventWrite|undefined;
    const requeued:PendingEventWrite[]=[];
    const queue=(entry:PendingEventWrite)=>{
      if(!failures.has(entry)&&!requeued.includes(entry))requeued.push(entry);
    };
    const finishRemaining=()=>{
      if(item)queue(item.entry);
      for(let rest=index;rest<entries.length;rest++)queue(entries[rest].entry);
      batch=[];item=undefined;index=entries.length;
    };
    const finishBatch=async(full:SerializedEventWrite[])=>{
      const outcome=await commitBatch(full);
      if(outcome.kind==='error'){
        this.failEventBatch(full,failures,outcome);
        if(outcome.halt){finishRemaining();return false;}
      }
      return true;
    };
    while(index<entries.length||item){
      if(!item)item=takeSerialized(index++);
      const blocked=this.hostCursorBlocked(item.entry);
      if(blocked){
        if(batch.length){
          const full=batch;batch=[];
          if(!await finishBatch(full))return requeued;
          continue;
        }
        failures.set(item.entry,blocked);
        item=undefined;
        continue;
      }
      if(!batch.length){
        if(item.payloadBytes>=LARGE_EVENT_PAYLOAD_BYTES||!fits([item])){
          if(!await finishBatch([item]))return requeued;
        }else batch=[item];
        item=undefined;
        continue;
      }
      batch.push(item);
      if(fits(batch)){item=undefined;continue;}
      batch.pop();
      const full=batch;batch=[];
      if(!await finishBatch(full))return requeued;
    }
    if(batch.length)await finishBatch(batch);
    return requeued;
  }

  private cancelEventFlushTimer():void{
    if(this.eventFlushTimer)clearTimeout(this.eventFlushTimer);
    this.eventFlushTimer=undefined;
  }

  private flushEvents():void {
    this.cancelEventFlushTimer();
    while(this.pendingEvents.length){
      const pending=this.takeEventBatch();
      if(this.hostCursorGaps.size){
        for(const entry of pending){
          const blocked=this.hostCursorBlocked(entry);
          if(blocked){entry.reject(blocked);continue;}
          try{
            runSqliteWriteSync('stateStore.flushEvents',()=>this.commitPendingEvents([entry]));
            entry.resolve();
          }catch(error){this.recordHostCursorFailure(entry.cursor);entry.reject(error);}
        }
        continue;
      }
      try{
        runSqliteWriteSync('stateStore.flushEvents',()=>this.commitPendingEvents(pending));
        for(const entry of pending)entry.resolve();
      }catch(error){
        for(const entry of pending){this.recordHostCursorFailure(entry.cursor);entry.reject(error);}
      }
    }
  }

  private async flushPendingEventsAsync(throughCurrent=false):Promise<void> {
    this.cancelEventFlushTimer();
    if(!this.eventFlushPromise){
      if(!this.pendingEvents.length)return;
      const run=(async()=>{
        // Yield before the first commit: appendEvent's immediate-flush types
        // (user.message, turn boundaries) enter here from hub.publish inside
        // request handlers such as steer, and runSqliteWrite executes its
        // operation synchronously on this thread. Deferring to the next
        // macrotask lets the publishing handler finish and respond first;
        // callers that await flushEventsAsync still wait for every chunk.
        await yieldToEventLoop();
        while(this.pendingEvents.length){
          const pending=this.pendingEvents.splice(0,StateStore.eventFlushChunkSize);
          try{
            const failures=await this.commitEventChunk(pending);
            for(const entry of pending){
              if(failures?.has(entry)){
                if(this.shutdownPromise)this.shutdownWriteError??=failures.get(entry);
                entry.reject(failures.get(entry));
              }
              else entry.resolve();
            }
          }catch(error){
            if(this.shutdownPromise)this.shutdownWriteError??=error;
            for(const entry of pending){
              this.recordHostCursorFailure(entry.cursor);
              entry.reject(error);
            }
          }
          if(this.pendingEvents.length)await yieldToEventLoop();
        }
      })();
      this.eventFlushPromise=run;
      void run.finally(()=>{
        this.eventFlushPromise=null;
        // An acknowledgement handler can append after the last loop check
        // but before this microtask, including during a watermark-only flush.
        if(this.pendingEvents.length)void this.flushPendingEventsAsync();
      }).catch(()=>{});
    }
    // A reconnect waits only for the FIFO watermark at entry. The writer
    // continues draining later events independently.
    if(throughCurrent&&this.lastEventWrite)return this.lastEventWrite;
    await this.eventFlushPromise;
    if(this.pendingEvents.length)await this.flushPendingEventsAsync();
  }

  async flushEventsAsync(throughCurrent=false):Promise<void> {
    while(this.eventWriteBarrier)await this.eventWriteBarrier;
    await this.flushPendingEventsAsync(throughCurrent);
  }

  private appendEventNow(event:GatewayEvent):void {
    if('threadId' in event&&this.closedTransientThreads.has(event.threadId??''))return;
    const transient='threadId' in event?this.transientThreads.get(event.threadId??''):undefined;
    if(transient){
      const previous=transient.events.at(-1);
      if((event.type==='message.delta'||event.type==='reasoning.summary')&&previous?.type===event.type&&previous.itemId===event.itemId&&previous.turnId===event.turnId){
        const text=event.textComplete||event.textSnapshot?event.text:previous.text+event.text;
        transient.events[transient.events.length-1]={...previous,eventId:event.eventId,createdAt:event.createdAt??previous.createdAt,text,
          ...(event.type==='message.delta'&&event.phase?{phase:event.phase}:{})};
      }else transient.events.push(event);
      if(transient.events.length>maxEvents)transient.events.splice(0,transient.events.length-maxEvents);
      return;
    }
    const payload=JSON.stringify(event);
    const sql=this.eventWrites();
    this.archiveAgentEvent(event,payload);
    this.archiveCodexEvent(event,payload);
    if('threadId' in event&&event.threadId&&this.sideParent(event.threadId)&&(isThreadConversationEvent(event)||event.type==='turn.started')){
      sql.archiveAgent.run(event.eventId||payload,event.threadId,payload);
      this.parsedHistory?.markDirty('agent_history',event.threadId);
    }
    if(event.type==='turn.completed'&&event.status==='completed'){
      const at=Date.parse(event.createdAt||'');
      if(at>0)this.completionWrites().run(event.threadId,at);
    }
    sql.insert.run(event.type,'threadId' in event?event.threadId??null:null,payload);
  }

  private eventWrites(){
    const db=this.requireDb();
    return this.eventSql??={
      cursor:db.prepare(`INSERT INTO host_event_cursors(scope,host_id,seq) VALUES(?,?,?)
        ON CONFLICT(scope) DO UPDATE SET host_id=excluded.host_id,seq=excluded.seq
        WHERE host_id<>excluded.host_id OR seq<excluded.seq`),
      insert:db.prepare("INSERT INTO events (type, thread_id, payload) VALUES (?, ?, ?)"),
      trim:db.prepare("DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?)"),
      archiveAgent:db.prepare("INSERT OR IGNORE INTO agent_history (event_key, thread_id, payload) VALUES (?, ?, ?)"),
    };
  }

  private completionWrites():StatementSync {
    return this.completionSql??=this.requireDb().prepare('INSERT INTO thread_completions(thread_id,completed_at_ms) VALUES (?,?) ON CONFLICT(thread_id) DO UPDATE SET completed_at_ms=excluded.completed_at_ms,desktop_unread_seen=0 WHERE excluded.completed_at_ms>completed_at_ms');
  }

  private async trimLoadedEvents(){
    if(!this.streamWriter)return this.trimEventRing();
    const result=await this.streamWriter.commit(this.requireDb().location()!,[],maxEvents);
    if(!result||typeof result==='string')throw new Error('网关事件窗口裁剪未完成');
    this.durableEventInserts=0;
  }

  private trimEventRing():void {
    if(!this.db)return;
    this.durableEventInserts=0;
    runSqliteWriteSync('stateStore.trimEventRing',()=>this.eventWrites().trim.run(maxEvents));
  }

  recentEventsForThread(threadId:string):GatewayEvent[]{
    const transient=this.transientThreads.get(threadId);
    if(transient)return transient.events.slice();
    let index=this.recentEventsByThread;
    if(!index){
      index=new Map<string,GatewayEvent[]>();
      for(const event of this.state.events)if('threadId' in event&&event.threadId&&isThreadConversationEvent(event)){
        const group=index.get(event.threadId);if(group)group.push(event);else index.set(event.threadId,[event]);
      }
      this.recentEventsByThread=index;
    }
    return (index.get(threadId)??[]).slice();
  }

  // Incremental maintenance of recentEventsByThread. Appended ring entries are
  // the same objects a rebuild would collect, so pushing/dropping them keeps
  // the index identical without rescanning the whole ring per commit.
  private appendRecentEvents(events:readonly GatewayEvent[]):void{
    const index=this.recentEventsByThread;
    if(!index)return;
    for(const event of events){
      if(!('threadId' in event)||!event.threadId||!isThreadConversationEvent(event))continue;
      const group=index.get(event.threadId);
      if(group)group.push(event);else index.set(event.threadId,[event]);
    }
  }
  private dropRecentEvents(events:readonly GatewayEvent[]):void{
    const index=this.recentEventsByThread;
    if(!index)return;
    for(const event of events){
      if(!('threadId' in event)||!event.threadId)continue;
      const group=index.get(event.threadId);
      if(!group)continue;
      const at=group.indexOf(event);
      if(at<0)continue;
      group.splice(at,1);
      if(!group.length)index.delete(event.threadId);
    }
  }
  private rebuildRecentEventsForThread(threadId:string):void{
    const index=this.recentEventsByThread;
    if(!index)return;
    const group:GatewayEvent[]=[];
    for(const event of this.state.events)if('threadId' in event&&event.threadId===threadId&&isThreadConversationEvent(event))group.push(event);
    if(group.length)index.set(threadId,group);else index.delete(threadId);
  }

  findThreadForRequest(requestId:string):string|undefined{
    for(let index=this.state.events.length-1;index>=0;index--){
      const event=this.state.events[index];
      if('requestId' in event&&event.requestId===requestId&&'threadId' in event&&event.threadId&&event.threadId!=='unknown')return event.threadId;
    }
    return undefined;
  }

  async readThreadEvents(threadId:string,deferred:boolean|'live'=false,signal?:AbortSignal,window?:import('./storedThreadHistory.js').StoredHistoryWindow):Promise<GatewayEvent[]>{
    if(this.transientThreads.has(threadId))return this.eventsForThread(threadId,1000);
    // The writer commits in FIFO order. Wait through this thread's last
    // submitted event, not through a moving tail of unrelated future writes.
    const pending=this.threadWrites.get(threadId);
    if(pending){
      if(!this.eventFlushPromise)void this.flushEventsAsync();
      await pending;
    }
    const complete=await readStoredThreadEvents(threadId,deferred,signal,Boolean(this.sideParent(threadId)),window);
    const recent=this.recentEventsForThread(threadId);
    const additions=deferred?confirmedToolChanges(recent.filter(isVisibleMobileThreadEvent)).map(event=>(deferred==='live'?deferLiveActivityDetails(event):deferMobileActivityDetails(event)) as GatewayEvent):recent;
    return this.mergeThreadEvents(additions,complete);
  }

  /**
   * Stored source event for the output-file route. Every persistent host
   * (codex_live_events and agent_history alike, side chats included) takes
   * one Rust snapshot: a proven projection returns only the target event,
   * and any ambiguity returns that same snapshot's folded window, merged
   * here exactly like the legacy full read -- never a second request.
   */
  async readThreadOutputEvent(threadId:string,eventId:string,signal?:AbortSignal):Promise<StoredOutputEvent|undefined>{
    if(this.transientThreads.has(threadId)||this.isEphemeral(threadId)){
      const stored=await this.readThreadEvents(threadId,false,signal);
      return storedOutputMessage(stored,eventId)||stored.find(item=>item.eventId===eventId);
    }
    const pending=this.threadWrites.get(threadId);
    if(pending){
      if(!this.eventFlushPromise)void this.flushEventsAsync();
      await pending;
    }
    const recent=this.recentEventsForThread(threadId);
    // Slim descriptors only -- never event bodies. An event without a usable
    // id is sent as an empty id so Rust must take the fallback path.
    const descriptors=recent.map(event=>{
      const turnId=event.type==='diff.updated'?(event as {turnId?:unknown}).turnId:undefined;
      return {eventId:typeof event.eventId==='string'?event.eventId:'',type:event.type,...(typeof turnId==='string'&&turnId?{turnId}:{})};
    });
    const result=await readStoredThreadEvents(threadId,false,signal,Boolean(this.sideParent(threadId)),undefined,{eventId,recent:descriptors});
    if(!result.fallback)return result.rows[0];
    const merged=this.mergeThreadEvents(recent,result.rows);
    return storedOutputMessage(merged,eventId)||merged.find(item=>item.eventId===eventId);
  }

  /** Stored turn summary for events?summary=1; undefined only for ephemeral/no-file threads (caller merges other sources), file-backed failures throw 503. */
  async readStoredTurnSummary(threadId:string):Promise<number|undefined>{
    if(this.isEphemeral(threadId))return undefined;
    const pending=this.threadWrites.get(threadId);
    if(pending){
      if(!this.eventFlushPromise)void this.flushEventsAsync();
      await pending;
    }
    if(this.isEphemeral(threadId))return undefined;
    const file=this.requireDb().location();
    if(!file)return undefined;
    const recent=this.recentEventsForThread(threadId).flatMap(event=>{
      if(event.type!=='turn.started'&&event.type!=='turn.completed'&&event.type!=='user.message')return [];
      const row:Record<string,unknown>={type:event.type};
      if(typeof event.eventId==='string'&&event.eventId)row.id=event.eventId;
      if('turnId' in event&&event.turnId!==undefined)row.turnId=event.turnId;
      const raw=event as typeof event&{text?:unknown;detail?:unknown};
      if(raw.text!==undefined)row.text=raw.text;
      if(raw.detail!==undefined)row.detail=raw.detail;
      if(event.type==='user.message'){
        if(event.status!==undefined)row.status=event.status;
        if(event.steer!==undefined)row.steer=event.steer;
        if(event.questionReplyId!==undefined)row.questionReplyId=event.questionReplyId;
      }
      return [row];
    });
    const agent=threadAgent(threadId)!=='codex'||Boolean(this.sideParent(threadId));
    const unavailable=()=>Object.assign(new Error('回合摘要暂不可用，请稍后重试'),{statusCode:503});
    let summary:{totalTurns:number}|undefined;
    try{
      summary=await rustRead<{totalTurns:number}>('thread_summary',{file,threadId,agent,recent});
    }catch{
      throw unavailable();
    }
    if(!summary||!Number.isSafeInteger(summary.totalTurns)||summary.totalTurns<0)throw unavailable();
    return summary.totalTurns;
  }

  eventsForThread(threadId: string, limit = 200): GatewayEvent[] {
    const transient=this.transientThreads.get(threadId);
    if(transient)return transient.events.slice(-limit).map(event=>event.type==='message.delta'||event.type==='reasoning.summary'?{...event,eventId:`history:side:${event.eventId}`,textComplete:true}:event);
    if ((threadAgent(threadId)!=='codex')) {
      // External CLIs have no Codex rollout reader. Their transcript must outlive
      // both the reconnect ring and unrelated threads producing streaming events.
      this.requireDb();
      return this.parsedHistory!.read('agent_history',threadId);
    }
    const recent=this.state.events
      .filter((event) => "threadId" in event && event.threadId === threadId)
      .filter(isThreadConversationEvent)
      .slice(-limit);
    const complete=this.codexLiveHistory?.read(threadId);
    return this.mergeThreadEvents(recent,complete??[]);
  }

  private mergeThreadEvents(recent:GatewayEvent[],complete:GatewayEvent[]):GatewayEvent[]{
    if(!complete?.length)return recent;
    // The disk window protects whole replies, while the existing ring may still
    // contain earlier upload IDs or live operation IDs needed by cached pages.
    // Persistent history may also have already coalesced delta fragments into
    // their first chunk's eventId; drop covered trailing fragments from recent.
    const diffTurns=new Set(complete.flatMap(event=>event.type==='diff.updated'&&event.turnId?[event.turnId]:[]));
      const times=new Map<string,number>();
      const at=(event:GatewayEvent)=>{
        const value=event.createdAt||'',known=times.get(value);
        if(known!==undefined)return known;
        const parsed=Date.parse(value)||0;times.set(value,parsed);return parsed;
      };
    const uncovered=filterUncoveredRecentEvents(recent,complete)
      .filter(event=>!(event.type==='diff.updated'&&event.turnId&&diffTurns.has(event.turnId)));
    return [...uncovered,...complete]
        .sort((a,b)=>at(a)-at(b));
  }

  async eventsForIds(threadId:string,ids:readonly string[]):Promise<GatewayEvent[]> {
    if(!ids.length)return [];
    // Pending writes for this thread must be durable before the native read.
    const pending=this.threadWrites.get(threadId);
    if(pending){
      if(!this.eventFlushPromise)void this.flushEventsAsync();
      await pending;
    }
    const agent=threadAgent(threadId)!=='codex';
    const wanted=new Set(ids),found=new Map<string,GatewayEvent>();
    // Codex prefers recent exact rows. Agents must first reconstruct the folded
    // stream from disk. Capture their in-memory fallback before the async read.
    for(const event of this.state.events){
      if(!('threadId' in event)||event.threadId!==threadId||!event.eventId||!wanted.has(event.eventId))continue;
      if(!agent||!found.has(event.eventId))found.set(event.eventId,event);
    }
    const keys=agent?[...wanted]:[...wanted].filter(id=>!found.has(id));
    if(keys.length){
      const file=this.requireDb().location();
      const rows=file?await rustRead<Array<{id:string;event:GatewayEvent}>>('event_details',{file,threadId,ids:keys,agent}):undefined;
      if(!rows)throw Object.assign(new Error('会话事件暂不可用，请稍后重试'),{statusCode:503});
      for(const {id,event} of rows)found.set(id,event);
    }
    return ids.flatMap(id=>found.has(id)?[found.get(id)!]:[]);
  }

  private archiveCodexEvent(event:GatewayEvent,payload?:string):void {
    if('threadId' in event&&event.threadId&&this.hiddenThreads.has(event.threadId))return;
    if(isThreadConversationEvent(event)||event.type==='turn.started')this.codexLiveHistory?.append(event,payload);
  }

  private archiveAgentEvent(event: GatewayEvent,encoded?:string): void {
    if (!("threadId" in event) || !event.threadId || !(threadAgent(event.threadId)!=='codex') ||
        !(isThreadConversationEvent(event) || event.type === 'turn.started')) return;
    const payload = encoded??JSON.stringify(event);
    const inserted=this.eventWrites().archiveAgent.run(event.eventId || payload, event.threadId, payload);
    if(inserted.changes)this.parsedHistory?.markDirty('agent_history',event.threadId);
  }

  async searchMessageEvents(query: string, limit = 200): Promise<GatewayEvent[]> {
    if (!query) return [];
    await this.flushEventsAsync(true);
    const file = this.requireDb().location();
    const events = file ? await rustRead<GatewayEvent[]>('event_search', { file, query, limit }) : undefined;
    if (!events) throw Object.assign(new Error('消息检索暂不可用，请稍后重试'), { statusCode: 503 });
    return events;
  }

  private async terminalHistoryQuery<T>(input: Record<string, unknown>): Promise<T> {
    const file = this.requireDb().location();
    const result = await rustRead<T>('terminal_history', { file, resident: !!this.streamWriter, ...input });
    if (result === undefined) {
      throw Object.assign(new Error('终端历史暂不可用，请稍后重试'), { statusCode: 503 });
    }
    return result;
  }

  async terminalEvents(limit = 500): Promise<GatewayEvent[]> {
    return await this.terminalHistoryQuery<GatewayEvent[]>({ kind: 'events', limit });
  }

  async terminalCommands(limit = 100, options: { includeOutput?: boolean; previewChars?: number } = {}): Promise<TerminalCommandHistory[]> {
    const commands = await this.terminalHistoryQuery<TerminalCommandHistory[]>({
      kind: 'commands',
      limit,
      includeOutput: options.includeOutput,
      previewChars: options.previewChars,
    });
    for (const command of commands) {
      restoreTerminalUtf16Field(command, 'output');
    }
    return commands;
  }

  async terminalCommandOutput(commandId: string, options: { offset?: number; limit?: number; stream?: "stdout" | "stderr" | "combined" } = {}): Promise<TerminalCommandOutputPage> {
    const result = await this.terminalHistoryQuery<TerminalCommandOutputPage | null>({
      kind: 'output',
      commandId,
      offset: options.offset,
      limit: options.limit,
      stream: options.stream,
    });
    if (result === null) {
      throw new Error("终端命令不存在");
    }
    return restoreTerminalUtf16Field(result, 'text');
  }

  private async withEventWriteBarrier<T>(operation:()=>Promise<T>):Promise<T>{
    const previous=this.eventBarrierTail;
    let releaseLock!:()=>void;
    const lock=new Promise<void>(resolve=>{releaseLock=resolve;});
    this.eventBarrierTail=lock;
    try{
      if(previous)await previous;
      let releaseBarrier!:()=>void;
      const barrier=new Promise<void>(resolve=>{releaseBarrier=resolve;});
      this.eventWriteBarrier=barrier;
      const deferred:PendingEventWrite[]=[];
      this.eventDeferred=deferred;
      try{
        await this.flushPendingEventsAsync();
        return await operation();
      }finally{
        if(this.eventDeferred===deferred)this.eventDeferred=undefined;
        if(this.eventWriteBarrier===barrier)this.eventWriteBarrier=null;
        if(deferred.length)this.pendingEvents.push(...deferred);
        releaseBarrier();
        if(this.pendingEvents.length)void this.flushPendingEventsAsync();
      }
    }finally{
      releaseLock();
      if(this.eventBarrierTail===lock)this.eventBarrierTail=null;
    }
  }

  async closeDanglingTerminalCommands(reason = "Gateway 已重启，原终端进程已关闭"): Promise<number> {
    if(this.recentEventsDirty)await this.reloadRecentEventsFromSqlite();
    const now = new Date().toISOString();
    const dangling = this.runningTerminalCommands();
    const appended:Extract<GatewayEvent,{type:"terminal.output"}>[]=dangling.map(record=>({
      type: "terminal.output",
      threadId: record.threadId,
      commandId: record.commandId,
      stream: "stderr",
      text: `\n[${reason}]\n`,
      status: "stopped",
      cwd: record.cwd,
      command: record.command,
      createdAt: now,
    }));
    if (appended.length > 0) {
      const db=this.requireDb();
      await this.withEventWriteBarrier(async()=>{
        if(this.db!==db)throw this.threadSaveClosedError();
        const result=await rustSidebarWrite({file:db.location(),action:'appendEvents',maxEvents,
          events:appended.map(event=>({type:event.type,threadId:event.threadId,payload:JSON.stringify(event)}))}).catch(()=>undefined) as {status?:unknown}|undefined;
        if(this.db!==db)throw this.threadSaveClosedError();
        if(result?.status==='ok'){
          this.publishCommittedEvents(appended.map(event=>({event})));
          this.durableEventInserts=0;
          return;
        }
        if(result?.status==='failed')throw Object.assign(new Error('终端命令状态写入未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
        // A lost acknowledgement may hide committed stop notices. Reloading
        // marks them stopped so a later startup does not append duplicates.
        let recoveryError:unknown;
        try{
          await this.reloadRecentEventsFromSqlite();
        }catch(error){recoveryError=error;}
        const error=Object.assign(new Error('终端命令状态写入未确认，请检查 cmc-write 和 state.sqlite'),{statusCode:503});
        if(recoveryError!==undefined){
          try{Object.defineProperty(error,'cause',{value:recoveryError,configurable:true,writable:true});}catch{}
        }
        throw error;
      });
    }
    return dangling.length;
  }

  // Stop accepting events before draining pending work, including events
  // deferred by a history replacement. Concurrent shutdown paths share it.
  shutdown():Promise<void>{
    return this.shutdownPromise??=Promise.resolve().then(async()=>{
      try{
        await this.withEventWriteBarrier(async()=>{
          if(this.shutdownWriteError)throw this.shutdownWriteError;
          if(this.durableEventInserts||this.state.events.length>=maxEvents)await this.trimLoadedEvents();
        });
      }finally{this.close();}
    });
  }

  close(): void {
    void this.childWriter?.close();this.childWriter=undefined;
    this.cancelEventFlushTimer();
    if(this.streamWriter||this.eventFlushPromise||this.eventWriteBarrier){
      // An in-flight batch has not been acknowledged yet. Writing later queued
      // rows synchronously here would commit them before that batch and can
      // lose or reorder the stream on shutdown; leave them uncommitted.
      const queued=this.pendingEvents.splice(0);
      if(this.eventDeferred)queued.push(...this.eventDeferred.splice(0));
      for(const entry of queued)entry.reject(Object.assign(new Error('StateStore 已关闭，事件尚未确认写入'),{code:'EVENT_WRITE_UNCERTAIN'}));
    }else{
      this.flushEvents();
    }
    this.streamWriter?.close();
    // The batch window can leave up to eventTrimEvery rows past maxEvents.
    if(this.db&&!this.streamWriter&&this.seedCodexHistory)try{this.trimEventRing();}catch{}
    this.dataVersionSql=undefined;
    this.readStateClock=undefined;this.readStatesCache=undefined;this.sidebarReads.clear();this.markBatch=undefined;this.threadSaveBatch=undefined;this.approvalTail=undefined;
    this.agentMetaSql=null;
    this.sidebarCache.current=undefined;this.taskMetaCache.current=undefined;
    this.agentMetaPayloads.clear();
    this.devicesByTokenHash.clear();this.deviceCertificates.clear();
    this.credentialRevision++;
    this.sessionUsage=null;
    this.db?.close();
    this.db = null;
    this.parsedHistory=null;this.codexLiveHistory=null;
    this.hostCursorGaps.clear();
    this.eventSql=null;
    this.threadSql=null;
    this.completionSql=null;
  }

  private initSchema(): void {
    this.db!.exec('CREATE TABLE IF NOT EXISTS upload_drafts (owner TEXT PRIMARY KEY, payload TEXT NOT NULL)');
    this.db!.exec('CREATE TABLE IF NOT EXISTS followups (id TEXT PRIMARY KEY,payload TEXT NOT NULL)');
    this.db!.exec("CREATE INDEX IF NOT EXISTS idx_followups_status ON followups(json_extract(payload,'$.status'))");
    this.db!.exec("CREATE INDEX IF NOT EXISTS idx_followups_sending_thread ON followups(json_extract(payload,'$.threadId')) WHERE json_extract(payload,'$.status')='sending'");
    const db = this.requireDb();
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        token_hash TEXT,
        revoked_at TEXT,
        user_agent TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_devices_token_hash ON devices(token_hash);
      CREATE TABLE IF NOT EXISTS device_certificates (device_id TEXT PRIMARY KEY, certificate TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pairings (
        code TEXT PRIMARY KEY,
        device_token TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        project_path TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hidden_threads (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS deleted_parents (id TEXT PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS clear_deleted_parent AFTER DELETE ON hidden_threads
        BEGIN DELETE FROM deleted_parents WHERE id=OLD.id; END;
      CREATE INDEX IF NOT EXISTS idx_threads_updated_at ON threads(updated_at);
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        rpc_id TEXT NOT NULL,
        method TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        turn_id TEXT,
        item_id TEXT,
        approval_id TEXT,
        approval_type TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_created_at ON approvals(created_at);
      CREATE TABLE IF NOT EXISTS host_event_cursors (
        scope TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        thread_id TEXT,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_thread_id ON events(thread_id);
      CREATE TABLE IF NOT EXISTS agent_history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_history_thread_seq ON agent_history(thread_id, seq);
    `);
  }

  private async loadSqliteState() {
    // Do not install a partial snapshot. A pipe failure is not an empty
    // database and must never trigger legacy import or drop access controls.
    type SnapshotRow =
      | ['devices', DeviceRow] | ['threads', ThreadRow]
      | ['approvals', ApprovalRow] | ['events', GatewayEvent]
      | ['certificates', [string,string]] | ['side', [string,string,number]] | ['hidden', string] | ['pin', string]
      | ['archived', {id:string;title:string;subagent:{parentThreadId:string}}]
      | ['historyGap', [number,number]];
    const state=emptyState(),hidden=new Set<string>(),pins=new Map<string,number>(),certificates=new Map<string,string>();
    const historyGapSeqs=new Map<number,number>();
    const parents=new Map<string,string>(),active=new Map<string,string>();
    const archived:Parameters<SessionTokenLedger['relateMany']>[0]=[];
    let received=0;
    const file=this.requireDb().location();
    const end=await rustRead<{rows:number;hasPairings:boolean;historyGaps?:boolean;historyGapSeqs?:boolean}>('state_snapshot',{file,historyGaps:true,historyGapSeqs:true},batch=>{
      for(const [kind,row] of batch as SnapshotRow[]){
        switch(kind){
          case 'devices': state.devices.push(rowToDevice(row)); break;
          case 'threads': state.threads.push(rowToThread(row)); break;
          case 'approvals': state.approvals.push(rowToApproval(row)); break;
          case 'events': state.events.push(row); break;
          case 'hidden': hidden.add(row); break;
          case 'pin': pins.set(row,pins.size+1); break;
          case 'certificates': certificates.set(row[0],row[1]); break;
          case 'side':
            parents.set(row[0],row[1]);
            if(row[2])active.set(row[1],row[0]);
            break;
          case 'archived':
            archived.push({threadId:row.id,parentThreadId:row.subagent.parentThreadId,name:row.title,agent:threadAgent(row.id)});
            break;
          case 'historyGap':
            if(!Array.isArray(row)||!Number.isSafeInteger(row[0])||row[0]<0||!Number.isSafeInteger(row[1])||row[1]<=0||historyGapSeqs.has(row[0]))throw Error('未知的网关状态记录');
            historyGapSeqs.set(row[0],row[1]);
            break;
          default: throw Error('未知的网关状态记录');
        }
      }
      received+=batch.length;
    });
    if(!end||end.rows!==received||typeof end.hasPairings!=='boolean')throw Error('未能完整读取网关数据库，请检查 cmc-read 和 state.sqlite');
    const seqs=end.historyGapSeqs===true?historyGapSeqs:undefined;
    if(seqs&&[...seqs.keys()].some(index=>index>=state.events.length))throw Error('未能完整读取网关数据库，请检查 cmc-read 和 state.sqlite');
    return {state,hidden,pins,parents,active,certificates,archived,hasPairings:end.hasPairings,historyGapSeqs:seqs};
  }

  private async loadLegacyJsonState(): Promise<PersistentState | null> {
    try {
      const raw = await fs.readFile(legacyJsonPath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistentState>;
      return normalizeState(parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  private async importLegacyState(state:PersistentState):Promise<boolean> {
    return runSqliteWrite('stateStore.importLegacy',()=>{
      const db=this.requireDb();
      const rememberSource=db.prepare("INSERT OR IGNORE INTO thread_sources (thread_id,source) VALUES (?,?)");
      const insertDevice = db.prepare(`
        INSERT INTO devices (id, name, first_seen_at, last_seen_at, token_hash, revoked_at, user_agent)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const insertPairing = db.prepare(`
        INSERT INTO pairings (code, device_token, expires_at, created_at)
        VALUES (?, ?, ?, ?)
      `);
      const insertThread = db.prepare(`
        INSERT INTO threads (id, project_path, title, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const insertSubagent = db.prepare(`INSERT INTO thread_subagents (thread_id, payload) VALUES (?, ?)`);
      const insertApproval = db.prepare(`
        INSERT INTO approvals (id, rpc_id, method, thread_id, turn_id, item_id, approval_id, approval_type, title, detail, status, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertEvent=this.eventWrites().insert;
      db.exec("BEGIN IMMEDIATE");
      try {
        // The initial read, the legacy file read and this write are separate
        // operations. Check again under the writer lock before inserting anything.
        const existing=db.prepare(`
          SELECT 1 WHERE EXISTS(SELECT 1 FROM devices) OR EXISTS(SELECT 1 FROM pairings)
            OR EXISTS(SELECT 1 FROM threads) OR EXISTS(SELECT 1 FROM approvals)
            OR EXISTS(SELECT 1 FROM events)
        `).get();
        if(existing){
          db.exec("ROLLBACK");
          return false;
        }
        for(const thread of state.threads)if(thread.source)rememberSource.run(thread.id,thread.source);
        for (const device of state.devices) {
          insertDevice.run(
            device.id,
            device.name,
            device.firstSeenAt,
            device.lastSeenAt,
            device.tokenHash ?? null,
            device.revokedAt ?? null,
            device.userAgent ?? null,
          );
        }
        for (const pairing of state.pairings) {
          insertPairing.run(pairing.code, pairing.deviceToken, pairing.expiresAt, pairing.createdAt);
        }
        for (const thread of state.threads) {
          insertThread.run(thread.id, thread.projectPath ?? null, thread.title, thread.status, thread.createdAt, thread.updatedAt);
          const cleanedSubagent=cleanSubagent(thread.subagent);
          if (cleanedSubagent) insertSubagent.run(thread.id, JSON.stringify(cleanedSubagent));
        }
        for (const approval of state.approvals) {
          insertApproval.run(
            approval.id,
            JSON.stringify(approval.rpcId),
            approval.method,
            approval.threadId,
            approval.turnId ?? null,
            approval.itemId ?? null,
            approval.approvalId ?? null,
            approval.approvalType,
            approval.title,
            approval.detail ?? null,
            approval.status,
            approval.createdAt,
            approval.resolvedAt ?? null,
          );
        }
        for (const event of state.events) {
          insertEvent.run(event.type, "threadId" in event ? event.threadId ?? null : null, JSON.stringify(event));
        }
        db.exec("COMMIT");
        return true;
      } catch (error) {
        if(db.isTransaction)try{db.exec("ROLLBACK");}catch{}
        throw error;
      }
    });
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new Error("StateStore 未加载");
    }
    return this.db;
  }

  private runningTerminalCommands(): {commandId:string;threadId:string;cwd?:string;command?:string}[] {
    type RestartRecord={commandId:string;threadId:string;cwd?:string;command?:string;status:TerminalCommandHistory['status']};
    const grouped=new Map<string,RestartRecord>();
    for(const event of this.state.events){
      if(event.type!=='terminal.output'||!event.threadId.startsWith('terminal:'))continue;
      const commandId=event.commandId??event.threadId.slice('terminal:'.length);
      const record:RestartRecord=grouped.get(commandId)??{commandId,threadId:event.threadId,status:'unknown'};
      record.cwd=event.cwd??record.cwd;
      record.command=event.command??record.command;
      record.status=statusFromEvent(event,record.status);
      grouped.set(commandId,record);
    }
    const running:{commandId:string;threadId:string;cwd?:string;command?:string}[]=[];
    for(const record of grouped.values())if(record.status==='running')running.push({commandId:record.commandId,threadId:record.threadId,cwd:record.cwd,command:record.command});
    return running;
  }
}

export function stateStorePath(): string {
  return sqlitePath();
}

export function legacyStateStorePath(): string {
  return legacyJsonPath();
}

function emptyState(): PersistentState {
  return {
    devices: [],
    pairings: [],
    approvals: [],
    threads: [],
    events: [],
  };
}

function normalizeState(parsed: Partial<PersistentState>): PersistentState {
  return {
    devices: parsed.devices ?? [],
    pairings: parsed.pairings ?? [],
    approvals: parsed.approvals ?? [],
    threads: parsed.threads ?? [],
    events: parsed.events ?? [],
  };
}

function hasState(state: PersistentState): boolean {
  return state.devices.length > 0 ||
    state.pairings.length > 0 ||
    state.approvals.length > 0 ||
    state.threads.length > 0 ||
    state.events.length > 0;
}

function isThreadConversationEvent(event: GatewayEvent): boolean {
  return event.type === 'tool.started' || event.type === 'tool.output' || event.type === 'tool.completed' || event.type === "reasoning.summary" || event.type === "plan.updated" || event.type === "thread.started" ||
    event.type === "user.message" ||
    event.type === "message.delta" ||
    event.type === "approval.requested" ||
    event.type === "file.changed" ||
    event.type === "diff.updated" ||
    event.type === "warning" ||
    event.type === "error" ||
    event.type === "turn.started" || event.type === "turn.completed";
}

function statusFromEvent(event: Extract<GatewayEvent, { type: "terminal.output" }>, current: TerminalCommandHistory["status"]): TerminalCommandHistory["status"] {
  if (event.status) {
    return event.status;
  }
  if (event.text.includes("[stopped]") || event.text.includes("已请求停止命令")) {
    return "stopped";
  }
  if (event.text.includes("已终止")) {
    return "timeout";
  }
  if (event.text.includes("[启动失败]") || event.text.includes("[signal ") || event.text.includes("[exit 1]")) {
    return "error";
  }
  if (event.text.includes("[exit 0]")) {
    return "completed";
  }
  return current === "unknown" ? "running" : current;
}

// A JS slice can split a surrogate pair. Rust sends those exact UTF-16 code
// units beside the string fields; rebuild them into a JS string here.
function restoreTerminalUtf16Field<T extends object>(record: T, field: string): T {
  const fields = record as Record<string, unknown>;
  const units = fields[`${field}Utf16`];
  if (units === undefined) return record;
  if (!Array.isArray(units) || !units.every((unit) => typeof unit === 'number' && Number.isInteger(unit) && unit >= 0 && unit <= 0xffff)) {
    throw Object.assign(new Error('终端历史暂不可用，请稍后重试'), { statusCode: 503 });
  }
  let text = '';
  for (let index = 0; index < units.length; index += 8192) {
    text += String.fromCharCode(...(units.slice(index, index + 8192) as number[]));
  }
  delete fields[`${field}Utf16`];
  fields[field] = text;
  return record;
}

function publicDevice(device: Device): Device {
  const { tokenHash: _tokenHash, ...publicRecord } = device;
  return publicRecord;
}

function rowToDevice(row: DeviceRow): Device {
  return {
    id: row.id,
    name: row.name,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    tokenHash: row.token_hash ?? undefined,
    revokedAt: row.revoked_at ?? undefined,
    userAgent: row.user_agent ?? undefined,
  };
}

const SUBAGENT_FIELD_LIMITS: ReadonlyArray<readonly [keyof NonNullable<ThreadRecord["subagent"]>, number]> = [
  ['parentThreadId', 256],
  ['nickname', 128],
  ['role', 64],
  ['task', 128],
  ['harness', 128],
  ['model', 512],
  ['effort', 80],
];

/** Keep only bounded display fields of native subagent metadata, whether it arrives from a host notice or a stored payload. */
function cleanSubagent(value: unknown): ThreadRecord["subagent"] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, limit] of SUBAGENT_FIELD_LIMITS) {
    const field = (value as Record<string, unknown>)[key];
    if (typeof field !== 'string') continue;
    const cleaned = field.replace(/[\u0000-\u001f]/g, '').trim().slice(0, limit);
    if (cleaned) out[key] = cleaned;
  }
  return Object.keys(out).length ? (out as ThreadRecord["subagent"]) : undefined;
}

function parseSubagentPayload(raw: unknown): ThreadRecord["subagent"] | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    return cleanSubagent(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function rowToThread(row: ThreadRow): ThreadRecord {
  const subagent=parseSubagentPayload(row.subagent_payload);
  // Base row mapping is shared with the desktop sidecar (harnessReader);
  // the gateway keeps the raw title/status/empty path and adds its own
  // source/subagent fields on top.
  return {
    ...gatewayThreadRowBase(row),
    ...(row.source?{source:row.source}:{}),
    ...(subagent?{subagent}:{}),
  };
}

function rowToApproval(row: ApprovalRow): PendingApproval {
  return {
    id: row.id,
    rpcId: JSON.parse(row.rpc_id) as number | string,
    method: row.method,
    threadId: row.thread_id,
    turnId: row.turn_id ?? undefined,
    itemId: row.item_id ?? undefined,
    approvalId: row.approval_id ?? undefined,
    approvalType: row.approval_type,
    title: row.title,
    detail: row.detail ?? undefined,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? undefined,
  };
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function createPairingCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let index = 0; index < 6; index += 1) {
    code += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return code;
}

/**
 * Look up a thread on StateStore via O(1) in-memory indexes, falling back to
 * `store.threads?.find` when callers or tests pass partial store mocks.
 */
export function lookupStoreThread(
  store: Partial<Pick<StateStore, "visibleThread" | "cachedThread" | "threads">>,
  threadId: string | undefined,
  includeCached = false,
): ThreadRecord | undefined {
  if (!threadId) return undefined;
  if (typeof store.visibleThread === "function") {
    return store.visibleThread(threadId) ?? (includeCached ? store.cachedThread?.(threadId) : undefined);
  }
  return (includeCached ? store.cachedThread?.(threadId) : undefined)
    ?? store.threads?.find((thread) => thread.id === threadId);
}
