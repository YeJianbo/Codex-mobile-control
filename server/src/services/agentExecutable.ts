import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execa} from 'execa';
import type {Agent} from './agentProtocol.js';
import {appHome} from './paths.js';
import {rustRead} from './rustRead.js';

export type CliAgent=Exclude<Agent,'codex'>;
export type AgentExecutable={command:string;args?:string[];source:'configured'|'path'|'installed-location'};
const commands={claude:'claude',antigravity:'agy',grok:'grok',deepseek:'dsh',hermes:'hermes',opencode:'opencode',zcode:'zcode',pi:'pi-acp',commandcode:'command-code',acp:''};
const variables={claude:'CODEX_MOBILE_CONTROL_CLAUDE_BIN',antigravity:'CODEX_MOBILE_CONTROL_AGY_BIN',grok:'CODEX_MOBILE_CONTROL_GROK_BIN',deepseek:'CODEX_MOBILE_CONTROL_DEEPSEEK_BIN',hermes:'CODEX_MOBILE_CONTROL_HERMES_BIN',opencode:'CODEX_MOBILE_CONTROL_OPENCODE_BIN',zcode:'CODEX_MOBILE_CONTROL_ZCODE_BIN',pi:'CODEX_MOBILE_CONTROL_PI_ACP_BIN',commandcode:'CODEX_MOBILE_CONTROL_COMMANDCODE_BIN',acp:''};

const commandNames=(agent:CliAgent)=>agent==='commandcode'?['command-code','cmdc','commandcode']:[commands[agent]];
type PathHits=Record<string,string|null>;
export type CliProbe={hits:PathHits;installs:Record<string,string|null>};

// Standard per-agent install locations in priority order, managed harness
// last. The dynamic ZCode desktop-process roots stay with the injected
// discovery in findAgentExecutable. installedPathProbe batches exactly
// these paths into the one cli_paths read; without a batch result for an
// id, findAgentExecutable stats the same candidate itself.
function installCandidates(agent:CliAgent):{id:string;path:string}[]{
  const candidates:{id:string;path:string}[]=[];
  if(process.platform==='win32'&&agent==='antigravity')candidates.push({id:'antigravity:local',path:path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'agy','bin','agy.exe')});
  if(process.platform==='win32'&&agent==='opencode')candidates.push({id:'opencode:harness',path:path.join(os.homedir(),'.codex','tools','harnesses','opencode','opencode.exe')});
  if(agent==='pi')candidates.push({id:'pi:bin',path:path.join(os.homedir(),'.codex','tools','harnesses','pi','node_modules','.bin','pi-acp'+(process.platform==='win32'?'.cmd':''))});
  if(agent==='commandcode')candidates.push({id:'commandcode:bin',path:path.join(os.homedir(),'.codex','tools','harnesses','commandcode','node_modules','.bin','command-code'+(process.platform==='win32'?'.cmd':''))});
  if(process.platform==='win32'&&agent==='zcode'){
    candidates.push({id:'zcode:local-programs',path:path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'Programs','ZCode','resources','glm','zcode.cjs')});
    candidates.push({id:'zcode:program-files',path:path.join(process.env.ProgramFiles||'C:/Program Files','ZCode','resources','glm','zcode.cjs')});
  }
  candidates.push({id:`managed:${agent}`,path:path.join(os.homedir(),'.codex','tools','harnesses',commands[agent]+(process.platform==='win32'?'.cmd':''))});
  return candidates;
}

// One lazy lookup per installed-state probe. Launches and nonstandard PATHs
// keep the platform resolver, including its quoting and network semantics.
export function installedPathProbe(agents:CliAgent[]){
  if(process.platform!=='win32'||!process.env.PATH||!process.env.PATHEXT)return;
  const dirs=[...new Set([process.cwd(),...process.env.PATH.split(';').filter(Boolean)])];
  if(dirs.some(dir=>!(/^[a-z]:[\\/]/i.test(dir))||/["%]/.test(dir)))return;
  const probed=agents.filter(agent=>agent!=='acp'&&!process.env[variables[agent]]);
  const names=probed.flatMap(commandNames);
  const extensions=[...new Set(process.env.PATHEXT.toLowerCase().split(';').filter(ext=>/^\.(exe|cmd|bat|cjs|js)$/.test(ext)))];
  if(!extensions.length||!names.length)return;
  const installs=probed.flatMap(installCandidates).filter((entry,i,list)=>list.findIndex(other=>other.id===entry.id)===i);
  let pending:Promise<(CliProbe|PathHits)|undefined>|undefined;
  return ()=>pending??=rustRead<CliProbe|PathHits>('cli_paths',{dirs,names,extensions,installs}).catch(()=>undefined);
}

export async function findAgentExecutable(agent:CliAgent,discover:typeof execa=execa,probe?:()=>Promise<(CliProbe|PathHits)|undefined>):Promise<AgentExecutable>{
  if(agent==='acp')throw Error('请选择自定义 ACP 配置');
  const configured=process.env[variables[agent]];
  const valid=async(file:string)=>{
    if(!path.isAbsolute(file))return false;
    if(process.platform==='win32'&&!(agent==='zcode'?/\.(exe|cmd|bat|cjs|js)$/i:/\.(exe|cmd|bat)$/i).test(file))return false;
    return fs.stat(file).then(s=>s.isFile()).catch(()=>false);
  };
  // An explicit but invalid path is an error, never a silent switch to another CLI/account.
  const executable=(file:string,source:AgentExecutable['source']):AgentExecutable=>agent==='zcode'&&/\.(cjs|js)$/i.test(file)?{command:process.execPath,args:[file],source}:{command:file,source};
  if(configured){if(!await valid(configured))throw Error(`${variables[agent]} 的 CLI 路径无效，请指定现有可执行文件的绝对路径`);return executable(configured,'configured');}
  if(agent==='zcode'){
    const file=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG||path.join(appHome(),'zcode-bridge','config.json');
    let bridge:{cli?:unknown};
    try{bridge=JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;bridge={};}
    // The shared desktop installation already records its actual CLI. This
    // remains valid for custom install drives and hosts with a restricted PATH.
    if(typeof bridge.cli==='string'&&await valid(bridge.cli))return executable(bridge.cli,'installed-location');
  }
  // One batched probe carries PATH hits and the standard install locations
  // in a single reader entry. Legacy flat hit maps (older reader or an
  // injected probe) carry no installs and keep the per-candidate stats.
  // Every returned file still passes valid() here before it is used.
  let probed:CliProbe|undefined;
  try{
    // `cmd` is Windows' system shell, never a Command Code executable.
    const raw=await probe?.();
    probed=raw===undefined?undefined:(raw as CliProbe).hits!==undefined||(raw as CliProbe).installs!==undefined?{hits:(raw as CliProbe).hits??{},installs:(raw as CliProbe).installs??{}}:{hits:raw as PathHits,installs:{}};
    const hits=probed?.hits;
    for(const name of commandNames(agent)){
      const candidate=hits?.[name];
      if(candidate===null)continue;
      if(candidate&&await valid(candidate))return executable(candidate,'path');
      const result=await discover(process.platform==='win32'?path.join(process.env.SystemRoot||'C:/Windows','System32','where.exe'):'which',[name],{timeout:5000,windowsHide:true,reject:false});
      for(const candidate of result.stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))if(await valid(candidate))return executable(candidate,'path');
    }
  }catch{/* Fall back only to the official per-user installation location. */}
  const installChecked=async(id:string,candidate:string)=>{
    const hit=probed?.installs?.[id];
    if(hit===null)return undefined;
    const file=hit??candidate;
    return await valid(file)?file:undefined;
  };
  if(process.platform==='win32'&&agent==='zcode'){
    try{
      const result=await discover(path.join(process.env.SystemRoot||'C:/Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',"Get-Process ZCode -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique"],{timeout:5000,windowsHide:true,reject:false});
      const roots=result.stdout.split(/\r?\n/).map(s=>s.trim()).filter(s=>path.isAbsolute(s)).map(file=>path.dirname(file));
      for(const root of roots){const candidate=path.join(root,'resources','glm','zcode.cjs');if(await valid(candidate))return executable(candidate,'installed-location');}
    }catch{/* A closed desktop can still use its normal installation directory. */}
  }
  for(const {id,path:candidate} of installCandidates(agent)){
    const found=await installChecked(id,candidate);
    if(found)return executable(found,'installed-location');
  }
  throw Error(`未找到 ${commands[agent]} CLI，请先安装或设置 ${variables[agent]} 的绝对路径`);
}
