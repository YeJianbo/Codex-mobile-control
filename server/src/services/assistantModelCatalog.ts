import {agentNames,modelAgent,type Agent} from './agentProtocol.js';
import type {PickerModel} from './modelCatalog.js';
import {catalogReadBudget} from './catalogReadBudget.js';
import {piPoolSlotWaitMs,piPoolStatus,type PiPoolStatus} from './piRpc.js';
import {concurrencyForModel,policyOnlyConcurrencyStatus,registeredConcurrencyStatus,type ConcurrencyStatus,type ModelConcurrencyInfo} from './concurrencyScheduler.js';

type Backend={agent:string;name:string;installed:boolean;available:boolean;reason:string;[key:string]:unknown};
export type OfficialAcpCatalog={models:PickerModel[];available:boolean;reason:string;supportsPlan?:boolean;supportsResume?:boolean};
type OfficialCatalog=OfficialAcpCatalog;
type DispatchPreview={models:PickerModel[];backends:Backend[];isCurrent:()=>boolean};
export const agyAcpModelPrefix='antigravity::acp/';
export function isAgyAcpModel(model:string|undefined):boolean{return Boolean(model?.startsWith(agyAcpModelPrefix));}
export function agyCatalogModelId(model:string):string{return isAgyAcpModel(model)?`antigravity::${model.slice(agyAcpModelPrefix.length)}`:model;}
type Loaders={
  codex:(refresh:boolean)=>Promise<PickerModel[]>;
  external:(refresh:boolean)=>Promise<{models:PickerModel[];backends:Backend[]}>;
  preview?:()=>Promise<{models:PickerModel[];backends:Backend[];pending?:readonly string[]}>;
  dispatchPreview?:(agent:'pi'|'zcode')=>Promise<DispatchPreview|undefined>;
  claude:(refresh:boolean)=>Promise<OfficialCatalog>;
  antigravity:(refresh:boolean)=>Promise<OfficialCatalog>;
};
const transports:Record<Agent,'app-server'|'acp'>={codex:'app-server',zcode:'app-server',grok:'acp',deepseek:'acp',hermes:'acp',opencode:'acp',claude:'acp',antigravity:'acp',pi:'acp',commandcode:'acp',acp:'acp'};
// Delegation runs directly by default; capability metadata tells callers which
// adapters can additionally enforce an explicit read-only or file scope.
// `usage` is an adapter-class guarantee that the harness reports token usage
// for a task; custom ACP servers decide their own reporting, so it stays false
// there instead of promising numbers the adapter cannot guarantee.
export type AssistantDispatchScope='native-readonly'|'tool-gate'|'full-only';
/**
 * Runtime pool capacity for a harness. Pi runs on a fixed-size RPC pool, so
 * its snapshot is real counts sampled now; other harnesses have no fixed
 * pool cap in this gateway, so `limited` is false and counts stay null
 * instead of inventing an active number the catalog never sampled.
 */
export type AssistantPoolCapacity={
  harness:string;limited:boolean;max:number|null;busy:number|null;starting:number|null;
  idle:number|null;queued:number|null;active:number|null;maxWaitMs:number|null;
  sampledAt:string;reason:string;
  /** Per-session holders without pool keys (keys embed local cwd paths). */
  entries?:Array<Omit<PiPoolStatus['entries'][number],'key'>>;
};
export type AssistantDispatch={available:boolean;reason:string;scope?:AssistantDispatchScope;roleDelivery?:'task-context';usage?:boolean;
  /** Policy narrowing fields this scope actually enforces (readOnly/writablePaths/approval). */allowedFields?:string[];
  /** Pi slot-wait budget in ms; null where no slot queue exists. */maxWaitMs?:number|null;pool?:AssistantPoolCapacity;
  /** Gateway concurrency-pool limits/counts for this model (Batch D). */concurrency?:ModelConcurrencyInfo};
/** Narrowing fields honored per scope; full-only honors none and refuses them up front. */
export function allowedFieldsForScope(scope:AssistantDispatchScope|string|undefined):string[]{
  switch(scope){
    case 'native-readonly':return ['readOnly','approval'];
    case 'full-only':return [];
    case 'tool-gate':default:return ['readOnly','writablePaths','approval'];
  }
}
type PiSnapshot=PiPoolStatus|{max:number;busy:number|null;maxWaitMs:number;sampledAt:string};
export function piPoolCapacity(snapshot:PiSnapshot):AssistantPoolCapacity{
  if(!('entries' in snapshot))return {
    harness:'pi',limited:true,max:snapshot.max,busy:snapshot.busy,active:snapshot.busy,
    starting:null,idle:null,queued:null,maxWaitMs:snapshot.maxWaitMs,sampledAt:snapshot.sampledAt,
    reason:'Pi 子执行器的会话容量与运行数；网关排队数见 concurrency',
  };
  return {
    harness:'pi',limited:true,max:snapshot.max,busy:snapshot.busy,starting:snapshot.starting,
    idle:snapshot.idle,queued:snapshot.queued,active:snapshot.busy+snapshot.starting,
    maxWaitMs:snapshot.maxWaitMs,sampledAt:snapshot.sampledAt,
    reason:'Pi 固定 RPC 连接池；busy/starting/idle/queued 为采样时刻实时计数',
    entries:snapshot.entries.map(({key:_key,...entry})=>entry),
  };
}
export function unlimitedPoolCapacity(agent:string,sampledAt=new Date().toISOString()):AssistantPoolCapacity{
  return {
    harness:agent,limited:false,max:null,busy:null,starting:null,idle:null,queued:null,active:null,
    maxWaitMs:null,sampledAt,reason:'该 Harness 无固定连接池上限；目录不采样其活跃数，不提供估算值',
  };
}
const dispatchAbility:Record<Agent,AssistantDispatch>={
  codex:{available:true,reason:'',scope:'native-readonly',usage:true},
  zcode:{available:true,reason:'',scope:'tool-gate',usage:true},
  claude:{available:true,reason:'',usage:true},
  antigravity:{available:true,reason:'',scope:'full-only',usage:true},
  grok:{available:true,reason:'',usage:true},
  deepseek:{available:true,reason:'',usage:true},
  hermes:{available:true,reason:'',usage:true},
  opencode:{available:true,reason:'',usage:true},
  // Pi supports scoped writes through its local workspace extension.
  pi:{available:true,reason:'',scope:'tool-gate',usage:false},
  commandcode:{available:true,reason:'',scope:'full-only',usage:true},
  acp:{available:true,reason:'',scope:'full-only',usage:false},
};
export function assistantDispatch(agent:Agent,piSnapshot?:PiSnapshot,concurrencyStatus?:ConcurrencyStatus,model?:string):AssistantDispatch{
  const base:AssistantDispatch={scope:'tool-gate',roleDelivery:'task-context',...dispatchAbility[agent]};
  const scope=base.scope??'tool-gate';
  return {
    ...base,scope,allowedFields:agent==='pi'?['readOnly','writablePaths']:allowedFieldsForScope(scope),
    maxWaitMs:agent==='pi'?piPoolSlotWaitMs():null,
    pool:agent==='pi'?piPoolCapacity(piSnapshot??piPoolStatus()):unlimitedPoolCapacity(agent),
    ...(concurrencyStatus&&model?{concurrency:concurrencyForModel(concurrencyStatus,model)}:{}),
  };
}

type WorkflowModelEntry=PickerModel&{harness?:Agent;executor?:string;transport?:'app-server'|'acp';available?:boolean;unavailableReason?:string;dispatch?:AssistantDispatch;supportsPlan?:boolean};

/** Build the WorkflowStudio-only directory: preserve the existing catalog and
 *  append AGY ACP models under an explicit `antigravity::acp/` dispatch id. */
export function withWorkflowAgyAcp<T extends {models:unknown[];concurrency?:ConcurrencyStatus}>(catalog:T,official:OfficialAcpCatalog){
  const base=catalog.models as PickerModel[];
  const acpModels:WorkflowModelEntry[]=official.available?official.models.map(model=>{
    const id=isAgyAcpModel(model.model)?model.model:agyAcpModelPrefix+model.model.replace(/^antigravity::/,'');
    return {...model,model:id,
      displayName:model.displayName.endsWith(' · ACP')?model.displayName:`${model.displayName} · ACP`,
      harness:'antigravity',executor:'gateway',transport:'acp',providerId:'antigravity-acp',providerName:'Antigravity ACP',
      available:true,unavailableReason:'',dispatch:assistantDispatch('antigravity',undefined,catalog.concurrency,id),supportsPlan:official.supportsPlan===true};
  }):[];
  return {...catalog,models:[...base,...acpModels],
    agyAcp:{available:official.available,reason:official.reason,supportsPlan:official.supportsPlan===true,supportsResume:official.supportsResume===true}};
}

class CatalogSource<T>{
  value?:T;
  error='';
  private settledAt?:number;
  pending?:Promise<void>;
  constructor(private load:(refresh:boolean)=>Promise<T>,private ttl:number,private now:()=>number){}
  get fresh(){return this.settledAt!==undefined&&this.now()-this.settledAt<this.ttl;}
  start(refresh:boolean){
    if(this.pending||!refresh&&this.fresh)return;
    this.pending=Promise.resolve().then(()=>this.load(refresh)).then(value=>{
      this.value=value;this.error='';
    },error=>{
      this.error=String(error instanceof Error?error.message:error).slice(0,240);
    }).finally(()=>{this.settledAt=this.now();this.pending=undefined;});
  }
}

/** Discovery sources publish independently; reading the picker never waits for a slow ACP. */
export class AssistantModelCatalog{
  private native:CatalogSource<PickerModel[]>;
  private external:CatalogSource<{models:PickerModel[];backends:Backend[]}>;
  private claude:CatalogSource<OfficialCatalog>;
  private antigravity:CatalogSource<OfficialCatalog>;
  private sources:Record<string,CatalogSource<unknown>>;
  private budgetMs:number;
  private preview?:Loaders['preview'];
  private dispatchPreview?:Loaders['dispatchPreview'];
  private readonly scopedRows=new WeakMap<Promise<void>,DispatchPreview>();
  private previewRead?:Promise<void>;
  private pickerRead?:ReturnType<NonNullable<Loaders['preview']>>;
  private piPoolProvider:()=>PiSnapshot;
  private concurrencyProvider?:()=>ConcurrencyStatus;
  constructor(loaders:Loaders,options:{budgetMs?:number;ttlMs?:number;now?:()=>number;piPoolStatus?:()=>PiSnapshot;concurrencyStatus?:()=>ConcurrencyStatus}={}){
    this.piPoolProvider=options.piPoolStatus??piPoolStatus;
    this.concurrencyProvider=options.concurrencyStatus;
    const now=options.now??Date.now;
    this.budgetMs=options.budgetMs??250;
    this.preview=loaders.preview;
    const scoped=loaders.dispatchPreview;
    if(scoped){
      const reads:Partial<Record<'pi'|'zcode',Promise<DispatchPreview|undefined>>>={};
      this.dispatchPreview=agent=>reads[agent]??=scoped(agent).finally(()=>{delete reads[agent];});
    }
    this.native=new CatalogSource(loaders.codex,options.ttlMs??5000,now);
    this.external=new CatalogSource(loaders.external,options.ttlMs??60000,now);
    this.claude=new CatalogSource(loaders.claude,options.ttlMs??60000,now);
    this.antigravity=new CatalogSource(loaders.antigravity,options.ttlMs??60000,now);
    this.sources={codex:this.native,external:this.external,claude:this.claude,antigravity:this.antigravity};
  }
  // The host settles one harness at a time. Share each sample across
  // concurrent lookups, but test readiness against each caller's own ids.
  private async readyPreview(full:Promise<void>,ids?:string[]){
    if(!this.preview)return;
    if(this.dispatchPreview&&ids?.length&&ids.every(id=>modelAgent(id)==='zcode')){
      const scoped=await this.dispatchPreview('zcode');
      if(scoped&&this.external.pending===full){
        this.scopedRows.set(full,scoped);
        return scoped;
      }
    }
    for(const delay of [0,500,1200]){
      if(delay)await catalogReadBudget(full,delay);
      if(this.external.pending!==full)return;
      const value=await (this.pickerRead??=this.preview().finally(()=>{this.pickerRead=undefined;}));
      if(this.external.pending!==full)return;
      const available=(agent:string)=>value.backends.some(row=>row.agent===agent&&row.available);
      if(ids){
        const missing=ids.filter(id=>!value.models.some(row=>row.model===id)||
          !id.startsWith('antigravity::desktop/')&&!available(modelAgent(id)));
        if(!missing.length)return value;
        if(!missing.some(id=>value.pending?.includes(modelAgent(id))))return;
      }else{
        if(available('pi')&&value.models.some(row=>modelAgent(row.model)==='pi'))return value;
        if(!value.pending?.includes('pi'))return;
      }
    }
  }
  // A model missing from an early picker snapshot may still be loading.
  // Join only the required sources. If a pending read has since completed,
  // use that answer instead of starting a second round of CLI discovery.
  async resolveSelection(waitFor:string[],reload:string[],models?:string[]){
    const pending:Promise<void>[]=[];
    const initial=!!models&&!waitFor.length&&!reload.length;
    const deadline=performance.now()+(initial?5000:10000);
    // An exact lookup does not need to start the other hosts and ACPs.
    const target=models?.length?modelAgent(models[0]):undefined;
    if(this.dispatchPreview&&(target==='pi'||target==='zcode')&&models?.every(id=>modelAgent(id)===target)&&
      !reload.length&&waitFor.every(key=>key==='external')&&!this.external.pending&&!this.external.fresh&&!this.external.error){
      let settled=false,scoped:DispatchPreview|undefined;
      const read=this.dispatchPreview(target).then(value=>{scoped=value;}).finally(()=>{settled=true;});
      await catalogReadBudget(read,Math.max(0,deadline-performance.now()));
      if(!settled){
        const snapshot=await this.snapshot(new Set(models),{models:[],backends:[]});
        if(!snapshot.pendingSources.includes('external'))snapshot.pendingSources.push('external');
        return {...snapshot,loading:true};
      }
      if(scoped?.isCurrent()){
        if(target==='zcode'&&this.external.pending)this.scopedRows.set(this.external.pending,scoped);
        return this.snapshot(new Set(models),scoped);
      }
    }
    const required=new Set<string>(models?.map(id=>{
      const agent=modelAgent(id);
      return agent==='codex'||agent==='claude'?agent:'external';
    }));
    const externalIds=models?.filter(id=>!['codex','claude'].includes(modelAgent(id)));
    let preview:Awaited<ReturnType<AssistantModelCatalog['readyPreview']>>;
    for(const [key,source] of Object.entries(this.sources)){
      if(initial){
        if(!required.has(key))continue;
        source.start(false);
        if(source.value!==undefined)continue;
      }else if(reload.includes(key))source.start(true);
      else if(waitFor.includes(key)||required.has(key)&&source.value===undefined){
        if(source.value===undefined)source.start(false);
      }else continue;
      const full=source.pending;
      if(!full)continue;
      if(key==='external'&&externalIds?.length&&this.preview&&!reload.includes(key)){
        // A picker can already contain the requested rows while unrelated
        // ACPs are starting. Never replace the shared catalog with this slice.
        const ready=this.readyPreview(full,externalIds).then(value=>{
          if(value&&source.pending===full)preview=value;
          else if(!initial)return full;
        }).catch(()=>full);
        pending.push(Promise.race([full,ready]));
      }else pending.push(full);
    }
    if(pending.length)await catalogReadBudget(Promise.all(pending),Math.max(0,deadline-performance.now()));
    return this.snapshot(models&&new Set(models),this.external.pending?preview:undefined);
  }
  /** One slow host must not prevent dispatch through the other. */
  async dispatchCatalogFor(agent:'pi'|'zcode'){
    if(!this.dispatchPreview)return;
    let preview:DispatchPreview|undefined;
    await catalogReadBudget(this.dispatchPreview(agent).then(value=>{preview=value;}),1500);
    if(!preview?.isCurrent())return;
    const backend=preview.backends.find(row=>row.agent===agent);
    const available=backend?.available===true;
    let concurrency:ConcurrencyStatus;
    try{concurrency=this.concurrencyProvider?.()??await registeredConcurrencyStatus()??policyOnlyConcurrencyStatus();}catch{concurrency=policyOnlyConcurrencyStatus();}
    return {
      models:preview.models.filter(model=>modelAgent(model.model)===agent).map(model=>({
        ...model,harness:agent,executor:'gateway',transport:transports[agent],
        available,unavailableReason:available?'':backend?.reason||'',
        dispatch:assistantDispatch(agent,undefined,concurrency,model.model),
      })),
      backends:preview.backends,
    };
  }
  async read(refresh=false,dispatch=false){
    const deadline=performance.now()+(dispatch?5000:this.budgetMs);
    this.native.start(refresh);
    // On first dispatch the local model file normally takes just a few ms.
    // Let it clear the disk queue before cold ACP processes compete for IO.
    // A stalled Codex RPC must still leave the other sources time to respond.
    if(dispatch&&!this.native.value&&this.native.pending&&!this.external.value&&!this.external.pending){
      await catalogReadBudget(this.native.pending,80);
    }
    for(const source of [this.external,this.claude,this.antigravity])source.start(refresh);
    // MCP validates the requested model against this response. A ready Codex
    // picker does not imply the external harness directory is ready yet.
    const sources=Object.values(this.sources);
    const waitFor=dispatch?[this.native,this.external].filter(source=>source.value===undefined&&source.pending)
      :sources.some(source=>source.value!==undefined)?[]:sources;
    if(waitFor.length){
      // The host publishes picker rows per harness before its slowest ACP
      // completes. Share that snapshot with subsequent dispatch validation;
      // the full load remains pending and owns the TTL.
      const full=this.external.pending;
      if(dispatch&&full&&!this.external.value&&this.preview&&!this.previewRead){
        this.previewRead=this.readyPreview(full).then(value=>{
          if(value&&this.external.pending===full)this.external.value=value;
        }).catch(()=>{}).finally(()=>{this.previewRead=undefined;});
      }
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        await Promise.race([
          Promise.all(waitFor.map(source=>source===this.external&&this.previewRead
            ?Promise.race([full,this.previewRead.then(()=>this.external.value?undefined:full)])
            :source.pending)),
          new Promise<void>(resolve=>{timer=setTimeout(resolve,Math.max(0,deadline-performance.now()));}),
        ]);
      }finally{if(timer)clearTimeout(timer);}
    }
    return this.snapshot();
  }
  private async snapshot(selected?:Set<string>,external?:typeof this.external.value){
    // One gateway concurrency sample per snapshot (Batch D), shared by every
    // model row like the Pi sample above so limits and counts agree.
    let concurrency:ConcurrencyStatus;
    try{concurrency=this.concurrencyProvider?.()??await registeredConcurrencyStatus()??policyOnlyConcurrencyStatus();}catch{concurrency=policyOnlyConcurrencyStatus();}
    external??=this.external.value;
    // Overlay only this discovery's ready ZCode rows. A later full result
    // owns the cache and TTL, even if it has no ZCode models.
    const scoped=this.external.pending&&this.scopedRows.get(this.external.pending);
    if(scoped&&scoped!==external&&scoped.isCurrent()){
      external={models:[...(external?.models??[]).filter(row=>modelAgent(row.model)!=='zcode'),...scoped.models],
        backends:[...(external?.backends??[]).filter(row=>row.agent!=='zcode'),...scoped.backends]};
    }
    const pendingSources=Object.entries(this.sources).filter(([,source])=>source.pending).map(([name])=>name);
    // One Pi sample per snapshot, shared by every Pi row so the published
    // counts and sampledAt agree within a single catalog response.
    let piSnapshot:PiSnapshot;
    try{piSnapshot=this.piPoolProvider();}catch{
      piSnapshot={max:0,busy:0,starting:0,idle:0,queued:0,queueMax:0,maxWaitMs:piPoolSlotWaitMs(),minProgressSlots:0,sampledAt:new Date().toISOString(),entries:[]};
    }
    const backends=(external?.backends??[]).map(backend=>({...backend,transport:transports[backend.agent as Agent],...(this.external.error?{available:false,reason:this.external.error}:{})}));
    for(const [agent,source] of [['claude',this.claude],['antigravity',this.antigravity]] as const){
      const official=source.value;
      const previous=backends.find(row=>row.agent===agent);
      const available=!source.error&&official?.available===true;
      const backend={...previous,agent,name:previous?.name??agentNames[agent],transport:transports[agent],installed:official?.available||previous?.installed||false,
        available,reason:available?'':source.error||official?.reason||(source.pending?'正在读取 ACP 模型目录':'尚未读取 ACP 模型目录')};
      if(previous)Object.assign(previous,backend);else backends.push(backend);
    }
    const models=[
      ...(this.native.value??[]),
      ...(external?.models??[]).filter(model=>!['claude','antigravity'].includes(modelAgent(model.model))),
      ...(this.claude.value?.models??[]),...(this.antigravity.value?.models??[]),
    ].filter(model=>!selected||selected.has(model.model)).map(model=>{
      const harness=modelAgent(model.model),backend=backends.find(row=>row.agent===harness);
      return {...model,harness,executor:'gateway',transport:transports[harness],available:harness==='codex'?!this.native.error:backend?.available===true,unavailableReason:harness==='codex'?this.native.error:backend?.reason||'',dispatch:assistantDispatch(harness,piSnapshot,concurrency,model.model)};
    });
    const defaultModel=['gpt-6.1-sol','gpt-6-sol'].find(id=>models.some(model=>model.model===id&&model.available))||models.find(model=>model.harness==='codex'&&model.available&&/sol/i.test(model.model))?.model||null;
    // Preserve native AGY discovery for the explicit delegation endpoint. The
    // ordinary assistant catalog keeps its existing official ACP semantics.
    const nativeAgyModels=(external?.models??[]).flatMap(model=>{
      if(selected&&!selected.has(model.model)||modelAgent(model.model)!=='antigravity'||model.model.startsWith('antigravity::acp/'))return [];
      const desktop=model.model.startsWith('antigravity::desktop/'),agent=desktop?'agy-desktop':'antigravity';
      const available=!this.external.error&&(desktop||external?.backends.some(backend=>backend.agent==='antigravity'&&backend.available)===true);
      return [{...model,harness:agent,available,unavailableReason:available?'':this.external.error||(desktop?'Antigravity 模型目录尚未就绪':'Antigravity Cli 当前不可用'),dispatch:assistantDispatch('antigravity',piSnapshot,concurrency,model.model)}];
    });
    const pools:Record<string,AssistantPoolCapacity>={pi:piPoolCapacity(piSnapshot)};
    for(const backend of backends){
      const agent=backend.agent as Agent;
      Object.assign(backend,{pool:agent==='pi'?pools.pi:unlimitedPoolCapacity(agent),maxWaitMs:agent==='pi'?piSnapshot.maxWaitMs:null});
      if(!(agent in pools))pools[agent]=unlimitedPoolCapacity(agent);
    }
    return {models,backends,defaultModel,nativeAgyModels,loading:pendingSources.length>0,pendingSources,pools,piPool:piPoolCapacity(piSnapshot),concurrency};
  }
}
