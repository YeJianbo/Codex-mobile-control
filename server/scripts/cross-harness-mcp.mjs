import os from 'node:os';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {gatewayConfig,requestGateway} from './cross-harness-gateway.mjs';
import {PeerProofStore} from '../dist/services/peerProofStore.js';
import {codexParentDelegation} from '../dist/services/subagentThreads.js';
import {subagentPanelHtml} from './cross-harness-panel.mjs';
import {openSubagentPanel,panelVersion} from './cross-harness-panel-launcher.mjs';

// The gateway request rules (config, bearer token, absolute 45s deadline,
// loopback-only target, HTTPS CA pinning) live in cross-harness-gateway.mjs so the
// Pi peer extension can share exactly the same entry instead of copying it.
export {gatewayConfig};

// A shared MCP process can serve multiple threads, and a thread can switch
// models. Read the caller at catalog time, never the default or a target model.
function parentDelegation(extra,env,agyPlugin){
  if(env.CODEX_MOBILE_CONTROL_PARENT_REQUEST_ID)return {mode:'worker'};
  if(agyPlugin)return {mode:'explicit'};
  let db;
  try{
    const id=parentThreadId(extra,env);
    if(!z.string().uuid().safeParse(id).success)return {mode:'explicit'};
    db=new DatabaseSync(path.join(env.CODEX_HOME||path.join(os.homedir(),'.codex'),'state_5.sqlite'),{readOnly:true});
    const row=db.prepare('SELECT model,source,thread_source FROM threads WHERE id=?').get(id);
    return codexParentDelegation(row);
  }catch{
    // Older or unavailable indexes cannot establish proactive delegation.
    return {mode:'explicit'};
  }finally{db?.close();}
}

function parentThreadId(extra,env=process.env,agyPlugin=false){
  const environment=typeof env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID==='string'?env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID.trim():'';
  const metadata=typeof extra?._meta?.threadId==='string'?extra._meta.threadId.trim():'';
  if(environment&&metadata&&environment!==metadata)throw Error('MCP 会话与网关绑定的父会话不一致');
  // Gateway-launched CLI turns already have an authoritative parent binding.
  // The standalone AGY plugin uses the calling conversation, not its root.
  const conversation=agyPlugin?extra?._meta?.['antigravity.google/conversation_id']:undefined;
  // Claude Desktop's local Claude Code sessions expose their desktop host
  // session in the child environment; the gateway indexes that session as
  // claude-desktop-<uuid> (local_ is the desktop's own prefix). It is only a
  // fallback: a gateway-injected binding above always wins.
  const desktopHost=typeof env.CLAUDE_CODE_HOST_SESSION_ID==='string'&&/^local_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(env.CLAUDE_CODE_HOST_SESSION_ID.trim());
  const desktop=desktopHost?`claude-desktop-${desktopHost[1].toLowerCase()}`:'';
  const parent=metadata||environment||desktop||(z.string().uuid().safeParse(conversation).success?`antigravity-${conversation.toLowerCase()}`:'');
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
  ...(task.name?{name:task.name}:{}),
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
  ...(task.queueReason?{queueReason:task.queueReason}:{}),
  ...(task.queuePosition!==undefined&&task.queuePosition!==null?{queuePosition:task.queuePosition}:{}),
  ...(task.queuedAt?{queuedAt:task.queuedAt}:{}),
  ...(task.batchId?{batchId:task.batchId}:{}),
  ...(task.key?{key:task.key}:{}),...(Array.isArray(task.dependsOn)&&task.dependsOn.length?{dependsOn:task.dependsOn}:{}),...(task.afterTaskId?{afterTaskId:task.afterTaskId}:{}),
  ...(task.parentNotification?{parentNotification:task.parentNotification}:{}),
  ...(task.queueReason?{queueReason:task.queueReason}:{}),
  ...(task.queuePosition!==undefined&&task.queuePosition!==null?{queuePosition:task.queuePosition}:{}),
  ...(task.queuedAt?{queuedAt:task.queuedAt}:{}),
  policy:task.taskPolicy?JSON.parse(task.taskPolicy):undefined,
  // Real values from the child session; absent when the harness has not reported them.
  ...(task.actualModel?{actualModel:task.actualModel}:{}),
  ...(task.usage?{usage:task.usage}:{}),
  ...(task.reuse?{reuse:task.reuse}:{}),
  ...(task.version?{version:task.version}:{}),
  ...(task.roundId?{roundId:task.roundId}:{}),
  ...(task.unchanged?{unchanged:true}:{}),
  ...(task.waitGuidance?{waitGuidance:task.waitGuidance}:{}),
  ...(typeof task.resultSummary==='string'?{resultSummary:task.resultSummary,resultTruncated:!!task.resultTruncated,resultChars:task.resultChars??0,files:task.files||[],evidence:task.evidence||[],references:task.references||[]}:{}),
});
// Query budget for parent-agent reads: a ~250-char conclusion plus capped
// file/evidence/reference lists, no result/policy/round bulk and no log
// excerpts. The gateway route compacts when asked; this local pass keeps
// the same shape against a gateway that returns the full payload.
const compactResultLimit=250,compactFileLimit=8,compactRefLimit=4;
const compactTerminalStates=new Set(['completed','failed','interrupted','cancelled']);
const boundedText=(value,limit=compactResultLimit)=>{const text=typeof value==='string'?value:'';const chars=[...text].length;return{text:[...text].slice(0,limit).join(''),truncated:chars>limit,chars};};
const compactRefs=text=>{
  const clean=value=>value.replace(/[),.;]+$/,'').slice(0,200);
  const collect=(pattern,limit)=>{const out=[];for(const match of text.matchAll(pattern)){const value=clean(match[0]);if(value&&!out.includes(value))out.push(value);if(out.length>=limit)break;}return out;};
  return {files:collect(/(?:[A-Za-z]:[\\/][^\s'"`<>]+|[\w.%/-]+\.[A-Za-z0-9]{1,12}(?::\d+)?)/g,compactFileLimit),evidence:collect(/[\w.%/-]+\.[A-Za-z0-9]{1,12}:\d+/g,compactRefLimit),references:collect(/https?:\/\/[^\s'"`<>]+/g,compactRefLimit)};
};
const localTaskVersion=task=>compactTerminalStates.has(task.state)?createHash('sha256').update(JSON.stringify([task.state,typeof task.result==='string'?task.result:'',task.error||''])).digest('hex').slice(0,16):undefined;
const compactTaskFields=task=>{
  if(task&&typeof task.resultSummary==='string'){
    return {
      taskId:task.id,childId:task.childId||undefined,turnId:task.turnId||undefined,execution:task.execution||'direct',
      harness:/^(?:claude|grok|deepseek|hermes|opencode|antigravity|pi|zcode|commandcode|acp)::/.test(task.model||'')?task.model.split('::',1)[0]:'codex',
      model:task.model,...(task.name?{name:task.name}:{}),effort:task.effort||undefined,readOnly:task.accessMode==='read',
      ...(task.verification?{verification:task.verification}:{}),...(task.acceptanceHint?{acceptanceHint:task.acceptanceHint}:{}),
      state:task.state,detail:'compact',resultSummary:task.resultSummary,resultTruncated:!!task.resultTruncated,resultChars:task.resultChars??0,
      files:Array.isArray(task.files)?task.files.slice(0,compactFileLimit):[],evidence:Array.isArray(task.evidence)?task.evidence.slice(0,compactRefLimit):[],references:Array.isArray(task.references)?task.references.slice(0,compactRefLimit):[],
      ...(task.version?{version:task.version}:{}),...(task.roundId?{roundId:task.roundId}:{}),...(task.unchanged?{unchanged:true}:{}),
      error:task.error||undefined,createdAt:task.createdAt,
      ...(task.lastActivityAt?{lastActivityAt:task.lastActivityAt}:{}),...(task.activityStale?{activityStale:true}:{}),
      ...(task.queueReason?{queueReason:task.queueReason}:{}),...(task.queuePosition!==undefined&&task.queuePosition!==null?{queuePosition:task.queuePosition}:{}),...(task.queuedAt?{queuedAt:task.queuedAt}:{}),
      ...(task.batchId?{batchId:task.batchId}:{}),...(task.key?{key:task.key}:{}),...(Array.isArray(task.dependsOn)&&task.dependsOn.length?{dependsOn:task.dependsOn}:{}),...(task.afterTaskId?{afterTaskId:task.afterTaskId}:{}),
      ...(task.actualModel?{actualModel:task.actualModel}:{}),...(task.usage?{usage:task.usage}:{}),...(task.schedule?{schedule:task.schedule}:{}),...(task.reuse?{reuse:task.reuse}:{}),
      ...(task.parentNotification?{parentNotification:task.parentNotification}:{}),...(task.waitGuidance?{waitGuidance:task.waitGuidance}:{}),
    };
  }
  const base=taskFields(task),fullResult=typeof task.result==='string'?task.result:'',summary=boundedText(fullResult),refs=compactRefs(fullResult);
  const version=task.version||localTaskVersion(task),roundId=task.roundId||(Array.isArray(task.rounds)&&task.rounds.length?task.rounds[task.rounds.length-1]?.id:undefined);
  const {result:_result,rounds:_rounds,policy:_policy,...rest}=base;
  const errorSummary=task.error?boundedText(String(task.error)):undefined;
  return {...rest,detail:'compact',...(errorSummary?{error:errorSummary.text}:{}),resultSummary:summary.text,resultTruncated:summary.truncated,resultChars:summary.chars,files:refs.files,evidence:refs.evidence,references:refs.references,...(roundId?{roundId}:{}),...(version?{version}:{})};
};
const encode=value=>encodeURIComponent(value);
const result=value=>({content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value});
const failure=error=>({content:[{type:'text',text:error instanceof Error?error.message:String(error)}],isError:true});
// Gateway proof rejection reaches this process as a plain Error: the shared
// request helper keeps only the gateway's message ('会话证明无效' for HTTP
// 403) and drops the status code, so accept the message form as well as a
// statusCode/status property from injected api implementations.
const isProofFailure=error=>{
  const status=(typeof error==='object'&&error)?(error.statusCode??error.status):undefined;
  const message=error instanceof Error?error.message:String((typeof error==='object'&&error)?(error.message??''):error??'');
  return (status===undefined||status===403)&&/会话证明无效|缺少有效的会话证明/.test(message);
};

export function createCrossHarnessMcpServer({api=requestGateway,env=process.env,consoleBase,panel=api===requestGateway?openSubagentPanel:false,dispatchTimeoutMs=20000,agyPlugin=false,peerOnly=false,peerProofFile,enableUiApproval=false,desktopHost=false}={}){
  const server=new McpServer(
    {name:'codex-mobile-control-subagents',version:panelVersion},
    {instructions:'看本轮 [CMC parentDelegation]：worker 禁止再派发；explicit 默认自己完成、不主动派发；auto 为 Astra 主控。复杂调查、代码实现、持续执行和独立复核默认主动委派，无需用户提醒。先按工作区的模块或独立交付目标定长期分工。一次交给同一执行者完整目标、范围、验收条件及已知后续，允许它连续完成定位、实现和局部自验。收到回执先续派同一工作线，确有独立目标再新建，共享构建由主控串行安排。主控负责决策、协调和验收，按差异和证据定点核验，返工交原执行者。主控直接处理沟通、已知位置的简单操作、网关编译、集成验证、已授权部署及用户指定自行完成的工作。按工作线合并同源事项，独立目标才并行。同一批次成员填写稳定 workstream，后续同名自动沿用已结束的会话；也可直接用原 taskId。达到运行并发上限时优先续派有后续的原执行者，独立工作按依赖分波，只传变化和新增证据；parentContext 仅给新建成员，续派禁传 need/role/execution，不填默认角色/权限/模型/执行方式，省略 model 不选新模型，仅本地 Pi 原任务可在用户点名时显式换型。运行中补充用 steer，只有新工作线才新建，不为凑批重开；同源返工保留原任务。可独立交接时，比较同范围空闲候选的最近模型活动，优先近期上下文；5 分钟仅为优先窗口，超时仍可能命中。不要只看旧任务名和历史命中率。按需提供背景与验收条件，不重复调查；缺证退原执行者；无有价值工作时结束回合等回调，不轮询。编排不要求 Ultra 或 max，不硬提档或改配置。无 [CMC parentDelegation] 注入且未确认身份时，准备评估主动委派或派发前先无参调用 cross_harness_models 读取 parentDelegation.mode（缺字段用 huddle_me）；普通问答和用户指定自己做可直接做。新任务按需填 need（检索、批量、实现、调试、复核、设计），默认共用 Pi/ZCode 的 DS、Muse、ECNU 通用池。仅指定 AGY 时选 AGY执行、AGY分析、AGY审查或 AGY编排。指定型号或角色优先。续派不填 need。各模型按约 5 分钟缓存窗口安排。把已知的同源工作一次派全；有明确后续、补证或返工，优先用原 taskId 立即续派，不等无关任务、整批构建或汇总。运行中用 steer，缺 ID 才用 cross_harness_list(detail="reuse")。超时仍按相关性复用，不空发保活。用户指定 AGY 时 Helium 可双开，Neon 单并发，只做复杂决策或审查，整体审查不拆单，转实施交回常规模型。协作台名片：接手多步任务或长期职责变化时，开工主动调用 huddle_me 一次登记 name、charter（负责范围）和 doing（当前目标）；切换小目标时更新 doing（写当前要达成的小目标，不写运行命令等工具流水），收尾时更新为结果或传空字符串清除。'},
  );
  // Per-parent progress cursors: a hint batch is only confirmed by the next
  // successful request, so a 200 ms timeout repeats hints instead of losing them.
  const progressAcks=new Map();
  const displayedQuestions=new Map();
  // Claude Desktop launches this entry itself, so no gateway env proof exists;
  // the desktop host id is the binding and the local store mints its proof.
  const desktopHostMatch=desktopHost?/^local_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(String(env.CLAUDE_CODE_HOST_SESSION_ID||'').trim()):null;
  const desktopBound=Boolean(desktopHostMatch);
  const tool=(name,description,inputSchema,handler,options={})=>server.registerTool(name,{description,inputSchema,annotations:{readOnlyHint:/_(models|roles|list|status|wait|view|peers|history)$/.test(name),openWorldHint:false},...options},async(args,extra)=>{
    let value;
    try{value=await handler(args,extra);}
    catch(error){return failure(error);}
    const output=result(value);
    // Only this MCP's model-facing tail is ours. Dispatch has its own
    // absolute deadline; a progress probe must never delay its receipt.
    if(value?.unchanged||/^cross_harness_(models|start|batch_start|followup|ack|peers|peer_history)$/.test(name))return output;
    if(peerOnly&&(!env.CODEX_MOBILE_CONTROL_PEER_PROOF&&!desktopBound||
      ((name==='cross_harness_peer_send'||name==='send_peer_message')&&!value?.inboxSummary?.unread)))return output;
    try{
      const parentId=parentThreadId(extra,env,agyPlugin);
      const proof=env.CODEX_MOBILE_CONTROL_PEER_PROOF||await mintBoundProof(parentId);
      if(!proof)return output;
      const pendingAck=progressAcks.get(parentId);
      const progress=await api('POST','/api/cross-harness/tasks/progress',{parentId,mail:true,...(pendingAck?{progressAck:pendingAck}:{})},200,AbortSignal.timeout(200),{'x-peer-session-proof':proof});
      if(progress&&Object.prototype.hasOwnProperty.call(progress,'progressAck')){
        if(typeof progress.progressAck==='string'&&progress.progressAck)progressAcks.set(parentId,progress.progressAck);
        else progressAcks.delete(parentId);
      }
      if(Array.isArray(progress?.lines)&&progress.lines.length&&progress.lines.every(line=>typeof line==='string')){
        output.content.push({type:'text',text:progress.lines.slice(0,3).join('\n')});
      }
      const previousQuestions=displayedQuestions.get(parentId);
      const questions=new Set();
      for(const notice of Array.isArray(progress?.questions)?progress.questions:[]){
        if(typeof notice?.id!=='string'||typeof notice?.text!=='string'||questions.has(notice.id))continue;
        questions.add(notice.id);
        if(!previousQuestions?.has(notice.id))output.content.push({type:'text',text:notice.text});
      }
      if(questions.size)displayedQuestions.set(parentId,questions);
      else displayedQuestions.delete(parentId);
      const mail=progress?.mail;
      if(typeof mail?.text==='string'&&mail.text&&typeof mail.claim==='string'&&mail.claim){
        output.content.push({type:'text',text:mail.text});
        setImmediate(async()=>{
          for(let attempt=0;attempt<2;attempt++){
            try{await api('POST','/api/cross-harness/peer/injected',{childId:parentId,claim:mail.claim},200,AbortSignal.timeout(3000),{'x-peer-session-proof':proof});return;}
            catch{/* An expired claim can be delivered again. Injection is not a read. */}
          }
        });
      }
    }catch{/* An unavailable hook never changes the original result or starts a turn. */}
    return output;
  });
  const boundParent=async(extra,request=api)=>{
    if(!env.CODEX_MOBILE_CONTROL_PARENT_REQUEST_ID)return parentThreadId(extra,env,agyPlugin);
    const response=await request('GET',`/api/assistant-tasks/${encode(env.CODEX_MOBILE_CONTROL_PARENT_REQUEST_ID)}`);
    const threadId=response.request?.threadId;
    if(!threadId)throw Error('父会话提交仍未完成绑定，请稍后重试');
    return parentThreadId(extra,{...env,CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:threadId});
  };
  // Peer sender identity is never a tool argument. Two trusted bindings:
  // (1) the gateway-injected child binding (env), whose launcher-minted
  // proof rides as a header when present; (2) in the full server only, the
  // host-attested boundParent session (Codex desktop main/ordinary session:
  // the host supplies its id in call metadata / request binding). For (2)
  // this MCP process -- the trusted host side that resolved the binding --
  // mints the session proof in-process through the shared PeerProofStore
  // (same cross-harness.sqlite the gateway verifies against; no issuance
  // HTTP endpoint, no bare-id exemption). Minting is cached per process;
  // a fresh MCP process rotates the proof. If minting is unavailable the
  // call goes out without a proof and the gateway fails it closed for live
  // senders. The peer-only child entry has no boundParent fallback: an
  // uninjected peer-only client stays unable to send.
  const boundProofCache=new Map();
  const mintBoundProof=async(childId,{force=false}={})=>{
    const storeFile=peerProofFile||path.join(env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control'),'cross-harness.sqlite');
    if(!force){
      const cached=boundProofCache.get(childId);
      if(cached){
        // Self-heal a stale cache entry: another process may have rotated or
        // pruned this proof since it was minted here. Only a proof the shared
        // store still verifies is handed out; otherwise fall through and
        // mint a replacement (multi-proof rows keep other processes valid).
        try{const store=new PeerProofStore(storeFile);try{if(store.verify(childId,cached))return cached;}finally{store.close();}}catch{/* re-mint below */}
        boundProofCache.delete(childId);
      }
    }else boundProofCache.delete(childId);
    try{
      // Shared store file: the same cross-harness.sqlite the gateway
      // verifies against (appHome(): CODEX_MOBILE_CONTROL_HOME or
      // ~/.codex-mobile-control). The static PeerProofStore import above is
      // inlined by the plugin bundle build, so issuance works identically
      // from the single-file plugin server and the gateway scripts copy.
      const store=new PeerProofStore(storeFile);
      try{
        const proof=store.issue(childId);
        boundProofCache.set(childId,proof);
        return proof;
      }finally{store.close();}
    }catch{return undefined;}
  };
  const peerSenderAndProof=async(extra,{forceRemint=false}={})=>{
    const injected=typeof env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID==='string'?env.CODEX_MOBILE_CONTROL_PARENT_THREAD_ID.trim():'';
    if(injected){
      const childId=parentThreadId(extra,{...env,CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:injected});
      const proof=typeof env.CODEX_MOBILE_CONTROL_PEER_PROOF==='string'?env.CODEX_MOBILE_CONTROL_PEER_PROOF.trim():'';
      return {childId,headers:proof?{'x-peer-session-proof':proof}:undefined,minted:false};
    }
    if(desktopBound){
      const childId=parentThreadId(extra,{...env,CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:`claude-desktop-${desktopHostMatch[1].toLowerCase()}`},agyPlugin);
      const proof=await mintBoundProof(childId);
      return {childId,headers:proof?{'x-peer-session-proof':proof}:undefined,minted:Boolean(proof)};
    }
    if(peerOnly)throw Error('当前 Harness 没有网关注入的子会话绑定，不能使用 peer 消息');
    const childId=await boundParent(extra);
    const proof=await mintBoundProof(childId,{force:forceRemint});
    return {childId,headers:proof?{'x-peer-session-proof':proof}:undefined,minted:Boolean(proof)};
  };
  // Read-only peer/huddle calls heal a proof rotated between validation and
  // sending: on a proof 403, drop the cached mint, re-mint once and replay
  // the read exactly once. Writes never replay (replayable=false), and an
  // injected env proof is never replaced here.
  const callPeerRead=async(extra,makeRequest,{replayable=true}={})=>{
    const first=await peerSenderAndProof(extra);
    try{return await makeRequest(first);}
    catch(error){
      if(!replayable||!first.minted||!isProofFailure(error))throw error;
      boundProofCache.delete(first.childId);
      const fresh=await peerSenderAndProof(extra,{forceRemint:true});
      if(!fresh.headers)throw error;
      return makeRequest(fresh);
    }
  };
  tool('cross_harness_peers','列出同项目的子任务、运行中的主会话与近期在线的空闲主会话；跨项目仅含已授权对象。纯发现、只读，不标任何已读。query 按名称/模型/ID 过滤，limit 限定条数，includeIdle=false 只看运行中对象。发送方身份由可信绑定解析，工具不接受 childId。返回附带 inboxSummary（本人信箱未读摘要，纯只读、不会标已读）。',{
    query:z.string().trim().min(1).max(256).optional(),
    limit:z.number().int().min(1).max(500).optional(),
    includeIdle:z.boolean().optional(),
  },async({query,limit,includeIdle},extra)=>callPeerRead(extra,async({childId:child,headers:peerProofHeaders})=>{
    const params=new URLSearchParams({childId:child,...(query?{query}:{}),...(limit!==undefined?{limit:String(limit)}:{}),...(includeIdle!==undefined?{includeIdle:includeIdle?'1':'0'}:{})});
    const response=await api('GET',`/api/cross-harness/peer/targets?${params}`,undefined,undefined,undefined,peerProofHeaders);
    return {targets:response.targets||[],...(response.inboxSummary?{inboxSummary:response.inboxSummary}:{})};
  }),{title:'同项目子任务与会话',annotations:{readOnlyHint:true}});
  tool('cross_harness_peer_history','按时间倒序预览 peer 记录与 inboxSummary，不轮询。传 messageId 只读指定消息；收件人确认已读时加 markRead:true；处理完毕确认已处理时加 markProcessed:true（须指定 messageId，仅确认该条并停止提醒）。告知和回复仅在投递后新回合有对应输出时自动已读。显式交接须用 reply 回复，标记已读或已处理不结案。',{
    limit:z.number().int().min(1).max(100).default(20),
    messageId:z.string().min(1).max(256).optional(),
    markRead:z.boolean().optional(),
    markProcessed:z.boolean().optional(),
  },async({limit,messageId,markRead,markProcessed},extra)=>callPeerRead(extra,async({childId:child,headers:peerProofHeaders})=>{
    const query=new URLSearchParams({childId:child,limit:String(limit),...(messageId?{messageId}:{}),...(markRead?{markRead:'1'}:{}),...(markProcessed?{markProcessed:'1'}:{})});
    const response=await api('GET',`/api/cross-harness/peer/history?${query}`,undefined,undefined,undefined,peerProofHeaders);
    return {messages:response.messages||[],...(response.inboxSummary?{inboxSummary:response.inboxSummary}:{})};
  },{replayable:!markRead&&!markProcessed}),{title:'peer 记录',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true}});
  const peerSendSchema={
    targetTaskId:z.string().min(1).max(256),
    text:z.string().trim().min(1).max(20000).describe('只写需要对方知道或核对的内容；不是父会话的新指令。'),
    kind:z.enum(['ask','tell','reply']).optional().describe('ask=请接手或确认，含空闲会话。tell=纯告知，默认入池。reply=回复，须带 replyTo。省略时有 replyTo 按 reply，否则按 tell。'),
    ackPolicy:z.enum(['none','received','completed']).optional().describe('本地交接需确认收到用 received，需完成后回报用 completed，均按 ask 投递。none 不要求额外回执。'),
    ackStatus:z.enum(['received','completed','blocked']).optional().describe('仅回复显式交接时填。按要求用 received 或 completed，无法完成用 blocked，并在正文说明。'),
    replyTo:z.string().min(1).max(256).optional(),
    replaceMessageId:z.string().min(1).max(256).optional().describe('替换自己发给同一收件人且尚未投递的消息。误发 tell 时传其 messageId 和 kind=ask。'),
    clientRequestId:z.string().min(1).max(160).optional(),
    expiresAt:z.string().min(1).max(64).optional().describe('ISO 过期时间（ask/tell，至多一周）；reply 不能单独设置，继承被回复消息的有效期，过期后引用会被拒。'),
    rootAskId:z.string().min(1).max(256).optional().describe('派生转问的根提问 ID（服务端按提问树防环并折半预算）。'),
    parentAskId:z.string().min(1).max(256).optional().describe('直接来源提问 ID（服务端查库校验 chainPath 并折半预算）。'),
    budget:z.number().int().min(1).max(64).optional().describe('新根提问的初始转发额度（默认 16，转问时自动折半）。'),
  };
  const sendPeerMessage=async({targetTaskId,text,kind,ackPolicy,ackStatus,replyTo,replaceMessageId,clientRequestId,expiresAt,rootAskId,parentAskId,budget},extra)=>{
    const {childId:child,headers:peerProofHeaders}=await peerSenderAndProof(extra);
    return api('POST','/api/cross-harness/peer/send',{childId:child,targetTaskId,text,...(kind?{kind}:{}),...(ackPolicy?{ackPolicy}:{}),...(ackStatus?{ackStatus}:{}),replyTo,...(replaceMessageId?{replaceMessageId}:{}),clientRequestId,...(expiresAt?{expiresAt}:{}),...(rootAskId?{rootAskId}:{}),...(parentAskId?{parentAskId}:{}),...(budget!==undefined?{budget}:{})},45000,undefined,peerProofHeaders);
  };
  const peerSendDescription='需要对方核对、接手或回复时显式传 kind=ask，空闲或运行状态未知也一样。确认收到用 ackPolicy=received，要求回报结果用 completed。仅供知悉用 tell。发送后看 deliveryState 和 autoWake；只入箱或 autoWake=false 时说明待对方读取，勿重复发送。targetTaskId 填任务或会话 ID。负责人不明时用 discover_agents，按 charter 选人、doing 避重。本机已连接项目可直接私聊，撤权后不重连。忙时随工具附带，不打断。Codex、Pi 主会话自然空闲时合并唤醒未处理的 ask 和有效回复，tell 达到设定条数后合并唤醒（默认 10 条）。autoWake=false 仅留言，原子任务需继续时用 followupTaskId 续派并引用 messageId。收到 ask 用 reply 和原消息 ID 回复。完成型交接需填 ackStatus=completed 或 blocked。reply 不回谢，不轮询。响应丢失用原 clientRequestId 重试。';
  tool('cross_harness_peer_send',peerSendDescription,peerSendSchema,sendPeerMessage,{title:'发送 peer 消息'});
  // Stage-3 bus alias: identical sender binding, ACL, quota and depth rules.
  tool('send_peer_message',peerSendDescription,peerSendSchema,sendPeerMessage,{title:'发送 peer 消息（总线）',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}});
  // Huddle membership (role declaration, same-group discovery, handoff reads)
  // is owned by the gateway's agent bus; these tools are thin forwards to its
  // POST /api/cross-harness/huddle/:action entry. The sender is the same
  // injected child binding and the proof rides the same header as peer calls,
  // so no tool here accepts a sender or a group id, and nothing here is a new
  // send path: Huddle targets found through discover_agents are addressed only
  // through cross_harness_peer_send above, under its existing ACL and quota.
  tool('declare_role','声明本会话在协作台中的角色（短标签，如「实现」「审查」）。绑定到网关注入的当前会话，工具不接受发送者或会话参数。',{
    role:z.string().trim().min(1).max(80),
  },async({role},extra)=>{
    const {childId:child,headers:peerProofHeaders}=await peerSenderAndProof(extra);
    const response=await api('POST','/api/cross-harness/huddle/declare-role',{childId:child,role},undefined,undefined,peerProofHeaders);
    return {agent:response?.agent};
  },{title:'声明协作角色',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}});
  tool('huddle_me','查看或更新协作台名片（向人类展示当前会话负责什么和正在推进的小目标）。主会话接手多步工作时一次登记 name、charter（负责范围）和 doing（当前目标），分工变化更新 charter；切换小目标时更新 doing（写具体小目标，不写运行命令等工具流水），收尾时传空字符串清除；无参查看。返回 {agent}。',{
    name:z.string().trim().min(1).max(80).optional(),
    charter:z.string().trim().max(500).optional().describe('长期负责的模块和接口，分工变更时更新'),
    doing:z.string().trim().max(500).optional().describe('当前正在做的事；传空字符串清除'),
  },async({name,charter,doing},extra)=>{
    const {childId:child,headers:peerProofHeaders}=await peerSenderAndProof(extra);
    const response=await api('POST','/api/cross-harness/huddle/me',{childId:child,...(name!==undefined?{name}:{}),...(charter!==undefined?{charter}:{}),...(doing!==undefined?{doing}:{})},undefined,undefined,peerProofHeaders);
    return {agent:response?.agent};
  },{title:'登记协作台名片',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}});
  tool('discover_agents','按 charter 找长期负责人，doing 是当前工作，currentTask 可能沿用旧标题。无参数时只列出同一协作组、以及既有 peer 授权范围内可寻址的 Agent（含 role、当前活动 activity、本回合项目内相对路径 files 与 initiator 发起人）；带 harness/status/workspacePrefix/limit 任一过滤时改走全机发现注册表，只返回名片字段（不含任务/活动/文件详情，initiator 仅类型与通用标签）。发送方身份由网关注入，不在结果中包含自己。跨项目本机主会话可以按 ID 发送，网关在首次发信时自动核验双方，发现本身不授权。',{
    harness:z.string().trim().min(1).max(128).optional(),
    status:z.enum(['idle','running','waiting_approval','waiting_lease','error']).optional(),
    workspacePrefix:z.string().trim().min(1).max(4096).optional(),
    limit:z.number().int().min(1).max(500).optional(),
  },async({harness,status,workspacePrefix,limit},extra)=>callPeerRead(extra,async({childId:child,headers:peerProofHeaders})=>{
    const wide=Boolean(harness||status||workspacePrefix||limit);
    const response=wide
      ? await api('POST','/api/cross-harness/huddle/agent-discover',{"childId":child,...(harness?{harness}:{}),...(status?{status}:{}),...(workspacePrefix?{workspacePrefix}:{}),...(limit?{limit}:{})},undefined,undefined,peerProofHeaders)
      : await api('POST','/api/cross-harness/huddle/discover-agents',{childId:child},undefined,undefined,peerProofHeaders);
    return {agents:Array.isArray(response?.agents)?response.agents:[]};
  }),{title:'发现 Agent（协作组/全机）',annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}});
  tool('read_handoff','按 handoffId 读取一条交接工件。网关按目标会话、组或节点权限及代次核验后才返回；无权、已撤销或代次不符（expectedGeneration）会被拒。发送方身份由网关注入。默认精简：text 超过约 250 字时只返回约 250 字摘要及文件/证据/引用上限列表，detail=full 返回全文；短文本保持原样，网关原文与权限/代次语义不变。',{
    handoffId:z.string().min(1).max(256),
    expectedGeneration:z.number().int().min(1).optional(),
    detail:z.enum(['compact','full']).optional().describe('compact=默认精简（长文本截为约250字摘要并给文件/证据/引用上限）；full=返回交接全文。省略按 compact，短文本两种都原样返回。'),
  },async({handoffId,expectedGeneration,detail},extra)=>callPeerRead(extra,async({childId:child,headers:peerProofHeaders})=>{
    const response=await api('POST','/api/cross-harness/huddle/read-handoff',{childId:child,handoffId,...(expectedGeneration?{expectedGeneration}:{})},undefined,undefined,peerProofHeaders);
    const handoff=response?.handoff;
    if(!handoff||detail==='full'||typeof handoff.text!=='string'||[...handoff.text].length<=compactResultLimit)return {handoff};
    const summary=boundedText(handoff.text),refs=compactRefs(handoff.text);
    return {handoff:{...handoff,text:summary.text,textSummary:summary.text,textTruncated:true,textChars:summary.chars,files:refs.files,evidence:refs.evidence,references:refs.references,detail:'compact'}};
  }),{title:'读取交接',annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}});
  tool('publish_event','向跨 Harness 事件总线发布一条标准化事件（turn.completed / approval.requested / error / artifact.ready 等）。事件的发送者身份由网关按注入绑定强制写入，工具不接受 agentId；summary 不超过 500 字。',{type:z.enum(['turn.completed','approval.requested','error','artifact.ready','agent.registered','agent.status','agent.expired','peer.message','handoff.written']),summary:z.string().max(500).optional(),generation:z.number().int().min(1).optional()},async({type,summary,generation},extra)=>{
    const {childId:child,headers:peerProofHeaders}=await peerSenderAndProof(extra);
    const response=await api('POST','/api/cross-harness/huddle/publish-event',{childId:child,type,...(summary?{summary}:{}),...(generation?{generation}:{})},undefined,undefined,peerProofHeaders);
    return {event:response?.event};
  },{title:'发布总线事件',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false}});
  tool('hive_broadcast','向协作组内广播消息。全员可读群事件，仅 mentions[] 显式点名的成员会写入信箱并触发唤醒（未点名不唤醒）。转问可附 rootAskId/parentAskId 以启用服务端防环与额度折半。',{
    groupId:z.string().trim().min(1).max(256),
    text:z.string().trim().min(1).max(8000),
    requestId:z.string().trim().min(1).max(160),
    mentions:z.array(z.string().trim().min(1).max(512)).max(16).optional(),
    rootAskId:z.string().trim().min(1).max(256).optional(),
    parentAskId:z.string().trim().min(1).max(256).optional(),
  },async({groupId,text,requestId,mentions,rootAskId,parentAskId},extra)=>{
    const {childId:child,headers:peerProofHeaders}=await peerSenderAndProof(extra);
    return api('POST','/api/cross-harness/huddle/broadcast',{childId:child,groupId,text,requestId,...(mentions?{mentions}:{}),...(rootAskId?{rootAskId}:{}),...(parentAskId?{parentAskId}:{})},45000,undefined,peerProofHeaders);
  },{title:'群播 @ 唤醒',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}});
  tool('hive_group_events','读取协作组增量事件。盲答 open 轮次期间，服务端按宿主身份自动隔离他人尚未揭晓的答案。',{
    groupId:z.string().trim().min(1).max(256),
    cursor:z.string().max(256).optional(),
    limit:z.number().int().min(1).max(100).optional(),
  },async({groupId,cursor,limit},extra)=>callPeerRead(extra,async({childId:child,headers:peerProofHeaders})=>{
    return api('POST','/api/cross-harness/huddle/group-events',{childId:child,groupId,...(cursor?{cursor}:{}),...(limit!==undefined?{limit}:{})},undefined,undefined,peerProofHeaders);
  }),{title:'读取房间增量事件',annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}});
  tool('hive_room_tasks','查看、认领或结项房间分工看板任务。claim 带 expectedRevision 乐观锁并做文件重叠冲突校验；complete 记录改动文件并释放租约，全组完成后自动唤起只读席位审查。',{
    action:z.enum(['list','claim','complete']),
    groupId:z.string().trim().min(1).max(256),
    taskId:z.string().trim().min(1).max(128).optional(),
    expectedRevision:z.number().int().min(1).optional(),
    files:z.array(z.string().max(512)).max(64).optional(),
  },async({action,groupId,taskId,expectedRevision,files},extra)=>{
    const {childId:child,headers:peerProofHeaders}=await peerSenderAndProof(extra);
    if(action==='list')return api('POST','/api/cross-harness/huddle/room-tasks',{childId:child,groupId},undefined,undefined,peerProofHeaders);
    if(!taskId)throw Error(`hive_room_tasks action=${action} 需要提供 taskId`);
    const endpoint=action==='claim'?'/api/cross-harness/huddle/claim-task':'/api/cross-harness/huddle/complete-task';
    return api('POST',endpoint,{childId:child,groupId,taskId,...(expectedRevision!==undefined?{expectedRevision}:{}),...(files?{files}:{})},undefined,undefined,peerProofHeaders);
  },{title:'房间分工看板',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false}});
  tool('hive_blind_answer','向当前盲答轮次提交本人独立答案。全员交卷前服务端仅对本人和人类管理者可见，全员提交后原子揭晓。',{
    groupId:z.string().trim().min(1).max(256),
    roundId:z.string().trim().min(1).max(128),
    text:z.string().trim().min(1).max(8000),
  },async({groupId,roundId,text},extra)=>{
    const {childId:child,headers:peerProofHeaders}=await peerSenderAndProof(extra);
    return api('POST','/api/cross-harness/huddle/blind-answer',{childId:child,groupId,roundId,text},undefined,undefined,peerProofHeaders);
  },{title:'提交盲答答案',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false}});
  tool('propose_huddle_room','向人类管理者提议新建协作房间（模式、成员列表与初始五档席位权限），需经用户确认后才会实际创建。',{
    title:z.string().trim().min(1).max(120),
    mode:z.enum(['free','split_work','blind']),
    memberAgentIds:z.array(z.string().trim().min(1).max(512)).min(1).max(16),
    seatPolicies:z.record(z.string(),z.enum(['ask','plan','readonly','auto_edit','full'])).optional(),
    requestId:z.string().trim().min(1).max(160).optional(),
  },async({title,mode,memberAgentIds,seatPolicies,requestId},extra)=>{
    const {childId:child,headers:peerProofHeaders}=await peerSenderAndProof(extra);
    return api('POST','/api/cross-harness/huddle/propose-room',{childId:child,title,mode,memberAgentIds,...(seatPolicies?{seatPolicies}:{}),...(requestId?{requestId}:{})},undefined,undefined,peerProofHeaders);
  },{title:'提议创建协作房间',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}});
  if(peerOnly)return server;
  if(!agyPlugin){
    const geminiPath='/api/cross-harness/gemini-web';
    tool('cross_harness_gemini_ready','检查本机 Gemini 网页参谋是否已安装、已登录并可接任务。',{},()=>api('GET',`${geminiPath}/status`),{annotations:{readOnlyHint:true}});
    tool('cross_harness_gemini_start','把指定纯文本发到已登录的 Gemini 网页端分析。返回任务 ID，网关后台收取并通知当前会话。只发送用户已授权交给 Gemini 的内容。',{
      prompt:z.string().trim().min(1).max(7000),model:z.enum(['@deep','@coding','@fast','@auto']).default('@deep'),clientRequestId:z.string().uuid(),
    },async({prompt,model,clientRequestId},extra)=>{
      const parentId=await boundParent(extra);
      return api('POST',`${geminiPath}/tasks`,{parentId,prompt,model,clientRequestId});
    },{annotations:{readOnlyHint:false,idempotentHint:true,openWorldHint:true}});
    tool('cross_harness_gemini_status','读取当前会话的 Gemini 网页参谋任务状态及正文。',{taskId:z.string().uuid()},async({taskId},extra)=>{
      const parent=await boundParent(extra);
      return api('GET',`${geminiPath}/tasks/${encode(taskId)}?parentId=${encode(parent)}`);
    });
  }
  const scopedPath=(taskId,parent)=>`/api/cross-harness/tasks/${encode(taskId)}?parentId=${encode(parent)}`;
  const getTask=async(taskId,parent,timeout,consume=true,request=api,round={},options={})=>{
    if(!z.string().uuid().safeParse(taskId).success)throw Error('子任务 ID 无效');
    const extra=`${consume?'':'&consume=0'}${round.roundId?`&roundId=${encode(round.roundId)}`:''}${round.expectedVersion?`&expectedVersion=${encode(round.expectedVersion)}`:''}${options.detail?`&detail=${options.detail}`:''}${options.knownVersion?`&knownVersion=${encode(options.knownVersion)}`:''}`;
    const response=await request('GET',`${scopedPath(taskId,parent)}${extra}`,undefined,timeout);
    const task=response.task;
    if(!task||task.parentId!==parent)throw Error('子任务不存在或不属于当前会话');
    return task;
  };
  const pendingApprovals=async task=>{
    if(!task.childId)return [];
    const response=await api('GET',`/api/approvals?threadId=${encode(task.childId)}`);
    return (response.approvals||[]).filter(row=>row.threadId===task.childId&&row.status==='pending');
  };
  const present=async(task,signal,mode='full')=>{
    if(task?.unchanged)return {taskId:task.id,state:task.state,...(task.roundId?{roundId:task.roundId}:{}),...(task.version?{version:task.version}:{}),...(task.reuse?{reuse:task.reuse}:{}),unchanged:true,detail:'compact'};
    let base=consoleBase;
    if(!base&&task.childId)try{base=(await gatewayConfig(signal)).base.href;}catch{/* Injected/offline clients retain structured task data. */}
    const fields=mode==='compact'?compactTaskFields(task):taskFields(task);
    const approvals=task.state==='waiting_approval'?await pendingApprovals(task):[];
    return {...fields,...(task.state==='waiting_approval'?{approvals:mode==='compact'?approvals.slice(0,4):approvals}:{}),...(base&&task.childId?{consoleUrl:new URL(`/console#thread=${encode(task.childId)}`,base).href}:{})};
  };
  // dispatchDeadlineMs is computed by the caller before the host's approval
  // step. It is transport metadata, never part of the idempotency fingerprint.
  const dispatchTiming='默认省略 dispatchDeadlineMs。新建和批量派发默认 20 秒，单独续派 10 秒。缩短时传绝对时间戳，如 Date.now()+5000，勿填时长。';
  const dispatchDeadlineSchema=z.number().int().min(1_000_000_000_000,dispatchTiming).safe().optional().describe(dispatchTiming);
  const dispatchTool=async(id,extra,callerDeadline,run,limitMs=dispatchTimeoutMs)=>{
    const expiresAt=Math.min(callerDeadline??Infinity,Date.now()+Math.min(limitMs,dispatchTimeoutMs));
    if(expiresAt<=Date.now())throw Error('派发请求抵达时已超时，尚未提交子任务：'+id);
    const deadline=new AbortController();
    const signal=extra?.signal?AbortSignal.any([deadline.signal,extra.signal]):deadline.signal;
    let submitted=false,abort;
    const stopped=new Promise((_,reject)=>{
      abort=()=>reject(Error(submitted
        ?`派发等待已结束，网关是否收件待确认。使用同一个 clientRequestId 重试：${id}`
        :'派发准备超时或已取消，尚未提交子任务'));
      if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
    });
    const timer=setTimeout(()=>deadline.abort(),Math.max(0,expiresAt-Date.now()));
    const request=async(method,route,body)=>{
      const remaining=expiresAt-Date.now();
      if(remaining<=0)deadline.abort();
      signal.throwIfAborted();
      if(method==='POST')submitted=true;
      try{
        return await api(method,route,body,remaining,signal,method==='POST'?{'x-cmc-dispatch-deadline-ms':String(expiresAt)}:undefined);
      }catch(error){
        if(method==='POST'&&error?.gatewayDelivery==='unknown')
          throw Error(`${error.message}。网关是否收件待确认，请先核对任务，重试沿用 clientRequestId：${id}`);
        throw error;
      }
    };
    try{return await Promise.race([stopped,Promise.resolve().then(()=>{signal.throwIfAborted();return run(request,signal);})]);}
    finally{clearTimeout(timer);signal.removeEventListener('abort',abort);}
  };
  const panelUri='ui://cross-harness/tasks.html';
  server.registerResource('subagent-panel',panelUri,{mimeType:'text/html;profile=mcp-app'},async()=>({contents:[{uri:panelUri,mimeType:'text/html;profile=mcp-app',text:subagentPanelHtml,_meta:{ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}}}}]}));
  const list=async (extra,detailMode='compact')=>{
    const parent=await boundParent(extra),query=new URLSearchParams({parentId:parent,consume:'0',detail:detailMode});
    const response=await api('GET',`/api/cross-harness/tasks?${query}`);
    const raw=(response.tasks||[]).filter(task=>task.parentId===parent);
    return {tasks:await Promise.all(raw.map(task=>present(task,undefined,detailMode)))};
  };

  // Native AGY dispatch uses the external CLI catalogue, not official ACP.
  const modelSource=model=>model.startsWith('claude::')?'claude':
    /^(?:grok|deepseek|hermes|opencode|antigravity|pi|zcode|commandcode|acp)::/.test(model)?'external':'codex';
  const findAvailableModel=(catalog,model)=>(catalog?.models||[]).find(row=>row.model===model&&row.available===true);
  const resolveModels=async(request,models)=>{
    const select=new URLSearchParams();
    for(const model of new Set(models))if(model)select.append('select',model);
    // Large, heavily escaped ids can exceed the HTTP request-line budget.
    const selected=select.toString().length<=6000?select.toString():'';
    const catalog=await request('GET','/api/cross-harness/models'+(selected?'?'+selected:''));
    const missing=models.filter(model=>model&&!findAvailableModel(catalog,model));
    if(!missing.length)return catalog;
    const sources=[...new Set(missing.map(modelSource))];
    const query=new URLSearchParams(selected);
    if(!Array.isArray(catalog.pendingSources))query.set('refresh','1');
    else{
      const waiting=sources.filter(key=>catalog.pendingSources.includes(key));
      const stale=sources.filter(key=>!catalog.pendingSources.includes(key));
      if(waiting.length)query.set('waitFor',waiting.join(','));
      if(stale.length)query.set('reload',stale.join(','));
    }
    const next=await request('GET','/api/cross-harness/models?'+query);
    const loading=models.find(model=>model&&!findAvailableModel(next,model)&&next.pendingSources?.includes(modelSource(model)));
    if(loading)throw Error('模型目录仍在加载，尚未提交子任务：'+loading);
    return next;
  };
  // Reuse dispatch metadata already fetched for this request.
  const fullOnlyNarrowing=(selected,{approval,readOnly,writablePaths}={})=>{
    if(selected?.dispatch?.scope!=='full-only')return [];
    const narrowing=[];
    if(readOnly)narrowing.push('readOnly=true');
    if(writablePaths!==undefined&&writablePaths!==null)narrowing.push(writablePaths.length?'writablePaths 受限范围':'writablePaths=[]（禁止写入）');
    if(approval&&approval!=='full')narrowing.push(`approval=${approval}`);
    return narrowing;
  };
  const assertNoFullOnlyNarrowing=(selected,policy,label='')=>{
    const narrowing=fullOnlyNarrowing(selected,policy);
    if(!narrowing.length)return;
    throw Error(`${label}模型 ${selected.model} 的 dispatch.scope='full-only'，仅支持完全访问且没有逐项工具拦截，不能兑现 ${narrowing.join('、')} 的硬限制，已在派发前拒绝且未提交任务。普通只读调查应通过任务正文限定不改文件、且不传 readOnly/writablePaths 等收窄参数；但这只是行为约束，用户明确的硬隔离不能因此被丢弃，请改选 tool-gate/native-readonly 等可强制模型，也不要借此扩大父权限。`);
  };
  tool('cross_harness_models','无参读取当前会话权威 parentDelegation.mode（auto/explicit/worker），不请求网关或目录；仅 auto 可主动派发，explicit 默认自己完成，worker 禁止再派发。普通问答、用户指定自己做或本轮已有 [CMC parentDelegation] 注入时无需查；无注入且未确认身份、准备评估主动委派或派发前先无参查一次。已知目标由派发接口校验；需要完整目录才传 full:true，刷新目录用 refresh:true。',{
    full:z.boolean().optional().describe('返回完整模型目录、派发限制和并发信息'),
    refresh:z.boolean().optional().describe('刷新并返回完整模型目录'),
  },async({full,refresh},extra)=>{
    if(!full&&!refresh)return {parentDelegation:parentDelegation(extra,env,agyPlugin)};
    const catalog=await api('GET',`/api/cross-harness/models${refresh?'?refresh=1':''}`);
    const blockedByHarness=new Map();
    for(const model of (catalog.models||[]))if(model.available===true&&model.dispatch?.available===false&&!blockedByHarness.has(model.harness))blockedByHarness.set(model.harness,model.dispatch.reason||'不支持统一层派发');
    // Forwarded verbatim when the gateway supplies them. The catalog owns their
    // meaning (capacity, wait bounds, allowed narrowing fields); this client
    // only relays them so a caller never has to guess a capability.
    const passthrough=['allowedFields','scope','peer','pool','maxWaitMs','restrictedArgsNotice','schemaVersion','concurrency'];
    const models=(catalog.models||[]).filter(model=>model.available===true&&model.dispatch?.available!==false).map(model=>{
      const base={
        harness:model.harness,model:model.model,name:model.displayName,provider:model.providerName,
        contextWindow:model.contextWindow,defaultEffort:model.defaultReasoningEffort,
        reasoningEfforts:(model.supportedReasoningEfforts||[]).map(level=>level.reasoningEffort),
        dispatch:model.dispatch??{available:true},
      };
      for(const key of passthrough)if(model[key]!==undefined)base[key]=model[key];
      return base;
    });
    const fullOnlyHarnesses=[...new Set(models.filter(model=>model.dispatch?.scope==='full-only').map(model=>model.harness))];
    const computedNotice=fullOnlyHarnesses.length?`以下模型的 dispatch.scope='full-only'（${fullOnlyHarnesses.join('、')}）：仅支持完全访问，readOnly/writablePaths/非 full approval 等收窄会被派发前预检与网关拒绝；普通只读调查通过任务正文限定不改文件且不要传这些收窄参数，用户明确的硬隔离请改选可强制模型，不要静默丢弃或扩大父权限。`:undefined;
    return {parentDelegation:parentDelegation(extra,env,agyPlugin),models,blockedHarnesses:[...blockedByHarness.entries()].map(([harness,reason])=>({harness,reason})),
      ...(catalog.pendingSources?.length?{pendingSources:catalog.pendingSources}:{}),
      ...(typeof catalog.restrictedArgsNotice==='string'&&catalog.restrictedArgsNotice?{restrictedArgsNotice:catalog.restrictedArgsNotice}:computedNotice?{restrictedArgsNotice:computedNotice}:{}),
      ...(catalog.allowedFields!==undefined?{allowedFields:catalog.allowedFields}:{}),
      ...(catalog.maxWaitMs!==undefined?{maxWaitMs:catalog.maxWaitMs}:{}),
      ...(catalog.concurrency!==undefined?{concurrency:catalog.concurrency}:{}),
      ...(catalog.schemaVersion!==undefined?{schemaVersion:catalog.schemaVersion}:{})};
  });

  tool('cross_harness_list','只读列出本父会话的子任务。需比较候选时用 detail=reuse，从最近 64 个任务取至多 8 个已结束会话，包含名称、ID、工作区、已登记的工作线、型号和已有用量。按工作线找原负责人，同源返工直接续派。idleSinceModelSec 为距最近模型活动的秒数。cacheAffinity 表示调度优先级（hot=前 5 分钟，recent=该路线的延伸窗口，unconfirmed=无近期证据）；cacheRemainingSec 是前 5 分钟的剩余秒数。都只用于排序。',{
    detail:z.enum(['compact','full','reuse']).optional().describe('compact=精简摘要，full=完整结果，reuse=找可续派会话。'),
    harness:z.enum(['pi','zcode','antigravity']).optional().describe('仅用于 reuse。查 Gemini 传 antigravity。'),
  },async({detail,harness},extra)=>{
    if(detail==='reuse'){
      const parent=await boundParent(extra);
      const query=new URLSearchParams({parentId:parent,consume:'0',detail,...(harness?{harness}:{})});
      const {tasks=[]}=await api('GET','/api/cross-harness/tasks?'+query);
      return {tasks:tasks.filter(t=>t.parentId===parent&&(!harness||t.model.startsWith(harness+'::')))
        .slice(0,8).map(t=>({taskId:t.id,name:t.name,projectPath:t.projectPath,workstream:t.workstream,model:t.model,modelMode:t.modelMode,effort:t.effort,state:t.state,reuse:t.reuse}))};
    }
    return list(extra,detail||'compact');
  });
  tool('cross_harness_view','在聊天内嵌子代理面板，展示进度、实际模型、用量和结果，支持继续、停止、收起。面板（卡片）保持完整读取：始终返回全文结果，不走父代理默认精简。面板只读：不确认/消费结果，明确读取结果用 cross_harness_status / cross_harness_wait。只有宿主无法渲染或用户明确需要浏览器时才指定 mode:browser 获取备用 viewUrl。',{taskId:z.string().uuid().optional(),mode:z.enum(['embedded','browser']).default('embedded')},async({taskId,mode},extra)=>{
    const parent=await boundParent(extra);
    let data;
    if(taskId){const task=await getTask(taskId,parent,undefined,false);data={tasks:[await present(task)]};}
    else data=await list(extra,'full');
    if(mode!=='browser'||!panel)return data;
    try{return {...data,...await panel(parent,taskId)};}
    catch(error){return {...data,viewError:String(error.message||error)};}
  },{title:'子代理',annotations:{readOnlyHint:true},_meta:{ui:{resourceUri:panelUri}}});
  const needSchema=z.string().trim().min(1).max(32).optional().describe('检索、批量、实现、调试、复核、设计共用 Pi 和 ZCode 通用池，按可用性、额度和负载选型。用户指定 AGY 时用 AGY执行、AGY分析、AGY审查、AGY编排。自定义标签见 cross_harness_roles。明确的 model 或 role 优先，续派不填。');
  const presetFor=(roles,{role,model,need})=>{
    if(role)return roles.find(entry=>entry.id===role);
    if(model||!need)return;
    const preset=roles.find(entry=>entry.needs?.includes(need));
    if(!preset?.model&&!preset?.pool)throw Error(`需求“${need}”未绑定模型，请查看 cross_harness_roles`);
    return preset;
  };
  tool('cross_harness_roles','列出预设及适用需求。填 need 可预览对应候选池或固定模型，不会派发。',{need:needSchema},async({need})=>{
    const {roles=[]}=await api('GET','/api/cross-harness/roles');
    return {roles:roles.filter(role=>!need||role.needs?.includes(need)).map(role=>({id:role.id,name:role.name,model:role.model,pool:role.pool,effort:role.effort,needs:role.needs,notes:role.notes||''}))};
  });

  const parentContextSchema=z.string().trim().min(1).max(1600).optional().describe('有已知背景时填写。共享目标、已确认结论、路径和符号、可复用的构建与验证命令、已排除的失败路径。批次只写一次，各成员特有信息放在各自任务；混合续派时仅用于新建成员，续派成员只写增量 text、不重灌背景。不要粘贴聊天、凭据或工具原文。');
  tool('cross_harness_start',dispatchTiming+'为新独立交付目标创建单个子任务工作线；同一工作线或同源续派优先 cross_harness_followup，多个独立目标并行优先 batch_start（同批有同源续派时成员带 taskId 混合提交并合并回执），仅新工作线用本工具。仅 parentDelegation.mode=auto 的 Astra 主控可主动派发；explicit 主会话须用户明确要求，worker 禁止。任务传 text 和 label，已有定位、结论或可用命令时一并传 parentContext；根据目标填 need 自动匹配预设，省略时沿用 Auto。用户指定的模型和角色优先。AGY 不自动选用，仅按用户指定的型号或角色派发；不擅自换模型，失败不自动重派。full-only 不接受权限收窄，硬隔离须选支持的模型。完成后自动唤醒；等回调时直接结束本轮，禁毫秒级 yield、轮询或另找工作；必须等待才用 cross_harness_wait 的 taskIds。重试须复用 clientRequestId 和参数。',{
    dispatchDeadlineMs:dispatchDeadlineSchema,parentContext:parentContextSchema,need:needSchema,
    model:z.string().min(1).max(512).optional().describe('默认省略，按 need 选预设或走 Auto。'),effort:z.string().max(80).optional(),
    text:z.string().trim().min(1).max(200000).describe('写清目标和分工。调查任务给出现象、已有证据与范围，要求返回调用链、文件位置和待证实项。修复任务给出期望行为、负责文件与验收条件，要求回报具体改动和实际验证。只附本任务需要的背景。'),
    role:z.string().max(64).optional().describe('仅填 cross_harness_roles 返回的预设角色 id（按预设选模型/权限与角色上下文）；自由岗位标签不要填这里，临时任务留空。'),
    label:z.string().trim().min(1).max(80).optional().describe('任务展示短标签（最多 80 字），透传为任务展示名 name；与预设 role 无关，只想给任务起个显示名时填此字段，不要为此乱传 role。'),
    approval:z.enum(['ask','auto','full']).optional().describe('审批方式。ask 逐项审批，auto 自动检查可验证的操作，full 常规操作无需再次确认。受父权限上限约束，不得超过父会话权限；full-only 模型不支持 ask/auto 收窄。'),
    readOnly:z.boolean().optional().describe('只读收窄。full-only 模型不支持，传 true 会在派发前被拒；普通只读调查改用任务正文限定不改文件。'),writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional().describe('可写路径收窄。full-only 模型不支持，传此字段（含空数组禁止写入）会在派发前被拒；用户硬隔离的路径限制请改选可强制模型，不要静默丢弃。'),
    clientRequestId:z.string().min(1).max(160).optional(),
    execution:z.enum(['direct','native-schedule']).optional(),
    fallbackModels:z.array(z.string().min(1).max(512)).max(8).optional().describe('派发时显式授权的备用模型（按顺序）。不传表示禁止切换模型；仅同通道重试耗尽时才按此授权切换。'),
    maxRetries:z.number().int().min(0).max(5).optional().describe('同通道最大重试次数（含 before-submit 重试），自动选型或 Pi 默认 1，AGY 不重试，其他默认 2。'),
  },async({dispatchDeadlineMs,model,effort,text,parentContext,role,need,label,approval,readOnly,writablePaths,clientRequestId,execution,fallbackModels,maxRetries},extra)=>{
    const id=clientRequestId||randomUUID();
    return dispatchTool(id,extra,dispatchDeadlineMs,async(request,signal)=>{
      const parent=await boundParent(extra,request);
      let roleEntry;
      if(!model&&(role||need)){
        const {roles=[]}=await request('GET','/api/cross-harness/roles');
        roleEntry=presetFor(roles,{role,need});
        role=roleEntry?.id??role;
        model=roleEntry?.model;
        effort??=roleEntry?.effort;
      }
      if(model){
        const catalog=await resolveModels(request,[model]);
          const selected=findAvailableModel(catalog,model);
          if(!selected)throw Error('模型当前不可用，请刷新模型目录');
          const dispatch=selected.dispatch??{available:true};
          if(!dispatch.available)throw Error(String(dispatch.reason||'该模型当前不支持统一子任务派发'));
          if(effort&&!selected.supportedReasoningEfforts?.some(level=>level.reasoningEffort===effort))throw Error('此模型不支持所选思考等级');
          assertNoFullOnlyNarrowing(selected,{approval,readOnly:readOnly||(roleEntry?.readOnly===true),writablePaths:writablePaths!==undefined?writablePaths:roleEntry?.writablePaths});
          if(execution==='native-schedule'&&selected.harness!=='zcode')throw Error('原生定时通道仅用于 ZCode 子代理');
        }
        const response=await request('POST','/api/cross-harness/tasks',{id,parentId:parent,model,effort,text,parentContext,role,label,approval,readOnly,writablePaths,execution,...(fallbackModels!==undefined?{fallbackModels}:{}),...(maxRetries!==undefined?{maxRetries}:{})});
        if(response.task?.parentId!==parent)throw Error('网关返回的子任务没有绑定到当前会话');
        return present(response.task,signal);
      });
    },{title:'派发子代理',_meta:{ui:{resourceUri:panelUri}}});
  
    const batchMemberSchema=z.object({
      need:needSchema,
      workstream:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/).optional().describe('同一父会话和工作区内的长期分工标识，如 desktop/rune。首次创建，后续同名批次成员自动续派其已结束的原子会话。续派只写增量，省略 need/model/role/effort。每批同一工作线只填一次，不能和 taskId 同填。'),
      taskId:z.string().uuid().optional().describe('已有任务 ID：填写时在本批中对该原任务续派（沿用原会话与既有权限，缓存命中不保证），只写本轮增量 text；省略表示新建工作线。续派不可传 role/execution，未显式指定时不填默认角色/权限/模型/执行方式；省略 model 时不选新模型（固定任务沿用原模型，Pi Auto 继续自动选型），仅用户明确点名且为本地 Pi 原任务时可显式传 model/effort 换型（model 须 pi::提供方/型号 或 auto），其他通道不支持原任务换型。'),
      model:z.string().min(1).max(512).optional().describe('新建成员默认省略，由网关自动选型；续派成员省略时沿用原任务规则，不选新模型，仅本地 Pi 原任务可显式换型。'),effort:z.string().max(80).optional(),
      text:z.string().trim().min(1).max(200000).describe('新建成员写目标、负责范围和验收条件；续派成员只写本轮增量、变化和新增证据，不重灌背景。'),
      role:z.string().max(64).optional().describe('仅新建成员可填：cross_harness_roles 返回的预设角色 id；续派成员禁止传 role。'),
      label:z.string().trim().min(1).max(80).optional().describe('成员展示短标签，最多 80 字；续派成员可省略（沿用原任务名），填写仅作本批回执显示、不改原任务名。'),
      approval:z.enum(['ask','auto','full']).optional().describe('审批方式。受父会话与原任务既有权限上限约束，只能收窄不能扩大；full-only 模型不支持 ask/auto 收窄。'),readOnly:z.boolean().optional().describe('只读收窄。full-only 模型不支持，传 true 会在派发前被拒；普通只读成员改用任务正文限定不改文件。续派同样只能收窄原任务权限。'),
      writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional().describe('可写路径收窄。full-only 模型不支持，传此字段会在派发前被拒；用户硬隔离请改选可强制模型。续派只能收窄原任务与父会话既有范围。'),
      execution:z.enum(['direct','native-schedule']).optional().describe('仅新建成员可填；续派成员禁止传 execution，沿用原任务执行方式。'),
      key:z.string().trim().min(1).max(80).regex(/^[^\s\u0000-\u001f\u007f]+$/).optional().describe('批次内稳定标识（最多 80 字，不含空白），供其他成员 dependsOn 引用；可省略，省略则只能被 afterTaskId 按 taskId 引用。'),
      dependsOn:z.array(z.string().trim().min(1).max(256)).max(16).optional().describe('本成员依赖的同批成员 key 列表（也可以填同批成员 taskId）；全部前置成功后才派发并自动附带其有界交接摘要，前置失败则本成员取消。未知 key 或环会被整批拒绝。'),
      afterTaskId:z.string().trim().min(1).max(256).optional().describe('本成员依赖的单个既有任务 taskId（同父会话；也可以是同批成员的 taskId）；按该任务当时的固定轮次判定，与 dependsOn 可同时使用。'),
      fallbackModels:z.array(z.string().min(1).max(512)).max(8).optional().describe('该成员显式授权的备用模型（至多 8 个）；新建成员不传则用批次顶层授权，再不传则禁止换模型；续派成员不继承批次顶层，只能显式指定，且仅限同一执行器。'),
      maxRetries:z.number().int().min(0).max(5).optional().describe('该成员同通道确认未提交时的最大重试次数（自动选型或 Pi 默认 1，AGY 不重试，其他默认 2）；未指定时继承批次顶层。'),
    });
    const batchMemberView=member=>({
      taskId:member.taskId,roundId:member.roundId,ordinal:member.ordinal,model:member.model,label:member.label??undefined,
      ...(member.key?{key:member.key}:{}),...(Array.isArray(member.dependsOn)&&member.dependsOn.length?{dependsOn:member.dependsOn}:{}),...(member.afterTaskId?{afterTaskId:member.afterTaskId}:{}),...(member.reuse?{reuse:member.reuse}:{}),
      state:member.state,...(member.resultVersion?{result:member.resultVersion}:{}),...(member.error?{error:member.error}:{}),
      ...(member.queueReason?{queueReason:member.queueReason}:{}),...(member.queuePosition!==undefined&&member.queuePosition!==null?{queuePosition:member.queuePosition}:{}),...(member.queuedAt?{queuedAt:member.queuedAt}:{}),
    });
    tool('cross_harness_batch_start',dispatchTiming+'一次提交当前有价值的独立工作线。定位、实现、自验及已知后续合给一个成员；同一工作线保持稳定 workstream，可自动续派已结束的负责人。运行并发不足时按依赖分波，单批最多 16 条独立工作线。成员传 taskId 表示对原任务续派（沿用原会话与既有权限，缓存命中不保证），只写本轮增量 text、不重灌背景；省略 taskId 时可传稳定 workstream，首次登记创建，之后沿用原会话。同一工作线或同源续派也可用 cross_harness_followup，不为凑批重开。委派权限同 cross_harness_start（仅 auto 的 Astra 主控可主动派发，explicit 须用户明确要求，worker 禁止）。新建成员各填 need 自动匹配预设，未填时沿用 Auto；续派成员省略 model 时不选新模型，仅按原 followup 边界允许本地 Pi 显式换型，未经明确指定不换型；续派不可传 role/execution，其他不适用参数会被拒。已有共同背景时在顶层传一次 parentContext（只附带给新建成员），续派成员只在各自 text 写变化；用 key + dependsOn 排依赖，afterTaskId 引用已有任务；Huddle 仅供局部协商。任务对象返回的 reuse 摘要（最近活动、上下文、历史累计输入缓存占比 0-100）只作相关性参考，不是缓存仍有效承诺；同源或热会话优先续派，长闲置且无关再短交接新建。AGY 不自动选用，仅按用户指定的型号或角色派发，不自动换型或重派。默认 wakeOn=all、passive_then_barrier，忙时附带，整批只形成一份逻辑回执；有回调时等回调结束本轮，不轮询。重试复用 clientRequestId 和参数。',{
      dispatchDeadlineMs:dispatchDeadlineSchema,
      wakeOn:z.enum(['each','all']).default('all').describe('all=整组全部终态后只唤醒一次；each=每个成员各自回调。'),
      delivery:z.enum(['wait','callback','passive','passive_then_barrier']).optional().describe('默认 passive_then_barrier：忙时工具末尾附进度，空闲齐活或致命失败只唤醒一次。passive 仅附带进度，不唤醒；wait 自行领取；callback 兼容原回调，wakeOn=each 默认使用它。'),
      parentContext:parentContextSchema,
      tasks:z.array(batchMemberSchema).min(1).max(16).describe('新建成员默认省略 model、role、effort，按 need 选预设，省略 need 沿用 Auto；续派成员以 taskId 指定原任务，只传增量 text 和适用显式参数，不填默认角色/权限/模型/执行方式。每个成员可单独指定 workstream/model/effort/role/label/approval/readOnly/writablePaths/execution/fallbackModels/maxRetries/key/dependsOn/afterTaskId（role/execution 不可用于续派）。'),
      clientRequestId:z.string().min(1).max(160).optional(),
      fallbackModels:z.array(z.string().min(1).max(512)).max(8).optional().describe('批次顶层显式授权的备用模型，仅被新建成员继承；不传则新建成员禁止换模型；续派成员不继承批次顶层，须在成员上显式指定。'),
      maxRetries:z.number().int().min(0).max(5).optional().describe('批次顶层同通道最大重试次数，成员可单独覆盖，AGY 不重试。'),
    },async({dispatchDeadlineMs,wakeOn,delivery,parentContext,tasks,clientRequestId,fallbackModels,maxRetries},extra)=>{
      const id=clientRequestId||randomUUID();
      return dispatchTool(id,extra,dispatchDeadlineMs,async(request,signal)=>{
        const parent=await boundParent(extra,request);
        for(const [index,member] of tasks.entries()){
          if(!member.taskId)continue;
          if(member.workstream!==undefined)throw Error('工作线标识不能与 taskId 同时指定');
          if(member.need!==undefined)throw Error(`批次成员 #${index+1}：续派沿用原任务，不接受 need`);
          if(member.role!==undefined)throw Error(`批次成员 #${index+1}：续派不能指定 role，原任务沿用既有角色和会话`);
          if(member.execution!==undefined)throw Error(`批次成员 #${index+1}：续派不能指定 execution，原任务沿用既有执行方式`);
          const requestedModel=member.model===undefined?undefined:member.model.trim();
          if(requestedModel!==undefined&&requestedModel!=='auto'&&!/^pi::[^/\s]+\/\S+$/.test(requestedModel))
            throw Error(`批次成员 #${index+1}：续派只能指定 Pi 模型（pi::提供方/型号）或 auto`);
          if(member.effort!==undefined&&!member.effort.trim())throw Error(`批次成员 #${index+1}：续派思考等级不能为空`);
        }
        const roles=tasks.some(member=>!member.taskId&&!member.model&&(member.role||member.need))?((await request('GET','/api/cross-harness/roles')).roles||[]):[];
        const models=tasks.map(member=>{
          if(member.taskId||member.model)return member.model;
          const entry=presetFor(roles,member);
          if(!entry)return;
          member.role=entry.id;
          member.effort??=entry.effort;
          return entry.model;
        });
        const explicit=[...new Set(tasks.flatMap((member,index)=>member.taskId||!models[index]?[]:[models[index]]))];
        const catalog=explicit.length?await resolveModels(request,explicit):undefined;
        const members=[];
        for(const [index,member] of tasks.entries()){
          if(member.taskId){
            const requestedModel=member.model===undefined?undefined:member.model.trim();
            const requestedEffort=member.effort===undefined?undefined:member.effort.trim();
            members.push({
              taskId:member.taskId,text:member.text,
              ...(requestedModel!==undefined?{model:requestedModel}:{}),
              ...(requestedEffort!==undefined?{effort:requestedEffort}:{}),
              ...(member.label!==undefined?{label:member.label}:{}),
              ...(member.approval!==undefined?{approval:member.approval}:{}),
              ...(member.readOnly!==undefined?{readOnly:member.readOnly}:{}),
              ...(member.writablePaths!==undefined?{writablePaths:member.writablePaths}:{}),
              ...(member.key!==undefined?{key:member.key}:{}),
              ...(member.dependsOn!==undefined?{dependsOn:member.dependsOn}:{}),
              ...(member.afterTaskId!==undefined?{afterTaskId:member.afterTaskId}:{}),
              ...(member.fallbackModels!==undefined?{fallbackModels:member.fallbackModels}:{}),
              ...(member.maxRetries!==undefined?{maxRetries:member.maxRetries}:{}),
            });
            continue;
          }
          const model=models[index];
          if(model){
          const selected=findAvailableModel(catalog,model);
          if(!selected)throw Error(`批次成员 #${index+1} 的模型当前不可用，请刷新模型目录`);
          const dispatch=selected.dispatch??{available:true};
          if(!dispatch.available)throw Error(`批次成员 #${index+1}：${dispatch.reason||'该模型当前不支持统一子任务派发'}`);
          if(member.effort&&!selected.supportedReasoningEfforts?.some(level=>level.reasoningEffort===member.effort))throw Error(`批次成员 #${index+1} 不支持所选思考等级`);
          const roleEntry=roles.find(entry=>entry.id===member.role);
          assertNoFullOnlyNarrowing(selected,{approval:member.approval,readOnly:member.readOnly||(roleEntry?.readOnly===true),writablePaths:member.writablePaths!==undefined?member.writablePaths:roleEntry?.writablePaths},`批次成员 #${index+1}：`);
          if(member.execution==='native-schedule'&&selected.harness!=='zcode')throw Error('原生定时通道仅用于 ZCode 子代理');
        }
        members.push({workstream:member.workstream,model,effort:member.effort,text:member.text,role:member.role,label:member.label,approval:member.approval,readOnly:member.readOnly,writablePaths:member.writablePaths,execution:member.execution,...(member.key!==undefined?{key:member.key}:{}),...(member.dependsOn!==undefined?{dependsOn:member.dependsOn}:{}),...(member.afterTaskId!==undefined?{afterTaskId:member.afterTaskId}:{}),...(member.fallbackModels!==undefined?{fallbackModels:member.fallbackModels}:{}),...(member.maxRetries!==undefined?{maxRetries:member.maxRetries}:{})});
      }
      const response=await request('POST','/api/cross-harness/tasks/batch',{id,parentId:parent,wakeOn,delivery,parentContext,tasks:members,...(fallbackModels!==undefined?{fallbackModels}:{}),...(maxRetries!==undefined?{maxRetries}:{})});
      if(!response||response.parentId!==parent)throw Error('网关返回的批次没有绑定到当前会话');
      return {batchId:response.batchId,wakeOn:response.wakeOn,delivery:response.delivery,createdAt:response.createdAt,
        ...(response.duplicate?{duplicate:true}:{}),
        tasks:(response.members||[]).map(member=>({...batchMemberView(member),...(tasks[member.ordinal]?.workstream?{workstream:tasks[member.ordinal].workstream}:{})})),
        ...(response.concurrency?{concurrency:response.concurrency}:{}),
        ...(response.orchestrationMetrics?{orchestrationMetrics:response.orchestrationMetrics}:{}),
        ...(response.receipt?{receipt:response.receipt}:{})};
    });
  },{title:'批量派发子代理'});

  // Only model-facing status calls share this bounded, process-local cursor.
  // Card refreshes, list and wait never advance the status cursor.
  const statusCursors=new Map();
  tool('cross_harness_ack','确认已经拿到某个结果回执的指定版本（receiptId+version 例如来自批次完成回执或单轮结果）。重复确认同一版本幂等；旧版本无法覆盖新结果；未确认前重连可以重读同一回执。单任务 status/wait 的历史自动领取行为保持不变。',{
    receiptId:z.string().min(1).max(256),version:z.string().min(1).max(128),
  },async({receiptId,version},extra)=>{
    const parent=await boundParent(extra);
    return api('POST','/api/cross-harness/tasks/ack',{parentId:parent,receiptId,version});
  },{title:'确认回执',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}});

  tool('cross_harness_status','仅查用户要求、审批、回调异常或缺证项，禁止轮询。taskId + roundId 只领取指定原轮次；expectedVersion 不符拒绝。默认 compact，确需原文用 full；knownVersion 相同返回 unchanged，不重复领取。',{taskId:z.string().uuid(),roundId:z.string().min(1).max(256).optional(),expectedVersion:z.string().min(1).max(128).optional(),detail:z.enum(['compact','full']).optional().describe('compact=默认精简（约250字结论与上限列表）；full=返回完整结果。省略按 compact；长等/轮询探针不走此工具。'),knownVersion:z.string().min(1).max(128).optional().describe('上次读取的 progressVersion 或终态 version。相同时仅返回 unchanged，不重复领取；版本已变则照常返回（精简或全文）。与 expectedVersion 的领取校验并存，expectedVersion 不符仍拒绝领取。')},async({taskId,roundId,expectedVersion,detail,knownVersion},extra)=>{
    const parent=await boundParent(extra),detailMode=detail||'compact';
    const task=await getTask(taskId,parent,undefined,true,api,{roundId,expectedVersion},{
      detail:detailMode,knownVersion:knownVersion?.startsWith('progress:')?undefined:knownVersion,
    });
    const {progressVersion}=task;
    const key=JSON.stringify([parent,taskId,task.roundId]);
    const previous=statusCursors.get(key);
    statusCursors.delete(key);
    if(!progressVersion||!task.roundId||!['starting','queued','running'].includes(task.state)||task.error)
      return present(task,undefined,detailMode);
    const now=Date.now();
    const recent=previous&&now-previous.at<120000&&previous.version===progressVersion;
    const unchanged=knownVersion?knownVersion===progressVersion:!!recent;
    const repeats=unchanged?(recent?previous.repeats:0)+1:0;
    if(statusCursors.size>=512)statusCursors.delete(statusCursors.keys().next().value);
    statusCursors.set(key,{at:now,version:progressVersion,repeats});
    const guidance=repeats>=2?{waitGuidance:{action:'stop_polling',consecutiveUnchanged:repeats,
      message:'连续查询没有新进展。停止轮询并结束回合等回调；无回调且确实阻塞时用一次有界长等，不另找工作。'}}:{};
    if(unchanged&&(detailMode==='compact'||knownVersion===progressVersion))
      return {taskId,roundId:task.roundId,state:task.state,progressVersion,unchanged:true,detail:'compact',
        ...(task.activityStale?{activityStale:true}:{}),...guidance};
    return {...await present(task,undefined,detailMode),progressVersion,...guidance};
  });

  tool('cross_harness_wait','默认自动唤醒；仅依赖子任务结果且无法等回调时使用。timeoutMs 默认 15000，最长 300000；taskIds 至多 16 项，mode 默认 any。batchId 锁定固定成员和轮次；单项 taskId + roundId 仅领取原轮次。默认 compact，缺证才用 full。连续两次超时按 waitGuidance 停止轮询；仅 wait 模式稍后长等 180000-300000。',{
    taskId:z.string().uuid().optional().describe('单任务等待的任务 ID（向后兼容）。与 taskIds 二选一；同时传时合并去重。'),
    taskIds:z.array(z.string().uuid()).min(1).max(16).optional().describe('批量等待的任务 ID 数组（最多 16 个）。任一终态/全部终态语义由 mode 决定。'),
    batchId:z.string().min(1).max(160).optional().describe('等待一个批次（cross_harness_batch_start 返回的 batchId）：成员与轮次取自已落库的批次记录。'),
    cursor:z.string().min(1).max(4096).optional().describe('批次等待的续等游标，原样回传上一次结果里的 cursor。'),
    mode:z.enum(['any','all']).optional().describe('批量等待模式：any 任一任务进入终态即返回全批快照；all 等全部进入终态或超时再返回。不传时 taskIds 按 any，批次等待按该批次的 wakeOn 自行决定。单任务等待忽略此项。'),
    timeoutMs:z.number().int().min(1).max(300000).default(15000).describe('最多等待毫秒数，可达 300000（5 分钟），默认 15000。网关 HTTP 等待窗口为 timeoutMs+10000。连续两次超时仍在运行后请按 waitGuidance 停止短轮询，改用一次长等或等回调。'),
    roundId:z.string().min(1).max(256).optional(),expectedVersion:z.string().min(1).max(128).optional(),
    detail:z.enum(['compact','full']).optional().describe('compact=默认精简（约250字结论与上限列表）；full=返回完整结果。省略按 compact，领取语义与 detail=full 相同。'),
    knownVersion:z.string().min(1).max(128).optional().describe('已持有版本：单任务终态版本或批次回执版本未变时返回 unchanged 短响应且不领取；已变则照常等待并返回。批量 taskIds（>1）不支持，与 batchId 同用时比对批次回执版本。'),
  },async({taskId,taskIds,mode,timeoutMs,roundId,expectedVersion,batchId,cursor,detail,knownVersion},extra)=>{
    const parent=await boundParent(extra),detailMode=detail||'compact';
    if(batchId){
      if(taskId||taskIds?.length||roundId||expectedVersion)throw Error('batchId 等待不能同时传 taskId/taskIds/roundId/expectedVersion');
      const query=new URLSearchParams({parentId:parent,timeoutMs:String(timeoutMs),detail:detailMode});
      if(mode)query.set('mode',mode);
      if(cursor)query.set('cursor',cursor);
      if(knownVersion)query.set('knownVersion',knownVersion);
      query.set('batchId',batchId);
      const response=await api('GET',`/api/cross-harness/tasks/wait?${query}`,undefined,timeoutMs+10000);
      if(!response||response.batchId!==batchId)throw Error('批次不存在或不属于当前会话');
      return {...response,tasks:await Promise.all((Array.isArray(response.tasks)?response.tasks:[]).map(row=>present(row,undefined,detailMode)))};
    }
    if(cursor)throw Error('cursor 只能用于 batchId 等待');
    const ids=[...new Set([...(taskId?[taskId]:[]),...(taskIds||[])])];
    if(!ids.length)throw Error('cross_harness_wait 需要 taskId 或 taskIds');
    if(ids.length>16)throw Error('cross_harness_wait 最多同时等待 16 个任务');
    if((roundId||expectedVersion)&&ids.length>1)throw Error('roundId/expectedVersion 仅适用于单个任务等待，批量等待不能按轮次领取');
    if(knownVersion&&ids.length>1)throw Error('knownVersion 仅适用于单个任务或批次回执等待');
    if(ids.length===1){
      await getTask(ids[0],parent,undefined,false,api,{roundId},{detail:'compact'});
      const query=new URLSearchParams({parentId:parent,timeoutMs:String(timeoutMs),detail:detailMode,...(roundId?{roundId}:{}),...(expectedVersion?{expectedVersion}:{}),...(knownVersion?{knownVersion}:{})});
      const response=await api('GET',`/api/cross-harness/tasks/${encode(ids[0])}/wait?${query}`,undefined,timeoutMs+10000);
      if(response.task?.parentId!==parent)throw Error('子任务不存在或不属于当前会话');
      if(response.task.unchanged)return {taskId:response.task.id,state:response.task.state,...(response.task.roundId?{roundId:response.task.roundId}:{}),...(response.task.version?{version:response.task.version}:{}),...(response.task.reuse?{reuse:response.task.reuse}:{}),unchanged:true,detail:'compact'};
      const base=await present(response.task,undefined,detailMode);
      return {...base,...(response.waitGuidance?{waitGuidance:response.waitGuidance}:{})};
    }
    for(const id of ids)await getTask(id,parent,undefined,false,api,{},{detail:'compact'});
    const effectiveMode=mode||'any';
    const query=new URLSearchParams({parentId:parent,timeoutMs:String(timeoutMs),mode:effectiveMode,detail:detailMode});
    query.set('taskIds',ids.join(','));
    const response=await api('GET',`/api/cross-harness/tasks/wait?${query}`,undefined,timeoutMs+10000);
    if(!Array.isArray(response.tasks)||response.tasks.some(row=>row.parentId!==parent))throw Error('子任务不存在或不属于当前会话');
    const presented=await Promise.all(response.tasks.map(row=>present(row,undefined,detailMode)));
    return {tasks:presented,mode:response.mode||effectiveMode,...(response.waitGuidance?{waitGuidance:response.waitGuidance}:{}),...(response.unchanged?{unchanged:true,version:response.version}:{})};
  });

  tool('cross_harness_followup',dispatchTiming+'同源返工尽早续派，只传增量。可独立交接时优先同范围空闲热会话，旧任务名和历史命中率不代表缓存仍热。固定任务续派会沿用原模型。前 5 分钟优先续派，网关也会给有历史命中证据的路线延长优先窗口。同一工作线按相关性续派：单任务用本工具；同时有新工作线和同源续派时用一次 cross_harness_batch_start 混合提交（成员带 taskId）。保留原 taskId 和会话历史，只传变化和新增证据，不重灌背景；并行任务各自续派原任务，运行中补充用 cross_harness_steer，不为凑批重开；仅跨独立目标、确需隔离或原上下文明显失效/膨胀时才短交接另开。任务 reuse 摘要（最近活动、上下文、历史累计输入缓存占比 0-100）只作相关性参考，不代表缓存仍有效；同源或热会话优先续派，长闲置且无关再短交接新建。续派不把同型号当复用前提，不保证换模型缓存命中；省略 model 时固定任务沿用原模型，Pi 的 Auto 任务继续自动选型，显式型号仅覆盖本轮，传 auto 恢复自动选型。用户明确指定且通道支持时在原任务显式换模型或思考等级（本地 Pi 用 pi::提供方/型号，或 Auto 任务指定当轮型号），其他通道不支持原任务换型，不擅自换模型，失败不自动重派。同一目标可直接续派，Neon 审查转实施交给常规执行模型。续派不能传 role/execution，未显式指定时不填默认权限或执行方式。响应丢失时复用 clientRequestId 和参数。',{
    dispatchDeadlineMs:dispatchDeadlineSchema,
    model:z.string().trim().min(1).max(512).optional().describe('本地 Pi 续派保留原会话。Auto 任务指定型号仅覆盖本轮，下轮省略时重新选模。固定任务省略时保留型号。用户点名时传 pi::提供方/型号，传 auto 恢复自动选模。其他通道不支持原任务换型。'),
    effort:z.string().trim().min(1).max(80).optional().describe('本地 Pi 思考等级，默认沿用上轮。'),
    taskId:z.string().uuid(),text:z.string().trim().min(1).max(200000).describe('只写本轮改动、还要做什么和验收标准有何变化。父会话新增的关键证据也写进交接。'),
    approval:z.enum(['ask','auto','full']).optional().describe('审批方式。full-only 任务不支持在续轮加 ask/auto 收窄。'),
    readOnly:z.boolean().optional().describe('只读收窄。full-only 任务在续轮加此限制会被网关拒绝；普通只读续作通过任务正文限定不改文件，用户硬隔离须新建可强制模型任务。'),writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional().describe('可写路径收窄。full-only 任务在续轮加此限制会被网关拒绝；不要为迁就 full-only 静默丢弃用户硬隔离。'),clientRequestId:z.string().min(1).max(160).optional(),
    fallbackModels:z.array(z.string().min(1).max(512)).max(8).optional().describe('显式授权的备用模型；不传则禁止切换模型。'),
    maxRetries:z.number().int().min(0).max(5).optional().describe('同通道最大重试次数，Pi 和 ZCode 续派默认 1，AGY 不重试，其他默认 2。'),
  },async({dispatchDeadlineMs,taskId,text,model,effort,approval,readOnly,writablePaths,clientRequestId,fallbackModels,maxRetries},extra)=>{
    const id=clientRequestId||randomUUID();
    // No getTask pre-probe: the gateway followup route asserts task
    // ownership before touching the round, and the response parent check
    // below stays. The route writes the durable round first and receipts
    // early (acceptEarly), so the receipt wait cap is shorter than start's.
    return dispatchTool(id,extra,dispatchDeadlineMs,async(request,signal)=>{
      const parent=await boundParent(extra,request);
      const response=await request('POST',`/api/cross-harness/tasks/${encode(taskId)}/followup`,{id,parentId:parent,text,model,effort,approval,readOnly,writablePaths,...(fallbackModels!==undefined?{fallbackModels}:{}),...(maxRetries!==undefined?{maxRetries}:{})});
      if(response.task?.parentId!==parent)throw Error('子任务不存在或不属于当前会话');
      return present(response.task,signal);
    },10000);
  });

  tool('cross_harness_peek','查看自己派发的子任务最近的工具、文件和回复，默认最新轮次。不消费结果回执。',{
    taskId:z.string().uuid(),roundId:z.string().min(1).max(256).optional(),lines:z.number().int().min(1).max(100).default(20).describe('返回最近行数，1-100，默认 20。'),
  },async({taskId,roundId,lines},extra)=>{
    const parent=await boundParent(extra);
    const response=await api('POST',`/api/cross-harness/tasks/${encode(taskId)}/peek`,{parentId:parent,...(roundId?{roundId}:{}),lines});
    if(!response||response.parentId!==parent||response.taskId!==taskId||!response.roundId||(roundId&&response.roundId!==roundId))throw Error('子任务不存在或不属于当前会话');
    return response;
  },{title:'查看子任务进展',annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}});

  tool('cross_harness_steer','向当前会话名下子任务的指定轮次定向注入补充指令（纠偏、补证据或改验收口径），不新建轮次。roundId 必填，须为该子任务当前运行轮次；text 至多 16000 字。仅父会话自身任务可用。guide 表示已送入本轮，queue 表示原生排队，uncertain 表示送达未确认。响应丢失用原 clientRequestId 重试。',{
    taskId:z.string().uuid(),roundId:z.string().min(1).max(256),text:z.string().trim().min(1).max(16000).describe('只写要注入该轮次的补充指令、纠偏或新增证据。'),
    clientRequestId:z.string().min(1).max(160).optional().describe('幂等请求 id；省略时由工具生成，响应丢失后须用相同值重试。'),
  },async({taskId,roundId,text,clientRequestId},extra)=>{
    const parent=await boundParent(extra),id=clientRequestId||randomUUID();
    const response=await api('POST',`/api/cross-harness/tasks/${encode(taskId)}/steer`,{parentId:parent,roundId,text,id},45000);
    if(!response||response.parentId!==parent||response.taskId!==taskId||response.roundId!==roundId)throw Error('子任务不存在或不属于当前会话');
    return response;
  },{title:'补充子任务指令',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false}});

  tool('cross_harness_answer','回答自己派发的子任务标有 [ask_parent] 的工作问题。仅用于任务澄清，不处理权限、用户确认或密钥。',{
    taskId:z.string().uuid(),roundId:z.string().min(1).max(256),approvalId:z.string().min(1).max(512),answer:z.string().trim().min(1).max(20000),
  },async({taskId,roundId,approvalId,answer},extra)=>{
    const parent=await boundParent(extra);
    const task=await getTask(taskId,parent,undefined,false);
    if(task.state!=='waiting_approval'||(task.roundId||task.rounds?.at(-1)?.id)!==roundId)throw Error('子任务当前轮次没有待回答的问题');
    const row=(await pendingApprovals(task)).find(a=>a.id===approvalId);
    const native=row?.method==='item/tool/requestUserInput';
    const questions=(native||row?.method==='agent/question')&&row.approvalType==='question'?JSON.parse(row.detail||'{}').questions:null;
    const question=Array.isArray(questions)&&questions.length===1?questions[0]:undefined;
    if(!question||question.isSecret||question.is_secret||typeof question.id!=='string'||!question.id.trim()||
      (!native&&question.id!=='q0')||!question.question?.startsWith('[ask_parent] '))throw Error('仅能回答明确发给父会话的工作问题');
    await api('POST',`/api/approvals/${encode(approvalId)}/answer`,{threadId:task.childId,answers:{[question.id]:{answers:[answer]}}});
    return {taskId,roundId,approvalId,answered:true};
  },{title:'回答子任务问题'});

  tool('cross_harness_stop','停止当前会话名下正在运行的子任务。',{taskId:z.string().uuid()},async({taskId},extra)=>{
    const parent=await boundParent(extra);await getTask(taskId,parent,undefined,false);
    const response=await api('POST',`/api/cross-harness/tasks/${encode(taskId)}/stop`,{parentId:parent},45000);
    if(response.task?.parentId!==parent)throw Error('子任务不存在或不属于当前会话');
    return present(response.task);
  });

  if(enableUiApproval){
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
  }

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
