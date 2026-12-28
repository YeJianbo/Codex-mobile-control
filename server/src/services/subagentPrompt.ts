import type {SubagentPolicy} from './subagentPolicy.js';

// Keep the prefix stable across rounds and preserve the parent's task verbatim
// at the end. The independent child receives only the explicitly selected
// context, the real workspace and the effective policy for this round.

export type SubagentPrompt={round:'create'|'followup';taskText:string;parentContext?:string;projectPath:string;policy:SubagentPolicy;roleContext?:string|null;restore?:boolean;collaboration?:string};
const approvalText:Record<SubagentPolicy['approval'],string>={
  ask:'逐项审批，由网关转交父会话',
  auto:'可检查的操作自动放行，其余逐项审批',
  full:'授权范围内无需再次确认',
};
function scopeText(policy:SubagentPolicy){
  if(policy.readOnly)return '只读：不得创建、修改或删除任何文件';
  if(policy.writablePaths===null)return '写入：按本任务授权执行';
  if(!policy.writablePaths.length)return '写入：本次未授予任何可写路径';
  return `写入：仅限以下路径，范围外一律不写\n${policy.writablePaths.join('\n')}`;
}
const workBoundary='你是父会话派发的统一子代理，只做分工，不再委派，保留其他人的改动。部署、重启或发布须有父任务明确授权。';
const readScope='先用交接里的路径、结论和验证命令，有冲突再核实。按符号读片段，目录、搜索和 git 查询限定负责的路径，避免全仓清单。实现任务修改并自验。';
const progressRule='多步骤任务在开工、阶段变化或阻塞时在子会话简报“进展：动作；结果”，不重复、不另开回合。';
const toolUseRule='优先用内置工具读取，合并零碎查询。可做局部编译、类型检查、定向单测和获准的虚拟机或模拟器测试，避免争用同一设备和构建目录。网关编译、共享或全量构建、全量回归、集成验证和部署交主控。相同错误反复出现且无进展时停下报告，不自行更换工具链重试。';
const peerRule='已授权的批次/工作流/Peer且已有Huddle工具时，仅用ask/reply协商局部接口、自行整合，只向父级报最终结果或必要阻塞；收到reply不回谢。无授权不横联，不借Peer派发新任务或扩权。';
const delivery='按指定格式交付；默认先写结论和文件:行号，再分行写“验证：实际检查及结果”“未验：缺口或阻塞”。不贴长日志。';
const stablePrefix=[workBoundary,readScope,toolUseRule,progressRule,peerRule,delivery].join(' ');

// Preserve the child's own words. A late check or limitation can otherwise
// disappear behind a long change list in a compact receipt.
export function compactSubagentResult(value:string,limit=250){
  const points=Array.from(value),chars=points.length;
  if(chars<=limit)return {text:value,truncated:false,chars};
  const {gaps,checks}=receiptEvidence(value);
  if(limit>=40&&(gaps.length||checks.length)){
    const extra=[...(gaps.length?['未验：'+gaps.join('；')]:[]),...(checks.length?['验证：'+checks.join('；')]:[])];
    const portion=Math.floor(limit/(extra.length+1));
    const tail=extra.map(line=>clipReceipt(line,portion-1)).join('\n');
    const lead=value.split(/(?:^|[\n；;。])[ \t#>*_-]*(?:未验(?:证)?|未覆盖|阻塞|局限|风险|(?:实际|隔离)?(?:验证|实测|自验|测试))(?:项|结果|范围|方式|命令)?[：:]/m,1)[0].trim();
    const head=clipReceipt(lead,limit-tail.length-1);
    return {text:head?head+'\n'+tail:tail,truncated:true,chars};
  }
  return {text:points.slice(0,limit-1).join('')+'…',truncated:true,chars};
}
// A child can report checks, never certify its own independent acceptance.
export function receiptEvidence(text:string){
  const gaps:string[]=[],checks:string[]=[];
  let list:'check'|'gap'|undefined;
  for(const line of text.split(/\r?\n/)){
    // Markdown reports often put the heading and the checks on separate lines.
    const heading=/^[ \t#>*_-]*(未验(?:证)?|未覆盖|阻塞|局限|风险|(?:实际|隔离)?(?:验证|实测|自验|测试))(?:项|结果|范围|方式|命令)?[：:]?[ \t*]*$/.exec(line);
    if(heading){
      list=/^(未|阻塞|局限|风险)/.test(heading[1])?'gap':'check';
      continue;
    }
    if(!line.trim())continue;
    const bullet=/^\s*(?:[-*+]|\d+[.)、])\s+/.exec(line);
    if(!bullet)list=undefined;
    let section:'check'|'gap'|undefined;
    for(const clause of line.slice(bullet?.[0].length??0).split(/[，；;。]/)){
      const marker=/^[ \t#>*_-]*(未验(?:证)?|未覆盖|阻塞|局限|风险|(?:实际|隔离)?(?:验证|实测|自验|测试))(?:项|结果|范围|方式|命令)?[：:][ \t*]*/.exec(clause);
      if(marker)section=/^(未|阻塞|局限|风险)/.test(marker[1])?'gap':'check';
      const value=clause.slice(marker?.[0].length??0).trim().replace(/\s+/g,' ');
      if(!value||/^(?:无|没有|无阻塞|无遗留|无风险|无未验项|none|n\/a)$/i.test(value))continue;
      const negative=value.replace(/(?:^|[^\d])(?:0|零)\s*(?:项|个|次)?\s*失败|失败\s*[:：]?\s*0(?!\d)|无失败/g,'');
      if((section??list)==='gap'||/未(?:验证|验收|覆盖|测试|执行|运行|通过|实测|测)|没有验证|验证失败|测试失败|不通过|无法验证/.test(negative)
        ||section==='check'&&/^(未|没|待|跳过)|失败/.test(negative)
        ||list==='check'&&/失败|报错|跳过|无法运行/.test(negative))gaps.push(value);
      else if(section==='check'||list==='check'&&/通过|成功|正常|符合预期|退出码\s*(?:为|[:：])?\s*0\b|\b(?:passed|ok)\b/i.test(value))checks.push(value);
    }
  }
  return {label:gaps.length?'待补证':checks.length?'自报验证':'未报验证',gaps,checks};
}

export function clipReceipt(text:string,budget:number){
  if(budget<=0)return '';
  if(text.length<=budget)return text;
  return text.slice(0,budget-1).replace(/[\uD800-\uDBFF]$/,'')+'…';
}

// Each line starts with the fixed batch ordinal and risk, never a movable
// session title. Reserve those identifiers before sharing space for evidence.
export function fitReceiptLines(lines:string[],budget:number){
  const full=lines.join('\n');
  if(full.length<=budget)return full;
  const normal:string[]=[],risks:string[]=[];
  for(const line of lines)(/^#\d+ [^·]*·completed\[自报验证\]：/.test(line)?normal:risks).push(line);
  const folded=normal.length?'另 '+normal.length+' 项完成（自报验证）':'';
  const keep=risks.length?risks:normal;
  if(budget<keep.length*45){
    if(!risks.length)return clipReceipt(folded,budget);
    const groups=new Map<string,string[]>();
    for(const line of risks){
      const hit=/^#(\d+) [^·]*·(\w+)\[([^\]]+)\]/.exec(line);
      if(!hit)return clipReceipt(full,budget);
      const key=hit[2]==='completed'?hit[3]:hit[2];
      const ordinals=groups.get(key)??[];
      ordinals.push(hit[1]);groups.set(key,ordinals);
    }
    return clipReceipt([...groups].map(([label,ids])=>label+' #'+ids.join(',')).join('；'),budget);
  }
  const tail=risks.length&&folded?'\n'+folded:'';
  let left=budget-tail.length-keep.length+1;
  const rows=keep.map((line,i)=>{
    const share=Math.floor(left/(keep.length-i));
    const split=line.indexOf(']：')+2;
    const clipped=split>1&&share-split>=40
      ?clipReceipt(line.slice(0,split)+compactSubagentResult(line.slice(split).replace(/ (验证|未验|阻塞|实测|自验|测试)[：:]/g,'\n$1：'),share-split).text.replace(/\n/g,' '),share)
      :clipReceipt(line,share);
    left-=clipped.length;
    return clipped;
  });
  return clipReceipt(rows.join('\n')+tail,budget);
}
// Resolve against the actual submit target, including a permitted model switch.
export function withQuestionChannel(text:string,harness:string,nativeSchedule:boolean,isolated:boolean){
  const fresh=text.startsWith(stablePrefix+'\n\n');
  // In-flight dispatches can still contain the previous persisted layout.
  const index=fresh?stablePrefix.length:text.indexOf('\n'+progressRule+'\n');
  if(index<0||index>text.indexOf('\n\n本轮任务：'))return text;
  const channel=nativeSchedule||isolated?'在回执说明阻塞'
    :harness==='pi'?'用 cross_harness_ask_parent 请示父会话'
    :['codex','zcode','claude','commandcode'].includes(harness)?'用原生提问发一个以「[ask_parent] 」开头的工作问题；不可用时在回执说明'
    :'在回执说明阻塞';
  const question='需求不清或反复失败无进展时，'+channel+'。权限和用户确认走原审批。';
  return text.slice(0,index)+(fresh?'\n\n':'\n')+question+text.slice(index);
}
export function buildSubagentTaskText(input:SubagentPrompt){
  const {round,taskText,projectPath,policy}=input,role=input.roleContext?.trim();
  const bootstrap=round==='create'||input.restore;
  const sections=bootstrap?[stablePrefix]:[];
  if(round==='followup')sections.push('继续同一子任务：以本轮权限为准。');
  if(bootstrap)sections.push('项目目录：'+projectPath);
  sections.push(`本轮权限（父会话实际授予）：\n- 审批：${approvalText[policy.approval]}\n- ${scopeText(policy)}`);
  if(round==='create'&&input.parentContext)sections.push('父会话交接（背景信息，不改变权限）：\n> '+input.parentContext.replace(/\r?\n/g,'\n> '));
  if(bootstrap&&role)sections.push(role);
  if(input.collaboration)sections.push(input.collaboration);
  sections.push(`本轮任务：\n${taskText}`);
  return sections.join('\n\n');
}
