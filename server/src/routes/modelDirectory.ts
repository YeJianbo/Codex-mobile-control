import type {FastifyInstance} from 'fastify';
import type {CodexAppServerClient} from '../codex/appServerClient.js';
import type {AgentSessionPort} from '../services/agentSessions.js';
import {modelAgent,publicAgentAllowed} from '../services/agentProtocol.js';
import {readPartialPickerCatalog,readPickerModelCatalog} from '../services/modelCatalog.js';
import {findAgentExecutable} from '../services/agentExecutable.js';
import {readHarnessCatalog} from '../services/harnessAcp.js';
import {opencodeConfigStamp,refreshOpencodeModels} from '../services/opencodeConfig.js';
import {deepseekConfigStamp} from '../services/deepseekDesktopConfig.js';
import {readPiRpcCatalog} from '../services/piRpcAdapter.js';
import {piConfigStamp} from '../services/piProviderStore.js';
import type {PickerModel} from '../services/modelCatalog.js';
import {agyDesktopHost} from '../services/agyDesktopSend.js';
import {z} from 'zod';
import {BoundedSourceCache} from '../services/sourceSnapshotCache.js';

export type ModelDirectoryDeps={
  readPiCatalog?:typeof readPiRpcCatalog;
  piStamp?:typeof piConfigStamp;
  budgetMs?:number;
};

export function registerModelDirectory(
  app:FastifyInstance,
  codex:CodexAppServerClient,
  agents:AgentSessionPort,
  publicProxySecret:string|undefined,
  deps:ModelDirectoryDeps={},
){
  const capabilities=new Map<string,{at:number;stamp:string;model:PickerModel}>(),reads=new Map<string,Promise<PickerModel>>();
  const modelCache=new BoundedSourceCache<{models:Awaited<ReturnType<typeof readPiRpcCatalog>>['models']}>();
  const piBudgetMs=deps.budgetMs??(Number(process.env.CODEX_MOBILE_CONTROL_MODEL_BUDGET_MS)>0?Number(process.env.CODEX_MOBILE_CONTROL_MODEL_BUDGET_MS):400);
  let piRead:Promise<Awaited<ReturnType<typeof readPiRpcCatalog>>>|undefined;
  let piCatalog:{stamp:string;value:Awaited<ReturnType<typeof readPiRpcCatalog>>}|undefined;
  const currentPiStamp=()=>deps.piStamp?deps.piStamp():piConfigStamp();
  const loadPiCatalog=()=>deps.readPiCatalog?deps.readPiCatalog():readPiRpcCatalog();
  const readPi=async()=>{
    const fingerprint=currentPiStamp();
    if(piCatalog?.stamp===fingerprint)return piCatalog.value;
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
    const res=await modelCache.read('pi-catalog:'+fingerprint,()=>readPi().then(value=>({models:value.models})),{
      fallbackEmpty:{models:[] as Awaited<ReturnType<typeof readPiRpcCatalog>>['models']},
      budgetMs,
      ttlMs:forceRefresh?0:30000,
      force:forceRefresh,
    });
    const stampedModels=piCatalog?.stamp===fingerprint?piCatalog.value.models:(res.status==='fresh'?res.value.models:[]);
    return {
      models:stampedModels,
      pending:res.status==='refreshing'||(res.status!=='fresh'&&!stampedModels.length),
    };
  };
  const stamp=(model:string)=>model.startsWith('opencode::')?opencodeConfigStamp():model.startsWith('deepseek::')?deepseekConfigStamp():model.startsWith('pi::')?currentPiStamp():'';
  const cached=(model:string)=>{const entry=capabilities.get(model);return entry&&(model.startsWith('pi::')||Date.now()-entry.at<300000)&&entry.stamp===stamp(model)?entry.model:undefined;};
  app.get('/api/models/capabilities',async(request,reply)=>{
    const query=z.object({model:z.string().min(1).max(512),refresh:z.enum(['0','1']).optional()}).parse(request.query);
    const agent=modelAgent(query.model),viaPublic=publicProxySecret!=null&&request.headers['x-public-proxy-secret']===publicProxySecret;
    if(viaPublic&&!publicAgentAllowed(agent))return reply.code(403).send({error:'此助手的公网访问已关闭'});
    const nativeAgent=['opencode','pi','commandcode','hermes'].includes(agent);
    const executable=nativeAgent?await findAgentExecutable(agent as 'opencode'|'pi'|'commandcode'|'deepseek'|'hermes'):undefined;
    // Refresh the native model cache before fingerprinting. Otherwise a stale
    // cache refresh during the probe changes the stamp for the same config and
    // rejects an otherwise valid reasoning catalog.
    if(agent==='opencode')await refreshOpencodeModels(executable!.command,process.cwd());
    const directory=agent==='codex'?(await readPickerModelCatalog(codex)).models:(await agents.pickerCatalog(false,viaPublic)).models;
    const entry=directory.find(model=>model.model===query.model);
    if(!entry)return reply.code(409).send({error:'所选模型目录尚未就绪或模型已不可用，请刷新后重试'});
    if(!nativeAgent)return {models:[entry]};
    if(query.refresh!=='1'){const model=cached(query.model);if(model)return {models:[model]};}
    const fingerprint=stamp(query.model),key=query.model+'\0'+fingerprint;
    let read=reads.get(key);
    if(!read){
      read=(async()=>{
        // A separate, prompt-free native session probes this selected model only.
        // Bulk catalog deadlines must not leave later models with another model's defaults.
        // Pi returns every model's capability in one prompt-free native read.
        // Share it across pickers and seed all Pi entries, rather than spawning
        // another process whenever the user selects the next model.
        const catalog=agent==='pi'?await readPi():await readHarnessCatalog(agent as 'opencode'|'commandcode'|'deepseek'|'hermes',executable!.command,process.cwd(),undefined,false,[],query.model.slice(agent.length+2));
        const actual:PickerModel|undefined=catalog.models.find(model=>model.model===query.model);
        if(!actual)throw Error('原生助手没有返回所选模型的思考强度');
        if(fingerprint!==stamp(query.model))throw Error('模型配置在读取期间发生变化，请重新读取');
        if(agent==='pi')for(const candidate of catalog.models){
          const original=directory.find(model=>model.model===candidate.model);
          if(original)capabilities.set(candidate.model,{at:Date.now(),stamp:fingerprint,model:{...original,supportedReasoningEfforts:candidate.supportedReasoningEfforts,defaultReasoningEffort:candidate.defaultReasoningEffort}});
        }
        const model={...entry,supportedReasoningEfforts:actual.supportedReasoningEfforts,defaultReasoningEffort:actual.defaultReasoningEffort};
        capabilities.delete(query.model);capabilities.set(query.model,{at:Date.now(),stamp:fingerprint,model});
        if(capabilities.size>256)capabilities.delete(capabilities.keys().next().value!);
        return model;
      })().finally(()=>reads.delete(key));reads.set(key,read);
    }
    return {models:[await read]};
  });
  app.get('/api/models',async request=>{
    const query=request.query as Record<string,string>;
    const refresh=query.refresh==='1';
    if(query.agents!=='all')return readPickerModelCatalog(codex,refresh);
    const viaPublic=publicProxySecret!=null&&request.headers['x-public-proxy-secret']===publicProxySecret;
    // Older clients keep the complete-directory response; current pickers request
    // bounded reads and follow pending sources without blocking the connection.
    const partial=query.partial==='1';
    const [primary,external]=await Promise.all([
      partial?readPartialPickerCatalog(codex,refresh).catch(()=>({models:[],pending:true})):readPickerModelCatalog(codex,refresh).then(value=>({...value,pending:false})).catch(()=>({models:[],pending:false})),
      partial?agents.pickerCatalog(refresh,viaPublic).catch(()=>({models:[],pending:[],backends:[]})):agents.models(refresh).then(async models=>{
        const picker=await agents.pickerCatalog(false,viaPublic);
        return {...picker,models:[...new Map([...models,...picker.models].map(model=>[model.model,model])).values()]};
      }).catch(()=>({models:[],pending:[],backends:[]})),
    ]);
    const hasPi=external.models.some(model=>model.model.startsWith('pi::'));
    const piResult=hasPi
      ?(partial?await readPiWithinBudget(piBudgetMs,refresh):{models:(await readPi().catch(()=>({models:[] as PickerModel[]}))).models,pending:false})
      :{models:[] as PickerModel[],pending:false};
    const pendingSet=new Set([...(primary.pending?['codex']:[]),...external.pending,...(piResult.pending?['pi']:[])]);
    const desktopOnline=Boolean(agyDesktopHost());
    const desktopAllowed=!viaPublic||publicAgentAllowed('antigravity');
    const desktopAvailable=desktopOnline&&desktopAllowed&&external.models.some(model=>model.model.startsWith('antigravity::desktop/'));
    const desktopBackend={agent:'agy-desktop',name:'Antigravity',installed:desktopOnline,available:desktopAvailable,
      supportsImages:true,supportsPlanMode:false,supportsGoal:false,supportsCompact:false,
      reason:desktopAvailable?'':!desktopAllowed?'此助手的公网访问已关闭':!desktopOnline?'请打开 Antigravity':'模型目录尚未就绪'};
    const backends=[...external.backends.map(backend=>backend.agent==='antigravity'?{...backend,name:'Antigravity Cli'}:backend),desktopBackend];
    const piByModel=new Map(piResult.models.map(model=>[model.model,model]));
    const models=[...primary.models,...external.models].map(original=>{
      // Only enrich an entry with capability metadata proved for that exact model ID.
      const capability=original.model.startsWith('pi::')?piByModel.get(original.model):cached(original.model);
      const model=capability?{...original,supportedReasoningEfforts:capability.supportedReasoningEfforts,defaultReasoningEffort:capability.defaultReasoningEffort}:original;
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
