import path from 'node:path';
import {appHome} from './paths.js';
import {isMainThread} from 'node:worker_threads';
import {metadataWorkerCall} from './historyWorkers.js';
import {rustRead} from './rustRead.js';

export type TokenSnapshot={info:Record<string,any>;updatedAt:string;contextPending?:boolean;observedAt?:string;compactionStartedAt?:string};
const cache=new Map<string,{size:number;mtime:number;value:TokenSnapshot|null}>();
// Detailed history is cached separately. These small counters must fit an
// entire active family or sequential polling evicts every child's snapshot.
const tokenSnapshotLimit=512;
type ArchiveMetadata={completion:string|null;usage:TokenSnapshot|null};
type ArchiveProbe={file:string;identity?:string};
const archiveQueue:(ArchiveProbe&{resolve:(row:ArchiveMetadata|undefined)=>void})[]=[];

// The metadata worker still batches misses; the in-memory LRU and the
// state.sqlite codex_archive_metadata table are owned by Rust archive_cache.
async function archiveBatch(probes:ArchiveProbe[]){
 const result:(ArchiveMetadata|undefined)[]=new Array(probes.length);
 if(!probes.length)return result;
 const rows=await rustRead<(ArchiveMetadata|null)[]>('archive_cache',{
  database:path.join(appHome(),'state.sqlite'),
  files:probes.map(({file,identity})=>identity===undefined?{file}:{file,identity}),
 }).catch(()=>undefined);
 if(!Array.isArray(rows))return result;
 for(let i=0;i<probes.length;i++){const row=rows[i];if(row)result[i]=row;}
 return result;
}

// Completion and quota requests share the metadata worker. Combine the
// current turn's misses; a damaged frame leaves only that file without a result.
let archiveFlushPending=false;
async function flushArchives(){
 // The reader consumes one request at a time. Accumulate files while the
 // previous request runs so late stat results share its next four decoders.
 while(archiveQueue.length){
  const group=archiveQueue.splice(0,64);
  const rows=await archiveBatch(group).catch(()=>undefined);
  group.forEach(({resolve},index)=>resolve(rows?.[index]??undefined));
 }
 archiveFlushPending=false;
}
export function readArchiveMetadata(file:string,identity?:string){
 return new Promise<ArchiveMetadata|undefined>(resolve=>{
  if(!archiveFlushPending){archiveFlushPending=true;setImmediate(flushArchives);}
  archiveQueue.push({file,identity,resolve});
 });
}

function cachedSnapshot(file:string,size:number,mtime:number){
 const saved=cache.get(file);
 if(saved?.size!==size||saved.mtime!==mtime)return undefined;
 cache.delete(file);cache.set(file,saved);
 return saved;
}
function retainSnapshot(file:string,size:number,mtime:number,value:TokenSnapshot|null){
 cache.delete(file);cache.set(file,{size,mtime,value});
 if(cache.size>tokenSnapshotLimit)cache.delete(cache.keys().next().value!);
 return value;
}
type UsageFile=ArchiveProbe&{size:number;mtimeMs:number};

async function usageFiles(files:string[]){
 const rows=await rustRead<(UsageFile|null)[]>('usage_files',{files});
 if(!Array.isArray(rows)||rows.length!==files.length)throw Error('会话用量文件索引暂不可用');
 return rows;
}

export async function readTokenSnapshot(file:string):Promise<TokenSnapshot|null>{
 if(isMainThread)return metadataWorkerCall('readTokenSnapshot',[file]);
 const [entry]=await usageFiles([file]);
 if(!entry)throw Object.assign(Error('会话日志不存在'),{code:'ENOENT'});
 if(entry.file.endsWith('.jsonl.zst')){
  const archive=await readArchiveMetadata(entry.file,entry.identity);
  if(!archive)throw Error('压缩历史不完整或读取失败');
  return archive.usage;
 }
 const previous=cachedSnapshot(entry.file,entry.size,entry.mtimeMs);
 if(previous)return previous.value;
 const value=await rustRead<TokenSnapshot|null>('usage',{file:entry.file});
 if(value===undefined)throw Error('会话用量读取失败');
 return retainSnapshot(entry.file,entry.size,entry.mtimeMs,value);
}

// Native results are aligned with the requested paths, including missing files.
// A transport failure must not trigger a second scan of every file in a family.
export async function readTokenSnapshots(files:string[]):Promise<Map<string,TokenSnapshot|null>>{
 const result=new Map<string,TokenSnapshot|null>();
 const unique=[...new Set(files)];
 if(!unique.length)return result;
 if(isMainThread)return metadataWorkerCall('readTokenSnapshots',[unique]);
 for(let i=0;i<unique.length;i+=64){
  const group=unique.slice(i,i+64);
  const entries=await usageFiles(group);
  const pending:{key:string;entry:UsageFile}[]=[];
  const archives:Promise<void>[]=[];
  entries.forEach((entry,index)=>{
   const key=group[index];
   if(!entry){result.set(key,null);return;}
   if(entry.file.endsWith('.jsonl.zst')){
    archives.push(readArchiveMetadata(entry.file,entry.identity).then(row=>{result.set(key,row?.usage??null);}));
    return;
   }
   const previous=cachedSnapshot(entry.file,entry.size,entry.mtimeMs);
   if(previous)result.set(key,previous.value);
   else pending.push({key,entry});
  });
  await Promise.all(archives);
  if(!pending.length)continue;
  const rows=await rustRead<(TokenSnapshot|null)[]>('usage',{files:pending.map(({entry})=>entry.file)});
  if(!Array.isArray(rows)||rows.length!==pending.length)throw Error('会话用量批量读取失败');
  pending.forEach(({key,entry},index)=>{
   result.set(key,retainSnapshot(entry.file,entry.size,entry.mtimeMs,rows[index]));
  });
 }
 return result;
}

export function notificationTokenInfo(usage:any):Record<string,unknown>|null{
 if(!usage||!usage.last&&!usage.total)return null;
 const counts=(value:any)=>({input_tokens:value?.inputTokens,cached_input_tokens:value?.cachedInputTokens,output_tokens:value?.outputTokens,reasoning_output_tokens:value?.reasoningOutputTokens,total_tokens:value?.totalTokens});
 return {total_token_usage:counts(usage.total),last_token_usage:counts(usage.last),model_context_window:usage.modelContextWindow};
}
