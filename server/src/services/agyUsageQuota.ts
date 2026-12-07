import fs from 'node:fs';
import {LocalConsoleClient} from './localConsole.js';
import {agyCliProfile} from './agyCliProfile.js';

type Window={name:string;poolId:string|null;group:string|null;description:string|null;window:string|null;seriesId:string;durationMins:number|null;remainingPercent:number;resetsAt:number|null};
const key=(row:{poolId?:string|null;window?:string|null;name?:string})=>JSON.stringify([row.poolId||row.name,row.window]);
function windows(values:any[],labels=new Map<string,string>()):Window[]{
  return values.flatMap(value=>{
    // The phone's AGY quota view shows Gemini pools. Pool identity comes from
    // the provider, and never from the model selected in a chat.
    const poolId=typeof value?.poolId==='string'?value.poolId.trim():'';
    const group=typeof value?.group==='string'&&value.group.trim()?value.group.trim().slice(0,200):null;
    if(!poolId||(!/^gemini(?:[-_:]|$)/i.test(poolId)&&!(group&&/^gemini\b/i.test(group))))return [];
    if(typeof value?.remainingPercent!=='number'||!Number.isFinite(value.remainingPercent)||value.remainingPercent<0||value.remainingPercent>100)return [];
    const period=typeof value.window==='string'&&value.window.trim()?value.window.trim().slice(0,50):null;
    const interval=/^(\d+)(m|h|d|w)$/i.exec(period||'');
    const durationMins=period==='weekly'?10080:interval?Number(interval[1])*({m:1,h:60,d:1440,w:10080}[interval[2].toLowerCase()]!):null;
    const reset=Date.parse(value.resetsAt);
    const description=typeof value.description==='string'&&value.description.trim()?value.description.trim().slice(0,300):null;
    return [{name:labels.get(key(value))||String(value.name||'AGY').slice(0,200),poolId:poolId.slice(0,200),group,description,
      window:period,seriesId:key(value),durationMins,remainingPercent:value.remainingPercent,resetsAt:Number.isFinite(reset)?Math.floor(reset/1000):null}];
  });
}

/** Use the same account-owned samples as Web, without another CLI quota reader. */
export class AgyUsageQuota {
  private history=new Map<string,{at:number;pending:Promise<any[]>}>();
  constructor(private client:Pick<LocalConsoleClient,'managementRequest'>=new LocalConsoleClient()){}
  async read(days=7,refresh=false,model?:string){
    const isolation=agyCliProfile(model),target=isolation.environment.SSH_CONNECTION===''?'desktop':'cli';
    const empty={source:'antigravity',accountId:null as string|null,accountLabel:null as string|null,accountTarget:target,usageLabel:null as string|null,updatedAt:null as string|null,windows:[] as Window[],stale:true,refreshing:false,reason:null as string|null};
    let quota:typeof empty=empty;
    try{
      if(refresh){this.history.clear();await this.client.managementRequest('/api/quota-overview/refresh',{source:'agy'});}
      const overview=()=>this.client.managementRequest('/api/quota-overview?source=agy');
      let raw=await overview();
      let source=raw.sources?.find((row:any)=>row.source==='agy');
      const selected=(source:any)=>source?.accounts?.find((row:any)=>Array.isArray(row.targets)?row.targets.includes(target):row.active);
      let account=selected(source);
      // A first visit can populate an empty account through the existing merged
      // refresh job. It never creates an agent conversation or a model request.
      if(!refresh&&account?.configured&&!account.windows?.length&&!source.refreshing){
        await this.client.managementRequest('/api/quota-overview/refresh',{source:'agy'});
        refresh=true;raw=await overview();source=raw.sources?.find((row:any)=>row.source==='agy');
      }
      for(let i=0;refresh&&source?.refreshing&&i<15;i++){
        await new Promise(resolve=>setTimeout(resolve,500));
        raw=await overview();source=raw.sources?.find((row:any)=>row.source==='agy');
      }
      account=selected(source);
      const targetError=source?.targetErrors?.[target]||source?.error;
      const missingCli=target==='cli'&&isolation.active&&!fs.existsSync(isolation.credentialFile);
      if(!account?.id)return {quota:{...empty,reason:targetError||(missingCli?'AGY CLI 尚未登录，请在 AGY CLI 登录后刷新额度':'尚未读取到当前 AGY 账号')},quotaTrend:[]};
      const legacy=!!account.windows?.length&&!account.windows.some((row:any)=>row.poolId);
      quota={source:'antigravity',accountId:account.id,accountLabel:account.label||null,accountTarget:target,usageLabel:account.usageLabel||null,updatedAt:account.updatedAt||null,windows:windows(account.windows||[]),
        stale:!!targetError||!!account.stale||!account.windows?.length||legacy,refreshing:!!source.refreshing,reason:targetError||account.reason||(legacy?'旧版逐模型记录，请刷新当前账号额度':null)};
      const labels=new Map(quota.windows.map(row=>[key(row),row.name]));
      const cacheKey=JSON.stringify([account.id,days,account.updatedAt,[...labels]]);
      let entry=this.history.get(cacheKey);
      if(!entry||Date.now()-entry.at>=5000){
        const pending=this.client.managementRequest('/api/agy/history?'+new URLSearchParams({accountId:account.id,days:String(days)})).then(history=>{
          // Unassigned/imported samples never become history for this account.
          return (Array.isArray(history.points)?history.points:[]).flatMap((point:any)=>{
            const at=Date.parse(point.at);
            if(point.accountId!==account.id||!Number.isFinite(at))return [];
            return windows(Array.isArray(point.windows)?point.windows:[],labels).map(row=>({at,...row,seriesId:key(row)}));
          }).sort((a:any,b:any)=>a.at-b.at);
        });
        entry={at:Date.now(),pending};this.history.set(cacheKey,entry);
        if(this.history.size>4)this.history.delete(this.history.keys().next().value!);
        const current=entry;pending.catch(()=>{if(this.history.get(cacheKey)===current)this.history.delete(cacheKey);});
      }
      const quotaTrend=await entry.pending;
      return {quota,quotaTrend};
    }catch(error){
      if(quota!==empty)return {quota,quotaTrend:[],quotaTrendError:'额度历史暂不可读取，请重试'};
      return {quota:{...empty,reason:error instanceof Error?error.message:'AGY 额度暂不可读取'},quotaTrend:[]};
    }
  }
}
