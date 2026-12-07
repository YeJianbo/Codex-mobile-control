import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {piRpcModule} from './piRpc.js';
import type {GatewayEvent} from '../types.js';

// Pi branches come from Pi's own session store, never from Codex.
//
// A Pi session file is an append-only JSONL tree: every entry names its
// parentId, and a "leaf" is the current tip. `SessionManager.createBranchedSession`
// writes a new file containing exactly the root→leaf path, which is the native
// definition of a fork. Rewriting or copying the file by hand would produce a
// session Pi refuses to open, so this module only ever calls that API.

export interface PiBranchResult{sessionId:string;file:string}

function piSessionsRoot(){
  return path.join(process.env.PI_CODING_AGENT_DIR||path.join(os.homedir(),'.pi','agent'),'sessions');
}

/**
 * Pi encodes a cwd into its session directory name: strip a leading separator,
 * then every `/`, `\` and `:` becomes `-`. This mirrors Pi's own
 * getDefaultSessionDirPath so a lookup lands on the directory Pi actually uses.
 */
function encodeCwd(cwd:string){
  return `--${path.resolve(cwd).replace(/^[/\\]/,'').replace(/[/\\:]/g,'-')}--`;
}

async function listSessionFiles(directory:string){
  try{return (await fs.readdir(directory)).filter(name=>name.endsWith('.jsonl')).map(name=>path.join(directory,name));}
  catch{return [];}
}

/**
 * Locate a native session file by its id.
 *
 * Searching every project directory is deliberate: a thread may have been
 * started in one workspace and reopened after the project path changed, and Pi
 * itself keys files by cwd.
 */
export async function findPiSessionFile(sessionId:string,cwd?:string):Promise<string|undefined>{
  if(!/^[A-Za-z0-9._-]+$/.test(sessionId))return undefined;
  const roots=cwd?[path.join(piSessionsRoot(),encodeCwd(cwd)),piSessionsRoot()]:[piSessionsRoot()];
  for(const root of roots){
    const direct=await listSessionFiles(root);
    const hit=direct.find(file=>path.basename(file).endsWith(`_${sessionId}.jsonl`));
    if(hit)return hit;
    if(root===piSessionsRoot()){
      for(const name of await fs.readdir(root).catch(()=>[] as string[])){
        const nested=path.join(root,name);
        const stat=await fs.stat(nested).catch(()=>undefined);
        if(!stat?.isDirectory())continue;
        const found=(await listSessionFiles(nested)).find(file=>path.basename(file).endsWith(`_${sessionId}.jsonl`));
        if(found)return found;
      }
    }
  }
  return undefined;
}

export async function readPiTerminalEvents(sessionId:string,cwd:string|undefined,start:Extract<GatewayEvent,{type:'turn.started'}>,ended:{status:string;updatedAt:string}):Promise<GatewayEvent[]>{
  if(!start.turnId||!start.createdAt)return [];
  const cutoff=Date.parse(start.createdAt),settledAt=Date.parse(ended.updatedAt);
  if(!['completed','interrupted','error'].includes(ended.status)||!(settledAt>=cutoff))return [];
  const file=await findPiSessionFile(sessionId,cwd);
  if(!file)return [];
  const handle=await fs.open(file,'r').catch(()=>undefined);
  if(!handle)return [];
  try{
    const {size}=await handle.stat();
    const offset=Math.max(0,size-256*1024),buffer=Buffer.alloc(size-offset);
    const {bytesRead}=await handle.read(buffer,0,buffer.length,offset);
    const lines=buffer.subarray(0,bytesRead).toString('utf8').split('\n');
    if(offset)lines.shift();
    // Only complete JSONL records can prove that the native turn ended.
    lines.pop();
    for(let index=lines.length-1;index>=0;index--){
      let entry:any;
      try{entry=JSON.parse(lines[index]!);}catch{continue;}
      if(entry.type!=='message')continue;
      const at=Date.parse(entry.timestamp);
      const message=entry.message;
      if(!(at>=cutoff&&Math.abs(settledAt-at)<=30000)||message?.role!=='assistant')return [];
      const status=({stop:'completed',length:'completed',aborted:'interrupted',error:'error'} as Record<string,string>)[message.stopReason];
      if(status!==ended.status)return [];
      const {threadId,turnId}=start;
      const stamp={threadId,turnId,createdAt:entry.timestamp};
      const key=`pi-recovered:${threadId}:${turnId}`;
      const text=Array.isArray(message.content)?message.content.filter((block:any)=>block?.type==='text'&&typeof block.text==='string').map((block:any)=>block.text).join('\n'):'';
      const error=typeof message.errorMessage==='string'?message.errorMessage.trim():undefined;
      return [
        ...(status==='completed'&&text?[{...stamp,eventId:`${key}:final`,type:'message.delta' as const,itemId:`${turnId}:pi-recovered-final`,text,textComplete:true,phase:'final_answer' as const}]:[]),
        ...(status==='error'&&error?[{...stamp,eventId:`${key}:error`,type:'error' as const,message:error}]:[]),
        {...stamp,eventId:`${key}:end`,type:'turn.completed',status,...(error?{text:error}:{})},
      ];
    }
    return [];
  }finally{await handle.close();}
}

async function loadSessionManager(){
  const {module,root}=await piRpcModule();
  const imported:any=await import(pathToFileURL(path.join(root,'dist','index.js')).href).catch(()=>module);
  const manager=imported.SessionManager;
  if(typeof manager?.open!=='function')throw Error('当前 Pi 版本没有原生会话分支接口，无法创建分支');
  return manager;
}

/**
 * Create a native Pi branch from `entryId` (or the current leaf).
 *
 * `entryId` is a Pi session entry id, exactly what `get_entries`/`get_tree`
 * report — not a gateway turn id. Passing one that the session does not contain
 * throws from Pi, which is the honest answer.
 */
export async function forkPiSession(sessionId:string,entryId?:string,cwd?:string):Promise<PiBranchResult>{
  const file=await findPiSessionFile(sessionId,cwd);
  if(!file)throw Error('找不到 Pi 原生会话文件，无法创建分支');
  const SessionManager=await loadSessionManager();
  const manager=SessionManager.open(file,undefined,cwd||undefined);
  const leaf=entryId||manager.getLeafId();
  if(!leaf)throw Error('这个 Pi 会话还没有可分支的消息');
  // Pi validates the id and throws "Entry ... not found" when it is unknown.
  const created=manager.createBranchedSession(leaf);
  if(typeof created!=='string'||!created)throw Error('Pi 没有返回分支会话文件');
  const header=JSON.parse((await fs.readFile(created,'utf8')).split('\n').find(line=>line.trim())||'{}');
  const newId=typeof header?.id==='string'?header.id:'';
  if(!newId)throw Error('Pi 分支会话缺少会话标识');
  return {sessionId:newId,file:created};
}

/**
 * Entries a client may branch from: user messages and assistant replies in
 * append order. State-only entries (labels, usage, model switches) are not
 * conversation positions a person can pick.
 */
export async function piSessionEntries(sessionId:string,cwd?:string){
  const file=await findPiSessionFile(sessionId,cwd);
  if(!file)return [];
  const lines=(await fs.readFile(file,'utf8')).split('\n').filter(line=>line.trim());
  const entries:{id:string;type:string;role?:string;text?:string;timestamp?:string;parentId?:string|null}[]=[];
  for(const line of lines){
    let entry:any;
    try{entry=JSON.parse(line);}catch{continue;}
    if(entry?.type!=='message')continue;
    // Only conversation positions a person can pick; toolResult entries are
    // neither user nor assistant turns.
    const entryRole=typeof entry.message?.role==='string'?entry.message.role:undefined;
    if(entryRole!=='user'&&entryRole!=='assistant')continue;
    const role=typeof entry.message?.role==='string'?entry.message.role:undefined;
    const content=Array.isArray(entry.message?.content)?entry.message.content:[];
    const text=content.map((part:any)=>typeof part?.text==='string'?part.text:'').filter(Boolean).join('\n');
    entries.push({id:String(entry.id),type:'message',...(role?{role}:{}),...(text?{text:text.slice(0,2000)}:{}),
      ...(typeof entry.timestamp==='string'?{timestamp:entry.timestamp}:{}),parentId:entry.parentId??null});
  }
  return entries;
}
