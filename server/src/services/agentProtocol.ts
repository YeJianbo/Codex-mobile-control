export type Agent = 'codex'|'claude'|'antigravity'|'grok'|'deepseek'|'hermes'|'opencode'|'zcode'|'pi'|'commandcode'|'acp';
export const agentNames:Record<Agent,string>={codex:'Codex',claude:'Claude Code',antigravity:'Antigravity Cli',grok:'Grok Build',deepseek:'DeepSeek Harness',hermes:'Hermes',opencode:'OpenCode',zcode:'ZCode',pi:'Pi',commandcode:'Command Code',acp:'自定义 ACP'};
export function modelAgent(model=''):Agent { const prefix=model.split('::')[0];return Object.hasOwn(agentNames,prefix)&&prefix!=='codex'?prefix as Agent:'codex'; }
export function threadAgent(id=''):Agent {const end=id.indexOf('-');const prefix=end<0?id:id.slice(0,end);return Object.hasOwn(agentNames,prefix)&&prefix!=='codex'?prefix as Agent:'codex';}
let publicAgentAccess:Partial<Record<Agent,boolean>>={};
export function configurePublicAgentAccess(access:Partial<Record<Agent,boolean>>={}){publicAgentAccess={...access};}
export function publicAgentAllowed(agent:Agent){return publicAgentAccess[agent]!==false;}
import {editedFilePaths,claudeFileChange} from './agentFileChanges.js';
import {zcodeWorkflowProgressSummary} from './zcodeWorkflowProgress.js';
export type AgentUpdate={kind:'text'|'reasoning'|'tool'|'output'|'complete'|'session'|'result'|'plan'|'retry'|'retryFailed'|'queue'|'thinking'|'workflow'|'extui';id?:string;text?:string;name?:string;toolName?:string;toolKind?:string;error?:boolean;usage?:any;files?:string[];diff?:string;snapshot?:boolean;status?:'running'|'ok'|'error';
  runId?:string;workflowKind?:string;payload?:unknown;seq?:number;traceId?:string;
  /** queue/thinking carry structured values, not prose, so neither end has to parse text. */
  queue?:{steering:{text:string;id?:string}[];followUp:{text:string;id?:string}[]};level?:string;
  /** Pi extension UI state: one channel update at a time, structured like the wire record. */
  ui?:{channel:'status'|'widget'|'editor';key?:string;text?:string;lines?:string[];placement?:'aboveComposer'|'belowComposer'}};
// Public reasoning flows to the dedicated collapsed 思考 row; never fold it into message.delta or tools.
// AGY tool ids are snake_case verbs; give the mobile timeline readable titles (Codex parity).
const agyToolLabels:Record<string,string>={
  write_to_file:'写入文件',write_file:'写入文件',replace_file_content:'修改文件',multi_replace_file_content:'批量修改文件',
  edit_file:'编辑文件',sed_file:'编辑文件',run_command:'运行命令',grep_search:'搜索代码',list_dir:'列出目录',
  find_by_name:'查找文件',view_file:'查看文件',read_file:'读取文件',view_file_outline:'查看大纲',view_code_item:'查看符号',
  read_url_content:'读取网页',search_web:'搜索网页',open_browser_url:'打开网页',
  execute_browser_javascript:'执行浏览器脚本',capture_browser_screenshot:'浏览器截图',
  generate_image:'生成图片',notebook_edit:'编辑笔记本',manage_task:'管理任务',
  update_steps:'更新任务',update_focus:'切换焦点',
  invoke_subagent:'调用子代理',manage_subagents:'管理子代理',define_subagent:'定义子代理',send_message:'发送消息',
  schedule:'定时任务',call_mcp_tool:'调用 MCP 工具',ask_question:'向你提问',ask_user:'向你提问',
  ask_permission:'请求权限',ask_custom_permission:'请求权限',finish:'收尾',
};
const agyVerbalActions:Record<string,string>={
  ran:'运行',running:'正在运行',analyzed:'分析',analyzing:'正在分析',
  edited:'编辑',editing:'正在编辑',created:'新建',wrote:'写入',writing:'正在写入',
  started:'启动',starting:'正在启动',found:'查找',finding:'正在查找',
  defined:'定义',searched:'搜索',searching:'正在搜索',listed:'列出',listing:'正在列出',
  'checked task':'检查任务','killing task':'终止任务',checked:'检查',killed:'终止',
  sent:'发送',scheduled:'定时',asked:'提问',viewed:'查看',read:'读取',
};
export function agyToolLabel(name:string):string{
  if(agyToolLabels[name])return agyToolLabels[name];
  if(name.startsWith('browser_'))return '浏览器操作';
  if(name.endsWith('_subagent')||name==='define_subagent')return '子代理';
  return name;
}
export function agyVerbalAction(verb:string,toolName=''):string{
  const key=verb.trim().toLowerCase();
  if(key&&agyVerbalActions[key])return agyVerbalActions[key];
  return agyToolLabel(toolName)||verb.trim()||'执行工具';
}
function agyCompactLine(value:unknown,limit=60):string{
  if(typeof value!=='string')return '';
  const first=value.split(/\r?\n/).map(line=>line.trim()).find(Boolean)||'';
  return first.length>limit?first.slice(0,limit-1)+'…':first;
}
function agyParamTarget(params:Record<string,unknown>|undefined):string{
  if(!params||typeof params!=='object')return '';
  const summary=agyCompactLine(params.toolSummary??params.Description??params.focus??params.Prompt);
  if(summary&&!params.Path&&!params.TargetFile&&!params.AbsolutePath&&!params.file_path&&!params.filePath&&!params.path&&!params.CommandLine&&!params.command)return summary;
  if(typeof params.toolSummary==='string'&&params.toolSummary.trim())return agyCompactLine(params.toolSummary);
  if(typeof params.focus==='string'&&params.focus.trim())return agyCompactLine(params.focus);
  const rawPath=params.TargetFile??params.AbsolutePath??params.Path??params.file_path??params.filePath??params.path??params.DirectoryPath??params.SearchPath??params.SearchDirectory;
  if(typeof rawPath==='string'&&rawPath.trim()){
    const base=rawPath.trim().replace(/[\\/]+$/,'').split(/[\\/]/).pop()||rawPath.trim();
    const start=Number(params.StartLine??params.start_line),end=Number(params.EndLine??params.end_line);
    if(Number.isFinite(start)&&start>0)return `${base}#L${start}${Number.isFinite(end)&&end>=start?`-${end}`:''}`;
    return base;
  }
  const cmd=params.CommandLine??params.command??params.cmd??params.Query??params.query??params.Pattern??params.pattern??params.Role??params.Name??params.Url??params.url;
  return agyCompactLine(cmd);
}
export interface McpToolCall{serverName?:string;toolName?:string;args:Record<string,unknown>}
function mcpObject(value:unknown):Record<string,unknown>{
  if(typeof value==='string'){try{const parsed=JSON.parse(value);return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:{}}catch{return{}}}
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
}
function mcpString(obj:Record<string,unknown>,keys:string[]):string|undefined{
  for(const key of keys){const value=obj[key];if(typeof value==='string'&&value.trim())return value.trim();}
  return undefined;
}
/** AGY 把跨 Harness / Peer MCP 调用包成 call_mcp_tool,参数是 {ServerName,ToolName,Arguments}(键名大小写与嵌套形式不一,Arguments 可为对象或 JSON 字符串);这里统一解包,原始参数仍由调用方完整保留进 text 供详情展开。 */
export function unpackCallMcpTool(params:unknown):McpToolCall{
  const outer=mcpObject(params);
  return{serverName:mcpString(outer,['ServerName','serverName','server_name']),toolName:mcpString(outer,['ToolName','toolName','tool_name']),args:mcpObject(outer.Arguments??outer.arguments??outer.args)};
}
const mcpToolLabels:Record<string,string>={
  cross_harness_start:'派发子代理',cross_harness_wait:'等待子代理返回',cross_harness_status:'查看子代理进度',
  cross_harness_view:'查看子代理面板',cross_harness_followup:'向子代理追问',cross_harness_stop:'停止子代理',
  cross_harness_models:'查询可用子代理模型',cross_harness_roles:'查询子代理角色',cross_harness_approval:'处理子代理审批',
  cross_harness_peer_send:'向其他代理发送消息',send_peer_message:'向其他代理发送消息',cross_harness_peer_history:'读取代理消息记录',
  read_handoff:'读取交接工件',cross_harness_peers:'查找可通信代理',discover_agents:'发现可用代理',
};
function mcpModelShort(model:unknown):string{
  if(typeof model!=='string'||!model.trim())return '';
  const short=model.trim().split('::').pop()||'';
  for(const word of['ember','ecnu-max'])if(short.includes(word))return word;
  return agyCompactLine(short);
}
function mcpInnerTarget(args:Record<string,unknown>):string{
  const known=agyParamTarget(args);if(known)return known;
  for(const key of['targetTaskId','taskId','target','text','prompt','model','role']){
    const value=args[key];if(typeof value==='string'&&value.trim())return agyCompactLine(value);
  }
  return '';
}
export function mcpToolTitle(call:{toolName?:string;args?:Record<string,unknown>}):string{
  const toolName=call.toolName||'';
  if(!toolName)return'调用 MCP 工具';
  const args=call.args||{};
  const target=toolName==='cross_harness_start'
    ?mcpModelShort(args.model)||agyCompactLine(args.role)||agyCompactLine(args.text)||mcpInnerTarget(args)
    :mcpInnerTarget(args);
  const action=mcpToolLabels[toolName]||`MCP · ${toolName}`;
  return target?`${action} · ${target}`:action;
}
export function agyFormatToolTitle(toolName:string,options:{verb?:string;summary?:string;target?:string;params?:Record<string,unknown>}={}):string{
  if(toolName==='call_mcp_tool'){
    const unpacked=unpackCallMcpTool(options.params);
    if(unpacked.toolName){
      const base=mcpToolTitle(unpacked);
      const extra=agyCompactLine(options.summary)||agyCompactLine(options.target);
      return extra&&!base.includes(extra)?`${base} · ${extra}`:base;
    }
  }
  const action=options.verb?agyVerbalAction(options.verb,toolName):agyToolLabel(toolName);
  const detail=agyCompactLine(options.summary)||agyCompactLine(options.target)||agyParamTarget(options.params);
  if(!detail)return action;
  return detail===action?action:`${action} · ${detail}`;
}
/** 将 AGY Desktop/Agent markdown 复选框清单规范化为与 planEntriesText 一致的 ✓/进行中/待开始。 */
export function agyNormalizeChecklistText(markdown:string):string{
  return String(markdown||'').split(/\r?\n/).map(raw=>raw.trim()).filter(Boolean).map(line=>{
    const checked=/^[-*]\s*\[x\]\s*(.+)$/i.exec(line);
    if(checked)return `✓ ${checked[1].trim()}`;
    const progress=/^[-*]\s*\[[\/~]\]\s*(.+)$/.exec(line);
    if(progress)return `进行中 ${progress[1].trim()}`;
    const pending=/^[-*]\s*\[\s\]\s*(.+)$/.exec(line);
    if(pending)return `待开始 ${pending[1].trim()}`;
    return line;
  }).join('\n');
}
function recordText(value:unknown):string|undefined {
  if(value==null)return undefined;
  return typeof value==='string'?value:JSON.stringify(value);
}
/** 将 AGY `update_steps` 的 steps 数组格式化为统一的清单文本。 */
export function agyStepsChecklistText(steps:unknown):string{
  return (Array.isArray(steps)?steps:[]).filter((step:any)=>step&&typeof step.title==='string')
    .map((step:any)=>`${step.status==='done'?'✓':step.status==='in_progress'?'进行中':step.status==='skipped'?'跳过':step.status==='failed'?'失败':'待开始'} ${step.title}`).join('\n');
}
/** Plan/todo entries → the ✓/进行中/待开始 card text shared by live and history. */
export function planEntriesText(entries:unknown):string{
  return (Array.isArray(entries)?entries:[]).flatMap((entry:any)=>{
    const title=entry?.content??entry?.step??entry?.title;
    if(typeof title!=='string'||!title.trim())return [];
    const status=entry.status;
    const mark=status==='completed'||status==='done'?'✓':status==='in_progress'||status==='inProgress'?'进行中':status==='failed'?'失败':status==='skipped'?'跳过':'待开始';
    return [mark+' '+title.trim().replace(/\s*\r?\n\s*/g,' ')];
  }).join('\n');
}
function agyReasoningUpdates(s:any):AgentUpdate[]{
  if(!s||typeof s!=='object'||s.step_type==='tool')return [];
  const stepId=s.step_index!=null?String(s.step_index):undefined;
  const delta=typeof s.thinking_delta==='string'&&s.thinking_delta
    ?s.thinking_delta
    :(s.step_type==='thinking'&&typeof s.text_delta==='string'&&s.text_delta?s.text_delta:'');
  if(delta)return [{kind:'reasoning',id:stepId,text:delta}];
  const full=typeof s.thinking==='string'&&s.thinking
    ?s.thinking
    :(s.step_type==='thinking'&&typeof s.text==='string'&&s.text?s.text:'');
  if(full)return [{kind:'reasoning',id:stepId,text:full,snapshot:true}];
  if(s.step_type==='thinking'&&typeof s.state==='string'){
    const status=s.state==='ACTIVE'||s.state==='RUNNING'?'running':s.state==='ERROR'||s.state==='FAILED'?'error':s.state==='DONE'||s.state==='COMPLETED'?'ok':undefined;
    const name=status==='running'?'正在思考':status==='error'?'思考未完成':status==='ok'?'思考完成':undefined;
    if(status&&name)return [{kind:'reasoning',id:stepId,text:'',status,name}];
  }
  return [];
}
/** Matches `·\s*[1-9]\d*\s+subagent(s)` (upstream adapters.rs has_agy_subagents_row). */
export function hasAgySubagentsRow(row:string):boolean{
  let rest=String(row||'');
  let index=rest.indexOf('·');
  while(index>=0){
    const after=rest.slice(index+1);
    const trimmed=after.replace(/^\s+/,'');
    const digits=/^[1-9]\d*/.exec(trimmed)?.[0]||'';
    if(digits){
      const afterNum=trimmed.slice(digits.length);
      if(/^\s/.test(afterNum)&&afterNum.replace(/^\s+/,'').startsWith('subagent(s)'))return true;
    }
    rest=after;
    index=rest.indexOf('·');
  }
  return false;
}
function hasAgyPostsSuffix(tail:string):boolean{
  const digits=/^\d+/.exec(tail)?.[0]||'';
  if(!digits)return false;
  let rest=tail.slice(digits.length);
  if(!rest.startsWith(' post'))return false;
  rest=rest.slice(' post'.length);
  if(rest.startsWith('s'))rest=rest.slice(1);
  return rest===''||!/[A-Za-z0-9_]/.test(rest[0]);
}
/** Matches `Swarm(...)<2+ spaces><status> · <N> post(s)` where status does not
 * start with `Done` (upstream adapters.rs has_agy_active_swarm_row). */
export function hasAgyActiveSwarmRow(row:string):boolean{
  const text=String(row||'');
  let offset=0;
  for(;;){
    const relative=text.indexOf('Swarm(',offset);
    if(relative<0)return false;
    const wordBoundary=relative===0||!/[A-Za-z0-9_]/.test(text[relative-1]!);
    const afterOpen=text.slice(relative+'Swarm('.length);
    const close=afterOpen.indexOf(')');
    if(wordBoundary&&close>=0){
      const afterClose=afterOpen.slice(close+1);
      const spaces=/^[ \t\r\n\f\v]{2,}/.exec(afterClose)?.[0]||'';
      if(spaces.length>=2){
        const afterSpaces=afterClose.slice(spaces.length);
        const split=afterSpaces.indexOf(' · ');
        if(split>0){
          const status=afterSpaces.slice(0,split),tail=afterSpaces.slice(split+3);
          if(status&&!status.startsWith('Done')&&hasAgyPostsSuffix(tail))return true;
        }
      }
    }
    offset=relative+'Swarm('.length;
  }
}
export type AgyNativeActivity='subagents'|'swarm';
/** Screen-row busy detection translated from the upstream herdr screen scan:
 * an active Swarm row wins over the subagents footer when both are present. */
export function agyNativeActivityFromText(text:unknown):AgyNativeActivity|undefined{
  if(typeof text!=='string'||!text)return;
  const rows=text.split('\n');
  if(rows.some(hasAgyActiveSwarmRow))return 'swarm';
  if(rows.some(hasAgySubagentsRow))return 'subagents';
  return;
}
export function agyNativeBusy(text:unknown):boolean{return agyNativeActivityFromText(text)!==undefined;}
export function agyNativeActivityName(activity:AgyNativeActivity):string{
  return activity==='swarm'?'Swarm 执行中':'等待后台子代理';
}
/** Current plan/auto mode from the last `for shortcuts` footer rows (upstream
 * adapters.rs mode_step): returns 'default' for any other first token, and
 * undefined when no footer row is present in the last three content rows. */
export function agyModeFromScreen(screen:string):string|undefined{
  const rows=String(screen||'').split('\n').map(line=>line.replace(/\r$/,'')).filter(line=>line.trim());
  for(const row of rows.slice(-3).reverse()){
    const marker=row.indexOf('for shortcuts');
    if(marker<0)continue;
    const right=row.slice(marker+'for shortcuts'.length).trim();
    if(!right)return;
    const first=right.split(' · ')[0]!.trim();
    return first==='plan'||first==='accept-edits'||first==='auto'?first:'default';
  }
  return;
}
export function agyWantedModeReached(screen:string,wanted:string):boolean|undefined{
  if(!wanted)return true;
  const current=agyModeFromScreen(screen);
  return current===undefined?undefined:current===wanted;
}
function agyNativeActivityUpdates(s:any):AgentUpdate[]{
  if(!s||typeof s!=='object')return [];
  const stepId=s.step_index!=null?String(s.step_index):undefined;
  const running=s.state==='RUNNING'||s.state==='ACTIVE'||s.state==='IN_PROGRESS';
  const toolName=typeof s.tool_name==='string'?s.tool_name:'';
  if(running&&(toolName==='invoke_subagent'||toolName==='manage_subagents'))return [{kind:'reasoning',id:stepId,text:'',status:'running',name:'等待后台子代理'}];
  const candidates=[s.tool_info?.summary,typeof s.text==='string'?s.text:'',typeof s.text_delta==='string'?s.text_delta:'',typeof s.tool_info?.output==='string'?s.tool_info.output:''];
  for(const candidate of candidates){
    const activity=agyNativeActivityFromText(candidate);
    if(activity)return [{kind:'reasoning',id:stepId,text:'',status:'running',name:agyNativeActivityName(activity)}];
  }
  return [];
}
export function agentUpdates(agent:Agent,line:any):AgentUpdate[]{
  if(agent==='antigravity'){
    if(line.event==='init')return [{kind:'session',id:line.conversation_id}];
    const s=line.step_update;
    if(s?.step_type==='tool'){
      if(s.tool_name==='update_steps'){
        const checklist=agyStepsChecklistText(s.tool_info?.parameters?.steps);
        if(checklist)return [{kind:'plan',id:String(s.step_index),text:checklist}];
      }
      const params=s.tool_info?.parameters;
      // call_mcp_tool 只见外壳不见内里:标题用解包后的内部工具,files 纳入内部工具真正改的文件;text 仍保留完整原始参数供详情展开。
      const mcp=s.tool_name==='call_mcp_tool'?unpackCallMcpTool(params):undefined;
      return [...agyNativeActivityUpdates(s),{kind:'tool',id:String(s.step_index),name:mcp?.toolName?mcpToolTitle(mcp):agyFormatToolTitle(String(s.tool_name||''),{params}),toolName:s.tool_name,text:JSON.stringify(params||{}),files:[...new Set([...editedFilePaths(s.tool_name,params),...(mcp?.toolName?editedFilePaths(mcp.toolName,mcp.args):[])])]},...(s.tool_info?.output!=null?[{kind:'output' as const,id:String(s.step_index),text:recordText(s.tool_info.output)}]:[]),...(['DONE','ERROR','FAILED'].includes(s.state)?[{kind:'complete' as const,id:String(s.step_index),error:s.state!=='DONE'||!!s.tool_info?.error}]:[])];
    }
    if(line.event==='result'){const r=line.result||{};const failed=r.status!=='SUCCESS';return [{kind:'session',id:r.conversation_id},{kind:'result',text:recordText(failed?(r.error||r.response||'Antigravity 返回无效结果'):r.response),error:failed,usage:r.usage}];}
    const reasoning=[...agyNativeActivityUpdates(s),...agyReasoningUpdates(s)];
    if(s?.step_type==='agent_response'&&s.text_delta)return [...reasoning,{kind:'text',id:String(s.step_index),text:s.text_delta}];
    return reasoning;
  }
  const out:AgentUpdate[]=[];
  if(line.type==='system'&&line.subtype==='api_retry')out.push({kind:'retry',text:line.message||agentNames[agent]+' 服务请求未成功，正在重试'+(Number.isInteger(line.attempt)&&line.attempt>0?`（第 ${line.attempt} 次）`:'')});
  if(line.type==='system'&&line.subtype==='api_retry_failed')out.push({kind:'retryFailed',text:line.message||agentNames[agent]+' 自动重试后仍未成功'});
  // Pi reports its native queue and thinking level as structured values. They
  // used to be dropped here, so neither end could show "已进入原生队列" or the
  // level the model is actually running with.
  if(line.type==='queue.updated'){
    const rows=(value:unknown):{text:string;id?:string}[]=>Array.isArray(value)
      ?value.flatMap((entry:any)=>typeof entry==='string'?[{text:entry}]
        :typeof entry?.text==='string'?[{text:entry.text,...(typeof entry.id==='string'?{id:entry.id}:{})}]:[])
      :[];
    out.push({kind:'queue',queue:{steering:rows(line.steering),followUp:rows(line.followUp)}});
  }
  if(line.type==='system'&&typeof line.thinking_level==='string')out.push({kind:'thinking',level:line.thinking_level});
  // Pi extension status/widget/editor writes keep their native field names here
  // (statusKey/statusText, widgetKey/widgetLines/widgetPlacement) so the state
  // consumer can distinguish "set" from "clear" without re-guessing semantics.
  if(line.type==='ext.status'&&typeof line.key==='string')
    out.push({kind:'extui',ui:{channel:'status',key:line.key,...(typeof line.text==='string'?{text:line.text}:{})}});
  if(line.type==='ext.widget'&&typeof line.key==='string')
    out.push({kind:'extui',ui:{channel:'widget',key:line.key,...(Array.isArray(line.lines)?{lines:line.lines.map((row:any)=>String(row))}:{}),placement:line.placement==='belowComposer'?'belowComposer':'aboveComposer'}});
  if(line.type==='ext.editor'&&typeof line.text==='string')
    out.push({kind:'extui',ui:{channel:'editor',text:line.text}});
  if(line.type==='tool_output'&&line.id)out.push({kind:'output',id:line.id,text:line.text});
  if(line.type==='plan'&&Array.isArray(line.entries))out.push({kind:'plan',text:planEntriesText(line.entries)});
  // ZCode dynamic workflow progress (workflow.run.progress wire records from zcodeRun).
  if(line.type==='workflow.progress')out.push({kind:'workflow',...(typeof line.runId==='string'?{runId:line.runId}:{}),workflowKind:typeof line.kind==='string'?line.kind:'unknown',payload:line.payload,
    ...(typeof line.seq==='number'?{seq:line.seq}:{}),...(typeof line.traceId==='string'?{traceId:line.traceId}:{}),
    text:zcodeWorkflowProgressSummary(typeof line.kind==='string'?line.kind:'unknown',line.payload&&typeof line.payload==='object'?line.payload:{})});
  if(line.session_id)out.push({kind:'session',id:line.session_id});
  if(line.type==='assistant')for(const block of line.message?.content||[]){
    if(block.type==='text')out.push({kind:'text',id:line.message.id,text:block.text});
    // Thinking blocks are the model's own reasoning stream; the phone shows
    // them in a collapsed 思考 row instead of dropping them.
    if(block.type==='thinking'&&typeof block.thinking==='string'&&block.thinking)out.push({kind:'reasoning',id:line.message.id,text:block.thinking});
    if(block.type==='tool_use'){
      const checklist=block.name==='update_steps'
        ?agyStepsChecklistText(block.input?.steps)
        :(['todo_write','todowrite','write_todos','update_plan'].includes(String(block.name||'').toLowerCase())
          ?planEntriesText(block.input?.todos||block.input?.plan||block.input?.entries)
          :'');
      if(checklist)out.push({kind:'plan',id:block.id,text:checklist});
      out.push({kind:'tool',id:block.id,name:block.name,...(typeof block.kind==='string'&&block.kind?{toolKind:block.kind}:{}),text:JSON.stringify(block.input||{}),files:editedFilePaths(block.name,block.input)});
    }
  }
  if(line.type==='user')for(const block of line.message?.content||[])if(block.type==='tool_result'){
    out.push({kind:'output',id:block.tool_use_id,text:typeof block.content==='string'?block.content:JSON.stringify(block.content)});
    out.push({kind:'complete',id:block.tool_use_id,error:!!block.is_error,...(block.file_change||claudeFileChange(line.tool_use_result))});
  }
  if(line.type==='result')out.push({kind:'result',text:line.result||line.errors?.join('\n'),error:!!line.is_error,usage:line.usage});
  return out;
}
