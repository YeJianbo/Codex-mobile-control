import {execa} from 'execa';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,writeFileSync,rmSync,readFileSync,existsSync} from 'node:fs';
import os from 'node:os';
import {acpFileChanges,editedFilePaths} from './agentFileChanges.js';
import {agentChildEnvironment} from './agentChildEnv.js';
import {agentNames} from './agentProtocol.js';
import {appHome} from './paths.js';
import type {PickerModel} from './modelCatalog.js';
import {deepseekDesktopProviderPatch,deepseekDesktopReasoningModels,deepseekDesktopConfiguredModels,deepseekDesktopProviderIds,canonicalDeepseekModel} from './deepseekDesktopConfig.js';
import {opencodeAcpEnvironment,opencodeDialect,refreshOpencodeModels} from './opencodeConfig.js';
import {createOpencodePolicy,type OpencodePolicy} from './opencodePolicy.js';
import {piEcnuEnvironment} from './piEcnu.js';

type Harness='deepseek'|'hermes'|'opencode'|'pi'|'commandcode'|'acp';
const scripts=fileURLToPath(new URL('../../scripts/',import.meta.url));
const subagentMcpHost=fileURLToPath(new URL('../../dist/services/'+(process.platform==='win32'?'cmc-mcp-stdio.exe':'cmc-mcp-stdio'),import.meta.url));
const peerOnlyMcpScript=path.join(scripts,'cross-harness-peer-mcp.mjs');
export type AcpMcpServer={name:string;command:string;args:string[];env:{name:string;value:string}[]};
// Initiating-side MCP access is opt-in: server.json `crossHarnessMcp:true` or
// CODEX_MOBILE_CONTROL_SUBAGENT_MCP=1. Default off leaves existing sessions untouched.
// Read fresh on every session creation (the raw file is read; loadServerConfig
// drops unknown keys): an explicit enable or revoke takes effect on the next
// session, never up to a cache window later. The env override applies
// immediately and wins over the file; a missing or unreadable file is off.
export function subagentMcpEnabled():boolean{
  if(process.env.CODEX_MOBILE_CONTROL_SUBAGENT_MCP==='1')return true;
  try{return JSON.parse(readFileSync(path.join(appHome(),'server.json'),'utf8'))?.crossHarnessMcp===true;}catch{return false;}
}
// Shared by harnessAcp/claudeAcp/grokAcp session/new|load. Without a trusted
// parent thread identity the gateway MCP server refuses dispatch anyway, so no
// session id means no injection.
export function subagentMcpServers(parentThreadId?:string,explicitTask=false,peerProof?:string):AcpMcpServer[]{
  if(!parentThreadId||!explicitTask&&!subagentMcpEnabled())return [];
  return [{name:'codex-mobile-control-subagents',command:subagentMcpHost,args:[process.execPath,'--gateway'],env:[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:parentThreadId},...(peerProof?[{name:'CODEX_MOBILE_CONTROL_PEER_PROOF',value:peerProof}]:[])]}];
}
/**
 * Peer-only MCP for a Gemini-delegated ZCode child. It carries only the
 * sibling messaging surface, so the delegated session cannot regain the
 * ordinary control tools its scoped policy removed. The child id is the only
 * identity injected, by the host; the script is never a fallback for the
 * general server, and a missing script fails closed instead of widening access.
 */
export function peerOnlyMcpServers(childId?:string,script=peerOnlyMcpScript,peerProof?:string):AcpMcpServer[]{
  if(!childId||!existsSync(script))return [];
  return [{name:'codex-mobile-control-peer',command:process.execPath,args:[script],env:[{name:'CODEX_MOBILE_CONTROL_PARENT_THREAD_ID',value:childId},...(peerProof?[{name:'CODEX_MOBILE_CONTROL_PEER_PROOF',value:peerProof}]:[])]}];
}
function launchSettings(agent:Harness,permission?:string,catalog=false,customArgs:string[]=[]){
  if(agent==='acp')return {args:customArgs,env:{}};
  if(agent==='pi')return {args:[],env:{}};
  if(agent==='commandcode')return {args:['acp','--no-auto-update'],env:{PATH:[path.dirname(process.execPath),process.env.PATH].filter(Boolean).join(path.delimiter)}};
  if(agent==='opencode')return {args:['acp'],env:opencodeAcpEnvironment()};
  if(agent==='hermes')return {args:['acp'],env:{CMC_HERMES_ACP_EXTENSION:'1',PYTHONPATH:[path.join(scripts,'hermes-mobile-acp'),process.env.PYTHONPATH].filter(Boolean).join(path.delimiter)}};
  const preset=permission==='full'?'danger-full-access':'workspace-write';
  const providerPatch=deepseekDesktopProviderPatch();
  const patchDirectory=permission||providerPatch.length||catalog?mkdtempSync(path.join(os.tmpdir(),'cmc-dsh-policy-')):undefined;
  const patch=patchDirectory&&path.join(patchDirectory,'policy.yml');
  if(patch){
    const entries=[...providerPatch,...(catalog?[{id:'session-persistence-jsonl',config:{root:path.join(patchDirectory!,'sessions')}},{id:'session-query-sqlite',config:{path:':memory:'}}]:[]),...(permission?[{insert:[{id:'cmc-mobile-permission',name:path.join(scripts,'deepseek-mobile-policy.mjs')}]}]:[])];
    writeFileSync(patch,JSON.stringify(entries),{mode:0o600});
  }
  return {args:['--profile','acp',...(patch?['--patch',patch]:[])],env:{DSH_PERMISSION_MODE:preset,CMC_DSH_PERMISSION_PRESET:preset},patchDirectory};
}
const initialize={protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},clientInfo:{name:'codex-mobile-control',version:'0.6.0'}};

// The harness owns its filesystem and tools; advertise no client services we cannot supply.
class AcpConnection {
  child:any;
  private reader!:ReturnType<typeof createInterface>;
  private ready:Promise<void>;
  private opencodePolicy?:OpencodePolicy;
  private sequence=0;
  private patchDirectory?:string;
  private pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:NodeJS.Timeout}>();
  stderr='';
  private permissionAdapterReady=false;
  onRequest:(message:any)=>void=message=>this.send({id:message.id,error:{code:-32601,message:'Client method not supported'}});
  onPolicyRequest:(params:any)=>Promise<boolean>=async()=>false;
  onUpdate:(params:any)=>void=()=>{};
  readonly commandsBySession=new Map<string,string[]>();
  private commandWaiters=new Map<string,()=>void>();
  async commands(sessionId:string){
    if(!this.commandsBySession.has(sessionId))await new Promise<void>(resolve=>{
      const done=()=>{clearTimeout(timer);this.commandWaiters.delete(sessionId);resolve();};
      const timer=setTimeout(done,1500);this.commandWaiters.set(sessionId,done);
    });
    return this.commandsBySession.get(sessionId)||[];
  }
  constructor(readonly agent:Harness,command:string,cwd:string,launch:typeof execa,private terminate:typeof execa=execa,permission?:string,catalog=false,customArgs:string[]=[],parentThreadId?:string){
    const settings=launchSettings(agent,permission,catalog,customArgs);
    if(agent==='pi')settings.env={...settings.env,PATH:[path.dirname(command),process.env.PATH].filter(Boolean).join(path.delimiter)};
    if(parentThreadId)settings.env={...settings.env,CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:parentThreadId};
    this.patchDirectory='patchDirectory' in settings?settings.patchDirectory:undefined;
    const start=(env:Record<string,string>)=>{
      this.child=launch(command,settings.args,{cwd,env:agentChildEnvironment(this.agent,env),windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
      this.child.stderr?.on('data',(chunk:Buffer)=>{this.stderr=(this.stderr+chunk.toString()).slice(-6000);if(this.stderr.includes('CMC_DSH_PERMISSION_ADAPTER_READY'))this.permissionAdapterReady=true;});
      this.reader=createInterface({input:this.child.stdout});
      this.reader.on('line',line=>{
        let message:any;try{message=JSON.parse(line);}catch{return;}
        if(message.id!==undefined&&!message.method){
          const waiter=this.pending.get(message.id);if(!waiter)return;
          this.pending.delete(message.id);clearTimeout(waiter.timer);
          if(message.error){
            const detail=[message.error.message,typeof message.error.data==='string'?message.error.data:message.error.data?.message||message.error.data?.details].filter(Boolean).join('：')||'ACP 请求失败';
            waiter.reject(Error(this.agent==='commandcode'&&/not authenticated|auth_required/i.test(detail)?'Command Code 尚未登录，请在电脑运行 command-code login 后刷新模型目录':detail));
          }
          else waiter.resolve(message.result);return;
        }
        if(message.id!==undefined&&message.method)this.onRequest(message);
        else if(message.method==='session/update'){
          if(message.params?.update?.sessionUpdate==='available_commands_update'){
            this.commandsBySession.set(message.params.sessionId,(message.params.update.availableCommands||[]).filter((entry:any)=>typeof entry.name==='string').map((entry:any)=>entry.name));
            this.commandWaiters.get(message.params.sessionId)?.();
          }
          this.onUpdate(message.params);
        }
      });
      void Promise.resolve(this.child).then(result=>this.exited(`进程已退出（${result.exitCode}）`),error=>this.exited(error.message));
    };
    if(agent==='opencode'&&permission)this.ready=createOpencodePolicy(params=>this.onPolicyRequest(params),command).then(policy=>{this.opencodePolicy=policy;start({...settings.env,...policy.env});});
    else if(agent==='pi')this.ready=piEcnuEnvironment().then(env=>{start({...settings.env,...env});});
    else{start(settings.env);this.ready=Promise.resolve();}
  }
  private exited(reason:string){for(const waiter of this.pending.values()){clearTimeout(waiter.timer);waiter.reject(Error(`${agentNames[this.agent]} ${reason}${this.stderr?'：'+this.stderr:''}`));}this.pending.clear();}
  send(message:any){if(this.child?.stdin?.writable)this.child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');}
  assertPermissionAdapter(){
    if(this.agent==='deepseek'&&!this.permissionAdapterReady)throw Error('DeepSeek 权限适配器未加载，已停止发送任务，请更新电脑网关');
    if(this.agent==='opencode'&&!this.opencodePolicy?.ready)throw Error('OpenCode 权限插件未加载，已停止发送任务，请更新电脑网关');
  }
  // Prompt-only dispatch: register the JSON-RPC pending entry before touching
  // stdin so an immediate synchronous reply can be matched, and report whether
  // the write actually happened. Must be called after `ready` has resolved.
  attempt(method:string,params:any,timeout=0):{request:Promise<any>;write:'written'|'uncertain'|'not_started';error?:unknown}{
    const id=++this.sequence;
    let resolve!:(value:any)=>void,reject!:(error:Error)=>void;
    const request=new Promise<any>((res,rej)=>{resolve=res;reject=rej;});
    const timer=timeout?setTimeout(()=>{this.pending.delete(id);reject(Error(`${agentNames[this.agent]} ${method} 超时${this.stderr?'：'+this.stderr:''}`));},timeout):undefined;
    this.pending.set(id,{resolve,reject,timer});
    let payload:string;
    try{payload=JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n';}
    catch(error){this.pending.delete(id);clearTimeout(timer);const failure=Error(`${agentNames[this.agent]} 无法序列化 ${method} 消息`);reject(failure);return {request,write:'not_started',error};}
    const stdin=this.child?.stdin;
    if(!stdin?.writable){this.pending.delete(id);clearTimeout(timer);const failure=Error(`${agentNames[this.agent]} 标准输入不可写，任务未发送${this.stderr?'：'+this.stderr:''}`);reject(failure);return {request,write:'not_started',error:failure};}
    try{stdin.write(payload);}catch(error){this.pending.delete(id);clearTimeout(timer);const failure=Error(`${agentNames[this.agent]} 写入任务失败：${(error as Error)?.message||error}`);reject(failure);return {request,write:'uncertain',error};}
    return {request,write:'written'};
  }
  async request(method:string,params:any,timeout=30000):Promise<any>{
    await this.ready;
    return new Promise((resolve,reject)=>{const id=++this.sequence;const timer=timeout?setTimeout(()=>{this.pending.delete(id);reject(Error(`${agentNames[this.agent]} ${method} 超时${this.stderr?'：'+this.stderr:''}`));},timeout):undefined;this.pending.set(id,{resolve,reject,timer});this.send({id,method,params});});
  }
  async cancelPolicy(){await this.ready.catch(()=>{});await this.opencodePolicy?.close();}
  async close(){
    await this.cancelPolicy();
    if(!this.child)return;
    this.child.stdin?.end();
    let timer:NodeJS.Timeout|undefined;
    const exited=await Promise.race([Promise.resolve(this.child).then(()=>true,()=>true),new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),1500);})]).finally(()=>clearTimeout(timer));
    if(!exited){
      if(process.platform==='win32'&&this.child.pid){
        const result=await this.terminate('taskkill.exe',['/PID',String(this.child.pid),'/T','/F'],{windowsHide:true,reject:false});
        if(result.exitCode!==0){
          let raceTimer:NodeJS.Timeout|undefined;
          const alreadyExited=await Promise.race([Promise.resolve(this.child).then(()=>true,()=>true),new Promise<boolean>(resolve=>{raceTimer=setTimeout(()=>resolve(false),1000);})]).finally(()=>clearTimeout(raceTimer));
          if(!alreadyExited){this.reader.close();throw Error(`${agentNames[this.agent]} 进程收尾失败（taskkill ${result.exitCode}）`);}
        }
      }else this.child.kill();
    }
    await Promise.resolve(this.child).catch(()=>{});this.reader.close();
    if(this.patchDirectory)rmSync(this.patchDirectory,{recursive:true,force:true});
  }
}

function selectOptions(options:any[]):any[]{return options.flatMap(option=>Array.isArray(option.options)?selectOptions(option.options):[option]);}
function deepseekProviderId(entry:any):string{
  try{const tuple=JSON.parse(String(entry?.value??''));if(Array.isArray(tuple)&&tuple.length===2&&typeof tuple[0]==='string')return tuple[0];}catch{}
  return '';
}
function deepseekModelEntries(options:any[]):any[]{
  return options.flatMap(option=>{
    if(!Array.isArray(option?.options)){const providerId=deepseekProviderId(option);return [{...option,providerId,providerName:providerId,shortName:option.name||option.value}];}
    const providerId=String(option.group||option.name||'');
    return deepseekModelEntries(option.options).map(entry=>({...entry,providerId:entry.providerId||providerId,providerName:String(option.name||option.group||providerId),shortName:entry.name||entry.value}));
  });
}
function modelOptions(options:any[],providerName?:string):any[]{return options.flatMap(option=>Array.isArray(option.options)?modelOptions(option.options,option.name||providerName):[{...option,...(providerName?{providerName}:{})}]);}
function opencodeModelLabels(entry:any){
  const id=String(entry.value),separator=id.indexOf('/'),providerId=separator>0?id.slice(0,separator):undefined;
  const name=String(entry.name||id),nameSeparator=name.indexOf('/');
  const providerName=entry.providerName||(nameSeparator>0?name.slice(0,nameSeparator):providerId);
  const shortName=entry.providerName?(name.startsWith(entry.providerName+'/')?name.slice(entry.providerName.length+1):name):nameSeparator>0?name.slice(nameSeparator+1):name;
  return {...(providerId?{providerId}:{}),...(providerName?{providerName}:{}),shortName};
}
function compareOpencodeModels(a:PickerModel,b:PickerModel){return (a.providerId||'').localeCompare(b.providerId||'')||(a.model==='opencode::default'?-1:b.model==='opencode::default'?1:0)||(a.shortName||a.displayName).localeCompare(b.shortName||b.displayName);}
// Pi's ACP session advertises a built-in catalog, but only the providers listed in
// ~/.pi/agent/models.json have credentials behind them. Probing an unconfigured
// provider would spend the disposable catalog session's budget on models that
// cannot run, so the effort sweep stays inside the configured set.
function piConfiguredProviders():Set<string>{
  try{
    const file=path.join(process.env.PI_CODING_AGENT_DIR||path.join(os.homedir(),'.pi','agent'),'models.json');
    const providers=JSON.parse(readFileSync(file,'utf8'))?.providers;
    return new Set(Object.keys(providers||{}));
  }catch{return new Set(['ecnu']);}
}
function piModelConfigured(value:string,providers=piConfiguredProviders()){
  const separator=value.indexOf('/');
  if(separator<=0)return false;
  return providers.has(value.slice(0,separator));
}
function pickerLabels(agent:Harness,entry:any):Pick<PickerModel,'providerId'|'providerName'|'shortName'>{
  if(agent==='opencode')return opencodeModelLabels(entry);
  if(agent==='deepseek'){const providerId=entry?.providerId||deepseekProviderId(entry);return {...(providerId?{providerId}:{}),...(entry?.providerName?{providerName:String(entry.providerName)}:{}),...(entry?.shortName?{shortName:String(entry.shortName)}:{})};}
  return {};
}
function deepseekMissingProviders(state:any):string[]{
  const model=configOption(state,'model');
  const present=new Set(selectOptions(model?.options||[]).map(deepseekProviderId).filter(Boolean));
  return deepseekDesktopProviderIds().filter(provider=>!present.has(provider));
}
function configOption(state:any,category:string,id=category):any{return (state?.configOptions||[]).find((option:any)=>option.category===category||option.id===id);}
function sessionModes(state:any):string[]{
  const option=configOption(state,'mode');
  return option?selectOptions(option.options||[]).map(entry=>entry.value).filter(value=>typeof value==='string')
    :(state?.modes?.availableModes||[]).map((entry:any)=>entry.id).filter((value:any)=>typeof value==='string');
}

async function readReasoningCatalog(connection:AcpConnection,state:any,sessionId:string,agent:Harness='opencode'){
  const model=configOption(state,'model');
  if(!model||typeof model.currentValue!=='string')return state;
  const originalEffort=configOption(state,'thought_level','reasoning_effort')?.currentValue;
  const metadata:any[]=[];
  const capture=(id:string,value:any)=>{
    const option=configOption(value,'thought_level','reasoning_effort');
    const efforts=selectOptions(option?.options||[]).map(entry=>entry.value).filter(value=>typeof value==='string'&&value);
    metadata.push({modelId:id,efforts,...(typeof option?.currentValue==='string'&&efforts.includes(option.currentValue)?{defaultEffort:option.currentValue}:{})});
  };
  capture(model.currentValue,state);
  // Select only within this disposable catalog session. These are configuration
  // requests, never prompts; unknown models keep an empty effort list.
  const deadline=Date.now()+12000;
  let selected=false;
  try{
    for(const entry of selectOptions(model.options||[])){
      if(typeof entry.value!=='string'||entry.value===model.currentValue)continue;
      if(agent==='pi'&&!piModelConfigured(entry.value))continue;
      const remaining=deadline-Date.now();if(remaining<=0)break;
      try{
        selected=true;
        const changed=await connection.request('session/set_config_option',{sessionId,configId:model.id,value:entry.value},Math.min(remaining,3000));
        if(configOption(changed,'model')?.currentValue===entry.value)capture(entry.value,changed);
      }catch{/* Missing effort metadata must not invent a model capability. */}
    }
  }finally{
    if(selected){
      const restored=await connection.request('session/set_config_option',{sessionId,configId:model.id,value:model.currentValue},3000);
      if(configOption(restored,'model')?.currentValue!==model.currentValue)throw Error(`${agentNames[agent]} 目录探测后未能恢复原模型`);
      if(typeof originalEffort==='string'){
        const option=configOption(restored,'thought_level','reasoning_effort');
        if(!option)throw Error(`${agentNames[agent]} 目录探测后未能恢复原思考强度`);
        const restoredEffort=await connection.request('session/set_config_option',{sessionId,configId:option.id,value:originalEffort},3000);
        if(configOption(restoredEffort,'thought_level','reasoning_effort')?.currentValue!==originalEffort)throw Error(`${agentNames[agent]} 目录探测后未能恢复原思考强度`);
      }
    }
  }
  return {...state,_meta:{...state._meta,reasoningModels:metadata}};
}
function catalogFromSession(agent:Harness,state:any):PickerModel[]{
  const options=state?.configOptions||[],modelOption=options.find((o:any)=>o.category==='model'||o.id==='model');
  const reasoning=options.find((o:any)=>o.category==='thought_level'||o.id==='reasoning_effort');
  const current=agent==='deepseek'?canonicalDeepseekModel(modelOption?.currentValue||state?.models?.currentModelId||''):modelOption?.currentValue||state?.models?.currentModelId;
  const rawEntries:any[]=modelOption?(agent==='opencode'?modelOptions(modelOption.options||[]):agent==='deepseek'?deepseekModelEntries(modelOption.options||[]):selectOptions(modelOption.options||[])):(state?.models?.availableModels||[]).map((m:any)=>({value:m.modelId,name:m.name}));
  const configured=agent==='deepseek'?deepseekDesktopConfiguredModels():[];
  const configuredProviderNames=new Map(configured.map(model=>[model.providerId,model.providerName]));
  const entries:any[]=[];const emitted=new Set<string>();
  for(const entry of rawEntries){
    const raw=String(entry.value);
    const value=agent==='deepseek'?canonicalDeepseekModel(raw):entry.value;
    if(emitted.has(value))continue;
    // Prefer the route that already carries the canonical provider tuple. A
    // legacy deepseek-official ecnu-max must not overwrite the ecnu route.
    const chosen=agent==='deepseek'?rawEntries.find(candidate=>String(candidate.value)===value)??entry:entry;
    emitted.add(value);
    if(agent==='deepseek'&&String(chosen.value)!==value){
      let providerId=chosen.providerId;
      try{const tuple=JSON.parse(value);if(Array.isArray(tuple)&&typeof tuple[0]==='string')providerId=tuple[0];}catch{}
      entries.push({...chosen,value,...(providerId?{providerId,providerName:configuredProviderNames.get(providerId)||chosen.providerName||providerId}:{})});
    }else entries.push({...chosen,value});
  }
  const efforts=selectOptions(reasoning?.options||[]).filter(o=>typeof o.value==='string'&&o.value).map(o=>({reasoningEffort:o.value}));
  const label=(entry:any)=>agent==='hermes'?String(entry.name||entry.value).split(' · ').at(-1):entry.name||entry.value;
  const perModel=state?._meta?.reasoningModels||[];
  // DeepSeek's ACP advertises thought levels only for its current model. The
  // desktop's explicit declarations also describe the other configured routes.
  const declared=agent==='deepseek'?deepseekDesktopReasoningModels():new Map<string,{efforts:string[];defaultEffort?:string}>();
  const modelEfforts=(value:string)=>perModel.find((m:any)=>m.modelId===value)?.efforts?.map((level:string)=>({reasoningEffort:level}))||(value===current&&reasoning?efforts:declared.get(value)?.efforts.map(reasoningEffort=>({reasoningEffort})))||[];
  const models:PickerModel[]=entries.filter(e=>typeof e.value==='string'&&e.value).map(e=>{
    const defaultEffort=perModel.find((entry:any)=>entry.modelId===e.value)?.defaultEffort||(e.value===current?reasoning?.currentValue:undefined)||declared.get(e.value)?.defaultEffort;
    return {model:`${agent}::${e.value}`,displayName:`${agentNames[agent]} · ${label(e)}`,...pickerLabels(agent,e),supportedReasoningEfforts:modelEfforts(e.value),...(defaultEffort?{defaultReasoningEffort:defaultEffort}:{})};
  });
  const selected=entries.find(e=>e.value===current);
  const defaultEffort=reasoning?.currentValue||declared.get(current)?.defaultEffort;
  const defaultLabels=selected?pickerLabels(agent,selected):undefined;
  models.unshift({model:`${agent}::default`,displayName:`${agentNames[agent]} · ${selected?`${label(selected)}（默认）`:'默认模型'}`,...(defaultLabels?{...defaultLabels,...(defaultLabels.shortName?{shortName:defaultLabels.shortName+'（默认）'}:{})}:{}),supportedReasoningEfforts:modelEfforts(current),...(defaultEffort?{defaultReasoningEffort:defaultEffort}:{})});
  if(agent==='deepseek'){
    const presentProviders=new Set(entries.map(deepseekProviderId).filter(Boolean));
    for(const configuredModel of configured){
      if(presentProviders.has(configuredModel.providerId))continue;
      const id=`deepseek::${configuredModel.modelId}`;
      if(models.some(model=>model.model===id))continue;
      models.push({model:id,displayName:`${agentNames[agent]} · ${configuredModel.name}`,providerId:configuredModel.providerId,providerName:configuredModel.providerName,shortName:configuredModel.name,
        supportedReasoningEfforts:configuredModel.efforts.map(reasoningEffort=>({reasoningEffort})),...(configuredModel.defaultEffort?{defaultReasoningEffort:configuredModel.defaultEffort}:{}),
        ...(configuredModel.contextWindow?{contextWindow:configuredModel.contextWindow}:{}),...(configuredModel.maxOutputTokens?{maxOutputTokens:configuredModel.maxOutputTokens}:{}),...(configuredModel.inputModalities?{inputModalities:configuredModel.inputModalities}:{})});
    }
  }
  return agent==='opencode'?models.sort(compareOpencodeModels):models;
}

// V2 persists even disposable ACP sessions and every model switch. Use the
// same private, authenticated stdio server as the native standalone CLI.
async function openCodeDirectory(command:string,cwd:string,launch:typeof execa,expected?:string[]){
  const password=randomBytes(32).toString('base64url');
  const child=launch(command,['serve','--stdio','--hostname','127.0.0.1','--port','0'],{
    cwd,env:agentChildEnvironment('opencode',{...opencodeAcpEnvironment(),OPENCODE_PASSWORD:password}),
    extendEnv:false,windowsHide:true,reject:false,buffer:false,stdin:'pipe',stderr:'ignore',timeout:15000,
  });
  const lines=createInterface({input:child.stdout!});
  try{
    const first=await lines[Symbol.asyncIterator]().next();
    if(first.done)throw Error('OpenCode 未能启动模型目录服务');
    const url=new URL(JSON.parse(first.value).url);
    if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port)throw Error('OpenCode 模型目录地址无效');
    const headers={authorization:'Basic '+Buffer.from('opencode:'+password).toString('base64')};
    const signal=AbortSignal.timeout(12000);
    const get=async(path:string)=>{
      const response=await fetch(new URL('/api/'+path,url),{headers,signal,redirect:'error'});
      if(!response.ok)throw Error('OpenCode 模型目录读取失败：'+response.status);
      return (await response.json() as {data:any}).data;
    };
    // During plugin registration /model returns an empty or partial list.
    const id=(m:any)=>m.providerID+'/'+m.id;
    let entries:any[];
    for(let ms=100;;ms=Math.min(ms*2,500)){
      const plugins=await get('plugin');
      if(plugins.length){
        entries=(await get('model')).filter((m:any)=>m.enabled!==false);
        const ids=new Set(entries.map(id));
        if(ids.size&&expected?.every(key=>ids.has(key))!==false)break;
      }
      await delay(ms,undefined,{signal});
    }
    const [selected,providers,agents,commands]=await Promise.all(['model/default','provider','agent','command'].map(get));
    const names=new Map(providers.map((p:any)=>[p.id,p.name]));
    const options=entries.map(m=>({value:id(m),name:(names.get(m.providerID)??m.providerID)+' / '+m.name}));
    const reasoningModels=entries.map(m=>{
      const variants:string[]=m.variants.map((v:any)=>v.id);
      return {modelId:id(m),efforts:variants.length?[...new Set([...variants,'default'])]:[],
        defaultEffort:variants.length?'default':undefined};
    });
    const configOptions:any[]=[{id:'model',currentValue:id(selected),options}];
    if(selected.variants.length)configOptions.push({id:'effort',category:'thought_level',currentValue:'default'});
    const models=catalogFromSession('opencode',{configOptions,_meta:{reasoningModels}});
    return {models,supportsImages:true,supportsPlanMode:agents.some((a:any)=>a.id==='plan'&&!a.hidden),supportedCommands:commands.map((c:any)=>c.name) as string[]};
  }finally{
    lines.close();child.stdin?.end();child.kill();await child;
  }
}
const openCodeDirectories=new WeakMap<string[],ReturnType<typeof openCodeDirectory>>();

export async function readHarnessCatalog(agent:Harness,command:string,cwd:string,launch:typeof execa=execa,refresh=false,customArgs:string[]=[],targetModel?:string){
  if(agent==='opencode'){
    const expected=await refreshOpencodeModels(command,cwd,launch,refresh);
    if(await opencodeDialect(command)==='v2'){
      if(!expected)return openCodeDirectory(command,cwd,launch);
      let read=openCodeDirectories.get(expected);
      if(!read){
        read=openCodeDirectory(command,cwd,launch,expected);
        openCodeDirectories.set(expected,read);
        void read.catch(()=>openCodeDirectories.delete(expected));
      }
      return read;
    }
  }
  const connection=new AcpConnection(agent,command,cwd,launch,execa,undefined,true,customArgs);
  let session:string|undefined,canClose=false;
  try{
    const init=await connection.request('initialize',initialize,20000);
    canClose=init.agentCapabilities?.sessionCapabilities?.close!=null;
    // Standard ACP catalogs are session-scoped; this creates no prompt or model invocation.
    let state=await connection.request('session/new',{cwd,mcpServers:[]},20000);session=state.sessionId;
    if(agent==='deepseek'&&session){
      // pi-ai providers can finish registering after the first session is
      // created. Re-open only when a desktop-configured provider is absent;
      // an unchanged or provider-less configuration pays no delay.
      for(let attempt=0;attempt<2;attempt++){
        if(!deepseekMissingProviders(state).length)break;
        await new Promise(resolve=>setTimeout(resolve,attempt?1200:600));
        try{
          const retry=await connection.request('session/new',{cwd,mcpServers:[]},20000);
          if(!retry?.sessionId)break;
          if(canClose&&session)await connection.request('session/close',{sessionId:session},3000).catch(()=>{});
          state=retry;session=retry.sessionId;
        }catch{break;}
      }
    }
    if(targetModel&&targetModel!=='default'&&session){
      const model=configOption(state,'model');
      if(model){
        if(!selectOptions(model.options||[]).some(entry=>entry.value===targetModel))throw Error('所选模型已不在原生目录中，请刷新模型列表');
        state=await connection.request('session/set_config_option',{sessionId:session,configId:model.id,value:targetModel});
      }else{
        await connection.request('session/set_model',{sessionId:session,modelId:targetModel});
        state=await connection.request('session/load',{sessionId:session,cwd,mcpServers:[]});
      }
      if((configOption(state,'model')?.currentValue||state?.models?.currentModelId)!==targetModel)throw Error('原生助手未确认所选模型，未采用其他模型的思考强度');
    }
    if(!targetModel&&(agent==='opencode'||agent==='pi'||agent==='commandcode')&&session)state=await readReasoningCatalog(connection,state,session,agent);
    return {models:catalogFromSession(agent,state),supportsImages:init.agentCapabilities?.promptCapabilities?.image===true,supportsPlanMode:sessionModes(state).includes('plan'),supportedCommands:session?await connection.commands(session):[]};
  }finally{
    if((agent==='deepseek'||canClose)&&session)await connection.request('session/close',{sessionId:session},3000).catch(()=>{});
    await connection.close();
  }
}

export function harnessAcp(options:{agent:Harness;command:string;cwd:string;session?:string;model?:string;effort?:string;mode?:string;permission?:string;content:any[];approve:(params:any)=>Promise<boolean>;ask?:(params:any)=>Promise<Record<string,string>|null>;customArgs?:string[];parentThreadId?:string;subagentMcp?:boolean;controlCommand?:'compact'},launch:typeof execa=execa,terminate:typeof execa=execa){
  const connection=new AcpConnection(options.agent,options.command,options.cwd,launch,terminate,options.permission||'ask',false,options.customArgs,options.parentThreadId);
  const stdout=new PassThrough(),stderr=new PassThrough();
  let session=options.session,promptStarted=false,stopped=false,settled=false,contextWindow:number|undefined,contextUsed:number|undefined,actualModel:string|undefined;
  let dispatchPhase:'written'|'not_started'|'uncertain'='not_started',dispatchError:unknown;
  let resolveDispatch!:(value:{phase:'written'|'not_started'|'uncertain';error?:unknown;session?:string;actualModel?:string})=>void;
  const promptDispatch=new Promise<{phase:'written'|'not_started'|'uncertain';error?:unknown;session?:string;actualModel?:string}>(resolve=>{resolveDispatch=resolve;});
  // Dispatch status must be available as soon as the prompt write is attempted,
  // not when the whole turn settles; every path resolves exactly once.
  let dispatchResolved=false;
  const settleDispatch=()=>{
    if(dispatchResolved)return;dispatchResolved=true;
    resolveDispatch({phase:dispatchPhase,...(dispatchPhase!=='written'&&dispatchError?{error:dispatchError}:{}),...(session?{session}:{}),...(actualModel!==undefined?{actualModel}:{})});
  };
  const tools=new Map<string,any>(),completed=new Set<string>();let config:any[]=[];
  const permissionDecisions=new Map<string,Promise<boolean>>();
  const emit=(message:any)=>stdout.write(JSON.stringify(message)+'\n');
  const enrichPermission=(params:any)=>({...params,toolCall:{...tools.get(params?.toolCall?.toolCallId),...params?.toolCall}});
  const permissionKey=(params:any)=>`${params?.sessionId||session}\0${params?.toolCall?.toolCallId}`;
  const evaluatePermission=async(params:any)=>{
    const workspaceEdit=params.toolCall?.kind==='edit'&&params.toolCall?.locations?.length&&params.toolCall.locations.every((location:any)=>{if(typeof location.path!=='string')return false;const relative=path.relative(options.cwd,path.resolve(options.cwd,location.path));return relative&&!relative.startsWith('..')&&!path.isAbsolute(relative);});
    if(stopped)return false;
    if(options.permission==='full'||options.permission==='auto'&&workspaceEdit)return true;
    return options.approve(params).then(accepted=>!stopped&&accepted===true,()=>false);
  };
  const decidePermission=(params:any):Promise<boolean>=>{
    if(stopped)return Promise.resolve(false);
    if(options.agent!=='opencode'||typeof params?.toolCall?.toolCallId!=='string'||!params.toolCall.toolCallId)return evaluatePermission(params);
    const key=permissionKey(params);
    let decision=permissionDecisions.get(key);
    if(!decision){decision=Promise.resolve().then(()=>evaluatePermission(params)).catch(()=>false);permissionDecisions.set(key,decision);}
    return decision.then(accepted=>!stopped&&accepted);
  };
  connection.onPolicyRequest=data=>decidePermission(enrichPermission(data));
  connection.onRequest=message=>{
    if(message.method!=='session/request_permission'){connection.send({id:message.id,error:{code:-32601,message:'Client method not supported'}});return;}
    // pi-acp transports Pi extension select/confirm dialogs as permission requests
    // carrying a synthetic `pi-ui-` tool call. Those are user questions, not tool
    // approvals: full access must not answer them automatically, so route them to
    // the question channel and map the answer back onto the permission options.
    const uiCall=message.params?.toolCall;
    if(options.agent==='pi'&&typeof uiCall?.toolCallId==='string'&&uiCall.toolCallId.startsWith('pi-ui-')&&!stopped){
      const uiMethod=typeof uiCall.rawInput?.method==='string'?uiCall.rawInput.method:'ui';
      const title=typeof uiCall.title==='string'?uiCall.title:'Pi 提问';
      const choices:Array<{optionId:string;name:string}>=(Array.isArray(message.params.options)?message.params.options:[]).filter((entry:any)=>entry&&typeof entry.optionId==='string'&&typeof entry.name==='string');
      if(!choices.length){connection.send({id:message.id,result:{outcome:{outcome:'cancelled'}}});return;}
      const question=uiMethod==='confirm'?`${title}（请确认）`:`${title}（${uiMethod}）`;
      const answer=options.ask&&!stopped?options.ask({questions:[{question,header:'提问',options:choices.map(choice=>({label:choice.name,description:''}))}]}):Promise.resolve(null);
      void answer.then(answers=>{
        const picked=!stopped&&choices.find(choice=>choice.name===answers?.[question]);
        connection.send({id:message.id,result:{outcome:picked?{outcome:'selected',optionId:picked.optionId}:{outcome:'cancelled'}}});
      },()=>connection.send({id:message.id,result:{outcome:{outcome:'cancelled'}}}));
      return;
    }
    // Command Code transports clarifying choices over the permission method.
    // A full tool grant must never silently select an answer to a user question.
    const question=message.params?.toolCall?.rawInput?.question;
    if(options.agent==='commandcode'&&typeof question==='string'&&Array.isArray(message.params.options)){
      const choices=message.params.options;
      const answer=options.ask&&!stopped?options.ask({questions:[{question,header:'提问',options:choices.map((choice:any)=>({label:choice.name,description:''}))}]}):Promise.resolve(null);
      void answer.then(answers=>{
        const choice=!stopped&&choices.find((entry:any)=>entry.name===answers?.[question]);
        connection.send({id:message.id,result:{outcome:choice?{outcome:'selected',optionId:choice.optionId}:{outcome:'cancelled'}}});
      },()=>connection.send({id:message.id,result:{outcome:{outcome:'cancelled'}}}));
      return;
    }
    const params=enrichPermission(message.params);
    const respond=(accepted:boolean)=>{const choices=message.params.options||[],choice=choices.find((o:any)=>o.kind===(accepted?'allow_once':'reject_once'))||choices.find((o:any)=>String(o.kind).startsWith(accepted?'allow':'reject'));connection.send({id:message.id,result:{outcome:choice?{outcome:'selected',optionId:choice.optionId}:{outcome:'cancelled'}}});};
    void decidePermission(params).then(respond,()=>respond(false));
  };
  // pi-acp 0.0.34 announces Pi auto-retry/auto-compaction as bare English chat
  // chunks (handlePiEvent auto_* cases carry no structured field). Turn them into
  // the states the gateway already renders — a retry status event and a compaction
  // tool card — instead of leaking adapter prose into the reply timeline.
  let piCompactionSeq=0,piOpenCompaction:string|undefined;
  const piNotice=(text:string)=>{
    if(options.agent!=='pi')return false;
    const retry=/^Retrying(?: \(attempt (\d+)\/(\d+), waiting (\d+)s\)\.\.\.)?$/.exec(text);
    if(retry){
      const [attempt,max,delay]=[retry[1],retry[2],retry[3]].map(Number);
      const detail=Number.isFinite(attempt)&&Number.isFinite(max)?`（第 ${attempt}/${max} 次${Number.isFinite(delay)&&delay>0?`，等待 ${delay} 秒`:''}）`:'';
      emit({type:'system',subtype:'api_retry',...(Number.isFinite(attempt)?{attempt}:{}),message:detail?`模型请求失败，正在自动重试${detail}`:text});
      return true;
    }
    if(text==='Retry finished, resuming.')return true;
    if(text==='Context nearing limit, running automatic compaction...'){
      piOpenCompaction=`pi-auto-compaction-${++piCompactionSeq}`;
      emit({type:'assistant',message:{content:[{type:'tool_use',id:piOpenCompaction,name:'上下文压缩',input:{}}]}});
      return true;
    }
    if(text==='Automatic compaction finished; context was summarized to continue the session.'){
      if(piOpenCompaction)emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:piOpenCompaction,content:'上下文已压缩，已用摘要继续会话',is_error:false}]}});
      piOpenCompaction=undefined;
      return true;
    }
    return false;
  };
  connection.onUpdate=params=>{
    if(params?.sessionId===session&&params?.update?.sessionUpdate==='config_option_update')config=params.update.configOptions||[];
    if(params?.sessionId===session&&params?.update?.sessionUpdate==='session_info_update'&&typeof params.update.title==='string'&&!params?._meta?.isReplay&&!params.update?._meta?.isReplay)emit({type:'system',session_title:params.update.title});
    if(!promptStarted||params?.sessionId!==session||params?._meta?.isReplay||params?.update?._meta?.isReplay)return;
    const update=params?.update;if(!update)return;
    if(update.sessionUpdate==='plan')emit({type:'plan',entries:update.entries});
    if(update.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text'&&!piNotice(update.content.text))emit({type:'assistant',message:{id:update.messageId||'reply',content:[{type:'text',text:update.content.text}]}});
    // pi-acp maps Pi's thinking deltas to the standard ACP thought chunk; without
    // this branch the model's reasoning stream is silently dropped for Pi turns.
    if(update.sessionUpdate==='agent_thought_chunk'&&update.content?.type==='text')emit({type:'assistant',message:{id:update.messageId||'reasoning',content:[{type:'thinking',thinking:update.content.text}]}});
    if(update.sessionUpdate==='usage_update'){contextWindow=Number.isFinite(update.size)?update.size:contextWindow;contextUsed=Number.isFinite(update.used)?update.used:contextUsed;}
    if(update.sessionUpdate==='tool_call'||update.sessionUpdate==='tool_call_update'){
      const id=update.toolCallId,previous=tools.get(id),tool={...previous,...update};tools.set(id,tool);
      // pi-acp streams bash output only through tool_call_update `_meta.terminal_output`
      // (snapshot deltas) and puts no text into the final tool_call content — without
      // forwarding these deltas the bash card stays empty for the whole run. Emit each
      // delta on the same toolCall id so it merges into that card as tool.output.
      const terminalOutput=update._meta?.terminal_output;
      if(options.agent==='pi'&&typeof terminalOutput?.data==='string'&&terminalOutput.data)emit({type:'tool_output',id,text:terminalOutput.data});
      if(!previous||JSON.stringify([previous.title,previous.kind,previous.rawInput])!==JSON.stringify([tool.title,tool.kind,tool.rawInput]))emit({type:'assistant',message:{content:[{type:'tool_use',id,name:tool.title||tool.kind||'工具',input:tool.rawInput||{}}]}});
      if(['completed','failed'].includes(tool.status)&&!completed.has(id)){
        permissionDecisions.delete(`${params.sessionId}\0${id}`);
        completed.add(id);
        const text=(tool.content||[]).map((c:any)=>c.type==='content'&&c.content?.type==='text'?c.content.text:'').filter(Boolean).join('\n');
        const change=acpFileChanges(tool.content||[])||(()=>{const files=editedFilePaths(tool.title,tool.rawInput);return files.length?{files}:undefined;})();
        emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:text,is_error:tool.status==='failed',file_change:tool.status==='completed'?change:undefined}]}});
      }
    }
  };
  const done=(async()=>{
    try{
      const init=await connection.request('initialize',initialize);
      if(options.content.some(c=>c.type==='image')&&init.agentCapabilities?.promptCapabilities?.image!==true)throw Error(`${agentNames[options.agent]} 当前模型不支持图片消息`);
      const canResume=options.agent==='deepseek'||(options.agent==='opencode'||options.agent==='pi'||options.agent==='commandcode'||options.agent==='acp')&&init.agentCapabilities?.sessionCapabilities?.resume!=null;
      if((options.agent==='pi'||options.agent==='commandcode'||options.agent==='acp')&&session&&!canResume&&init.agentCapabilities?.loadSession!==true)throw Error(`${agentNames[options.agent]} 未声明恢复会话能力，未创建替代会话`);
      if(options.agent==='opencode'&&session&&!canResume&&init.agentCapabilities?.loadSession!==true)throw Error('OpenCode ACP 未声明恢复会话能力，未创建替代会话');
      const state=await connection.request(session?(canResume?'session/resume':'session/load'):'session/new',{...(session?{sessionId:session}:{}),cwd:options.cwd,mcpServers:subagentMcpServers(options.parentThreadId,options.subagentMcp)});
      if(options.agent==='deepseek'&&session&&state?.sessionId&&state.sessionId!==session)throw Error('DeepSeek 恢复会话返回了不同的会话编号，请检查原会话后重试');
      session=session||state?.sessionId;if(!session)throw Error('ACP 未返回会话编号');
      // Save the native identity before configuration can fail, so a retry resumes
      // this session instead of creating another conversation.
      emit({type:'system',session_id:session});
      connection.assertPermissionAdapter();
      config=state?.configOptions||[];
      const requestedModel=options.agent==='deepseek'?canonicalDeepseekModel(options.model&&options.model!=='default'?options.model:config.find((o:any)=>o.id==='model'||o.category==='model')?.currentValue||state?.models?.currentModelId||''):options.model;
      if(requestedModel&&requestedModel!=='default'){
        if(options.agent==='deepseek'||(options.agent==='opencode'||options.agent==='pi'||options.agent==='commandcode'||options.agent==='acp')&&configOption({configOptions:config},'model')){
          const modelOption=configOption({configOptions:config},'model');
          if(options.agent==='opencode'&&!selectOptions(modelOption.options||[]).some(entry=>entry.value===requestedModel))throw Error('模型已不在当前可用目录，请重新选择');
          const configId=options.agent==='deepseek'?'model':modelOption.id;
          config=(await connection.request('session/set_config_option',{sessionId:session,configId,value:requestedModel})).configOptions||[];
          if((options.agent==='opencode'||options.agent==='pi'||options.agent==='commandcode'||options.agent==='acp')&&configOption({configOptions:config},'model')?.currentValue!==requestedModel)throw Error(`${agentNames[options.agent]} 未确认所选模型已应用`);
        }
        else {
          const changed=await connection.request('session/set_model',{sessionId:session,modelId:options.model});
          if(changed?.configOptions)config=changed.configOptions;
          else if(options.agent==='hermes'&&options.effort&&options.effort!=='default')config=(await connection.request('session/load',{sessionId:session,cwd:options.cwd,mcpServers:subagentMcpServers(options.parentThreadId,options.subagentMcp)})).configOptions||[];
        }
      }
      if(options.effort){
        const option=config.find((o:any)=>o.id==='reasoning_effort'||o.category==='thought_level');
        if(!option&&options.effort!=='default')throw Error(`${agentNames[options.agent]} 当前模型未提供推理强度切换`);
        if(option){
          if(!selectOptions(option.options||[]).some(entry=>entry.value===options.effort))throw Error(`${agentNames[options.agent]} 当前模型不支持所选思考强度`);
          const changed=await connection.request('session/set_config_option',{sessionId:session,configId:option.id,value:options.effort});
          if(changed?.configOptions?.find((o:any)=>o.id===option.id)?.currentValue!==options.effort)throw Error(`${agentNames[options.agent]} 未确认思考强度已应用`);
        }
      }
      // Reset the session policy explicitly, including on resume; do not inherit a prior grant.
      if(options.agent==='hermes')await connection.request('session/set_mode',{sessionId:session,modeId:options.permission==='full'?'dont_ask':options.permission==='auto'?'accept_edits':'default'});
      // Keep native default rules and route new tool decisions through ACP. Full
      // access is already authorized by the caller, so use the native bypass mode.
      if(options.agent==='commandcode')await connection.request('session/set_mode',{sessionId:session,modeId:options.mode==='plan'?'plan':options.permission==='full'?'bypass':'default'});
      if(options.agent!=='opencode'&&options.agent!=='commandcode'&&options.mode==='plan'){
        if(!sessionModes({...state,configOptions:config}).includes('plan'))throw Error(`${agentNames[options.agent]} 当前配置未提供计划模式`);
        await connection.request('session/set_mode',{sessionId:session,modeId:'plan'});
      }
      if(options.agent==='opencode'){
        const modes=sessionModes({...state,configOptions:config}),modeId=options.mode==='plan'?'plan':modes.includes('build')?'build':configOption({configOptions:config},'mode')?.currentValue||state?.modes?.currentModeId;
        if(options.mode==='plan'&&!modes.includes('plan'))throw Error('OpenCode ACP 当前配置未提供计划模式');
        if(modeId){
          const changed=await connection.request('session/set_mode',{sessionId:session,modeId});
          if(changed?.configOptions)config=changed.configOptions;
        }
      }
      actualModel=requestedModel&&requestedModel!=='default'?requestedModel:config.find((o:any)=>o.id==='model'||o.category==='model')?.currentValue||state?.models?.currentModelId;
      emit({type:'system',session_id:session,model:actualModel});
      if(stopped)return {exitCode:0};
      const compactCommand=options.controlCommand?(await connection.commands(session)).find(command=>command==='compact'||command==='compress'):undefined;
      if(options.controlCommand&&!compactCommand)throw Error(`${agentNames[options.agent]} 当前会话未提供 /${options.controlCommand} 命令`);
      promptStarted=true;
      const prompt=compactCommand?[{type:'text',text:'/'+compactCommand}]:options.content.map(c=>c.type==='image'?{type:'image',mimeType:c.source.media_type,data:c.source.data}:c);
      const attempt=connection.attempt('session/prompt',{sessionId:session,prompt},0);
      dispatchPhase=attempt.write;if(attempt.error)dispatchError=attempt.error;
      settleDispatch();
      const result=await attempt.request;
      // Command Code's top-level usage is cumulative for the native session.
      // Its metadata reports this turn, with different cache field names.
      const u=options.agent==='commandcode'?result?._meta?.usage:result?.usage||result?._meta?.usage;
      if(result?.stopReason==='cancelled'&&!stopped)throw Error('任务被助手取消');
      emit({type:'result',session_id:session,model:actualModel,is_error:false,result:'',usage:u||contextWindow?{...(u?{input_tokens:u.inputTokens,output_tokens:u.outputTokens,total_tokens:u.totalTokens,cache_read_input_tokens:options.agent==='commandcode'?u.cacheReadTokens:u.cachedReadTokens,cache_creation_input_tokens:options.agent==='commandcode'?u.cacheWriteTokens:u.cachedWriteTokens,thinking_tokens:u.thoughtTokens}:{}),context_window:contextWindow,context_used:contextUsed}:undefined});
      return {exitCode:0};
    }catch(error){
      if(!stopped&&dispatchPhase!=='written'&&!dispatchError)dispatchError=error;
      settleDispatch();
      const detail=String((error as Error).message);stderr.write(detail);emit({type:'result',is_error:true,result:detail});return {exitCode:1};}
    finally{
      settleDispatch();
      try{await connection.close();}
      finally{stdout.end();stderr.end();settled=true;}
    }
  })();
  const interrupt=async()=>{
    stopped=true;await connection.cancelPolicy();if(session&&promptStarted)connection.send({method:'session/cancel',params:{sessionId:session}});
    let timer:NodeJS.Timeout|undefined;
    await Promise.race([done,new Promise(resolve=>{timer=setTimeout(resolve,5000);})]).finally(()=>clearTimeout(timer));
    if(!settled){
      if(connection.child){
        if(process.platform==='win32'&&connection.child.pid){const result=await terminate('taskkill.exe',['/PID',String(connection.child.pid),'/T','/F'],{windowsHide:true,reject:false});if(result.exitCode!==0&&!settled)throw Error(`停止失败：${agentNames[options.agent]} 仍在运行（taskkill ${result.exitCode}）`);}
        else if(connection.child.kill()===false&&!settled)throw Error('停止失败：后台进程仍在运行');
      }
      await done;
    }
  };
  return {get pid(){return connection.child?.pid;},stdout,stderr,promptDispatch,then:done.then.bind(done),interrupt,kill(){void interrupt();return true;}};
}
