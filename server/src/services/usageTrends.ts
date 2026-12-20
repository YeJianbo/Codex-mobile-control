import path from 'node:path';
import {appHome} from './paths.js';
import {rustRead,rustSidebarWrite} from './rustRead.js';

type WindowSample={name:string;durationMins:number|null;remainingPercent:number|null};
type TrendRow={at:number;name:string;durationMins:number;remainingPercent:number};
type CreditTrendRow={at:number;balance:number};
export type UsageChart={quotaTrend:TrendRow[];creditTrend:CreditTrendRow[]};

const validTrendRows=(value:unknown):value is TrendRow[]=>Array.isArray(value)&&value.every(row=>row&&typeof row==='object'
  &&Number.isFinite((row as TrendRow).at)&&typeof (row as TrendRow).name==='string'
  &&Number.isFinite((row as TrendRow).durationMins)&&Number.isFinite((row as TrendRow).remainingPercent));
const validCreditTrendRows=(value:unknown):value is CreditTrendRow[]=>Array.isArray(value)&&value.every(row=>row&&typeof row==='object'
  &&Number.isFinite((row as CreditTrendRow).at)&&Number.isFinite((row as CreditTrendRow).balance));

export class UsageTrends {
  private readonly file=path.join(appHome(),'usage-trends.sqlite');
  private writes:Promise<void>=Promise.resolve();
  private initialized=false;
  private initializing:Promise<void>|null=null;
  private writeVersion=0;
  private inflightCharts=new Map<string,{now:number;promise:Promise<UsageChart|undefined>}[]>();

  private enqueue(task:()=>Promise<void>):Promise<void>{
    const run=this.writes.then(task,task);
    this.writes=run.catch(()=>undefined);
    return run;
  }

  private initialize():Promise<void>{
    if(this.initialized)return this.writes;
    if(this.initializing)return this.initializing;
    const run=this.enqueue(async()=>{
      if(this.initialized)return;
      const result=await rustSidebarWrite({action:'quotaSamples',file:this.file});
      if(result?.status!=='ok')throw Error('用量趋势初始化失败');
      this.initialized=true;
    });
    this.initializing=run;
    const clear=()=>{if(this.initializing===run)this.initializing=null;};
    run.then(clear,clear);
    return run;
  }

  record(windows:WindowSample[],now=Date.now(),accountKey=''):Promise<void>{
    const samples=windows.flatMap(window=>window.remainingPercent===null||!Number.isFinite(window.remainingPercent)
      ?[]:[{name:window.name,durationMins:window.durationMins??0,remainingPercent:window.remainingPercent}]);
    this.writeVersion++;
    return this.enqueue(async()=>{
      const result=await rustSidebarWrite({action:'quotaSamples',file:this.file,accountKey,now,windows:samples});
      if(result?.status!=='ok')throw Error('用量趋势写入失败');
      this.initialized=true;
    });
  }

  // An empty result is authoritative for accounts with no samples.
  async readAsync(days:number,now=Date.now(),accountKey=''):Promise<TrendRow[]>{
    await this.initialize();
    const since=now-days*86400000;
    const rust=await rustRead<TrendRow[]>('quota_trend',{file:this.file,accountKey,since}).catch(()=>undefined);
    return validTrendRows(rust)?rust:[];
  }
  async readChartAsync(options:{days:number;now:number;accountKey:string;historyFile:string|null;historyKey:string|null;account:string;includeLocal:boolean;liveCredit:{at:number;balance:number}|null;maxPoints?:number}):Promise<UsageChart|undefined>{
    let version=this.writeVersion;
    if(options.includeLocal){
      // Wait until every write that was already queued is visible, and retry if
      // another write was enqueued during the wait. The version separates
      // pre-write and post-write in-flight chart requests.
      for(;;){
        version=this.writeVersion;
        await this.initialize();
        await this.writes;
        if(this.writeVersion===version)break;
      }
    }
    const maxPoints=options.maxPoints??600;
    const live=options.liveCredit?[options.liveCredit.at,options.liveCredit.balance]:null;
    const key=JSON.stringify([
      this.file,options.days,options.accountKey,options.historyFile,options.historyKey,options.account,
      options.includeLocal,maxPoints,live,version,
    ]);
    const now=options.now;
    const existing=this.inflightCharts.get(key);
    const found=existing?.find(entry=>Math.abs(entry.now-now)<=50);
    if(found)return found.promise;
    const request=(async():Promise<UsageChart|undefined>=>{
      const since=now-options.days*86400000;
      const raw=await rustRead<unknown>('quota_trend',{
        file:this.file,
        accountKey:options.accountKey,
        since,
        historyFile:options.historyFile,
        historyKey:options.historyKey,
        account:options.account,
        until:now+60000,
        includeLocal:options.includeLocal,
        maxPoints,
        liveCredit:options.liveCredit,
      }).catch(()=>undefined);
      if(!raw||typeof raw!=='object'||Array.isArray(raw))return;
      const chart=raw as {quotaTrend?:unknown;creditTrend?:unknown};
      if(!validTrendRows(chart.quotaTrend)||!validCreditTrendRows(chart.creditTrend))return;
      return {quotaTrend:chart.quotaTrend,creditTrend:chart.creditTrend};
    })();
    const entry={now,promise:request};
    if(existing)existing.push(entry);
    else this.inflightCharts.set(key,[entry]);
    const cleanup=()=>{
      const list=this.inflightCharts.get(key);
      if(!list)return;
      const index=list.indexOf(entry);
      if(index>=0)list.splice(index,1);
      if(!list.length)this.inflightCharts.delete(key);
    };
    request.then(cleanup,cleanup);
    return request;
  }

  read(days:number,now=Date.now(),accountKey=''):Promise<TrendRow[]>{
    return this.readAsync(days,now,accountKey);
  }

  async close():Promise<void>{await this.writes;}
}
