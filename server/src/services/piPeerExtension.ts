// Sibling messaging for a Pi session the gateway launched as a local
// CrossHarness child task.
//
// Why an extension: Pi has no MCP injection in this gateway, and a resident
// stdio MCP client would add a second long-lived process per session. This
// extension loads into the Pi process that is already running, and each tool
// call makes ONE loopback request to the same authenticated
// /api/cross-harness/peer/* entry the peer-only MCP server uses (the Huddle
// tools below forward to the agent bus's /api/cross-harness/huddle/:action
// entry under the same childId binding and proof header). That keeps the
// reach and the permission checks identical to that entry: the gateway resolves
// the sender from its own child-session link and validates every target against
// the same parent and project.
//
// Identity: only the host can bind it. The gateway injects
// CODEX_MOBILE_CONTROL_PEER_CHILD_ID into this child's environment when it
// spawns the session for a real child task, and into an ordinary
// gateway-hosted Pi session under its own thread id, together with a
// host-minted per-session proof in CODEX_MOBILE_CONTROL_PEER_PROOF that this
// extension presents as a request header (never a tool parameter or URL part).
// No tool accepts a sender id, the parameter schemas reject unknown fields,
// and a session without that binding registers nothing at all. The gateway
// revalidates the binding against its task links and its hosted-session
// registry on every call, so the environment value alone never authorizes
// anything.
//
// Transport: the request rules are NOT re-implemented here. This module imports
// the same cross-harness-gateway.mjs the peer-only MCP server uses, so the bearer
// token, loopback-only target, HTTPS CA pinning and the ABSOLUTE 45s deadline are
// shared rather than copied. Dependency closure for this file: node builtins plus
// that one sibling script, which itself imports only node builtins.
const identityVariable = 'CODEX_MOBILE_CONTROL_PEER_CHILD_ID';
// server/scripts next to this file's compiled dist/services location — the same
// directory the installer already ships for the peer-only MCP entry.
const gatewayModuleUrl = new URL('../../scripts/cross-harness-gateway.mjs', import.meta.url);
let gatewayModule: Promise<any> | undefined;
// The binding has to be a plausible session id, not an arbitrary model-supplied
// string: the gateway rejects anything it did not link to a child task, and this
// rejects the obvious junk before a request is even attempted.
const identityPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

const text = (value: unknown) => ({type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value)});

/**
 * One authenticated loopback call through the shared gateway entry. Nothing is
 * cached: no agent, socket or client outlives the call, and the caller's abort
 * signal is composed with the shared absolute deadline inside that module.
 */
async function gatewayRequest(method: string, pathname: string, body: unknown, signal?: AbortSignal, sessionProof = process.env.CODEX_MOBILE_CONTROL_PEER_PROOF) {
  gatewayModule ??= import(gatewayModuleUrl.href);
  const {requestGateway} = await gatewayModule;
  // The host-minted per-session proof rides as a header only: never a tool
  // parameter, never in the URL, never in tool output.
  const proof = sessionProof?.trim();
  return requestGateway(method, pathname, body, undefined, signal, proof ? {'x-peer-session-proof': proof} : undefined);
}

/**
 * Resolves the child-session binding the host injected at spawn time. Returns
 * undefined when this Pi session is not a gateway-managed child task, which is
 * what keeps these tools off every ordinary Pi session.
 */
export function peerIdentity(env: Record<string, string | undefined> = process.env) {
  const raw = typeof env[identityVariable] === 'string' ? env[identityVariable]!.trim() : '';
  return identityPattern.test(raw) ? raw : undefined;
}

/**
 * Pi calls the default export with its ExtensionAPI. Typed as `any` for the same
 * reason the other extensions here are: this file must load inside the installed
 * Pi without depending on its type packages from this build.
 */
export default function piPeerExtension(pi: any) {
  const child = peerIdentity();
  // Not a CrossHarness child task: register nothing so the model's tool set is
  // exactly what it was before this extension existed.
  if (!child) return;
  // Only append to this result. A missing hook, older gateway or delayed
  // read leaves the original result and the idle receipt untouched.
  const proof=process.env.CODEX_MOBILE_CONTROL_PEER_PROOF?.trim();
  if(!proof)return registerPeerTools(pi,child);
  let dirty=false,fetching=false,watch:AbortController|undefined;
  let remindAt=0,progressAck:string|null=null;
  let displayedQuestions=new Set<string>();
  const subscribe=async(signal:AbortSignal)=>{
    let backoff=1000;
    while(!signal.aborted){
      try{
        gatewayModule??=import(gatewayModuleUrl.href);
        const {requestGateway}=await gatewayModule;
        await requestGateway('POST','/api/cross-harness/tasks/progress-stream',{parentId:child},
          26*60_000,signal,{'x-peer-session-proof':proof},()=>{if(!signal.aborted)dirty=true;});
        backoff=1000;
      }catch{
        if(signal.aborted)return;
        await new Promise<void>(resolve=>setTimeout(resolve,backoff).unref());
        backoff=Math.min(30_000,backoff*2);
      }
    }
  };
  // Pi appends this custom message after the user input, before the provider
  // request. Confirm only the exact message that Pi accepted into this run.
  if(process.env.CODEX_MOBILE_CONTROL_ASK_PARENT!=='1'){
    let resumeClaim:string|undefined;
    pi.on?.('before_agent_start',async(event:any)=>{
      resumeClaim=undefined;
      if(event.messageType==='custom')return;
      try{
        const mail=await gatewayRequest('POST','/api/cross-harness/peer/resume',{childId:child},AbortSignal.timeout(300),proof);
        if(!mail?.claim||!mail.text)return;
        resumeClaim=mail.claim;
        return {message:{customType:'cmc-huddle',content:mail.text,display:true,details:{claim:mail.claim}}};
      }catch{dirty=true;}
    });
    pi.on?.('message_start',(event:any)=>{
      const message=event.message;
      if(!resumeClaim||message?.role!=='custom'||message.customType!=='cmc-huddle'||message.details?.claim!==resumeClaim)return;
      const claim=resumeClaim;
      resumeClaim=undefined;
      void gatewayRequest('POST','/api/cross-harness/peer/injected',{childId:child,claim},AbortSignal.timeout(3000),proof)
        .then(ack=>{if(ack?.more)dirty=true;if(ack?.nextAt)remindAt=ack.nextAt;})
        .catch(()=>{dirty=true;});
    });
  }
  pi.on?.('agent_start',()=>{
    watch?.abort();
    watch=new AbortController();
    void subscribe(watch.signal);
  });
  const stop=()=>{watch?.abort();watch=undefined;};
  pi.on?.('agent_end',stop);
  pi.on?.('session_shutdown',stop);
  pi.registerCommand?.('cmc-huddle',{
    description:'领取网关预留的同事消息',
    handler:async(claim:string,ctx:any)=>{
      if(!/^native:[a-f0-9-]{36}$/.test(claim)||!ctx.isIdle())throw Error('Huddle 唤醒不可用');
      const {text}=await gatewayRequest('POST','/api/cross-harness/peer/pi-wake',{childId:child,claim},AbortSignal.timeout(3000),proof);
      if(!text||!ctx.isIdle())throw Error('Huddle 会话已变化');
      pi.sendMessage({customType:'cmc-huddle',details:{claim},content:text,display:true},{triggerTurn:true});
    },
  });
  pi.on?.('tool_result',async(event:any)=>{
    if(fetching||(!dirty&&(!remindAt||Date.now()<remindAt)))return;
    if(!Array.isArray(event.content)||event.isError||event.toolName==='cross_harness_peers'||event.toolName==='cross_harness_peer_history')return;
    dirty=false;fetching=true;remindAt=0;
    try{
      const response=await gatewayRequest('POST','/api/cross-harness/tasks/progress',{parentId:child,mail:true,...(progressAck?{progressAck}:{})},AbortSignal.timeout(200),proof);
      if(response&&Object.prototype.hasOwnProperty.call(response,'progressAck'))progressAck=typeof response.progressAck==='string'&&response.progressAck?response.progressAck:null;
      if(response?.more)dirty=true;
      if(response?.nextAt>Date.now())remindAt=response.nextAt;
      const tail=[];
      if(Array.isArray(response?.lines)&&response.lines.length&&response.lines.every((line:unknown)=>typeof line==='string')){
        tail.push(text(response.lines.slice(0,3).join('\n')));
      }
      const questions=new Set<string>();
      for(const notice of Array.isArray(response?.questions)?response.questions:[]){
        if(typeof notice?.id!=='string'||typeof notice?.text!=='string'||questions.has(notice.id))continue;
        questions.add(notice.id);
        if(!displayedQuestions.has(notice.id))tail.push(text(notice.text));
      }
      displayedQuestions=questions;
      const mail=response?.mail;
      if(typeof mail?.text==='string'&&mail.text&&typeof mail.claim==='string'&&mail.claim){
        tail.push(text(mail.text));
        remindAt=Date.now()+31_000;
        setImmediate(()=>{
          void (async()=>{
            for(let attempt=0;attempt<2;attempt++){
              try{
                const ack=await gatewayRequest('POST','/api/cross-harness/peer/injected',{childId:child,claim:mail.claim},AbortSignal.timeout(3000),proof);
                if(ack?.more)dirty=true;if(ack?.injected)remindAt=ack.nextAt||0;
                return;
              }catch{
                if(attempt>0)remindAt=Date.now()+31_000;
              }
            }
          })();
        });
      }
      if(tail.length)return {content:[...event.content,...tail]};
    }catch{remindAt=Date.now()+5000;}finally{fetching=false;}
  });
  registerPeerTools(pi,child);
}
function registerPeerTools(pi:any,child:string){
  const isSubagent = process.env.CODEX_MOBILE_CONTROL_ASK_PARENT === '1';
  // Clip only large, successful searches. Keep the tail (including any
  // gateway mail), failures and non-search commands such as builds intact.
  if(isSubagent)pi.on?.('tool_result',(event:any)=>{
    if(event.isError||event.parentToolCallId||!['bash','powershell'].includes(event.toolName))return;
    const command=event.input?.command;
    if(typeof command!=='string')return;
    // Mixed builds/tests must retain their complete output. Only compact a
    // compound command if every statement is a listing or a search.
    const search=command.trim().replace(/^(?:cd|Set-Location)\s+[^;\r\n&]+(?:;|&&|\r?\n)\s*/i,'');
    if(/[&{}]|\$\(|\|\|/.test(search))return;
    const commands=search.split(/[;\r\n]+/).map(s=>s.trim()).filter(Boolean);
    if(!commands.length||commands.some(cmd=>{
      const [first,...pipes]=cmd.split('|').map(s=>s.trim());
      if(!/^(?:(?:rg|grep|Select-String|Get-ChildItem|ls|dir)\b|git\s+(?:status|log|ls-files)\b)/i.test(first))return true;
      return pipes.some(p=>!/^(?:select(?:-object)?|out-string|sort(?:-object)?|format-(?:table|list)|head|tail|grep|rg|select-string)(?:\s|$)/i.test(p));
    }))return;
    if(!Array.isArray(event.content))return;
    const part=event.content[0];
    if(part?.type!=='text'||typeof part.text!=='string'||part.text.length<=10000)return;
    const value=part.text;
    const excerpt=value.slice(0,8000)+'\n… 中间省略 '+(value.length-9600)+' 字符。请缩小目录或匹配范围，按命中行读取所需片段。…\n'+value.slice(-1600);
    return {content:[{...part,text:excerpt},...event.content.slice(1)]};
  });
  // Ordinary Pi peers also have a childId. Only delegated agents get a
  // smaller first page. Let Pi handle images, byte limits and continuation
  // offsets; leave explicit ranges and programmatic nested reads alone.
  if (isSubagent) pi.on?.('tool_call', (event: any) => {
    if (event.toolName !== 'read' || event.parentToolCallId) return;
    const input = event.input;
    if (typeof input?.path === 'string' && input.offset === undefined && input.limit === undefined)
      input.limit = 240;
  });
  if (isSubagent) pi.registerTool({
    name: 'cross_harness_ask_parent',
    label: '向父会话提问',
    description: '向派发任务的父会话澄清阻塞工作的具体问题，等待回答后继续。本工具不能申请权限或代替用户确认。',
    parameters: {
      type: 'object', properties: {question: {type: 'string', minLength: 1, maxLength: 2000}},
      required: ['question'], additionalProperties: false,
    },
    execute: async (_id:string, {question}:{question:string}, signal:AbortSignal, _update:unknown, ctx:any) => {
      const answer=await ctx.ui.input('[ask_parent] '+question, undefined, {signal});
      const value=typeof answer==='string'?{answer}:{cancelled:true};
      return {content:[text(value)],details:value};
    },
  });
  pi.registerTool({
    name: 'cross_harness_peers',
    label: '兄弟子任务',
    description: '列出同项目的子任务、运行中的主会话与近期在线的空闲主会话。纯发现、只读，不标任何已读。query 按名称/模型/ID 过滤，limit 限定条数，includeIdle=false 只看运行中对象。发送方身份由宿主注入，本工具不接受发送者参数。返回附带 inboxSummary（本人信箱未读摘要，纯只读）。',
    parameters: {
      type: 'object',
      properties: {
        query: {type: 'string', minLength: 1, maxLength: 256},
        limit: {type: 'number', minimum: 1, maximum: 500},
        includeIdle: {type: 'boolean'},
      },
      additionalProperties: false,
    },
    annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const search = new URLSearchParams({childId: child});
      if (typeof params?.query === 'string' && params.query.trim()) search.set('query', params.query.trim());
      if (Number.isInteger(params?.limit)) search.set('limit', String(Math.min(Math.max(params.limit, 1), 500)));
      if (typeof params?.includeIdle === 'boolean') search.set('includeIdle', params.includeIdle ? '1' : '0');
      const response = await gatewayRequest('GET', `/api/cross-harness/peer/targets?${search}`, undefined, signal);
      const value = {targets: response?.targets || [], ...(response?.inboxSummary ? {inboxSummary: response.inboxSummary} : {})};
      return {content: [text(value)], details: value};
    },
  });
  pi.registerTool({
    name: 'cross_harness_peer_history',
    label: 'peer 记录',
    description: '按时间倒序预览 peer 记录与 inboxSummary，不轮询。传 messageId 只读指定消息；收件人确认已读时加 markRead:true；处理完毕确认已处理时加 markProcessed:true（须指定 messageId，仅确认该条并停止提醒）。告知和回复仅在投递后新回合有对应输出时自动已读。显式交接须用 reply 回复，标记已读或已处理不结案。',
    parameters: {
      type: 'object',
      properties: {limit: {type: 'number', minimum: 1, maximum: 100, default: 20}, messageId: {type: 'string', minLength: 1, maxLength: 256}, markRead: {type: 'boolean'}, markProcessed: {type: 'boolean'}},
      additionalProperties: false,
    },
    annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const limit = Number.isInteger(params?.limit) ? Math.min(Math.max(params.limit, 1), 100) : 20;
      const search = new URLSearchParams({childId: child, limit: String(limit), ...(params?.markRead === true ? {markRead: '1'} : {}), ...(params?.markProcessed === true ? {markProcessed: '1'} : {})});
      if (typeof params?.messageId === 'string') search.set('messageId', params.messageId);
      const response = await gatewayRequest('GET', `/api/cross-harness/peer/history?${search}`, undefined, signal);
      const value = {messages: response?.messages || [], ...(response?.inboxSummary ? {inboxSummary: response.inboxSummary} : {})};
      return {content: [text(value)], details: value};
    },
  });
  const peerSendDescription = '需要对方核对、接手或回复时显式传 kind=ask，空闲或运行状态未知也一样。确认收到用 ackPolicy=received，要求回报结果用 completed。仅供知悉用 tell。发送后看 deliveryState 和 autoWake；只入箱或 autoWake=false 时说明待对方读取，勿重复发送。targetTaskId 填任务或会话 ID。负责人不明时用 discover_agents，按 charter 选人、doing 避重。本机已连接项目可直接私聊，撤权后不重连。忙时随工具附带，不打断。Codex、Pi 主会话自然空闲时合并唤醒未处理的 ask 和有效回复，tell 达到设定条数后合并唤醒（默认 10 条）。autoWake=false 仅留言，原子任务需继续时用 followupTaskId 续派并引用 messageId。收到 ask 用 reply 和原消息 ID 回复。完成型交接需填 ackStatus=completed 或 blocked。reply 不回谢，不轮询。响应丢失用原 clientRequestId 重试。';
  const sendPeerParameters = {
    type: 'object',
    properties: {
      targetTaskId: {type: 'string', minLength: 1, maxLength: 256},
      text: {type: 'string', minLength: 1, maxLength: 20000},
      kind: {type: 'string', enum: ['ask', 'tell', 'reply'], description: 'ask=请接手或确认，含空闲会话。tell=纯告知，默认入池。reply=回复，须带 replyTo。省略时有 replyTo 按 reply，否则按 tell。'},
      ackPolicy: {type: 'string', enum: ['none','received','completed'], description: '本地交接需确认收到用 received，需完成后回报用 completed，均按 ask 投递。none 不要求额外回执。'},
      ackStatus: {type: 'string', enum: ['received','completed','blocked'], description: '仅回复显式交接时填。按要求用 received 或 completed，无法完成用 blocked，并在正文说明。'},
      replyTo: {type: 'string', minLength: 1, maxLength: 256},
      replaceMessageId: {type: 'string', minLength: 1, maxLength: 256, description: '替换自己发给同一收件人且尚未投递的消息。误发 tell 时传其 messageId 和 kind=ask。'},
      clientRequestId: {type: 'string', minLength: 1, maxLength: 160},
      expiresAt: {type: 'string', minLength: 1, maxLength: 64, description: 'ISO 过期时间（ask/tell，至多一周）；reply 不能单独设置。'},
      rootAskId: {type: 'string', minLength: 1, maxLength: 256, description: '派生转问的根提问 ID（服务端按提问树防环并折半预算）。'},
      parentAskId: {type: 'string', minLength: 1, maxLength: 256, description: '直接来源提问 ID（服务端查库校验 chainPath 并折半预算）。'},
      budget: {type: 'number', minimum: 1, maximum: 64, description: '新根提问的初始转发额度（默认 16，转问时自动折半）。'},
    },
    required: ['targetTaskId', 'text'],
    additionalProperties: false,
  };
  const executePeerSend = async (_toolCallId: string, params: any, signal?: AbortSignal) => {
    const body = {
      childId: child,
      targetTaskId: String(params?.targetTaskId ?? ''),
      text: String(params?.text ?? ''),
      ...(params?.kind === 'ask' || params?.kind === 'tell' || params?.kind === 'reply' ? {kind: params.kind} : {}),
      ...(typeof params?.ackPolicy === 'string' ? {ackPolicy: params.ackPolicy} : {}),
      ...(typeof params?.ackStatus === 'string' ? {ackStatus: params.ackStatus} : {}),
      ...(typeof params?.replyTo === 'string' ? {replyTo: params.replyTo} : {}),
      ...(typeof params?.replaceMessageId === 'string' ? {replaceMessageId: params.replaceMessageId} : {}),
      ...(typeof params?.clientRequestId === 'string' ? {clientRequestId: params.clientRequestId} : {}),
      ...(typeof params?.expiresAt === 'string' ? {expiresAt: params.expiresAt} : {}),
      ...(typeof params?.rootAskId === 'string' ? {rootAskId: params.rootAskId} : {}),
      ...(typeof params?.parentAskId === 'string' ? {parentAskId: params.parentAskId} : {}),
      ...(Number.isInteger(params?.budget) ? {budget: params.budget} : {}),
    };
    const value = await gatewayRequest('POST', '/api/cross-harness/peer/send', body, signal);
    return {content: [text(value)], details: value};
  };
  pi.registerTool({
    name: 'cross_harness_peer_send',
    label: '发送 peer 消息',
    description: peerSendDescription,
    parameters: sendPeerParameters,
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false},
    execute: executePeerSend,
  });
  // Stage-3 bus alias over the identical peer send path (same ACL/quota/depth).
  pi.registerTool({
    name: 'send_peer_message',
    label: '发送 peer 消息（总线）',
    description: peerSendDescription,
    parameters: sendPeerParameters,
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false},
    execute: executePeerSend,
  });
  pi.registerTool({
    name: 'publish_event',
    label: '发布总线事件',
    description: '向跨 Harness 事件总线发布一条标准化事件。事件发送者由宿主注入的会话绑定强制写入，工具不接受 agentId 发起伪造。',
    parameters: {
      type: 'object',
      properties: {
        type: {type: 'string', enum: ['turn.completed', 'approval.requested', 'error', 'artifact.ready', 'agent.registered', 'agent.status', 'agent.expired', 'peer.message', 'handoff.written']},
        summary: {type: 'string', maxLength: 500},
        generation: {type: 'number', minimum: 1},
      },
      required: ['type'],
      additionalProperties: false,
    },
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false},
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const body = {
        childId: child,
        type: String(params?.type ?? ''),
        ...(typeof params?.summary === 'string' ? {summary: params.summary} : {}),
        ...(Number.isInteger(params?.generation) ? {generation: params.generation} : {}),
      };
      const response = await gatewayRequest('POST', '/api/cross-harness/huddle/publish-event', body, signal);
      const value = {event: response?.event};
      return {content: [text(value)], details: value};
    },
  });
  // Huddle role/discovery/handoff are gateway agent-bus entries, forwarded
  // under the same injected child binding and proof header. They add no send
  // path: a discovered agent is addressed only through cross_harness_peer_send
  // above, under its existing ACL and quota.
  pi.registerTool({
    name: 'huddle_me',
    label: '更新协作信息',
    description: '主会话接手多步工作时用一次调用登记 name、charter（负责范围）和 doing（当前目标）。分工变化更新 charter，阶段变化更新 doing，空闲清空 doing。只传变化，不写工具流水。无参查看。',
    parameters: {
      type: 'object',
      properties: {name: {type:'string',minLength:1,maxLength:80},charter: {type:'string',maxLength:500},doing: {type:'string',maxLength:500}},
      additionalProperties:false,
    },
    execute: async (_toolCallId:string, params:any, signal?:AbortSignal) => {
      const {name,charter,doing}=params;
      const response=await gatewayRequest('POST','/api/cross-harness/huddle/me',{childId:child,name,charter,doing},signal);
      const value={agent:response.agent};
      return {content:[text(value)],details:value};
    },
  });
  pi.registerTool({
    name: 'declare_role',
    label: '声明协作角色',
    description: '声明本会话在协作台中的角色（短标签，如「实现」「审查」）。绑定到宿主注入的当前会话，工具不接受发送者或会话参数。',
    parameters: {
      type: 'object',
      properties: {role: {type: 'string', minLength: 1, maxLength: 80}},
      required: ['role'],
      additionalProperties: false,
    },
    annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false},
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const response = await gatewayRequest('POST', '/api/cross-harness/huddle/declare-role', {childId: child, role: String(params?.role ?? '').trim()}, signal);
      const value = {agent: response?.agent};
      return {content: [text(value)], details: value};
    },
  });
  pi.registerTool({
    name: 'discover_agents',
    label: '协作组 Agent',
    description: '按 charter 找长期负责人，doing 是当前工作，currentTask 可能沿用旧标题。无参数时只列出同一协作组、以及既有 peer 授权范围内可寻址的 Agent（含 role、当前活动 activity、本回合项目内相对路径 files 与 initiator 发起人）；带 harness/status/workspacePrefix/limit 任一过滤时改走全机发现注册表，只返回名片字段（不含任务/活动/文件详情，initiator 仅类型与通用标签）。发送方身份由宿主注入。跨项目本机主会话可以按 ID 发送，网关在首次发信时自动核验双方，发现本身不授权。',
    parameters: {
      type: 'object',
      properties: {
        harness: {type: 'string', minLength: 1, maxLength: 128},
        status: {type: 'string', enum: ['idle', 'running', 'waiting_approval', 'waiting_lease', 'error']},
        workspacePrefix: {type: 'string', minLength: 1, maxLength: 4096},
        limit: {type: 'number', minimum: 1, maximum: 500},
      },
      additionalProperties: false,
    },
    annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const wide = Boolean(params?.harness || params?.status || params?.workspacePrefix || params?.limit);
      const response = wide
        ? await gatewayRequest('POST', '/api/cross-harness/huddle/agent-discover', {
            childId: child,
            ...(params.harness ? {harness: String(params.harness)} : {}),
            ...(params.status ? {status: String(params.status)} : {}),
            ...(params.workspacePrefix ? {workspacePrefix: String(params.workspacePrefix)} : {}),
            ...(Number.isInteger(params.limit) ? {limit: params.limit} : {}),
          }, signal)
        : await gatewayRequest('POST', '/api/cross-harness/huddle/discover-agents', {childId: child}, signal);
      const value = {agents: Array.isArray(response?.agents) ? response.agents : []};
      return {content: [text(value)], details: value};
    },
  });
  pi.registerTool({
    name: 'read_handoff',
    label: '读取交接',
    description: '按 handoffId 读取一条交接工件。网关按目标会话、组或节点权限及代次核验后才返回；无权或已撤销的交接会被拒。发送方身份由宿主注入。',
    parameters: {
      type: 'object',
      properties: {
        handoffId: {type: 'string', minLength: 1, maxLength: 256},
        expectedGeneration: {type: 'number', minimum: 1},
      },
      required: ['handoffId'],
      additionalProperties: false,
    },
    annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const response = await gatewayRequest('POST', '/api/cross-harness/huddle/read-handoff', {childId: child, handoffId: String(params?.handoffId ?? ''), ...(Number.isInteger(params?.expectedGeneration) ? {expectedGeneration: params.expectedGeneration} : {})}, signal);
      const value = {handoff: response?.handoff};
      return {content: [text(value)], details: value};
    },
  });
  pi.registerTool({
    name: 'hive_broadcast',
    label: '群播 @ 唤醒',
    description: '向协作组内广播消息。全员可读群事件，仅 mentions[] 显式点名的成员会写入信箱并触发唤醒（未点名不唤醒）。',
    parameters: {
      type: 'object',
      properties: {
        groupId: {type: 'string', minLength: 1, maxLength: 256},
        text: {type: 'string', minLength: 1, maxLength: 8000},
        requestId: {type: 'string', minLength: 1, maxLength: 160},
        mentions: {type: 'array', items: {type: 'string'}, maxItems: 16},
        rootAskId: {type: 'string', minLength: 1, maxLength: 256},
        parentAskId: {type: 'string', minLength: 1, maxLength: 256},
      },
      required: ['groupId', 'text', 'requestId'],
      additionalProperties: false,
    },
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const value = await gatewayRequest('POST', '/api/cross-harness/huddle/broadcast', {childId: child, ...params}, signal);
      return {content: [text(value)], details: value};
    },
  });
  pi.registerTool({
    name: 'hive_group_events',
    label: '读取房间增量事件',
    description: '读取协作组增量事件。盲答 open 轮次期间，服务端按宿主身份自动隔离他人尚未揭晓的答案。',
    parameters: {
      type: 'object',
      properties: {
        groupId: {type: 'string', minLength: 1, maxLength: 256},
        cursor: {type: 'string', maxLength: 256},
        limit: {type: 'number', minimum: 1, maximum: 100},
      },
      required: ['groupId'],
      additionalProperties: false,
    },
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const value = await gatewayRequest('POST', '/api/cross-harness/huddle/group-events', {childId: child, ...params}, signal);
      return {content: [text(value)], details: value};
    },
  });
  pi.registerTool({
    name: 'hive_room_tasks',
    label: '房间分工看板',
    description: '查看、认领或结项房间分工看板任务。claim 带 expectedRevision 乐观锁并做文件重叠冲突校验。',
    parameters: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['list', 'claim', 'complete']},
        groupId: {type: 'string', minLength: 1, maxLength: 256},
        taskId: {type: 'string', minLength: 1, maxLength: 128},
        expectedRevision: {type: 'number', minimum: 1},
        files: {type: 'array', items: {type: 'string'}, maxItems: 64},
      },
      required: ['action', 'groupId'],
      additionalProperties: false,
    },
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const {action, ...rest} = params;
      const endpoint = action === 'list' ? 'room-tasks' : action === 'claim' ? 'claim-task' : 'complete-task';
      const value = await gatewayRequest('POST', `/api/cross-harness/huddle/${endpoint}`, {childId: child, ...rest}, signal);
      return {content: [text(value)], details: value};
    },
  });
  pi.registerTool({
    name: 'hive_blind_answer',
    label: '提交盲答答案',
    description: '向当前盲答轮次提交本人独立答案。揭晓前他人不可见，全员交卷后原子揭晓。',
    parameters: {
      type: 'object',
      properties: {
        groupId: {type: 'string', minLength: 1, maxLength: 256},
        roundId: {type: 'string', minLength: 1, maxLength: 128},
        text: {type: 'string', minLength: 1, maxLength: 8000},
      },
      required: ['groupId', 'roundId', 'text'],
      additionalProperties: false,
    },
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const value = await gatewayRequest('POST', '/api/cross-harness/huddle/blind-answer', {childId: child, ...params}, signal);
      return {content: [text(value)], details: value};
    },
  });
  pi.registerTool({
    name: 'propose_huddle_room',
    label: '提议创建协作房间',
    description: '向人类管理者提议新建协作房间（模式、成员与初始席位权限），需经用户确认后才会实际创建。',
    parameters: {
      type: 'object',
      properties: {
        title: {type: 'string', minLength: 1, maxLength: 120},
        mode: {type: 'string', enum: ['free', 'split_work', 'blind']},
        memberAgentIds: {type: 'array', items: {type: 'string'}, minItems: 1, maxItems: 16},
        seatPolicies: {type: 'object'},
        requestId: {type: 'string', minLength: 1, maxLength: 160},
      },
      required: ['title', 'mode', 'memberAgentIds'],
      additionalProperties: false,
    },
    execute: async (_toolCallId: string, params: any, signal?: AbortSignal) => {
      const value = await gatewayRequest('POST', '/api/cross-harness/huddle/propose-room', {childId: child, ...params}, signal);
      return {content: [text(value)], details: value};
    },
  });
}
