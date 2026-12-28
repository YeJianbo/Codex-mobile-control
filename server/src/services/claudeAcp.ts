import {execa} from 'execa';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';


import path from 'node:path';
import {acpFileChanges} from './agentFileChanges.js';
import {attemptAcpPrompt,createAcpDispatch,type AcpDispatch} from './acpPromptDispatch.js';
import {subagentMcpServers,peerOnlyMcpServers,type AcpMcpServer} from './harnessAcp.js';
import type {PickerModel} from './modelCatalog.js';
import {agentChildEnvironment} from './agentChildEnv.js';
import {agyAcp,agyAcpExecutable,readAgyAcpCatalog,type AgyAcpPool} from './agyAcp.js';

export type OfficialAcpAgent='claude'|'antigravity';
export function officialAcpExecutable(agent:OfficialAcpAgent){
  if(agent==='claude'){
    const require=createRequire(import.meta.url);
    return {command:process.execPath,args:[require.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js')]};
  }
  return agyAcpExecutable();


}

const peerHookScript=fileURLToPath(new URL('../../scripts/claude-peer-hook.mjs',import.meta.url));
// UserPromptSubmit carries pending peer mail into the first model request like
// the Codex hook; PostToolUse does the same at tool boundaries without opening
// a turn. The thread id is the trusted gateway binding for this child.
function peerHookSettings(thread:string){
  const quote=(value:string)=>`"${value.replace(/"/g,'\\"')}"`;
  const command=`${quote(process.execPath)} ${quote(peerHookScript)} --thread ${thread}`;
  const entry={hooks:[{type:'command',command,timeout:20}]};
  return {hooks:{UserPromptSubmit:[entry],PostToolUse:[entry]}};
}

// Discover the authenticated ACP session's catalog without sending a prompt or
// loading an existing user session. Authentication failures stay unavailable.
export async function readOfficialAcpCatalog(agent:OfficialAcpAgent,cwd:string,launch:typeof execa=execa,terminate:typeof execa=execa):Promise<{models:PickerModel[];supportsImages?:boolean;supportsPlan?:boolean;supportsResume?:boolean;supportsSteer?:boolean;supportedCommands?:string[]}>{
  if(agent==='antigravity')return readAgyAcpCatalog(cwd,launch,terminate);
  const executable=officialAcpExecutable(agent);
  const child=launch(executable.command,executable.args,{cwd,env:agentChildEnvironment(agent),windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
  let sequence=0,exited=false,commands:string[]=[];
  let commandsArrived:()=>void=()=>{};
  const commandsReady=new Promise<void>(resolve=>{commandsArrived=resolve;});
  const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
  const send=(message:any)=>{if(child.stdin?.writable)child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');};
  const reader=createInterface({input:child.stdout!});
  child.stderr?.on('data',()=>{});
  reader.on('line',line=>{
    let message:any;try{message=JSON.parse(line);}catch{return;}
    if(message.method){
      if(message.method==='session/update'&&message.params?.update?.sessionUpdate==='available_commands_update'&&Array.isArray(message.params.update.availableCommands)){
        commands=message.params.update.availableCommands.filter((entry:any)=>typeof entry?.name==='string').map((entry:any)=>entry.name);
        commandsArrived();
      }
      if(message.id!==undefined)send({id:message.id,error:{code:-32601,message:'Catalog supplies no client services'}});
      return;
    }
    const waiter=pending.get(message.id);if(!waiter)return;
    pending.delete(message.id);clearTimeout(waiter.timer);
    if(message.error)waiter.reject(Error([-32000,-32001].includes(message.error.code)?'Claude ACP 尚未就绪，请在该 ACP 服务完成独立认证':`ACP 目录请求失败（${message.error.code}）`));
    else waiter.resolve(message.result);
  });
  void Promise.resolve(child).then(()=>{exited=true;for(const waiter of pending.values()){clearTimeout(waiter.timer);waiter.reject(Error('ACP 目录进程已退出'));}pending.clear();},()=>{exited=true;for(const waiter of pending.values()){clearTimeout(waiter.timer);waiter.reject(Error('ACP 目录进程无法启动'));}pending.clear();});
  const request=(method:string,params:any,timeout=20000)=>new Promise<any>((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error(`ACP ${method} 目录检查超时`));},timeout);pending.set(id,{resolve,reject,timer});send({id,method,params});});
  try{
    const init=await request('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},clientInfo:{name:'codex-mobile-control-catalog',version:'0.6.0'}});
    const state=await request('session/new',{cwd,mcpServers:[]});
    if(!state.sessionId)throw Error('ACP 未返回目录会话');
    if(!state.modes?.availableModes?.some((mode:any)=>mode.id==='default'))throw Error('ACP 未提供需要审批的默认权限模式');
    const options=state.configOptions||[],modelOption=options.find((option:any)=>option.category==='model'||option.id==='model');
    const flatten=(rows:any[]):any[]=>rows.flatMap(row=>Array.isArray(row.options)?flatten(row.options):[row]);
    const effortOf=(list:any[])=>{
      const option=list.find((item:any)=>item.category==='thought_level'||/^(effort|reasoning_effort)$/.test(item.id));
      return {levels:flatten(option?.options||[]).filter((entry:any)=>typeof entry.value==='string').map((entry:any)=>({reasoningEffort:entry.value})),current:option?.currentValue};
    };
    const models=flatten(modelOption?.options||[]);
    const entries=models.length?models:(state.models?.availableModels||[]).map((model:any)=>({value:model.modelId,name:model.name}));
    const current=modelOption?.currentValue||state.models?.currentModelId;
    if(!entries.length&&current)entries.push({value:current,name:current});
    const currentEffort=effortOf(options);
    // The adapter exposes effort levels only for the current model. Probe each
    // sibling by switching the model option and reading the rebuilt options,
    // then restore the original selection. Every probe is best-effort and the
    // whole loop stays inside a bounded budget.
    const effortByModel=new Map<string,{levels:{reasoningEffort:string}[];default?:string}>();
    if(current)effortByModel.set(current,{levels:currentEffort.levels,default:currentEffort.current});
    if(modelOption&&typeof current==='string'&&entries.length>1){
      const deadline=Date.now()+8000;
      for(const entry of entries){
        if(typeof entry.value!=='string'||!entry.value||entry.value===current||Date.now()>deadline)continue;
        try{
          const changed=await request('session/set_config_option',{sessionId:state.sessionId,configId:modelOption.id,value:entry.value},3000);
          const next=effortOf(changed?.configOptions||[]);
          effortByModel.set(entry.value,{levels:next.levels,default:next.current});
        }catch{/* keep the model entry, just without effort levels */}
      }
      try{await request('session/set_config_option',{sessionId:state.sessionId,configId:modelOption.id,value:current},3000);}catch{}
    }
    // The adapter emits available_commands_update right after setup; a short
    // bounded wait covers transports where it trails the session/new reply.
    if(!commands.length)await Promise.race([commandsReady,new Promise<void>(resolve=>setTimeout(resolve,1200))]);
    const result:PickerModel[]=entries.filter((entry:any)=>typeof entry.value==='string'&&entry.value).map((entry:any)=>{
      const effort=effortByModel.get(entry.value);
      return {model:`${agent}::${entry.value}`,displayName:`${agent==='claude'?'Claude':'Antigravity'} · ${entry.name||entry.value}`,supportedReasoningEfforts:effort?.levels||[],defaultReasoningEffort:effort?.default};
    });
    if(!result.length)throw Error('ACP 未返回可用模型目录');
    return {models:result,supportsImages:init?.agentCapabilities?.promptCapabilities?.image===true,
      supportsPlan:state.modes?.availableModes?.some((mode:any)=>mode.id==='plan')===true,
      supportsResume:init?.agentCapabilities?.loadSession===true,
      supportsSteer:init?._meta?.steering?.supported===true,
      ...(commands.length?{supportedCommands:commands}:{})};
  }finally{
    for(const waiter of pending.values())clearTimeout(waiter.timer);pending.clear();
    child.stdin?.end();reader.close();
    if(!exited){
      if(process.platform==='win32'&&child.pid){const result=await terminate('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,reject:false,timeout:10000});if(result.exitCode!==0&&!exited)throw Error('ACP 目录检查进程未能停止');}
      else child.kill();
    }
  }
}

// The transport is the upstream ACP implementation, not a prompt CLI wrapper.
export function officialAcp(options:{agent:OfficialAcpAgent;cwd:string;session?:string;model?:string;effort?:string;mode?:string;permission?:string;content:any[];approve:(params:any)=>Promise<boolean>;parentThreadId?:string;subagentMcp?:boolean;peerOnlyMcpThreadId?:string;peerProof?:string;peerHookThread?:string},launch:typeof execa=execa,terminate:typeof execa=execa,agyPool?:AgyAcpPool){
  if(options.agent==='antigravity')return agyAcp({...options,agent:'antigravity'},launch,terminate,agyPool);
  const executable=officialAcpExecutable(options.agent);
  const marker={CODEX_MOBILE_CONTROL_GATEWAY_LAUNCHED:'1'};
  const child=launch(executable.command,executable.args,{cwd:options.cwd,env:agentChildEnvironment(options.agent,{...marker,...(options.parentThreadId?{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:options.parentThreadId}:{})}),windowsHide:true,reject:false,buffer:false,stdin:'pipe'});
  const stdout=new PassThrough(),stderr=new PassThrough();
  let sequence=0,session=options.session,stopped=false,promptStarted=false,settled=false,steeringSupported=false;
  let config:any[]=[],actualModel:string|undefined,contextWindow:number|undefined,contextUsed:number|undefined;
  const dispatch=createAcpDispatch();let phase:AcpDispatch['phase']='not_started',dispatchError:unknown;
  const settleDispatch=()=>dispatch.settle({phase,...(dispatchError?{error:dispatchError}:{}),...(session?{session}:{}),...(actualModel!==undefined?{actualModel}:{})});
  const tools=new Map<string,any>(),completed=new Set<string>();
  const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:NodeJS.Timeout}>();
  const emit=(event:any)=>stdout.write(JSON.stringify(event)+'\n');
  const send=(message:any)=>{if(child.stdin?.writable)child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');};
  const request=(method:string,params:any,timeout=45000)=>new Promise<any>((resolve,reject)=>{const id=++sequence;const timer=timeout?setTimeout(()=>{pending.delete(id);reject(Error(`ACP ${method} 超时`));},timeout):undefined;pending.set(id,{resolve,reject,timer});send({id,method,params});});
  child.stderr?.on('data',()=>{}); // Upstream diagnostics may contain environment values; expose only structured errors.
  const reader=createInterface({input:child.stdout!});
  reader.on('line',line=>{
    let message:any;try{message=JSON.parse(line);}catch{return;}
    if(message.id!==undefined&&!message.method){const waiter=pending.get(message.id);if(!waiter)return;pending.delete(message.id);clearTimeout(waiter.timer);if(message.error)waiter.reject(Error(message.error.code===-32000||message.error.code===-32001?'ACP 无法创建或恢复会话，请检查该助手的认证状态':`ACP 请求失败（${message.error.code}）`));else waiter.resolve(message.result);return;}
    if(message.method==='session/request_permission'){
      const params={...message.params,toolCall:{...tools.get(message.params?.toolCall?.toolCallId),...message.params?.toolCall}};
      const respond=(accepted:boolean)=>{const choices=params.options||[],choice=choices.find((o:any)=>o.kind===(accepted?'allow_once':'reject_once'))||choices.find((o:any)=>String(o.kind).startsWith(accepted?'allow':'reject'));send({id:message.id,result:{outcome:choice?{outcome:'selected',optionId:choice.optionId}:{outcome:'cancelled'}}});};
      const workspaceEdit=params.toolCall?.kind==='edit'&&params.toolCall.locations?.length&&params.toolCall.locations.every((loc:any)=>{if(typeof loc.path!=='string')return false;const relative=path.relative(options.cwd,path.resolve(options.cwd,loc.path));return relative&&!relative.startsWith('..')&&!path.isAbsolute(relative);});
      if(stopped)respond(false);else if(options.permission==='full'||options.permission==='auto'&&workspaceEdit)respond(true);else void options.approve(params).then(respond,()=>respond(false));return;
    }
    if(message.id!==undefined&&message.method){send({id:message.id,error:{code:-32601,message:'Client service not supported'}});return;}
    if(message.method!=='session/update'||message.params?.sessionId!==session)return;
    const update=message.params.update;if(!update)return;
    if(update.sessionUpdate==='config_option_update')config=update.configOptions||config;
    if(update.sessionUpdate==='available_commands_update'&&Array.isArray(update.availableCommands)&&!message.params?._meta?.isReplay&&!update._meta?.isReplay){
      emit({type:'commands',commands:update.availableCommands.filter((entry:any)=>typeof entry?.name==='string').map((entry:any)=>entry.name)});
    }
    if(update.sessionUpdate==='session_info_update'&&typeof update.title==='string'&&!message.params?._meta?.isReplay&&!update._meta?.isReplay)emit({type:'system',session_title:update.title});
    if(!promptStarted||message.params?._meta?.isReplay)return;
    if(update.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text')emit({type:'assistant',message:{content:[{type:'text',text:update.content.text}]}});
    if(update.sessionUpdate==='agent_thought_chunk'&&update.content?.type==='text'&&update.content.text)emit({type:'assistant',message:{id:update.messageId||'reasoning',content:[{type:'thinking',thinking:update.content.text}]}});
    if(update.sessionUpdate==='plan'&&Array.isArray(update.entries))emit({type:'plan',entries:update.entries});
    if(update.sessionUpdate==='usage_update'){contextWindow=update.size;contextUsed=update.used;}
    if(update.sessionUpdate==='tool_call'||update.sessionUpdate==='tool_call_update'){
      const id=update.toolCallId,previous=tools.get(id),tool={...previous,...update};tools.set(id,tool);
      if(!previous||JSON.stringify([previous.title,previous.kind,previous.rawInput])!==JSON.stringify([tool.title,tool.kind,tool.rawInput]))emit({type:'assistant',message:{content:[{type:'tool_use',id,name:tool.title||tool.kind||'工具',input:tool.rawInput||{}}]}});
      if(['completed','failed'].includes(tool.status)&&!completed.has(id)){completed.add(id);emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:(tool.content||[]).map((c:any)=>c.type==='content'&&c.content?.type==='text'?c.content.text:'').filter(Boolean).join('\n'),is_error:tool.status==='failed',file_change:tool.status==='completed'?acpFileChanges(tool.content||[]):undefined}]}});}
    }
  });
  void Promise.resolve(child).then(result=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error(`ACP 进程退出（${result.exitCode}）`));}pending.clear();},()=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('ACP 进程无法启动'));}pending.clear();});
  const stopProcess=async()=>{if(child.exitCode!=null)return;if(process.platform==='win32'&&child.pid){const result=await terminate('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,reject:false});if(result.exitCode!==0&&child.exitCode==null)throw Error('ACP 子进程未能停止');}else child.kill();};
  const done=(async()=>{
    try{
      const init=await request('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},clientInfo:{name:'codex-mobile-control',version:'0.6.0'}});
      steeringSupported=init?._meta?.steering?.supported===true;
      if(session&&init.agentCapabilities?.loadSession!==true)throw Error('该 ACP 服务未声明恢复会话能力');
      if(options.content.some(c=>c.type==='image')&&init.agentCapabilities?.promptCapabilities?.image!==true)throw Error('该 ACP 服务未声明图片输入能力');
      const mcpServers:AcpMcpServer[]=options.peerOnlyMcpThreadId?peerOnlyMcpServers(options.peerOnlyMcpThreadId,undefined,options.peerProof):subagentMcpServers(options.parentThreadId,options.subagentMcp,options.peerProof);
      const hookMeta=options.peerHookThread?{_meta:{claudeCode:{options:{settings:peerHookSettings(options.peerHookThread)}}}}:{};
      const state=await request(session?'session/load':'session/new',{...(session?{sessionId:session}:{}),cwd:options.cwd,mcpServers,...hookMeta});session=session||state.sessionId;if(!session)throw Error('ACP 未返回会话 ID');config=state.configOptions||[];
      if(options.model&&options.model!=='default'){
        const modelOption=config.find(o=>o.category==='model'||o.id==='model');
        const changed=await request(modelOption?'session/set_config_option':'session/set_model',modelOption?{sessionId:session,configId:modelOption.id,value:options.model}:{sessionId:session,modelId:options.model});config=changed.configOptions||config;actualModel=options.model;
      }
      if(options.effort&&options.effort!=='default'){const effort=config.find(o=>o.category==='thought_level'||/^(effort|reasoning_effort)$/.test(o.id));if(!effort)throw Error('该 ACP 模型未提供思考强度设置');const changed=await request('session/set_config_option',{sessionId:session,configId:effort.id,value:options.effort});if(changed.configOptions?.find((o:any)=>o.id===effort.id)?.currentValue!==options.effort)throw Error('ACP 未确认思考强度设置');config=changed.configOptions;}
      const wanted=options.mode==='plan'?'plan':options.permission==='full'?'bypassPermissions':options.permission==='auto'?'acceptEdits':'default';
      const modes=state.modes?.availableModes||[];
      const selected=modes.find((m:any)=>m.id===wanted);
      if(selected)await request('session/set_mode',{sessionId:session,modeId:selected.id});
      else throw Error(`ACP 未提供所需权限模式：${wanted}`);
      emit({type:'system',session_id:session,model:actualModel});if(stopped)return {exitCode:0};
      promptStarted=true;
      const attempt=attemptAcpPrompt(child.stdin,++sequence,{sessionId:session,prompt:options.content.map(c=>c.type==='image'?{type:'image',mimeType:c.source.media_type,data:c.source.data}:c)},pending,'ACP');
      phase=attempt.phase;dispatchError=attempt.error;settleDispatch();
      const result=await attempt.request;
      if(result.stopReason==='cancelled'&&!stopped)throw Error('ACP 任务已被取消');
      const u=result.usage||result._meta?.usage;
      emit({type:'result',session_id:session,model:actualModel,is_error:false,result:'',stopReason:result.stopReason,usage:u||contextWindow?{input_tokens:u?.inputTokens||0,output_tokens:u?.outputTokens||0,total_tokens:u?.totalTokens,cache_read_input_tokens:u?.cachedReadTokens||0,context_window:contextWindow,context_used:contextUsed}:undefined});return {exitCode:0};
    }catch(error){if(phase!=='written'&&!dispatchError)dispatchError=error;settleDispatch();const message=String((error as Error).message);stderr.write(message);emit({type:'result',is_error:true,result:message});return {exitCode:1};}
    finally{settleDispatch();child.stdin?.end();try{await stopProcess();await Promise.resolve(child).catch(()=>{});}finally{reader.close();stdout.end();stderr.end();settled=true;}}
  })();
  const interrupt=async()=>{stopped=true;if(session&&promptStarted)send({method:'session/cancel',params:{sessionId:session}});let timer:NodeJS.Timeout|undefined;await Promise.race([done,new Promise(resolve=>{timer=setTimeout(resolve,5000);})]).finally(()=>clearTimeout(timer));if(!settled){await stopProcess();await done;}};
  // `_session/steering` injects into the running turn (adapter 0.90+). The
  // capability is advertised in the initialize response; older adapters keep
  // the method absent so callers report the turn as not steerable. The
  // promptRequired idle behavior keeps an idle race host-owned instead of
  // letting the adapter start a turn this gateway would not be tracking.
  const canSteer=()=>steeringSupported&&Boolean(session)&&promptStarted&&!settled&&!stopped;
  const steer=async(prompt:string,images:{mimeType:string;data:string}[]=[])=>{
    if(!steeringSupported)throw Error('当前 Claude ACP 不支持运行中引导');
    if(!canSteer())throw Error('当前轮次不可引导');
    const content=[{type:'text',text:prompt},...images.map(image=>({type:'image',mimeType:image.mimeType,data:image.data}))];
    const result=await request('_session/steering',{sessionId:session,prompt:content,_meta:{steering:{idleBehavior:'promptRequired'}}},30000);
    if(result?.outcome==='injected')return;
    throw Error(result?.outcome==='promptRequired'?'当前轮次不可引导':'运行中引导未确认');
  };
  return {get pid(){return child.pid;},stdout,stderr,promptDispatch:dispatch.promise,then:done.then.bind(done),interrupt,canSteer,steer,kill(){void interrupt();return true;}};
}
