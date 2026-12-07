import {readFile,mkdir,writeFile,rename,unlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {appHome} from './paths.js';

const roleSchema=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),name:z.string().min(1).max(100),
  model:z.string().max(512).optional(),effort:z.string().max(80).optional(),notes:z.string().max(32000).optional(),
  instructions:z.string().min(1).max(32000).optional(),
  skills:z.array(z.object({name:z.string().min(1).max(100),content:z.string().min(1).max(32000)}).strict()).max(16).optional(),
  readOnly:z.boolean().optional(),writablePaths:z.array(z.string().min(1).max(1024)).max(32).optional(),
}).strict();
export type SubagentRole=z.infer<typeof roleSchema>;
export class SubagentRoles{
  private file=path.join(appHome(),'subagent-roles.json');
  async list():Promise<SubagentRole[]>{
    try{return z.array(roleSchema).max(64).parse(JSON.parse(await readFile(this.file,'utf8')));}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw Error('子代理模型配置无效，请修正 subagent-roles.json');}
  }
  async save(value:unknown){
    const roles=z.array(roleSchema).max(64).parse(value);
    if(new Set(roles.map(role=>role.id)).size!==roles.length)throw Error('角色 ID 不能重复');
    const text=JSON.stringify(roles,null,2);if(Buffer.byteLength(text)>512*1024)throw Error('角色配置超过 512KB');
    await mkdir(path.dirname(this.file),{recursive:true});const temp=this.file+'.'+randomUUID()+'.tmp';
    try{await writeFile(temp,text,{mode:0o600});await rename(temp,this.file);}finally{await unlink(temp).catch(()=>{});}
    return roles;
  }
  async resolve(id:string|undefined){if(!id)return undefined;const role=(await this.list()).find(role=>role.id===id);if(!role)throw Error('子代理角色不存在');return role;}
}
export function renderSubagentRole(role:SubagentRole){
  // ACP/native app-server APIs do not expose a portable per-turn native role
  // loader. Keep this as selected task context, never claim native installation
  // or modify a harness's global skills/configuration as a side effect. Name
  // and notes describe what the configured model is for; they are usage hints
  // for the worker, never a hard persona or a permission grant.
  const notes=role.notes?.trim();
  return [
    role.instructions?`角色：${role.name}\n${role.instructions}`:'',
    notes?`${role.instructions?`模型配置（${role.name}）用途备注`:`模型配置：${role.name} 用途备注`}（参考，不是硬性角色或权限约束）：\n${notes}`:'',
    role.skills?.length?'本任务选择的技能：\n'+role.skills.map(skill=>`### ${skill.name}\n${skill.content}`).join('\n\n'):'',
  ].filter(Boolean).join('\n\n');
}
