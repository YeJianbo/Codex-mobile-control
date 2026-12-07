import path from 'node:path';
import {realpathSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {agentNames,type Agent} from './agentProtocol.js';

export type SubagentPolicy={
  version:1;
  approval:'ask'|'auto'|'full';
  source:string;
  readOnly:boolean;
  /** null means unrestricted; [] grants no writes. Absolute, canonical paths. */
  writablePaths:string[]|null;
};
export const unknownParentPolicy=(source='unknown'):SubagentPolicy=>({version:1,approval:'ask',source,readOnly:false,writablePaths:null});
// Unconfigured delegation is explicitly authorized for direct execution. Known
// parent restrictions and per-task scopes still take precedence over this default.
export const defaultDelegationPolicy=():SubagentPolicy=>({...unknownParentPolicy('delegation-default'),approval:'full'});
export function insidePath(root:string,target:string){const relative=path.relative(root,target);return relative===''||relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);}
/** Resolve links even when the final file does not exist. Permission checks run
 * again at each tool request; lexical cwd checks alone accept junction escapes. */
export function canonicalPath(value:string):string{
  let current=path.resolve(value);const tail:string[]=[];
  for(;;){try{return path.join(realpathSync.native(current),...tail.reverse());}catch(error){
    if(!['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code||''))throw error;
    const parent=path.dirname(current);if(parent===current)throw error;tail.push(path.basename(current));current=parent;
  }}
}
const approvalRank={ask:0,auto:1,full:2};
export function narrowSubagentPolicy(parent:SubagentPolicy,project:string,request:{readOnly?:boolean;writablePaths?:string[];approval?:SubagentPolicy['approval']}={}):SubagentPolicy{
  if(request.approval&&approvalRank[request.approval]>approvalRank[parent.approval])throw Error('子任务审批方式不能超过继承的权限');
  if(parent.readOnly&&request.readOnly===false)throw Error('子任务不能扩大父任务的只读权限');
  const readOnly=parent.readOnly||request.readOnly===true;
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
  const readOnly=left.readOnly||right.readOnly;
  let roots=left.writablePaths;
  if(roots===null)roots=right.writablePaths;
  else if(right.writablePaths!==null){const other=right.writablePaths;roots=[...new Set(roots.flatMap(a=>other.flatMap(b=>insidePath(a,b)?[b]:insidePath(b,a)?[a]:[])))];}
  return {version:1,approval:approvalRank[left.approval]<=approvalRank[right.approval]?left.approval:right.approval,source:left.source===right.source?left.source:`${left.source} ∩ ${right.source}`,readOnly,writablePaths:readOnly?[]:roots};
}
export const isScopedPolicy=(policy:SubagentPolicy)=>policy.readOnly||policy.writablePaths!==null;
export function policyFromNative(context:any,project:string,source:string):SubagentPolicy|undefined{
  const approval=context?.approval_policy??context?.approvalPolicy;
  const sandbox=context?.sandbox_policy??context?.sandboxPolicy;
  const type=typeof sandbox==='string'?sandbox:sandbox?.type;
  if(!approval||!type)return undefined;
  const full=type==='danger-full-access'||type==='dangerFullAccess';
  const readOnly=type==='read-only'||type==='readOnly';
  const workspace=type==='workspace-write'||type==='workspaceWrite';
  if(!full&&!readOnly&&!workspace)return undefined;
  const reviewer=context.approvals_reviewer??context.approvalsReviewer;
  const profile=context.permission_profile??context.permissionProfile;
  // On-request lets the native model explicitly request escalation; it does
  // not ask for every ordinary tool. With the sandbox/profile disabled there
  // is no scope escalation for the child gateway to mediate.
  const unrestricted=full&&approval==='on-request'&&(!profile||profile.type==='disabled');
  return {version:1,approval:approval==='never'?'full':reviewer==='auto_review'?'auto':unrestricted?'full':'ask',source,readOnly,writablePaths:full?null:readOnly?[]:[canonicalPath(project),...(sandbox.writable_roots??sandbox.writableRoots??[]).filter((v:unknown):v is string=>typeof v==='string').map((v:string)=>canonicalPath(path.resolve(project,v)))]};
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
// mode. Pi/custom ACP/AGY CLI lack that contract; Command Code's native allow
// rules can also skip individual requests. They require an unrestricted grant.
export const mediatedHarnesses=new Set<Agent>(['claude','grok','deepseek','hermes','opencode','zcode']);
export function assertSubagentCapability(agent:Agent,policy:SubagentPolicy){
  if(agent==='codex'){
    // Codex's native workspace sandbox grants the cwd as a whole; it cannot
    // represent an arbitrary file allowlist through the current turn API.
    if(policy.writablePaths!==null&&!policy.readOnly)throw Error('Codex 当前统一接口不支持文件级写入范围；请选择只读或支持工具范围检查的 Harness');
    return;
  }
  if(!mediatedHarnesses.has(agent)&&(policy.approval!=='full'||isScopedPolicy(policy)))throw Error(`${agentNames[agent]} 当前没有逐项工具拦截；仅支持继承父会话的完全访问，不支持只读或文件范围限制`);
}
export function nativeSubagentAccess(policy:SubagentPolicy){
  return {approvalPolicy:policy.readOnly||policy.approval==='full'?'never':'on-request',approvalsReviewer:policy.approval==='auto'?'auto_review':'user',sandbox:policy.readOnly?'read-only':'danger-full-access',sandboxPolicy:policy.readOnly?{type:'readOnly'}:{type:'dangerFullAccess'}};
}
