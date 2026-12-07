import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

// Same read-only endpoint used by OpenCode's native UsageLimits service.
const endpoint='https://opencode.ai/zen/go/v1/usage';
async function readCredentials(){
  const file=path.join(process.env.XDG_DATA_HOME||path.join(os.homedir(),'.local','share'),'opencode','auth.json');
  let auth;
  try{auth=JSON.parse(await fs.readFile(file,'utf8'));}
  catch(error){if(error.code==='ENOENT')return null;throw Error('无法读取 OpenCode 登录信息');}
  const row=auth['opencode-go'];
  if(!row)return null;
  const key=row.type==='api'?row.key:row.type==='oauth'?row.access:null;
  if(typeof key!=='string'||!key.trim())throw Error('OpenCode Go 登录信息不完整');
  return {key,orgID:typeof row.metadata?.orgID==='string'?row.metadata.orgID:undefined};
}
// 预热需要一个能直接发送推理请求的凭据；额度查询和预热共用同一份 auth.json，
// 但预热不经过 OpenCodeQuota 的缓存，所以单列一个导出的读取入口。
export function openCodeCredentials(){return readCredentials();}
export function openCodeGoWindows(body){
  if(!body?.usage||typeof body.usage!=='object')throw Error('OpenCode Go 额度响应格式无效');
  return [['rolling','5 小时'],['weekly','7 天'],['monthly','月度']].map(([id,name])=>{
    const meter=body.usage[id];
    if(!meter||typeof meter.percent!=='number'||!Number.isFinite(meter.percent)||meter.percent<0||!['ok','rate-limited'].includes(meter.status)||typeof meter.resetsAt!=='string'||!Number.isFinite(Date.parse(meter.resetsAt)))throw Error('OpenCode Go 额度响应格式无效');
    return {name,poolId:'opencode-go:'+id,window:id,remainingPercent:Math.max(0,100-meter.percent),resetsAt:new Date(meter.resetsAt).toISOString()};
  });
}
export class OpenCodeQuota{
  constructor({read=readCredentials,fetch:request=globalThis.fetch,now=()=>Date.now()}={}){Object.assign(this,{read,request,now});this.cache=new Map();this.pending=new Map();}
  async accounts(){return this.load(false);}
  async refresh(){return this.load(true);}
  async load(force){
    const credential=await this.read();if(!credential)return [];
    // Key identity isolates samples across native account/key changes. The key itself never leaves the service.
    const id='opencode-go:'+createHash('sha256').update(credential.key+'\0'+(credential.orgID||'')).digest('hex').slice(0,20);
    const old=this.cache.get(id);
    if(!force&&old?.until>this.now())return [old.row];
    if(this.pending.has(id))return this.pending.get(id);
    const job=(async()=>{
      let row={id,label:'OpenCode Go',active:true,plan:'Go',configured:true,updatedAt:null,windows:[],stale:false,reason:null};
      try{
        const response=await this.request(endpoint,{headers:{authorization:'Bearer '+credential.key,accept:'application/json',...(credential.orgID?{'x-opencode-org-id':credential.orgID}:{})},redirect:'error',signal:AbortSignal.timeout(7000)});
        if(!response.ok)throw Error(response.status===401?'OpenCode Go 授权失效，请在 OpenCode 重新登录':response.status===403?'当前账号未开通 OpenCode Go 或无权查询额度':`OpenCode Go 额度查询失败（HTTP ${response.status}）`);
        const text=await response.text();if(text.length>128*1024)throw Error('OpenCode Go 额度响应过大');
        row={...row,windows:openCodeGoWindows(JSON.parse(text)),updatedAt:new Date(this.now()).toISOString()};
      }catch(error){
        const reason=error.message?.startsWith('OpenCode')||error.message?.startsWith('当前账号')?error.message:'OpenCode Go 额度暂不可读取，请稍后刷新';
        row={...row,...(old?.row.updatedAt?{windows:old.row.windows,updatedAt:old.row.updatedAt}:{}),stale:true,reason};
      }
      this.cache.set(id,{row,until:this.now()+(row.stale?30000:180000)});
      // Only the current native login is shown; old keys need no in-memory retention.
      for(const key of this.cache.keys())if(key!==id&&!this.pending.has(key))this.cache.delete(key);
      return [row];
    })().finally(()=>this.pending.delete(id));
    this.pending.set(id,job);return job;
  }
}
