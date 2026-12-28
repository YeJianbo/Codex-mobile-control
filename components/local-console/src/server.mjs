import {AgyUsage} from './agy-usage.mjs';
import {usageCalendar} from './usage-reader.mjs';
import {listWorkflowRuns,readWorkflowRun} from './workflows.mjs';
import {readActivity,readActivityDetail,readPeerGrant} from './activity.mjs';
import {AppUpdate} from './app-update.mjs';
import {applyDesktop,setDesktopOfficial,desktopRoutes} from './claude-desktop.mjs';
import {mixedDesktopStatus as desktopStatus,desktopMixedActive,desktopRelayPort,applyDesktopMixed,updateDesktopMixedLabels} from './claude-mixed-runtime.mjs';
import {activateHotBridge,hotBridgeInfo,switchHotProvider,syncHotProviderLabels} from './claude-mixed-hot-bridge.mjs';
import {MIXED_ID,readDesktopMixedRoute,saveDesktopMixedRoute,legacyEcnuHaiku} from './claude-desktop-mixed-route.mjs';
import {readClaudeContext,saveClaudeContext} from './claude-context-settings.mjs';
import {CodexClaudeBridge} from './codex-claude-bridge.mjs';
import {ensureMixedRelay} from './claude-mixed-relay.mjs';
import {ensureDesktopRelay} from './claude-relay.mjs';
import {HarnessProfiles} from './harness-profiles.mjs';
import {PersonalAssistant} from './personal-assistant.mjs';
import {WorkflowStudio} from './workflow-studio.mjs';
import {AssistantEngine,createAssistantEngineAdapter} from './assistant-engine.mjs';
import {AgyAccountManager} from './agy-account-manager.mjs';
import {ClaudeAccountManager} from './claude-account-manager.mjs';
import {AccountSwitchControl} from './account-switch-control.mjs';
import {ModelAccounts} from './model-accounts.mjs';
import {claudeProfileModels,claudeProfileSpeed} from './claude-profile-probe.mjs';
import {QuotaOverview} from './quota-overview.mjs';
import {createHarnessSwitchReader,disabledQuotaSources as disabledQuotaSourcesOf} from './harness-switches.mjs';
import {ZcodeQuota} from './zcode-quota.mjs';
import {EcnuQuota} from './ecnu-quota.mjs';
import {OpenCodeQuota} from './opencode-quota.mjs';
import {piProviders,warmPiCredentials,handlePiOpenAIRequest,isLoopbackRemoteAddress,PI_OPENAI_LOCAL_ONLY_MESSAGE} from './pi-providers.mjs';
import {refreshZcodeDesktop} from './zcode-desktop-refresh.mjs';
import {discoverProviderModels} from './provider-models.mjs';
import {networkError} from './network-error.mjs';
import {relayProfile} from './routing-config.mjs';
import {RoutingMigration} from './routing-migration.mjs';
import {SharedBackendControl,backendActivity} from './shared-backend-control.mjs';
import {parse as parseToml} from 'smol-toml';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {Store,json} from './store.mjs';
import {GatewayService} from './gateway.mjs';
import {AccessControl} from './access-control.mjs';
import {SessionService} from './sessions.mjs';
import {UsageService} from './usage.mjs';
import {QuotaWarmup,sendQuotaWarmup} from './quota-warmup.mjs';
import {createSourceWarmups} from './quota-warmup-sources.mjs';
import {RequestRecords,REQUEST_SOURCES} from './request-records.mjs';
import {readRetentionDays,writeRetentionDays} from './request-retention.mjs';
import {ExternalUsageIndexer} from './external-usage-worker.mjs';
import {AnalyticsQueries} from './analytics-query-worker.mjs';
import {NativeSpeedService,modelSpeedGroups} from './native-speed.mjs';
import {Maintenance} from './maintenance.mjs';
import {calendarRange} from './analytics-core.mjs';
import {OfficialCatalogUpdater} from './official-refresh.mjs';
import {upstream} from './relay-core.mjs';
export {endpoint,trimHistoricalImages,upstream} from './relay-core.mjs';
const here=path.dirname(fileURLToPath(import.meta.url));
const consoleVersion=json(path.join(here,'..','package.json')).version;
const appUpdate=new AppUpdate({root:path.join(here,'..')});
let agentUpdatesPromise;
function getAgentUpdates(){
  if(!agentUpdatesPromise){
    const installed=path.join(here,'..','gateway','dist','services');
    const directory=fs.existsSync(path.join(installed,'agentUpdates.js'))?installed:path.resolve(here,'../../../server/dist/services');
    agentUpdatesPromise=Promise.all(['agentUpdates.js','agentHealthMonitor.js'].map(file=>import(pathToFileURL(path.join(directory,file)).href)))
      .then(([{AgentUpdates},{AgentHealthMonitor}])=>new AgentUpdates(new AgentHealthMonitor()))
      .catch(error=>{agentUpdatesPromise=null;throw error;});
  }
  return agentUpdatesPromise;
}
async function readBody(req,limit=512*1024,raw=false){let total=0;const chunks=[];for await(const c of req){total+=c.length;if(total>limit)throw new Error(`请求过大（超过 ${Math.max(1,Math.round(limit/1024/1024))} MB）`);chunks.push(c);}const bytes=Buffer.concat(chunks);return raw?bytes:JSON.parse(bytes.toString()||'{}');}
export function createServer({home,port=Number(process.env.LOCAL_CONSOLE_UI_PORT||25818),relayPort=Number(process.env.LOCAL_RELAY_PORT||25819),webDir=path.join(here,'..','dist'),gateway,sessions,usage,maintenance,processAdapter,officialUpdater}){
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('网页服务端口无效');
  if(!Number.isInteger(relayPort)||relayPort<1||relayPort>65535||relayPort===port)throw new Error('模型中转端口无效或与网页服务冲突');
 const store=new Store(home);
 // Harness switches are owned by the gateway and mirrored into this directory.
 // A switched-off harness must not be sampled: its quota sources report
 // `disabled` instead of paying a background read every tick.
 const harnessSwitches=createHarnessSwitchReader({file:path.join(home,'codexmate','local-console','harness-switches.json')});
 const disabledQuotaSources=()=>disabledQuotaSourcesOf(harnessSwitches.disabled());
 // The gateway reads the process token from this restricted file instead of
 // scraping it out of the console HTML.
 try{fs.writeFileSync(path.join(store.dir,'.local-token'),store.secret+'\n',{encoding:'utf8',mode:0o600});}
 catch(error){console.error('Local token file: '+error.message);}let modelError=null;try{store.rebuild();}catch(e){modelError=e.message;}const metrics={requests:0,errors:0,lastRequest:null,activeRequests:0,startedAt:new Date().toISOString()};
 const harnessProfiles=new HarnessProfiles({storeDir:store.dir});
 const codexClaudeBridge=new CodexClaudeBridge({dir:store.dir,profiles:harnessProfiles});
 if(fs.existsSync(path.join(codexClaudeBridge.dir,'provider-id')))void codexClaudeBridge.ensure().catch(error=>console.error('Codex Claude bridge:',error.message));
 const opencode=harnessProfiles.opencode;
 const modelAccounts=new ModelAccounts();
 const catalogUpdater=officialUpdater||new OfficialCatalogUpdater(store);
 const listener=gateway||new GatewayService({codexHome:home,logDir:path.join(store.dir,'gateway-logs')});
 const access=new AccessControl(listener);
 const assistantEngine=new AssistantEngine({directory:path.join(store.dir,'assistant-engine'),requestModel:(body,signal)=>upstream(store,body,signal),defaultModel:'gpt-6.1-sol'});
 const engineAdapter=createAssistantEngineAdapter(assistantEngine);
 engineAdapter.catalog=()=>{
  assistantEngine.models=store.models().filter(model=>model.visibility!=='hide'&&model.supported_in_api!==false).map(model=>({
   model:model.slug,displayName:model.display_name||model.slug,available:true,
   supportedReasoningEfforts:(model.supported_reasoning_levels||[]).map(level=>({reasoningEffort:level.effort,description:level.description||''})),
   defaultReasoningEffort:model.default_reasoning_level,
  }));
  return assistantEngine.catalog();
 };
 const personalAssistant=new PersonalAssistant({directory:store.dir,gateway:listener,adapters:[engineAdapter]});
 // Workflow definitions and runs are console-owned state; model execution still
 // goes through the gateway so native AGY threads and approvals behave exactly
 // like any other assistant task.
 const workflowStudio=new WorkflowStudio({directory:path.join(store.dir,'workflow-studio'),transport:(route,body,method)=>personalAssistant.request(route,body,method)});
 const sessionService=sessions||new SessionService(home);
 const usageService=usage||new UsageService(store);const tools=maintenance||new Maintenance(store,{listener,metrics,processAdapter});
 const routingMigration=new RoutingMigration(store,tools.processAdapter,relayPort);
 const sharedBackend=new SharedBackendControl(store,tools.processAdapter);
 const quotaWarmup=new QuotaWarmup(store,usageService,{
  idle:async()=>{
   if(metrics.activeRequests||assistantEngine.live.size||sharedBackend.busy||routingMigration.busy)return false;
   const before=sharedBackend.endpoint();if(!before)return false;
   const threads=await backendActivity(before);
   const after=sharedBackend.endpoint();
   return before.url===after?.url&&before.token===after?.token&&!metrics.activeRequests&&!assistantEngine.live.size&&threads.every(thread=>thread.status==='idle');
  },
  send:async(account,signal)=>{
   metrics.activeRequests++;
   try{return await sendQuotaWarmup(store,usageService,account,signal);}
   finally{metrics.activeRequests--;}
  },
 });
 quotaWarmup.start();
 const agyAccounts=new AgyAccountManager({directory:store.dir,acpCredentialFile:null,desktopRuntime:path.join(listener.root,'dist/services')});
 const claudeAccounts=new ClaudeAccountManager({dir:store.dir,harnessProfiles});
 const invalidateAgy=()=>{modelAccounts.readonlyAccounts.cached=null;modelAccounts.readonlyAccounts.at=0;modelAccounts.readonlyAccounts.agySnapshot=null;modelAccounts.readonlyAccounts.agyDesktopSnapshot=null;};
 const accountsCache={at:0,data:null,pending:null,timer:null};
const refreshAccounts=()=>accountsCache.pending??=(async()=>{try{const data=await agyAccounts.withQuotaRefresh(()=>modelAccounts.list(),{invalidateCache:invalidateAgy});accountsCache.data=data;accountsCache.at=Date.now();return data;}finally{accountsCache.pending=null;}})();
const readModelAccounts=async()=>{
  if(accountsCache.data){
    if(Date.now()-accountsCache.at>30000)refreshAccounts();
    return accountsCache.data;
  }
  return refreshAccounts();
};
 const quotaOverview=new QuotaOverview({store,usage:usageService,agy:agyAccounts,claude:claudeAccounts,zcode:new ZcodeQuota(),ecnu:new EcnuQuota(),opencode:new OpenCodeQuota(),agyUsage:()=>getAgy(),home,disabled:()=>disabledQuotaSources(),refreshAgy:async()=>{
  const result=await agyAccounts.withQuotaRefresh(async()=>({accounts:[await modelAccounts.readonlyAccounts.agy()]}),{invalidateCache:invalidateAgy});
  const row=result.accounts[0];
  if(!row?.desktop){if(!row?.windows?.length||row.stale)throw Error(row?.note||'AGY 未返回额度');return;}
  return {
   ...(!row.windows?.length||row.stale?{cli:row.note||'CLI 账号额度读取失败'}:{}),
   ...(!row.desktop.windows?.length||row.desktop.stale?{desktop:row.desktop.note||'桌面账号额度读取失败'}:{}),
  };
 }});
 // OpenCode Go 与 AGY 没有和 Codex 一样的官方窗口接口，只能靠额度回升判断
 // 窗口是否刚重置。两条通道的配置与状态各自保存，互不影响。
 const sourceWarmups=createSourceWarmups({
  directory:store.dir,
  history:quotaOverview,
  accountId:async()=>(await agyAccounts.list()).current.quotaAccountId,
  idle:async()=>{
   if(metrics.activeRequests||assistantEngine.live.size)return false;
   const before=sharedBackend.endpoint();if(!before)return false;
   const threads=await backendActivity(before);
   const after=sharedBackend.endpoint();
   return before.url===after?.url&&before.token===after?.token&&!metrics.activeRequests&&!assistantEngine.live.size&&threads.every(thread=>thread.status==='idle');
  },
 });
 for(const warmup of Object.values(sourceWarmups))warmup.start();
 const switches=new AccountSwitchControl({inspectActivity:async agent=>{
  const blocking=[];
  if(agent==='codex'){
   const before=sharedBackend.endpoint();
   if(before){blocking.push(...(await backendActivity(before)).filter(thread=>thread.status!=='idle'));const after=sharedBackend.endpoint();if(after?.url!==before.url||after?.token!==before.token)throw new Error('共享后端状态已变化，请重新预览');}
   if(assistantEngine.live.size)blocking.push({id:'assistant-engine',name:'助理任务',status:'active'});
  }else if(['claude','antigravity','deepseek','hermes','grok','opencode'].includes(agent)){
   const health=await personalAssistant.request('/api/agents/health'),state=health.agents?.find(item=>item.agent===agent);
   if(health.error||!state||!Number.isInteger(state.activeCount))throw new Error('无法确认助手的运行任务，请稍后重试');
   for(let index=0;index<state.activeCount;index++)blocking.push({id:agent+'-'+index,name:state.name,status:'active'});
  }
  return blocking;
 }});
 const codexSelection=async id=>{
  const state=store.accounts(),target=state.items.find(item=>item.id===id),entry=json(path.join(home,'accounts','registry.json'),{}).items?.find(item=>item.accountKey===id);
  if(!target||!entry)throw new Error('账号不存在');
  const base=fs.realpathSync(path.join(home,'accounts','snapshots')),file=fs.realpathSync(path.resolve(entry.snapshotPath));
  if(!file.startsWith(base+path.sep))throw new Error('账号快照不在本机账号目录内');
  const snapshot=json(file,{}),auth=snapshot.auth||snapshot;if(!auth.tokens?.access_token)throw new Error('账号快照没有可用登录，请重新登录');
  return {view:{id,accountId:id,target:'codex',label:target.alias||target.email,from:{email:state.email},to:target,message:'切换本机 Codex 登录凭据；新建连接使用该账号'},revision:JSON.stringify([json(path.join(home,'auth.json'),{}),auth])};
 };
 const agySelection=async body=>{const state=await agyAccounts.list(),target=state.items.find(item=>item.id===body.accountId),destination=state.targets.find(item=>item.id===body.target),missingCli=body.target==='cli'&&!fs.existsSync(agyAccounts.cliFile),current=missingCli?'missing':await agyAccounts.current(body.target),available=!!destination?.available||missingCli;if(!target)throw new Error('AGY 账号不存在');return {view:{id:target.id,accountId:target.id,target:body.target,label:target.email||target.name,from:body.target==='desktop'?state.desktop:state.current,to:target,canSwitch:available&&!target.disabled,message:available?`切换 ${destination?.name||(body.target==='cli'?'AGY CLI':body.target)} 账号`:'此目标尚未完成登录配置'},revision:JSON.stringify([current,(await agyAccounts.vault()).accounts.find(item=>item.id===target.id),body.target])};};
 const claudeSelection=async id=>{const view=await claudeAccounts.act('preview-switch',{id});return {view,revision:JSON.stringify([claudeAccounts.native(),claudeAccounts.state().items.find(item=>item.id===id)])};};
 const harnessSelection=async body=>{if(body.app==='opencode')return opencode.profileSelection(harnessProfiles.profile('opencode',body.id));const state=harnessProfiles.list(),item=state.apps[body.app],mixed=body.app==='claude-desktop'&&body.id===MIXED_ID,config=mixed?readDesktopMixedRoute(store.dir):null,mixedOption={id:MIXED_ID,name:'混合供应商',category:'custom'},target=mixed?mixedOption:item?.profiles.find(profile=>profile.id===body.id);if(!target)throw new Error('配置不存在');const desktop=body.app==='claude-desktop'?desktopStatus({dir:store.dir}):null,fromId=desktop?.profileApplied?desktop.providerId:item.activeId,from=(body.app==='claude-desktop'&&fromId===MIXED_ID?mixedOption:item.profiles.find(profile=>profile.id===fromId))||null,hot=desktop&&desktopRelayPort()===25820&&target.category!=='official';return {view:{app:body.app,id:body.id,label:target.name,from,to:target,canSwitch:item.managed&&(!mixed||config.configured),hotSwitch:!!hot,message:mixed&&!config.configured?'请先编辑并保存混合供应商':hot?'新请求使用所选供应商，正在进行的请求继续执行':desktop?'切换后重新打开 Claude Desktop':'切换后新建进程使用此配置'},revision:JSON.stringify([desktop||harnessProfiles.live(body.app),mixed?config:harnessProfiles.profile(body.app,body.id)])};};
 const harnessAgent=app=>app==='codex'?'codex':app==='claude'?'claude':app==='gemini'?'antigravity':app;
 let agy;const getAgy=()=>agy??=new AgyUsage(path.join(store.dir,'analytics'));
 let analytics;const getAnalytics=()=>analytics??=new AnalyticsQueries(home,path.join(store.dir,'analytics'));
 // Provider ids are internal handles (`local_4ff882e7c5cb`, `opencode-go-responses`).
 // Resolve them to the name the user configured, so rows never show a handle.
 const providerNames=()=>{
   const names=new Map((store.data.providers||[]).filter(p=>p&&p.id).map(p=>[p.id,p.name||p.id]));
   try{
     // `home` is the Codex home, not the OS user directory where ZCode keeps
     // its provider names.
     const file=path.join(os.homedir(),'.zcode','v2','provider_config.json');
     const rules=JSON.parse(fs.readFileSync(file,'utf8'))?.config?.providerConfigRules?.providerRules;
     for(const rule of Array.isArray(rules)?rules:[]){
       // `OpenCode Go (Responses)` and `OpenCode Go (Anthropic)` differ only by
       // wire protocol, which the row already shows as a chip.
       const label=String(rule?.providerName||'').replace(/\s*\([^)]*\)\s*$/,'').trim();
       if(rule?.providerId&&label)names.set(rule.providerId,label);
     }
   }catch{}
   return names;
 };
 const withProviderNames=summary=>{
   const tokens=summary?.tokens;if(!tokens)return summary;
   const names=providerNames();
   const fix=rows=>(rows||[]).map(row=>row&&row.provider&&names.get(row.provider)?{...row,providerName:names.get(row.provider)}:row);
   return {...summary,tokens:{...tokens,modelSeries:fix(tokens.modelSeries),groups:fix(tokens.groups),modelGroups:fix(tokens.modelGroups)}};
 };
 let nativeSpeed;const getNativeSpeed=()=>nativeSpeed??=new NativeSpeedService(home,store.dir);
 const externalUsageIndexer=new ExternalUsageIndexer(path.join(store.dir,'analytics'));
 const readCalendar=usageCalendar(path.join(store.dir,'analytics'));
 // Warm retained summaries without queueing a forced scan before the first request.
 const bootWarmSources=['opencode',...REQUEST_SOURCES.filter(name=>!['router','codex','agy','opencode'].includes(name))];
 const bootWarmTimers=bootWarmSources.map((source,index)=>setTimeout(()=>{
  void externalUsageIndexer.summary(source,'week',{from:null,to:null}).catch(()=>{});
 },10000+index*1500).unref());
 const requestRecords=new RequestRecords({directory:store.dir,usage:usageService,refresh:async()=>{
  if(!getAnalytics().paused)await getAnalytics().start();getAgy().refresh();getNativeSpeed().start();
  await externalUsageIndexer.start();
 },indexing:()=>!!(analytics?.progress.running||agy?.progress.running||nativeSpeed?.progress.running||externalUsageIndexer.progress.running)});
 const scopedRequestRefresh=new Map();
 const origin=`http://127.0.0.1:${port}`;
 const slowLog=path.join(store.dir,'logs','slow-api.log');
 const fsp=fs.promises;
 // Slow-log writes run on a serial promise queue off the request path:
 // rotation and appends cannot interleave, and a slow disk never stalls
 // `send()` (which previously did exists/stat/rename/append synchronously).
 // The size is tracked in memory (initialised from stat on first write) so
 // the hot path stays off disk except for the append itself.
 let slowQueue=Promise.resolve(),slowBytes=null,slowDirReady=false;
 const recordSlow=(method,pathname,status,ms,source)=>{
   const line=JSON.stringify({at:new Date().toISOString(),method,path:pathname,status,ms:Math.round(ms),source,rssMiB:Math.round(process.memoryUsage.rss()/1048576)})+'\n';
   slowQueue=slowQueue.then(async()=>{
     try{
       if(!slowDirReady){await fsp.mkdir(path.dirname(slowLog),{recursive:true});slowDirReady=true;}
       if(slowBytes===null){try{slowBytes=(await fsp.stat(slowLog)).size;}catch{slowBytes=0;}}
       if(slowBytes>1048576){
         await fsp.rm(slowLog+'.previous',{force:true});
         try{await fsp.rename(slowLog,slowLog+'.previous');}catch(error){if(error.code!=='ENOENT')throw error;}
         slowBytes=0;
       }
       await fsp.appendFile(slowLog,line);
       slowBytes+=Buffer.byteLength(line);
     }catch{}
   });
 };
 // Static assets: read asynchronously and cache by (mtimeMs,size) so repeat
 // requests only pay a stat, not a re-read. Concurrent cold reads for the
 // same file share one readFile. The cache holds raw bytes; the per-server
 // token replacement and per-asset version stamps are applied per request.
 const staticCache=new Map(),staticInflight=new Map();
 const readStaticFile=async(absPath)=>{
   const before=await fsp.stat(absPath);
   const cached=staticCache.get(absPath);
   if(cached&&cached.mtimeMs===before.mtimeMs&&cached.size===before.size)return cached;
   let pending=staticInflight.get(absPath);
   if(!pending){
     pending=(async()=>{
       const content=await fsp.readFile(absPath);
       const after=await fsp.stat(absPath).catch(()=>null);
       const entry={content,mtimeMs:before.mtimeMs,size:content.length};
       if(after?.mtimeMs===before.mtimeMs&&after.size===before.size&&content.length===before.size)staticCache.set(absPath,entry);
       return entry;
     })().finally(()=>{if(staticInflight.get(absPath)===pending)staticInflight.delete(absPath);});
     staticInflight.set(absPath,pending);
   }
   return pending;
 };
 const server=http.createServer(async(req,res)=>{
  const pathname=new URL(req.url,origin).pathname;
  const started=performance.now();
  let usageSource;
  const send=(status,value)=>{
   const body=JSON.stringify(value);
   const duration=performance.now()-started;
   if(pathname.startsWith('/api/')&&duration>=500)recordSlow(req.method,pathname,status,duration,usageSource);
   res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(body);
  };
  if(![`127.0.0.1:${port}`,`localhost:${port}`].includes(req.headers.host)){send(403,{error:'仅允许本机访问'});return;}
  try {
    if(pathname==='/health'&&req.method==='GET'){send(200,{ok:true,application:'local-console',version:consoleVersion});return;}
    if(routingMigration.busy&&req.method==='POST'){send(409,{error:'会话迁移正在进行，请稍后操作'});return;}
    if(sharedBackend.busy&&req.method==='POST'){send(409,{error:'共享后端正在重启，请稍后操作'});return;}
    if(pathname.startsWith('/api/')){
    if(req.headers.origin&&![origin,`http://localhost:${port}`].includes(req.headers.origin)){send(403,{error:'来源不允许'});return;}
    if(req.headers['x-local-token']!==store.secret){send(403,{error:'请重新打开控制台'});return;}
    if(pathname==='/api/access'&&req.method==='GET'){send(200,await access.state());return;}
    if(pathname==='/api/access/channels'&&req.method==='GET'){send(200,await access.channels());return;}
    if(req.method==='POST'&&['/api/access/pair','/api/access/remote','/api/access/devices/revoke','/api/access/channel'].includes(pathname)){
      const body=await readBody(req);const action=pathname.split('/').at(-1);
      send(200,await (action==='pair'?access.pair(body):action==='remote'?access.remote(body):action==='revoke'?access.revoke(body):access.channel(body)));return;
    }
    if(req.method==='GET'&&pathname==='/api/agy/usage'){
      const q=new URL(req.url,origin).searchParams,usage=getAgy();usage.refresh();
      if(q.get('view')==='calendar'&&q.get('range')==='year'){
        let calendar;
        try{calendar=await readCalendar('agy',calendarRange('year'));}
        catch{send(503,{error:'年度日历暂不可用',progress:usage.progress});return;}
        if(calendar){send(200,{calendar,progress:usage.progress});return;}
      }
      const result=await getAnalytics().agySummary(q.get('range')||'week',{from:q.get('from'),to:q.get('to')});
      send(200,{...result,progress:usage.progress});return;
    }
    if(req.method==='GET'&&pathname==='/api/external/usage'){
     const q=new URL(req.url,origin).searchParams,source=q.get('source')||'zcode';
     if(REQUEST_SOURCES.includes(source))usageSource=source;
     if(q.get('view')==='calendar'&&q.get('range')==='year'){
       // Keep the normal source refresh and coverage checks without pricing a full year.
       const current=await externalUsageIndexer.summary(source,'week',{from:null,to:null});
       if(current.coverage?.available!==false){
         let calendar;
         try{calendar=await readCalendar(source,calendarRange('year'));}
         catch{send(503,{error:'年度日历暂不可用',coverage:current.coverage,freshness:current.freshness});return;}
         if(calendar){send(200,{calendar,coverage:current.coverage,freshness:current.freshness});return;}
       }
     }
     const summary=await externalUsageIndexer.summary(source,q.get('range')||'week',{from:q.get('from'),to:q.get('to')});
     // Same reason as the request list: rows carry raw provider ids.
     const names=providerNames(),fix=rows=>(rows||[]).map(row=>row?.provider&&names.has(row.provider)?{...row,providerName:names.get(row.provider)}:row);
     send(200,{...summary,groups:fix(summary.groups)});return;
    }
    if(req.method==='GET'&&pathname==='/api/harness-analytics'){
     const q=new URL(req.url,origin).searchParams,source=q.get('source')||'all',range=q.get('range')||'week',view=q.get('view')||'tools',bounds={from:q.get('from'),to:q.get('to')};
     calendarRange(range,Date.now(),bounds);
     if(source==='all'||source==='agy')getAgy().refresh();
     send(200,await externalUsageIndexer.analytics(source,range,bounds,view,{model:q.get('model')||'all',provider:q.get('provider')||'all'}));return;
    }
    if(req.method==='GET'&&pathname==='/api/analytics'){const q=new URL(req.url,origin).searchParams;send(200,withProviderNames(await getAnalytics().summary(q.get('range')||'week',{view:q.get('view')||'all',model:q.get('model')||'all',tier:q.get('tier')||'all',effort:q.get('effort')||'all',pricing:q.get('pricing')||'codex'},{from:q.get('from'),to:q.get('to')})));return;}
    if(req.method==='GET'&&pathname==='/api/usage/session-speed'){
      const q=new URL(req.url,origin).searchParams,source=q.get('source'),sessionId=q.get('sessionId');
      if(!REQUEST_SOURCES.includes(source)||!sessionId||sessionId.length>200)throw new Error('会话速度参数无效');
      if(source==='codex'){
        const service=getNativeSpeed();
        if(q.get('indexOnly')==='1'){service.start(false,sessionId);send(200,{ok:true});return;}
        const result=await getAnalytics().nativeSpeedSession(sessionId);
        service.start(false,sessionId);send(200,result);
      }
      // Every source goes through the query worker: a large session used to
      // run this synchronous scan on the HTTP event loop.
      else send(200,await getAnalytics().sessionSpeed(source,sessionId));
      return;
    }
    if(req.method==='GET'&&pathname==='/api/usage/speed'){
     const q=new URL(req.url,origin).searchParams,source=q.get('source')||'router',range=q.get('range')||'week',bounds={from:q.get('from'),to:q.get('to')},filters={model:q.get('model')||'all',provider:q.get('provider')||'all'},compact=q.get('detail')==='summary';
     if(!['native','router'].includes(source))throw new Error('速度来源无效');
     if(source==='native'){
      const service=getNativeSpeed(),result=await getAnalytics().nativeSpeedSummary(range,bounds,filters,compact);
      service.start();send(200,compact?result:{...result,progress:service.progress});
     }else{
      const result=usageService.speed(range,bounds,filters);
      send(200,compact?modelSpeedGroups(result):{...result,source:'router'});
     }
     return;
    }
    if(req.method==='GET'&&pathname==='/api/sessions'){const q=new URL(req.url,origin).searchParams;send(200,await sessionService.list({archived:q.get('archived')==='true',cursor:q.get('cursor'),search:q.get('search')||'',source:q.get('source')||'interactive',cwd:q.get('cwd')||'',olderThanDays:q.get('olderThanDays')||0,minBytes:q.get('minBytes')||0,onlyIdle:q.get('onlyIdle')==='true'}));return;}
    if(req.method==='GET'&&pathname==='/api/routing/progress'){send(200,routingMigration.status());return;}
    // Dynamic-workflow runs live in ZCode's own database; the phone reads them here.
    if(req.method==='GET'&&pathname==='/api/workflows'){
      const q=new URL(req.url,origin).searchParams;
      send(200,{runs:await listWorkflowRuns({cwd:q.get('cwd')||undefined,limit:Number(q.get('limit')||30)})});return;
    }
    if(req.method==='GET'&&pathname.startsWith('/api/workflows/')){
      const id=decodeURIComponent(pathname.slice('/api/workflows/'.length));
      const detail=await readWorkflowRun(id);
      if(!detail){send(404,{error:'工作流运行不存在'});return;}
      send(200,detail);return;
    }
    // 全局活动：运行中的项目与条目摘要。消息和 peer 问答等选中后再读。
    if(req.method==='GET'&&pathname==='/api/activity'){
      send(200,await readActivity({studio:workflowStudio,transport:(route,body,method)=>personalAssistant.request(route,body,method)}));return;
    }
    if(req.method==='GET'&&pathname==='/api/activity/detail'){
      const q=new URL(req.url,origin).searchParams;
      send(200,await readActivityDetail({
        studio:workflowStudio,transport:(route,body,method)=>personalAssistant.request(route,body,method),
        source:q.get('source')||'',id:q.get('id')||'',
        gatewayOrigin:q.get('source')==='thread'?personalAssistant.gateway.origin():'',
      }));return;
    }
    if(req.method==='GET'&&pathname==='/api/activity/peer-grant'){
      const q=new URL(req.url,origin).searchParams;
      send(200,await readPeerGrant((route,body,method)=>personalAssistant.request(route,body,method),q.get('grantId')||'',q.get('limit')));return;
    }
    if(req.method==='GET'&&pathname==='/api/request-retention'){send(200,{days:readRetentionDays(store.dir)});return;}
    if(req.method==='GET'&&pathname==='/api/state'){
      let configuredModels=[];try{configuredModels=store.models();modelError=null;}catch(e){modelError=e.message;}let config;try{config=store.configInfo();}catch{config={provider:'unknown',model:null,owned:false,nativeCatalog:false,error:'配置语法异常'};}
      const models=configuredModels.map(m=>({id:m.slug,name:m.display_name||m.slug,context:m.context_window,official:!m.slug.includes('::'),enabled:m.visibility!=='hide',route:store.data.modelSettings?.[m.slug]?.route||null}));
      send(200,{home,port,relayPort,version:consoleVersion,config,routingPreferences:{includeOfficial:store.data.includeOfficialInRelay===true},modelError,catalogSource:store.catalogSource,catalogRefresh:catalogUpdater.status(),compatibility:store.data.compatibility||{},accounts:store.accounts(),models,providers:store.providers(),metrics,backups:store.backups(),events:store.events(),processOperation:tools.processOperation(),sharedBackend:sharedBackend.summary(),gateway:{...await listener.status(),autoStart:store.data.gatewayAutoStart!==false},memoryMB:Math.round(process.memoryUsage().rss/1048576)});return;
    }
    if(req.method==='GET'&&pathname==='/api/usage/warmup'){send(200,quotaWarmup.state());return;}
    // Codex 之外的服务各自一份预热状态；前端按 sourceId 区分。
    if(req.method==='GET'&&pathname==='/api/usage/warmup-sources'){
     send(200,{sources:Object.entries(sourceWarmups).map(([id,warmup])=>({sourceId:id,label:({ecnu:'ECNU',agy:'Antigravity',opencode:'OpenCode'})[id],...warmup.state()}))});
     return;
    }
    if(req.method==='GET'&&pathname==='/api/usage/requests'){
     const query=Object.fromEntries(new URL(req.url,origin).searchParams);
     const page=await getAnalytics().requestPage(query);
     let refreshing;
     if(query.threadId){
      const source=query.sessionSource;
      if(source==='codex'||source==='agy'){
       const last=scopedRequestRefresh.get(source)?.at||0;
       if(Date.now()-last>=60000){
        scopedRequestRefresh.set(source,{at:Date.now()});
        if(source==='codex'&&!getAnalytics().paused)void getAnalytics().start().catch(()=>{});
        if(source==='agy')getAgy().refresh();
       }
       refreshing=source==='codex'?analytics?.progress.running:agy?.progress.running;
      }else if(source!=='router'){
       let job=scopedRequestRefresh.get(source);
       if(!job?.pending&&Date.now()-(job?.at||0)>=60000){
        job={at:Date.now(),pending:true};scopedRequestRefresh.set(source,job);
        void externalUsageIndexer.refreshSource(source).catch(()=>{}).finally(()=>{job.at=Date.now();job.pending=false;});
       }
       refreshing=job?.pending;
      }
     }else{
      if(Date.now()-requestRecords.lastRefresh>60000)void requestRecords.update().catch(()=>{});
      refreshing=!!requestRecords.refreshing||requestRecords.indexing();
     }
     // Rows store the internal provider id (e.g. `local_4ff882e7c5cb` for a
     // relay, `opencode-go-responses` for ZCode); the label the user configured
     // lives in settings. Resolve it here because the query worker cannot see
     // this process's store.
     const names=providerNames();
     const rows=page.rows?.map(row=>row.provider&&names.has(row.provider)?{...row,providerName:names.get(row.provider)}:row);
     send(200,{...page,rows,refreshing:!!refreshing});return;
    }
    if(req.method==='GET'&&pathname==='/api/usage/history'){const q=new URL(req.url,origin).searchParams,bounds={from:q.get('from'),to:q.get('to')};send(200,{...usageService.history(q.get('account')||undefined,Number(q.get('days')||7),q.get('range'),bounds),routing:usageService.requests(Number(q.get('days')||7),q.get('range'),bounds)});return;}
    if(req.method==='GET'&&pathname==='/api/maintenance/report'){send(200,await tools.exportReport());return;}
    if(req.method==='GET'&&pathname==='/api/maintenance/process-status'){send(200,tools.processOperation());return;}
    if(req.method==='GET'&&pathname==='/api/extensions'){send(200,store.extensions());return;}
    if(req.method==='GET'&&pathname==='/api/harnesses'){let mixedRoute;try{mixedRoute={...readDesktopMixedRoute(store.dir),legacyHaiku:legacyEcnuHaiku(store.dir)};}catch(error){mixedRoute={error:error.message};}const listing=harnessProfiles.list(),bridgeId=hotBridgeInfo(store.dir).bridgeId;for(const app of ['claude','claude-desktop'])listing.apps[app].profiles=listing.apps[app].profiles.filter(profile=>profile.id!==bridgeId);listing.apps['claude-desktop'].profiles.unshift({id:MIXED_ID,name:'混合供应商',category:'custom',source:'Local Console',editable:true});send(200,{...listing,desktop:{...desktopStatus({dir:store.dir}),mixedRoute},opencode:opencode.state(harnessProfiles.rows('opencode'))});return;}
    if(req.method==='GET'&&pathname==='/api/harnesses/health'){send(200,await personalAssistant.request('/api/agents/health'));return;}
    if(req.method==='GET'&&pathname==='/api/claude-context'){send(200,readClaudeContext());return;}
    if(req.method==='GET'&&pathname==='/api/codex-claude-bridge'){send(200,codexClaudeBridge.status());return;}
    if(req.method==='GET'&&pathname==='/api/harnesses/updates'){const q=new URL(req.url,origin).searchParams;send(200,await personalAssistant.request('/api/agents/updates'+(q.get('refresh')==='1'?'?refresh=1':'')));return;}
    if(req.method==='GET'&&pathname==='/api/app/update'){const q=new URL(req.url,origin).searchParams;send(200,await appUpdate.check(q.get('refresh')==='1'));return;}
    if(req.method==='GET'&&pathname==='/api/harnesses/update-jobs'){send(200,(await getAgentUpdates()).status());return;}
    if(req.method==='GET'&&pathname==='/api/opencode'){send(200,opencode.state(harnessProfiles.rows('opencode')));return;}
    // Pi keeps its providers in its own models.json. The console owns that file
    // here so the provider/model editor works from this port as well as the
    // gateway's; both writers share one validation and one atomic write.
    // ChatGPT authorization for Pi's `openai` provider lives in the gateway
    // (it owns Pi's loopback OAuth callback); this port forwards to the
    // same-named gateway routes so opening 127.0.0.1:25818 is enough to
    // sign in. The page hostname check in the frontend is only the UI half:
    // the socket peer must be loopback here, whatever host the request used.
    if(pathname.startsWith('/api/pi/openai/')){
      if(!isLoopbackRemoteAddress(req.socket.remoteAddress)){send(403,{error:PI_OPENAI_LOCAL_ONLY_MESSAGE});return;}
      const body=req.method==='POST'?await readBody(req):undefined;
      send(200,await handlePiOpenAIRequest({method:req.method,pathname,remoteAddress:req.socket.remoteAddress,body}));return;
    }
    if(pathname.startsWith('/api/pi/providers')){
      if(req.method==='GET'&&pathname==='/api/pi/providers'){send(200,{providers:await piProviders.list(),file:piProviders.file()});return;}
      // The console frontend's request helper only speaks GET and POST (its
      // second argument becomes the JSON body), so writes arrive as POST on a
      // named action rather than as PUT/DELETE on the provider path.
      if(req.method==='POST'&&pathname==='/api/pi/providers/save'){
        const body=await readBody(req);
        const providerId=String(body.providerId??'').trim();
        const {providerId:ignored,...rest}=body;
        send(200,{providers:await piProviders.save(providerId,rest)});return;
      }
      if(req.method==='POST'&&pathname==='/api/pi/providers/remove'){
        const body=await readBody(req);
        send(200,{providers:await piProviders.remove(String(body.providerId??'').trim())});return;
      }
      // Ask the endpoint what it serves, so adding a provider is one pass instead
      // of save-then-discover. The key may be one typed but not yet stored.
      if(req.method==='POST'&&pathname==='/api/pi/providers/probe'){
        const body=await readBody(req);
        send(200,await piProviders.probeModels({
          baseUrl:String(body.baseUrl??''),
          apiKey:typeof body.apiKey==='string'?body.apiKey:undefined,
          providerId:typeof body.providerId==='string'?body.providerId:undefined,
        }));return;
      }
      // Pi ships free built-in models that need no key. This lists them so the
      // editor can offer them as one-click additions instead of asking the user
      // to retype ids they cannot see anywhere in this console.
      if(req.method==='GET'&&pathname==='/api/pi/providers/builtin-free'){
        send(200,await piProviders.builtinFreeModels());return;
      }
      send(404,{error:'未找到 Pi 供应商接口'});return;
    }
    if(req.method==='GET'&&pathname==='/api/agy/accounts'){send(200,await agyAccounts.list());return;}
    if(req.method==='GET'&&pathname==='/api/agy/history'){const q=new URL(req.url,origin).searchParams;send(200,agyAccounts.history({days:q.get('days'),accountId:q.get('accountId')}));return;}
    if(req.method==='GET'&&pathname==='/api/claude-accounts'){send(200,await claudeAccounts.list());return;}
    if(pathname.startsWith('/api/personal-assistant/')){
     if(req.method==='GET'&&pathname==='/api/personal-assistant/catalog'){send(200,await personalAssistant.catalog());return;}
     const match=/^\/api\/personal-assistant\/tasks\/([\w-]+)(?:\/(continue|stop|approve))?$/.exec(pathname);
     if(req.method==='GET'&&pathname==='/api/personal-assistant/tasks'){send(200,personalAssistant.list());return;}
     if(req.method==='GET'&&pathname==='/api/personal-assistant/projects'){send(200,await personalAssistant.projects());return;}
     if(req.method==='GET'&&match&&!match[2]){send(200,await personalAssistant.detail(match[1]));return;}
     if(req.method==='POST'){
      const body=await readBody(req);
      if(pathname==='/api/personal-assistant/tasks'){send(202,await personalAssistant.create(body));return;}
      if(match?.[2]==='continue'){send(202,await personalAssistant.continue(match[1],body));return;}
      if(match?.[2]==='stop'){send(200,await personalAssistant.stop(match[1]));return;}
      if(match?.[2]==='approve'){send(200,await personalAssistant.approve(match[1],body));return;}
     }
     send(404,{error:'未找到助理接口'});return;
    }
    if(pathname==='/api/peer-grants'||/^\/api\/peer-grants\/[\w-]+\/(?:messages|revoke)$/.test(pathname)){
     const allowed=req.method==='GET'&&(pathname==='/api/peer-grants'||pathname.endsWith('/messages'))
       ||req.method==='POST'&&(pathname==='/api/peer-grants'||pathname.endsWith('/revoke'));
     if(!allowed){send(405,{error:'不支持该通信授权操作'});return;}
     const query=new URL(req.url,origin).search;
     const body=req.method==='POST'?await readBody(req):undefined;
     send(200,await personalAssistant.request(pathname.replace('/api/peer-grants','/api/cross-harness/peer-grants')+query,body,req.method));return;
    }
    if(pathname.startsWith('/api/workflow-studio/')){
     const query=new URL(req.url,origin).searchParams;
     if(req.method==='GET'){
      if(pathname==='/api/workflow-studio/bootstrap'){send(200,await workflowStudio.bootstrap(query.get('workflowId')||''));return;}
      if(pathname==='/api/workflow-studio/catalog'){send(200,await workflowStudio.catalog(query.get('refresh')==='1'));return;}
      if(pathname==='/api/workflow-studio/workflows'){send(200,{workflows:workflowStudio.listWorkflows()});return;}
      if(pathname==='/api/workflow-studio/chat'){send(200,await workflowStudio.chat(query.get('workflowId')||'',query.get('cursor')||null));return;}
      if(pathname==='/api/workflow-studio/runs'){send(200,{runs:workflowStudio.listRuns(query.get('workflowId')||'',query.get('limit'))});return;}
      if(pathname==='/api/workflow-studio/runs/detail'){send(200,await workflowStudio.runDetail(query.get('runId')||''));return;}
      if(pathname==='/api/workflow-studio/project-activity'){send(200,workflowStudio.projectActivity());return;}
      if(pathname==='/api/workflow-studio/orchestration'){send(200,workflowStudio.orchestration(query.get('limit')));return;}
      if(pathname==='/api/workflow-studio/huddle-runs'){send(200,workflowStudio.huddleRuns(query.get('limit')));return;}
      if(pathname==='/api/workflow-studio/thread-activity'){send(200,workflowStudio.threadActivity(query.get('threadId')||''));return;}
      if(pathname==='/api/workflow-studio/view'){send(200,await workflowStudio.viewer(query.get('workflowId')||'',query.get('runId')||'',query.get('draft')==='1'));return;}
      if(pathname==='/api/workflow-studio/actor-session'){send(200,await workflowStudio.actorSession(query.get('workflowId')||'',query.get('runId')||'',query.get('nodeId')||''));return;}
      send(404,{error:'未找到工作流接口'});return;
     }
     if(req.method==='POST'){
      const body=await readBody(req);
      if(pathname==='/api/workflow-studio/workflows/new'){send(201,await workflowStudio.create(body));return;}
      if(pathname==='/api/workflow-studio/dot/open'){send(200,await workflowStudio.openDot());return;}
      if(pathname==='/api/workflow-studio/dot/apply'){send(200,await workflowStudio.applyDot(body));return;}
      if(pathname==='/api/workflow-studio/workflows/bind-source'){send(200,await workflowStudio.bindSource(body));return;}
      if(pathname==='/api/workflow-studio/workflows/save'){send(200,workflowStudio.save(body));return;}
      if(pathname==='/api/workflow-studio/workflows/delete'){send(200,workflowStudio.delete(body));return;}
      if(pathname==='/api/workflow-studio/workflows/chat'){send(202,await workflowStudio.sendChat(body));return;}
      if(pathname==='/api/workflow-studio/workflows/generate'){send(202,await workflowStudio.sendChat({...body,generate:true}));return;}
      if(pathname==='/api/workflow-studio/workflows/apply'){send(200,workflowStudio.apply(body));return;}
      if(pathname==='/api/workflow-studio/workflows/reset-chat'){send(200,workflowStudio.resetChat(body.workflowId));return;}
      if(pathname==='/api/workflow-studio/workflows/approve'){send(200,await workflowStudio.approveChat(body));return;}
      if(pathname==='/api/workflow-studio/runs/start'){send(202,await workflowStudio.startRun(body));return;}
      if(pathname==='/api/workflow-studio/runs/stop'){send(200,await workflowStudio.stopRun(body.runId));return;}
      if(pathname==='/api/workflow-studio/runs/retry'){send(202,await workflowStudio.retryNode(body));return;}
      if(pathname==='/api/workflow-studio/runs/continue'){send(202,await workflowStudio.continueRun(body));return;}
      if(pathname==='/api/workflow-studio/runs/approve'){send(200,await workflowStudio.approve(body));return;}
      send(404,{error:'未找到工作流接口'});return;
     }
     send(405,{error:'不支持该方法'});return;
    }
    if(req.method==='GET'&&pathname==='/api/model-accounts'){const q=new URL(req.url,origin).searchParams;send(200,q.get('editable')==='1'?await modelAccounts.list({editableOnly:true,refresh:q.get('refresh')==='1'}):await readModelAccounts());return;}
    if(req.method==='GET'&&pathname==='/api/model-accounts/oauth'){send(200,modelAccounts.oauthStatus());return;}
    if(req.method==='GET'&&pathname==='/api/gemini-mcp/workspaces'){
      send(200,await personalAssistant.request(pathname));return;
    }
    // 远程 MCP 已委派任务：与网关管理页同一个只读接口，只按 limit/cursor 转发；
    // 本地控制台已用 x-local-token 守门，转发以网关管理员令牌走本机回环，
    // 网关侧仍按本机管理员校验（见 huddle 路由），任何列表逻辑不在这里复制。
    if(req.method==='GET'&&pathname==='/api/huddle/remote-mcp-tasks'){
      const query=new URL(req.url,origin).search;
      send(200,{...await personalAssistant.request('/api/console-management/huddle/remote-mcp-tasks'+query),consoleUrl:personalAssistant.gateway.origin()+'/console'});return;
    }
    if(req.method==='GET'&&pathname==='/api/quota-overview/ecnu-sample'){
     send(200,quotaOverview.enabled('ecnu')?quotaOverview.ecnu.dispatchSample():{exhaustedUntil:0,availableAt:0});return;
    }
    if(req.method==='GET'&&pathname==='/api/quota-overview'){const query=new URL(req.url,origin).searchParams;send(200,query.get('catalog')==='1'?quotaOverview.catalog():query.has('harness')?await quotaOverview.forHarness(query.get('harness')):await quotaOverview.read(query.get('source')||'all'));return;}
    // Unified quota contract consumed by the gateway, the Web UI and the phone.
    // `sourceId` labels the source so callers never have to know which provider
    // name a particular page used historically.
    if(req.method==='GET'&&pathname==='/api/quotas'){
      const query=new URL(req.url,origin).searchParams;
      if(query.get('catalog')==='1')send(200,quotaOverview.catalog());
      else{const value=await quotaOverview.read(query.get('source')||'all');send(200,{...value,sources:value.sources.map(row=>({sourceId:row.source,...row}))});}
      return;
    }
    // One trend contract for the Web chart and the phone; each source keeps its
    // own native history and is projected to the same sample shape here.
    if(req.method==='GET'&&pathname==='/api/quotas/history'){const query=new URL(req.url,origin).searchParams;send(200,await quotaOverview.history({source:query.get('source')||'all',accountId:query.get('accountId')||null,days:query.get('days')||7}));return;}
    if(req.method==='GET'&&pathname==='/api/harnesses/catalog'){const refresh=new URL(req.url,origin).searchParams.get('refresh')==='1';send(200,await personalAssistant.request('/api/models?agents=all&partial=1'+(refresh?'&refresh=1':'')));return;}
    if(pathname==='/api/settings/harnesses'){
      // Harness lifecycle switches are owned by the gateway: it is the process
      // that starts the watchers and scoped agent hosts. The console only
      // forwards, so the Web page and the phone read and change one setting.
      if(req.method==='GET'){send(200,await personalAssistant.request('/api/settings/harnesses'));return;}
      // POST carries the toggle from the web UI because the gateway's /manage
      // forwarder registers only GET and POST; PUT stays for direct callers.
      if(req.method==='POST'||req.method==='PUT'){send(200,await personalAssistant.request('/api/settings/harnesses',await readBody(req),'PUT'));return;}
      send(405,{error:'不支持该方法'});return;
    }
    if(pathname.startsWith('/api/subagent-management/')){
      const route=pathname.slice('/api/subagent-management/'.length),query=new URL(req.url,origin).searchParams;
      if(req.method==='GET'&&['models','roles','overview'].includes(route)){send(200,{...await personalAssistant.request((route==='roles'?'/api/cross-harness/roles':'/api/subagents/'+route)+(route==='models'&&query.get('refresh')==='1'?'?refresh=1':'')),consoleUrl:personalAssistant.gateway.origin()+'/console'});return;}
      if(req.method==='POST'&&route==='roles'){send(200,await personalAssistant.request('/api/cross-harness/roles',(await readBody(req)).roles,'PUT'));return;}
      const action=/^tasks\/([a-zA-Z0-9_-]{8,160})\/(stop|archive)$/.exec(route);
      if(req.method==='POST'&&action){send(200,await personalAssistant.request('/api/subagents/tasks/'+encodeURIComponent(action[1])+'/'+(action[2]==='archive'?'hide':action[2]),await readBody(req)));return;}
      send(404,{error:'未提供此子代理操作'});return;
    }
    if(req.method!=='POST'){send(404,{error:'未找到接口'});return;}
    const b=await readBody(req);let result;
    if(pathname==='/api/claude-context')result=saveClaudeContext(b);
    else if(pathname==='/api/codex-claude-bridge/prepare')result=await codexClaudeBridge.prepare();
    else if(pathname==='/api/codex-claude-bridge/login')result=await codexClaudeBridge.startLogin(b.phase);
    else if(pathname==='/api/quota-overview/refresh')result=quotaOverview.refresh(b.source||'all');
    else if(pathname==='/api/gemini-mcp/workspaces/add')result=await personalAssistant.request(pathname,b);
    else if(pathname==='/api/zcode/desktop/refresh')result=await refreshZcodeDesktop({force:true});
    else if(pathname==='/api/agy/accounts/import')result=await agyAccounts.import(b);
    else if(pathname==='/api/agy/accounts/refresh'){
     const quota=await agyAccounts.withQuotaRefresh(async()=>{invalidateAgy();return {accounts:await modelAccounts.readonlyAccounts.list()};},{invalidateCache:invalidateAgy});
     const row=quota.accounts.find(account=>account.app==='agy');
     result={...await agyAccounts.list(),windows:row?.windows||[],history:agyAccounts.history(),message:row?.windows?.length&&!row.stale?'AGY 额度已刷新并记录历史':row?.note||row?.status||'AGY 额度暂不可读取'};
    }
    else if(pathname==='/api/agy/accounts/select-preview')result=await switches.preview('agy:'+b.target+':'+b.accountId,'antigravity',()=>agySelection(b));
    else if(pathname==='/api/agy/accounts/select')result=await switches.apply('agy:'+b.target+':'+b.accountId,'antigravity',b.planId,()=>agySelection(b),async()=>{const value=await agyAccounts.select(b);invalidateAgy();quotaOverview.invalidate('agy');quotaOverview.refresh('agy');return value;});
    else if(pathname==='/api/agy/accounts/isolation'){result=await agyAccounts.updateIsolation(b);invalidateAgy();quotaOverview.invalidate('agy');quotaOverview.refresh('agy');}
    else if(pathname==='/api/claude-accounts/preview-switch')result=await switches.preview('claude:'+b.id,'claude',()=>claudeSelection(b.id));
    else if(pathname==='/api/claude-accounts/switch')result=await switches.apply('claude:'+b.id,'claude',b.planId,()=>claudeSelection(b.id),async()=>{const value=await claudeAccounts.act('switch',b);quotaOverview.invalidate('claude');return value;});
    else if(/^\/api\/claude-accounts\/(import-current|import|import-cc-switch|select|refresh)$/.test(pathname)){
     const action=pathname.split('/').at(-1);
     result=await claudeAccounts.act(action,b);
     if(action==='refresh')quotaOverview.invalidate('claude');
    }
    else if(pathname==='/api/model-accounts/save')result=await modelAccounts.act('save',b);
    else if(pathname==='/api/model-accounts/test')result=b.app==='claude'?await claudeProfileSpeed(harnessProfiles,b):await modelAccounts.act('test',b);
    else if(pathname==='/api/model-accounts/models')result=b.app==='claude'?await claudeProfileModels(harnessProfiles,b):await modelAccounts.act('models',b);
    else if(pathname==='/api/model-accounts/oauth/start')result=modelAccounts.startOAuth();
    else if(pathname==='/api/model-accounts/oauth/cancel')result=modelAccounts.cancelOAuth();
    else if(pathname==='/api/harness-analytics/refresh')result=await externalUsageIndexer.analytics(b.source||'all','week',{},'refresh');
    else if(pathname==='/api/request-retention')result=writeRetentionDays(store.dir,b?.days);
    else if(pathname==='/api/analytics/refresh')result=await getAnalytics().start(b.rebuild===true);
    else if(pathname==='/api/analytics/pause')result=await getAnalytics().pause();
    else if(pathname==='/api/maintenance/diagnose')result=await tools.diagnose();
    else if(pathname==='/api/maintenance/repair-preview')result=await tools.repairPreview();
    else if(pathname==='/api/maintenance/repair')result=await tools.repair(b.planId);
    else if(pathname==='/api/maintenance/cleanup-preview')result=tools.cleanupPreview(b);
    else if(pathname==='/api/maintenance/cleanup')result=tools.cleanup(b.planId,b.selected);
    else if(pathname==='/api/maintenance/process-preview')result=await tools.processPreview(b.action);
    else if(pathname==='/api/maintenance/process-apply')result=tools.scheduleProcessApply(b.planId,{allowActive:b.allowActive===true});
    else if(pathname==='/api/backend/restart-preview')result=await sharedBackend.preview();
    else if(pathname==='/api/backend/restart')result=await sharedBackend.restart(b.planId);
    else if(pathname==='/api/maintenance/send')result=await tools.sendReport(b.destination);
    else if(pathname==='/api/compatibility'){if(typeof b.filterImages!=='boolean'||typeof b.filterWebSearch!=='boolean')throw new Error('过滤开关无效');store.data.compatibility={filterImages:b.filterImages,filterWebSearch:b.filterWebSearch};store.save();result=store.data.compatibility;}
    else if(pathname==='/api/usage/auto'){if(typeof b.enabled!=='boolean')throw new Error('自动采样开关无效');store.data.usageAutoSample=b.enabled;store.save();result={enabled:b.enabled};}
    else if(pathname==='/api/usage/warmup')result=quotaWarmup.configure(b);
    else if(pathname==='/api/usage/warmup-sources'){
     // sourceId 决定改哪一个服务的配置；未知 sourceId 直接拒绝，不做静默兜底。
     const warmup=sourceWarmups[String(b.sourceId||'')];
     if(!warmup)throw new Error('该服务暂不支持自动预热');
     result={sources:Object.entries(sourceWarmups).map(([id,item])=>({sourceId:id,label:({ecnu:'ECNU',agy:'Antigravity',opencode:'OpenCode'})[id],...(id===b.sourceId?warmup.configure(b):item.state())}))};
    }
    else if(pathname==='/api/sessions/delete-preview')result=await sessionService.previewDelete(b.ids,{source:b.source||'interactive'});
    else if(pathname==='/api/sessions/change')result=await sessionService.change(b.ids,b.action,{source:b.source||'interactive',planId:b.planId});
    else if(pathname==='/api/opencode/provider-preview')result=await opencode.preview('provider',b,switches);
    else if(pathname==='/api/opencode/model-preview')result=await opencode.preview('model',b,switches);
    else if(pathname==='/api/opencode/provider-apply'||pathname==='/api/opencode/model-apply'){if(b.confirmed!==true)throw new Error('请明确确认 OpenCode 配置预览');result=await opencode.apply(pathname.includes('provider-apply')?'provider':'model',b.planId,switches);}
    else if(pathname==='/api/harnesses/read')result=harnessProfiles.read(b.app,b.id);
    else if(pathname==='/api/harnesses/save'){
     if(b.app==='claude-desktop-mixed-route'){result=saveDesktopMixedRoute(store.dir,b,harnessProfiles);try{result.labelsUpdated=updateDesktopMixedLabels({dir:store.dir});}catch(error){throw Error('混合路由已保存，但显示名称更新失败：'+error.message);}}
     else {
     const desktop=b.app==='claude'&&b.id?desktopStatus({dir:store.dir}):null;
     result=await harnessProfiles.save(b);
     if(desktop?.mode==='3p'&&desktop.profileApplied&&desktop.providerId===result.id){
      try{const profile=await harnessProfiles.resolvedProfile('claude-desktop',result.id);if(desktopRelayPort()===25820&&profile.category!=='official'){syncHotProviderLabels({providerName:profile.name,routes:desktopRoutes(profile.settings.env||{},profile.settings.model||profile.settings.env?.ANTHROPIC_MODEL)});result.message+='；新请求使用更新后的配置';}else{if(profile.category==='official')setDesktopOfficial({dir:store.dir});else applyDesktop({dir:store.dir,providerId:result.id,resolvedProfile:profile,port:relayPort});result.message+='；Claude Desktop 配置已更新，重新打开后生效';}}
      catch(error){throw new Error('配置已保存，但 Claude Desktop 更新失败：'+error.message);}
     }
     }
    }
    else if(pathname==='/api/harnesses/delete'){const desktop=desktopStatus({dir:store.dir});if(b.app==='claude'&&desktop.mode==='3p'&&desktop.profileApplied&&desktop.providerId===b.id)throw Error('Claude Desktop 正在使用此配置，请先切换到其他配置');result=harnessProfiles.delete(b.app,b.id);}
    else if(pathname==='/api/harnesses/switch-preview')result=await switches.preview('harness:'+b.app+':'+b.id,harnessAgent(b.app),()=>harnessSelection(b));
    else if(pathname==='/api/harnesses/switch')result=await switches.apply('harness:'+b.app+':'+b.id,harnessAgent(b.app),b.planId,()=>harnessSelection(b),async()=>{if(b.app==='claude-desktop'){if(b.id===MIXED_ID){if(desktopRelayPort()===25820){await activateHotBridge({dir:store.dir,profiles:harnessProfiles,ensureRelay:()=>ensureMixedRelay(home)});const status=desktopStatus({dir:store.dir});try{updateDesktopMixedLabels({dir:store.dir});}catch(error){status.warning='路由已切换，显示名称更新失败：'+error.message;}return status;}await ensureMixedRelay(home);return applyDesktopMixed({dir:store.dir});}const profile=await harnessProfiles.resolvedProfile('claude-desktop',b.id);if(profile.category!=='official'&&desktopRelayPort()===25820){switchHotProvider(store.dir,b.id,{providerName:profile.name,routes:desktopRoutes(profile.settings.env||{},profile.settings.model||profile.settings.env?.ANTHROPIC_MODEL)});return desktopStatus({dir:store.dir});}return profile.category==='official'?setDesktopOfficial({dir:store.dir}):applyDesktop({dir:store.dir,providerId:b.id,resolvedProfile:profile,port:relayPort});}return await harnessProfiles.switch(b.app,b.id);});
    else if(pathname==='/api/gateway/start')result=await listener.ensure();
    else if(pathname==='/api/gateway/autostart'){if(typeof b.enabled!=='boolean')throw new Error('开关值无效');store.data.gatewayAutoStart=b.enabled;store.save();result={enabled:b.enabled};}
    else if(pathname==='/api/providers/import')result=store.importProviders();
    else if(pathname==='/api/providers/discover')result=await discoverProviderModels(store,b);
    else if(pathname==='/api/providers/save')result=await store.updateProvider(b);
    else if(pathname==='/api/providers/delete')result=store.deleteProvider(b.id);
    else if(pathname==='/api/providers/key'){const id=String(b.id||'');if(!id||!store.data.providers.some(p=>p.id===id))throw new Error('中转不存在');result={key:await store.key(id,String(b.keyId||''))};}
    else if(pathname==='/api/harnesses/update')result=await (await getAgentUpdates()).start(b.agent);
    else if(pathname==='/api/model/settings'){if(b.connect===true&&!store.configInfo().owned)throw new Error('请先通过“连接中转路由”关闭 Codex 并迁移会话，再设置中转');result=store.updateModelSettings(b.id,b.settings,{connect:false,port:relayPort});}
    else if(pathname==='/api/model/toggle')result=store.toggleModel(b.id,b.enabled);
    else if(pathname==='/api/model/order')result=store.moveModel(b.id,{beforeId:b.beforeId,afterId:b.afterId});
    else if(pathname==='/api/model')result=store.setModel(b.id);
    else if(pathname==='/api/routing/preview')result=await routingMigration.preview(b.enabled===true,b.includeOfficial,b.transport==='http'?'http':'auto');
    else if(pathname==='/api/takeover'){if(b.confirm!==true)throw new Error('请确认已退出原 AiMaMi，避免配置冲突');result=await routingMigration.apply(true,{restart:b.restart===true,includeOfficial:b.includeOfficial});}
    else if(pathname==='/api/routing/direct')result=await routingMigration.apply(false,{restart:b.restart===true});
    else if(pathname==='/api/routing/http'){if(b.confirm!==true)throw new Error('请确认关闭 Codex、迁移会话并切换官方 HTTPS');result=await routingMigration.apply(false,{restart:b.restart===true,transport:'http'});}
    else if(pathname==='/api/routing/profile')result=relayProfile(store,relayPort);
    else if(pathname==='/api/backup')result={id:store.backup()};
    else if(pathname==='/api/restore'){if(!/^[0-9]+-[a-f0-9]+$/.test(b.id||''))throw new Error('无效备份');const saved=JSON.parse(fs.readFileSync(path.join(store.dir,'backups',b.id+'.json'),'utf8'));if(saved.kind==='config'&&(parseToml(saved.content).model_provider||'openai')!==store.configInfo().provider)throw new Error('该备份会改变会话入口，请先使用接管或恢复官方直连完成会话迁移');result=store.restore(b.id);}
    else if(pathname==='/api/account/switch-preview'){const id=b.id||b.accountId;result=await switches.preview('codex:'+id,'codex',()=>codexSelection(id));}
    else if(pathname==='/api/account/switch'){const id=b.id||b.accountId;result=await switches.apply('codex:'+id,'codex',b.planId,()=>codexSelection(id),()=>store.switchAccount(id));}
    else if(pathname==='/api/catalog/rebuild')result={count:store.rebuild().length};
    else if(pathname==='/api/catalog/refresh')result=await catalogUpdater.refresh();
    else if(pathname==='/api/mcp')result=store.toggleMcp(b.id,b.enabled);
    else if(pathname==='/api/subagents')result=store.updateSubagent(b);
    else if(pathname==='/api/usage'){result=await usageService.refresh();
    } else if(pathname==='/api/test'){
      const start=Date.now();const r=await upstream(store,{model:b.id,instructions:'Reply exactly OK.',input:[{role:'user',content:[{type:'input_text',text:'Reply exactly OK.'}]}],store:false,stream:true},AbortSignal.timeout(45000));
      let raw='';for await(const chunk of r.body){raw+=Buffer.from(chunk).toString();if(raw.length>1048576)throw new Error('测试响应超过限制');}let text='',completed=false,error=false;for(const line of raw.split('\n'))if(line.startsWith('data: ')){try{const e=JSON.parse(line.slice(6));if(e.type==='response.output_text.delta')text+=e.delta;if(e.type==='response.completed')completed=true;if(['response.failed','error'].includes(e.type))error=true;}catch{}}
      result={status:r.status,completed:completed&&!error,text:text.slice(0,200),ms:Date.now()-start};
    }else {send(404,{error:'未找到接口'});return;}send(200,result);return;
   }
    if(req.method!=='GET'){send(405,{error:'不支持该方法'});return;}
   const files={'/':'index.html',...Object.fromEntries(['app.js','harness-statistics.js','app.css','management.css','quota-warmup.js','request-records.js','request-records.css','channel-auth.js','console-panels.js','console-panels.css','relay-management.js','credit-history.js','harness-rail.js','harness-config.js','endpoint-presets.js','account-consolidate.js','console-recovery.js','accounts-tiles.js','accounts-tiles.css','harness-tiles.js','harness-tiles.css','harness-switches.js','shell-banner.js','subagent-management.js','subagent-management.css','console-management-client.js','console-management-ui.css','provider-panel.js','provider-panel.css','console-pages.css','service-icons.js','workflow-studio.js','workflow-studio.css','remote-mcp.js','remote-mcp.css','global-activity.js','global-activity.css'].map(file=>['/'+file,file]))};const file=files[pathname];if(!file){res.writeHead(404);res.end();return;}
   const absPath=path.join(webDir,file);
   const cached=await readStaticFile(absPath);
   // For index.html, inject token and per-asset ?v= stamps BEFORE computing
   // the content hash ETag so asset updates or equal-length token rotations
   // invalidate 304 responses instead of serving stale cached HTML.
   let content=cached.content;
   let etag;
   if(file==='index.html'){
     content=content.toString().replace('__LOCAL_TOKEN__',store.secret);
     const stamp=String(Number(cached.mtimeMs).toString(36));
     const names=[...new Set([...content.matchAll(/="\/([a-z0-9-]+\.(?:css|js))"/g)].map(match=>match[1]))];
     const versions=new Map();
     await Promise.all(names.map(async name=>{
       try{versions.set(name,Number((await fsp.stat(path.join(webDir,name))).mtimeMs).toString(36));}
       catch{versions.set(name,stamp);}
     }));
     content=content.replace(/="\/([a-z0-9-]+\.(?:css|js))"/g,(_,name)=>`="/${name}?v=${versions.get(name)??stamp}"`);
     const hash=crypto.createHash('sha1').update(content).digest('base64url').slice(0,16);
     etag='"'+Buffer.from(String(file)).toString('base64url')+'-'+hash+'"';
   }else{
     etag='"'+Buffer.from(String(file)).toString('base64url')+'-'+content.length.toString(36)+'-'+Number(cached.mtimeMs).toString(36)+'"';
   }
   if(req.headers['if-none-match']===etag){res.writeHead(304,{'ETag':etag,'Cache-Control':'no-cache'});res.end();return;}
   res.writeHead(200,{'Content-Type':file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html; charset=utf-8','Cache-Control':'no-cache','ETag':etag,'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});res.end(content);
  }catch(e){if(!res.headersSent){const failure=networkError(e);if(failure){res.setHeader('Retry-After','1');send(failure.status,{error:{message:failure.message,type:'upstream_connection_error',code:failure.code}});}else{const upstream=Number.isInteger(e.statusCode)?e.statusCode:Number.isInteger(e.status)?e.status:null;
      // personal-assistant attaches `status`; local throw sites use `statusCode`.
      send(upstream&&upstream>=400&&upstream<600?upstream:400,{error:e.message});}}else res.destroy();}
 });
 // Record quota observations without sending model messages.
 let agySampleTimer,mixedRelayTimer,sourceSampleTimer,sourceSampleInflight=false;
 server.on('listening',()=>{const checkMixed=()=>{try{if(desktopRelayPort()===25820)void ensureDesktopRelay(home).catch(error=>console.error('Claude desktop relay: '+error.message));if(desktopMixedActive({dir:store.dir})&&readDesktopMixedRoute(store.dir).configured)void ensureMixedRelay(home).catch(error=>console.error('Claude mixed relay: '+error.message));}catch(error){console.error('Claude relay configuration: '+error.message);}};checkMixed();mixedRelayTimer=setInterval(checkMixed,10000);mixedRelayTimer.unref();agySampleTimer=setInterval(async()=>{try{if((await agyAccounts.list()).current.configured)quotaOverview.refresh('agy');}catch{}},15*60000);agySampleTimer.unref();
  // ZCode/ECNU/OpenCode have no native series, so the trend only had points
  // from page reloads and manual refreshes — that is what left the gaps. Sample
  // them on a fixed ten-minute tick, one pass at a time.
  const sampleSources=()=>{if(sourceSampleInflight)return;sourceSampleInflight=true;void quotaOverview.sampleSources().catch(()=>{}).finally(()=>{sourceSampleInflight=false;});};
  setTimeout(sampleSources,20000).unref();
  sourceSampleTimer=setInterval(sampleSources,10*60000);sourceSampleTimer.unref();
 });
 server.on('close',()=>{for(const timer of bootWarmTimers)clearTimeout(timer);clearInterval(agySampleTimer);clearInterval(mixedRelayTimer);clearInterval(sourceSampleTimer);quotaWarmup.stop();for(const warmup of Object.values(sourceWarmups))warmup.stop();});
 server.on('close',()=>{modelAccounts.cancelOAuth();usageService.stop();sessionService.close?.();analytics?.close();nativeSpeed?.close();catalogUpdater.stop();void assistantEngine.close();});server.on('close',()=>{agy?.close();externalUsageIndexer.close();try{workflowStudio.close();}catch{}});return {server,store,metrics,listener,usageService,getAnalytics,catalogUpdater,warmAccounts:()=>{try{refreshAccounts().catch(()=>{});void quotaOverview.read().catch(()=>{});}catch{}}};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2);const home=args.includes('--home')?args[args.indexOf('--home')+1]:process.env.CODEX_HOME||path.join(os.homedir(),'.codex');const relayPort=Number(process.env.LOCAL_RELAY_PORT||25819);const port=Number(process.env.LOCAL_CONSOLE_UI_PORT||25818);const {server,store,listener,usageService,getAnalytics,catalogUpdater,warmAccounts}=createServer({home,port,relayPort});server.on('error',e=>{console.error(e.code==='EADDRINUSE'?'网页服务端口已占用':e.message);process.exitCode=1;});server.listen(port,'127.0.0.1',()=>{console.log(`Local Console http://127.0.0.1:${port}`);setTimeout(()=>{warmAccounts?.();warmPiCredentials();},1500);usageService.start();catalogUpdater.start();if(process.env.LOCAL_CONSOLE_DISABLE_ANALYTICS!=='1'){void getAnalytics().startSchedule().catch(e=>console.error('Analytics: '+e.message));}if(store.data.gatewayAutoStart!==false)listener.ensure().catch(e=>console.error('Gateway: '+e.message));});
}


// static assets are served from the dist allowlist above
