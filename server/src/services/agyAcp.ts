/**
 * Native Google Antigravity (`agy acp --process-per-session`) ACP client and warm session pool.
 *
 * Protocol lifecycle, session pooling, and update/error handling adapted from:
 * acking-you/liftgate (commit 0a1ca77ecd9b3c9145b5795d7e96a6473d94ee8e), MIT License,
 * Copyright (c) 2026 acking-you. See server/THIRD_PARTY_NOTICES.md.
 */
import {execa} from 'execa';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {acpFileChanges,editedFilePaths} from './agentFileChanges.js';
import {attemptAcpPrompt,createAcpDispatch,type AcpDispatch} from './acpPromptDispatch.js';
import {peerOnlyMcpServers,subagentMcpServers} from './harnessAcp.js';
import type {PickerModel} from './modelCatalog.js';
import {agentChildEnvironment} from './agentChildEnv.js';
import {SubmissionNotStartedError} from './commandReceipts.js';
import {SubmissionFailure} from './submissionErrors.js';
import {agyProcess} from './agyProcess.js';
import {agyCliIsolation} from './agyCliProfile.js';
import {agyBaselineContextWindow} from './agySessionTokens.js';

const agyEfforts=['low','medium','high','xhigh','max'];
const agyVariant=/-(low|medium|high|xhigh|max)$/;

type PendingRpc={resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:NodeJS.Timeout};
type TurnContext={
  cwd:string;
  stopped:boolean;
  promptStarted:boolean;
  turnCompleted:boolean;
  session?:string;
  actualModel?:string;
  contextWindow?:number;
  contextUsed?:number;
  tools:Map<string,any>;
  completed:Set<string>;
  permission:string|undefined;
  approve:(params:any)=>Promise<boolean>;
  emit:(event:any)=>void;
  onFatal:(error:Error)=>void;
  onUpdateError:(message:string)=>void;
};

function isExecutableSync(file:string):boolean{
  if(!file)return false;
  if(process.platform==='win32'&&!/\.(exe|cmd|bat)$/i.test(file))return false;
  try{return fs.statSync(file).isFile();}catch{return false;}
}

function findAgyInPath():string|undefined{
  const pathEnv=process.env.PATH||'';
  const dirs=pathEnv.split(path.delimiter).filter(Boolean);
  const names=process.platform==='win32'?['agy.exe','agy.cmd','agy.bat']:['agy'];
  for(const dir of dirs){
    for(const name of names){
      const candidate=path.join(dir,name);
      if(isExecutableSync(candidate))return candidate;
    }
  }
  return undefined;
}

export function agyAcpExecutable(){
  const configuredAcp=process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN;
  if(configuredAcp){
    if(!fs.existsSync(configuredAcp))throw Error(`CODEX_MOBILE_CONTROL_AGY_ACP_BIN 指定的 Antigravity ACP 服务不存在：${configuredAcp}`);
    return agyProcess(configuredAcp,[]);
  }
  const configuredCli=process.env.CODEX_MOBILE_CONTROL_AGY_BIN;
  if(configuredCli){
    if(!path.isAbsolute(configuredCli)||!isExecutableSync(configuredCli))throw Error('CODEX_MOBILE_CONTROL_AGY_BIN 的 CLI 路径无效，请指定现有可执行文件的绝对路径');
    return agyProcess(configuredCli,['acp','--process-per-session']);
  }
  const fromPath=findAgyInPath();
  if(fromPath)return agyProcess(fromPath,['acp','--process-per-session']);
  if(process.platform==='win32'){
    const local=process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local');
    const candidate=path.join(local,'agy','bin','agy.exe');
    if(isExecutableSync(candidate))return agyProcess(candidate,['acp','--process-per-session']);
  }
  const managed=path.join(os.homedir(),'.codex','tools','harnesses',process.platform==='win32'?'agy.cmd':'agy');
  if(isExecutableSync(managed))return agyProcess(managed,['acp','--process-per-session']);
  throw Error('未找到 Google Antigravity (agy) 可执行文件，请先安装 agy 或设置 CODEX_MOBILE_CONTROL_AGY_ACP_BIN');
}

function flattenOptions(rows:any[]):any[]{
  return (Array.isArray(rows)?rows:[]).flatMap(row=>Array.isArray(row?.options)?flattenOptions(row.options):[row]);
}

function findConfigOption(config:any[],category:string,id=category){
  return (Array.isArray(config)?config:[]).find((o:any)=>o?.category===category||o?.id===id);
}

function availableModeIds(state:any,config:any[]):string[]{
  const modeOption=findConfigOption(config,'mode');
  if(modeOption?.options)return flattenOptions(modeOption.options).map((o:any)=>o?.value).filter((v:any)=>typeof v==='string'&&v);
  return (state?.modes?.availableModes||[]).map((m:any)=>m?.id).filter((v:any)=>typeof v==='string'&&v);
}

function sortEfforts(efforts:string[]):string[]{
  return [...new Set(efforts)].sort((a,b)=>{
    const ia=agyEfforts.indexOf(a),ib=agyEfforts.indexOf(b);
    return (ia<0?999:ia)-(ib<0?999:ib);
  });
}

function buildCatalogModels(state:any):PickerModel[]{
  const options=state?.configOptions||[];
  const modelOption=findConfigOption(options,'model');
  const effortOption=findConfigOption(options,'thought_level')||options.find((option:any)=>/^(effort|reasoning_effort)$/.test(option?.id));
  const availableModels=Array.isArray(state?.models?.availableModels)?state.models.availableModels:[];

  // Build per-base variant efforts from availableModels (e.g. gemini-4-hydrogen-{low,medium,high,xhigh}).
  const effortsByBase=new Map<string,string[]>();
  const baseMeta=new Map<string,{name:string;efforts:string[]}>();
  for(const model of availableModels){
    const modelId=model?.modelId;
    if(typeof modelId!=='string'||!modelId)continue;
    const match=agyVariant.exec(modelId);
    const base=match?modelId.slice(0,-match[0].length):modelId;
    const effort=match?.[1];
    if(effort){
      const list=effortsByBase.get(base)||[];
      if(!list.includes(effort))list.push(effort);
      effortsByBase.set(base,list);
    }
    const cleanName=String(model?.name||base).replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)$/i,'');
    const existing=baseMeta.get(base);
    if(existing){
      if(effort&&!existing.efforts.includes(effort))existing.efforts.push(effort);
    }else{
      baseMeta.set(base,{name:cleanName,efforts:effort?[effort]:[]});
    }
  }

  const configEntries=flattenOptions(modelOption?.options||[]);
  if(configEntries.length){
    const current=modelOption?.currentValue;
    return configEntries.filter((entry:any)=>typeof entry?.value==='string'&&entry.value).map((entry:any)=>{
      const value=entry.value as string;
      const directVariant=agyVariant.exec(value);
      const rawEfforts=effortsByBase.get(value)||(directVariant?[directVariant[1]]:[]);
      const sorted=sortEfforts(rawEfforts);
      const defaultEffort=value===current&&typeof effortOption?.currentValue==='string'&&sorted.includes(effortOption.currentValue)
        ?effortOption.currentValue
        :sorted.includes('medium')?'medium':sorted[0];
      const contextWindow=agyBaselineContextWindow(value);
      return {
        model:`antigravity::${value}`,
        displayName:`Antigravity · ${entry.name||value}`,
        supportedReasoningEfforts:sorted.map(reasoningEffort=>({reasoningEffort})),
        ...(defaultEffort?{defaultReasoningEffort:defaultEffort}:{}),
        ...(contextWindow?{contextWindow}:{}),
      };
    });
  }

  // Fallback when configOptions.model is absent: collapse availableModels by variant suffix.
  const currentRaw=state?.models?.currentModelId;
  const currentMatch=typeof currentRaw==='string'?agyVariant.exec(currentRaw):null;
  const currentBase=typeof currentRaw==='string'?(currentMatch?currentRaw.slice(0,-currentMatch[0].length):currentRaw):undefined;
  const result:PickerModel[]=[];
  for(const [base,info] of baseMeta.entries()){
    const sorted=sortEfforts(info.efforts);
    const defaultEffort=base===currentBase&&currentMatch?.[1]&&sorted.includes(currentMatch[1])
      ?currentMatch[1]
      :sorted.includes('medium')?'medium':sorted[0];
    const contextWindow=agyBaselineContextWindow(base);
    result.push({
      model:`antigravity::${base}`,
      displayName:`Antigravity · ${info.name||base}`,
      supportedReasoningEfforts:sorted.map(reasoningEffort=>({reasoningEffort})),
      ...(defaultEffort?{defaultReasoningEffort:defaultEffort}:{}),
      ...(contextWindow?{contextWindow}:{}),
    });
  }
  return result;
}

function formatAcpError(error:any):string{
  if(!error)return 'ACP 请求失败';
  if(error.code===-32000||error.code===-32001)return 'Google Antigravity ACP 无法创建或恢复会话，请检查登录/认证状态';
  const base=typeof error.message==='string'?error.message.trim():'';
  const rawData=error.data===undefined||error.data===null?'':typeof error.data==='string'?error.data:JSON.stringify(error.data);
  const snippet=rawData&&rawData!=='{}'&&rawData!=='null'?rawData.slice(0,512):'';
  if(base&&snippet&&!base.includes(snippet))return `${base} — ${snippet}`;
  return base||snippet||`ACP 请求失败（${error.code}）`;
}

function mergeDefined(previous:any,update:any){
  const merged={...(previous||{})};
  for(const [k,v] of Object.entries(update||{})){
    if(v!==undefined)merged[k]=v;
  }
  return merged;
}

function extractToolText(tool:any):string{
  if(Array.isArray(tool?.content)){
    const parts=tool.content.map((c:any)=>{
      if(c?.type==='content'&&c.content?.type==='text')return c.content.text;
      if(c?.type==='text'&&typeof c.text==='string')return c.text;
      return '';
    }).filter(Boolean);
    if(parts.length)return parts.join('\n');
  }
  if(typeof tool?.rawOutput==='string')return tool.rawOutput;
  if(tool?.rawOutput!==undefined&&tool?.rawOutput!==null)return JSON.stringify(tool.rawOutput);
  return '';
}

function rescueErrorUpdate(update:any):string|undefined{
  if(!update||typeof update!=='object')return undefined;
  const kind=String(update.sessionUpdate||'').toLowerCase();
  const hasErr=update.error!==undefined&&update.error!==null&&JSON.stringify(update.error)!=='{}';
  if(!kind.includes('error')&&!kind.includes('fail')&&!hasErr)return undefined;
  if(typeof update.message==='string'&&update.message.trim())return update.message.trim();
  if(hasErr)return typeof update.error==='string'?update.error:JSON.stringify(update.error);
  return 'Antigravity ACP 返回错误更新';
}

function supportsAgySteer(init:any):boolean{
  const version=/^(\d+)\.(\d+)\./.exec(init?.agentInfo?.version||'');
  return init?.agentInfo?.name==='Antigravity ACP Server'&&!!version&&
    (Number(version[1])>1||Number(version[1])===1&&Number(version[2])>=5);
}

export async function readAgyAcpCatalog(cwd:string,launch:typeof execa=execa,terminate:typeof execa=execa):Promise<{models:PickerModel[];supportsImages:boolean;supportsPlan:boolean;supportsResume:boolean;supportsSteer:boolean}>{
  const executable=agyAcpExecutable();
  const child=launch(executable.command,executable.args,{cwd,env:agentChildEnvironment('antigravity',{},agyCliIsolation().systemModels?.[0]),windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
  let sequence=0,exited=false,sessionId:string|undefined,canClose=false;
  const pending=new Map<number,PendingRpc>();
  const failAll=(error:Error)=>{
    for(const waiter of pending.values()){clearTimeout(waiter.timer);waiter.reject(error);}
    pending.clear();
  };
  const send=(message:any)=>{
    const stdin=child.stdin;
    if(!stdin?.writable||stdin.destroyed||stdin.writableEnded)throw Error('Antigravity ACP 目录进程输入不可写');
    stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
  };
  child.stdin?.on('error',()=>{});
  child.stdout?.on('error',()=>{});
  child.stderr?.on('data',()=>{});
  child.stderr?.on('error',()=>{});
  const reader=createInterface({input:child.stdout!});
  reader.on('error',()=>{});
  reader.on('line',line=>{
    let message:any;try{message=JSON.parse(line);}catch{return;}
    if(message.method){if(message.id!==undefined){try{send({id:message.id,error:{code:-32601,message:'Catalog supplies no client services'}});}catch{}}return;}
    const waiter=pending.get(message.id);if(!waiter)return;
    pending.delete(message.id);clearTimeout(waiter.timer);
    if(message.error)waiter.reject(Error(formatAcpError(message.error)));
    else waiter.resolve(message.result);
  });
  void Promise.resolve(child).then(()=>{
    exited=true;
    failAll(Error('Antigravity ACP 目录进程已退出'));
  },()=>{
    exited=true;
    failAll(Error('Antigravity ACP 目录进程无法启动'));
  });
  const request=(method:string,params:any,timeout=20000)=>new Promise<any>((resolve,reject)=>{
    const id=++sequence;
    const timer=setTimeout(()=>{pending.delete(id);reject(Error(`Antigravity ACP ${method} 目录检查超时`));},timeout);
    pending.set(id,{resolve,reject,timer});
    try{send({id,method,params});}
    catch(error){pending.delete(id);clearTimeout(timer);reject(error instanceof Error?error:Error(String(error)));}
  });
  try{
    const init=await request('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},clientInfo:{name:'codex-mobile-control-catalog',version:'0.6.0'}});
    canClose=init?.agentCapabilities?.sessionCapabilities?.close!=null;
    const state=await request('session/new',{cwd,mcpServers:[]});
    sessionId=state?.sessionId;
    if(!sessionId)throw Error('Antigravity ACP 未返回目录会话');
    const result=buildCatalogModels(state);
    if(!result.length)throw Error('Antigravity ACP 未返回可用模型目录');
    return {
      models:result,
      supportsSteer:supportsAgySteer(init),
      supportsImages:init?.agentCapabilities?.promptCapabilities?.image===true,
      supportsPlan:availableModeIds(state,state.configOptions).includes('plan'),
      supportsResume:init?.agentCapabilities?.sessionCapabilities?.resume!=null||init?.agentCapabilities?.loadSession===true,
    };
  }finally{
    if(canClose&&sessionId)await request('session/close',{sessionId},3000).catch(()=>{});
    for(const waiter of pending.values())clearTimeout(waiter.timer);
    pending.clear();
    child.stdin?.end();reader.close();
    if(!exited){
      const waitExit=(ms:number)=>{
        let timer:NodeJS.Timeout|undefined;
        return Promise.race([Promise.resolve(child).then(()=>true,()=>true),new Promise<boolean>(r=>{timer=setTimeout(()=>r(false),ms);timer.unref?.();})]).finally(()=>clearTimeout(timer));
      };
      if(process.platform==='win32'&&child.pid){
        const result=await terminate(path.join(process.env.SystemRoot!,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,reject:false,timeout:10000});
        if(result.exitCode!==0&&!exited&&!await waitExit(500))throw Error('Antigravity ACP 目录检查进程未能停止');
      }else{
        child.kill();
        await waitExit(500);
      }
    }
  }
}

class AgyAcpConnection {
  readonly child:any;
  private readonly reader:ReturnType<typeof createInterface>;
  private readonly pending=new Map<number,PendingRpc>();
  private sequence=0;
  private ended=false;
  private closing?:Promise<void>;
  private idleTimer?:NodeJS.Timeout;
  busy=false;
  idleAt=0;
  sessionId?:string;
  initCapabilities:any;
  supportsOverlap=false;
  pendingApprovals=0;
  private latestPrompt=0;
  get acceptingPrompt(){
    return this.supportsOverlap&&this.usable&&!this.pendingApprovals&&this.pending.has(this.latestPrompt);
  }
  configOptions:any[]=[];
  availableModes:string[]=[];
  currentModeId?:string;
  currentModelId?:string;
  turn?:TurnContext;

  constructor(
    readonly signature:string,
    command:string,
    args:string[],
    cwd:string,
    env:Record<string,string|undefined>,
    private readonly launch:typeof execa,
    private readonly terminate:typeof execa,
    private readonly onRemoved:()=>void,
  ){
    this.child=this.launch(command,args,{cwd,env:env as Record<string,string>,windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
    this.child.stdin?.on('error',(err:Error)=>{
      const error=Error(`Antigravity ACP 输入流错误：${err?.message||err}`);
      this.failPending(error);
      if(this.turn&&!this.turn.turnCompleted)this.turn.onFatal(error);
    });
    this.child.stdout?.on('error',(err:Error)=>{
      const error=Error(`Antigravity ACP 输出流错误：${err?.message||err}`);
      this.failPending(error);
      if(this.turn&&!this.turn.turnCompleted)this.turn.onFatal(error);
    });
    this.child.stderr?.on('data',()=>{}); // Expose only structured errors, never raw env diagnostics.
    this.child.stderr?.on('error',()=>{});
    this.reader=createInterface({input:this.child.stdout!});
    this.reader.on('error',()=>{});
    this.reader.on('line',line=>this.handleLine(line));
    void Promise.resolve(this.child).then(result=>{
      this.ended=true;clearTimeout(this.idleTimer);this.onRemoved();
      const err=Error(`Antigravity ACP 进程退出（${result?.exitCode??1}）`);
      this.failPending(err);
      if(this.turn&&!this.turn.turnCompleted)this.turn.onFatal(err);
    },()=>{
      this.ended=true;clearTimeout(this.idleTimer);this.onRemoved();
      const err=Error('Antigravity ACP 进程无法启动');
      this.failPending(err);
      if(this.turn&&!this.turn.turnCompleted)this.turn.onFatal(err);
    });
  }

  get usable():boolean{
    const stdin=this.child.stdin;
    return !this.ended&&!this.closing&&this.child.exitCode==null&&stdin?.writable===true&&!stdin.destroyed&&!stdin.writableEnded;
  }

  private failPending(error:Error){
    for(const waiter of this.pending.values()){clearTimeout(waiter.timer);waiter.reject(error);}
    this.pending.clear();
  }

  send(message:any):boolean{
    const stdin=this.child.stdin;
    if(!stdin?.writable||stdin.destroyed||stdin.writableEnded)return false;
    try{
      stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
      return true;
    }catch(error){
      const err=error instanceof Error?error:Error(String(error));
      this.failPending(err);
      if(this.turn&&!this.turn.turnCompleted)this.turn.onFatal(err);
      return false;
    }
  }

  request(method:string,params:any,timeout=45000):Promise<any>{
    if(!this.usable)return Promise.reject(Error('Antigravity ACP 进程不可用'));
    return new Promise((resolve,reject)=>{
      const id=++this.sequence;
      const timer=timeout?setTimeout(()=>{this.pending.delete(id);reject(Error(`Antigravity ACP ${method} 超时`));},timeout):undefined;
      this.pending.set(id,{resolve,reject,timer});
      if(!this.send({id,method,params})){
        if(this.pending.delete(id)){clearTimeout(timer);reject(Error(`Antigravity ACP ${method} 写入失败`));}
      }
    });
  }

  attemptPrompt(params:any){
    this.latestPrompt=++this.sequence;
    return attemptAcpPrompt(this.child.stdin,this.latestPrompt,params,this.pending,'Antigravity ACP');
  }

  private handleLine(line:string){
    let message:any;try{message=JSON.parse(line);}catch{return;}
    if(message.id!==undefined&&!message.method){
      const waiter=this.pending.get(message.id);if(!waiter)return;
      this.pending.delete(message.id);clearTimeout(waiter.timer);
      if(message.error)waiter.reject(Error(formatAcpError(message.error)));
      else waiter.resolve(message.result);
      return;
    }
    const turn=this.turn;
    if(message.method==='session/request_permission'){
      if(!turn){this.send({id:message.id,result:{outcome:{outcome:'cancelled'}}});return;}
      const params={...message.params,toolCall:{...turn.tools.get(message.params?.toolCall?.toolCallId),...message.params?.toolCall}};
      const respond=(accepted:boolean)=>{
        const choices=params.options||[];
        const choice=choices.find((o:any)=>o.kind===(accepted?'allow_once':'reject_once'))||choices.find((o:any)=>String(o.kind).startsWith(accepted?'allow':'reject'));
        this.send({id:message.id,result:{outcome:choice?{outcome:'selected',optionId:choice.optionId}:{outcome:'cancelled'}}});
      };
      const workspaceEdit=params.toolCall?.kind==='edit'&&params.toolCall.locations?.length&&params.toolCall.locations.every((loc:any)=>{
        if(typeof loc?.path!=='string')return false;
        const relative=path.relative(turn.cwd,path.resolve(turn.cwd,loc.path));
        return relative&&!relative.startsWith('..')&&!path.isAbsolute(relative);
      });
      if(turn.stopped)respond(false);
      else if(turn.permission==='full'||turn.permission==='auto'&&workspaceEdit)respond(true);
      else {
        this.pendingApprovals++;
        void turn.approve(params).then(respond,()=>respond(false)).finally(()=>{this.pendingApprovals--;});
      }
      return;
    }
    if(message.id!==undefined&&message.method){
      this.send({id:message.id,error:{code:-32601,message:'Client service not supported'}});
      return;
    }
    if(!turn||message.method!=='session/update'||message.params?.sessionId!==turn.session)return;
    const update=message.params.update;if(!update)return;
    if(update.sessionUpdate==='config_option_update')this.configOptions=update.configOptions||this.configOptions;
    const isReplay=Boolean(message.params?._meta?.isReplay||update._meta?.isReplay);
    if(update.sessionUpdate==='session_info_update'&&typeof update.title==='string'&&!isReplay)turn.emit({type:'system',session_title:update.title});
    if(!turn.promptStarted||isReplay)return;

    if(update.sessionUpdate==='agent_thought_chunk'&&update.content?.type==='text'&&update.content.text){
      turn.emit({type:'assistant',message:{id:update.messageId||'reasoning',content:[{type:'thinking',thinking:update.content.text}]}});
      return;
    }
    if(update.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text'&&update.content.text){
      turn.emit({type:'assistant',message:{id:update.messageId||'reply',content:[{type:'text',text:update.content.text}]}});
      return;
    }
    if(update.sessionUpdate==='plan'&&Array.isArray(update.entries)){
      turn.emit({type:'plan',entries:update.entries});
      return;
    }
    if(update.sessionUpdate==='usage_update'){
      if(Number.isFinite(update.size))turn.contextWindow=update.size;
      if(Number.isFinite(update.used))turn.contextUsed=update.used;
      return;
    }
    if(update.sessionUpdate==='tool_call'||update.sessionUpdate==='tool_call_update'){
      const id=update.toolCallId;
      if(!id)return;
      const previous=turn.tools.get(id);
      const tool=mergeDefined(previous,update);
      turn.tools.set(id,tool);
      const terminalOutput=update._meta?.terminal_output;
      if(typeof terminalOutput?.data==='string'&&terminalOutput.data)turn.emit({type:'tool_output',id,text:terminalOutput.data});
      const toolInput=tool.rawInput??tool.args??{};
      const prevInput=previous?(previous.rawInput??previous.args??{}):undefined;
      const toolName=tool.title||tool.name||tool.kind||'工具';
      const prevName=previous?(previous.title||previous.name||previous.kind||'工具'):undefined;
      if(!previous||prevName!==toolName||previous.kind!==tool.kind||JSON.stringify(prevInput)!==JSON.stringify(toolInput)){
        // ACP may localize tool.title away from 'update_steps'; emit plan directly so doing updates stay accurate.
        if(toolName!=='update_steps'&&Array.isArray(toolInput?.steps)&&toolInput.steps.some((s:any)=>s&&typeof s.title==='string'&&typeof s.status==='string')){
          turn.emit({type:'plan',entries:toolInput.steps});
        }
        turn.emit({type:'assistant',message:{content:[{type:'tool_use',id,name:toolName,...(typeof tool.kind==='string'&&tool.kind?{kind:tool.kind}:{}),input:toolInput}]}});
      }
      if(['completed','failed'].includes(tool.status)&&!turn.completed.has(id)){
        turn.completed.add(id);
        const text=extractToolText(tool);
        const change=acpFileChanges(tool.content||[])||(()=>{const files=editedFilePaths(tool.title||tool.name||'',toolInput);return files.length?{files}:undefined;})();
        turn.emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:text,is_error:tool.status==='failed',file_change:tool.status==='completed'?change:undefined}]}});
      }
      return;
    }
    const errMsg=rescueErrorUpdate(update);
    if(errMsg)turn.onUpdateError(errMsg);
  }

  markIdle(idleMs:number,onExpired:()=>void){
    if(!this.usable)return;
    clearTimeout(this.idleTimer);
    this.busy=false;
    this.idleAt=Date.now();
    this.idleTimer=setTimeout(onExpired,idleMs);
    this.idleTimer.unref?.();
  }

  clearIdle(){
    clearTimeout(this.idleTimer);
    this.idleTimer=undefined;
    this.idleAt=0;
    this.busy=true;
  }

  async close():Promise<void>{
    if(this.closing)return this.closing;
    clearTimeout(this.idleTimer);this.idleTimer=undefined;this.idleAt=0;
    this.closing=(async()=>{
      try{
        if(!this.ended){
          if(this.sessionId&&this.initCapabilities?.sessionCapabilities?.close!=null&&this.usable){
            await this.request('session/close',{sessionId:this.sessionId},2000).catch(()=>{});
          }
          this.child.stdin?.end();
          const exited=async(ms:number)=>{
            let timer:NodeJS.Timeout|undefined;
            return Promise.race([
              Promise.resolve(this.child).then(()=>true,()=>true),
              new Promise<boolean>(r=>{timer=setTimeout(()=>r(false),ms);timer.unref?.();}),
            ]).finally(()=>clearTimeout(timer));
          };
          if(!await exited(1000)){
            if(process.platform==='win32'&&this.child.pid){
              const result=await this.terminate(path.join(process.env.SystemRoot!,'System32','taskkill.exe'),['/PID',String(this.child.pid),'/T','/F'],{windowsHide:true,reject:false,timeout:10000});
              const stopped=await exited(1000);
              if(result.exitCode!==0&&!stopped)throw Error(`Antigravity ACP 子进程未能停止（taskkill ${result.exitCode}）`);
              if(!stopped)throw Error('Antigravity ACP 子进程未能停止');
            }else{
              const killed=this.child.kill();
              const stopped=await exited(1000);
              if((killed===false||!stopped)&&!this.ended)throw Error('Antigravity ACP 子进程未能停止');
            }
          }
        }
      }finally{
        this.failPending(Error('Antigravity ACP 连接已关闭'));
        this.reader.close();
        this.onRemoved();
      }
    })().catch(error=>{this.closing=undefined;throw error;});
    return this.closing;
  }
}

export class AgyAcpPool {
  private readonly connections=new Map<string,AgyAcpConnection>();
  constructor(private readonly idleMs=300000,private readonly maxIdle=4){}

  async checkout(sessionId:string,signature:string):Promise<AgyAcpConnection|undefined>{
    const conn=this.connections.get(sessionId);
    if(!conn)return undefined;
    if(conn.busy)throw Error('当前 Antigravity ACP 会话仍有任务在运行，请等待完成或停止后再试');
    if(!conn.usable||conn.signature!==signature){
      await conn.close();
      this.removeIfSame(sessionId,conn);
      return undefined;
    }
    // Maintain strict Map touch order (MRU at tail).
    this.connections.delete(sessionId);
    this.connections.set(sessionId,conn);
    conn.clearIdle();
    return conn;
  }

  registerActive(sessionId:string,conn:AgyAcpConnection){
    const existing=this.connections.get(sessionId);
    if(existing&&existing!==conn&&!existing.busy){
      void existing.close().catch(()=>{});
    }
    this.connections.delete(sessionId);
    conn.clearIdle();
    this.connections.set(sessionId,conn);
  }

  release(sessionId:string,conn:AgyAcpConnection){
    if(this.connections.get(sessionId)!==conn)return;
    if(!conn.usable){
      this.connections.delete(sessionId);
      void conn.close().catch(()=>{});
      return;
    }
    // Move to MRU tail on release.
    this.connections.delete(sessionId);
    this.connections.set(sessionId,conn);
    conn.markIdle(this.idleMs,()=>{
      if(this.connections.get(sessionId)===conn&&!conn.busy){
        this.connections.delete(sessionId);
        void conn.close().catch(()=>{});
      }
    });
    // Never evict active (busy) connections; evict oldest idle entries in Map order beyond maxIdle.
    const idle=[...this.connections.entries()].filter(([,c])=>!c.busy&&c.idleAt>0);
    if(idle.length>this.maxIdle){
      for(const [id,retired] of idle.slice(0,idle.length-this.maxIdle)){
        this.connections.delete(id);
        void retired.close().catch(()=>{});
      }
    }
  }

  removeIfSame(sessionId:string,conn:AgyAcpConnection){
    if(this.connections.get(sessionId)===conn)this.connections.delete(sessionId);
  }

  async forget(sessionId:string,conn?:AgyAcpConnection){
    const target=conn||this.connections.get(sessionId);
    if(!target)return;
    if(this.connections.get(sessionId)===target)this.connections.delete(sessionId);
    await target.close();
  }

  async close():Promise<void>{
    const entries=[...this.connections.entries()];
    this.connections.clear();
    const results=await Promise.allSettled(entries.map(([,conn])=>conn.close()));
    const failed=results.find((r):r is PromiseRejectedResult=>r.status==='rejected');
    if(failed)throw failed.reason;
  }

  get size(){return this.connections.size;}
  get idleCount(){return [...this.connections.values()].filter(c=>!c.busy&&c.idleAt>0).length;}
  get activeCount(){return [...this.connections.values()].filter(c=>c.busy).length;}
}

export const defaultAgyAcpPool=new AgyAcpPool(300000,4);

function resolveAgyModeId(availableModes:string[],requestedMode?:string,permission?:string):string|undefined{
  if(requestedMode==='plan'){
    if(!availableModes.includes('plan'))throw Error('Google Antigravity ACP 当前未提供计划模式');
    return 'plan';
  }
  if(permission==='auto'){
    if(availableModes.includes('auto'))return 'auto';
    if(availableModes.includes('accept-edits'))return 'accept-edits';
    if(availableModes.includes('acceptEdits'))return 'acceptEdits';
  }
  if(availableModes.includes('default'))return 'default';
  return undefined;
}

export function agyAcp(
  options:{agent:'antigravity';cwd:string;session?:string;model?:string;effort?:string;mode?:string;permission?:string;content:any[];approve:(params:any)=>Promise<boolean>;parentThreadId?:string;subagentMcp?:boolean;peerOnlyMcpThreadId?:string;peerProof?:string},
  launch:typeof execa=execa,
  terminate:typeof execa=execa,
  pool:AgyAcpPool=defaultAgyAcpPool,
){
  const executable=agyAcpExecutable();
  const isolation=agyCliIsolation(options.model);
  const peerOnly=Boolean(options.peerOnlyMcpThreadId);
  const effectiveParentThreadId=peerOnly?undefined:options.parentThreadId;
  const effectiveSubagentMcp=peerOnly?false:Boolean(options.subagentMcp);
  const mcpServers=peerOnly
    ?peerOnlyMcpServers(options.peerOnlyMcpThreadId,undefined,options.peerProof)
    :subagentMcpServers(effectiveParentThreadId,effectiveSubagentMcp,options.peerProof);
  const signature=JSON.stringify([
    executable.command,
    executable.args,
    options.cwd,
    effectiveParentThreadId||'',
    options.peerProof||'',
    effectiveSubagentMcp,
    options.peerOnlyMcpThreadId||'',
    mcpServers,
    isolation.environment,
    isolation.revision,
  ]);
  const stdout=new PassThrough(),stderr=new PassThrough();
  stdout.on('error',()=>{});stderr.on('error',()=>{});
  const dispatch=createAcpDispatch();
  let phase:AcpDispatch['phase']='not_started',dispatchError:unknown;
  let session=options.session,actualModel:string|undefined,settled=false,stopped=false;
  const emit=(event:any)=>{if(!stdout.destroyed&&!stdout.writableEnded)stdout.write(JSON.stringify(event)+'\n');};
  const settleDispatch=()=>dispatch.settle({phase,...(dispatchError?{error:dispatchError}:{}),...(session?{session}:{}),...(actualModel!==undefined?{actualModel}:{})});

  let conn:AgyAcpConnection|undefined;
  let rejectFatal!:((error:Error)=>void);
  const fatalPromise=new Promise<never>((_,reject)=>{rejectFatal=reject;});
  fatalPromise.catch(()=>{});
  let updateError:string|undefined;
  const prompts:Promise<any>[]=[];
  const canSteer=()=>Boolean(!stopped&&!turn.turnCompleted&&turn.promptStarted&&session&&conn?.acceptingPrompt);
  async function steer(text:string,images:{type:'image';mimeType:string;data:string}[]=[]){
    if(!canSteer()||!conn)throw new SubmissionNotStartedError('本轮暂不可引导，请排队发送');
    if(images.length&&conn.initCapabilities?.promptCapabilities?.image!==true)throw new SubmissionNotStartedError('当前 AGY ACP 不支持图片引导');
    const previous=prompts.at(-1)!;
    const next=conn.attemptPrompt({sessionId:session,prompt:[...(text.trim()?[{type:'text',text}]:[]),...images]});
    // A later request may reject before the preceding response is drained.
    next.request.catch(()=>{});
    if(next.phase==='not_started')throw new SubmissionNotStartedError(next.error);
    if(next.phase==='uncertain')throw new SubmissionFailure('uncertain','AGY 引导写入结果未知');
    prompts.push(next.request);
    // The predecessor closes when AGY takes over the next prompt: its
    // stopReason 'cancelled' is the normal handoff acknowledgement, not a
    // failure. Keep the same transport-handoff confirmation without retrying.
    let timer:NodeJS.Timeout|undefined;
    try{
      await Promise.race([
        previous.then(result=>{if(result?.error)throw Error('引导前的请求异常终止');}),
        next.request.then(result=>{if(result?.error||result?.stopReason==='cancelled')throw Error('引导请求已终止');}),
        new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('等待引导确认超时')),5000);}),
      ]);
    }catch(error){throw new SubmissionFailure('uncertain',String((error as Error).message));}
    finally{clearTimeout(timer);}
  }

  const turn:TurnContext={
    cwd:options.cwd,
    stopped:false,
    promptStarted:false,
    turnCompleted:false,
    session,
    permission:options.permission,
    approve:options.approve,
    tools:new Map(),
    completed:new Set(),
    emit,
    onFatal:err=>rejectFatal(err),
    onUpdateError:msg=>{updateError=msg;},
  };

  const done=(async()=>{
    let keepWarm=false;
    try{
      const pooled=session?await pool.checkout(session,signature):undefined;
      const reused=Boolean(pooled);
      const childEnv:Record<string,string|undefined>=agentChildEnvironment(
        'antigravity',
        effectiveParentThreadId?{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:effectiveParentThreadId}:{},
        options.model,
      );
      // AGY may use its installed plugin instead of the per-session descriptor.
      // A peer-only workflow must never export its binding to that general plugin.
      childEnv.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID=effectiveParentThreadId;
      childEnv.CODEX_MOBILE_CONTROL_PEER_PROOF=effectiveParentThreadId?options.peerProof:undefined;
      const activeConn=pooled??new AgyAcpConnection(
        signature,
        executable.command,
        executable.args,
        options.cwd,
        childEnv,
        launch,
        terminate,
        ()=>{if(session)pool.removeIfSame(session,activeConn);},
      );
      conn=activeConn;
      activeConn.turn=turn;

      if(!reused){
        const init=await activeConn.request('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},clientInfo:{name:'codex-mobile-control',version:'0.6.0'}});
        activeConn.initCapabilities=init?.agentCapabilities;
        // AGY 1.5+ implements overlapping session/prompt, not _session/steering.
        activeConn.supportsOverlap=supportsAgySteer(init);
        if(options.content.some(c=>c.type==='image')&&activeConn.initCapabilities?.promptCapabilities?.image!==true){
          throw Error('Google Antigravity ACP 当前未声明图片输入能力');
        }
        const canResume=activeConn.initCapabilities?.sessionCapabilities?.resume!=null;
        const canLoad=activeConn.initCapabilities?.loadSession===true;
        if(session&&!canResume&&!canLoad){
          throw Error('Google Antigravity ACP 未声明冷恢复会话能力，原暖会话已不可用');
        }
        const state=await activeConn.request(session?(canResume?'session/resume':'session/load'):'session/new',{
          ...(session?{sessionId:session}:{}),
          cwd:options.cwd,
          mcpServers,
        });
        if(session&&state?.sessionId&&state.sessionId!==session)throw Error('AGY 恢复的会话 ID 不匹配，消息未发送');
        session=session||state?.sessionId;
        if(!session)throw Error('Google Antigravity ACP 未返回会话 ID');
        activeConn.sessionId=session;
        turn.session=session;
        activeConn.configOptions=state?.configOptions||[];
        activeConn.availableModes=availableModeIds(state,activeConn.configOptions);
        activeConn.currentModeId=findConfigOption(activeConn.configOptions,'mode')?.currentValue||state?.modes?.currentModeId;
        activeConn.currentModelId=findConfigOption(activeConn.configOptions,'model')?.currentValue||state?.models?.currentModelId;
        pool.registerActive(session,activeConn);
      }else{
        if(options.content.some(c=>c.type==='image')&&activeConn.initCapabilities?.promptCapabilities?.image!==true){
          throw Error('Google Antigravity ACP 当前未声明图片输入能力');
        }
        turn.session=session;
      }

      let requestedModel=options.model,requestedEffort=options.effort;
      const modelOption=findConfigOption(activeConn.configOptions,'model');
      if(requestedModel&&requestedModel!=='default'&&modelOption){
        const modelChoices=flattenOptions(modelOption.options||[]).map((o:any)=>o?.value).filter((v:any)=>typeof v==='string');
        const legacy=agyVariant.exec(requestedModel);
        if(!modelChoices.includes(requestedModel)&&legacy){
          const base=requestedModel.slice(0,-legacy[0].length);
          if(modelChoices.includes(base)){
            requestedModel=base;
            requestedEffort=requestedEffort||legacy[1];
          }
        }
      }

      if(requestedModel&&requestedModel!=='default'&&requestedModel!==activeConn.currentModelId){
        const changed=await activeConn.request(
          modelOption?'session/set_config_option':'session/set_model',
          modelOption?{sessionId:session,configId:modelOption.id,value:requestedModel}:{sessionId:session,modelId:requestedModel},
        );
        if(changed?.configOptions)activeConn.configOptions=changed.configOptions;
        activeConn.currentModelId=findConfigOption(activeConn.configOptions,'model')?.currentValue||requestedModel;
      }
      actualModel=requestedModel&&requestedModel!=='default'?requestedModel:activeConn.currentModelId;

      if(requestedEffort&&requestedEffort!=='default'){
        const effort=findConfigOption(activeConn.configOptions,'thought_level')||activeConn.configOptions.find((o:any)=>/^(effort|reasoning_effort)$/.test(o?.id));
        if(!effort)throw Error('Google Antigravity ACP 模型未提供思考强度设置');
        const allowedEfforts=flattenOptions(effort.options||[]).map((o:any)=>o?.value).filter((v:any)=>typeof v==='string');
        if(allowedEfforts.length&&!allowedEfforts.includes(requestedEffort))throw Error(`Google Antigravity ACP 当前模型不支持思考强度：${requestedEffort}`);
        if(effort.currentValue!==requestedEffort){
          const changed=await activeConn.request('session/set_config_option',{sessionId:session,configId:effort.id,value:requestedEffort});
          if(changed?.configOptions?.find((o:any)=>o.id===effort.id)?.currentValue!==requestedEffort)throw Error('Google Antigravity ACP 未确认思考强度设置');
          activeConn.configOptions=changed.configOptions;
        }
      }

      const targetMode=resolveAgyModeId(activeConn.availableModes,options.mode,options.permission);
      if(targetMode&&targetMode!==activeConn.currentModeId){
        const changed=await activeConn.request('session/set_mode',{sessionId:session,modeId:targetMode});
        if(changed?.configOptions)activeConn.configOptions=changed.configOptions;
        activeConn.currentModeId=targetMode;
      }

      emit({type:'system',session_id:session,model:actualModel});
      if(stopped){return {exitCode:0};}

      turn.promptStarted=true;
      const attempt=activeConn.attemptPrompt({
        sessionId:session,
        prompt:options.content.map(c=>c.type==='image'?{type:'image',mimeType:c.source.media_type,data:c.source.data}:c),
      });
      phase=attempt.phase;dispatchError=attempt.error;settleDispatch();

      // Each overlapping prompt ends the preceding RPC, not the CMC turn.
      // Keep receiving session updates until the last submitted prompt settles.
      prompts.push(attempt.request);
      let result:any;
      let u:Record<string,number>|undefined;
      for(let i=0;i<prompts.length;i++){
        result=await Promise.race([prompts[i],fatalPromise]);
        // Overlapping prompts close their predecessor with cancelled when the
        // next prompt is accepted; only a cancelled final prompt ends the turn.
        if(result?.stopReason==='cancelled'&&!stopped&&i===prompts.length-1)throw Error('Google Antigravity ACP 任务已被取消');
        if(result?.error)throw Error(typeof result.error==='string'?result.error:JSON.stringify(result.error));
        if(updateError&&!result?.stopReason)throw Error(updateError);
        const usage=result?.usage||result?._meta?.usage;
        if(usage){
          u??={};
          for(const key of ['inputTokens','outputTokens','totalTokens','cachedReadTokens','cachedWriteTokens','thoughtTokens']){
            if(Number.isFinite(usage[key]))u[key]=(u[key]??0)+usage[key];
          }
        }
      }
      turn.turnCompleted=true;
      emit({
        type:'result',
        session_id:session,
        model:actualModel,
        is_error:false,
        result:'',
        stopReason:result?.stopReason,
        usage:u||turn.contextWindow!==undefined?{
          input_tokens:u?.inputTokens,
          output_tokens:u?.outputTokens,
          total_tokens:u?.totalTokens,
          cache_read_input_tokens:u?.cachedReadTokens,
          cache_creation_input_tokens:u?.cachedWriteTokens,
          thinking_tokens:u?.thoughtTokens,
          context_window:turn.contextWindow,
          context_used:turn.contextUsed,
        }:undefined,
      });
      keepWarm=!stopped&&activeConn.usable;
      return {exitCode:0};
    }catch(error){
      if(phase!=='written'&&!dispatchError)dispatchError=error;
      settleDispatch();
      const message=String((error as Error).message);
      stderr.write(message);
      emit({type:'result',is_error:true,result:message});
      return {exitCode:1};
    }finally{
      settleDispatch();
      try{
        if(conn){
          if(conn.turn===turn)conn.turn=undefined;
          if(keepWarm&&session)pool.release(session,conn);
          else if(session)await pool.forget(session,conn);
          else await conn.close();
        }
      }catch(error){
        stderr.write(String((error as Error).message));
        throw error;
      }finally{
        stdout.end();stderr.end();settled=true;
      }
    }
  })();

  const interrupt=async()=>{
    stopped=true;turn.stopped=true;
    if(session&&turn.promptStarted&&conn?.usable)conn.send({method:'session/cancel',params:{sessionId:session}});
    let timer:NodeJS.Timeout|undefined;
    await Promise.race([done,new Promise(resolve=>{timer=setTimeout(resolve,5000);timer.unref?.();})]).finally(()=>clearTimeout(timer));
    if(!settled&&conn){
      if(session)await pool.forget(session,conn);
      else await conn.close();
      await done;
    }
  };

  return {
    get pid(){return conn?.child?.pid;},
    stdout,
    stderr,
    promptDispatch:dispatch.promise,
    get steer(){return canSteer()?steer:undefined;},
    then:done.then.bind(done),
    interrupt,
    kill(){void interrupt();return true;},
  };
}
