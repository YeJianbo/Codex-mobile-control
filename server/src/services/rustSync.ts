import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {rustCount} from './rustTransport.js';

function resolveBinary(name:'cmc-read'|'cmc-write'):string{
  const names=name==='cmc-write'?['cmc-write-v2','cmc-write']:[name];
  const here=path.dirname(fileURLToPath(import.meta.url));
  for(const item of names){
    const base=process.platform==='win32'?item+'.exe':item;
    for(const file of [path.join(here,base),path.resolve(here,'../../dist/services',base)]){
      if(existsSync(file))return file;
    }
  }
  throw Error(`缺少 Rust 辅助程序 ${name}`);
}

function runSync(name:'cmc-read'|'cmc-write',op:string,args:string[],input:string,timeout:number,maxBuffer:number){
  let exe:string;
  try{exe=resolveBinary(name);}
  catch(error){rustCount(op,'unavailable');throw error;}
  rustCount(op,'one_shot');
  rustCount(op,'sent');
  return spawnSync(exe,args,{input,encoding:'utf8',windowsHide:true,timeout,maxBuffer});
}

function countSyncFailure(op:string,error:unknown){
  const code=(error as NodeJS.ErrnoException|undefined)?.code;
  const message=error instanceof Error?error.message:'';
  rustCount(op,code==='ETIMEDOUT'?'timeout':code==='ENOENT'?'unavailable':
    message==='sqlite_busy'||message==='event_busy'||message==='checkpoint_busy'?'busy':'failed');
}

/** Synchronous one-shot call into cmc-read for legacy sync callers. */
export function rustReadSync<T=any>(op:string,input:Record<string,unknown>,timeoutMs=10_000):T{
  if(op==='task_grants_read'&&typeof input.action==='string'&&/^[a-zA-Z]{1,48}$/.test(input.action))
    rustCount(op,`one_shot_${input.action}`);
  const res=runSync('cmc-read',op,[],JSON.stringify({id:1,op,input})+'\n',timeoutMs,8*1024*1024);
  try{
    if(res.error||res.status!==0||!res.stdout)throw res.error??Error(`${op} 执行失败`);
    const line=res.stdout.split(/\r?\n/).find(Boolean);
    if(!line)throw Error(`${op} 返回为空`);
    const parsed=JSON.parse(line) as {value?:T;error?:string};
    if(parsed.error)throw Error(parsed.error);
    rustCount(op,'success');
    return parsed.value as T;
  }catch(error){countSyncFailure(op,error);throw error;}
}

const writeOperations=new Map([
  ['--channels','channels_store_write'],['--handoff-continue','handoff_continue_write'],
  ['--peer-proofs','peer_proof_write'],['--sidebar','sidebar_write'],['--zcode-sync','zcode_sqlite_write']
]);

/** Synchronous one-shot call into cmc-write specialized stdin channels. */
export function rustWriteSync(args:string[],payload:Record<string,unknown>,timeoutMs=10_000):string{
  const op=writeOperations.get(args.at(-1)??'')??'sync_write';
  const res=runSync('cmc-write',op,args,JSON.stringify(payload)+'\n',timeoutMs,2*1024*1024);
  if(res.error||res.status!==0){
    const error=res.error??Error('cmc-write 执行失败');
    countSyncFailure(op,error);
    throw error;
  }
  const output=res.stdout.trim();
  try{
    const reply=JSON.parse(output);
    const reason=reply?.reason??reply?.error??reply?.value?.reason??reply?.value?.error;
    const busy=reason==='sqlite_busy'||reason==='event_busy'||reason==='checkpoint_busy';
    const failed=reply?.ok===false||reply?.value?.ok===false||reply?.status==='failed'||
      reply?.value?.status==='failed'||Boolean(reason)||(op==='zcode_sqlite_write'&&reply===false);
    rustCount(op,busy?'busy':failed?'failed':'success');
  }catch{rustCount(op,'invalid');}
  return output;
}
