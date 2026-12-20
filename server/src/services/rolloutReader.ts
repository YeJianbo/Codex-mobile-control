// Shared reading semantics with the running 25819 local console.
import fs from 'node:fs';
import {rustRead} from './rustRead.js';

export const canonicalRollout=(file:string)=>file.endsWith('.jsonl.zst')?file.slice(0,-4):file;
export async function resolveRollout(file:string){
  const plain=canonicalRollout(file);
  for(const candidate of [plain,...(plain.endsWith('.jsonl')?[plain+'.zst']:[])]){
    try{
      // promises.realpath uses native resolution for extended Windows paths.
      const stat=await fs.promises.stat(candidate);
      if(stat.isFile())return {file:await fs.promises.realpath(candidate),mtime:stat.mtimeMs};
    }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  }
  throw Object.assign(new Error('会话日志不存在'),{code:'ENOENT'});
}

type Events={rows:{line:number;text:string}[];startLine:number;totalLines:number;truncated:boolean};
const eventTails=new Map<string,{size:number;mtime:number;events:Events}>();
const eventPending=new Map<string,Promise<Events>>();
const MAX_FILES=8;
// Archive event probes stream only candidate rows, so normal opens never move
// the 4 MiB tail buffer through the worker pipe. Cache and in-flight work are
// keyed by the same file version and bounded.
export async function compressedRolloutEvents(file:string):Promise<Events>{
 const stat=await fs.promises.stat(file),cached=eventTails.get(file);
 if(cached?.size===stat.size&&cached.mtime===stat.mtimeMs){eventTails.delete(file);eventTails.set(file,cached);return cached.events;}
 const pendingKey=file+'\0'+stat.size+'\0'+stat.mtimeMs;
 const existing=eventPending.get(pendingKey);if(existing)return existing;
 const work=(async()=>{
  const rows:{line:number;text:string}[]=[];
  let valid=true,lastLine=0;
  const result=await rustRead<{startLine:number;totalLines:number;truncated:boolean}|null>('history',{kind:'archive_events',file},chunk=>{
   if(!Array.isArray(chunk)){valid=false;return;}
   for(const item of chunk){
    const row=item as {line?:unknown;text?:unknown}|null;
    if(!row||typeof row.line!=='number'||!Number.isInteger(row.line)||row.line<=lastLine||typeof row.text!=='string'){valid=false;continue;}
    lastLine=row.line;rows.push({line:row.line,text:row.text});
   }
  });
  if(!valid||!result||typeof result.startLine!=='number'||typeof result.totalLines!=='number'||typeof result.truncated!=='boolean')throw Error('压缩历史不完整或读取失败');
  if(rows.some(row=>row.line<=result.startLine||row.line>result.totalLines))throw Error('压缩历史不完整或读取失败');
  const events:Events={rows,startLine:result.startLine,totalLines:result.totalLines,truncated:result.truncated};
  eventTails.delete(file);eventTails.set(file,{size:stat.size,mtime:stat.mtimeMs,events});
  while(eventTails.size>MAX_FILES)eventTails.delete(eventTails.keys().next().value!);
  return events;
 })();
 eventPending.set(pendingKey,work);
 try{return await work;}finally{if(eventPending.get(pendingKey)===work)eventPending.delete(pendingKey);}
}
