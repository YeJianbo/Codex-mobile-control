import fs from 'node:fs/promises';
import {openSync,closeSync} from 'node:fs';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {deepseekDesktopProviderPatch} from './deepseekDesktopConfig.js';
import {findAgentExecutable} from './agentExecutable.js';
import {appHome} from './paths.js';
import {automationRule,type AutomationSchedule} from './automationSchedule.js';

const directory=()=>path.join(appHome(),'deepseek-schedule');
const configFile=()=>path.join(directory(),'host.json');
type Host={url:string;cookie:string;pid:number};
let pending:Promise<Host>|undefined;
async function existing():Promise<Host|null>{
  try{const host=JSON.parse(await fs.readFile(configFile(),'utf8'));const url=new URL(host.url);
    if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.protocol!=='http:')return null;
    process.kill(host.pid,0);return host;
  }catch{return null;}
}
async function host(start:boolean):Promise<Host|null>{
  const current=await existing();if(current)return current;
  if(!start&&!await fs.stat(configFile()).then(()=>true).catch(()=>false))return null;
  pending??=startHost().finally(()=>{pending=undefined;});return pending;
}
async function startHost():Promise<Host>{
  const executable=await findAgentExecutable('deepseek');
  let entry=executable.command;
  if(/\.cmd$/i.test(entry)){
    const body=await fs.readFile(entry,'utf8');
    entry=[...body.matchAll(/"([^"\r\n]+\.js)"/g)].map(match=>match[1]).find(file=>/[/\\](?:bin|cli)\.js$/.test(file))||'';
  }
  if(!entry.endsWith('.js'))throw Error('无法定位 DSH 原生安装目录');
  const nativeSchedule=path.resolve(path.dirname(entry),'..','..','dsh-schedule','lib','index.js');
  await fs.access(nativeSchedule);
  const dir=directory();await fs.mkdir(dir,{recursive:true});
  const patch=path.join(dir,'schedule.patch.json'),log=path.join(dir,'host.log');
  // A separate native storage domain prevents another DSH Web/Desktop Host
  // from independently delivering the same reminder. Session logs remain native.
  await fs.writeFile(patch,JSON.stringify([...deepseekDesktopProviderPatch(),{id:'storage-json',config:{root:path.join(dir,'storage')}},{insert:[{id:'schedule',name:nativeSchedule},{id:'cmc-schedule-bridge',name:fileURLToPath(new URL('./deepseekScheduleBridge.js',import.meta.url))}]}]),{mode:0o600});
  await fs.writeFile(log,'',{mode:0o600});const fd=openSync(log,'a',0o600);
  const child=spawn(process.execPath,[entry,'--profile','web','--patch',patch,'--port','0','--host','127.0.0.1','--no-open'],{windowsHide:true,detached:true,stdio:['ignore',fd,fd]});
  let launchError:Error|undefined;child.on('error',error=>{launchError=error;});child.unref();closeSync(fd);
  const until=Date.now()+20000;
  try{
  while(Date.now()<until){
    const text=await fs.readFile(log,'utf8');
    const found=text.match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?token=[A-Za-z0-9_%-]+/);
    if(found){
      const url=new URL(found[0]),response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(5000)});
      const cookie=response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
      if(!cookie)throw Error('DSH 原生服务未完成本机认证');
      const info={url:url.origin,cookie,pid:child.pid!};
      await fs.writeFile(configFile(),JSON.stringify(info),{mode:0o600});return info;
    }
    if(launchError||child.exitCode!==null)throw Error('DSH 原生定时服务启动失败，请检查本机 DSH 配置');
    await new Promise(resolve=>setTimeout(resolve,300));
  }
  throw Error('DSH 原生定时服务启动超时');
  }catch(error){child.kill();throw error;}
}
export async function deepseekAutomationRequest(operation:string,fields:Record<string,unknown>={}){
  const context=await host(operation!=='list');if(!context)return [];
  const response=await fetch(context.url+'/cmc/schedule',{method:'POST',headers:{'Content-Type':'application/json',Cookie:context.cookie,Origin:context.url},body:JSON.stringify({operation,...fields}),signal:AbortSignal.timeout(15000),redirect:'error'});
  const result=await response.json() as any;
  if(!response.ok||!result.ok)throw Error(result.error||'DSH 原生定时任务接口不可用');
  return result.value;
}
function recordSchedule(row:any):AutomationSchedule|undefined{
  if(row.kind==='at'||row.kind==='after')return {frequency:'ONCE',interval:1,at:Date.parse(row.scheduledAt)};
  if(row.kind==='every'){const hourly=row.everySeconds%3600===0;return {frequency:hourly?'HOURLY':'MINUTELY',interval:row.everySeconds/(hourly?3600:60)};}
  if(row.kind==='daily'||row.kind==='weekly')return {frequency:row.kind==='daily'?'DAILY':'WEEKLY',interval:1,hour:Number(row.time.split(':')[0]),minute:Number(row.time.split(':')[1]),...(row.kind==='weekly'?{days:row.weekdays.map((day:number)=>['MO','TU','WE','TH','FR','SA','SU'][day-1])}:{})};
}
export function deepseekAutomationView(row:any){
  const schedule=recordSchedule(row);
  return {id:'deepseek:'+row.id,name:row.title,prompt:row.prompt,status:row.status==='active'?'ACTIVE':'PAUSED',kind:'heartbeat',threadId:'deepseek-'+row.sessionId,
    threadTitle:'',threadPath:'',rrule:schedule?automationRule(schedule):row.expression||row.scheduledAt,
    nextRunAt:row.status==='active'?Date.parse(row.scheduledAt):null,lastRunAt:row.lastDelivery?.deliveredAt?Date.parse(row.lastDelivery.deliveredAt):null,ended:row.status==='inactive',
    updatedAt:Date.parse(row.createdAt)||0,harness:'deepseek',scheduler:'native',canPause:false,timeZone:row.timeZone||Intl.DateTimeFormat().resolvedOptions().timeZone};
}
function selector(schedule:AutomationSchedule){
  if(schedule.frequency==='ONCE')return {at:new Date(schedule.at!).toISOString()};
  const time=`${String(schedule.hour??0).padStart(2,'0')}:${String(schedule.minute??0).padStart(2,'0')}:00`,time_zone=Intl.DateTimeFormat().resolvedOptions().timeZone;
  if(schedule.frequency==='MINUTELY'||schedule.frequency==='HOURLY')return {every_seconds:schedule.interval*(schedule.frequency==='MINUTELY'?60:3600)};
  if(schedule.interval!==1)throw Error('DSH 原生按天或周的任务暂不支持多周期，请选择每天、工作日或每周');
  if(schedule.frequency==='DAILY')return {daily:{time,time_zone}};
  return {weekly:{time,time_zone,weekdays:schedule.days!.map(day=>['MO','TU','WE','TH','FR','SA','SU'].indexOf(day)+1)}};
}
export async function saveDeepseekAutomation(id:string|undefined,edit:any,sessionId?:string){
  if(edit.status)throw Error('DSH 原生任务没有暂停接口，可在 DSH 中删除任务');
  let row:any;
  if(!id){
    if(!sessionId||!edit.schedule)throw Error('请选择 DSH 会话并设置运行时间');
    const result=await deepseekAutomationRequest('create',{sessionId,task:{title:edit.name,prompt:edit.prompt,...selector(edit.schedule)}});
    if(result.code)throw Error(result.message||result.code);row={...result,sessionId,status:'active'};
  }else{
    const current=(await deepseekAutomationRequest('list')).find((row:any)=>row.id===id);if(!current)throw Error('DSH 原生任务不存在');
    if(edit.threadId&&edit.threadId!=='deepseek-'+current.sessionId)throw Error('DSH 原生任务不能改绑会话');
    const {sessionId,status,lastDelivery,...expected}=current;
    const selection=edit.schedule?selector(edit.schedule):undefined;
    const change=selection?('at' in selection?{kind:'at',at:selection.at}:'every_seconds' in selection?{kind:'every',every_seconds:selection.every_seconds}:'daily' in selection?{kind:'daily',daily:selection.daily}:{kind:'weekly',weekly:selection.weekly}):undefined;
    const result=await deepseekAutomationRequest('update',{task:{id,sessionId,expected,...(edit.name!==undefined?{title:edit.name}:{}),...(edit.prompt!==undefined?{prompt:edit.prompt}:{}),...(change?{change}:{})}});
    if(!result.record)throw Error(result.message||'任务已改变，请刷新后再编辑');row={...result.record,sessionId,status};
  }
  return deepseekAutomationView(row);
}
