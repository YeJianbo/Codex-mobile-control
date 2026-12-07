import type {SubagentPolicy} from './subagentPolicy.js';

// Keep the prefix stable across rounds and preserve the parent's task verbatim
// at the end. The independent child receives only the explicitly selected
// context, the real workspace and the effective policy for this round.

export type SubagentPrompt={round:'create'|'followup';taskText:string;projectPath:string;policy:SubagentPolicy;roleContext?:string|null};
const approvalText:Record<SubagentPolicy['approval'],string>={
  ask:'逐项审批，由网关转交父会话',
  auto:'可检查的操作自动放行，其余逐项审批',
  full:'完全授权：常规读写与命令无需再次确认',
};
function scopeText(policy:SubagentPolicy){
  if(policy.readOnly)return '只读：不得创建、修改或删除任何文件';
  if(policy.writablePaths===null)return '写入：按本任务授权执行';
  if(!policy.writablePaths.length)return '写入：本次未授予任何可写路径';
  return `写入：仅限以下路径，范围外一律不写\n${policy.writablePaths.join('\n')}`;
}
const workBoundary='按分工执行，保留其他人的改动。再委派、部署、重启或发布须有父任务明确授权。';
const delivery='按约定格式回报结果、文件位置、实际验证与阻塞。';
export function buildSubagentTaskText(input:SubagentPrompt){
  const {round,taskText,projectPath,policy}=input,role=input.roleContext?.trim();
  const opening=round==='create'
    ?`项目目录：${projectPath}`
    :'继续同一子任务：沿用原子会话与模型，以本轮权限为准。';
  const sections=[
    opening,
    `本轮权限（父会话实际授予）：\n- 审批：${approvalText[policy.approval]}\n- ${scopeText(policy)}`,
    [workBoundary,delivery].join('\n'),
  ];
  if(role)sections.push(role);
  sections.push(`本轮任务：\n${taskText}`);
  return sections.join('\n\n');
}
