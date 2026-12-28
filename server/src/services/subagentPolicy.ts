import path from 'node:path';
import {realpathSync,statSync,lstatSync,readlinkSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {gatewayPolicy} from './gatewayPolicy.js';
import {agentNames,type Agent} from './agentProtocol.js';
import {assistantDispatch,type AssistantDispatchScope} from './assistantModelCatalog.js';

export type SubagentPolicy={
  version:1;
  approval:'ask'|'auto'|'full';
  source:string;
  readOnly:boolean;
  /** null means unrestricted; [] grants no writes. Absolute, canonical paths. */
  writablePaths:string[]|null;
  geminiWorkspace?:string;
};
export const geminiRemotePolicySource = 'gemini-remote';
export const geminiRemoteParentPrefix = geminiRemotePolicySource + ':';
export const unknownParentPolicy=(source='unknown'):SubagentPolicy=>({version:1,approval:'ask',source,readOnly:false,writablePaths:null});
export function geminiWorkspacePolicy(project:string):SubagentPolicy {
  return {...unknownParentPolicy(geminiRemotePolicySource),approval:'auto',geminiWorkspace:canonicalPath(project)};
}
// Unconfigured delegation is explicitly authorized for direct execution. Known
// parent restrictions and per-task scopes still take precedence over this default.
export const defaultDelegationPolicy=():SubagentPolicy=>({...unknownParentPolicy('delegation-default'),approval:'full'});
export function insidePath(root:string,target:string){const relative=path.relative(root,target);return relative===''||relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);}
/** Resolve links even when the final file does not exist. Permission checks run
 * again at each tool request; lexical cwd checks alone accept junction escapes.
 * Missing tail components are appended to the nearest existing ancestor. A
 * dangling link cannot be realpath'd: following its target (resolved from
 * the link's canonical parent, so relative targets keep their meaning) and
 * canonicalizing the target keeps an outside-pointing dangling link from
 * masquerading as an in-workspace lexical path, while staying fail-closed
 * on loops (ELOOP from realpath, depth guard for target cycles). */
function canonicalPathAtDepth(value:string,depth:number):string{
  if(depth>40)throw Error('Too many symbolic links while resolving path.');
  let current=path.resolve(value);const tail:string[]=[];
  for(;;){try{return path.join(realpathSync.native(current),...tail.reverse());}catch(error){
    if(!['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code||''))throw error;
    let linkStats:ReturnType<typeof lstatSync>|undefined;
    try{linkStats=lstatSync(current);}catch(linkError){
      if(!['ENOENT','ENOTDIR'].includes((linkError as NodeJS.ErrnoException).code||''))throw linkError;
    }
    if(linkStats?.isSymbolicLink()){
      const target=path.resolve(canonicalPathAtDepth(path.dirname(current),depth+1),readlinkSync(current));
      return path.join(canonicalPathAtDepth(target,depth+1),...tail.reverse());
    }
    const parent=path.dirname(current);if(parent===current)throw error;tail.push(path.basename(current));current=parent;
  }}
}
export function canonicalPath(value:string):string{return canonicalPathAtDepth(value,0);}
// The MCP caller has already validated the configured root. Check both the
// session's path and its real directory, including Windows junctions.
export function geminiHuddleDirectory(root:string,directory:string){
  if(!path.isAbsolute(directory)||!insidePath(root,directory))return false;
  if(!path.relative(root,directory))return true;
  try{return insidePath(root,realpathSync.native(directory));}catch{return false;}
}
/** Shared file boundary for Gemini MCP and its mediated file tools. */
export function geminiWorkspacePath(root:string,value:string){
  if(!value||/[\u0000-\u001f]/.test(value)||/^[\\/]{2}/.test(value)||
    value.replace(/^[a-z]:[\\/]/i,'').includes(':'))throw Error('Invalid workspace path.');
  const lexical=path.resolve(root,value);
  if(!insidePath(root,lexical)||canonicalPath(root)!==root)throw Error('Path is outside this workspace.');
  const target=canonicalPath(lexical);
  if(!insidePath(root,target))throw Error('Path is outside this workspace.');
  const info=statSync(target,{throwIfNoEntry:false});
  if(info&&!info.isDirectory()&&(!info.isFile()||info.nlink!==1))throw Error('Unsupported workspace file.');
  return {target,info};
}
function approvalRankCode(approval:SubagentPolicy['approval']){
  if(approval==='ask')return 0;
  if(approval==='auto')return 1;
  if(approval==='full')return 2;
  throw Error('子任务审批方式无效');
}
export function narrowSubagentPolicy(parent:SubagentPolicy,project:string,request:{readOnly?:boolean;writablePaths?:string[];approval?:SubagentPolicy['approval']}={}):SubagentPolicy{
  const narrowDecision=gatewayPolicy.subagent_narrow_decision(
    approvalRankCode(parent.approval),
    request.approval===undefined?0:approvalRankCode(request.approval),
    parent.readOnly?1:0,
    request.readOnly===true?1:request.readOnly===false?2:0);
  if((narrowDecision&3)===1)throw Error('子任务审批方式不能超过继承的权限');
  if((narrowDecision&3)===2)throw Error('子任务不能扩大父任务的只读权限');
  const readOnly=(narrowDecision&4)!==0;
  const projectRoot=canonicalPath(project);
  let roots=parent.writablePaths?.map(canonicalPath)??null;
  if(request.writablePaths!==undefined){
    const requested=[...new Set(request.writablePaths.map(value=>{
      const lexical=path.resolve(project,value),resolved=canonicalPath(lexical);
      if(!insidePath(path.resolve(project),lexical)||!insidePath(projectRoot,resolved))throw Error('子任务可编辑路径必须位于项目内，且不能通过链接越界');
      if(roots&&!roots.some(root=>insidePath(root,resolved)))throw Error('子任务不能扩大父任务的可编辑范围');
      return resolved;
    }))];
    roots=requested;
  }
  return {...parent,approval:request.approval??parent.approval,readOnly,writablePaths:readOnly?[]:roots};
}
export function intersectSubagentPolicies(left:SubagentPolicy,right:SubagentPolicy):SubagentPolicy{
  // Writable-root containment stays here; only ranks/flags cross.
  const intersectDecision=gatewayPolicy.subagent_intersect_decision(
    left.readOnly?1:0,right.readOnly?1:0,
    approvalRankCode(left.approval),approvalRankCode(right.approval),
    left.geminiWorkspace&&right.geminiWorkspace&&left.geminiWorkspace!==right.geminiWorkspace?1:0);
  if(intersectDecision&1)throw Error('Gemini workspace binding changed');
  const readOnly=(intersectDecision&4)!==0;
  let roots=left.writablePaths;
  if(roots===null)roots=right.writablePaths;
  else if(right.writablePaths!==null){const other=right.writablePaths;roots=[...new Set(roots.flatMap(a=>other.flatMap(b=>insidePath(a,b)?[b]:insidePath(b,a)?[a]:[])))];}
  const geminiWorkspace=left.geminiWorkspace??right.geminiWorkspace;
  return {version:1,approval:(intersectDecision&8)?right.approval:left.approval,source:left.source===right.source?left.source:`${left.source} ∩ ${right.source}`,readOnly,writablePaths:readOnly?[]:roots,...(geminiWorkspace?{geminiWorkspace}:{})};
}
export const isScopedPolicy=(policy:SubagentPolicy)=>gatewayPolicy.subagent_is_scoped(policy.readOnly?1:0,policy.writablePaths!==null?1:0)===1;
export function policyFromNative(context:any,project:string,source:string):SubagentPolicy|undefined{
  const approval=context?.approval_policy??context?.approvalPolicy;
  const sandbox=context?.sandbox_policy??context?.sandboxPolicy;
  const type=typeof sandbox==='string'?sandbox:sandbox?.type;
  if(!approval||!type)return undefined;
  // Classify native strings here; Rust owns the precedence. On-request +
  // full sandbox + disabled/absent profile stays unrestricted.
  const sandboxCode=type==='danger-full-access'||type==='dangerFullAccess'?1:type==='read-only'||type==='readOnly'?2:type==='workspace-write'||type==='workspaceWrite'?3:0;
  const reviewer=context.approvals_reviewer??context.approvalsReviewer;
  const profile=context.permission_profile??context.permissionProfile;
  const decided=gatewayPolicy.subagent_native_policy(
    sandboxCode,
    approval==='never'?1:approval==='on-request'?2:0,
    reviewer==='auto_review'?1:0,
    !profile||profile.type==='disabled'?1:0);
  if(!decided)return undefined;
  const full=(decided&3)===1;
  const readOnly=(decided&3)===2;
  const decidedApproval=(decided>>2)&3;
  return {version:1,approval:decidedApproval===2?'full':decidedApproval===1?'auto':'ask',source,readOnly,writablePaths:full?null:readOnly?[]:[canonicalPath(project),...(sandbox.writable_roots??sandbox.writableRoots??[]).filter((v:unknown):v is string=>typeof v==='string').map((v:string)=>canonicalPath(path.resolve(project,v)))]};
}
/** A bounded tail of the native turn context is the authority for desktop
 * custom permissions. Never infer full access from the label "custom". */
export async function readNativeParentPolicy(file:string|undefined,project:string):Promise<SubagentPolicy|undefined>{
  if(!file)return undefined;
  let handle;
  try{
    handle=await open(file,'r');const {size}=await handle.stat(),start=Math.max(0,size-4*1024*1024),buffer=Buffer.alloc(size-start);
    await handle.read(buffer,0,buffer.length,start);
    const lines=buffer.toString('utf8').split('\n');if(start)lines.shift();
    for(let index=lines.length-1;index>=0;index--){
      if(!lines[index].includes('"turn_context"'))continue;
      try{const entry=JSON.parse(lines[index]);if(entry.type==='turn_context')return policyFromNative(entry.payload,project,'native-turn-context');}catch{/* incomplete final record */}
    }
  }catch{/* No native evidence; the caller applies the authorized delegation default. */}finally{await handle?.close();}
  return undefined;
}
// These adapters route every tool through the gateway when launched in ask
// mode. Custom ACP/AGY CLI lack that contract; Command Code's native allow
// rules can also skip individual requests. They require an unrestricted
// grant. Pi is the one exception handled inside assertSubagentCapability:
// no per-tool gateway mediation either, but an explicit readOnly task runs
// behind the Pi read-only extension gate instead of full access.
export const mediatedHarnesses=new Set<Agent>(['claude','grok','deepseek','hermes','opencode','zcode']);
export type {AssistantDispatchScope};
/** Pre-creation check: a `full-only` model has no per-tool gate, so any
 * readOnly/allowlist/non-full narrowing would silently widen to full. */
function throwFullOnlyScope(agent:Agent,policy:SubagentPolicy):never{
  const narrowing:string[]=[];
  if(policy.readOnly)narrowing.push('readOnly=true');
  if(policy.writablePaths!==null)narrowing.push(policy.writablePaths.length?'writablePaths 受限范围':'writablePaths=[]（禁止写入）');
  if(policy.approval!=='full')narrowing.push(`approval=${policy.approval}`);
  throw Error(`${agentNames[agent]} 模型的 dispatch.scope 为 full-only，仅支持完全访问且没有逐项工具拦截；不支持只读或文件范围限制，拒绝按 ${narrowing.join('、')} 收窄派发（full-only 不能兑现只读/路径边界，静默放行会扩大权限）。请取消 readOnly/writablePaths/非完全审批收窄后以完全访问派发，或改选 tool-gate / native-readonly 模型`);
}
export function assertDispatchScopeAllowsPolicy(scope:AssistantDispatchScope,agent:Agent,policy:SubagentPolicy){
  if(gatewayPolicy.subagent_full_only_gate(scope==='full-only'?1:0,policy.readOnly?1:0,policy.writablePaths!==null?1:0,policy.approval==='full'?1:0)!==1)return;
  throwFullOnlyScope(agent,policy);
}
export function assertSubagentCapability(agent:Agent,policy:SubagentPolicy){
  // Pi/Codex limits and mediation contracts are decided in Rust from
  // boolean facts; paths, source text, and error copy stay here.
  const writablePaths=policy.writablePaths;
  const agentCode=agent==='pi'?1:agent==='codex'?2:mediatedHarnesses.has(agent)?3:0;
  const scopeFullOnly=agent!=='pi'&&agent!=='codex'&&(assistantDispatch(agent).scope??'tool-gate')==='full-only';
  const decision=gatewayPolicy.subagent_capability(
    agentCode,
    policy.geminiWorkspace?1:0,
    writablePaths!==null?1:0,
    writablePaths?.length??0,
    writablePaths?.length===1&&writablePaths[0]===policy.geminiWorkspace?1:0,
    policy.readOnly?1:0,
    policy.approval==='full'?1:0,
    agent==='pi'&&policy.source.split(' ∩ ').includes(geminiRemotePolicySource)?1:0,
    scopeFullOnly?1:0);
  if(decision===1)throw Error(`Pi 远程工作区仅支持根目录整体读写或只读（writablePaths=${policy.geminiWorkspace}），不支持子路径白名单；拒绝按受限 writablePaths 收窄派发，请放宽到工作区根目录或改选其他模型`);
  if(decision===2)throw Error('Pi 远程工作区不支持 writablePaths=[] 的空写入范围（请用 readOnly=true 表示只读）；拒绝按该收窄派发');
  if(decision===3)throw Error('Pi 远程任务缺少工作区绑定，不能按完全访问派发');
  if(decision===4)throw Error('Pi writablePaths=[] 不允许写入，请使用 readOnly=true');
  if(decision===5)throw Error('Pi 本地子任务没有逐项工具审批；仅支持继承父会话的完全访问，或以 readOnly=true 走只读扩展拦截');
  if(decision===6)throw Error('Codex 当前统一接口不支持文件级写入范围；请选择只读或支持工具范围检查的 Harness');
  if(decision===7)throwFullOnlyScope(agent,policy);
  if(decision===8)throw Error(`${agentNames[agent]} 当前没有逐项工具拦截；仅支持继承父会话的完全访问，不支持只读或文件范围限制`);
}
export function nativeSubagentAccess(policy:SubagentPolicy){
  const decided=gatewayPolicy.subagent_native_access(policy.readOnly?1:0,approvalRankCode(policy.approval));
  const readOnly=(decided&4)!==0;
  return {approvalPolicy:(decided&1)?'never':'on-request',approvalsReviewer:(decided&2)?'auto_review':'user',sandbox:readOnly?'read-only':'danger-full-access',sandboxPolicy:readOnly?{type:'readOnly'}:{type:'dangerFullAccess'}};
}

export type HiveSeatTier='ask'|'plan'|'readonly'|'auto_edit'|'full';
export const HIVE_SEAT_TIERS:readonly HiveSeatTier[]=['ask','plan','readonly','auto_edit','full'];
const seatTierCodes:Record<HiveSeatTier,number>={ask:0,plan:1,readonly:2,auto_edit:3,full:4};

/** Maps a five-tier Hive seat permission to SubagentPolicy via the synchronous WASM policy module. */
export function seatTierToPolicy(tier:HiveSeatTier,project:string,source='hive-seat'):SubagentPolicy&{planOnly?:boolean}{
  const code=seatTierCodes[tier];
  if(code===undefined)throw Error(`无效的席位权限档位：${String(tier)}`);
  const bits=gatewayPolicy.huddle_seat_tier_policy(code);
  if(bits<0)throw Error(`无法映射席位权限档位：${tier}`);
  const approvalCode=bits&3;
  const approval:SubagentPolicy['approval']=approvalCode===2?'full':approvalCode===1?'auto':'ask';
  const readOnly=(bits&4)!==0;
  const planOnly=(bits&8)!==0;
  const scopedWorkspaceWrite=(bits&16)!==0;
  const writablePaths=readOnly?[]:scopedWorkspaceWrite?[canonicalPath(project)]:null;
  return {version:1,approval,source,readOnly,writablePaths,...(planOnly?{planOnly:true}:{})};
}

/** Fail-closed check: verifies a Harness can actually enforce the requested seat tier. */
export function validateSeatTierForHarness(agent:Agent,tier:HiveSeatTier,project:string){
  const policy=seatTierToPolicy(tier,project);
  assertSubagentCapability(agent,policy);
  return policy;
}

export function seatTierCapabilities(agent:Agent,project:string):Record<HiveSeatTier,{supported:boolean;reason?:string}>{
  const out={} as Record<HiveSeatTier,{supported:boolean;reason?:string}>;
  for(const tier of HIVE_SEAT_TIERS){
    try{validateSeatTierForHarness(agent,tier,project);out[tier]={supported:true};}
    catch(error){out[tier]={supported:false,reason:error instanceof Error?error.message:'当前执行器不支持该档位'};}
  }
  return out;
}
