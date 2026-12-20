import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';
import {piConfigStamp} from './piProviderStore.js';
import {PI_SHELL_LEASE_ENV} from './piShellLease.js';
import {closePiShellLeaseBroker,piShellLeaseChildEnv} from './piShellLeaseBroker.js';

export type PiRpcWorkspace={root:string;write:boolean;localWritablePaths?:string[]};

// Pi user sessions run on the native RPC protocol, driven by Pi's OWN RpcClient
// instead of a hand-rolled JSONL client or the pi-acp adapter.
//
// Why not pi-acp 0.0.34: it resolves session/prompt only at agent_settled (the
// gateway cannot tell "accepted" from "finished"), has no steer/follow_up/
// clear_queue while a turn runs, drops thinking deltas and bash streaming, and
// funnels extension select/confirm through the permission channel where a
// full-access preset auto-answers them.
//
// Why not a custom client: @earendil-works/pi-coding-agent 1.4.0 already exports
// RpcClient with typed prompt/steer/followUp/clearQueue/abort/compact/
// setThinkingLevel/getSessionStats/onEvent. Reimplementing its framing,
// correlation and process handling would only add bugs.
//
// One long-lived process per conversation (pooled), reaped when idle.

export interface PiRpcHandles{
  client:any;
  /** Native session file/id as Pi reports it, when known. */
  sessionId?:string;
  /**
   * Detach THIS consumer. On a pooled conversation it never stops the process:
   * another consumer may still be streaming from it. An ephemeral probe has a
   * single owner, so there it also stops the process.
   */
  close():Promise<void>;
  /** Mark a turn this connection must not be evicted or reaped for. */
  beginTurn():void;
  endTurn():void;
  /**
   * Declare that this consumer is blocked inside a same-pool subagent wait
   * (tool events do this automatically; this is the explicit caller seam).
   * While set, the pool counts the entry as a non-progress holder for the
   * deadlock admission check.
   */
  setWaitingForSubagent(waiting:boolean,toolCallId?:string):void;
  readonly waitingForSubagent:boolean;
  /** A blocking extension dialog is on screen. */
  holdDialog():void;
  releaseDialog():void;
  readonly idleFor:number;
  readonly exited:boolean;
  readonly busy:boolean;
}

interface PoolEntry{
  client:any;key:string;lastActivity:number;closed:boolean;sessionId?:string;configStamp:string;
  // Real lifecycle, driven by Pi's own events. The previous version treated
  // "no event for 15 minutes" as idle, which is exactly what a long bash call
  // or a 20-minute tool run looks like — it killed live user tasks.
  streaming:boolean;retrying:boolean;compacting:boolean;
  /** Turns the caller announced but Pi has not settled yet. */
  heldTurns:number;
  /** Extension dialogs waiting for a human answer. */
  dialogs:number;
  /** Tool calls currently blocked waiting for a same-pool subagent result. */
  waitingTools:Set<string>;
  /** Queue key this entry was reserved to evict, so no second waiter reuses it. */
  reservedForEviction?:string;
  ephemeral:boolean;
  listeners:Set<(event:any)=>void>;
  /** The client.onEvent bridge is installed once; re-attaching must not stack it. */
  wired:boolean;
}

const configuredIdleMs=Number(process.env.PI_RPC_IDLE_MS);
const IDLE_MS=configuredIdleMs||15*60*1000;
const BURST_IDLE_MS=configuredIdleMs||5*60*1000;
/**
 * Pool thresholds are read from the environment at use time (not frozen at
 * import) so an operator/test can retune without restarting module state:
 *   PI_RPC_MAX_SESSIONS       live+starting connections (5 ordinary, 10 delegated)
 *   PI_RPC_SLOT_WAIT_MS       how long a queued acquire waits (default 5000)
 *   PI_RPC_MAX_QUEUE          FIFO queue length cap (default 16)
 *   PI_RPC_MIN_PROGRESS_SLOTS slots kept free for subagent-progress work
 *                             while every busy holder waits on a child (default 1)
 */
export function piPoolMaxSessions(scope=process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE??''):number{
  const value=Number(process.env.PI_RPC_MAX_SESSIONS);
  if(Number.isInteger(value)&&value>0)return value;
  return scope==='subagents'||scope.startsWith('subagents-rev-')?10:5;
}
export function piPoolSlotWaitMs():number{const value=Number(process.env.PI_RPC_SLOT_WAIT_MS);return Number.isFinite(value)&&value>0?value:5_000;}
export function piPoolMaxQueue():number{const value=Number(process.env.PI_RPC_MAX_QUEUE);return Number.isInteger(value)&&value>=0?value:16;}
export function piPoolMinProgressSlots():number{const value=Number(process.env.PI_RPC_MIN_PROGRESS_SLOTS);const slots=Number.isInteger(value)&&value>=0?value:1;return Math.min(slots,Math.max(0,piPoolMaxSessions()-1));}

interface SlotWaiter{
  key:string;progress:boolean;waitMs:number;deadline:number;signal?:AbortSignal;
  settled:boolean;timer?:ReturnType<typeof setTimeout>;onAbort?:()=>void;
  resolve:(evictable?:PoolEntry)=>void;reject:(error:Error)=>void;
}
type Admission={kind:'admit';evictable?:PoolEntry}|{kind:'deadlock';error:Error}|{kind:'blocked'};
/** FIFO slot queue. Fairness: only the head may be granted, and each pump grants at most one waiter. */
const slotQueue:SlotWaiter[]=[];
/** Starts granted a slot but not yet registered in `entries`; counted against capacity so a grant is a real reservation. */
const admittedStarts=new Set<string>();

function abortSlotError():Error{const error=Error('Pi 槽位等待已取消');error.name='AbortError';return error;}
function slotTimeoutError(waitMs:number):Error{return Error(`Pi 连接已满（${piPoolMaxSessions()} 个会话都在运行），排队等待 ${waitMs}ms 超时，请稍后再试`);}
function slotQueueFullError():Error{return Error(`Pi 连接已满（等待队列已满，上限 ${piPoolMaxQueue()}），请稍后再试`);}
function isWaitingForSubagent(entry:PoolEntry):boolean{return entry.waitingTools.size>0;}
function deadlockError(busy:PoolEntry[],reserve:boolean):Error{
  const relations=busy.map(entry=>entry.key).join('、');
  return Error(reserve
    ?`Pi 连接池同池死锁防护：当前 ${busy.length} 个运行中会话都在等待子任务完成，为子任务保留可推进槽位，拒绝占用最后一格的新请求。阻塞关系（等待方）：${relations}。请等待任一子任务完成或会话释放后重试`
    :`Pi 连接池同池死锁：${piPoolMaxSessions()} 个会话都在等待子任务完成且无可推进槽位，阻塞关系（等待方）：${relations}。新请求无法推进，已拒绝而非无限排队`);
}
/** Pi tool names that block the parent turn until a subagent settles. */
export function isPiSubagentWaitTool(name:unknown):boolean{
  return typeof name==='string'&&/cross_harness_(batch_)?wait(?:$|[^a-z])/i.test(name);
}
function findEvictable():PoolEntry|undefined{
  const live=[...entries.values()].filter(entry=>!entry.closed&&!entry.reservedForEviction);
  return live.filter(entry=>!entry.ephemeral&&!isBusy(entry)).sort((a,b)=>a.lastActivity-b.lastActivity)[0]
    ??live.filter(entry=>entry.ephemeral).sort((a,b)=>a.lastActivity-b.lastActivity)[0];
}
function evaluateAdmission(waiter:SlotWaiter):Admission{
  const live=[...entries.values()].filter(entry=>!entry.closed);
  const busy=live.filter(isBusy);
  const allBusyWaiting=busy.length>0&&busy.every(isWaitingForSubagent);
  const admitted=[...admittedStarts].filter(key=>key!==waiter.key).length;
  const free=piPoolMaxSessions()-(live.length+admitted);
  if(free>0){
    // Taking the last free slot while every busy holder waits on a child would
    // leave no slot in which that child could ever run. Idle/evictable entries
    // still count as fallback progress capacity (a child may evict them), so
    // the reserve only bites when nothing evictable remains.
    const hasEvictableFallback=live.some(entry=>!entry.reservedForEviction&&((!entry.ephemeral&&!isBusy(entry))||entry.ephemeral));
    if(!waiter.progress&&free<=piPoolMinProgressSlots()&&allBusyWaiting&&!hasEvictableFallback){
      return {kind:'deadlock',error:deadlockError(busy,true)};
    }
    return {kind:'admit'};
  }
  const evictable=findEvictable();
  if(evictable)return {kind:'admit',evictable};
  if(allBusyWaiting)return {kind:'deadlock',error:deadlockError(busy,false)};
  return {kind:'blocked'};
}
function settleWaiter(waiter:SlotWaiter,error?:Error,evictable?:PoolEntry){
  if(waiter.settled)return;
  waiter.settled=true;
  const index=slotQueue.indexOf(waiter);if(index>=0)slotQueue.splice(index,1);
  if(waiter.timer)clearTimeout(waiter.timer);
  if(waiter.signal&&waiter.onAbort)waiter.signal.removeEventListener('abort',waiter.onAbort);
  if(error)waiter.reject(error);else waiter.resolve(evictable);
}
/** Wake at most one queued waiter per call: the head, only when it can actually start. */
function pumpSlotQueue(){
  while(slotQueue.length){
    const head=slotQueue[0];
    if(head.settled){slotQueue.shift();continue;}
    if(head.signal?.aborted){slotQueue.shift();settleWaiter(head,abortSlotError());continue;}
    if(Number.isFinite(head.deadline)&&Date.now()>=head.deadline){slotQueue.shift();settleWaiter(head,slotTimeoutError(head.waitMs));continue;}
    const verdict=evaluateAdmission(head);
    if(verdict.kind==='deadlock'){slotQueue.shift();settleWaiter(head,verdict.error);continue;}
    if(verdict.kind==='blocked')return;
    slotQueue.shift();
    admittedStarts.add(head.key);
    if(verdict.evictable)verdict.evictable.reservedForEviction=head.key;
    settleWaiter(head,undefined,verdict.evictable);
    return;
  }
}
function releaseAdmission(key:string){
  if(admittedStarts.delete(key))pumpSlotQueue();
}
function releaseGrantedSlot(key:string,evictable?:PoolEntry){
  if(evictable&&evictable.reservedForEviction===key)evictable.reservedForEviction=undefined;
  if(admittedStarts.delete(key))pumpSlotQueue();
}
const entries=new Map<string,PoolEntry>();
/** Starts in flight, so two acquires of one key share a single process. */
const starting=new Map<string,Promise<PoolEntry>>();
/** Entries started but not yet registered in `entries` (awaiting getState); tracked so closeAllPiRpc can stop them too. */
const inflightEntries=new Set<PoolEntry>();
let reaper:ReturnType<typeof setInterval>|undefined;

/**
 * A connection is busy when Pi is running something or a consumer still owns
 * it. `listeners.size>0` matters: the caller that issued the prompt holds its
 * subscription until the turn settles, so an accepted-but-not-yet-started
 * prompt is covered too.
 */
function isBusy(entry:PoolEntry){
  return entry.streaming||entry.retrying||entry.compacting||entry.heldTurns>0||entry.dialogs>0||entry.listeners.size>0;
}

function key(cwd:string,session?:string,peer?:string){
  // The peer binding is part of the identity of the process: a session opened as
  // one CrossHarness child must never be reused for another child or for a
  // plain session, or one task's sibling scope would answer for another's.
  return `${path.resolve(cwd).toLowerCase()}::${session||'new'}${peer?`::peer:${peer}`:''}`;
}

async function loadPiModule(purpose:'full'|'catalog'|'client'='full'){
  // Pi is installed beside the harness, not in this gateway's node_modules.
  const root=process.env.PI_CODING_AGENT_DIR||path.join(process.env.USERPROFILE||process.env.HOME||'','.pi','agent');
  const candidates=[
    path.join(path.dirname(root),'..','.codex','tools','harnesses','pi','node_modules','@earendil-works','pi-coding-agent'),
    path.join(process.env.USERPROFILE||process.env.HOME||'','.codex','tools','harnesses','pi','node_modules','@earendil-works','pi-coding-agent'),
  ];
  for(const candidate of new Set(candidates)){
    try{
      // The package barrel eagerly imports the interactive UI, tools and
      // RPC client. A directory read needs just these two native exports.
      if(purpose==='client'){
        // Opening an RPC process requires no interactive UI, model registry
        // or tool definitions from the full SDK entry point.
        const client=path.join(candidate,'dist','modes','rpc','rpc-client.js');
        if(existsSync(client)){
          const module=await import(pathToFileURL(client).href);
          if(typeof module.RpcClient==='function')return {module,root:candidate,cliPath:path.join(candidate,'dist','cli.js')};
        }
      }
      if(purpose==='catalog'){
        const core=path.join(candidate,'dist','core');
        const [runtime,settings]=await Promise.all(['model-runtime.js','settings-manager.js']
          .map(file=>import(pathToFileURL(path.join(core,file)).href))).catch(()=>[]);
        if(runtime?.ModelRuntime&&settings?.SettingsManager)return {
          module:{ModelRuntime:runtime.ModelRuntime,SettingsManager:settings.SettingsManager},
          root:candidate,cliPath:path.join(candidate,'dist','cli.js'),
        };
      }
      const entry=path.join(candidate,'dist','index.js');
      const module=await import(pathToFileURL(entry).href);
      if(typeof module.RpcClient==='function')return {module,root:candidate,cliPath:path.join(candidate,'dist','cli.js')};
    }catch{/* try the next location */}
  }
  throw Error('未找到 Pi 原生 RPC 组件，请检查 Pi 安装');
}

let loaded:{module:any;root:string;cliPath:string}|undefined;

export async function piRpcModule(){
  loaded??=await loadPiModule();
  return loaded;
}
export function piCatalogModule(){
  if(loaded?.module?.ModelRuntime&&loaded.module.SettingsManager)return loaded;
  return loadPiModule('catalog');
}

/**
 * Test seam: install a stand-in Pi module so pool lifecycle (capacity, reaping,
 * lease sharing) can be exercised without spawning real Pi processes. Passing
 * undefined restores normal resolution.
 */
export function setPiRpcModuleForTest(value:{module:any;root:string;cliPath:string}|undefined){
  loaded=value;
}

/**
 * Test seam for the peer extension path, so the injection contract can be
 * checked without a built dist next to the sources under test.
 */
export function setPiPeerExtensionForTest(value:string|undefined){
  peerExtensionOverride=value;
}

// Pi's own RpcClient spawns a bare "node", which only resolves when the PATH of
// whatever started the gateway happens to include it (a Start-Process launch
// does not). Put this process's own node directory first so the child always
// resolves, without forking the official client.
function ensureNodeOnPath(){
  const directory=path.dirname(process.execPath);
  const current=process.env.PATH||'';
  if(current.split(path.delimiter).some(entry=>path.resolve(entry||'.').toLowerCase()===path.resolve(directory).toLowerCase()))return;
  process.env.PATH=[directory,current].filter(Boolean).join(path.delimiter);
}

/**
 * Point the opencode-pi extension at the OpenCode binary this machine already has.
 *
 * The extension shells out to a bare `opencode`, which is not on PATH when the
 * gateway is started from a service or a Start-Process launch, so every
 * opencode-cli model failed with "spawn opencode ENOENT". The extension honours
 * OPENCODE_PI_BIN, so give it the harness binary the gateway itself uses.
 */
function ensureOpencodeBinary(){
  if(process.env.OPENCODE_PI_BIN)return;
  const candidates=[
    path.join(process.env.USERPROFILE||process.env.HOME||'','.codex','tools','harnesses','opencode','opencode.exe'),
    path.join(process.env.USERPROFILE||process.env.HOME||'','.codex','tools','harnesses','opencode','opencode'),
  ];
  // This module is ESM: a bare require() here throws and the catch would hide it,
  // which is exactly how the first version silently did nothing.
  const statSync=createRequire(import.meta.url)('node:fs').statSync as (value:string)=>unknown;
  const found=candidates.find(candidate=>{
    try{statSync(candidate);return true;}catch{return false;}
  });
  if(found)process.env.OPENCODE_PI_BIN=found;
}

let ephemeralCounter=0;
let peerExtensionOverride:string|undefined;

/** Open or reuse the RPC client for one conversation. */
export async function acquirePiRpc(options:{
  cwd:string;
  session?:string;
  provider?:string;
  model?:string;
  env?:Record<string,string>;
  args?:string[];
  /**
   * The gateway-verified child session id when this Pi session is a local
   * CrossHarness child task. It is the only source of the sibling-messaging
   * identity: the model never supplies it, and without it the peer tools are
   * not loaded at all. `proof` is the host-minted per-session proof the
   * extension presents as a header; it is stable per child id.
   */
  peer?:{childId:string;proof?:string;askParent?:boolean};
  workspace?:PiRpcWorkspace;
  /**
   * Local (non-remote) read-only mode: the Pi workspace extension is loaded
   * as a tool_call gate and mutating tools are excluded at the CLI level.
   * Extension discovery stays on, so configured provider extensions (e.g.
   * opencode-pi / muse) still load. Pooled separately from full sessions.
   */
  readOnly?:boolean;
  /** A throwaway process (catalog probes) that no conversation may reuse. */
  ephemeral?:boolean;
  /** Cancel a queued slot wait; an aborted waiter never starts. */
  signal?:AbortSignal;
  /** Slot-wait deadline override (ms); default PI_RPC_SLOT_WAIT_MS. */
  waitMs?:number;
  /**
   * This acquire is progress work a waiting parent depends on (a same-pool
   * subagent child). It may use the reserved progress slot that a regular
   * parent-capable acquire is refused. Callers supply this explicitly for real
   * delegated/workflow children; holding a peer binding alone is not progress
   * work because ordinary gateway sessions also carry one.
   */
  progress?:boolean;
  /** This session will block waiting for a same-pool subagent; never treated as progress work. */
  waitingForSubagent?:boolean;
  onEvent:(event:any)=>void;
}):Promise<PiRpcHandles>{
  if(options.signal?.aborted)throw abortSlotError();
  // One process per conversation. Keying by cwd alone made every new Pi thread
  // share the previous thread's live process, so a second thread's prompt was
  // rejected with "Agent is already processing" while the first kept streaming.
  const peerKey=options.peer?.childId;
  const baseKey=key(options.cwd,options.session,peerKey);
  const scopeKey=`${options.workspace?`::workspace:${JSON.stringify(options.workspace)}`:''}${options.readOnly?'::readonly:1':''}${options.progress&&!options.workspace&&!options.readOnly?'::child-shell':''}`;
  const cacheKey=options.ephemeral?`ephemeral:${++ephemeralCounter}`:baseKey+scopeKey;
  const configStamp=piConfigStamp();
  let existing=entries.get(cacheKey);
  if(existing&&!existing.closed&&existing.configStamp!==configStamp){
    if(isBusy(existing))throw Error('Pi 模型配置已改变，请等待当前轮完成后重试');
    await closeEntry(existing);existing=undefined;
  }
  if(existing&&!existing.closed){
    existing.lastActivity=Date.now();
    // A second consumer on the same conversation shares the stream; the caller
    // adds its own listener through onEvent wiring below.
    return handle(existing,attach(existing,options.onEvent));
  }
  // Two acquires for one conversation must share one start: without this both
  // callers saw an empty cache, both spawned a process, and the second
  // entries.set() orphaned the first child forever.
  const pending=starting.get(cacheKey);
  if(pending){
    const entry=await pending;
    if(options.signal?.aborted)throw abortSlotError();
    return handle(entry,attach(entry,options.onEvent));
  }
  // Register the shared promise BEFORE starting work, so a second caller that
  // arrives while reserveSlot/start is still awaiting joins this start instead
  // of beginning its own.
  let settleStart!:{resolve:(entry:PoolEntry)=>void;reject:(error:unknown)=>void};
  const started=new Promise<PoolEntry>((resolve,reject)=>{settleStart={resolve,reject};});
  // A failed start is reported to every joiner; when there is no joiner the
  // rejection is still marked handled so it cannot crash the process.
  void started.catch(()=>{});
  starting.set(cacheKey,started);
  try{
    const entry=await startEntry(cacheKey,configStamp,options);
    inflightEntries.delete(entry);
    if(entry.closed)throw Error('Pi 连接池关闭，启动已取消');
    // Attach before exposing the entry: an unclaimed client looks idle to
    // the next waiter, even while its first caller is still starting.
    const listener=attach(entry,options.onEvent);
    entries.set(cacheKey,entry);
    admittedStarts.delete(cacheKey);
    startReaper();
    settleStart.resolve(entry);
    return handle(entry,listener);
  }catch(error){
    // Belt-and-braces: no start failure path (including a throwing RpcClient
    // constructor before an entry exists) may leak the slot reservation.
    releaseAdmission(cacheKey);
    settleStart.reject(error);
    throw error;
  }finally{
    starting.delete(cacheKey);
  }
}

async function startEntry(cacheKey:string,configStamp:string,options:Parameters<typeof acquirePiRpc>[0]):Promise<PoolEntry>{
  await reserveSlot(cacheKey,options);
  // A reservation may have left another free slot behind; let the next waiter in.
  pumpSlotQueue();
  ensureNodeOnPath();
  ensureOpencodeBinary();
  let loadedModule:{module:any;root:string;cliPath:string};
  try{loadedModule=loaded??await loadPiModule('client');}catch(error){releaseAdmission(cacheKey);throw error;}
  // Shutdown may have revoked the reservation during slot or module loading.
  if(!admittedStarts.has(cacheKey))throw Error('Pi 连接池关闭，启动已取消');
  const {module,cliPath}=loadedModule;
  // Only delegated/workflow local Pi children get the shell lease binding;
  // ordinary user sessions and non-local workspace sessions stay unrestricted.
  const shellLease=options.progress===true&&!options.ephemeral&&!options.workspace&&!options.readOnly
    ?await piShellLeaseChildEnv(loadedModule.root)
    :'';
  const peerExtension=peerExtensionOverride??fileURLToPath(new URL('../../dist/services/piPeerExtension.js',import.meta.url));
  const workspaceExtension=fileURLToPath(new URL('../../dist/services/piWorkspaceExtension.js',import.meta.url));
  // A peer session must not silently start without its tools: the identity was
  // granted by the host, so a missing build is an error, not a fallback.
  if(options.peer&&!existsSync(peerExtension)){releaseAdmission(cacheKey);throw Error('缺少 Pi peer 扩展，请重新构建网关');}
  if(options.workspace&&!existsSync(workspaceExtension)){releaseAdmission(cacheKey);throw Error('缺少 Pi 远程工作区扩展，请重新构建网关');}
  if(options.readOnly&&!options.workspace&&!existsSync(workspaceExtension)){releaseAdmission(cacheKey);throw Error('缺少 Pi 只读扩展，请重新构建网关');}
  // Local providers (e.g. opencode-pi) are extensions. Keep provider discovery
  // for local tasks, with the workspace extension enforcing a tool allowlist.
  const localWrites=options.workspace?.localWritablePaths;
  const workspaceArgs=options.workspace?[
    '--no-approve','--no-builtin-tools',...(localWrites?[]:['--no-extensions']),'--no-mcp',
    '--no-skills','--no-prompt-templates','--no-context-files','--no-themes',
    '--extension',workspaceExtension,
  ]:[];
  // Local read-only: keep extension discovery ON (configured providers such
  // as opencode-pi/muse must load — --no-extensions would drop them), but
  // remove every mutating/indirect tool at selection time and let the
  // extension's tool_call gate fail-close anything that still reaches it.
  const readOnlyArgs=options.readOnly&&!options.workspace?[
    '--no-mcp','--exclude-tools','write,edit,bash,powershell,codemode,tool_search',
    '--extension',workspaceExtension,
  ]:[];
  const environment:Record<string,string>={
    ...(options.env??{}),
    ...(process.env.OPENCODE_PI_BIN?{OPENCODE_PI_BIN:process.env.OPENCODE_PI_BIN}:{}),
    // Per-child only: the gateway's own environment is never touched, so no
    // other session or pooled process can inherit this identity.
    ...(options.peer?{CODEX_MOBILE_CONTROL_PEER_CHILD_ID:options.peer.childId,CODEX_MOBILE_CONTROL_ASK_PARENT:options.peer.askParent?'1':'0',...(options.peer.proof?{CODEX_MOBILE_CONTROL_PEER_PROOF:options.peer.proof}:{})}:{}),
    CODEX_MOBILE_CONTROL_PI_LOCAL_WRITES:localWrites?JSON.stringify(localWrites):'',
    ...(options.workspace?{
      CODEX_MOBILE_CONTROL_PI_WORKSPACE:options.workspace.root,
      CODEX_MOBILE_CONTROL_PI_WORKSPACE_WRITE:options.workspace.write?'1':'0',
    }:{}),
    // Always explicit: RpcClient spreads process.env under these values, so
    // a stray gateway env must never flip a full session read-only or a
    // read-only session back to full.
    CODEX_MOBILE_CONTROL_PI_READONLY:options.readOnly?'1':'0',
    [PI_SHELL_LEASE_ENV]:shellLease,
  };
  if(process.platform==='win32'){
    const launcher=fileURLToPath(new URL('../../dist/services/pi-node/node.exe',import.meta.url));
    if(!existsSync(launcher)){releaseAdmission(cacheKey);throw Error('缺少 Pi 无窗口启动器，请重新构建网关');}
    // RpcClient hardcodes spawn("node") without windowsHide. Scope the shim to
    // this client so direct callers also get a hidden console and tree cleanup.
    Object.assign(environment,{PATH:[path.dirname(launcher),environment.PATH||process.env.PATH].filter(Boolean).join(path.delimiter),CODEX_MOBILE_CONTROL_PI_NODE:process.execPath});
  }
  const client=new module.RpcClient({
    cliPath,
    cwd:options.cwd,
    ...(options.provider?{provider:options.provider}:{}),
    ...(options.model?{model:options.model}:{}),
    // Pi's own --session-id reopens the session when it exists and creates one
    // with that id otherwise, which is exactly the resume semantics a thread
    // needs after the pooled process was reaped.
    args:[...(options.ephemeral?['--no-session']:options.session?['--session-id',options.session]:[]),...(options.args??[]),...workspaceArgs,...readOnlyArgs,
      // --extension is repeatable per Pi's CLI docs; both user-session
      // extensions load in order.
      ...(!options.ephemeral&&!options.workspace?['--extension',fileURLToPath(new URL('../../dist/services/piTimingExtension.js',import.meta.url))]:[]),
      // The sibling tools come from the same process, not from a resident MCP
      // client, and only for a session the host bound to a child task.
      ...(options.peer&&!options.ephemeral&&(!options.workspace||localWrites)?['--extension',peerExtension]:[])],
    // The opencode-pi extension runs inside this child and shells out to a bare
    // `opencode`, so the binary path has to be in the child's environment — the
    // gateway's own process.env never reaches it when env is passed explicitly.
    env:environment,
  });
  const entry:PoolEntry={
    client,key:cacheKey,lastActivity:Date.now(),closed:false,configStamp,
    streaming:false,retrying:false,compacting:false,heldTurns:0,dialogs:0,
    waitingTools:new Set(options.waitingForSubagent?['__declared__']:[]),
    ephemeral:options.ephemeral===true,listeners:new Set(),wired:false,
  };
  inflightEntries.add(entry);
  try{
    await client.start();
    if(entry.closed)throw Error('Pi 连接池关闭，启动已取消');
    // A crashed child must release its slot and notify every attached turn
    // instead of leaving an idle-looking dead client reusable in the pool.
    const onProcessEnd=()=>{
      if(entry.closed)return;
      entry.closed=true;
      entry.reservedForEviction=undefined;
      entries.delete(entry.key);
      inflightEntries.delete(entry);
      pumpSlotQueue();
      for(const listener of [...entry.listeners]){try{listener({type:'pi_process_exit'});}catch{/* one consumer must not break the others */}}
    };
    client.process?.once('exit',onProcessEnd);
    client.process?.once('close',onProcessEnd);
    // Pi assigns the id itself when the caller did not pass --session-id. Reading
    // it back is what lets the gateway persist meta.session and reopen the same
    // conversation after the process is reaped.
    entry.sessionId=await client.getState().then((state:any)=>typeof state?.sessionId==='string'?state.sessionId:undefined).catch(()=>undefined);
  }catch(error){
    // A start failure must release both the child and the reserved slot,
    // otherwise the pool leaks a phantom connection that blocks every later
    // acquire until the reaper happens to run.
    inflightEntries.delete(entry);
    await closeEntry(entry);
    throw error;
  }
  return entry;
}

/**
 * Capacity is counted over live connections plus granted starts in flight,
 * and only an idle connection (or an ephemeral probe) may be closed to make
 * room. When everything is busy the acquire takes a place in the FIFO queue
 * instead of polling: releases wake exactly the head waiter, an AbortSignal
 * or the wait deadline cancels it, and a same-pool deadlock (every busy
 * holder waiting on a child, no progress slot left) is refused immediately
 * with the blocking relation instead of queueing to no effect. It never
 * kills a user's running task.
 */
async function reserveSlot(ownKey:string,options:Parameters<typeof acquirePiRpc>[0]){
  if(options.signal?.aborted)throw abortSlotError();
  const rawWait=options.waitMs??piPoolSlotWaitMs();
  const waitMs=Number.isFinite(rawWait)?Math.max(0,rawWait):rawWait;
  const progress=options.waitingForSubagent!==true&&options.progress===true;
  const waiter:SlotWaiter={
    key:ownKey,progress,waitMs,deadline:waitMs===Number.POSITIVE_INFINITY?Number.POSITIVE_INFINITY:Date.now()+waitMs,
    signal:options.signal,settled:false,resolve:()=>{},reject:()=>{},
  };
  // Fast path only when nobody is queued ahead (fairness); the admission
  // verdict is shared with the queue pump so both paths enforce the reserve.
  if(slotQueue.length===0){
    const verdict=evaluateAdmission(waiter);
    if(verdict.kind==='deadlock')throw verdict.error;
    if(verdict.kind==='admit'){
      admittedStarts.add(ownKey);
      if(verdict.evictable)verdict.evictable.reservedForEviction=ownKey;
      try{
        if(verdict.evictable&&!verdict.evictable.closed)await closeEntry(verdict.evictable);
        else if(verdict.evictable?.reservedForEviction===ownKey)verdict.evictable.reservedForEviction=undefined;
      }catch(error){releaseGrantedSlot(ownKey,verdict.evictable);throw error;}
      if(options.signal?.aborted){releaseGrantedSlot(ownKey,verdict.evictable);throw abortSlotError();}
      return;
    }
    if(waitMs<=0)throw slotTimeoutError(waitMs);
  }else if(waitMs<=0){
    throw slotTimeoutError(waitMs);
  }
  if(slotQueue.length>=piPoolMaxQueue())throw slotQueueFullError();
  let grantedEvictable:PoolEntry|undefined;
  await new Promise<void>((resolve,reject)=>{
    waiter.resolve=evictable=>{grantedEvictable=evictable;resolve();};
    waiter.reject=reject;
    if(Number.isFinite(waitMs)){
      waiter.timer=setTimeout(()=>{settleWaiter(waiter,slotTimeoutError(waitMs));pumpSlotQueue();},waitMs);
    }
    if(options.signal){
      waiter.onAbort=()=>{settleWaiter(waiter,abortSlotError());pumpSlotQueue();};
      options.signal.addEventListener('abort',waiter.onAbort,{once:true});
    }
    slotQueue.push(waiter);
    pumpSlotQueue();
  });
  if(options.signal?.aborted){releaseGrantedSlot(ownKey,grantedEvictable);throw abortSlotError();}
  if(grantedEvictable){
    if(!grantedEvictable.closed&&grantedEvictable.reservedForEviction===ownKey)await closeEntry(grantedEvictable);
    else if(grantedEvictable.reservedForEviction===ownKey)grantedEvictable.reservedForEviction=undefined;
  }
}

// Pi's own events are the only honest source of "is this connection running".
// lastActivity alone cannot tell a 20-minute tool call from an abandoned
// process, and the previous code treated both as idle.
function trackLifecycle(entry:PoolEntry,event:any){
  entry.lastActivity=Date.now();
  switch(event?.type){
    case 'agent_start':entry.streaming=true;entry.retrying=false;entry.waitingTools.clear();break;
    case 'agent_settled':entry.streaming=false;entry.retrying=false;entry.compacting=false;entry.waitingTools.clear();break;
    case 'auto_retry_start':entry.retrying=true;break;
    case 'auto_retry_end':entry.retrying=false;break;
    case 'compaction_start':entry.compacting=true;break;
    case 'compaction_end':entry.compacting=false;break;
    case 'tool_execution_start':{
      // A parent blocked in cross_harness_wait cannot progress until its child
      // settles; record it so admission can keep a progress slot free.
      const name=event.toolName??event.tool_name??event.name;
      if(isPiSubagentWaitTool(name))entry.waitingTools.add(String(event.toolCallId||event.tool_call_id||event.id||name));
      break;
    }
    case 'tool_execution_end':{
      const id=String(event.toolCallId||event.tool_call_id||event.id||'');
      if(id)entry.waitingTools.delete(id);
      const name=event.toolName??event.tool_name??event.name;
      if(typeof name==='string')entry.waitingTools.delete(name);
      break;
    }
    default:break;
  }
  // A settle or wait-end may have freed progress capacity; offer it to the queue head.
  pumpSlotQueue();
}

function attach(entry:PoolEntry,listener:(event:any)=>void){
  if(!entry.wired){
    entry.wired=true;
    entry.client.onEvent((event:any)=>{
      trackLifecycle(entry,event);
      for(const each of [...entry.listeners]){try{each(event);}catch{/* one consumer must not break the others */}}
    });
  }
  // Wrap per attach: two consumers may pass the same callback, and a Set keyed
  // by that callback would count them as one owner — then releasing either
  // would look like releasing both.
  const deliver=(event:any)=>listener(event);
  entry.listeners.add(deliver);
  return deliver;
}

function handle(entry:PoolEntry,deliver:(event:any)=>void):PiRpcHandles{
  let released=false;
  // Turn/dialog holds belong to this consumer, so a consumer that goes away
  // without a matching endTurn cannot pin the connection as busy forever.
  let heldTurns=0,dialogs=0;
  const detach=()=>{
    if(released)return;
    released=true;
    entry.listeners.delete(deliver);
    if(heldTurns){entry.heldTurns=Math.max(0,entry.heldTurns-heldTurns);heldTurns=0;}
    if(dialogs){entry.dialogs=Math.max(0,entry.dialogs-dialogs);dialogs=0;}
    entry.lastActivity=Date.now();
    // Releasing the last consumer may make the entry idle/evictable.
    pumpSlotQueue();
  };
  return {
    client:entry.client,
    get sessionId(){return entry.sessionId;},
    get idleFor(){return Date.now()-entry.lastActivity;},
    get exited(){return entry.closed;},
    get busy(){return isBusy(entry);},
    get waitingForSubagent(){return isWaitingForSubagent(entry);},
    setWaitingForSubagent(waiting:boolean,toolCallId?:string){
      const id=toolCallId||'__declared__';
      if(waiting)entry.waitingTools.add(id);else entry.waitingTools.delete(id);
      entry.lastActivity=Date.now();
      pumpSlotQueue();
    },
    beginTurn(){heldTurns++;entry.heldTurns++;entry.lastActivity=Date.now();},
    endTurn(){if(heldTurns>0){heldTurns--;if(entry.heldTurns>0)entry.heldTurns--;}entry.lastActivity=Date.now();},
    holdDialog(){dialogs++;entry.dialogs++;entry.lastActivity=Date.now();},
    releaseDialog(){if(dialogs>0){dialogs--;if(entry.dialogs>0)entry.dialogs--;}entry.lastActivity=Date.now();},
    async close(){
      // Detach only. A pooled connection stays alive for the next turn on this
      // conversation, and the idle reaper — which now sees a real idle state —
      // decides when to reclaim it. Stopping here made pooling pointless and,
      // worse, stopped a process another consumer was still streaming from.
      // An ephemeral probe has exactly one owner and no conversation to keep.
      detach();
      if(entry.ephemeral)await closeEntry(entry);
    },
  };
}

async function closeEntry(entry:PoolEntry){
  if(entry.closed)return;
  entry.closed=true;
  entry.reservedForEviction=undefined;
  entries.delete(entry.key);
  try{await entry.client.stop();}catch{}
  pumpSlotQueue();
}

// Keep the most recently used idle conversation warm for follow-ups.
// Other sessions can reopen by --session-id after the short reuse window.
function reapIdlePiRpc(){
  const now=Date.now();
  const idle=[...entries.values()].filter(entry=>!entry.closed&&!entry.reservedForEviction&&!isBusy(entry));
  const newest=idle.reduce<PoolEntry|undefined>((best,e)=>!best||e.lastActivity>=best.lastActivity?e:best,undefined);
  for(const entry of idle){
    const limit=entry===newest?IDLE_MS:BURST_IDLE_MS;
    if(now-entry.lastActivity>=limit)void closeEntry(entry);
  }
  if(!entries.size&&reaper){clearInterval(reaper);reaper=undefined;}
  pumpSlotQueue();
}

function startReaper(){
  if(reaper)return;
  reaper=setInterval(reapIdlePiRpc,60_000);
  reaper.unref?.();
}

// A retired host may drop warm sessions, never a granted slot or a
// handoff between the queue and the acquiring consumer.
export function piPoolCanRetire(superseded:boolean){
  if(starting.size||admittedStarts.size||inflightEntries.size||slotQueue.some(waiter=>!waiter.settled))return false;
  for(const entry of entries.values()){
    if(!entry.closed&&(!superseded||entry.reservedForEviction||isBusy(entry)))return false;
  }
  return true;
}

export async function closeAllPiRpc(){
  // Queued acquires must not hang on a closing pool.
  for(const waiter of slotQueue.splice(0))settleWaiter(waiter,Error('Pi 连接池关闭，排队等待已取消'));
  admittedStarts.clear();
  // Entries still awaiting getState are not in `entries` yet; include them or
  // an in-flight start would resurrect a client after the pool was closed.
  await Promise.all([...entries.values(),...inflightEntries].map(closeEntry));
  if(reaper){clearInterval(reaper);reaper=undefined;}
  await closePiShellLeaseBroker();
}

export interface PiPoolEntryStatus{
  key:string;sessionId?:string;busy:boolean;waitingForSubagent:boolean;waitingTools:string[];
  streaming:boolean;retrying:boolean;compacting:boolean;heldTurns:number;dialogs:number;
  consumers:number;ephemeral:boolean;idleFor:number;
}
export interface PiPoolStatus{
  max:number;busy:number;starting:number;idle:number;queued:number;queueMax:number;
  maxWaitMs:number;minProgressSlots:number;sampledAt:string;entries:PiPoolEntryStatus[];
}
function piPoolEntryStatus(entry:PoolEntry):PiPoolEntryStatus{
  return {
    key:entry.key,sessionId:entry.sessionId,busy:isBusy(entry),waitingForSubagent:isWaitingForSubagent(entry),
    waitingTools:[...entry.waitingTools],streaming:entry.streaming,retrying:entry.retrying,
    compacting:entry.compacting,heldTurns:entry.heldTurns,dialogs:entry.dialogs,
    consumers:entry.listeners.size,ephemeral:entry.ephemeral,idleFor:Date.now()-entry.lastActivity,
  };
}
/**
 * Live capacity snapshot for capability reporting: busy/idle count live
 * entries, `starting` counts granted starts not yet registered, `queued`
 * counts FIFO waiters. `sampledAt` is when this snapshot was taken.
 */
export function piPoolStatus():PiPoolStatus{
  const live=[...entries.values()].filter(entry=>!entry.closed);
  const busy=live.filter(isBusy).length;
  return {
    max:piPoolMaxSessions(),busy,starting:admittedStarts.size,idle:live.length-busy,
    queued:slotQueue.filter(waiter=>!waiter.settled).length,queueMax:piPoolMaxQueue(),
    maxWaitMs:piPoolSlotWaitMs(),minProgressSlots:piPoolMinProgressSlots(),
    sampledAt:new Date().toISOString(),entries:live.map(piPoolEntryStatus),
  };
}

/** Test/diagnostic view of the pool; never used to drive behaviour. */
export function piRpcPoolSnapshot(){
  return [...entries.values()].filter(entry=>!entry.closed).map(piPoolEntryStatus);
}

/** Run one reaper pass now, with the same predicate the timer uses. */
export const reapIdlePiRpcForTest=reapIdlePiRpc;

/**
 * Test seam: pretend every idle connection has been quiet past the idle window,
 * then run the reaper. Busy connections must still survive.
 */
export async function expireIdlePiRpcForTest(){
  for(const entry of entries.values())if(!isBusy(entry))entry.lastActivity=0;
  reapIdlePiRpcForTest();
  await new Promise(resolve=>setTimeout(resolve,10));
}
