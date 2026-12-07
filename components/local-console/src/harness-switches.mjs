import fs from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Cross-process view of the harness switches.
 *
 * The gateway owns the authoritative configuration (`server.json`), but the
 * console server and the supervisor are separate long-lived processes that
 * cannot read that file's in-memory state. The gateway mirrors the switch map
 * into the shared local-console directory, where both can read it cheaply on
 * each background tick.
 */
export const harnessSwitchFile=(home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex'))=>
  path.join(home,'codexmate','local-console','harness-switches.json');

/** Returns the disabled harness ids; a missing or broken file means "all on". */
export async function readDisabledHarnesses(file=harnessSwitchFile()){
  return parseDisabled(await fs.readFile(file,'utf8').catch(()=>''));
}
function parseDisabled(text){
  try{
    const value=JSON.parse(text);
    if(!value||typeof value!=='object'||!value.harnesses||typeof value.harnesses!=='object')return new Set();
    return new Set(Object.entries(value.harnesses).filter(([,enabled])=>enabled===false).map(([agent])=>agent));
  }catch{return new Set();}
}

/**
 * Synchronous reader with a short staleness window, for callers that answer a
 * request or a scheduler tick without awaiting. The gateway rewrites the file
 * on every switch change, so a one-second cache keeps a poll cheap.
 */
export function createHarnessSwitchReader({file=harnessSwitchFile(),ttlMs=1000,clock=()=>Date.now()}={}){
  let value=new Set(),readAt=0;
  return {
    disabled(){
      if(clock()-readAt>=ttlMs){
        try{value=parseDisabled(readFileSync(file,'utf8'));}catch{value=new Set();}
        readAt=clock();
      }
      return value;
    },
    /** Drop the cache so the next read observes a just-written switch. */
    invalidate(){readAt=0;},
  };
}

export function harnessIsEnabled(disabled,agent){
  return !disabled.has(agent);
}

/**
 * Quota source → harness. `ecnu` is a billing account, not an executor, so it
 * keeps reporting while any harness still routes through it; it only goes
 * quiet when the harnesses that can use it are all off.
 */
export const quotaSourceHarness={codex:'codex',agy:'antigravity',claude:'claude',zcode:'zcode',opencode:'opencode',grok:'grok',deepseek:'deepseek',hermes:'hermes',ecnu:null};

export function disabledQuotaSources(disabled){
  const sources=new Set();
  for(const [source,harness] of Object.entries(quotaSourceHarness)){
    if(harness&&disabled.has(harness))sources.add(source);
  }
  return sources;
}
