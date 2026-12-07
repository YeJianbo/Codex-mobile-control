import path from 'node:path';
import fs from 'node:fs/promises';
import {execa} from 'execa';
import {findAgentExecutable} from './agentExecutable.js';
import {codexExecutable} from '../codex/appServerClient.js';
import type {CliAgent} from './agentExecutable.js';
import type {AgentHealthMonitor} from './agentHealthMonitor.js';

const packages={codex:['codex','@openai/codex'],claude:['claude','@anthropic-ai/claude-code'],grok:['grok','@xai-official/grok'],deepseek:['dsh','@deepseek-ai/dsh'],opencode:['opencode','opencode-ai'],pi:['pi-acp','pi-acp'],commandcode:['command-code','command-code']} as const;
type UpdatableAgent=keyof typeof packages;
type Job={state:'running'|'done'|'error';message:string;startedAt:string;finishedAt?:string};

export class AgentUpdates{
  private jobs=new Map<UpdatableAgent,Job>();
  constructor(private health:AgentHealthMonitor){}
  status(){return Object.fromEntries(this.jobs);}
  async start(value:string){
    if(!Object.hasOwn(packages,value))throw Error('此安装方式请通过官方更新渠道更新');
    const agent=value as UpdatableAgent,old=this.jobs.get(agent);if(old?.state==='running')return old;
    const health=await this.health.processHealth(agent);
    if(health.state!=='stopped'||health.error)throw Error('执行器仍在运行或运行状态未确认，请结束任务并退出后再更新');
    const [command,defaultPackage]=packages[agent];
    const raw=agent==='codex'?codexExecutable():(await findAgentExecutable(agent as CliAgent)).command;
    const executable=path.isAbsolute(raw)?raw:(await execa(process.platform==='win32'?'where.exe':'which',[raw],{timeout:5000,windowsHide:true})).stdout.split(/\r?\n/)[0]!.trim();
    const root=(await execa('npm',['root','-g'],{timeout:10000,windowsHide:true})).stdout.trim();
    const prefix=(await execa('npm',['prefix','-g'],{timeout:10000,windowsHide:true})).stdout.trim();
    const expected=path.join(prefix,...(process.platform==='win32'?[]:['bin']),command+(process.platform==='win32'?'.cmd':''));
    const norm=(value:string)=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
    if(norm(executable)!==norm(expected))throw Error(agent==='codex'?'当前 Codex 由桌面应用或其他渠道提供，请通过原安装渠道更新':'当前执行器不是 npm 全局安装，不能使用此方式更新');
    // OpenCode 2 moved to its own npm package; accept either line the global
    // install actually points at instead of assuming the v1 name.
    let pkg=defaultPackage as string;
    if(agent==='opencode'){
      pkg='';
      for(const candidate of ['@opencode/cli','opencode-ai']){
        try{
          const manifest=JSON.parse(await fs.readFile(path.join(root,...candidate.split('/'),'package.json'),'utf8'));
          if(manifest.name===candidate){pkg=candidate;break;}
        }catch{}
      }
      if(!pkg)throw Error('安装来源未匹配，不能更新');
    }else{
      const manifest=JSON.parse(await fs.readFile(path.join(root,...pkg.split('/'),'package.json'),'utf8'));
      if(manifest.name!==pkg)throw Error('安装来源未匹配，不能更新');
    }
    const running=this.jobs.get(agent);if(running?.state==='running')return running;
    const current=await this.health.processHealth(agent);if(current.state!=='stopped'||current.error)throw Error('执行器仍在运行或运行状态未确认，请结束任务并退出后再更新');
    if(agent==='codex'){const desktop=await this.health.processHealth('codex-desktop');if(desktop.state!=='stopped'||desktop.error)throw Error('Codex 桌面端仍在运行或状态未确认，请先结束任务并退出后再更新');}
    if(this.jobs.get(agent)?.state==='running')return this.jobs.get(agent)!;
    const job:Job={state:'running',message:'正在更新',startedAt:new Date().toISOString()};this.jobs.set(agent,job);
    void execa('npm',['install','-g',`${pkg}@latest`,'--no-audit','--no-fund'],{timeout:180000,windowsHide:true}).then(()=>{job.state='done';job.message='更新完成，新启动的进程将使用新版本';},error=>{job.state='error';job.message=error.shortMessage||error.message||'更新失败';}).finally(()=>{job.finishedAt=new Date().toISOString();});
    return job;
  }
}
