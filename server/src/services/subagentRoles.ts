import {readFile,mkdir,writeFile,rename,unlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {appHome} from './paths.js';
import {generalModelFamily} from './concurrencyScheduler.js';

export const subagentNeed=z.string().trim().min(1).max(32).regex(/^[^,，\r\n]+$/);
const roleSchema=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),name:z.string().min(1).max(100),
  model:z.string().max(512).optional(),effort:z.string().max(80).optional(),notes:z.string().max(32000).optional(),
  needs:z.array(subagentNeed).max(16).optional(),
  pool:z.array(z.string().max(512).refine(model=>!!generalModelFamily(model),'通用池仅支持 DeepSeek、Muse 和 ECNU 的执行入口')).min(1).max(64).optional(),
  instructions:z.string().min(1).max(32000).optional(),
  skills:z.array(z.object({name:z.string().min(1).max(100),content:z.string().min(1).max(32000)}).strict()).max(16).optional(),
  readOnly:z.boolean().optional(),writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional(),
}).strict();
export type SubagentRole=z.infer<typeof roleSchema>;
const roleList=z.array(roleSchema).max(64).superRefine((roles,ctx)=>{
  const seen=new Set<string>();
  for(const role of roles){
    if(role.pool&&(role.id!=='general_pool'||role.model||role.effort||new Set(role.pool).size!==role.pool.length))
      ctx.addIssue({code:'custom',message:'通用池只能选择不重复的执行入口'});
    for(const need of role.needs??[]){
      if(!role.pool&&!role.model?.trim())ctx.addIssue({code:'custom',message:`请为需求“${need}”选择模型`});
      if(seen.has(need))ctx.addIssue({code:'custom',message:`需求“${need}”只能绑定一个预设`});
      seen.add(need);
    }
  }
});
export class SubagentRoles{
  private file=path.join(appHome(),'subagent-roles.json');
  async list():Promise<SubagentRole[]>{
    try{return roleList.parse(JSON.parse(await readFile(this.file,'utf8')));}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw Error('子代理模型配置无效，请修正 subagent-roles.json');}
  }
  async save(value:unknown){
    const roles=roleList.parse(value);
    if(new Set(roles.map(role=>role.id)).size!==roles.length)throw Error('角色 ID 不能重复');
    const text=JSON.stringify(roles,null,2);if(Buffer.byteLength(text)>512*1024)throw Error('角色配置超过 512KB');
    await mkdir(path.dirname(this.file),{recursive:true});const temp=this.file+'.'+randomUUID()+'.tmp';
    try{await writeFile(temp,text,{mode:0o600});await rename(temp,this.file);}finally{await unlink(temp).catch(()=>{});}
    return roles;
  }
  async resolve(id:string|undefined,need?:string,snapshot?:SubagentRole[]){
    if(!id&&!need)return undefined;
    const roles=snapshot??await this.list();
    const role=id?roles.find(role=>role.id===id):roles.find(role=>role.needs?.includes(need!));
    if(!role){
      if(!id)throw Error(`需求“${need}”未绑定模型，请查看 cross_harness_roles`);
      const available=roles.length?`当前已配置的角色 ID：${roles.map(role=>role.id).join(', ')}。`:'当前没有已配置的角色 ID。';
      throw Error(`子代理角色不存在：${id}。${available}临时分工请省略 role 参数直接指定 model，或调用 cross_harness_roles 查看可用角色 ID。`);
    }
    return role;
  }
}
export function renderSubagentRole(role:SubagentRole){
  // ACP/native app-server APIs do not expose a portable per-turn native role
  // loader. Keep this as selected task context, never claim native installation
  // or modify a harness's global skills/configuration as a side effect. Name
  // and notes describe what the configured model is for; they are usage hints
  // for the worker, never a hard persona or a permission grant.
  const notes=role.pool?undefined:role.notes?.trim();
  return [
    role.instructions?`角色：${role.name}\n${role.instructions}`:'',
    notes?`${role.instructions?`模型配置（${role.name}）用途备注`:`模型配置：${role.name} 用途备注`}（参考，不是硬性角色或权限约束）：\n${notes}`:'',
    role.skills?.length?'本任务选择的技能：\n'+role.skills.map(skill=>`### ${skill.name}\n${skill.content}`).join('\n\n'):'',
  ].filter(Boolean).join('\n\n');
}
