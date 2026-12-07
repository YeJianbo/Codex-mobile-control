import {LocalConsoleClient} from './localConsole.js';

type Window={name:string;remainingPercent:number;resetsAt:number|null};
const text=(value:unknown)=>typeof value==='string'?value.slice(0,200):null;
const second=(value:unknown)=>{
  if(typeof value!=='string'||!value)return null;
  const at=Date.parse(value);
  return Number.isFinite(at)?Math.floor(at/1000):null;
};
function windows(values:unknown[]):Window[]{
  return values.flatMap(value=>{
    const row=value&&typeof value==='object'?value as Record<string,unknown>:{};
    const remaining=typeof row.remainingPercent==='number'&&Number.isFinite(row.remainingPercent)&&row.remainingPercent>=0&&row.remainingPercent<=100?row.remainingPercent:null;
    if(remaining===null)return [];
    return [{name:text(row.name)||'额度',remainingPercent:remaining,resetsAt:second(row.resetsAt)}];
  });
}

/** Expose the same OpenCode Go balance used by the console quota overview. */
export class OpenCodeUsageQuota{
  constructor(private client=new LocalConsoleClient()){}
  async read(refresh=false){
    try{
      if(refresh)await this.client.managementRequest('/api/quota-overview/refresh',{source:'opencode'});
      const overview=()=>this.client.managementRequest('/api/quota-overview?source=opencode');
      let raw=await overview();
      let source=raw.sources?.find((row:any)=>row.source==='opencode');
      for(let i=0;refresh&&source?.refreshing&&i<15;i++){
        await new Promise(resolve=>setTimeout(resolve,500));
        raw=await overview();source=raw.sources?.find((row:any)=>row.source==='opencode');
      }
      const accounts=Array.isArray(source?.accounts)?source.accounts:[];
      const account=accounts.find((row:any)=>row.active)??accounts[0];
      const quotaWindows=windows(Array.isArray(account?.windows)?account.windows:[]);
      return {source:'opencode',plan:text(account?.plan),accounts,windows:quotaWindows,
        stale:!!source?.error||!!account?.stale||quotaWindows.length===0,reason:source?.error||text(account?.reason)};
    }catch(error){
      return {source:'opencode',plan:null,accounts:[],windows:[],stale:true,reason:error instanceof Error?error.message:'OpenCode 额度暂不可读取'};
    }
  }
}
