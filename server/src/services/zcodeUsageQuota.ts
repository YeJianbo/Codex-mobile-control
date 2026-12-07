import {LocalConsoleClient} from './localConsole.js';
import {QuotaService,normalizeQuotaSource} from './quotaService.js';

type ConsolePort={managementRequest:(route:string,body?:Record<string,unknown>)=>Promise<any>};

/**
 * ZCode quota as seen through the unified quota service.
 *
 * Three modules used to read ZCode independently (the gateway's own credential
 * reader, the console overview and this wrapper polling the console twice).
 * They now share one cached sample, so the chat panel, the quota page and the
 * phone cannot drift within a sampling window. A bare console client is still
 * accepted so the adapter stays usable without a gateway config.
 */
export class ZcodeUsageQuota {
  private readonly quotas:QuotaService|ConsolePort;
  constructor(quotas:QuotaService|ConsolePort=new LocalConsoleClient()){this.quotas=quotas;}
  private async raw(refresh:boolean){
    if(this.quotas instanceof QuotaService)return this.quotas.source('zcode');
    if(refresh)await this.quotas.managementRequest('/api/quota-overview/refresh',{source:'zcode'});
    let raw=await this.quotas.managementRequest('/api/quota-overview?source=zcode');
    for(let i=0;refresh&&raw.sources?.[0]?.refreshing&&i<15;i++){
      await new Promise(resolve=>setTimeout(resolve,500));
      raw=await this.quotas.managementRequest('/api/quota-overview?source=zcode');
    }
    const row=raw.sources?.find((value:any)=>value.source==='zcode');
    if(!row)throw Error('ZCode 额度来源未返回数据');
    return normalizeQuotaSource(row);
  }
  async read(refresh=false){
    try{
      if(refresh&&this.quotas instanceof QuotaService)this.quotas.refresh('zcode');
      const source=await this.raw(refresh);
      const accounts=source.accounts.map(account=>({
        id:account.accountId,
        label:account.accountLabel,
        plan:account.plan,
        active:account.active,
        configured:account.configured,
        updatedAt:account.updatedAt,
        stale:account.status==='stale',
        reason:account.error,
        windows:account.windows.map(window=>({
          name:window.label,
          remainingPercent:window.remainingPercent,
          resetsAt:window.resetsAt,
          remaining:window.remainingPercent===null||window.limit===null?null:Math.round(window.limit*window.remainingPercent/100),
          total:window.limit,
          unit:window.unit??'',
        })),
      }));
      return {source:'zcode',windows:[],accounts,stale:source.status!=='fresh',reason:source.error};
    }catch(error){return {source:'zcode',windows:[],accounts:[],stale:true,reason:error instanceof Error?error.message:'ZCode 额度暂不可读取'};}
  }
}
