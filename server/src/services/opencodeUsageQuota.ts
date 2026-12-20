import type {QuotaService} from './quotaService.js';

/** Expose the same OpenCode Go balance used by the console quota overview. */
export class OpenCodeUsageQuota{
  constructor(private quotas:QuotaService){}
  async read(refresh=false){
    if(refresh)this.quotas.refresh('opencode');
    const source=await this.quotas.source('opencode');
    const accounts=source.accounts.map(row=>({
      id:row.accountId,label:row.accountLabel,plan:row.plan,active:row.active,configured:row.configured,
      updatedAt:row.updatedAt,stale:row.status==='stale',reason:row.error,
      windows:row.windows.flatMap(item=>item.remainingPercent===null?[]:[{
        name:item.label,poolId:item.poolId,window:item.poolId?.split(':').at(-1),
        remainingPercent:item.remainingPercent,resetsAt:item.resetsAt,
      }]),
    }));
    const account=accounts.find(row=>row.active)??accounts[0];
    const windows=(account?.windows??[]).map(item=>({name:item.name,remainingPercent:item.remainingPercent,
      resetsAt:item.resetsAt?Math.floor(Date.parse(item.resetsAt)/1000):null}));
    return {source:'opencode',plan:account?.plan??null,accounts,windows,
      stale:!!source.error||!!account?.stale||!windows.length,reason:source.error||account?.reason||null};
  }
}
