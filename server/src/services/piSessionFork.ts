import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {piRpcModule} from './piRpc.js';
import {rustRead} from './rustRead.js';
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

/** The last complete Pi `message` record in the file tail, as Rust extracted it. */
interface PiTerminalCandidate{
  timestamp?:unknown;
  role?:unknown;
  stopReason?:unknown;
  text:string;
  errorMessage?:string;
}

function validSessionId(sessionId:string){
  return /^[A-Za-z0-9._-]+$/.test(sessionId);
}

/** Locate fields for Rust: sessions root and encoded cwd directory stay in TS. */
function piLocateArgs(sessionId:string,cwd?:string){
  const sessionsRoot=piSessionsRoot();
  return {sessionId,sessionsRoot,cwdDir:cwd?path.join(sessionsRoot,encodeCwd(cwd)):null};
}

/**
 * Locate a native session file by id. Searching every project directory is
 * deliberate: Pi keys files by cwd, and a thread may reopen after its path
 * changed. A null reply is a definitive miss; a failed reader throws.
 */
export async function findPiSessionFile(sessionId:string,cwd?:string):Promise<string|undefined>{
  if(!validSessionId(sessionId))return undefined;
  const found=await rustRead<string|null>('pi_session_read',{kind:'find',...piLocateArgs(sessionId,cwd)});
  if(found===null)return undefined;
  if(typeof found!=='string'||!found)throw Error('Pi 会话文件读取失败');
  return found;
}

export async function readPiTerminalEvents(sessionId:string,cwd:string|undefined,start:Extract<GatewayEvent,{type:'turn.started'}>,ended:{status:string;updatedAt:string}):Promise<GatewayEvent[]>{
  if(!start.turnId||!start.createdAt)return [];
  const cutoff=Date.parse(start.createdAt),settledAt=Date.parse(ended.updatedAt);
  if(!['completed','interrupted','error'].includes(ended.status)||!(settledAt>=cutoff))return [];
  if(!validSessionId(sessionId))return [];
  // One request: Rust locates the file and returns its last complete
  // message record from the last 256 KiB. Window/role/status/`Date.parse`
  // checks stay here, applied to that message alone.
  const candidate=await rustRead<PiTerminalCandidate|null>('pi_session_read',{kind:'terminal_tail',...piLocateArgs(sessionId,cwd)});
  if(candidate===undefined)throw Error('Pi 会话终态读取失败');
  if(!candidate)return [];
  if(typeof candidate.text!=='string')throw Error('Pi 会话终态读取失败');
  const at=Date.parse(candidate.timestamp as string);
  if(!(at>=cutoff&&Math.abs(settledAt-at)<=30000)||candidate.role!=='assistant')return [];
  const status=({stop:'completed',length:'completed',aborted:'interrupted',error:'error'} as Record<string,string>)[candidate.stopReason as string];
  if(status!==ended.status)return [];
  const {threadId,turnId}=start;
  const stamp={threadId,turnId,createdAt:candidate.timestamp as string};
  const key=`pi-recovered:${threadId}:${turnId}`;
  const text=candidate.text;
  const error=typeof candidate.errorMessage==='string'?candidate.errorMessage.trim():undefined;
  return [
    ...(status==='completed'&&text?[{...stamp,eventId:`${key}:final`,type:'message.delta' as const,itemId:`${turnId}:pi-recovered-final`,text,textComplete:true,phase:'final_answer' as const}]:[]),
    ...(status==='error'&&error?[{...stamp,eventId:`${key}:error`,type:'error' as const,message:error}]:[]),
    {...stamp,eventId:`${key}:end`,type:'turn.completed',status,...(error?{text:error}:{})},
  ];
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
  // Rust returns only the header id, parsed from the first non-blank line.
  const headerId=await rustRead<string|null>('pi_session_read',{kind:'header',file:created});
  if(headerId===undefined)throw Error('Pi 分支会话 header 读取失败');
  const newId=typeof headerId==='string'?headerId:'';
  if(!newId)throw Error('Pi 分支会话缺少会话标识');
  return {sessionId:newId,file:created};
}

/**
 * Entries a client may branch from: user messages and assistant replies in
 * append order. State-only entries (labels, usage, model switches) are not
 * conversation positions a person can pick.
 */
export async function piSessionEntries(sessionId:string,cwd?:string){
  if(!validSessionId(sessionId))return [];
  // One request: Rust locates the session file, then streams its entries.
  const rows=await rustRead<{id?:unknown;type:string;role?:string;text?:string;timestamp?:string;parentId?:string|null}[]>('pi_branch_entries',piLocateArgs(sessionId,cwd));
  if(!Array.isArray(rows))throw Error('Pi 会话分支记录读取失败');
  // Keep the original JS ID coercion and UTF-16 cut without copying the whole list.
  // Rust includes a complete character if it straddles the 2000-unit boundary.
  for(const entry of rows){
    entry.id=String(entry.id);
    if(entry.text && entry.text.length>2000)entry.text=entry.text.slice(0,2000);
  }
  return rows as (typeof rows[number] & {id:string})[];
}
