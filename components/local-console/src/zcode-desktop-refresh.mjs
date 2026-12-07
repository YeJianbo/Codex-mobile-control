
import fs from 'node:fs/promises';
import path from 'node:path';
import {runGatewayWorker} from './zcode-native-worker.mjs';

// The refresh itself already runs in its own worker; hand it off through the
// same one-shot bridge so the supervisor never imports the credential module.
let pending=null;
export function refreshZcodeDesktop(options={}){
  if(pending)return pending;
  pending=runGatewayWorker('zcodeDesktopRefreshWorker.js',options,{timeoutMs:120000}).finally(()=>{pending=null;});
  return pending;
}

export function zcodeRefreshBoundary(now=Date.now()){
  const offset=8*3600000,shifted=new Date(now+offset);
  if(shifted.getUTCHours()>=7&&shifted.getUTCHours()<23)return null;
  const midnight=Date.UTC(shifted.getUTCFullYear(),shifted.getUTCMonth(),shifted.getUTCDate());
  return midnight-offset+(shifted.getUTCHours()<7?-3600000:23*3600000);
}

/** Durable daily success, bounded retry spacing, and late wake-up catch-up. */
export class ZcodeDesktopDailyRefresh{
  constructor({file,refresh=refreshZcodeDesktop,now=Date.now,log=()=>{}}){
    this.file=file;this.refresh=refresh;this.now=now;this.log=log;this.state=null;this.pending=null;
  }
  tick(){
    if(this.pending)return this.pending;
    this.pending=this.run().finally(()=>{this.pending=null;});return this.pending;
  }
  async run(){
    const now=this.now(),boundary=zcodeRefreshBoundary(now);
    if(boundary===null)return;
    // Manual refresh and previous gateway versions write the same completion.
    try{this.state=JSON.parse(await fs.readFile(this.file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;this.state={};}
    if(this.state.boundary!==boundary)this.state={boundary,attempts:0};
    if(this.state.completedAt||now<(this.state.retryAt||0))return;
    const state=this.state;state.attempts++;
    try{
      const result=await this.refresh();
      if(result?.startPlanSelectable!==true)throw Error('本地运行时未确认 Start Plan 可用');
      state.completedAt=this.now();state.retryAt=null;state.error=null;state.result=result;
      this.log('zcode-desktop-entitlements-refreshed',{boundary,attempts:state.attempts,refreshedAt:result.refreshedAt});
    }catch(error){
      const message=error?.message||String(error);
      // Retry on connection recovery or waking from sleep; never switch models.
      const delay=[30000,60000,120000,300000,600000][Math.min(state.attempts-1,4)];
      state.retryAt=this.now()+delay;
      if(state.error!==message)this.log('zcode-desktop-entitlements-pending',{boundary,error:message,retryAt:state.retryAt});
      state.error=message;
    }
    // A manual refresh can finish after our failed attempt releases its lease.
    // Keep that verified completion instead of overwriting it with retry state.
    const current=await fs.readFile(this.file,'utf8').then(JSON.parse,error=>{if(error.code==='ENOENT')return {};throw error;});
    if(current.boundary===boundary&&current.completedAt&&current.result?.startPlanSelectable===true&&!state.completedAt){this.state=current;return;}
    await fs.mkdir(path.dirname(this.file),{recursive:true});
    const temporary=this.file+'.'+process.pid+'.tmp';
    await fs.writeFile(temporary,JSON.stringify(state));await fs.rename(temporary,this.file);
  }
}
