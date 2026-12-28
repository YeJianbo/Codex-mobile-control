import type {FastifyInstance} from 'fastify';
import {Worker} from 'node:worker_threads';
import type {CodexAppServerClient} from '../codex/appServerClient.js';
import type {AgentSessionPort} from '../services/agentSessions.js';
import {modelAgent,publicAgentAllowed} from '../services/agentProtocol.js';
import {readPartialPickerCatalog,readPickerModelCatalog} from '../services/modelCatalog.js';
import {findAgentExecutable} from '../services/agentExecutable.js';
import {readHarnessCatalog} from '../services/harnessAcp.js';
import {opencodeConfigStamp,opencodeDialect,refreshOpencodeModels} from '../services/opencodeConfig.js';
import {deepseekConfigStamp} from '../services/deepseekDesktopConfig.js';
import type {readPiRpcCatalog} from '../services/piRpcAdapter.js';
import {piPickerStamp} from '../services/piProviderStore.js';
import type {PickerModel} from '../services/modelCatalog.js';
import {agyDesktopHost,agyDesktopInstalled,ensureAgyDesktopHost} from '../services/agyDesktopSend.js';
import {isPublicProxyRequest} from './auth.js';
import {z} from 'zod';
import {BoundedSourceCache} from '../services/sourceSnapshotCache.js';

// Loading the native Pi runtime synchronously occupies the event loop for
// seconds on a cold machine. Keep only the resulting catalog in the gateway.
function readPiOffThread():ReturnType<typeof readPiRpcCatalog>{
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('../services/piRpcAdapter.js',import.meta.url),{workerData:'pi-model-directory',execArgv:[]});
    const timer=setTimeout(()=>{
      reject(Error('Pi 模型目录读取超时'));
      void worker.terminate();
    },15000);
    const onExit=(code:number)=>{
      clearTimeout(timer);
      reject(Error('Pi 模型目录读取线程退出：'+code));
    };
    worker.once('exit',onExit);
    worker.once('message',value=>{
      clearTimeout(timer);
      worker.off('exit',onExit);
      resolve(value);
      void worker.terminate();
    });
    worker.once('error',reject);
  });
}

export type ModelDirectoryDeps={
  agyEnabled?:()=>boolean;
  readPiCatalog?:typeof readPiRpcCatalog;
  piStamp?:typeof piPickerStamp;
  budgetMs?:number;
};

export function registerModelDirectory(
  app:FastifyInstance,
  codex:CodexAppServerClient,
  agents:AgentSessionPort,
  deps:ModelDirectoryDeps={},
){
  const capabilities=new Map<string,{at:number;stamp:string;model:PickerModel}>(),reads=new Map<string,Promise<PickerModel>>();
  const modelCache=new BoundedSourceCache<{models:Awaited<ReturnType<typeof readPiRpcCatalog>>['models']}>();
  // A full read waits for discovery before merging desktop/ACP models.
  // Share that entire sequence, including retries after a client disconnect.
  const loggedSources=new Map<string,number>();
  const timed=async<T>(source:string,refresh:boolean,read:()=>Promise<T>)=>{
    const start=performance.now();
    let status='ok';
    try{return await read();}
    catch(error){status=/timed? ?out|超时|ETIMEDOUT/i.test(String(error))?'timeout':'failed';throw error;}
    finally{
      const ms=Math.round(performance.now()-start);
      if(refresh||ms>=1000||status!=='ok'||!loggedSources.has(source)){
        loggedSources.set(source,Date.now());
        console.info('[model directory]',{source,ms,status,refresh});
      }
    }
  };
  const fullReads=new Map<string,ReturnType<AgentSessionPort['pickerCatalog']>>();
  const fullDirectory=(refresh:boolean,viaPublic:boolean)=>{
    const key=viaPublic+':'+refresh;
    const existing=fullReads.get(key);
    if(existing)return existing;
    const read=timed('models',refresh,()=>agents.models(refresh)).then(async models=>{
      const picker=await timed('pickerCatalog',refresh,()=>agents.pickerCatalog(false,viaPublic));
      for(const {agent,at,ms,status} of picker.sourceTimings??[]){
        const key='provider:'+agent;
        if((loggedSources.get(key)??0)>=at)continue;
        if(refresh||ms>=1000||status!=='ok'||!loggedSources.has(key))console.info('[model directory]',{source:agent,ms,status,refresh});
        loggedSources.set(key,at);
      }
      return {...picker,models:[...new Map([...models,...picker.models].map(model=>[model.model,model])).values()]};
    }).finally(()=>fullReads.delete(key));
    fullReads.set(key,read);
    return read;
  };
  const piBudgetMs=deps.budgetMs??(Number(process.env.CODEX_MOBILE_CONTROL_MODEL_BUDGET_MS)>0?Number(process.env.CODEX_MOBILE_CONTROL_MODEL_BUDGET_MS):400);
  let piRead:Promise<Awaited<ReturnType<typeof readPiRpcCatalog>>>|undefined;
  let piCatalog:{stamp:string;value:Awaited<ReturnType<typeof readPiRpcCatalog>>}|undefined;
  const currentPiStamp=deps.piStamp??piPickerStamp;
  // A forced local refresh takes precedence over an older host snapshot
  // even if the files did not change. Other callers join that read.
  const canUseHostPi=(stamp:unknown)=>!piRead&&typeof stamp==='string'&&stamp!==piCatalog?.stamp&&stamp===currentPiStamp();
  const loadPiCatalog=deps.readPiCatalog??readPiOffThread;
  const readPi=async(forceRefresh=false)=>{
    const fingerprint=currentPiStamp();
    if(!forceRefresh&&piCatalog?.stamp===fingerprint)return piCatalog.value;
    if(forceRefresh)piCatalog=undefined;
    return piRead??=loadPiCatalog().then(value=>{
      if(fingerprint!==currentPiStamp())throw Error('Pi 模型配置在读取期间发生变化，请重试');
      piCatalog={stamp:fingerprint,value};return value;
    }).finally(()=>{piRead=undefined;});
  };
  const readPiWithinBudget=async(budgetMs:number,forceRefresh=false)=>{
    const fingerprint=currentPiStamp();
    if(!forceRefresh&&piCatalog?.stamp===fingerprint){
      return {models:piCatalog.value.models,pending:false};
    }
    const res=await modelCache.read('pi-catalog:'+fingerprint,()=>readPi(forceRefresh).then(value=>({models:value.models})),{
      fallbackEmpty:{models:[] as Awaited<ReturnType<typeof readPiRpcCatalog>>['models']},
      budgetMs,
      ttlMs:0,
      force:forceRefresh,
    });
    // Follow-up polls after a timed-out refresh must not revive the old snapshot.
    return {models:res.status==='fresh'?res.value.models:[],pending:res.status!=='fresh'};
  };
  const stamp=(model:string)=>model.startsWith('opencode::')?opencodeConfigStamp():model.startsWith('deepseek::')?deepseekConfigStamp():model.startsWith('pi::')?currentPiStamp():'';
  const cached=(model:string)=>{const entry=capabilities.get(model);return entry&&Date.now()-entry.at<300000&&entry.stamp===stamp(model)?entry.model:undefined;};
  app.get('/api/models/capabilities',async(request,reply)=>{
    const query=z.object({model:z.string().min(1).max(512),refresh:z.enum(['0','1']).optional()}).parse(request.query);
    const agent=modelAgent(query.model),viaPublic=isPublicProxyRequest(request.headers);
    if(viaPublic&&!publicAgentAllowed(agent))return reply.code(403).send({error:'此助手的公网访问已关闭'});
    const nativeAgent=['opencode','pi','commandcode','hermes'].includes(agent);
    // Pi's native read (readPi) never launches pi-acp, so probing PATH for it
    // would only tax cold and refresh reads without feeding anything.
    const executable=nativeAgent&&agent!=='pi'?await findAgentExecutable(agent as 'opencode'|'pi'|'commandcode'|'deepseek'|'hermes'):undefined;
    // Refresh the native model cache before fingerprinting. Otherwise a stale
    // cache refresh during the probe changes the stamp for the same config and
    // rejects an otherwise valid reasoning catalog.
    const openCodeV2=agent==='opencode'&&await opencodeDialect(executable!.command)==='v2';
    if(agent==='opencode'&&(!openCodeV2||query.refresh==='1'))await refreshOpencodeModels(executable!.command,process.cwd(),undefined,query.refresh==='1');
    const directory=agent==='codex'?await readPickerModelCatalog(codex):await agents.pickerCatalog(agent==='pi'&&query.refresh==='1',viaPublic,agent==='pi'?{piOnly:true}:undefined);
    const entry=directory.models.find(model=>model.model===query.model);
    if(!entry)return reply.code(409).send({error:'所选模型目录尚未就绪或模型已不可用，请刷新后重试'});
    // The host read the same native registry. Old hosts cannot attest to
    // the configuration used for that specific source, so keep the worker.
    if(agent==='pi'&&query.refresh!=='1'&&'piSourceStamp' in directory&&canUseHostPi(directory.piSourceStamp))return {models:[entry]};
    // V2 already supplied the complete variants in the host's read-only directory.
    if(!nativeAgent||(openCodeV2&&query.refresh!=='1'))return {models:[entry]};
    if(query.refresh!=='1'){const model=cached(query.model);if(model)return {models:[model]};}
    const fingerprint=stamp(query.model),key=query.model+'\0'+fingerprint+'\0'+viaPublic;
    let read=reads.get(key);
    if(!read){
      read=(async()=>{
        // A separate, prompt-free native session probes this selected model only.
        // Bulk catalog deadlines must not leave later models with another model's defaults.
        // Pi returns every model's capability in one prompt-free native read.
        // Use only piCatalog for Pi so a directory refresh also updates the selector.
        const catalog=agent==='pi'?await readPi(query.refresh==='1'):await readHarnessCatalog(agent as 'opencode'|'commandcode'|'deepseek'|'hermes',executable!.command,process.cwd(),undefined,false,[],query.model.slice(agent.length+2));
        const actual:PickerModel|undefined=catalog.models.find(model=>model.model===query.model);
        if(!actual)throw Error('原生助手没有返回所选模型的思考强度');
        if(fingerprint!==stamp(query.model))throw Error('模型配置在读取期间发生变化，请重新读取');
        const model={...entry,supportedReasoningEfforts:actual.supportedReasoningEfforts,defaultReasoningEffort:actual.defaultReasoningEffort,...(actual.contextWindow?{contextWindow:actual.contextWindow}:{})};
        if(agent==='pi')return model;
        capabilities.delete(query.model);capabilities.set(query.model,{at:Date.now(),stamp:fingerprint,model});
        if(capabilities.size>256)capabilities.delete(capabilities.keys().next().value!);
        return model;
      })().finally(()=>reads.delete(key));reads.set(key,read);
    }
    return {models:[await read]};
  });
  app.post('/api/harnesses/agy-desktop/start',async(request,reply)=>{
    if(deps.agyEnabled?.()===false)return reply.code(403).send({error:'Antigravity 已停用'});
    if(isPublicProxyRequest(request.headers)&&!publicAgentAllowed('antigravity'))
      return reply.code(403).send({error:'此助手的公网访问已关闭'});
    try{
      await ensureAgyDesktopHost();
      return {ready:true};
    }catch(error){
      return reply.code(503).send({error:(error as Error).message});
    }
  });
  app.get('/api/models',async request=>{
    const query=request.query as Record<string,string>;
    const refresh=query.refresh==='1';
    if(query.agents!=='all')return readPickerModelCatalog(codex,refresh);
    const viaPublic=isPublicProxyRequest(request.headers);
    // Older clients keep the complete-directory response; current pickers request
    // bounded reads and follow pending sources without blocking the connection.
    const partial=query.partial==='1';
    const started=performance.now();
    const [primary,external]=await Promise.all([
      partial?readPartialPickerCatalog(codex,refresh).catch(()=>({models:[],pending:true})):timed('codex',refresh,()=>readPickerModelCatalog(codex,refresh)).then(value=>({...value,pending:false})).catch(()=>({models:[],pending:false})),
      (partial?agents.pickerCatalog(refresh,viaPublic,{budgetMs:200}):fullDirectory(refresh,viaPublic))
        .catch(()=>({models:[],pending:[],backends:[]})),
    ]);
    const hasPi=external.models.some(model=>model.model.startsWith('pi::'));
    const hostPi=hasPi&&!refresh&&'piSourceStamp' in external&&canUseHostPi(external.piSourceStamp);
    const piResult=!hasPi||hostPi?{models:[],pending:false}
      :partial?await readPiWithinBudget(Math.max(1,piBudgetMs-(performance.now()-started)),refresh)
      :await timed('pi-direct',refresh,()=>readPi(refresh)).then(({models})=>({models,pending:false})).catch(()=>({models:[],pending:refresh}));
    const pendingSet=new Set([...(primary.pending?['codex']:[]),...external.pending,...(piResult.pending?['pi']:[])]);
    const desktopOnline=Boolean(agyDesktopHost());
    const enabled=deps.agyEnabled?.()!==false;
    const desktopAllowed=enabled&&(!viaPublic||publicAgentAllowed('antigravity'));
    const installed=desktopOnline||agyDesktopInstalled();
    const desktopAvailable=desktopOnline&&desktopAllowed&&external.models.some(model=>model.model.startsWith('antigravity::desktop/'));
    const desktopBackend={agent:'agy-desktop',name:'Antigravity',installed,available:desktopAvailable,canStart:desktopAllowed&&installed&&!desktopOnline,
      supportsImages:true,supportsPlanMode:false,supportsGoal:false,supportsCompact:false,
      reason:desktopAvailable?'':!enabled?'Antigravity 已停用':!desktopAllowed?'此助手的公网访问已关闭':!installed?'电脑未安装 Antigravity':!desktopOnline?'Antigravity 未启动':'模型目录尚未就绪'};
    const backends=[...external.backends.map(backend=>backend.agent==='antigravity'?{...backend,name:'Antigravity Cli'}:backend),desktopBackend];
    const piByModel=new Map(piResult.models.map(model=>[model.model,model]));
    const models=[...primary.models,...external.models].map(original=>{
      // Only enrich an entry with capability metadata proved for that exact model ID.
      const capability=original.model.startsWith('pi::')?piByModel.get(original.model):cached(original.model);
      const model=capability?{...original,supportedReasoningEfforts:capability.supportedReasoningEfforts,defaultReasoningEffort:capability.defaultReasoningEffort,...(capability.contextWindow?{contextWindow:capability.contextWindow}:{})}:original;
      const agent=modelAgent(model.model),harness=model.model.startsWith('antigravity::desktop/')?'agy-desktop':model.harness??agent;
      const backend=backends.find(entry=>entry.agent===harness);
      if(viaPublic&&!publicAgentAllowed(agent))return {...model,harness,available:false,unavailableReason:'此助手的公网访问已关闭'};
      return {...model,harness,...(backend?{available:backend.available,unavailableReason:backend.reason}:{})};
    });
    if(pendingSet.has('antigravity'))pendingSet.add('agy-desktop');
    const pending=[...pendingSet];
    return {models,backends,pending,source:'local-agents'};
  });
}
