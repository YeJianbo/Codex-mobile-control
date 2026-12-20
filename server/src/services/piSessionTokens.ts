import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {appHome,codexHome} from './paths.js';
import {rustRead} from './rustRead.js';

export type PiSessionTokens={input:number;cached:number;output:number;reasoning:number;total:number;
  last:number|null;context:number|null;contextWindow:number|null;contextState?:'reported'|'awaiting_usage'};

function agentDir(){return process.env.PI_CODING_AGENT_DIR||path.join(os.homedir(),'.pi','agent');}
function sessionsRoot(){
  const dir=agentDir();
  try{
    const configured=JSON.parse(fs.readFileSync(path.join(dir,'settings.json'),'utf8')).sessionDir;
    if(typeof configured==='string'&&configured.trim())return path.resolve(dir,configured);
  }catch{}
  return path.join(dir,'sessions');
}
const files=new Map<string,string>();
function findSessionFile(root:string,session:string,depth=0):string|null{
  if(depth>8||!fs.existsSync(root))return null;
  let entries:fs.Dirent[];
  try{entries=fs.readdirSync(root,{withFileTypes:true});}catch{return null;}
  for(const entry of entries){
    const target=path.join(root,entry.name);
    if(entry.isDirectory()){const found=findSessionFile(target,session,depth+1);if(found)return found;}
    else if(entry.isFile()&&entry.name.endsWith('_'+session+'.jsonl'))return target;
  }
  return null;
}
/**
 * Pi appends every request's usage to one JSONL session file. The file is the
 * durable source of truth: the host's in-memory snapshot used to add the
 * growing session total again on every turn, which inflated a 38M-token
 * conversation to 91M. The native reader deduplicates by entry id so a
 * resumed or replayed log cannot count a request twice.
 */
function fileSignature(file:string){
  try{
    const stat=fs.statSync(file,{bigint:true});
    return [stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
  }catch{return null;}
}
function locate(session:string,root:string){
  if(!/^[A-Za-z0-9_-]{1,100}$/.test(session))return null;
  const key=root+'\0'+session;
  let file=files.get(key);
  if(!file||!fs.existsSync(file)){
    file=findSessionFile(root,session)??undefined;
    if(!file)return null;
    files.set(key,file);
    if(files.size>64)files.delete(files.keys().next().value!);
  }
  const signature=fileSignature(file);
  if(!signature)return null;
  return {file,signature};
}
async function readPiFileTokens(file:string):Promise<PiSessionTokens|null>{
  const tokens=await rustRead<PiSessionTokens|null>('pi_tokens',{file}).catch(()=>null);
  return tokens??null;
}
export async function readPiSessionTokens(session:string,root=sessionsRoot()):Promise<PiSessionTokens|null>{
  const current=locate(session,root);
  return current?await readPiFileTokens(current.file):null;
}

// Resolve both roots per call. Parallel usage and retention reads can share
// one native scan, but never reuse a settled value after an append or rebind.
const threadReads=new Map<string,Promise<PiSessionTokens|null>>();
export async function readPiThreadTokens(threadId:string):Promise<PiSessionTokens|null>{
  if(!/^pi-[a-zA-Z0-9-]{1,100}$/.test(threadId))return null;
  const input={threadId,state:path.join(appHome(),'state.sqlite'),agentDir:agentDir()};
  const key=JSON.stringify(input);
  const pending=threadReads.get(key);
  if(pending)return pending;
  const read=rustRead<PiSessionTokens|null>('pi_tokens',input).then(tokens=>tokens??null,()=>null);
  threadReads.set(key,read);
  try{return await read;}finally{threadReads.delete(key);}
}

// The caller has retired a CMC-owned child. Never remove shared, imported,
// recently modified or incompletely indexed transcripts.
function verifiableTranscript(file:string,realRoot:string,session:string,cutoff:number,signature:string){
  if(fileSignature(file)!==signature)return false;
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.nlink!==1||st.mtimeMs>=cutoff||
    !fs.realpathSync(file).startsWith(realRoot+path.sep))return false;
  const first=Buffer.alloc(8192),fd=fs.openSync(file,'r');
  try{
    const n=fs.readSync(fd,first);
    const header=JSON.parse(first.subarray(0,n).toString('utf8').split('\n',1)[0]);
    if(header.type!=='session'||header.id!==session)return false;
  }finally{fs.closeSync(fd);}
  return true;
}
export async function prunePiTranscript(session:string,cutoff:number,total:number){
  if(!/^[a-f0-9-]{36}$/i.test(session)||total<=0)return;
  const root=sessionsRoot(),current=locate(session,root);
  if(!current)return;
  const {file,signature}=current,realRoot=fs.realpathSync(root);
  if(!verifiableTranscript(file,realRoot,session,cutoff,signature))return;
  const tokens=await readPiFileTokens(file);
  if(!tokens||tokens.total!==total)return;
  // The settings may have moved sessions to another root while the recount was in flight.
  const currentRoot=sessionsRoot();
  if(path.resolve(currentRoot)!==path.resolve(root)||fs.realpathSync(currentRoot)!==realRoot)return;
  if(!verifiableTranscript(file,realRoot,session,cutoff,signature))return;
  const usage=new DatabaseSync(path.join(codexHome(),'codexmate','local-console','analytics','external-history.sqlite'),{readOnly:true});
  try{
    const saved=usage.prepare(`SELECT SUM(json_extract(data,'$.input')+json_extract(data,'$.output')) total
      FROM usage WHERE source='pi' AND json_extract(data,'$.sessionId')=?`).get(session);
    if(saved?.total!==total)return;
  }finally{usage.close();}
  if(fileSignature(file)===signature)fs.unlinkSync(file);
}
