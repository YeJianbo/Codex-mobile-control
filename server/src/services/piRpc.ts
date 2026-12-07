import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';
import {piConfigStamp} from './piProviderStore.js';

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
  /** A blocking extension dialog is on screen. */
  holdDialog():void;
  releaseDialog():void;
  readonly idleFor:number;
  readonly exited:boolean;
  readonly busy:boolean;
}

interface PoolEntry{
  Pi:any;client:any;key:string;lastActivity:number;closed:boolean;sessionId?:string;configStamp:string;
  // Real lifecycle, driven by Pi's own events. The previous version treated
  // "no event for 15 minutes" as idle, which is exactly what a long bash call
  // or a 20-minute tool run looks like — it killed live user tasks.
  streaming:boolean;retrying:boolean;compacting:boolean;
  /** Turns the caller announced but Pi has not settled yet. */
  heldTurns:number;
  /** Extension dialogs waiting for a human answer. */
  dialogs:number;
  ephemeral:boolean;
  listeners:Set<(event:any)=>void>;
  /** The client.onEvent bridge is installed once; re-attaching must not stack it. */
  wired:boolean;
}

const IDLE_MS=Number(process.env.PI_RPC_IDLE_MS)||15*60*1000;
const MAX_SESSIONS=4;
/** How long a caller waits for a slot before being told the pool is busy. */
const SLOT_WAIT_MS=Number(process.env.PI_RPC_SLOT_WAIT_MS)||5_000;
const SLOT_POLL_MS=250;
const entries=new Map<string,PoolEntry>();
/** Starts in flight, so two acquires of one key share a single process. */
const starting=new Map<string,Promise<PoolEntry>>();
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

function key(cwd:string,session?:string){return `${path.resolve(cwd).toLowerCase()}::${session||'new'}`;}

async function loadPiModule(){
  // Pi is installed beside the harness, not in this gateway's node_modules.
  const root=process.env.PI_CODING_AGENT_DIR||path.join(process.env.USERPROFILE||process.env.HOME||'','.pi','agent');
  const candidates=[
    path.join(path.dirname(root),'..','.codex','tools','harnesses','pi','node_modules','@earendil-works','pi-coding-agent'),
    path.join(process.env.USERPROFILE||process.env.HOME||'','.codex','tools','harnesses','pi','node_modules','@earendil-works','pi-coding-agent'),
  ];
  for(const candidate of candidates){
    try{
      const pkg=JSON.parse(await import('node:fs/promises').then(fs=>fs.readFile(path.join(candidate,'package.json'),'utf8')));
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

/**
 * Test seam: install a stand-in Pi module so pool lifecycle (capacity, reaping,
 * lease sharing) can be exercised without spawning real Pi processes. Passing
 * undefined restores normal resolution.
 */
export function setPiRpcModuleForTest(value:{module:any;root:string;cliPath:string}|undefined){
  loaded=value;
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

/** Open or reuse the RPC client for one conversation. */
export async function acquirePiRpc(options:{
  cwd:string;
  session?:string;
  provider?:string;
  model?:string;
  env?:Record<string,string>;
  args?:string[];
  /** A throwaway process (catalog probes) that no conversation may reuse. */
  ephemeral?:boolean;
  onEvent:(event:any)=>void;
}):Promise<PiRpcHandles>{
  // One process per conversation. Keying by cwd alone made every new Pi thread
  // share the previous thread's live process, so a second thread's prompt was
  // rejected with "Agent is already processing" while the first kept streaming.
  const cacheKey=options.ephemeral?`ephemeral:${++ephemeralCounter}`:key(options.cwd,options.session);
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
    settleStart.resolve(entry);
    return handle(entry,attach(entry,options.onEvent));
  }catch(error){
    settleStart.reject(error);
    throw error;
  }finally{
    starting.delete(cacheKey);
  }
}

async function startEntry(cacheKey:string,configStamp:string,options:{
  cwd:string;session?:string;provider?:string;model?:string;env?:Record<string,string>;args?:string[];
  ephemeral?:boolean;onEvent:(event:any)=>void;
}):Promise<PoolEntry>{
  await reserveSlot(cacheKey);
  ensureNodeOnPath();
  ensureOpencodeBinary();
  const {module,cliPath}=await piRpcModule();
  const environment:Record<string,string>={
    ...(options.env??{}),
    ...(process.env.OPENCODE_PI_BIN?{OPENCODE_PI_BIN:process.env.OPENCODE_PI_BIN}:{}),
  };
  if(process.platform==='win32'){
    const launcher=fileURLToPath(new URL('../../dist/services/pi-node/node.exe',import.meta.url));
    if(!existsSync(launcher))throw Error('缺少 Pi 无窗口启动器，请重新构建网关');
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
    args:[...(options.ephemeral?['--no-session']:options.session?['--session-id',options.session]:[]),...(options.args??[]),
      // --extension is repeatable per Pi's CLI docs; both user-session
      // extensions load in order.
      ...(!options.ephemeral?['--extension',fileURLToPath(new URL('../../dist/services/piTimingExtension.js',import.meta.url))]:[])],
    // The opencode-pi extension runs inside this child and shells out to a bare
    // `opencode`, so the binary path has to be in the child's environment — the
    // gateway's own process.env never reaches it when env is passed explicitly.
    env:environment,
  });
  const entry:PoolEntry={
    Pi:module,client,key:cacheKey,lastActivity:Date.now(),closed:false,configStamp,
    streaming:false,retrying:false,compacting:false,heldTurns:0,dialogs:0,
    ephemeral:options.ephemeral===true,listeners:new Set(),wired:false,
  };
  try{
    await client.start();
    entries.set(cacheKey,entry);
    // Pi assigns the id itself when the caller did not pass --session-id. Reading
    // it back is what lets the gateway persist meta.session and reopen the same
    // conversation after the process is reaped.
    entry.sessionId=await client.getState().then((state:any)=>typeof state?.sessionId==='string'?state.sessionId:undefined).catch(()=>undefined);
  }catch(error){
    // A start failure must release both the child and the reserved slot,
    // otherwise the pool leaks a phantom connection that blocks every later
    // acquire until the reaper happens to run.
    entry.closed=true;
    entries.delete(cacheKey);
    try{await client.stop();}catch{}
    throw error;
  }
  startReaper();
  return entry;
}

/**
 * Capacity is counted over live connections plus starts in flight, and only an
 * idle connection may be closed to make room. When everything is busy this
 * waits briefly, then reports busy — it never kills a user's running task.
 */
async function reserveSlot(ownKey:string){
  const deadline=Date.now()+SLOT_WAIT_MS;
  for(;;){
    const live=[...entries.values()].filter(entry=>!entry.closed);
    // `starting` includes this very acquire (its promise is registered right
    // after the call), so subtract it or the last free slot looks occupied.
    const inflight=starting.size-(starting.has(ownKey)?1:0);
    if(live.length+inflight<MAX_SESSIONS)return;
    const idle=live.filter(entry=>!entry.ephemeral&&!isBusy(entry)).sort((a,b)=>a.lastActivity-b.lastActivity)[0];
    if(idle){await closeEntry(idle);continue;}
    // Ephemeral probes are the only disposable entries left; they hold no
    // conversation, so reclaiming one is safe even though it is "busy".
    const probe=live.filter(entry=>entry.ephemeral).sort((a,b)=>a.lastActivity-b.lastActivity)[0];
    if(probe){await closeEntry(probe);continue;}
    if(Date.now()>=deadline)throw Error(`Pi 连接已满（${MAX_SESSIONS} 个会话都在运行），请稍后再试`);
    await new Promise(resolve=>setTimeout(resolve,SLOT_POLL_MS));
  }
}

// Pi's own events are the only honest source of "is this connection running".
// lastActivity alone cannot tell a 20-minute tool call from an abandoned
// process, and the previous code treated both as idle.
function trackLifecycle(entry:PoolEntry,event:any){
  entry.lastActivity=Date.now();
  switch(event?.type){
    case 'agent_start':entry.streaming=true;entry.retrying=false;return;
    case 'agent_settled':entry.streaming=false;entry.retrying=false;entry.compacting=false;return;
    case 'auto_retry_start':entry.retrying=true;return;
    case 'auto_retry_end':entry.retrying=false;return;
    case 'compaction_start':entry.compacting=true;return;
    case 'compaction_end':entry.compacting=false;return;
    default:return;
  }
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
  };
  return {
    client:entry.client,
    get sessionId(){return entry.sessionId;},
    get idleFor(){return Date.now()-entry.lastActivity;},
    get exited(){return entry.closed;},
    get busy(){return isBusy(entry);},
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
  entries.delete(entry.key);
  try{await entry.client.stop();}catch{}
}

function startReaper(){
  if(reaper)return;
  reaper=setInterval(()=>{
    for(const entry of [...entries.values()]){
      if(entry.closed||isBusy(entry))continue;
      if(Date.now()-entry.lastActivity>IDLE_MS)void closeEntry(entry);
    }
    if(!entries.size&&reaper){clearInterval(reaper);reaper=undefined;}
  },60_000);
  reaper.unref?.();
}

export async function closeAllPiRpc(){
  for(const entry of [...entries.values()])await closeEntry(entry);
  if(reaper){clearInterval(reaper);reaper=undefined;}
}

/** Test/diagnostic view of the pool; never used to drive behaviour. */
export function piRpcPoolSnapshot(){
  return [...entries.values()].map(entry=>({
    key:entry.key,busy:isBusy(entry),streaming:entry.streaming,retrying:entry.retrying,
    compacting:entry.compacting,heldTurns:entry.heldTurns,dialogs:entry.dialogs,
    consumers:entry.listeners.size,ephemeral:entry.ephemeral,idleFor:Date.now()-entry.lastActivity,
  }));
}

/** Run one reaper pass now, with the same predicate the timer uses. */
export function reapIdlePiRpcForTest(){
  for(const entry of [...entries.values()]){
    if(entry.closed||isBusy(entry))continue;
    if(Date.now()-entry.lastActivity>IDLE_MS)void closeEntry(entry);
  }
}

/**
 * Test seam: pretend every idle connection has been quiet past the idle window,
 * then run the reaper. Busy connections must still survive.
 */
export async function expireIdlePiRpcForTest(){
  for(const entry of entries.values())if(!isBusy(entry))entry.lastActivity=0;
  reapIdlePiRpcForTest();
  await new Promise(resolve=>setTimeout(resolve,10));
}
