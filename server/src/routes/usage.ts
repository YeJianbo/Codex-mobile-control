// Token usage and provider quotas. The singleflight codex badge cache,
// the delegated-family sync and the provider quota fallbacks that only
// these routes use live here; index.ts keeps ownership of the store,
// sessions and the quota service and passes them in below.
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import type {CodexAppServerClient} from '../codex/appServerClient.js';
import type {CrossHarnessTasks} from '../services/crossHarnessTasks.js';
import type {EventHub} from '../services/eventHub.js';
import type {LocalConsoleClient} from '../services/localConsole.js';
import type {QuotaService} from '../services/quotaService.js';
import type {SessionManager} from '../services/sessionManager.js';
import {lookupStoreThread,type StateStore} from '../services/stateStore.js';
import {UsageReader} from '../services/usage.js';
import {ZcodeUsageQuota} from '../services/zcodeUsageQuota.js';
import {AgyUsageQuota} from '../services/agyUsageQuota.js';
import {OpenCodeUsageQuota} from '../services/opencodeUsageQuota.js';
import {BoundedSourceCache} from '../services/sourceSnapshotCache.js';
import {agyDesktopHostForStatusAsync,agyDesktopUsage} from '../services/agyDesktopSend.js';
import {agyDesktopSessions} from '../services/agyDesktopSessions.js';
import {agyWorkerCall} from '../services/historyWorkers.js';
import type {Tokens as AgyTokens} from '../services/agySessionTokens.js';
import {readPiThreadTokens} from '../services/piSessionTokens.js';
import {zcodeContextWindowForThread,zcodeTokenSnapshot} from '../services/zcodeModelContext.js';
import {threadAgent} from '../services/agentProtocol.js';

export interface UsageRoutesDeps {
  codex: CodexAppServerClient;
  hub: EventHub;
  store: StateStore;
  sessions: SessionManager;
  quotaService: QuotaService;
  sessionSpeedClient: LocalConsoleClient;
  crossHarnessTasks: () => CrossHarnessTasks | undefined;
}

export function normalizeAgyAcpLegacyTokens(meta:any,tokens:any){
  if(!tokens||meta?.transport!=='acp'||meta?.tokensAccounting==='cache-in-input')return tokens;
  const cached=typeof tokens.cached==='number'&&Number.isFinite(tokens.cached)?tokens.cached:0;
  const input=typeof tokens.input==='number'&&Number.isFinite(tokens.input)?tokens.input:null;
  const output=typeof tokens.output==='number'&&Number.isFinite(tokens.output)?tokens.output:null;
  const window=typeof tokens.contextWindow==='number'&&Number.isFinite(tokens.contextWindow)?tokens.contextWindow:null;
  const context=typeof tokens.context==='number'&&Number.isFinite(tokens.context)?tokens.context:null;
  const repairedInput=input!==null&&cached>0?input+cached:input;
  const repairedTotal=repairedInput!==null&&output!==null&&cached>0?repairedInput+output:tokens.total;
  const repairedLast=window&&window>0&&typeof tokens.last==='number'&&tokens.last>window&&context!==null&&context>=0?context:tokens.last;
  return {...tokens,input:repairedInput,total:repairedTotal,last:repairedLast};
}

export function registerUsageRoutes(app: FastifyInstance, deps: UsageRoutesDeps) {
  const {codex,hub,store,sessions,quotaService,sessionSpeedClient,crossHarnessTasks}=deps;
  const pendingCodexUsage=new Map<string,ReturnType<UsageReader['readTokens']>>();
  const usageReader=new UsageReader(codex,threadId=>{
    pendingCodexUsage.delete(threadId);
    hub.publish({type:'usage.updated',threadId});
  },store.sessionUsage??undefined);
  app.addHook('onClose',async()=>{
    try{await usageReader.close();}catch(error){app.log.warn({error},'用量读取服务关闭失败');}
  });
  async function syncUsageFamily(threadId?:string){
    const delegated=threadId?await crossHarnessTasks()?.descendantsAsync(threadId)??[]:[];
    const children=delegated.flatMap(({childId})=>childId&&threadAgent(childId)!=='codex'?[childId]:[]);
    if(children.length)await store.sessionUsage?.syncDelegated(children);
    return delegated.length>0;
  }
  // Quota history answers with hundreds of kilobytes of five-minute samples; the
  // phone already sends Accept-Encoding: gzip, so compressing this one response is
  // the difference between 407KB and ~34KB on every statistics open. Thresholds
  // match the history routes: tiny payloads skip the compressor entirely.
  const usageCompression={threshold:16*1024,syncThreshold:0,encodings:['gzip' as const]};
  // One quota reader for the whole gateway: the console already owns the provider
  // adapters and their sampling, so callers get one normalized sample instead of
  // four independent re-reads.
  type ProviderQuotaSource={source:string;accounts?:Array<Record<string,unknown>>;refreshing?:boolean;error?:string|null};
  const providerQuotaCache=new BoundedSourceCache<ProviderQuotaSource[]>();
  const zcodeUsageQuota=new ZcodeUsageQuota(quotaService);
  const agyUsageQuota=new AgyUsageQuota();
  const openCodeUsageQuota=new OpenCodeUsageQuota(quotaService);
  const quotaSourceSchema=z.object({source:z.string().regex(/^[a-z]{3,20}$/).optional()}).strict();
  app.get('/api/quotas',{compress:usageCompression},async request=>{
    const query=quotaSourceSchema.parse(request.query);
    return quotaService.read(query.source);
  });
  app.get('/api/quotas/catalog',async()=>quotaService.catalog());
  app.post('/api/quotas/refresh',async request=>{
    const body=quotaSourceSchema.parse(request.body??{});
    return quotaService.refresh(body.source);
  });
  app.get('/api/quotas/history',{compress:usageCompression},async request=>{
    const query=z.object({source:z.string().regex(/^[a-z]{3,20}$/).default('all'),accountId:z.string().max(200).optional(),days:z.coerce.number().int().min(1).max(90).default(7)}).strict().parse(request.query);
    return sessionSpeedClient.managementRequest('/api/quotas/history?'+new URLSearchParams({source:query.source,...(query.accountId?{accountId:query.accountId}:{}),days:String(query.days)}));
  });
  const combineTokens=async(threadId:string|undefined,tokens:any)=>threadId?await store.sessionUsage?.combineAsync(threadId,tokens)||tokens:tokens;
  app.get('/api/usage',{compress:usageCompression},async request=>{
    const query=z.object({threadId:z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).optional(),agent:z.enum(['codex','claude','antigravity','agy-desktop','grok','deepseek','hermes','opencode','zcode','pi','commandcode','acp']).optional(),model:z.string().max(200).optional(),days:z.coerce.number().int().min(1).max(90).optional(),refreshQuota:z.literal('1').optional(),speed:z.literal('1').optional(),tokensOnly:z.literal('1').optional(),summary:z.literal('1').optional()}).parse(request.query);
    // Apply the response shape after singleflight: a simultaneous details
    // request must still see all children, even if the badge arrived first.
    const tokenReply=(tokens:any)=>{
      if(!query.tokensOnly||!query.summary||!tokens?.subagents)return {tokens};
      const {threads,...subagents}=tokens.subagents;
      return {tokens:{...tokens,subagents}};
    };
    const agent=query.threadId?threadAgent(query.threadId):query.agent==='agy-desktop'?'antigravity':query.agent||'codex';
    if(query.speed==='1'){
      if(!query.threadId)throw new Error('请选择会话');
      const sessionId=(await store.readUsageMeta(query.threadId))?.session||query.threadId.replace(/^(?:claude-desktop-|deepseek-|zcode-|antigravity-|claude-|grok-|hermes-|opencode-|pi-)/,'');
      return sessionSpeedClient.sessionSpeed(agent==='antigravity'?'agy':agent,sessionId);
    }
    if(query.threadId&&store.retiredChild(query.threadId))return tokenReply(await store.sessionUsage?.combineAsync(query.threadId,null));
    // Share only simultaneous badge reads. A usage notification detaches the
    // old read, and its cleanup must not discard the newer one.
    if(agent==='codex'&&query.tokensOnly==='1'&&query.threadId){
      const id=query.threadId;
      const pending=pendingCodexUsage.get(id);
      if(pending)return tokenReply(await pending);
      const reading=syncUsageFamily(id).then(()=>usageReader.readTokens(id));
      pendingCodexUsage.set(id,reading);
      try{return tokenReply(await reading);}
      finally{if(pendingCodexUsage.get(id)===reading)pendingCodexUsage.delete(id);}
    }
    const hasDelegates=await syncUsageFamily(query.threadId);
    if(agent==='codex'){
      if(query.tokensOnly==='1')return {tokens:await usageReader.readTokens(query.threadId)};
      return usageReader.read(query.threadId,query.days);
    }
    if(agent==='antigravity'){
      const meta=query.threadId?await store.readUsageMeta(query.threadId):null;
      const storedModel=meta?.model;
      const host=query.threadId?await agyDesktopHostForStatusAsync():null;
      let isDesktop=false;
      let desktopModel:string|undefined;
      if(query.threadId){
        if(storedModel||!host){
          isDesktop=await agyDesktopSessions.isDesktopSessionAsync(query.threadId);
        }else{
          const desktopState=await agyDesktopSessions.summaryStateAsync(query.threadId);
          isDesktop=desktopState.isDesktop;
          desktopModel=desktopState.summary?.model;
        }
      }else{
        isDesktop=query.agent==='agy-desktop';
      }
      const selectedModel=query.model||(query.threadId?storedModel||(isDesktop?'antigravity::desktop/':undefined):query.agent==='agy-desktop'?'antigravity::desktop/':undefined);
      const [snapshot,nativeTokens]=await Promise.all([
        query.tokensOnly==='1'?{}:agyUsageQuota.read(query.days,query.refreshQuota==='1',selectedModel),
        query.threadId?agyWorkerCall<AgyTokens>('readAgyThreadTokens',[query.threadId]):null,
      ]);
      let tokens:any=nativeTokens||meta?.tokens||null;
      // Fold cached reads into input for legacy AGY-ACP snapshots recorded
      // before cache-in-input accounting was enabled (mirrors agentSessions.ts).
      if(!nativeTokens&&tokens)tokens=normalizeAgyAcpLegacyTokens(meta,tokens);
      // Repair persisted ACP 1M theoretical windows (1048576) and historic
      // cumulative-total overflows (>5M) on read so existing threads reflect
      // the ~512K estimate immediately without waiting for another turn.
      if(!nativeTokens&&tokens&&((meta?.transport==='acp'&&tokens.contextWindow===1_048_576)||(typeof tokens.contextWindow==='number'&&tokens.contextWindow>5_000_000))){
        const observed=typeof tokens.context==='number'&&Number.isFinite(tokens.context)&&tokens.context>0?tokens.context:null;
        const estimated=await agyWorkerCall<number|null>('agyContextWindow',[meta?.actualModel||storedModel||selectedModel,{observedContext:observed}]).catch(()=>null);
        if(estimated)tokens={...tokens,contextWindow:estimated,contextState:'estimated'};
      }
      if(query.threadId&&isDesktop&&host){
        const modelHint=storedModel||desktopModel||selectedModel;
        const desktop=await agyDesktopUsage(query.threadId.slice('antigravity-'.length),host,modelHint).catch(()=>null);
        // The desktop's own Context Window snapshot outranks the generation
        // estimate and the cumulative ledger for current occupancy, capacity and
        // the budget split. Totals keep their historical meaning; the ledger
        // combine() below stores only counts, so it never rewrites these.
        if(desktop)tokens=tokens?{...tokens,
          context:desktop.context,last:desktop.last,
          contextWindow:desktop.contextWindow??tokens.contextWindow??null,
          // Only a native capacity makes the whole read authoritative; a
          // snapshot without one leaves the window labeled as the estimate it is.
          ...(desktop.contextWindow!==null&&desktop.contextState?{contextState:desktop.contextState}:{}),
          ...(desktop.contextBreakdown?{contextBreakdown:desktop.contextBreakdown}:{}),
        }:desktop;
      }
      const combinedTokens=hasDelegates&&query.threadId&&store.sessionUsage?await store.sessionUsage.combineAsync(query.threadId,tokens):undefined;
      return {...snapshot,...tokenReply(combinedTokens||tokens)};
    }
    // The native-session lookup behind the ZCode window is independent of the
    // usage read; start it alongside instead of serializing both cold waits.
    const zcodeWindow=agent==='zcode'&&query.threadId?zcodeContextWindowForThread(query.threadId,query.model):null;
    zcodeWindow?.catch(()=>{});
    let usageMeta:any;
    if(query.tokensOnly==='1'&&agent==='zcode'&&query.threadId&&!sessions.agents.owns(query.threadId)){
      usageMeta=await store.readUsageMeta(query.threadId);
      if(usageMeta?.session){
        const cwd=lookupStoreThread(store,query.threadId,true)?.projectPath;
        const snapshot=await zcodeTokenSnapshot(usageMeta.session,cwd,usageMeta.tokens??undefined);
        if(snapshot){
          const window=await zcodeWindow;
          const tokens=window?{...snapshot,contextWindow:window}:snapshot;
          if(tokens.contextWindow)return tokenReply(await combineTokens(query.threadId,tokens));
        }
      }
    }
    const [usage,nativePi]=await Promise.all([
      sessions.agents.usage(query.threadId||'',agent,query.model,usageMeta),
      agent==='pi'&&query.threadId?readPiThreadTokens(query.threadId):null,
    ]);
    // Pi's session file is the durable per-request record. Prefer it over the
    // host snapshot, which older hosts inflated by adding a growing session total
    // on every turn.
    const currentTokens=(nativePi?{...(usage.tokens||{}),...nativePi,cacheAccounting:'in-input',
      // The request log carries tokens, not the model window; keep the window the
      // host reported instead of letting the native snapshot blank it.
      contextWindow:nativePi.contextWindow??(usage.tokens as any)?.contextWindow??null}:usage.tokens) as typeof usage.tokens;
    if(query.tokensOnly==='1'){
      const window=currentTokens&&zcodeWindow?await zcodeWindow:null;
      const tokens=currentTokens&&window?{...currentTokens,contextWindow:window}:currentTokens;
      return tokenReply(await combineTokens(query.threadId,tokens));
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
      const zcodeTokens=usage.tokens;
      const [quota,tokens,providerQuotas]=await Promise.all([zcodeUsageQuota.read(query.refreshQuota==='1'),zcodeTokens&&zcodeWindow?zcodeWindow.then(window=>window?{...zcodeTokens,contextWindow:window}:zcodeTokens):zcodeTokens,providerQuotasReading]);
      return {...usage,quota,providerQuotas,tokens:await combineTokens(query.threadId,tokens)};
    }
    if(agent==='opencode'){
      const [quota,tokens,providerQuotas]=await Promise.all([openCodeUsageQuota.read(query.refreshQuota==='1'),usage.tokens,providerQuotasReading]);
      return {...usage,quota,providerQuotas,tokens:await combineTokens(query.threadId,tokens)};
    }
    const tokens=hasDelegates&&query.threadId?await store.sessionUsage?.combineAsync(query.threadId,currentTokens)||currentTokens:currentTokens;
    const providerQuotas=await providerQuotasReading;
    return {...usage,providerQuotas,tokens};
  });
  return {usageReader};
}
