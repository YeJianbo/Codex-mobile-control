import {AgentHostClient,baseHostScope,currentHostScope,existingHostGenerations,readAgentHostInfo,readAgentHostInfoAsync,delegationPiLimit,type AgentHostEventMeta} from './agentHostProtocol.js';
import type {AgentSessionPort,AgentSettings} from './agentSessions.js';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import type {StateStore} from './stateStore.js';
import type {Tokens as AgyTokens} from './agySessionTokens.js';
import {agyWorkerCall} from './historyWorkers.js';
import {agentNames,modelAgent,publicAgentAllowed,threadAgent,type Agent} from './agentProtocol.js';
import {SubmissionNotStartedError} from './commandReceipts.js';
import {agyDesktopSessions} from './agyDesktopSessions.js';
import {SubmissionFailure} from './submissionErrors.js';
import {piPoolSlotWaitMs} from './piRpc.js';
import {piPickerStamp} from './piProviderStore.js';
import {catalogReadBudget} from './catalogReadBudget.js';
import {AGENT_HOST_AGENTS, findScopedOwner, resolveHarnessScope, targetAgentForThread} from './harnessReader.js';
import {findAgentExecutable,installedPathProbe,type AgentExecutable,type CliAgent} from './agentExecutable.js';
import {readCustomAcp} from './customAcp.js';
import {gatewayPolicy} from './gatewayPolicy.js';

export type HostedLifecycleStore=Pick<StateStore,'refreshApproval'|'refreshThreadProjection'|'upsertThread'|'threads'>;
type InstalledRow={installed:boolean;error:string;source?:AgentExecutable['source']};

/**
 * Project AgentHost lifecycle updates into the gateway's in-memory view.
 * Authoritative hosts commit SQLite first, so the gateway only reads back the
 * committed row instead of racing a second write or reverting terminal states.
 */
export function projectHostedLifecycleEvent(
  store:HostedLifecycleStore,
  event:GatewayEvent,
  meta?:AgentHostEventMeta,
  onError:(error:unknown,label:string)=>void=()=>{},
):{suppressBroadcast:boolean}{
  if(meta?.persistOnly)return {suppressBroadcast:false};
  if((event.type==='approval.requested'||event.type==='approval.resolved')&&event.approvalId?.startsWith('agent-')){
    store.refreshApproval(event.approvalId);
  }
  const hasThreadId='threadId' in event&&typeof event.threadId==='string'&&event.threadId.length>0;
  if(meta?.authoritativePersistence){
    if(hasThreadId&&(event.type==='thread.started'||event.type==='turn.started'||event.type==='turn.completed')){
      store.refreshThreadProjection(event.threadId!);
    }
    return {suppressBroadcast:Boolean(meta.staleLifecycle)};
  }
  if(event.type==='thread.started'&&event.thread&&!store.threads.some(thread=>thread.id===event.threadId)){
    void store.upsertThread(event.thread).catch(error=>onError(error,'执行器会话同步失败'));
  }else if((event.type==='turn.started'||event.type==='turn.completed')&&hasThreadId&&!meta?.staleLifecycle){
    const current=store.threads.find(thread=>thread.id===event.threadId);
    const replayedTerminal=event.type==='turn.started'&&(event as {replayed?:boolean}).replayed&&current&&['completed','interrupted','error'].includes(current.status);
    if(!replayedTerminal){
      const status:ThreadRecord['status']=event.type==='turn.started'?'running':event.status==='interrupted'?'interrupted':event.status==='error'?'error':'completed';
      void store.upsertThread({id:event.threadId!,status}).catch(error=>onError(error,'执行器状态同步失败'));
    }
  }
  return {suppressBroadcast:Boolean(meta?.staleLifecycle)};
}

type ClientFactory=(events:(event:unknown,meta?:AgentHostEventMeta)=>void,running:(ids:string[])=>void,created:(requestId:string|undefined,threadId:string)=>void,scope:string,onDisconnect:()=>void)=>AgentHostClient;
type PickerCatalogValue=Awaited<ReturnType<AgentSessionPort['pickerCatalog']>>;
type PickerCatalogCache={local?:PickerCatalogValue;public?:PickerCatalogValue};
const replaceZcode=<T extends {agent:string}>(primary:T[],current:T[])=>[...primary.filter(row=>row.agent!=='zcode'),...current.filter(row=>row.agent==='zcode')];
// A host from before the Pi accounting fix reports fresh input and cache reads
// separately. While that host drains its tasks, project the same totals here so
// the phone never shows a cache rate above 100%. New hosts mark their snapshot
// (`cacheAccounting`) and are passed through untouched.
function withPiCacheAccounting<T extends {tokens?:Record<string,any>|null}>(usage:T):T{
  const tokens=usage.tokens;
  if(!tokens||tokens.cacheAccounting==='in-input')return usage;
  const input=typeof tokens.input==='number'?tokens.input:null,cached=typeof tokens.cached==='number'?tokens.cached:null;
  if(input===null||cached===null)return {...usage,tokens:{...tokens,cacheAccounting:'in-input'}};
  const prompt=input+cached,output=typeof tokens.output==='number'?tokens.output:null,context=typeof tokens.context==='number'?tokens.context:null;
  return {...usage,tokens:{...tokens,input:prompt,total:output!==null?prompt+output:tokens.total,last:context??tokens.last,cacheAccounting:'in-input'}};
}

export class RemoteAgentSessions implements AgentSessionPort {
  onThreadCreated?:(requestId:string|undefined,threadId:string)=>Promise<void>;
  private readonly basePrimary:AgentHostClient;
  private client:AgentHostClient;
  private readonly zcodeClient:AgentHostClient;
  private opencodeClient?:AgentHostClient;
  private piClient?:AgentHostClient;
  private delegatedClient?:AgentHostClient;
  // Queue recovery runs before ready(); the handshake replaces this snapshot.
  private readonly initialPiLimit=delegationPiLimit(readAgentHostInfo('subagents'));
  delegatedPiLimit(){
    return this.delegatedClient?.piMaxSessions??this.initialPiLimit;
  }
  delegatedPiPool(){
    const pools=[...this.owners.keys()].filter(c=>c.connected&&this.delegationClients.has(c));
    const busy=pools.length?new Set(pools.flatMap(c=>[...this.owners.get(c)!].filter(id=>threadAgent(id)==='pi'))).size:null;
    return {max:this.delegatedPiLimit(),busy,maxWaitMs:piPoolSlotWaitMs(),sampledAt:new Date().toISOString()};
  }
  private geminiClient?:AgentHostClient;
  // Independent scopes by agent, registered as their clients are created or
  // first used; zcode/pi/opencode keep their dedicated fields above.
  private readonly scopedClients=new Map<string,AgentHostClient>();
  private createScopedClient:(scope:string)=>AgentHostClient;
  private readonly delegationClients=new Set<AgentHostClient>();
  private readonly delegatedThreads=new Set<string>();
  private readonly preparedDelegationHosts=new Set<AgentHostClient>();
  private readonly owners=new Map<AgentHostClient,Set<string>>();
  private readonly turnOwners=new Map<string,{client:AgentHostClient;scope:string;hostId?:string;turnId?:string;authoritativePersistence:boolean}>();
  private readonly settledApprovals=new Set<string>();
  private readonly interactions=new Map<string,AgentHostClient>();
  private readonly createdReceipts=new Map<string,Promise<unknown>>();
  private readonly restartTimers=new Map<AgentHostClient,ReturnType<typeof setTimeout>>();
  private readonly reconnectTimers=new Map<AgentHostClient,ReturnType<typeof setTimeout>>();
  /** Harness switches: a disabled harness never starts a new host. */
  private readonly enabledScopes=new Set<string>(['zcode','opencode']);
  /** Non-scoped harness switches, injected by the gateway from its config. */
  private harnessEnabled:(agent:string)=>boolean=()=>true;
  private closed=false;
  // Local and public snapshots are stored apart: the host narrows public rows
  // itself (publicAllowed/available), so serving one to the other audience
  // would hide a harness that is only denied to the proxy.
  private pickerCatalogCache:PickerCatalogCache={};
  private piPickers=new Map<string,{stamp:string;until:number;value:PickerCatalogValue}>();
  private readonly pickerReads=new Map<string,Promise<PickerCatalogValue>>();
  // An upgrading gateway may already have all primary rows while the separate
  // ZCode host is still starting. This partial belongs to one in-flight read.
  private readonly primaryPickers=new WeakMap<Promise<PickerCatalogValue>,PickerCatalogValue>();
  private zcodeModelRead?:ReturnType<AgentSessionPort['models']>;
  // Gateway-side installed-state probe (real executable paths only; it never
  // launches a harness). Directory availability must not depend on whether
  // the agent host happens to be started: an installed, configured and
  // authorized harness is selectable while stopped, and the first
  // open/send starts its host on demand via the client ensure path.
  private installedProbe?:{at:number;rows:Map<string,InstalledRow>};
  private installedProbeRead?:Promise<Map<string,InstalledRow>>;
  // One in-flight locate per harness, shared by single-agent and full
  // scans alike: concurrent picker requests for the same agent join the
  // same locate instead of launching duplicate where/stat work, while a
  // single request never waits on unrelated agents in a full scan.
  private readonly installedLocateReads=new Map<CliAgent,Promise<InstalledRow>>();
  // Bumped on every invalidation (host reconnect, harness switch, explicit
  // refresh): scans that started in an older generation must not seed the
  // cache or be joined by new callers once the new state is in effect.
  private installedProbeGeneration=0;
  // Generation in which the in-flight full scan was started by an explicit
  // refresh, or -1 when it was not: concurrent refreshes join that scan
  // instead of invalidating each other into duplicate probes.
  private installedProbeReadFreshGeneration=-1;
  /**
   * Enable or disable a scoped agent host. Disabling closes the client, which
   * drops its reconnect timer and releases the scope so the host can exit on
   * its own idle timer; re-enabling makes the next request lazily start a new
   * one. Active turns are never killed here — callers check `scopeActive`
   * first and ask the user.
   */
  setScopeEnabled(scope:'zcode'|'opencode',enabled:boolean){
    if(enabled===this.enabledScopes.has(scope))return;
    if(enabled)this.enabledScopes.add(scope);else this.enabledScopes.delete(scope);
    this.invalidateInstalledProbe();
  }
  scopeEnabled(scope:'zcode'|'opencode'){return this.enabledScopes.has(scope);}
  /** The gateway owns the config; this layer only asks whether a harness is on. */
  setHarnessEnabledCheck(check:(agent:string)=>boolean){this.harnessEnabled=check;this.invalidateInstalledProbe();}
  private invalidateInstalledProbe(){
    this.installedProbeGeneration++;
    this.installedProbe=undefined;
    this.installedProbeRead=undefined;
    this.installedLocateReads.clear();
  }
  /**
   * Refuse a request aimed at a switched-off harness. Without this the switch
   * only stopped background work: the next message would still start the host.
   */
  private assertScopeEnabled(scope:'zcode'|'opencode'){
    if(this.enabledScopes.has(scope))return;
    throw Error(scope==='zcode'?'ZCode 已在网关中关闭，请先在设置中启用':'OpenCode 已在网关中关闭，请先在设置中启用');
  }
  /**
   * The remaining harnesses do not own a separate agent host here, but a closed
   * one must still reject new turns: its CLI would otherwise be launched by the
   * primary host exactly as before.
   */
  assertHarnessEnabled(agent:string|null|undefined){
    if(!agent||agent==='codex')return;
    if(!Object.hasOwn(agentNames,agent))return;
    if(agent==='zcode'||agent==='opencode')return this.assertScopeEnabled(agent);
    if(this.harnessEnabled(agent))return;
    throw Error((agentNames as Record<string,string>)[agent]+' 已在网关中关闭，请先在设置中启用');
  }
  /** True when a harness may be advertised; unknown agents and codex always may. */
  private harnessAllowed(agent:string|null|undefined):boolean{
    if(!agent||agent==='codex')return true;
    if(!Object.hasOwn(agentNames,agent))return true;
    if(agent==='zcode'||agent==='opencode')return this.enabledScopes.has(agent);
    return this.harnessEnabled(agent);
  }
  /** A disabled harness is absent from the health catalogue. */
  private keepEnabled<T extends {agent:string}>(rows:T[]):T[]{
    return rows.filter(row=>this.harnessAllowed(row.agent));
  }
  private envEnabled(agent:string){
    return !process.env.CODEX_MOBILE_CONTROL_AGENTS||process.env.CODEX_MOBILE_CONTROL_AGENTS.split(',').includes(agent);
  }
  /**
   * Coalesced gateway-side locate of every enabled harness CLI (the same
   * real-path resolution the host uses). Concurrent callers share one
   * round; the snapshot is reused for five minutes, matching the host's
   * health-discovery TTL, and dropped when a host disconnects so the next
   * read after a restart re-probes instead of serving stale paths.
   */
  private locateInstalled(agent:CliAgent,probe:ReturnType<typeof installedPathProbe>):Promise<InstalledRow>{
    const existing=this.installedLocateReads.get(agent);
    if(existing)return existing;
    const read=(async():Promise<InstalledRow>=>{
      if(!this.envEnabled(agent))return {installed:false,error:'此网关未启用该助手'};
      if(agent==='acp')return readCustomAcp().length?{installed:true,error:'',source:'configured'}:{installed:false,error:'尚未添加 ACP 助手'};
      try{
        const found=await this.locateExecutable(agent,undefined,probe);
        return {installed:true,error:'',source:found.source};
      }catch(error){return {installed:false,error:String((error as Error).message)};}
    })();
    this.installedLocateReads.set(agent,read);
    const clear=()=>{if(this.installedLocateReads.get(agent)===read)this.installedLocateReads.delete(agent);};
    void read.then(clear,clear);
    return read;
  }
  private probeInstalled(only?:CliAgent,fresh=false){
    // An explicit refresh must not reuse the five-minute cache, and a scan
    // started before it must not resurrect it: invalidate first (new
    // generation, in-flight work unjoinable), unless a fresh scan from the
    // current generation is already running — concurrent refreshes join
    // that one instead of probing twice. Single-agent lookups ignore
    // fresh: they share the agent's locate and never touch the full cache.
    if(fresh&&!only&&!(this.installedProbeRead&&this.installedProbeReadFreshGeneration===this.installedProbeGeneration)){
      this.invalidateInstalledProbe();
    }
    const cached=this.installedProbe;
    if(cached&&Date.now()-cached.at<300000&&(!only||cached.rows.has(only)))return Promise.resolve(cached.rows);
    const generation=this.installedProbeGeneration;
    const scan=async()=>{
      const rows=new Map<string,InstalledRow>();
      const agents=only?[only]:(Object.keys(agentNames) as Agent[]).filter((agent):agent is CliAgent=>agent!=='codex'&&this.harnessAllowed(agent));
      const probe=installedPathProbe(agents.filter(agent=>this.envEnabled(agent)));
      await Promise.all(agents.map(async agent=>{rows.set(agent,await this.locateInstalled(agent,probe));}));
      if(!only&&generation===this.installedProbeGeneration)this.installedProbe={at:Date.now(),rows};
      return rows;
    };
    // A single-harness lookup neither waits for unrelated CLIs nor seeds
    // the full installation cache with an incomplete result; it only
    // shares that agent's in-flight locate. Full scans still coalesce
    // into one read, and an invalidated scan cannot resurrect the cache.
    if(only)return scan();
    if(this.installedProbeRead)return this.installedProbeRead;
    const read=scan();
    this.installedProbeRead=read;
    this.installedProbeReadFreshGeneration=fresh&&!only?this.installedProbeGeneration:-1;
    const clear=()=>{if(this.installedProbeRead===read)this.installedProbeRead=undefined;};
    void read.then(clear,clear);
    return read;
  }
  /**
   * Directory availability, narrowed to the confirmed not-started case.
   * A host row is only flipped to selectable when the host has not located
   * the CLI yet (installed=false with the generic reason and no recorded
   * discovery/catalog error) while the gateway probe finds the real
   * executable: the first open/send then starts the host on demand. Every
   * recorded failure is preserved as-is — expired login, a broken
   * deployment (missing module/package), a failed catalog/desktop probe
   * (e.g. the DSH desktop bridge not connected), a host-side discovery
   * error, public-proxy denial, and gateway agent-list exclusion.
   */
  private withInstalledAvailability<T extends {agent:string;installed?:boolean;available?:boolean;reason?:string;publicAllowed?:boolean;accountStatus?:string;catalogError?:string}>(rows:T[],viaPublic:boolean,probe?:Map<string,{installed:boolean;error:string;source?:AgentExecutable['source']}>):T[]{
    if(!probe)return rows;
    return rows.map(row=>{
      const found=probe.get(row.agent);if(!found)return row;
      const text=`${row.reason||''} ${row.catalogError||''}`;
      const loginExpired=row.accountStatus==='reauth-required'||/token refresh failed|session has ended|please log in again|not logged in|not authenticated|authentication required|尚未登录|登录已失效/i.test(text);
      const brokenInstall=/Cannot find module|ERR_MODULE_NOT_FOUND|Cannot find package/i.test(row.catalogError||row.reason||'');
      if(!found.installed)return {...row,installed:false,available:false,reason:row.installed===false&&row.reason&&row.reason!=='未检测到 CLI'?row.reason:found.error||row.reason||''};
      if(loginExpired)return {...row,installed:true,available:false,reason:row.reason||'登录已失效，请在账号中重新授权'};
      if(brokenInstall)return {...row,installed:true,available:false,reason:row.reason||row.catalogError||''};
      if(viaPublic&&row.publicAllowed===false)return {...row,installed:true,available:false,reason:'此助手的公网访问已关闭'};
      if(!this.envEnabled(row.agent))return {...row,installed:true,available:false,reason:'此网关未启用该助手'};
      if(row.available)return {...row,installed:true};
      if(row.installed===false&&!row.catalogError&&(!row.reason||row.reason==='未检测到 CLI'))return {...row,installed:true,available:true,reason:''};
      return row;
    });
  }
  /**
   * Backends synthesized from the probe alone. `wakeable` is true only
   * while a catalog read is still in flight (host not started/settled yet,
   * confirmed by the pending read): installed+enabled+authorized rows are
   * selectable and the first open/send starts the host. When the read
   * actually failed, rows stay unavailable with the failure reason — no
   * false-ready masking a real startup/probe failure.
   */
  private synthesizedBackends(viaPublic:boolean,probe?:Map<string,{installed:boolean;error:string;source?:AgentExecutable['source']}>,wakeable=true,failureReason=''){
    if(!probe)return [] as Awaited<ReturnType<AgentSessionPort['backends']>>;
    return (Object.keys(agentNames) as Agent[]).filter((agent):agent is CliAgent=>agent!=='codex'&&this.harnessAllowed(agent)).map(agent=>{
      const found=probe.get(agent),installed=found?.installed===true,enabled=this.envEnabled(agent),publicAllowed=publicAgentAllowed(agent);
      const available=wakeable&&installed&&enabled&&(!viaPublic||publicAllowed);
      return {agent,name:agentNames[agent],installed,publicAllowed,available,
        supportsGoal:agent==='zcode',supportsCompact:agent==='zcode'||agent==='pi',supportsImages:undefined,
        supportsPlan:agent==='claude'||agent==='antigravity',supportsPlanMode:agent==='claude'||agent==='antigravity',
        supportsApproval:agent!=='antigravity'&&agent!=='pi'&&agent!=='acp',accountStatus:'not-checked',
        reason:available?'':!enabled?'此网关未启用该助手':viaPublic&&!publicAllowed?'此助手的公网访问已关闭':!installed?found?.error||'未检测到 CLI':failureReason||'执行器尚未就绪，请稍后重试',
        catalogError:'',catalogStale:false,discovery:found?.source};
    });
  }
  private failureText(error:unknown){return String((error as Error)?.message||error||'执行器尚未就绪，请稍后重试').split(/[\r\n]/)[0].slice(0,240);}
  /** Ids a scope owns or is running, for a disable confirmation. */
  scopeActive(scope:'zcode'|'opencode'){
    let active=0;
    for(const [key,client] of this.scopedClients){
      if(baseHostScope(key)!==scope)continue;
      active+=this.owners.get(client)?.size??0;
    }
    return active;
  }
  /** Close idle scoped hosts; used after a harness switch flips to disabled. */
  releaseScope(scope:'zcode'|'opencode'){
    let released=true;
    for(const [key,client] of [...this.scopedClients]){
      if(baseHostScope(key)!==scope)continue;
      if(this.owners.get(client)?.size){released=false;continue;}
      client.close();
      if(key==='opencode')this.opencodeClient=undefined;
      if(key!=='zcode'&&key!=='opencode')this.scopedClients.delete(key);
    }
    if(scope==='opencode'&&!this.opencodeClient)this.scopedClients.delete('opencode');
    return released;
  }
  constructor(
    private readonly publish:(event:GatewayEvent,meta?:AgentHostEventMeta)=>void,
    createClient:ClientFactory=(events,running,created,scope,onDisconnect)=>new AgentHostClient(events,running,created,onDisconnect,scope),
    private readonly isDelegated:(id:string)=>boolean=()=>false,
    private readonly interactionThread:(id:string)=>string|undefined=()=>undefined,
    private readonly onReconcile?:(droppedIds:string[],scope:string,runningIds:string[])=>void,
    private readonly locateExecutable:typeof findAgentExecutable=findAgentExecutable,
  ){
    const create=(scope:string)=>{
      const owned=new Set<string>();let client:AgentHostClient;
      client=createClient(
        (event,meta)=>{
          const value=event as GatewayEvent;
          if(meta?.persistOnly){this.publish(value,meta);return;}
          const resolvedMeta=this.track(value,client,owned,meta);this.publish(value,resolvedMeta);
        },
        ids=>{
          const dropped=[...owned].filter(id=>!ids.includes(id));
          owned.clear();for(const id of ids)owned.add(id);
          const reconcilable=dropped.filter(id=>{
            const owner=this.turnOwners.get(id);
            // Owner state: 0 none, 1 this client, 2 another client. The
            // policy returns a bitmask: 1 = drop the recorded turn owner,
            // 2 = report the id as reconcilable. A turn still owned by
            // another host is neither dropped nor reported.
            const action=gatewayPolicy.host_running_drop(!owner?0:owner.client===client?1:2);
            if(action&1)this.turnOwners.delete(id);
            return (action&2)!==0;
          });
          if(reconcilable.length)this.onReconcile?.(reconcilable,scope,ids);
        },
        (requestId,threadId)=>{
          owned.add(threadId);
          if(baseHostScope(scope)==='subagents')this.delegatedThreads.add(threadId);
          const saved=Promise.resolve().then(()=>this.onThreadCreated?.(requestId,threadId)).then(()=>null,error=>error);
          if(requestId)this.createdReceipts.set(requestId,saved);
        },scope,()=>this.reconnect(client),
      );
      if(baseHostScope(scope)==='subagents')this.delegationClients.add(client);
      this.owners.set(client,owned);return client;
    };
    this.createScopedClient=create;this.client=this.basePrimary=create('');this.zcodeClient=create('zcode');
    this.scopedClients.set('zcode',this.zcodeClient);
  }
  private piHost(){
    this.piClient??=this.createScopedClient('pi');
    this.scopedClients.set('pi',this.piClient);
    return this.piClient;
  }
  /** Independent-scope host for one AgentHost harness, created on first use. */
  private scopedHost(agent:string){
    const existing=this.scopedClients.get(agent);if(existing)return existing;
    let client:AgentHostClient;
    if(agent==='zcode')client=this.zcodeClient;
    else if(agent==='pi')client=this.piHost();
    else if(agent==='opencode')client=this.opencodeClient??=this.createScopedClient('opencode');
    else client=this.createScopedClient(agent);
    this.scopedClients.set(agent,client);return client;
  }
  private delegationHost(){return this.delegatedClient??=this.createScopedClient('subagents');}
  private geminiHost(){return this.geminiClient??=this.createScopedClient('gemini');}
  private reconnect(client:AgentHostClient){
    this.preparedDelegationHosts.delete(client);
    // A dropped host may come back as a new generation: cached catalog and
    // installed-path snapshots from the old one must not freeze availability.
    this.pickerCatalogCache={};this.piPickers.clear();this.pickerReads.clear();this.invalidateInstalledProbe();this.zcodeModelRead=undefined;
    if(this.closed||this.reconnectTimers.has(client))return;
    const timer=setTimeout(()=>{
      this.reconnectTimers.delete(client);
      if(!this.closed)void client.reconnectExisting().then(()=>this.releaseOldHost(client)).catch(()=>this.reconnect(client));
    },2000);
    timer.unref();this.reconnectTimers.set(client,timer);
  }
  // An outdated host of any scope retires the same way once it owns no
  // thread: detach only (its process exits on its idle timer, never killed)
  // so the next request starts or rejoins the current generation.
  private releaseOldHost(client:AgentHostClient){
    const delay=gatewayPolicy.host_release_delay(+this.closed,+client.connected,+client.outdated);
    if(delay<0)return;
    clearTimeout(this.restartTimers.get(client));
    const timer=setTimeout(()=>{
      this.restartTimers.delete(client);
      if(!this.owners.get(client)?.size)void client.restartIfIdle().catch(()=>{});
    },delay);
    timer.unref();this.restartTimers.set(client,timer);
  }
  private markStale(meta?:AgentHostEventMeta):AgentHostEventMeta{
    return {...(meta??{scope:'',seq:0,authoritativePersistence:false,sequenceGap:false}),staleLifecycle:true};
  }
  private track(event:GatewayEvent,client=this.client,owned=this.owners.get(client)!,meta?:AgentHostEventMeta):AgentHostEventMeta|undefined{
    if(event.type==='approval.requested'&&event.approvalId)this.interactions.set(event.approvalId,client);
    if(event.type==='approval.resolved'){
      this.interactions.delete(event.approvalId);
      if(event.approvalId){
        // 0 = already settled or stale replay, 1 = record, 2 = record
        // and evict the oldest settled approval (cap 512).
        const action=gatewayPolicy.host_approval_resolved(+this.settledApprovals.has(event.approvalId),+!!meta?.staleLifecycle,this.settledApprovals.size);
        if(action===0)return this.markStale(meta);
        this.settledApprovals.add(event.approvalId);
        if(action===2)this.settledApprovals.delete(this.settledApprovals.values().next().value!);
      }
      return meta;
    }
    if(!('threadId' in event)||!event.threadId)return meta;
    if(meta?.staleLifecycle)return meta;
    const threadId=event.threadId;
    if(event.type==='turn.started'){
      const turnId='turnId' in event&&typeof event.turnId==='string'?event.turnId:undefined;
      this.turnOwners.set(threadId,{
        client,
        scope:meta?.scope??'',
        hostId:meta?.hostId,
        turnId,
        authoritativePersistence:Boolean(meta?.authoritativePersistence),
      });
      // Transfer ownership cleanly from any other scope/host before claiming locally.
      for(const [otherClient,otherOwned] of this.owners){
        if(otherClient!==client)otherOwned.delete(threadId);
      }
      // An AGY desktop turn executes inside the desktop's own language server.
      // This host can never report its end, so owning it pinned every desktop
      // conversation at "running" for good — the stop button then had nothing to
      // cancel and 引导 stayed hidden. Native summaries are its status authority.
      const knownDesktop=agyDesktopSessions.knownDesktopState(threadId);
      if(knownDesktop===false)owned.add(threadId);
      else if(knownDesktop)owned.delete(threadId);
      else{
        // A delayed CLI verdict applies only to the turn that requested it.
        owned.delete(threadId);
        const ownerRecord=this.turnOwners.get(threadId);
        const runningSnapshot=client.runningIds;
        void agyDesktopSessions.isDesktopSessionRustAsync(threadId).then(desktop=>{
          if(this.closed||desktop!==false||client.runningIds!==runningSnapshot||this.turnOwners.get(threadId)!==ownerRecord)return;
          this.owners.get(client)?.add(threadId);
        }).catch(()=>{});
      }
      return meta;
    }
    if(event.type==='thread.started'){
      // Opening a desktop-owned conversation does not transfer its running turn.
      // Ownership is established by turn.started or the host's active-ID snapshot.
      const owner=this.turnOwners.get(threadId);
      if(gatewayPolicy.host_thread_started_delete(+(event.thread?.status==='running'),!owner?0:owner.client===client?1:2))owned.delete(threadId);
      return meta;
    }
    if(event.type==='turn.completed'){
      const turnId='turnId' in event&&typeof event.turnId==='string'?event.turnId:undefined;
      const owner=this.turnOwners.get(threadId);
      // Owner state 0/1/2 = none/this client/another client. Host compare:
      // 0 = ids not both present, 1 = equal, 2 = differ. Turn state:
      // 0 = owner has no turnId (an un-tagged completion may settle it),
      // 1 = owner has a turnId the completion lacks, 2 = equal, 3 = differ.
      // The policy keeps the original priority: foreign owner, then host
      // generation, then turn identity. 1 settles, 0 is stale.
      const hostCmp=!owner?.hostId||!meta?.hostId?0:owner.hostId===meta.hostId?1:2;
      const turnState=!owner?.turnId?0:!turnId?1:owner.turnId===turnId?2:3;
      if(!gatewayPolicy.host_turn_completed(!owner?0:owner.client===client?1:2,hostCmp,turnState))return this.markStale(meta);
      this.turnOwners.delete(threadId);
      owned.delete(threadId);
      this.releaseOldHost(client);
    }
    return meta;
  }
  private forThread(id='',model='',agent?:string){
    // Owner/scope/target selection is shared with the desktop sidecar via
    // harnessReader; the gateway-only controls around it (delegation host,
    // scope/harness enablement asserts) stay here.
    const owner=findScopedOwner(this.owners,id);
    if(owner)return owner;
    if(id&&(this.delegatedThreads.has(id)||this.isDelegated(id)))return this.delegationHost();
    // The switch applies to the harness, not to whichever host happens to be
    // current: a normal primary still must refuse a closed zcode/opencode turn.
    const target=targetAgentForThread(id,model,agent);
    if(target==='zcode')this.assertScopeEnabled('zcode');
    else if(target==='opencode')this.assertScopeEnabled('opencode');
    else this.assertHarnessEnabled(target);
    const scope=resolveHarnessScope(target,this.client.outdated===true);
    // Every AgentHost harness migrates off an outdated primary the same
    // way (older primaries also cannot redeem a Huddle wake). An in-flight
    // turn keeps its owner above; a thread with no live turn starts its
    // next turn on the scope the current primary state selects.
    return scope?this.scopedHost(scope):this.client;
  }
  private async catalogHost(){
    await this.client.connect();
    // An old host can drain its tasks without blocking a newly installed harness.
    // Once the primary has upgraded, stop keeping the temporary host alive when idle.
    if(this.client.outdated){
      // A switched-off harness contributes nothing to a catalogue; returning
      // null keeps the primary's own rows instead of failing the whole call.
      if(!this.enabledScopes.has('zcode'))return null;
      return this.zcodeClient;
    }
    for(const client of new Set(this.scopedClients.values())){
      if(client===this.client||client===this.delegatedClient||client===this.geminiClient)continue;
      if(!this.owners.get(client)?.size&&client.canDetach!==false)client.close();
    }
    return null;
  }
  async ready(){
    const [delegatedInfo,geminiInfo]=await Promise.all([readAgentHostInfoAsync('subagents'),readAgentHostInfoAsync('gemini')]);
    const delegated=delegatedInfo?this.delegationHost():undefined;
    const gemini=geminiInfo?this.geminiHost():undefined;
    // Reattach every independent scope that already has a host so its
    // running snapshot repopulates ownership after a gateway restart:
    // in-flight turns keep their owner even if the primary has since
    // upgraded, while idle outdated scopes release below.
    const generations=(await existingHostGenerations()).filter(scope=>{
      const base=baseHostScope(scope);
      return AGENT_HOST_AGENTS.includes(base)||base==='gemini'||base==='subagents'||base==='primary';
    });
    const agentInfos=await Promise.all(AGENT_HOST_AGENTS.map(agent=>readAgentHostInfoAsync(agent)));
    const scoped=[...AGENT_HOST_AGENTS.filter((_,i)=>agentInfos[i]),...generations]
      .map(agent=>this.scopedHost(agent));
    const primary=this.basePrimary;
    const primaryKey=await currentHostScope('primary');
    const existingPrimary=this.scopedClients.get(primaryKey);
    await Promise.all([
      (existingPrimary?primary.connectExisting():primary.connect()).then(()=>this.releaseOldHost(primary)).catch(error=>{this.reconnect(primary);throw error;}),
      delegated?.connectExisting().then(()=>this.releaseOldHost(delegated)),
      gemini?.connectExisting().then(()=>this.releaseOldHost(gemini)),
      ...scoped.map(client=>client.connectExisting().then(()=>this.releaseOldHost(client)).catch(()=>{})),
    ]);
    // Keep the original clients in owners for replay and live controls. All
    // new catalog reads and turns share a single current primary, even if
    // the unversioned endpoint is still draining (or has since disappeared).
    if((existingPrimary?.connected&&!existingPrimary.outdated)||(primary.connected&&primary.version&&primary.outdated)){
      this.client=this.scopedHost(primaryKey);
    }else this.client=primary;
    if(!this.client.connected)await this.client.connect();
    for(const base of ['subagents','gemini'] as const){
      const current=this.scopedClients.get(await currentHostScope(base));
      if(!current?.connected||current.outdated)continue;
      if(base==='subagents')this.delegatedClient=current;
      else this.geminiClient=current;
    }
  }
  owns(id:string){for(const owned of this.owners.values())if(owned.has(id))return true;return false;}
  /** Snapshot of every thread `owns` accepts, enumerated from the live owner sets (never the store or history). A fresh array per call. */
  ownedThreadIds():string[]{return [...new Set([...this.owners.values()].flatMap(owned=>[...owned]))];}
  connected(id:string){return this.forThread(id).connected;}
  private scopedModels(refresh:boolean){
    if(!refresh&&this.zcodeModelRead)return this.zcodeModelRead;
    const read=(this.zcodeClient.request('models',[refresh]) as ReturnType<AgentSessionPort['models']>)
      .finally(()=>{if(this.zcodeModelRead===read)this.zcodeModelRead=undefined;});
    return this.zcodeModelRead=read;
  }
  // Older hosts answer dispatch:pi with their general picker, which still
  // carries the backend checks missing from their original Pi-only reply.
  async dispatchPreview(agent:'pi'|'zcode'){
    const cache=this.pickerCatalogCache;
    const isCurrent=()=>cache===this.pickerCatalogCache&&this.harnessAllowed(agent)&&this.envEnabled(agent);
    if(agent==='pi'){
      if(!isCurrent())return;
      const [value,probe]=await Promise.all([
        this.client.request('pickerCatalog',[false,false,'dispatch:pi']) as Promise<PickerCatalogValue>,
        this.probeInstalled('pi'),
      ]);
      if(!isCurrent()||!value.backends.some(row=>row.agent==='pi'))return;
      // Older primaries mark Pi pending while unrelated providers refresh.
      // Join their Pi-specific validation instead of launching scoped ZCode.
      const pi:PickerCatalogValue=value.pending.includes('pi')?await this.pickerCatalog(false,false,{piOnly:true}):value;
      if(!isCurrent()||!pi.models.length||pi.piSourceStamp&&pi.piSourceStamp!==piPickerStamp())return;
      return {isCurrent,models:pi.models.filter(row=>modelAgent(row.model)==='pi'),
        backends:this.withInstalledAvailability(value.backends.filter(row=>row.agent==='pi'),false,probe)};
    }
    // The scoped ZCode host reads only the ZCode catalogue (its host env is
    // restricted to zcode), so a current primary host does not need the full
    // external picker to answer an auto-dispatch candidate query.
    if(!this.harnessAllowed('zcode')||!this.envEnabled('zcode'))return;
    const current=this.zcodeClient;
    const [models,backends,probe]=await Promise.all([
      this.scopedModels(false),
      current.request('backends',[false]) as ReturnType<AgentSessionPort['backends']>,
      this.probeInstalled('zcode').catch(()=>undefined),
    ]);
    if(!isCurrent())return;
    return {isCurrent,models:models.filter(row=>modelAgent(row.model)==='zcode'),
      backends:this.withInstalledAvailability(backends.filter(row=>row.agent==='zcode'),false,probe)};
  }
  async models(refresh=false){
    try{
      const current=await this.catalogHost();
      const primary=this.client.request('models',[refresh]) as ReturnType<AgentSessionPort['models']>;
      if(!current)return primary.then(rows=>rows.filter(row=>this.harnessAllowed(modelAgent(row.model))));
      const [old,latest]=await Promise.all([primary,this.scopedModels(refresh)]);
      return [...old.filter(row=>modelAgent(row.model)!=='zcode'),...latest.filter(row=>modelAgent(row.model)==='zcode')].filter(row=>this.harnessAllowed(modelAgent(row.model)));
    }catch{
      // Host not started yet or failed to start: the directory stays usable
      // through the probe-backed backends; model rows arrive once it starts.
      return [];
    }
  }
  async backends(viaPublic=false){
    try{
      const current=await this.catalogHost();
      const primary=this.client.request('backends',[viaPublic]) as ReturnType<AgentSessionPort['backends']>;
      const kept=!current?this.keepEnabled(await primary):this.keepEnabled(replaceZcode(...await Promise.all([primary,current.request('backends',[viaPublic]) as ReturnType<AgentSessionPort['backends']>]) as [Awaited<ReturnType<AgentSessionPort['backends']>>,Awaited<ReturnType<AgentSessionPort['backends']>>]));
      return this.withInstalledAvailability(kept,viaPublic,await this.probeInstalled().catch(()=>undefined));
    }catch(error){
      return this.synthesizedBackends(viaPublic,await this.probeInstalled().catch(()=>this.installedProbe?.rows),false,this.failureText(error));
    }
  }
  async pickerCatalog(refresh=false,viaPublic=false,options?:{budgetMs?:number;piOnly?:boolean}){
    const key=viaPublic?'public':'local';
    if(refresh)this.piPickers.clear();
    // Pi belongs to the primary, even when an older host is draining and
    // ZCode has switched over. No CLI availability scan is needed here.
    if(options?.piOnly){
      if(!this.harnessAllowed('pi')||!this.envEnabled('pi'))return {models:[],pending:[],backends:[]};
      const stamp=piPickerStamp(),cached=this.piPickers.get(key);
      if(cached&&cached.stamp===stamp&&cached.until>Date.now())return cached.value;
      const piKey=key+':pi:'+stamp;
      let read=this.pickerReads.get(piKey);
      if(!read){
        const pending=(this.client.request('pickerCatalog',[false,viaPublic,'pi']) as Promise<PickerCatalogValue>)
          .then(value=>{
            // Cache membership, never mint a source stamp for an old host.
            const pi={models:value.models.filter(row=>modelAgent(row.model)==='pi'),pending:[],backends:value.backends.filter(row=>row.agent==='pi'),piSourceStamp:value.piSourceStamp};
            if(pi.models.length&&!value.pending.includes('pi')&&this.pickerReads.get(piKey)===pending&&
              (!pi.piSourceStamp||pi.piSourceStamp===stamp)&&stamp===piPickerStamp()){
              this.piPickers.set(key,{stamp,until:Date.now()+30000,value:pi});
            }
            return pi;
          })
          .finally(()=>{if(this.pickerReads.get(piKey)===pending)this.pickerReads.delete(piKey);});
        this.pickerReads.set(piKey,pending);read=pending;
      }
      const value=await read;
      return this.harnessAllowed('pi')&&this.envEnabled('pi')?value:{models:[],pending:[],backends:[]};
    }
    const cache=this.pickerCatalogCache;
    const requestKey=key+(refresh?':refresh':'');
    let read=this.pickerReads.get(requestKey);
    // Share only the host work. Each client keeps its own deadline and scope.
    const fetchCatalog=async()=>{
      const current=await this.catalogHost();
      const primary=this.client.request('pickerCatalog',[refresh,viaPublic]) as ReturnType<AgentSessionPort['pickerCatalog']>;
      if(!current)return primary.then(value=>({sourceTimings:value.sourceTimings,piSourceStamp:value.piSourceStamp,models:value.models.filter(row=>this.harnessAllowed(modelAgent(row.model))),
        pending:value.pending.filter(agent=>this.harnessAllowed(agent)),backends:this.keepEnabled(value.backends)}));
      const [old,latest]=await Promise.all([primary.then(value=>{
        this.primaryPickers.set(read!,value);
        return value;
      }),current.request('pickerCatalog',[refresh,viaPublic]) as ReturnType<AgentSessionPort['pickerCatalog']>]);
      return {sourceTimings:[...(old.sourceTimings??[]).filter(t=>t.agent!=='zcode'),...(latest.sourceTimings??[]).filter(t=>t.agent==='zcode')],piSourceStamp:old.piSourceStamp,models:[...old.models.filter(row=>modelAgent(row.model)!=='zcode'),...latest.models.filter(row=>modelAgent(row.model)==='zcode')].filter(row=>this.harnessAllowed(modelAgent(row.model))),
        pending:[...old.pending.filter(agent=>agent!=='zcode'),...latest.pending.filter(agent=>agent==='zcode')].filter(agent=>this.harnessAllowed(agent)),backends:this.keepEnabled(replaceZcode(old.backends,latest.backends))};
    };
    if(!read){
      const pending=fetchCatalog().finally(()=>{
        if(this.pickerReads.get(requestKey)===pending)this.pickerReads.delete(requestKey);
      });
      this.pickerReads.set(requestKey,pending);
      read=pending;
    }
    // Partial pickers are contractually bounded: when a budget is supplied a
    // slow or cold-starting host must not hold the HTTP response. The read
    // keeps running in the background and lands in the cache for the next
    // poll; until then the last snapshot (or an all-pending empty one) wins.
    const allPending=()=>Object.keys(agentNames).filter(agent=>agent!=='codex'&&this.harnessAllowed(agent)) as CliAgent[];
    const cacheWrite=(next:PickerCatalogValue)=>{
      cache[key]=next;
      if(!next.pending.includes('pi'))this.piPickers.delete(key);
    };
    if(options?.budgetMs===undefined){
      try{
        const [value,probe]=await Promise.all([read,this.probeInstalled(undefined,refresh).catch(()=>undefined)]);
        cacheWrite(value);
        return {...value,backends:this.withInstalledAvailability(value.backends,viaPublic,probe)};
      }
      catch(error){
        const value={models:[],pending:allPending(),backends:this.synthesizedBackends(viaPublic,await this.probeInstalled(undefined,refresh).catch(()=>this.installedProbe?.rows),false,this.failureText(error))};
        cacheWrite(value);return value;
      }
    }
    // The budget covers both halves of the answer. The installed-CLI probe is a
    // real locate per harness (eight lookups, ~700ms measured on a slow host)
    // and used to run *after* the catalog settled, so a host that answered
    // immediately still held the picker for the whole probe. Both start
    // together and the response is due at the budget; anything still running
    // refreshes the cache for the next poll instead of extending this one.
    const probeRead=this.probeInstalled(undefined,refresh).catch(()=>this.installedProbe?.rows);
    let probeRows:Awaited<ReturnType<RemoteAgentSessions['probeInstalled']>>|undefined;
    const probeTracked=probeRead.then(rows=>{probeRows=rows;});
    let value:PickerCatalogValue|undefined,failure:unknown,failed=false,readDone=false;
    const readTracked=(async()=>{try{value=await read;}catch(error){failed=true;failure=error;}finally{readDone=true;}})();
    await catalogReadBudget(Promise.all([readTracked,probeTracked]),options.budgetMs);
    const probe=probeRows??this.installedProbe?.rows;
    // Serve a stored snapshot re-derived against the probes and switches as they
    // are *now*: a harness disabled since the snapshot was taken drops out and a
    // CLI located since then becomes selectable, so an old cache cannot freeze
    // the directory on stale disablement or stale executable paths.
    const serve=(raw:PickerCatalogValue):PickerCatalogValue=>({piSourceStamp:raw.piSourceStamp,models:raw.models.filter(row=>this.harnessAllowed(modelAgent(row.model))),
      pending:raw.pending.filter(agent=>this.harnessAllowed(agent)),
      backends:this.withInstalledAvailability(this.keepEnabled(raw.backends),viaPublic,probe)});
    if(readDone){
      if(failed){
        // A failed read keeps the unbudgeted answer: no stale rows mask it.
        const fallback:PickerCatalogValue={models:[],pending:allPending(),backends:this.synthesizedBackends(viaPublic,probe,false,this.failureText(failure))};
        cacheWrite(fallback);return fallback;
      }
      cacheWrite(value!);return serve(value!);
    }
    const cached=cache[key];
    // The halves that missed the budget still finish in the background and land
    // in the cache, so the next poll starts from a complete snapshot.
    void Promise.all([readTracked,probeTracked]).then(()=>{
      if(!readDone||failed)return;
      if(cache[key]!==cached)return;
      cacheWrite(value!);
    });
    const primary=this.primaryPickers.get(read);
    if(primary&&cache===this.pickerCatalogCache){
      // A draining primary cannot advertise ZCode, even when it still has
      // old rows. Keep the last scoped snapshot until its replacement lands.
      const zcode=cached?.models.filter(row=>modelAgent(row.model)==='zcode')??[];
      return serve({piSourceStamp:primary.piSourceStamp,
        models:[...primary.models.filter(row=>modelAgent(row.model)!=='zcode'),...zcode],
        backends:replaceZcode(primary.backends,cached?.backends??[]),
        pending:[...primary.pending.filter(agent=>agent!=='zcode'),'zcode']});
    }
    if(cached)return serve(cached);
    return {models:[],pending:allPending(),backends:this.synthesizedBackends(viaPublic,probe)};
  }
  async officialModels(agent:'claude'|'antigravity',refresh=false){return await this.client.request('officialModels',[agent,refresh]) as Awaited<ReturnType<AgentSessionPort['officialModels']>>;}
  async health(refresh=false,viaPublic=false){
    try{
      const current=await this.catalogHost();
      const primary=this.client.request('health',[refresh,viaPublic]) as ReturnType<AgentSessionPort['health']>;
      let rows:Awaited<ReturnType<AgentSessionPort['health']>>;
      if(!current)rows=this.keepEnabled(await primary);
      else{
        const [old,latest]=await Promise.all([primary,current.request('health',[refresh,viaPublic]) as ReturnType<AgentSessionPort['health']>]);
        rows=this.keepEnabled(replaceZcode(old,latest.map(row=>row.agent==='zcode'?{...row,activeCount:row.activeCount+(old.find(row=>row.agent==='zcode')?.activeCount||0)}:row)));
      }
      const merged=rows;
      return this.withInstalledAvailability(merged,viaPublic,await this.probeInstalled(undefined,refresh).catch(()=>undefined)).map(row=>({...row,state:row.available?'ready':'unavailable'}));
    }catch(error){
      const probe=await this.probeInstalled(undefined,refresh).catch(()=>this.installedProbe?.rows);
      return this.synthesizedBackends(viaPublic,probe,false,this.failureText(error)).map(row=>({agent:row.agent,name:row.name,installed:row.installed,available:row.available,publicAllowed:row.publicAllowed,state:row.available?'ready':'unavailable',reason:row.reason,version:'',versionError:'',activeCount:0,modelCount:null,supportsImages:row.supportsImages,supportsApproval:row.supportsApproval,checkedAt:new Date().toISOString(),lastFailure:null}));
    }
  }
  async validate(model?:string,id?:string){await this.forThread(id,model).request('validate',[model,id]);}
  async usage(id:string,agent?:Parameters<AgentSessionPort['usage']>[1],model?:string,metaSnapshot?:Parameters<AgentSessionPort['usage']>[3]){
    const client=this.forThread(id,model,agent);
    const checkAgy=id.startsWith('antigravity-');
    // Only ZCode's fast path may supply a snapshot, including an explicit null.
    const params=metaSnapshot===undefined||agent!=='zcode'?[id,agent,model]:[id,agent,model,metaSnapshot];
    // Same-version hosts already compute authoritative AGY usage (including fallbackSession).
    if(checkAgy&&client.connected&&!client.outdated){
      return await client.request('usage',params) as Awaited<ReturnType<AgentSessionPort['usage']>>;
    }
    const eagerLegacyTokens=checkAgy&&client.connected&&client.outdated?agyWorkerCall<AgyTokens>('readAgyThreadTokens',[id]):null;
    const usage=await client.request('usage',params) as Awaited<ReturnType<AgentSessionPort['usage']>>;
    const tokens=eagerLegacyTokens?await eagerLegacyTokens:checkAgy&&client.outdated?await agyWorkerCall<AgyTokens>('readAgyThreadTokens',[id]):null;
    const resolved=tokens?{...usage,tokens}:usage;
    return threadAgent(id)==='pi'?withPiCacheAccounting(resolved):resolved;
  }
  async steer(id:string,text:string,images:Parameters<AgentSessionPort['steer']>[2]=[],files:Parameters<AgentSessionPort['steer']>[3]=[],requestId?:string,permission?:string,model?:string,effort?:string,options?:Parameters<AgentSessionPort['steer']>[8]){
    // A running AgentHost may predate the gateway upgrade. Never send it
    // a second stdin line just because it still advertises CLI steering.
    if(await this.agyNeedsPromptCapability(id)&&!(await this.settings(id)).agyPromptSteer)throw new SubmissionNotStartedError('AGY 当前轮次不可引导，请使用排队发送');
    const result=await this.forThread(id).request('steer',[id,text,images,files,requestId,permission,model,effort,options]).catch((error:unknown)=>{
      if(threadAgent(id)==='antigravity'&&error instanceof SubmissionFailure&&error.kind==='not_started')throw new SubmissionNotStartedError(error);
      throw error;
    }) as {delivery?:'guide'|'queue'}|undefined;
    return {delivery:result?.delivery==='queue'?'queue' as const:'guide' as const};
  }
  async interruptExpected(id:string,turnId:string){await this.forThread(id).request('interruptExpected',[id,turnId]);}
  // The host process owns the CLI child that raised the interaction, so its
  // question/approval resolvers live there — delegate, never answer locally.
  async askQuestionsPublic(id:string,input:unknown){
    return await this.forThread(id).request('askQuestionsPublic',[id,input]) as Record<string,string>|null;
  }
  async approveToolCallPublic(id:string,params:unknown){
    return await this.forThread(id).request('approveToolCallPublic',[id,params])===true;
  }
  private async agyNeedsPromptCapability(id:string){
    return threadAgent(id)==='antigravity'&&!(await agyDesktopSessions.isDesktopSessionAsync(id));
  }
  async settings(id:string){
    const result=await this.forThread(id).request('settings',[id]) as AgentSettings;
    return result.canSteer&&!result.agyPromptSteer&&await this.agyNeedsPromptCapability(id)?{...result,canSteer:false}:result;
  }
  // Desktop-owned DSH turns have no run in the host's ledger, so this has to be
  // answered there: the bridge that owns the Agent lives in the host process.
  async deepseekSteerable(id:string){return await this.forThread(id).request('deepseekSteerable',[id])===true;}
  // Same reason as deepseekSteerable: only the host process can interrupt a
  // desktop turn, and it can do so without a turn id of its own.
  async interruptDesktop(id:string){await this.forThread(id).request('interruptDesktop',[id]);}
  async resume(id:string){await this.forThread(id).request('resume',[id]);}
  control(id:string,operation:Parameters<NonNullable<AgentSessionPort['control']>>[1]){return this.forThread(id).request('control',[id,operation]) as ReturnType<NonNullable<AgentSessionPort['control']>>;}
  async handle(command:unknown){
    const value=command as {threadId?:string;model?:string;requestId?:string;subagentPolicy?:{geminiWorkspace?:string}};
    // A switched-off harness must not start a turn. Checked before any host is
    // reached, so a stale picker selection cannot resurrect a closed harness.
    const target=value.model?modelAgent(value.model):value.threadId?threadAgent(value.threadId):null;
    this.assertHarnessEnabled(target);
    // New explicit delegations use the current isolated host. An old primary
    // keeps its existing tasks and never silently ignores a new policy shape.
    const owner=[...this.owners].find(([,owned])=>value.threadId&&owned.has(value.threadId))?.[0];
    let client=owner||(value.subagentPolicy?.geminiWorkspace?this.geminiHost():value.subagentPolicy?this.delegationHost():this.forThread(value.threadId,value.model));
    const commandType=(command as {type?:string}).type;
    const switchOutdated=async()=>{
      if(!((commandType==='thread.start'||commandType==='turn.start'||commandType==='huddle.wake')
        &&client.outdated&&(client.connected||client.version)&&owner!==client
        &&!(value.threadId&&client.runningIds?.has(value.threadId))))return;
      const isPrimary=client===this.client;
      const base=client===this.geminiClient?'gemini':client===this.delegatedClient?'subagents':isPrimary?'primary':target;
      if(!base)return;
      this.releaseOldHost(client);
      const next=this.scopedHost(await currentHostScope(base));
      if(next===client)return;
      client=next;
      if(isPrimary)this.client=client;
      else if(base==='subagents')this.delegatedClient=client;
      else if(base==='gemini')this.geminiClient=client;
    };
    if(!owner&&['thread.start','turn.start','huddle.wake'].includes(commandType||'')){
      const isPrimary=client===this.client;
      const base=client===this.geminiClient?'gemini':client===this.delegatedClient?'subagents':isPrimary?'primary':target;
      if(base&&!isPrimary&&!client.connected&&await readAgentHostInfoAsync(base))await client.connectExisting();
      await switchOutdated();
    }
    try{
      if(value.subagentPolicy?.geminiWorkspace){
        await client.connect();
        if(client.outdatedGeminiPolicy){
          if(client.canDetach)client.close();
          throw Error('Gemini 子代理执行器正在更新工作区权限，请稍后重试');
        }
      }
      // Connect-time discovery can mark a previously unknown host outdated
      // (e.g. a freshly upgraded gateway before any turn ran). Switch once
      // to the current revision for idle fresh turns while leaving live owners
      // untouched to drain.
      await switchOutdated();
      // A fresh turn never starts on an outdated generation — including an
      // independent scope that itself expired. The owning host of a live
      // turn is exempt (it keeps draining); an idle outdated host detaches
      // so it exits on its idle timer and the retry starts the current
      // build. Never kill the process.
      if((commandType==='thread.start'||commandType==='turn.start'||commandType==='huddle.wake')
        &&client.outdated&&(client.connected||client.version)&&owner!==client
        &&!(value.threadId&&client.runningIds?.has(value.threadId))){
        if(client.canDetach)client.close();
        throw new SubmissionFailure('not_started','执行器正在更新或退出，请稍后重试');
      }
      if(value.subagentPolicy&&(!client.connected||!this.preparedDelegationHosts.has(client))){
        await client.request('pickerCatalog',target==='pi'?[false,false,'dispatch:pi']:[false,false]);this.preparedDelegationHosts.add(client);
      }
      await client.request('handle',[command]);
    }
    finally{
      this.releaseOldHost(client);
      const saved=value.requestId?this.createdReceipts.get(value.requestId):undefined;
      if(saved){
        const error=await saved;
        if(this.createdReceipts.get(value.requestId!)===saved)this.createdReceipts.delete(value.requestId!);
        if(error)throw new SubmissionFailure('uncertain',`会话记录保存失败，发送结果待确认：${String(error instanceof Error?error.message:error)}`);
      }
    }
  }
  private interactionHost(id:string){return this.interactions.get(id)||this.forThread(this.interactionThread(id));}
  async resolveApproval(id:string,decision:'accept'|'decline'){await this.interactionHost(id).request('resolveApproval',[id,decision]);}
  async answerQuestions(id:string,answers:Record<string,{answers:string[]}>){await this.interactionHost(id).request('answerQuestions',[id,answers]);}
  async forget(id:string){await this.forThread(id).request('forget',[id]);}
  async close(){this.closed=true;for(const timer of this.restartTimers.values())clearTimeout(timer);for(const timer of this.reconnectTimers.values())clearTimeout(timer);for(const client of this.owners.keys())client.close();}
}
