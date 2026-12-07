import {readFile} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {subagentPanelHtml} from './cross-harness-panel.mjs';
import {openSubagentPanel,panelVersion} from './cross-harness-panel-launcher.mjs';

const maximumResponseBytes=2*1024*1024;
const defaultCertificatePath=home=>path.join(home,'certs','gateway-cert.pem');

async function gatewayConfig(signal){
  const home=process.env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control');
  let config;
  try{config=JSON.parse(await readFile(path.join(home,'server.json'),{encoding:'utf8',signal}));}
  catch{signal?.throwIfAborted();throw Error('找不到本机网关配置，请先启动 Codex Mobile Control Gateway');}
  if(typeof config.token!=='string'||!config.token||!Number.isInteger(config.port)||config.port<1||config.port>65535)
    throw Error('本机网关配置不完整');
  const secure=config.https?.enabled===true;
  let agent;
  if(secure){
    const certPath=path.resolve(config.https?.certPath||defaultCertificatePath(home));
    let ca;
    try{ca=await readFile(certPath,{signal});}
    catch{signal?.throwIfAborted();throw Error('读取本机网关证书失败，未关闭 HTTPS 证书校验');}
    agent=new https.Agent({ca});
  }
  return {base:new URL(`${secure?'https':'http'}://127.0.0.1:${config.port}`),token:config.token,agent};
}

async function requestGateway(method,pathname,body,timeoutMs=45000,outerSignal){
  const deadline=AbortSignal.timeout(timeoutMs);
  const signal=outerSignal?AbortSignal.any([deadline,outerSignal]):deadline;
  const config=await gatewayConfig(signal),target=new URL(pathname,config.base);
  signal.throwIfAborted();
  if(target.origin!==config.base.origin)throw Error('网关请求只能访问本机回环地址');
  const payload=body===undefined?undefined:Buffer.from(JSON.stringify(body));
  const transport=config.base.protocol==='https:'?https:http;
  return new Promise((resolve,reject)=>{
    let settled=false;
    const finish=(error,value)=>{if(settled)return;settled=true;signal.removeEventListener('abort',onAbort);config.agent?.destroy();if(error)reject(error);else resolve(value);};
    const req=transport.request(target,{method,agent:config.agent,headers:{authorization:`Bearer ${config.token}`,...(payload?{'content-type':'application/json','content-length':String(payload.byteLength)}:{})}},res=>{
      const chunks=[];let size=0;
      res.on('data',chunk=>{size+=chunk.length;if(size>maximumResponseBytes){req.destroy(Error('网关响应超过大小限制'));return;}chunks.push(chunk);});
      res.on('end',()=>{
        let value;
        try{value=JSON.parse(Buffer.concat(chunks).toString('utf8'));}
        catch{return finish(Error('网关返回了无效响应'));}
        if((res.statusCode||500)<200||(res.statusCode||500)>=300){
          const message=value?.error||value?.message||`网关请求失败（HTTP ${res.statusCode}）`;
          return finish(Error(String(message).slice(0,500)));
        }
        finish(undefined,value);
      });
      res.on('error',error=>finish(Error(`读取网关响应失败：${error.message}`)));
      res.on('close',()=>{if(!res.complete)finish(Error('网关响应在返回完整结果前断开'));});
    });
    const onAbort=()=>{finish(Error('本机网关请求超时或已取消'));req.destroy();};
    req.on('error',error=>finish(Error(`连接本机网关失败：${error.message}`)));
    signal.addEventListener('abort',onAbort,{once:true});
    if(payload)req.write(payload);
    req.end();
  });
}

function parentThreadId(extra,env=process.env,agyPlugin=false){
  const environment=typeof env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID==='string'?env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID.trim():'';
  const metadata=typeof extra?._meta?.threadId==='string'?extra._meta.threadId.trim():'';
  if(environment&&metadata&&environment!==metadata)throw Error('MCP 会话与网关绑定的父会话不一致');
  // Gateway-launched CLI turns already have an authoritative parent binding.
  // The standalone AGY plugin uses the calling conversation, not its root.
  const conversation=agyPlugin?extra?._meta?.['antigravity.google/conversation_id']:undefined;
  const parent=metadata||environment||(z.string().uuid().safeParse(conversation).success?`antigravity-${conversation.toLowerCase()}`:'');
  if(!parent||parent.length>256||/[\u0000-\u001f]/.test(parent))
    throw Error('当前 Harness 没有可信的父会话绑定；请从网关托管会话或 Codex 桌面会话调用');
  return parent;
}

const taskFields=task=>({
  taskId:task.id,
  childId:task.childId||undefined,
  turnId:task.turnId||undefined,
  execution:task.execution||'direct',
  ...(task.schedule?{schedule:task.schedule}:{}),
  harness:/^(?:claude|grok|deepseek|hermes|opencode|antigravity|pi|zcode|commandcode|acp)::/.test(task.model||'')?task.model.split('::',1)[0]:'codex',
  model:task.model,
  effort:task.effort||undefined,
  readOnly:task.accessMode==='read',
  state:task.state,
  result:task.result||'',
  error:task.error||undefined,
  createdAt:task.createdAt,
  rounds:task.rounds,
  // Observation hint from real child execution events; absent until the gateway
  // has evidence for the round it currently reports as running.
  ...(task.lastActivityAt?{lastActivityAt:task.lastActivityAt}:{}),
  ...(task.activityStale?{activityStale:true}:{}),
  ...(task.parentNotification?{parentNotification:task.parentNotification}:{}),
  policy:task.taskPolicy?JSON.parse(task.taskPolicy):undefined,
  // Real values from the child session; absent when the harness has not reported them.
  ...(task.actualModel?{actualModel:task.actualModel}:{}),
  ...(task.usage?{usage:task.usage}:{}),
});
const encode=value=>encodeURIComponent(value);
const result=value=>({content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value});
const failure=error=>({content:[{type:'text',text:error instanceof Error?error.message:String(error)}],isError:true});

export function createCrossHarnessMcpServer({api=requestGateway,env=process.env,consoleBase,panel=api===requestGateway?openSubagentPanel:false,dispatchTimeoutMs=20000,agyPlugin=false}={}){
  const server=new McpServer({name:'codex-mobile-control-subagents',version:panelVersion});
  const tool=(name,description,inputSchema,handler,options={})=>server.registerTool(name,{description,inputSchema,annotations:{readOnlyHint:/_(models|roles|list|status|wait|view)$/.test(name),openWorldHint:false},...options},async(args,extra)=>{
    try{return result(await handler(args,extra));}
    catch(error){return failure(error);}
  });
  const boundParent=async(extra,request=api)=>{
    if(!env.CODEX_MOBILE_CONTROL_PARENT_REQUEST_ID)return parentThreadId(extra,env,agyPlugin);
    const response=await request('GET',`/api/assistant-tasks/${encode(env.CODEX_MOBILE_CONTROL_PARENT_REQUEST_ID)}`);
    const threadId=response.request?.threadId;
    if(!threadId)throw Error('父会话提交仍未完成绑定，请稍后重试');
    return parentThreadId(extra,{...env,CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:threadId});
  };
  const scopedPath=(taskId,parent)=>`/api/cross-harness/tasks/${encode(taskId)}?parentId=${encode(parent)}`;
  const getTask=async(taskId,parent,timeout,consume=true,request=api)=>{
    if(!z.string().uuid().safeParse(taskId).success)throw Error('子任务 ID 无效');
    const response=await request('GET',`${scopedPath(taskId,parent)}${consume?'':'&consume=0'}`,undefined,timeout);
    const task=response.task;
    if(!task||task.parentId!==parent)throw Error('子任务不存在或不属于当前会话');
    return task;
  };
  const pendingApprovals=async task=>{
    if(!task.childId)return [];
    const response=await api('GET',`/api/approvals?threadId=${encode(task.childId)}`);
    return (response.approvals||[]).filter(row=>row.threadId===task.childId&&row.status==='pending');
  };
  const present=async(task,signal)=>{
    let base=consoleBase;
    if(!base&&task.childId)try{base=(await gatewayConfig(signal)).base.href;}catch{/* Injected/offline clients retain structured task data. */}
    return {...taskFields(task),...(task.state==='waiting_approval'?{approvals:await pendingApprovals(task)}:{}),...(base&&task.childId?{consoleUrl:new URL(`/console#thread=${encode(task.childId)}`,base).href}:{})};
  };
  const dispatchTool=async(id,extra,run)=>{
    const deadline=new AbortController();
    const signal=extra?.signal?AbortSignal.any([deadline.signal,extra.signal]):deadline.signal;
    let submitted=false,abort;
    const stopped=new Promise((_,reject)=>{
      abort=()=>reject(Error(submitted
        ?`派发等待已结束，网关是否收件待确认。使用同一个 clientRequestId 重试：${id}`
        :'派发准备超时或已取消，尚未提交子任务'));
      if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
    });
    const timer=setTimeout(()=>deadline.abort(),dispatchTimeoutMs);
    const request=(method,route,body)=>{
      signal.throwIfAborted();
      if(method==='POST')submitted=true;
      return api(method,route,body,dispatchTimeoutMs,signal);
    };
    try{return await Promise.race([stopped,Promise.resolve().then(()=>{signal.throwIfAborted();return run(request,signal);})]);}
    finally{clearTimeout(timer);signal.removeEventListener('abort',abort);}
  };
  const panelUri='ui://cross-harness/tasks.html';
  server.registerResource('subagent-panel',panelUri,{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:panelUri,mimeType:'text/html;profile=mcp-app',text:subagentPanelHtml,_meta:{ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}}}}]}));
  const list=async extra=>{
    const parent=await boundParent(extra),query=new URLSearchParams({parentId:parent});
    const response=await api('GET',`/api/cross-harness/tasks?${query}`);
    return {tasks:await Promise.all((response.tasks||[]).filter(task=>task.parentId===parent).map(present))};
  };

  tool('cross_harness_models','列出网关当前可用的其他 Harness 模型及思考等级；dispatch 表示该模型当前能否真正派发统一子任务。',{refresh:z.boolean().optional()},async({refresh})=>{
    const catalog=await api('GET',`/api/cross-harness/models${refresh?'?refresh=1':''}`);
    const blockedByHarness=new Map();
    for(const model of (catalog.models||[]))if(model.available===true&&model.dispatch?.available===false&&!blockedByHarness.has(model.harness))blockedByHarness.set(model.harness,model.dispatch.reason||'不支持统一层派发');
    return {models:(catalog.models||[]).filter(model=>model.available===true&&model.dispatch?.available!==false).map(model=>({
      harness:model.harness,model:model.model,name:model.displayName,provider:model.providerName,
      contextWindow:model.contextWindow,defaultEffort:model.defaultReasoningEffort,
      reasoningEfforts:(model.supportedReasoningEfforts||[]).map(level=>level.reasoningEffort),
      dispatch:model.dispatch??{available:true},
    })),blockedHarnesses:[...blockedByHarness.entries()].map(([harness,reason])=>({harness,reason}))};
  });

  tool('cross_harness_list','列出当前父会话创建的跨 Harness 子任务。',{},async(_args,extra)=>{
    return list(extra);
  });
  tool('cross_harness_view','在聊天内嵌子代理面板，展示进度、实际模型、用量和结果，支持继续、停止、收起。只有宿主无法渲染或用户明确需要浏览器时才指定 mode:browser 获取备用 viewUrl。',{taskId:z.string().uuid().optional(),mode:z.enum(['embedded','browser']).default('embedded')},async({taskId,mode},extra)=>{
    const parent=await boundParent(extra);
    const data=taskId?{tasks:[await present(await getTask(taskId,parent))]}:await list(extra);
    if(mode!=='browser'||!panel)return data;
    try{return {...data,...await panel(parent,taskId)};}
    catch(error){return {...data,viewError:String(error.message||error)};}
  },{title:'子代理',annotations:{readOnlyHint:true},_meta:{ui:{resourceUri:panelUri}}});
  tool('cross_harness_roles','列出用户配置的子代理模型、思考强度与用途备注；根据备注选择配置，将 id 作为 cross_harness_start 的 role 调用。',{},async()=>{
    const {roles=[]}=await api('GET','/api/cross-harness/roles');
    return {roles:roles.map(role=>({id:role.id,name:role.name,model:role.model,effort:role.effort,notes:role.notes||''}))};
  });

  tool('cross_harness_start','委派独立子任务。子会话看不到父会话聊天记录。默认继承父会话权限，approval、readOnly 和 writablePaths 可进一步收窄。有完成回调时继续互不冲突的工作，收到结果后核验。响应丢失后用相同 clientRequestId 重试。',{
    model:z.string().min(1).max(512).optional(),effort:z.string().max(80).optional(),
    text:z.string().trim().min(1).max(200000).describe('写清目标和分工。调查任务给出现象、已有证据与范围，要求返回调用链、文件位置和待证实项。修复任务给出期望行为、负责文件与验收条件，要求回报具体改动和实际验证。只附本任务需要的背景。'),
    role:z.string().max(64).optional(),
    approval:z.enum(['ask','auto','full']).optional().describe('审批方式。ask 逐项审批，auto 自动检查可验证的操作，full 常规操作无需再次确认。受父权限上限约束。'),
    readOnly:z.boolean().optional(),writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional(),
    clientRequestId:z.string().min(1).max(160).optional(),
    execution:z.enum(['direct','native-schedule']).optional(),
  },async({model,effort,text,role,approval,readOnly,writablePaths,clientRequestId,execution},extra)=>{
    const id=clientRequestId||randomUUID();
    return dispatchTool(id,extra,async(request,signal)=>{
      const parent=await boundParent(extra,request),catalog=await request('GET','/api/cross-harness/models');
      if(!model&&role){const response=await request('GET','/api/cross-harness/roles');model=response.roles?.find(entry=>entry.id===role)?.model;}
      if(!model)throw Error('请选择模型，或使用已指定模型的角色');
      const selected=(catalog.models||[]).find(row=>row.model===model&&row.available===true);
      if(!selected)throw Error('模型当前不可用，请刷新模型目录');
      const dispatch=selected.dispatch??{available:true};
      if(!dispatch.available)throw Error(String(dispatch.reason||'该模型当前不支持统一子任务派发'));
      if(effort&&!selected.supportedReasoningEfforts?.some(level=>level.reasoningEffort===effort))throw Error('此模型不支持所选思考等级');
      if(execution==='native-schedule'&&selected.harness!=='zcode')throw Error('原生定时通道仅用于 ZCode 子代理');
      const response=await request('POST','/api/cross-harness/tasks',{id,parentId:parent,model,effort,text,role,approval,readOnly,writablePaths,execution});
      if(response.task?.parentId!==parent)throw Error('网关返回的子任务没有绑定到当前会话');
      return present(response.task,signal);
    });
  },{title:'派发子代理',_meta:{ui:{resourceUri:panelUri}}});

  tool('cross_harness_status','读取当前会话名下某个子任务的状态与最近结果。适用于查看完整结果、处理审批、排查回调异常或回应状态查询。',{taskId:z.string().uuid()},async({taskId},extra)=>{
    const parent=await boundParent(extra);return present(await getTask(taskId,parent));
  });

  tool('cross_harness_wait','当前步骤依赖子任务结果且暂时无法通过回调取得时，可等待最多 30 秒并读取最新状态。',{
    taskId:z.string().uuid(),timeoutMs:z.number().int().min(1).max(30000).default(15000),
  },async({taskId,timeoutMs},extra)=>{
    const parent=await boundParent(extra);await getTask(taskId,parent,undefined,false);
    const query=new URLSearchParams({parentId:parent,timeoutMs:String(timeoutMs)});
    const response=await api('GET',`/api/cross-harness/tasks/${encode(taskId)}/wait?${query}`,undefined,timeoutMs+10000);
    if(response.task?.parentId!==parent)throw Error('子任务不存在或不属于当前会话');
    return present(response.task);
  });

  tool('cross_harness_followup','继续同一个已结束的子会话，复用它已有的历史。有完成回调时继续互不冲突的工作。响应丢失后用相同 clientRequestId 重试。',{
    taskId:z.string().uuid(),text:z.string().trim().min(1).max(200000).describe('只写本轮改动、还要做什么和验收标准有何变化。父会话新增的关键证据也写进交接。'),
    approval:z.enum(['ask','auto','full']).optional(),
    readOnly:z.boolean().optional(),writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional(),clientRequestId:z.string().min(1).max(160).optional(),
  },async({taskId,text,approval,readOnly,writablePaths,clientRequestId},extra)=>{
    const id=clientRequestId||randomUUID();
    return dispatchTool(id,extra,async(request,signal)=>{
      const parent=await boundParent(extra,request);await getTask(taskId,parent,undefined,false,request);
      const response=await request('POST',`/api/cross-harness/tasks/${encode(taskId)}/followup`,{id,parentId:parent,text,approval,readOnly,writablePaths});
      if(response.task?.parentId!==parent)throw Error('子任务不存在或不属于当前会话');
      return present(response.task,signal);
    });
  });

  tool('cross_harness_stop','停止当前会话名下正在运行的子任务。',{taskId:z.string().uuid()},async({taskId},extra)=>{
    const parent=await boundParent(extra);await getTask(taskId,parent,undefined,false);
    const response=await api('POST',`/api/cross-harness/tasks/${encode(taskId)}/stop`,{parentId:parent},45000);
    if(response.task?.parentId!==parent)throw Error('子任务不存在或不属于当前会话');
    return present(response.task);
  });

  tool('cross_harness_approval','处理当前子任务的待审批请求。',{
    taskId:z.string().uuid(),approvalId:z.string().min(1).max(512),decision:z.enum(['accept','decline']),
    answers:z.record(z.string(),z.object({answers:z.array(z.string().trim().min(1).max(20000)).length(1)})).optional(),
  },async({taskId,approvalId,decision,answers},extra)=>{
    const parent=await boundParent(extra),task=await getTask(taskId,parent,undefined,false);
    const approval=(await pendingApprovals(task)).find(row=>row.id===approvalId);
    if(!approval)throw Error('审批已处理或不属于当前子任务');
    if(approval.approvalType==='question'&&decision==='accept'){
      if(!answers)throw Error('请填写问题的回答');
      await api('POST',`/api/approvals/${encode(approvalId)}/answer`,{threadId:task.childId,answers});
    }else await api('POST',`/api/approvals/${encode(approvalId)}/resolve`,{decision});
    return present(await getTask(taskId,parent,undefined,false));
  },{_meta:{ui:{visibility:['app']}}});

  tool('cross_harness_archive','从当前父会话的活动子任务列表移除已结束任务，保留原生会话历史和用量。',{taskId:z.string().uuid()},async({taskId},extra)=>{
    const parent=await boundParent(extra);await getTask(taskId,parent,undefined,false);
    await api('POST',`/api/cross-harness/tasks/${encode(taskId)}/hide`,{parentId:parent});
    return {taskId,archived:true};
  });
  return server;
}

export {parentThreadId};

if(!process.argv.includes('--serve')&&process.argv[1]&&path.resolve(fileURLToPath(import.meta.url))===path.resolve(process.argv[1])){
  if(process.argv.includes('--view')){
    const parent=parentThreadId(undefined,{...process.env,CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:process.env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID||process.env.CODEX_THREAD_ID});
    await requestGateway('GET','/api/cross-harness/tasks?'+new URLSearchParams({parentId:parent,consume:'0'}));
    const taskId=process.argv[process.argv.indexOf('--view')+1];
    if(taskId&&!z.string().uuid().safeParse(taskId).success)throw Error('子任务 ID 无效');
    if(taskId){const response=await requestGateway('GET',`/api/cross-harness/tasks/${encode(taskId)}?parentId=${encode(parent)}&consume=0`);if(response.task?.parentId!==parent)throw Error('子任务不属于当前聊天');}
    console.log(JSON.stringify(await openSubagentPanel(parent,taskId)));
  }else{
    const server=createCrossHarnessMcpServer({agyPlugin:process.argv.includes('--agy-plugin')});
    await server.connect(new StdioServerTransport());
  }
}
