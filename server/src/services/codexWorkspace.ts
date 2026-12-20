import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {readProjectlessWorkspaceRoot} from './codexSettings.js';

async function realDirectory(directory:string):Promise<void> {
  const stat=await fs.lstat(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Codex 默认工作区必须是真实目录');
}

export async function createCodexProjectlessWorkspace(prompt=''):Promise<string> {
  const root=await readProjectlessWorkspaceRoot();
  await fs.mkdir(root,{recursive:true});
  await realDirectory(root);
  const now=new Date();
  const date=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
  const day=path.join(root,date);
  await fs.mkdir(day,{recursive:true});
  await realDirectory(day);
  // Match Codex Desktop's date/prompt directories and collision suffixes.
  const slug=(prompt.toLowerCase().match(/[a-z0-9]+/g)?.slice(0,6).join('-')||'new-chat').slice(0,80);
  for(let attempt=0;attempt<110;attempt++){
    const name=attempt===0?slug:attempt<100?`${slug}-${attempt+1}`:`${slug}-${randomUUID()}`;
    const directory=path.join(day,name);
    try{await fs.mkdir(directory);}catch(error){
      if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
      await realDirectory(directory);
      continue;
    }
    // Desktop keeps the task directory usable if split-folder creation fails.
    await Promise.allSettled(['outputs','work'].map(name=>fs.mkdir(path.join(directory,name))));
    return directory;
  }
  throw new Error('无法创建 Codex 默认任务目录');
}

/**
 * Persistent workspace owned by one workflow.
 *
 * It reuses the configured projectless root (and the same real-directory
 * checks as the ordinary projectless flow) but never registers itself as a
 * project: the directory is a private execution cwd for that workflow, not
 * something another chat may select. The name is derived from the workflow id,
 * so every run and every retry of the same workflow resolves to the same
 * directory, while two workflows never share one.
 */
export async function resolveWorkflowWorkspace(workflowId:string):Promise<string> {
  const key=String(workflowId||'').trim();
  if(!key||key.length>256||/[\u0000-\u001f]/.test(key))throw new Error('工作流标识无效');
  const root=await readProjectlessWorkspaceRoot();
  await fs.mkdir(root,{recursive:true});
  await realDirectory(root);
  const workflows=path.join(root,'workflows');
  await fs.mkdir(workflows,{recursive:true});
  await realDirectory(workflows);
  const digest=createHash('sha256').update(key).digest('hex').slice(0,16);
  const readable=key.toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40)||'workflow';
  const directory=path.join(workflows,`${readable}-${digest}`);
  await fs.mkdir(directory,{recursive:true});
  await realDirectory(directory);
  await Promise.allSettled(['outputs','work'].map(name=>fs.mkdir(path.join(directory,name))));
  return directory;
}
