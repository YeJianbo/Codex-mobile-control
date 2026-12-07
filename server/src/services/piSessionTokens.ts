import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {appHome} from './paths.js';

export type PiSessionTokens={input:number;cached:number;output:number;reasoning:number;total:number;
  last:number|null;context:number|null;contextWindow:number|null;contextState?:'reported'|'awaiting_usage'};
type Usage={input:number;cacheRead:number;cacheWrite:number;output:number;reasoning:number;totalTokens:number};

const number=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const cache=new Map<string,{signature:string;tokens:PiSessionTokens|null}>();

function agentDir(){return process.env.PI_CODING_AGENT_DIR||path.join(os.homedir(),'.pi','agent');}
function sessionsRoot(){
  const dir=agentDir();
  try{
    const configured=JSON.parse(fs.readFileSync(path.join(dir,'settings.json'),'utf8')).sessionDir;
    if(typeof configured==='string'&&configured.trim())return path.resolve(dir,configured);
  }catch{}
  return path.join(dir,'sessions');
}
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
function usageOf(value:any):Usage|null{
  const input=number(value?.input),cacheRead=number(value?.cacheRead)??0,cacheWrite=number(value?.cacheWrite)??0,output=number(value?.output);
  if(input===null||output===null)return null;
  return {input,cacheRead,cacheWrite,output,reasoning:number(value?.reasoning)??0,
    totalTokens:number(value?.totalTokens)??input+cacheRead+cacheWrite+output};
}
/**
 * Pi appends every request's usage to one JSONL session file. The file is the
 * durable source of truth: the host's in-memory snapshot used to add the
 * growing session total again on every turn, which inflated a 38M-token
 * conversation to 91M. Deduplicate by entry id so a resumed or replayed log
 * cannot count a request twice.
 */
export function readPiSessionTokens(session:string,root=sessionsRoot()):PiSessionTokens|null{
  if(!/^[A-Za-z0-9_-]{1,100}$/.test(session))return null;
  const file=findSessionFile(root,session);
  if(!file)return null;
  let signature:string;
  try{const stat=fs.statSync(file,{bigint:true});signature=[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');}catch{return null;}
  const cached=cache.get(file);
  if(cached?.signature===signature)return cached.tokens;
  let text:string;
  try{text=fs.readFileSync(file,'utf8');}catch{return null;}
  const seen=new Set<string>();
  let input=0,cachedTokens=0,cacheWrite=0,output=0,reasoning=0,last:number|null=null,lastIndex=-1,compactionIndex=-1,index=0,found=false;
  for(const line of text.split('\n')){
    if(!line)continue;
    let entry:any;
    try{entry=JSON.parse(line);}catch{continue;}
    const order=index++;
    if(entry.type==='session'&&typeof entry.id==='string'&&entry.id!==session)continue;
    const summary=entry.type==='compaction'||entry.type==='branch_summary';
    if(summary)compactionIndex=order;
    if(!summary&&entry.type!=='message'&&entry.type!=='usage')continue;
    const usage=usageOf(entry.message?.usage??entry.usage);
    if(!usage)continue;
    const key=entry.id?String(entry.id):`line:${order}`;
    if(seen.has(key))continue;
    seen.add(key);found=true;
    input+=usage.input;cachedTokens+=usage.cacheRead;cacheWrite+=usage.cacheWrite;output+=usage.output;reasoning+=usage.reasoning;
    // Summary calls contribute to billed usage, not the resumed chat context.
    if(!summary&&order>lastIndex){lastIndex=order;last=usage.totalTokens;}
  }
  if(!found){
    cache.set(file,{signature,tokens:null});
    if(cache.size>32)cache.delete(cache.keys().next().value!);
    return null;
  }
  const prompt=input+cachedTokens+cacheWrite;
  const pending=compactionIndex>lastIndex,context=pending?null:last;
  const tokens:PiSessionTokens={input:prompt,cached:cachedTokens,output,reasoning,total:prompt+output,last,
    context,contextWindow:null,...(pending?{contextState:'awaiting_usage' as const}:{})};
  cache.set(file,{signature,tokens});
  if(cache.size>32)cache.delete(cache.keys().next().value!);
  return tokens;
}

export function readPiThreadTokens(threadId:string):PiSessionTokens|null{
  if(!/^pi-[a-zA-Z0-9-]{1,100}$/.test(threadId))return null;
  let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(path.join(appHome(),'state.sqlite'),{readOnly:true});
    db.exec('PRAGMA busy_timeout=500');
    const row=db.prepare('SELECT payload FROM agent_sessions WHERE id=?').get(threadId) as {payload:string}|undefined;
    const meta=row?JSON.parse(row.payload):null;
    const session=typeof meta?.session==='string'?meta.session:threadId.replace(/^pi-/,'');
    return readPiSessionTokens(session);
  }catch{return null;}
  finally{db?.close();}
}
