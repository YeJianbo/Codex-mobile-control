import fs from 'node:fs/promises';
import path from 'node:path';
import type {ServerConfig} from '../types.js';
import type {Agent} from '../services/agentProtocol.js';
import {agentNames} from '../services/agentProtocol.js';
import {updateServerConfig} from '../services/configStore.js';
import {codexHome} from '../services/paths.js';

/**
 * Harness lifecycle switches.
 *
 * The web and phone UIs grew a per-device "hidden harnesses" list, which only
 * hid rows while the gateway kept starting every session watcher, quota reader
 * and agent host. This module is the single source of truth for whether a
 * harness is actually enabled, and the gateway folds every background task
 * behind it: a disabled harness starts no watcher, is skipped by health and
 * quota collection, and its agent host scope is released.
 *
 * `codex` is the gateway's own runtime and cannot be switched off; disabling it
 * would leave the phone with no working harness at all.
 */
export type HarnessEnabledConfig=Partial<Record<Agent,boolean>>;
export const protectedHarnesses:ReadonlySet<Agent>=new Set<Agent>(['codex']);
const harnessIds=Object.keys(agentNames) as Agent[];

export function defaultHarnessEnabled():Record<Agent,boolean>{
  return Object.fromEntries(harnessIds.map(agent=>[agent,true])) as Record<Agent,boolean>;
}

/** Stored switches, with protected harnesses forced on and unknown keys dropped. */
export function harnessEnabledMap(config:ServerConfig):Record<Agent,boolean>{
  const stored=config.harnesses&&typeof config.harnesses==='object'?config.harnesses:{};
  const result=defaultHarnessEnabled();
  for(const agent of harnessIds){
    if(protectedHarnesses.has(agent))continue;
    if(typeof stored[agent]==='boolean')result[agent]=stored[agent];
  }
  return result;
}

export function harnessEnabled(config:ServerConfig,agent:Agent):boolean{
  if(protectedHarnesses.has(agent))return true;
  return harnessEnabledMap(config)[agent];
}

export function enumerateHarnesses(config:ServerConfig){
  const enabled=harnessEnabledMap(config);
  return harnessIds.map(agent=>({agent,name:agentNames[agent],enabled:enabled[agent],protected:protectedHarnesses.has(agent)}));
}

/** Mirror the switch map where the console server and supervisor can read it. */
export function harnessSwitchMirrorPath():string{
  return path.join(codexHome(),'codexmate','local-console','harness-switches.json');
}
export async function writeHarnessSwitchMirror(config:ServerConfig):Promise<void>{
  const file=harnessSwitchMirrorPath();
  const directories=new Set(['codex','claude','antigravity','deepseek','zcode','opencode','grok','hermes','pi','commandcode','acp']);
  const value={updatedAt:new Date().toISOString(),harnesses:Object.fromEntries([...directories].map(agent=>[agent,harnessEnabled(config,agent as Agent)]))};
  await fs.mkdir(path.dirname(file),{recursive:true});
  const temporary=`${file}.${process.pid}.tmp`;
  try{await fs.writeFile(temporary,JSON.stringify(value,null,2));await fs.rename(temporary,file);}
  finally{await fs.rm(temporary,{force:true}).catch(()=>{});}
}

export async function setHarnessEnabled(config:ServerConfig,agent:Agent,enabled:boolean){
  if(!harnessIds.includes(agent))throw Error('未知的 Harness');
  if(protectedHarnesses.has(agent)&&!enabled)throw Error(agentNames[agent]+' 是网关自带运行时，不能关闭');
  await updateServerConfig(config,draft=>{
    draft.harnesses={...(draft.harnesses??{}),[agent]:enabled};
  });
  await writeHarnessSwitchMirror(config).catch(()=>{});
  return enumerateHarnesses(config);
}
