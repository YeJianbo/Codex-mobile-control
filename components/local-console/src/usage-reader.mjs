import fs from 'node:fs';
import path from 'node:path';
import {localDate} from './usage-dates.mjs';

// A standalone console can still use the native JS readers without a gateway.
const installed=new URL('../gateway/dist/services/rustRead.js',import.meta.url);
const reader=fs.existsSync(installed)?installed:new URL('../../../server/dist/services/rustRead.js',import.meta.url);
const available=fs.existsSync(reader);

const transport=new URL('./rustTransport.js',reader);
const native=fs.existsSync(transport)?await import(transport.href):undefined;

// "Gateway installed" means the compiled reader and its transport are both
// present. A lone rustRead.js (standalone console, uncompiled dist) may
// still attempt projections, but its failures must not be treated as a
// live gateway's busy/anomaly failures: callers keep their JS readers
// unless this is set.
export const usageReaderInstalled=available&&native!==undefined;

export function usageFallback(op){native?.rustCount(op,'fallback');}

export function usageWorkerOptions(workerData){
  if(!native)return {workerData};
  const cmcRustPort=native.rustWorkerPort();
  return {workerData:{...workerData,cmcRustPort},transferList:[cmcRustPort]};
}

export async function readUsageProjection(op,input,onChunk){
  if(!available)return;
  const {rustRead}=await import(reader.href);
  return rustRead(op,input,onChunk);
}

export function usageCalendar(directory){
  const cache=new Map();
  let sequence=0;
  return async(source,{since,until})=>{
    const file=path.join(directory,source==='agy'?'agy-usage.sqlite':'external-history.sqlite');
    // The source summary supplies coverage before its history database exists.
    if(!usageReaderInstalled||!fs.existsSync(file))return;
    const starts=[];
    for(const day=new Date(since);day.getTime()<=until;day.setDate(day.getDate()+1))starts.push(day.getTime());
    const seq=++sequence,prev=cache.get(source);
    const version=prev&&prev.since===since&&prev.length===starts.length&&until>=prev.at&&until-prev.at<300000?prev.version:undefined;
    const result=await readUsageProjection('calendar',{file,source,starts,until,version});
    if(result?.rollups&&result.unchanged&&version!=null&&result.version===version)return prev.calendar;
    if(!result?.rollups||!Array.isArray(result.days)||result.days.length!==starts.length)throw Error('年度日历暂不可用');
    const calendar=[];
    for(const [i,total] of result.days.entries()){
      if(total===null)continue;
      if(!Number.isSafeInteger(total)||total<0)throw Error('年度日历用量无效');
      calendar.push({date:localDate(starts[i]),total});
    }
    // Publish only the newest overlapping read.
    const current=cache.get(source);
    if(!current||seq>current.seq)cache.set(source,{since,length:starts.length,at:until,version:result.version,calendar,seq});
    return calendar;
  };
}
