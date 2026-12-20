import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import {execa} from 'execa';
import {findAgentExecutable} from './agentExecutable.js';
import {codexExecutable} from '../codex/appServerClient.js';
import type {CliAgent} from './agentExecutable.js';
import {compareHealthVersions,parseHealthVersion,piCodingAgentInstall} from './agentHealthMonitor.js';
import type {AgentHealthMonitor} from './agentHealthMonitor.js';

const npmPackages={codex:['codex','@openai/codex'],claude:['claude','@anthropic-ai/claude-code'],grok:['grok','@xai-official/grok'],deepseek:['dsh','@deepseek-ai/dsh'],opencode:['opencode','opencode-ai'],pi:['pi','@earendil-works/pi-coding-agent'],commandcode:['command-code','command-code']} as const;
// Native installs update themselves. Subcommands verified from each CLI's --help:
// agy/grok/claude `update`, opencode `upgrade`, hermes `update --yes` (non-interactive).
const selfUpdate={antigravity:{command:'agy',args:['update']},grok:{command:'grok',args:['update']},claude:{command:'claude',args:['update']},opencode:{command:'opencode',args:['upgrade']},hermes:{command:'hermes',args:['update','--yes']}} as const;
type UpdatableAgent=keyof typeof npmPackages|keyof typeof selfUpdate;
type Job={state:'running'|'done'|'error';message:string;startedAt:string;finishedAt?:string};
type Plan={file:string;args:string[];timeout:number;after?:()=>Promise<void>};

// 用户配置的 npm cache 可能落在只读目录（如 Program Files 下），服务进程会因此 EPERM；
// 更新统一使用临时目录中的可写缓存，不改用户全局配置。
const updateNpmCache=path.join(os.tmpdir(),'codex-mobile-control-npm-cache');
function redactSecrets(text:string):string{
  return text
    .replace(/Bearer\s+\S+/gi,'Bearer ***')
    .replace(/(\b(?:token|password|passwd|secret|authorization|api[-_]?key)\b\s*[:=]\s*)\S+/gi,'$1***')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s:@]*)?@/gi,'$1***@');
}
function installErrorMessage(error:{stderr?:unknown;stdout?:unknown;shortMessage?:string;message?:string}):string{
  const text=String(error.stderr||error.stdout||'').replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'');
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const usable=lines.filter(line=>!/rerun the command with --loglevel/i.test(line)&&!/complete log of this run/i.test(line)&&!/log files were not written/i.test(line));
  const code=usable.find(line=>/^npm error code\s+/i.test(line))?.replace(/^npm error code\s+/i,'').trim();
  let cause='';
  const fetched=usable.find(line=>/while trying to fetch\s+\S+:/.test(line))?.match(/while trying to fetch\s+\S+:\s*(.+?)(?:, open '?|$)/i);
  if(fetched)cause=fetched[1].trim();
  if(!cause){
    const meaningful=usable.find(line=>/^npm error\s+/i.test(line)&&!/^npm error (code|errno|syscall|path)\b/i.test(line)&&!/^npm error\s+at\s/.test(line)&&!/^npm error (It's possible|If you believe|The operation was rejected)/i.test(line));
    const keyword=usable.filter(line=>/error|failed|could not|denied|EPERM|EBUSY|EACCES/i.test(line)).at(-1);
    cause=(meaningful||keyword||usable.at(-1)||'').replace(/^npm error\s*/i,'').replace(/^ERR!\s*/,'').trim();
  }
  if(code&&cause.toLowerCase().startsWith(`${code.toLowerCase()}:`))cause=cause.slice(code.length+1).trim();
  const composed=code?(cause?`${code}：${cause}`:code):cause;
  return redactSecrets(composed||error.shortMessage||error.message||'更新失败').slice(0,240);
}
async function manifestName(file:string):Promise<string|null>{
  try{const value=JSON.parse(await fs.readFile(file,'utf8')) as {name?:unknown};return typeof value.name==='string'?value.name:null;}catch{return null;}
}
function npmCandidates(agent:UpdatableAgent):string[]{
  if(agent==='opencode')return ['@opencode/cli','opencode-ai'];
  if(agent==='pi')return ['@earendil-works/pi-coding-agent'];
  return [(npmPackages as unknown as Record<string,readonly [string,string]>)[agent][1]];
}

export class AgentUpdates{
  private jobs=new Map<UpdatableAgent,Job>();
  constructor(private health:AgentHealthMonitor){}
  status(){return Object.fromEntries(this.jobs);}

  // The executable is the npm global shim for one of the fixed packages.
  private async npmGlobalPlan(agent:Extract<UpdatableAgent,keyof typeof npmPackages>,executable:string):Promise<Plan|null>{
    const [command]=npmPackages[agent];
    let root='',prefix='';
    try{
      root=(await execa('npm',['root','-g'],{timeout:10000,windowsHide:true})).stdout.trim();
      prefix=(await execa('npm',['prefix','-g'],{timeout:10000,windowsHide:true})).stdout.trim();
    }catch{return null;}
    if(!root||!prefix)return null;
    const norm=(value:string)=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
    // Windows where/npm expose an extensionless shim beside .cmd/.exe; all three name the same global install.
    const names=process.platform==='win32'?[`${command}.cmd`,`${command}.exe`,command]:[command];
    const expected=names.map(name=>path.join(prefix,...(process.platform==='win32'?[]:['bin']),name));
    if(!expected.some(candidate=>norm(candidate)===norm(executable)))return null;
    const candidates=npmCandidates(agent);
    for(const pkg of candidates){
      if(await manifestName(path.join(root,...pkg.split('/'),'package.json'))===pkg)
        return {file:'npm',args:['install','-g',`${pkg}@latest`,'--no-audit','--no-fund','--cache',updateNpmCache],timeout:180000};
    }
    throw Error('安装来源未匹配，不能更新');
  }

  // The executable lives in a managed local npm install (node_modules/.bin shim or a
  // custom shim pointing into one). Update that prefix only, after its manifests
  // prove the fixed package names; never fall back to a global install.
  private async npmLocalPlan(agent:Extract<UpdatableAgent,keyof typeof npmPackages>,executable:string):Promise<Plan|null>{
    const roots:string[]=[],seen=new Set<string>();
    const add=(root:string)=>{const key=path.resolve(root);if(!seen.has(key)){seen.add(key);roots.push(key);}};
    const segments=path.resolve(executable).split(path.sep);
    const at=segments.indexOf('node_modules');
    if(at>0)add(path.join(...segments.slice(0,at)));
    if(/\.(cmd|bat)$/i.test(executable)){
      try{
        const text=await fs.readFile(executable,'utf8');
        for(const match of text.matchAll(/([A-Za-z]:[\\/][^"'\r\n]*?)[\\/]node_modules[\\/]/g))add(match[1]);
      }catch{}
    }
    if(!roots.length)return null;
    const candidates=npmCandidates(agent);
    for(const root of roots){
      const installRoot=await fs.stat(path.join(root,'package.json')).then(s=>s.isFile()).catch(()=>false);
      if(!installRoot)continue;
      const verified:string[]=[];
      for(const pkg of candidates)if(await manifestName(path.join(root,'node_modules',...pkg.split('/'),'package.json'))===pkg)verified.push(pkg);
      if(!verified.length)continue;
      return {file:'npm',args:['install','--prefix',root,...verified.map(pkg=>`${pkg}@latest`),'--no-audit','--no-fund','--cache',updateNpmCache],timeout:180000};
    }
    return null;
  }

  private selfPlan(agent:UpdatableAgent,executable:string):Plan|null{
    const self=(selfUpdate as Record<string,{command:string;args:readonly string[]}>)[agent];
    if(!self)return null;
    const stem=path.basename(executable).replace(/\.(cmd|bat|exe|ps1)$/i,'');
    if(stem!==self.command)return null;
    if(agent==='opencode'){
      // 路径替换只限 Windows 本机托管安装（~/.codex/tools/harnesses/opencode）：
      // curl法装到 ~/.opencode/bin 后把新版换入托管路径。其他平台/原生路径
      // 只用原生 upgrade，不拿默认目录副本覆盖任意安装。
      const managedDir=path.join(os.homedir(),'.codex','tools','harnesses','opencode');
      const isManaged=process.platform==='win32'&&/^opencode\.(exe|cmd)$/i.test(path.basename(executable))&&path.resolve(path.dirname(executable))===path.resolve(managedDir);
      const curlBin=path.join(os.homedir(),'.opencode','bin',path.basename(executable));
      const isCurlDefault=process.platform==='win32'&&path.resolve(executable)===path.resolve(curlBin);
      if(!isManaged&&!isCurlDefault)return {file:executable,args:['upgrade'],timeout:600000};
      if(!isManaged)return {file:executable,args:['upgrade','--method','curl'],timeout:600000};
      return {file:executable,args:['upgrade','--method','curl'],timeout:600000,after:async()=>{
        if(!await fs.stat(curlBin).then(s=>s.isFile()).catch(()=>false))throw Error('OpenCode 新版下载未找到');
        const versionOf=async(file:string)=>{try{return parseHealthVersion((await execa(file,['--version'],{timeout:15000,windowsHide:true})).stdout);}catch{return null;}};
        const [fresh,current]=await Promise.all([versionOf(curlBin),versionOf(executable)]);
        if(!fresh||!current||compareHealthVersions(fresh,current)<0)throw Error('OpenCode 新版版本未确认更高，已取消替换');
        const stamp=new Date().toISOString().replace(/[:.]/g,'-');
        const backup=`${executable}.${stamp}.bak`;
        const staging=`${executable}.new-${stamp}.tmp`;
        // 先在同目录完整暂存新版，再改名换入；任一步失败都恢复旧文件，不留半写替换。
        await fs.copyFile(curlBin,staging);
        try{
          await fs.rename(executable,backup);
          try{await fs.rename(staging,executable);}
          catch(error){try{await fs.rename(backup,executable);}catch{}throw error;}
        }catch(error){try{await fs.unlink(staging);}catch{}throw error;}
      }};
    }
    return {file:executable,args:[...self.args],timeout:600000};
  }

  async start(value:string){
    if(!Object.hasOwn(npmPackages,value)&&!Object.hasOwn(selfUpdate,value))throw Error('此安装方式请通过官方更新渠道更新');
    const agent=value as UpdatableAgent,old=this.jobs.get(agent);if(old?.state==='running')return old;
    // 运行中或状态未知都不阻止更新：只验安装来源，成败由实际安装器结果反馈，新版本在新进程生效。
    let plan:Plan|null=null;
    if(agent==='pi'){
      // Pi更新只认本体 @earendil-works/pi-coding-agent（piRpc实际加载的RPC包）：
      // 托管安装按其清单验证后只更新本体，完全不依赖、不更新 pi-acp 适配器。
      const install=await piCodingAgentInstall().catch(()=>null);
      if(install)plan={file:'npm',args:['install','--prefix',install.root,'@earendil-works/pi-coding-agent@latest','--no-audit','--no-fund','--cache',updateNpmCache],timeout:180000};
      else{
        const found=(await execa(process.platform==='win32'?'where.exe':'which',['pi'],{timeout:5000,windowsHide:true,reject:false})).stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        const resolved=process.platform==='win32'?(found.find(f=>/\.(cmd|exe|bat)$/i.test(f))||found[0]):found[0];
        if(!resolved)throw Error('未找到 Pi 本体，请先安装 @earendil-works/pi-coding-agent');
        const executable=path.isAbsolute(resolved)?resolved:path.resolve(resolved);
        const npmAgent=agent as Extract<UpdatableAgent,keyof typeof npmPackages>;
        plan=await this.npmGlobalPlan(npmAgent,executable)??await this.npmLocalPlan(npmAgent,executable);
      }
    }else{
      const raw=agent==='codex'?codexExecutable():(await findAgentExecutable(agent as CliAgent)).command;
      const executable=path.isAbsolute(raw)?raw:(await execa(process.platform==='win32'?'where.exe':'which',[raw],{timeout:5000,windowsHide:true})).stdout.split(/\r?\n/)[0]!.trim();
      if(Object.hasOwn(npmPackages,agent)){
        const npmAgent=agent as Extract<UpdatableAgent,keyof typeof npmPackages>;
        plan=await this.npmGlobalPlan(npmAgent,executable)??await this.npmLocalPlan(npmAgent,executable);
      }
      plan??=this.selfPlan(agent,executable);
    }
    if(!plan)throw Error(agent==='codex'?'当前 Codex 由桌面应用或其他渠道提供，请通过原安装渠道更新':'未确认可信安装来源，请通过官方渠道更新');
    if(this.jobs.get(agent)?.state==='running')return this.jobs.get(agent)!;
    const job:Job={state:'running',message:'正在更新',startedAt:new Date().toISOString()};this.jobs.set(agent,job);
    void execa(plan.file,plan.args,{timeout:plan.timeout,windowsHide:true})
      .then(async()=>{if(plan.after)await plan.after();job.state='done';job.message='更新完成，新启动的进程将使用新版本';})
      .catch(error=>{job.state='error';job.message=installErrorMessage(error);})
      .finally(()=>{job.finishedAt=new Date().toISOString();});
    return job;
  }
}
