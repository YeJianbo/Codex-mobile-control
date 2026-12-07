// Protocol sources: zai-org/ZCode (Apache-2.0), marketing-touch-client.md and
// bigmodelCodingPlanSubscriptionProvider.ts; Magpie packages/zcode/index.mjs
// (MIT) documents discovery via claim_zcode_plan, not the retired preview API.
// Verification is never fabricated: the native verifier must supply its proof.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {runZcodeNativeTask} from './zcode-native-worker.mjs';

const dayMs=86400000,offset=8*3600000;
const delayMs=[60000,300000,900000,1800000,3600000];
const confirmedStatuses=new Set(['claimed','pending_activation','expired']);
const blockedStatuses=new Set(['verification_required','ineligible','failed','expired']);
const terminalStatuses=new Set(['ineligible','failed','expired']);
export function zcodeClaimWindow(now=Date.now()){
  const local=new Date(now+offset),hour=local.getUTCHours();
  if(hour>=9&&hour<19)return null;
  const date=Date.UTC(local.getUTCFullYear(),local.getUTCMonth(),local.getUTCDate())-(hour<9?dayMs:0);
  return {day:new Date(date).toISOString().slice(0,10),boundary:date-offset+19*3600000,endsAt:date-offset+33*3600000};
}
export function zcodeClaimPlans(data){
  if(!data||!Array.isArray(data.deliveries))throw Error('ZCode 营销投放响应缺少有效 deliveries');
  const plans=new Set();
  const walk=(value,depth=0)=>{
    if(!value||typeof value!=='object'||depth>16)return;
    if(value.type==='claim_zcode_plan'&&typeof value.args?.plan_id==='string'&&value.args.plan_id.trim()&&value.args.plan_id.length<=256)plans.add(value.args.plan_id.trim());
    for(const item of Object.values(value))walk(item,depth+1);
  };
  for(const delivery of data.deliveries)walk(delivery);
  if(plans.size>32)throw Error('ZCode 返回的领取活动数量异常');
  return [...plans];
}
const milliseconds=value=>typeof value==='number'&&Number.isFinite(value)?(value<1e12?value*1000:value):null;
export function zcodeClaimConfirmation(data,planId,now=Date.now()){
  if(!data||!Array.isArray(data.plans)||!Array.isArray(data.balances))throw Error('ZCode 余额响应格式无效');
  const plan=data.plans.find(row=>row?.plan_id===planId);
  if(!plan)return null;
  const clock=milliseconds(data.server_time)??now,end=milliseconds(plan.ends_at);
  if(plan.status==='expired'||end!==null&&end<=clock)return {status:'expired',planId,endsAt:end};
  const grants=(plan.entitlements||[]).filter(row=>typeof row.entitlement_id==='string'&&Number.isFinite(row.grant_units)&&row.grant_units>0);
  if(!grants.length)return null;
  const startsAt=milliseconds(plan.starts_at),effective=grants.map(row=>milliseconds(row.effective_at)??startsAt??clock);
  return {status:effective.every(at=>at>clock)?'pending_activation':'claimed',planId,userPlanId:plan.user_plan_id||null,startsAt,endsAt:end,
    entitlements:grants.map(row=>({id:row.entitlement_id,units:row.grant_units,unit:row.unit_type||null,effectiveAt:milliseconds(row.effective_at)??startsAt}))};
}
async function nativeIdentity(){
  // The supervisor must not import the gateway's credential module: it runs for
  // days, and the handles it opened outlived every ZCode upgrade. Read the
  // identity in a one-shot worker; each call re-reads it so an account switch
  // still stops the claim.
  return runZcodeNativeTask({task:'claim-identity'});
}
export async function nativeZcodeClaimClient(){
  const identity=await nativeIdentity();
  return {accountId:identity.accountId,version:identity.version,credentialRevision:identity.credentialRevision,
    async request(route,{method='GET',body,headers={}}={}){
      const current=await nativeIdentity();
      if(current.accountId!==identity.accountId)throw Error('ZCode 登录账号已变化，本次领取已停止');
      const response=await fetch(new URL(route,'https://zcode.z.ai'),{method,headers:{...current.headers,...headers,...(body?{'Content-Type':'application/json'}:{})},
        body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(15000)});
      const text=await response.text();
      if(text.length>2*1024*1024)throw Error('ZCode 领取服务响应过大');
      let value;try{value=JSON.parse(text);}catch{throw Error(`ZCode 领取服务返回无效 JSON（HTTP ${response.status}）`);}
      const retry=response.headers.get('retry-after');
      const retryAt=retry?(Number.isFinite(Number(retry))?Date.now()+Number(retry)*1000:Date.parse(retry)):null;
      return {status:response.status,value,retryAt:Number.isFinite(retryAt)?retryAt:null};
    },
  };
}
function businessCode(value){return typeof value?.code==='number'?value.code:typeof value?.code==='string'&&/^\d+$/.test(value.code)?Number(value.code):null;}
function unwrap(response){
  if(response.status===429||businessCode(response.value)===1302)throw Object.assign(Error('ZCode 领取服务限流'),{retryAt:response.retryAt});
  if(response.status<200||response.status>=300||businessCode(response.value)!==0)throw Error(`ZCode 领取服务拒绝请求（HTTP ${response.status}，code ${businessCode(response.value)}）`);
  return response.value.data;
}
async function lease(file){
  const id=createHash('sha256').update(path.resolve(file)).digest('hex').slice(0,24),server=createServer(socket=>socket.destroy());
  try{await new Promise((resolve,reject)=>{server.once('error',reject);if(process.platform==='win32')server.listen('\\\\.\\pipe\\codexmate-zcode-claim-'+id,resolve);else server.listen(34000+parseInt(id.slice(0,4),16)%20000,'127.0.0.1',resolve);});}
  catch(error){if(error.code==='EADDRINUSE')return null;throw error;}
  return ()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
}
/** One supervisor tick, one durable account/day ledger; independent of 23:00 refresh. */
export class ZcodeDailyClaim {
  constructor({file,client=nativeZcodeClaimClient,now=Date.now,log=()=>{}}){this.file=file;this.client=client;this.now=now;this.log=log;this.pending=null;}
  tick(){if(this.pending)return this.pending;this.pending=this.run().finally(()=>{this.pending=null;});return this.pending;}
  async save(state){
    await fs.mkdir(path.dirname(this.file),{recursive:true});const temporary=this.file+'.'+process.pid+'.'+randomUUID()+'.tmp';
    await fs.writeFile(temporary,JSON.stringify(state),{mode:0o600});await fs.rename(temporary,this.file);
  }
  async run(){
    const window=zcodeClaimWindow(this.now());if(!window)return {status:'outside_window'};
    const release=await lease(this.file);if(!release)return {status:'busy'};
    try{
      const state=await fs.readFile(this.file,'utf8').then(JSON.parse,error=>{if(error.code==='ENOENT')return {version:1,entries:{}};throw error;});
      if(state.version!==1||!state.entries||typeof state.entries!=='object'||Array.isArray(state.entries))throw Error('ZCode 领取状态文件无效');
      if(state.identityError?.retryAt>this.now())return state.identityError;
      let client;
      try{client=await this.client();delete state.identityError;}
      catch(error){state.identityError={status:'identity_unavailable',error:error.message,retryAt:this.now()+300000};await this.save(state);return state.identityError;}
      if(typeof client.accountId!=='string'||!/^[a-f0-9]{64}$/.test(client.accountId))throw Error('ZCode 领取账号标识无效');
      const key=client.accountId+':'+window.day;
      const entry=state.entries[key]??={accountId:client.accountId,day:window.day,boundary:window.boundary,attempts:0,plans:{}};
      // A new token can recover authentication, while confirmed plan grants remain deduplicated.
      if(entry.status==='auth_required'&&entry.credentialRevision!==client.credentialRevision){entry.retryAt=null;entry.attempts=0;}
      if(entry.completedAt||terminalStatuses.has(entry.status)||entry.status==='auth_required'&&entry.credentialRevision===client.credentialRevision||entry.attempts>=16||entry.retryAt>this.now())return entry;
      entry.version=client.version;entry.credentialRevision=client.credentialRevision;entry.attempts++;entry.checkedAt=this.now();entry.status='checking';
      const balance=async()=>unwrap(await client.request('/api/v1/zcode-plan/billing/balance?app_version='+encodeURIComponent(client.version)));
      try{
        const touch=await client.request('/api/v1/marketing/touch?seq='+String(entry.attempts-1));
        if([401,403].includes(touch.status)){entry.status='auth_required';entry.error=`ZCode 营销投放 HTTP ${touch.status}`;}
        else{
          const offered=zcodeClaimPlans(unwrap(touch)),snapshot=await balance();
          // Reconcile durable submissions even if a claimed plan vanished from the feed.
          for(const id of new Set([...offered,...Object.values(entry.plans).map(row=>row.planId)])){
            const planKey='plan:'+id,previous=entry.plans[planKey];
            if(previous&&confirmedStatuses.has(previous.status))continue;
            const confirmation=zcodeClaimConfirmation(snapshot,id,this.now());
            if(confirmation){entry.plans[planKey]={...previous,...confirmation,confirmedAt:this.now()};delete entry.plans[planKey].error;continue;}
            if(previous&&['submitting','uncertain'].includes(previous.status)){entry.plans[planKey]={...previous,status:'uncertain'};continue;}
            if(previous&&blockedStatuses.has(previous.status))continue;
            entry.plans[planKey]={planId:id,status:'offered'};
          }
          const candidates=offered.filter(id=>entry.plans['plan:'+id]?.status==='offered');
          let captcha;
          if(candidates.length){const config=unwrap(await client.request('/api/v1/client/configs?app_version='+encodeURIComponent(client.version)+'&platform='+process.platform+'-'+process.arch));captcha=config?.configs?.captcha;
            if(captcha!==undefined&&captcha!==null&&(typeof captcha!=='object'||Array.isArray(captcha)))throw Error('ZCode 验证配置格式无效');}
          for(const id of candidates){
            const row=entry.plans['plan:'+id];let proof;
            if(captcha&&captcha.enabled!==false){
              proof=await client.verificationHeaders?.(captcha);
              if(!proof?.['X-Aliyun-Captcha-Verify-Param']){row.status='verification_required';row.error='原生安全验证尚未完成，未发送领取请求';continue;}
            }
            row.status='submitting';row.submittedAt=this.now();await this.save(state);
            let result;
            try{result=await client.request('/api/v1/zcode-plan/billing/claim',{method:'POST',body:{plan_id:id},headers:proof});}
            catch(error){row.status='uncertain';row.error=error.message;continue;}
            const code=businessCode(result.value);
            row.claimResponse={httpStatus:result.status,code,at:this.now()};
            if(result.status===429||code===1302){row.status='offered';throw Object.assign(Error('ZCode 领取限流'),{retryAt:result.retryAt});}
            if(code===3007){row.status='verification_required';row.error=result.value?.data?.message||result.value?.msg||'原生安全验证未通过';continue;}
            if([401,403].includes(result.status)){row.status='offered';entry.status='auth_required';entry.error=`ZCode 领取 HTTP ${result.status}`;break;}
            if(code===1004){row.status='ineligible';row.error=result.value?.msg||result.value?.data?.message||'当前账号不符合领取条件';continue;}
            if(code!==0&&code!==1003){row.status=code===null||result.status>=500?'uncertain':'failed';row.error=result.value?.data?.message||`领取未确认（HTTP ${result.status}，code ${code}）`;continue;}
            if(code===0&&(!(result.status>=200&&result.status<300)||result.value?.data?.plan?.plan_id!==id)){row.status='uncertain';row.error='领取响应未返回同一有效 plan';continue;}
            row.status='uncertain';await this.save(state);
            row.error='领取已返回，尚未从余额确认同一 plan 的权益';
          }
          // An error response can precede a real grant. Reconcile every submitted
          // plan, including captcha errors and lost responses, without resubmitting.
          const submitted=Object.values(entry.plans).filter(row=>row.submittedAt!==undefined&&!confirmedStatuses.has(row.status));
          if(submitted.length){
            try{
              const snapshot=await balance();
              for(const row of submitted){const confirmation=zcodeClaimConfirmation(snapshot,row.planId,this.now());
                if(confirmation){Object.assign(row,confirmation,{confirmedAt:this.now()});delete row.error;}
              }
            }catch(error){for(const row of submitted)row.error=error.message;}
          }
          if(entry.status!=='auth_required'){
            const rows=Object.values(entry.plans);
            entry.status=!rows.length?'not_offered':rows.every(row=>row.status==='expired')?'expired':rows.every(row=>confirmedStatuses.has(row.status))?'confirmed':rows.some(row=>['offered','uncertain','submitting'].includes(row.status))?'pending':rows.some(row=>row.status==='verification_required')?'verification_required':'failed';
            if(entry.status==='confirmed')entry.completedAt=this.now();
            entry.error=entry.status==='not_offered'?'官方当前未投放可领取活动':undefined;
          }
        }
        entry.retryAt=entry.completedAt||terminalStatuses.has(entry.status)||entry.status==='auth_required'?null:this.now()+delayMs[Math.min(entry.attempts-1,delayMs.length-1)];
      }catch(error){entry.status='error';entry.error=error.message;entry.retryAt=Math.max(this.now()+delayMs[Math.min(entry.attempts-1,delayMs.length-1)],error.retryAt||0);}
      for(const [id,row] of Object.entries(state.entries))if(row.boundary<window.boundary-7*dayMs)delete state.entries[id];
      await this.save(state);this.log('zcode-daily-claim-checked',{accountId:client.accountId,day:window.day,status:entry.status,attempts:entry.attempts,retryAt:entry.retryAt});return entry;
    }finally{await release();}
  }
}
