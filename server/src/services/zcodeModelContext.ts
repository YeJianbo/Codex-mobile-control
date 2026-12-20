import fs from 'node:fs';
import path from 'node:path';
import {appHome} from './paths.js';
import {zcodeHome} from './zcodeAccount.js';
import {zcodeNativeChangeKey,zcodeNativeSessions} from './zcodeNativeSessions.js';
import {probeZcodeRuntime} from './zcodeRuntime.js';
import {readZcodeSessionTokensAsync,type ZcodeDiskTokens} from './zcodeUsage.js';

type ModelRef={providerId:string;modelId:string};
const positive=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>0;
const matches=(pattern:string,value:string,ignoreCase=false)=>new RegExp(`^(?:${pattern})$`,ignoreCase?'i':undefined).test(value);

/** Follow native rule order; a provider's explicit override also applies to its window. */
export function resolveZcodeModelWindow(builtin:any,personal:any,ref:ModelRef):number|null{
  if(!builtin?.config)return null;
  const providers=builtin?.config?.providerConfigRules?.providerRules||[];
  const localProviders=personal?.config?.providerConfigRules?.providerRules||[];
  const matching=[...providers,...localProviders].filter((rule:any)=>rule.providerId===ref.providerId);
  if(!matching.length)return null;
  const templateId=matching.map((rule:any)=>rule.templateId).filter(Boolean).at(-1);
  const template=builtin.config.providerConfigRules.templateRules?.find((rule:any)=>rule.templateId===templateId);
  const api=Object.assign({},template?.config?.api,...matching.map((rule:any)=>rule.config?.api));
  const baseUrl=typeof api.baseUrl==='string'?api.baseUrl.replace(/\/+$/,''):undefined;
  let window:number|null=null;
  const apply=(rule:any,manual=false)=>{
    if(manual)window=null;
    if(rule.config?.properties===null)window=null;
    const value=rule.config?.properties?.contextWindow;
    if(value!==undefined)window=positive(value)?value:null;
  };
  const rules=builtin.config.modelConfigRules||{};
  for(const rule of rules.modelRules||[])if(matches(rule.modelMatch,ref.modelId,true))apply(rule);
  for(const rule of rules.modelApiRules||[])if(matches(rule.modelMatch,ref.modelId,true)&&(!rule.apiTypeMatch||api.type&&matches(rule.apiTypeMatch,api.type)))apply(rule);
  for(const rule of rules.providerSiteRules||[])if(matches(rule.modelMatch,ref.modelId,true)&&baseUrl&&matches(rule.baseUrlMatch,baseUrl)&&(!rule.apiTypeMatch||api.type&&matches(rule.apiTypeMatch,api.type)))apply(rule);
  for(const rule of rules.templateModelRules||[])if(rule.templateId===templateId&&rule.modelId===ref.modelId)apply(rule);
  const local=personal?.config?.modelConfigRules||{};
  for(const rule of [...(rules.builtinProviderModelRules||[]),...(local.providerModelRules||[])])if(rule.providerId===ref.providerId&&rule.modelId===ref.modelId)apply(rule);
  for(const rule of local.manualProviderModelRules||[])if(rule.providerId===ref.providerId&&rule.modelId===ref.modelId)apply(rule,true);
  return window;
}

const files=new Map<string,{checked:number;stamp:string;value:any}>();
const pendingConfig=new Map<string,Promise<any>>();
function config(file:string):Promise<any>{
  const cached=files.get(file),now=Date.now();
  if(cached&&now-cached.checked<1000)return Promise.resolve(cached.value);
  const existing=pendingConfig.get(file);
  if(existing)return existing;
  const flight=(async()=>{
    try{
      const stat=await fs.promises.stat(file),stamp=`${stat.mtimeMs}:${stat.size}`;
      const value=cached?.stamp===stamp?cached.value:JSON.parse(await fs.promises.readFile(file,'utf8'));
      files.set(file,{checked:now,stamp,value});return value;
    }catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
      files.set(file,{checked:now,stamp:'missing',value:null});return null;
    }
  })();
  pendingConfig.set(file,flight);
  const clear=()=>{if(pendingConfig.get(file)===flight)pendingConfig.delete(file);};
  flight.then(clear,clear);
  return flight;
}

/** Old shared runtimes retain a 200K projection after the installed catalog grows. */
export async function currentZcodeContextWindow(model:string|undefined):Promise<number|null>{
  if(!model?.startsWith('zcode::'))return null;
  const raw=model.slice('zcode::'.length),slash=raw.indexOf('/');
  if(slash<1)return null;
  const ref={providerId:decodeURIComponent(raw.slice(0,slash)),modelId:decodeURIComponent(raw.slice(slash+1))};
  const bridge=await config(process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG||path.join(appHome(),'zcode-bridge','config.json'));
  const builtinFile=process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE||bridge?.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  if(!builtinFile)return null;
  const personalFile=process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE||bridge?.env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE||path.join(zcodeHome(),'v2','provider_config.json');
  const builtin=await config(builtinFile),personal=await config(personalFile);
  return resolveZcodeModelWindow(builtin,personal,ref);
}

type DiskUsage=ZcodeDiskTokens|null;
const snapshots=new Map<string,{key:string;tokens:ZcodeDiskTokens}>();

// Badges may share an in-flight read. A new result event needs a fresh
// snapshot once the preceding batch has already been sent to SQLite.
const pendingDiskReads=new Map<string,Promise<DiskUsage>>();
function readZcodeDiskUsage(sessionId:string):Promise<DiskUsage>{
  const existing=pendingDiskReads.get(sessionId);
  if(existing)return existing;
  const pending=readZcodeSessionTokensAsync(sessionId).finally(()=>pendingDiskReads.delete(sessionId));
  pendingDiskReads.set(sessionId,pending);
  return pending;
}

// The usage badge must not start an executor to inspect a historical thread.
// Cache only the durable counters. The live projection and the model window
// can change independently of the native database.
export async function zcodeTokenSnapshot(sessionId:string,cwd:string|undefined,previous?:Record<string,number|null>){
  const key=await zcodeNativeChangeKey();
  const cached=snapshots.get(sessionId);
  const read=key&&cached?.key===key?cached.tokens:readZcodeDiskUsage(sessionId);
  const [disk,live]=await Promise.all([read,cwd?probeZcodeRuntime(cwd,
    request=>request('session/read',{sessionId,contentProfile:'index'}),sessionId).catch(()=>null):null]);
  if(!disk)return null;
  if(key&&cached?.tokens!==disk&&key===(await zcodeNativeChangeKey())){
    if(snapshots.size>=128)snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(sessionId,{key,tokens:disk});
  }
  const projection=live?.projection;
  const tokens={...previous,...disk,contextWindow:disk.contextWindow??previous?.contextWindow??null};
  return projection&&projection.contextWindow>0&&projection.contextUsed>=0
    ?{...tokens,context:projection.contextUsed,contextWindow:projection.contextWindow,contextState:'reported'}:tokens;
}

/** Resolve one thread's current catalog window; callers may start this lookup alongside independent reads. */
export async function zcodeContextWindowForThread(id:string,model?:string):Promise<number|null>{
  const native=(await zcodeNativeSessions.list()).find(row=>row.thread.id===id);
  return await currentZcodeContextWindow(native?.model||model);
}

/** Apply at the shared API boundary, including responses from an old busy executor. */
export async function withCurrentZcodeContext<T extends {contextWindow?:number|null}>(id:string,tokens:T|null|undefined,model?:string){
  if(!tokens)return tokens;
  const window=await zcodeContextWindowForThread(id,model);
  return window?{...tokens,contextWindow:window}:tokens;
}
