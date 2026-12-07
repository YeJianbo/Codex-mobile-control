import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execa} from 'execa';
import type {Agent} from './agentProtocol.js';
import {appHome} from './paths.js';

export type CliAgent=Exclude<Agent,'codex'>;
export type AgentExecutable={command:string;args?:string[];source:'configured'|'path'|'installed-location'};
const commands={claude:'claude',antigravity:'agy',grok:'grok',deepseek:'dsh',hermes:'hermes',opencode:'opencode',zcode:'zcode',pi:'pi-acp',commandcode:'command-code',acp:''};
const variables={claude:'CODEX_MOBILE_CONTROL_CLAUDE_BIN',antigravity:'CODEX_MOBILE_CONTROL_AGY_BIN',grok:'CODEX_MOBILE_CONTROL_GROK_BIN',deepseek:'CODEX_MOBILE_CONTROL_DEEPSEEK_BIN',hermes:'CODEX_MOBILE_CONTROL_HERMES_BIN',opencode:'CODEX_MOBILE_CONTROL_OPENCODE_BIN',zcode:'CODEX_MOBILE_CONTROL_ZCODE_BIN',pi:'CODEX_MOBILE_CONTROL_PI_ACP_BIN',commandcode:'CODEX_MOBILE_CONTROL_COMMANDCODE_BIN',acp:''};

export async function findAgentExecutable(agent:CliAgent,discover:typeof execa=execa):Promise<AgentExecutable>{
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
  try{
    // `cmd` is Windows' system shell, never a Command Code executable.
    for(const name of agent==='commandcode'?['command-code','cmdc','commandcode']:[commands[agent]]){
      const result=await discover(process.platform==='win32'?path.join(process.env.SystemRoot||'C:/Windows','System32','where.exe'):'which',[name],{timeout:5000,windowsHide:true,reject:false});
      for(const candidate of result.stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean))if(await valid(candidate))return executable(candidate,'path');
    }
  }catch{/* Fall back only to the official per-user installation location. */}
  if(process.platform==='win32'&&agent==='antigravity'){
    const local=process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local');
    const candidate=path.join(local,'agy','bin','agy.exe');
    if(await valid(candidate))return {command:candidate,source:'installed-location'};
  }
  if(process.platform==='win32'&&agent==='opencode'){
    const candidate=path.join(os.homedir(),'.codex','tools','harnesses','opencode','opencode.exe');
    if(await valid(candidate))return {command:candidate,source:'installed-location'};
  }
  if(agent==='pi'){
    const candidate=path.join(os.homedir(),'.codex','tools','harnesses','pi','node_modules','.bin','pi-acp'+(process.platform==='win32'?'.cmd':''));
    if(await valid(candidate))return {command:candidate,source:'installed-location'};
  }
  if(agent==='commandcode'){
    const candidate=path.join(os.homedir(),'.codex','tools','harnesses','commandcode','node_modules','.bin','command-code'+(process.platform==='win32'?'.cmd':''));
    if(await valid(candidate))return {command:candidate,source:'installed-location'};
  }
  if(process.platform==='win32'&&agent==='zcode'){
    const roots=[path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),'Programs','ZCode'),path.join(process.env.ProgramFiles||'C:/Program Files','ZCode')];
    try{
      const result=await discover(path.join(process.env.SystemRoot||'C:/Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',"Get-Process ZCode -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique"],{timeout:5000,windowsHide:true,reject:false});
      roots.unshift(...result.stdout.split(/\r?\n/).map(s=>s.trim()).filter(s=>path.isAbsolute(s)).map(file=>path.dirname(file)));
    }catch{/* A closed desktop can still use its normal installation directory. */}
    for(const root of roots){const candidate=path.join(root,'resources','glm','zcode.cjs');if(await valid(candidate))return executable(candidate,'installed-location');}
  }
  const managed=path.join(os.homedir(),'.codex','tools','harnesses',commands[agent]+(process.platform==='win32'?'.cmd':''));
  if(await valid(managed))return {command:managed,source:'installed-location'};
  throw Error(`未找到 ${commands[agent]} CLI，请先安装或设置 ${variables[agent]} 的绝对路径`);
}
