import {AgentHostClient,readAgentHostInfo,type AgentHostEventMeta} from './agentHostProtocol.js';
import type {AgentSessionPort,AgentSettings} from './agentSessions.js';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import type {StateStore} from './stateStore.js';
import {readAgyThreadTokens} from './agySessionTokens.js';
import {agentNames,modelAgent,threadAgent} from './agentProtocol.js';
import {agyDesktopSessions} from './agyDesktopSessions.js';
import {SubmissionFailure} from './submissionErrors.js';

export type HostedLifecycleStore=Pick<StateStore,'refreshApproval'|'refreshThreadProjection'|'upsertThread'|'threads'>;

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
  private readonly client:AgentHostClient;
  private readonly zcodeClient:AgentHostClient;
  private opencodeClient?:AgentHostClient;
  private delegatedClient?:AgentHostClient;
  private createScopedClient:(scope:string)=>AgentHostClient;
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
  /**
   * Enable or disable a scoped agent host. Disabling closes the client, which
   * drops its reconnect timer and releases the scope so the host can exit on
   * its own idle timer; re-enabling makes the next request lazily start a new
   * one. Active turns are never killed here — callers check `scopeActive`
   * first and ask the user.
   */
  setScopeEnabled(scope:'zcode'|'opencode',enabled:boolean){if(enabled)this.enabledScopes.add(scope);else this.enabledScopes.delete(scope);}
  scopeEnabled(scope:'zcode'|'opencode'){return this.enabledScopes.has(scope);}
  /** The gateway owns the config; this layer only asks whether a harness is on. */
  setHarnessEnabledCheck(check:(agent:string)=>boolean){this.harnessEnabled=check;}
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
  /** Ids a scope owns or is running, for a disable confirmation. */
  scopeActive(scope:'zcode'|'opencode'){
    const client=scope==='zcode'?this.zcodeClient:this.opencodeClient;
    return client?this.owners.get(client)?.size??0:0;
  }
  /** Close idle scoped hosts; used after a harness switch flips to disabled. */
  releaseScope(scope:'zcode'|'opencode'){
    if(scope==='zcode'){
      if(this.owners.get(this.zcodeClient)?.size)return false;
      this.zcodeClient.close();return true;
    }
    const client=this.opencodeClient;
    if(client&&this.owners.get(client)?.size)return false;
    client?.close();this.opencodeClient=undefined;return true;
  }
  constructor(
    private readonly publish:(event:GatewayEvent,meta?:AgentHostEventMeta)=>void,
    createClient:ClientFactory=(events,running,created,scope,onDisconnect)=>new AgentHostClient(events,running,created,onDisconnect,scope),
    private readonly isDelegated:(id:string)=>boolean=()=>false,
    private readonly interactionThread:(id:string)=>string|undefined=()=>undefined,
    private readonly onReconcile?:(droppedIds:string[],scope:string,runningIds:string[])=>void,
  ){
    const create=(scope:string)=>{
      const owned=new Set<string>();let client:AgentHostClient;
      client=createClient(
        (event,meta)=>{const value=event as GatewayEvent;const resolvedMeta=this.track(value,client,owned,meta);this.publish(value,resolvedMeta);},
        ids=>{
          const dropped=[...owned].filter(id=>!ids.includes(id));
          owned.clear();for(const id of ids)owned.add(id);
          const reconcilable=dropped.filter(id=>{
            const owner=this.turnOwners.get(id);
            if(owner&&owner.client!==client)return false;
            if(owner?.client===client)this.turnOwners.delete(id);
            return true;
          });
          if(reconcilable.length)this.onReconcile?.(reconcilable,scope,ids);
        },
        (requestId,threadId)=>{
          owned.add(threadId);
          if(scope==='subagents')this.delegatedThreads.add(threadId);
          const saved=Promise.resolve().then(()=>this.onThreadCreated?.(requestId,threadId)).then(()=>null,error=>error);
          if(requestId)this.createdReceipts.set(requestId,saved);
        },scope,()=>this.reconnect(client),
      );
      this.owners.set(client,owned);return client;
    };
    this.createScopedClient=create;this.client=create('');this.zcodeClient=create('zcode');
  }
  private delegationHost(){return this.delegatedClient??=this.createScopedClient('subagents');}
  private reconnect(client:AgentHostClient){
    this.preparedDelegationHosts.delete(client);
    if(this.closed||this.reconnectTimers.has(client))return;
    const timer=setTimeout(()=>{
      this.reconnectTimers.delete(client);
      if(!this.closed)void client.connect().catch(()=>this.reconnect(client));
    },2000);
    timer.unref();this.reconnectTimers.set(client,timer);
  }
  private markStale(meta?:AgentHostEventMeta):AgentHostEventMeta{
    return {...(meta??{scope:'',seq:0,authoritativePersistence:false,sequenceGap:false}),staleLifecycle:true};
  }
  private track(event:GatewayEvent,client=this.client,owned=this.owners.get(client)!,meta?:AgentHostEventMeta):AgentHostEventMeta|undefined{
    if(event.type==='approval.requested'&&event.approvalId)this.interactions.set(event.approvalId,client);
    if(event.type==='approval.resolved'){
      this.interactions.delete(event.approvalId);
      if(event.approvalId){
        if(this.settledApprovals.has(event.approvalId)||meta?.staleLifecycle)return this.markStale(meta);
        this.settledApprovals.add(event.approvalId);
        if(this.settledApprovals.size>512)this.settledApprovals.delete(this.settledApprovals.values().next().value!);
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
      if(!agyDesktopSessions.isDesktopSession(threadId))owned.add(threadId);
      return meta;
    }
    if(event.type==='thread.started'){
      // Opening a desktop-owned conversation does not transfer its running turn.
      // Ownership is established by turn.started or the host's active-ID snapshot.
      const owner=this.turnOwners.get(threadId);
      if(event.thread?.status!=='running'&&(!owner||owner.client===client))owned.delete(threadId);
      return meta;
    }
    if(event.type==='turn.completed'){
      const turnId='turnId' in event&&typeof event.turnId==='string'?event.turnId:undefined;
      const owner=this.turnOwners.get(threadId);
      if(owner){
        if(owner.client!==client)return this.markStale(meta);
        if(owner.hostId&&meta?.hostId&&owner.hostId!==meta.hostId)return this.markStale(meta);
        if(owner.turnId&&turnId&&owner.turnId!==turnId)return this.markStale(meta);
        // Legacy hosts without turnId can only settle a legacy un-tagged active turn.
        if(owner.turnId&&!turnId)return this.markStale(meta);
      }
      this.turnOwners.delete(threadId);
      owned.delete(threadId);
      clearTimeout(this.restartTimers.get(client));
      if(client.connected){const timer=setTimeout(()=>void client.restartIfIdle().catch(()=>{}),2000);timer.unref();this.restartTimers.set(client,timer);}
    }
    return meta;
  }
  private forThread(id='',model='',agent?:string){
    for(const [client,owned] of this.owners)if(owned.has(id))return client;
    if(id&&(this.delegatedThreads.has(id)||this.isDelegated(id)))return this.delegationHost();
    // The switch applies to the harness, not to whichever host happens to be
    // current: a normal primary still must refuse a closed zcode/opencode turn.
    const target=agent==='zcode'||agent==='opencode'?agent
      :model?modelAgent(model)
      :id?threadAgent(id)
      :null;
    if(target==='zcode')this.assertScopeEnabled('zcode');
    else if(target==='opencode')this.assertScopeEnabled('opencode');
    else this.assertHarnessEnabled(target);
    if(this.client.outdated&&target==='opencode')return this.opencodeClient??=this.createScopedClient('opencode');
    if((target==='zcode')&&this.client.outdated)return this.zcodeClient;
    return this.client;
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
    if(!this.owners.get(this.zcodeClient)?.size)this.zcodeClient.close();
    if(this.opencodeClient&&!this.owners.get(this.opencodeClient)?.size)this.opencodeClient.close();
    return null;
  }
  async ready(){
    const delegated=readAgentHostInfo('subagents')?this.delegationHost():undefined;
    await Promise.all([
      this.client.connect().catch(error=>{this.reconnect(this.client);throw error;}),
      delegated?.connectExisting(),
    ]);
  }
  owns(id:string){return [...this.owners.values()].some(owned=>owned.has(id));}
  connected(id:string){return this.forThread(id).connected;}
  async models(refresh=false){
    const current=await this.catalogHost();
    const primary=this.client.request('models',[refresh]) as ReturnType<AgentSessionPort['models']>;
    if(!current)return primary.then(rows=>rows.filter(row=>this.harnessAllowed(modelAgent(row.model))));
    const [old,latest]=await Promise.all([primary,current.request('models',[refresh]) as ReturnType<AgentSessionPort['models']>]);
    return [...old.filter(row=>modelAgent(row.model)!=='zcode'),...latest.filter(row=>modelAgent(row.model)==='zcode')].filter(row=>this.harnessAllowed(modelAgent(row.model)));
  }
  async backends(viaPublic=false){
    const current=await this.catalogHost();
    const primary=this.client.request('backends',[viaPublic]) as ReturnType<AgentSessionPort['backends']>;
    if(!current)return primary.then(rows=>this.keepEnabled(rows));
    const [old,latest]=await Promise.all([primary,current.request('backends',[viaPublic]) as ReturnType<AgentSessionPort['backends']>]);return this.keepEnabled(replaceZcode(old,latest));
  }
  async pickerCatalog(refresh=false,viaPublic=false){
    const current=await this.catalogHost();
    const primary=this.client.request('pickerCatalog',[refresh,viaPublic]) as ReturnType<AgentSessionPort['pickerCatalog']>;
    if(!current)return primary.then(value=>({models:value.models.filter(row=>this.harnessAllowed(modelAgent(row.model))),
      pending:value.pending.filter(agent=>this.harnessAllowed(agent)),backends:this.keepEnabled(value.backends)}));
    const [old,latest]=await Promise.all([primary,current.request('pickerCatalog',[refresh,viaPublic]) as ReturnType<AgentSessionPort['pickerCatalog']>]);
    return {models:[...old.models.filter(row=>modelAgent(row.model)!=='zcode'),...latest.models.filter(row=>modelAgent(row.model)==='zcode')].filter(row=>this.harnessAllowed(modelAgent(row.model))),
      pending:[...old.pending.filter(agent=>agent!=='zcode'),...latest.pending.filter(agent=>agent==='zcode')].filter(agent=>this.harnessAllowed(agent)),backends:this.keepEnabled(replaceZcode(old.backends,latest.backends))};
  }
  async officialModels(agent:'claude'|'antigravity',refresh=false){return await this.client.request('officialModels',[agent,refresh]) as Awaited<ReturnType<AgentSessionPort['officialModels']>>;}
  async health(refresh=false,viaPublic=false){
    const current=await this.catalogHost();
    const primary=this.client.request('health',[refresh,viaPublic]) as ReturnType<AgentSessionPort['health']>;
    if(!current)return primary.then(rows=>this.keepEnabled(rows));
    const [old,latest]=await Promise.all([primary,current.request('health',[refresh,viaPublic]) as ReturnType<AgentSessionPort['health']>]);
    return this.keepEnabled(replaceZcode(old,latest.map(row=>row.agent==='zcode'?{...row,activeCount:row.activeCount+(old.find(row=>row.agent==='zcode')?.activeCount||0)}:row)));
  }
  async validate(model?:string,id?:string){await this.forThread(id,model).request('validate',[model,id]);}
  async usage(id:string,agent?:Parameters<AgentSessionPort['usage']>[1],model?:string){
    const usage=await this.forThread(id,model,agent).request('usage',[id,agent,model]) as Awaited<ReturnType<AgentSessionPort['usage']>>;
    const tokens=id.startsWith('antigravity-')?readAgyThreadTokens(id):null;
    const resolved=tokens?{...usage,tokens}:usage;
    return threadAgent(id)==='pi'?withPiCacheAccounting(resolved):resolved;
  }
  async steer(id:string,text:string,images:Parameters<AgentSessionPort['steer']>[2]=[],files:Parameters<AgentSessionPort['steer']>[3]=[],requestId?:string,permission?:string){
    const result=await this.forThread(id).request('steer',[id,text,images,files,requestId,permission]) as {delivery?:'guide'|'queue'}|undefined;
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
  settings(id:string){return this.forThread(id).request('settings',[id]) as Promise<AgentSettings>;}
  // Desktop-owned DSH turns have no run in the host's ledger, so this has to be
  // answered there: the bridge that owns the Agent lives in the host process.
  async deepseekSteerable(id:string){return await this.forThread(id).request('deepseekSteerable',[id])===true;}
  // Same reason as deepseekSteerable: only the host process can interrupt a
  // desktop turn, and it can do so without a turn id of its own.
  async interruptDesktop(id:string){await this.forThread(id).request('interruptDesktop',[id]);}
  async resume(id:string){await this.forThread(id).request('resume',[id]);}
  control(id:string,operation:Parameters<NonNullable<AgentSessionPort['control']>>[1]){return this.forThread(id).request('control',[id,operation]) as ReturnType<NonNullable<AgentSessionPort['control']>>;}
  async handle(command:unknown){
    const value=command as {threadId?:string;model?:string;requestId?:string;subagentPolicy?:unknown};
    // A switched-off harness must not start a turn. Checked before any host is
    // reached, so a stale picker selection cannot resurrect a closed harness.
    const target=value.model?modelAgent(value.model):value.threadId?threadAgent(value.threadId):null;
    this.assertHarnessEnabled(target);
    // New explicit delegations use the current isolated host. An old primary
    // keeps its existing tasks and never silently ignores a new policy shape.
    const owner=[...this.owners].find(([,owned])=>value.threadId&&owned.has(value.threadId))?.[0];
    const client=owner||(value.subagentPolicy?this.delegationHost():this.forThread(value.threadId,value.model));
    try{
      if(value.subagentPolicy&&!this.preparedDelegationHosts.has(client)){
        await client.request('pickerCatalog',[false,false]);this.preparedDelegationHosts.add(client);
      }
      await client.request('handle',[command]);
    }
    finally{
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
