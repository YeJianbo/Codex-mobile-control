import fs from 'node:fs';
import path from 'node:path';
import {zcodeHome} from './zcodeAccount.js';
import {rustRead} from './rustRead.js';

const metric=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
type ZcodeTokens=Record<'input'|'cached'|'output'|'reasoning'|'total'|'last'|'context'|'contextWindow',number|null>;
export type ZcodeDiskTokens=ZcodeTokens&{contextState:string};
const modelWindows=new Map<string,number>();
export function registerZcodeModelWindows(models:any[]){
  for(const model of models){const window=metric(model.contextWindow);if(window&&model.ref)modelWindows.set(JSON.stringify([model.ref.providerId,model.ref.modelId]),window);}
}
function mergeZcodeSessionTokens(usage:any,previous:Record<string,number|null>,disk:ZcodeDiskTokens|null):ZcodeTokens{
  if(disk)return {...disk,context:metric(usage.context_used)??disk.context,
    contextWindow:metric(usage.context_window)??disk.contextWindow};
  const total=metric(usage.total_tokens);
  return {input:metric(usage.input_tokens),cached:metric(usage.cache_read_input_tokens),output:metric(usage.output_tokens),reasoning:metric(usage.thinking_tokens),total,
    last:previous.last??null,
    context:metric(usage.context_used)??previous.context??null,contextWindow:metric(usage.context_window)??previous.contextWindow??null};
}
export function zcodeSessionTokens(usage:any,previous:Record<string,number|null>={}):ZcodeTokens{
  return mergeZcodeSessionTokens(usage,previous,null);
}
export async function zcodeSessionTokensAsync(usage:any,previous:Record<string,number|null>={},sessionId?:string):Promise<ZcodeTokens>{
  const previousTokens={...previous};
  const disk=sessionId?await readZcodeSessionTokensAsync(sessionId,previousTokens):null;
  return mergeZcodeSessionTokens(usage,previousTokens,disk);
}
type UsageCounts=Record<'input_tokens'|'output_tokens'|'thinking_tokens'|'cache_read_input_tokens',number|null>;
type LastMetered={input_tokens:number;output_tokens:number|null;provider_id:string|null;model_id:string|null};
function usageSnapshot(row:ZcodeUsageReading):ZcodeDiskTokens{
  const {latest,pending}=row;
  const last=latest?latest.input_tokens+(latest.output_tokens??0):null;
  const context=!pending&&latest&&metric(latest.input_tokens)!==null&&metric(latest.output_tokens)!==null?last:null;
  return {...zcodeSessionTokens({...row,total_tokens:(row.input_tokens??0)+(row.output_tokens??0)}),last,context,
    contextWindow:latest?modelWindows.get(JSON.stringify([latest.provider_id,latest.model_id]))??null:null,
    contextState:pending?'awaiting_usage':context===null?'unavailable':'estimated'};
}
const zcodeUsageFile=()=>path.join(process.env.ZCODE_STORAGE_DIR||path.join(zcodeHome(),'cli'),'db','db.sqlite');
type ZcodeUsageReading=UsageCounts&{latest:LastMetered|null;pending:boolean};
async function readNativeZcodeTokenBatch(file:string,ids:string[]):Promise<Record<string,ZcodeDiskTokens|null>|undefined>{
  const rows=await rustRead<(ZcodeUsageReading|null)[]>('zcode_tokens',{file,ids});
  if(!Array.isArray(rows)||rows.length!==ids.length)return;
  return Object.fromEntries(ids.map((id,index):[string,ZcodeDiskTokens|null]=>{const row=rows[index];return [id,row?usageSnapshot(row):null];}));
}
export async function nativeZcodeTokenBatch(ids:string[]){
  const file=zcodeUsageFile();
  if(!ids.length&&!fs.existsSync(file))return;
  return await readNativeZcodeTokenBatch(file,ids);
}
type ZcodeUsageBatch={ids:string[];read:Promise<Record<string,ZcodeDiskTokens|null>|null>};
const pendingZcodeUsageBatches=new Map<string,ZcodeUsageBatch>();
export async function readZcodeSessionTokensAsync(sessionId:string,previous:Record<string,number|null>={}):Promise<ZcodeDiskTokens|null>{
  if(!sessionId)return null;
  const file=zcodeUsageFile();
  let batch=pendingZcodeUsageBatches.get(file);
  if(!batch){
    const ids:string[]=[];
    const read=new Promise<void>(resolve=>setImmediate(resolve)).then(async()=>{
      if(pendingZcodeUsageBatches.get(file)?.ids===ids)pendingZcodeUsageBatches.delete(file);
      await fs.promises.access(file);
      return (await readNativeZcodeTokenBatch(file,ids))??null;
    }).catch(():null=>null);
    batch={ids,read};
    pendingZcodeUsageBatches.set(file,batch);
  }
  if(!batch.ids.includes(sessionId))batch.ids.push(sessionId);
  if(batch.ids.length===32)pendingZcodeUsageBatches.delete(file);
  const contextWindow=previous.contextWindow;
  const disk=(await batch.read)?.[sessionId];
  return disk?{...disk,contextWindow:disk.contextWindow??contextWindow??null}:null;
}
