import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {appHome} from './paths.js';
import {listAutomations,listAutomationTargets,saveAutomation,deleteAutomation,type AutomationEdit} from './automations.js';
import {automationRule,nextAutomationAt,type AutomationSchedule} from './automationSchedule.js';
import {threadAgent,type Agent} from './agentProtocol.js';
import {zcodeAutomationRequest,zcodeAutomationView,saveZcodeAutomation,zcodeAutomationModels,zcodeFailedDispatchesAsync,type ZcodeFailedDispatch} from './zcodeAutomations.js';
import {deepseekAutomationRequest,deepseekAutomationView,saveDeepseekAutomation} from './deepseekAutomations.js';
import {zcodeNativeSessions} from './zcodeNativeSessions.js';
import {deepseekNativeSessions} from './deepseekNativeSessions.js';
import type {ThreadRecord} from '../types.js';

export type AutomationHarness=Agent|'agy-desktop';
type ManagedTask={id:string;name:string;prompt:string;status:'ACTIVE'|'PAUSED'|'COMPLETED';threadId:string;harness:string;schedule:AutomationSchedule;anchor:number;nextRunAt:number;lastRunAt:number|null;updatedAt:number;lastError?:string;pendingRunAt?:number;nativeId?:string};
type Target=ThreadRecord&{model?:string;effort?:string;sessionId?:string};
type Options={threads:()=>ThreadRecord[]|Promise<ThreadRecord[]>;harnessOf?:(id:string)=>string;target:(id:string)=>Promise<Target|undefined>;run:(task:ManagedTask,requestId:string)=>Promise<void>;recoverNativeZcode?:(task:ZcodeFailedDispatch,requestId:string)=>Promise<void>};
export class HarnessAutomations{
  private tasks:ManagedTask[]=[];
  private timer?:ReturnType<typeof setInterval>;
  private chain=Promise.resolve();
  private loadError?:string;
  private nextNativeRecoveryAt=0;
  private nativeRecoveryAttempts=new Set<string>();
  private readonly manualRuns=new Map<string,{requestId:string;promise:Promise<any>;pending:boolean}>();
  private readonly file=path.join(appHome(),'harness-automations.json');
  constructor(private readonly options:Options){}
  private harnessForThread(id:string){return this.options.harnessOf?this.options.harnessOf(id):threadAgent(id);}
  private effectiveHarness(task:{threadId?:string;harness:string}){return task.threadId&&task.harness==='antigravity'?this.harnessForThread(task.threadId):task.harness;}
  async start(){
    try{
      const rows=JSON.parse(await fs.readFile(this.file,'utf8'));
      if(!Array.isArray(rows)||rows.some(task=>!task||!/^gateway-[\w-]+$/.test(task.id)||!['ACTIVE','PAUSED','COMPLETED'].includes(task.status)||!Number.isFinite(task.anchor)||!Number.isFinite(task.nextRunAt)))throw Error('定时任务配置格式无效');
      this.tasks=rows;
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')this.loadError=error instanceof Error?error.message:String(error);}
    this.syncTimer();
    // Restore only a DSH Host explicitly set up by a previous task creation.
    // CODEX_MOBILE_CONTROL_DSH_SCHEDULER_RESTORE=0 skips it: profiling an
    // isolated copy must not wake the real DeepSeek host.
    if(process.env.CODEX_MOBILE_CONTROL_DSH_SCHEDULER_RESTORE!=='0'){
      void deepseekAutomationRequest('list').catch(error=>console.warn('DSH native scheduler restore failed:',String(error)));
    }
  }
  private syncTimer(){
    if(!this.options.recoverNativeZcode&&!this.tasks.some(task=>task.status==='ACTIVE')){clearInterval(this.timer);this.timer=undefined;return;}
    if(this.timer)return;
    this.timer=setInterval(()=>{void this.serial(()=>this.tick()).catch(error=>console.warn('Scheduled task dispatch failed:',String(error)));},10000);this.timer.unref();
  }
  close(){clearInterval(this.timer);}
  private async serial<T>(work:()=>Promise<T>):Promise<T>{const next=this.chain.then(work);this.chain=next.then(()=>{},()=>{});return next;}
  private async persist(){
    await fs.mkdir(path.dirname(this.file),{recursive:true});const temporary=this.file+'.'+randomUUID()+'.tmp';
    try{await fs.writeFile(temporary,JSON.stringify(this.tasks),{mode:0o600});await fs.rename(temporary,this.file);}finally{await fs.unlink(temporary).catch(()=>{});}
  }
  private view(task:ManagedTask,target:ThreadRecord|undefined){return {...task,harness:this.effectiveHarness(task),ended:task.status==='COMPLETED',nextRunAt:task.status==='ACTIVE'?task.nextRunAt:null,kind:'heartbeat',rrule:automationRule(task.schedule),scheduler:'gateway',threadTitle:target?.title||'',threadPath:target?.projectPath||'',timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone};}
  async list(harness?:AutomationHarness){
    const sources=await Promise.allSettled([
      !harness||harness==='codex'?listAutomations():Promise.resolve([]),
      !harness||harness==='zcode'?zcodeAutomationRequest('list'):Promise.resolve([]),
      !harness||harness==='deepseek'?deepseekAutomationRequest('list'):Promise.resolve([]),
    ]);
    const targets=new Map((await this.options.threads()).map(thread=>[thread.id,thread]));
    const rows:any[]=this.tasks.filter(task=>!harness||this.effectiveHarness(task)===harness).map(task=>this.view(task,targets.get(task.threadId))),errors:{harness:string;message:string}[]=this.loadError?[{harness:'gateway',message:this.loadError}]:[];
    for(const [index,result] of sources.entries()){
      const sourceHarness=['codex','zcode','deepseek'][index];
      if(result.status==='rejected'){errors.push({harness:sourceHarness,message:result.reason instanceof Error?result.reason.message:String(result.reason)});continue;}
      const nativeThreads=result.value.length&&index>0?await (index===1?zcodeNativeSessions.list():deepseekNativeSessions.list()).catch(()=>[]):[];
      for(const value of result.value){if(index===0&&this.tasks.some(task=>task.nativeId===value.id))continue;const row=index===0?{...value,harness:'codex',scheduler:'native'}:index===1?zcodeAutomationView(value):deepseekAutomationView(value);
        if(index>0){const sourceId=index===1?value.targetTaskId:value.sessionId;const alias=nativeThreads.find(session=>session.sessionId===sourceId);if(alias)row.threadId=alias.thread.id;}
        const target=targets.get(row.threadId);rows.push({...row,threadTitle:target?.title||row.threadTitle,threadPath:target?.projectPath||row.threadPath});}
    }
    const models=harness==='zcode'?await zcodeAutomationModels().catch(error=>{errors.push({harness:'zcode',message:error.message});return [];}):[];
    return {automations:rows.sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)),errors,models};
  }
  async targets(query='',limit=60,harness?:AutomationHarness){
    const native=!harness||harness==='codex'?await listAutomationTargets(query,limit).catch(()=>({threads:[],hasMore:false})):{threads:[],hasMore:false};
    const needle=query.trim().toLocaleLowerCase().replaceAll('\\','/');
    const external=(await this.options.threads()).filter(row=>threadAgent(row.id)!=='codex'&&(!harness||this.harnessForThread(row.id)===harness)&&!row.subagent&&!row.readOnly&&!row.ephemeral&&row.source!=='cloudCodex')
      .filter(row=>!needle||[row.title,row.projectPath,row.id].some(value=>value?.replaceAll('\\','/').toLocaleLowerCase().includes(needle)))
      .map(row=>({id:row.id,title:row.title,projectPath:row.projectPath||'',harness:this.harnessForThread(row.id),updatedAt:row.updatedAt}));
    const rows=[...external,...native.threads.map(row=>({...row,harness:'codex',updatedAt:''}))].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
    return {threads:rows.slice(0,limit),hasMore:native.hasMore||rows.length>limit};
  }
  async save(id:string|undefined,edit:AutomationEdit){
    const existing=id?this.tasks.find(task=>task.id===id):undefined;
    if(edit.schedule?.frequency==='ONCE'&&edit.schedule.at!<=Date.now())throw Error('请选择未来的运行时间');
    const targetId=edit.threadId||existing?.threadId;
    const harness=id?.startsWith('zcode:')?'zcode':id?.startsWith('deepseek:')?'deepseek':id&&!existing?'codex':existing?this.effectiveHarness(existing):targetId?this.harnessForThread(targetId):'codex';
    if((edit.model!==undefined||edit.effort!==undefined)&&harness!=='zcode')throw Error('此执行器的定时任务使用会话模型');
    if(edit.threadId&&this.harnessForThread(edit.threadId)!==harness)throw Error('改绑会话需要保持相同执行器，请新建任务');
    if(harness==='codex'&&!existing&&edit.schedule?.frequency!=='ONCE')return {...await saveAutomation(id,edit),harness,scheduler:'native'};
    if(harness==='zcode'){
      const target=targetId?await this.options.target(targetId):undefined;
      const native=targetId?(await zcodeNativeSessions.list()).find(session=>session.thread.id===targetId):null;
      const saved=await saveZcodeAutomation(id?.slice('zcode:'.length),edit,target?{sessionId:native?.sessionId||target.sessionId||targetId!.slice(6),projectPath:target.projectPath||'',model:native?.model||target.model,effort:native?.effort||target.effort}:undefined);
      return {...saved,...(targetId?{threadId:targetId}:{})};
    }
    if(harness==='deepseek'){
      const target=targetId?await this.options.target(targetId):undefined;
      const native=targetId?(await deepseekNativeSessions.list()).find(session=>session.thread.id===targetId):null;
      const saved=await saveDeepseekAutomation(id?.slice('deepseek:'.length),edit,native?.sessionId||target?.sessionId||targetId?.slice('deepseek-'.length));
      return {...saved,...(targetId?{threadId:targetId}:{})};
    }
    if(this.loadError)throw Error('定时任务配置无法读取：'+this.loadError);
    return this.serial(async()=>{
      const previous=this.tasks;this.tasks=structuredClone(this.tasks);
      let original:Awaited<ReturnType<typeof listAutomations>>[number]|undefined;
      try{
      let task=id?this.tasks.find(task=>task.id===id):undefined;
      if(id&&!task&&harness==='codex'&&edit.schedule?.frequency==='ONCE'){
        original=(await listAutomations()).find(row=>row.id===id);
        if(!original)throw Error('定时任务不存在');
        if(original.kind!=='heartbeat')throw Error('请为一次性任务选择已有会话并新建任务');
        edit={name:original.name,prompt:original.prompt,threadId:original.threadId,status:original.status,...edit};
        // Pause the native source before persisting its gateway replacement.
        await saveAutomation(id,{status:'PAUSED'});
      }
      if(!task){
        if(id&&!original)throw Error('定时任务不存在');
        if(!edit.threadId||!edit.name||!edit.prompt||!edit.schedule)throw Error('请选择会话并填写任务内容和时间');
        if(!await this.options.target(edit.threadId))throw Error('目标会话不存在');
        const now=Date.now();task={id:'gateway-'+randomUUID(),name:edit.name,prompt:edit.prompt,status:edit.status||'ACTIVE',threadId:edit.threadId,harness,schedule:edit.schedule,anchor:now,nextRunAt:nextAutomationAt(edit.schedule,now,now),lastRunAt:null,updatedAt:now,...(original?{nativeId:original.id}:{})};this.tasks.push(task);
      }
      if(task.status==='COMPLETED')throw Error('一次性任务已结束，请新建任务');
      if(edit.threadId&&this.harnessForThread(edit.threadId)!==this.effectiveHarness(task))throw Error('改绑会话需要保持相同执行器');
      if(edit.threadId&&!await this.options.target(edit.threadId))throw Error('目标会话不存在');
      if(edit.name!==undefined)task.name=edit.name;if(edit.prompt!==undefined)task.prompt=edit.prompt;if(edit.status)task.status=edit.status;if(edit.threadId)task.threadId=edit.threadId;
      if(edit.schedule){task.schedule=edit.schedule;task.anchor=Date.now();task.nextRunAt=nextAutomationAt(task.schedule,task.anchor,task.anchor);task.pendingRunAt=undefined;}
      else if(edit.status==='ACTIVE'&&task.schedule.frequency==='ONCE'&&task.nextRunAt<=Date.now())throw Error('运行时间已过，请重新设置日期和时间');
      else if(edit.status==='ACTIVE'&&task.nextRunAt<Date.now())task.nextRunAt=nextAutomationAt(task.schedule,task.anchor);
      const target=(await this.options.threads()).find(thread=>thread.id===task.threadId);
      task.updatedAt=Date.now();await this.persist();this.syncTimer();return this.view(task,target);
      }catch(error){this.tasks=previous;if(original)await saveAutomation(original.id,{status:original.status}).catch(restore=>console.error('原生定时任务恢复失败',String(restore)));throw error;}
    });
  }
  async delete(id:string){
    if(id.startsWith('zcode:')){await zcodeAutomationRequest('delete',{id:id.slice(6)});return;}
    if(id.startsWith('deepseek:')){const row=(await deepseekAutomationRequest('list')).find((row:any)=>row.id===id.slice(9));if(!row)throw Error('定时任务不存在');await deepseekAutomationRequest('delete',{id:row.id,sessionId:row.sessionId});return;}
    if(!id.startsWith('gateway-')){await deleteAutomation(id);return;}
    if(this.loadError)throw Error('定时任务配置无法读取：'+this.loadError);
    await this.serial(async()=>{const previous=this.tasks;const task=this.tasks.find(task=>task.id===id);if(task?.nativeId)await deleteAutomation(task.nativeId);this.tasks=this.tasks.filter(task=>task.id!==id);try{await this.persist();this.syncTimer();}catch(error){this.tasks=previous;throw error;}});
  }
  async runNow(id:string,requestId:string,expectedUpdatedAt:number){
    const pending=this.manualRuns.get(id);
    if(pending){if(pending.requestId===requestId)return pending.promise;if(pending.pending)throw Error('任务正在派发，请刷新后查看执行状态');}
    const promise=this.serial(async()=>{
      if(id.startsWith('zcode:')){
        const row=await zcodeAutomationRequest('run-now',{id:id.slice(6),expectedUpdatedAt});
        return {automation:zcodeAutomationView(row),status:'scheduled',message:'已交给 ZCode 原生调度，请查看本次执行状态'};
      }
      const storedTask=id.startsWith('gateway-')?this.tasks.find(task=>task.id===id):undefined;
      const harness=id.startsWith('deepseek:')?'deepseek':storedTask?this.effectiveHarness(storedTask) as AutomationHarness:'codex';
      const {automations}=await this.list(harness);
      const task=automations.find(row=>row.id===id);if(!task)throw Error('定时任务不存在');
      if(task.updatedAt!==expectedUpdatedAt)throw Error('任务状态已改变，请刷新后重试');
      if(task.ended)throw Error('一次性任务已结束，请新建任务');
      if(!task.threadId)throw Error('此任务没有绑定执行会话，请在原生客户端立即执行');
      const target=await this.options.target(task.threadId);if(!target)throw Error('目标会话不存在');
      if(target.status==='running')throw Error('目标会话正在执行，请等待当前轮完成');
      const now=Date.now();
      await this.options.run({...task,nextRunAt:now,pendingRunAt:now},`schedule:manual:${id}:${requestId}`);
      return {status:'dispatched',message:'已发送到执行会话',automation:task};
    });
    const entry={requestId,promise,pending:true};this.manualRuns.set(id,entry);
    try{return await promise;}
    catch(error){if(this.manualRuns.get(id)?.promise===promise)this.manualRuns.delete(id);throw error;}
    finally{entry.pending=false;while(this.manualRuns.size>256){const oldest=[...this.manualRuns].find(([,value])=>!value.pending);if(!oldest)break;this.manualRuns.delete(oldest[0]);}}
  }
  private async tick(){
    for(const task of this.tasks){
      if(task.status!=='ACTIVE'||task.nextRunAt>Date.now()&&!task.pendingRunAt)continue;
      const target=await this.options.target(task.threadId);
      if(!target){task.lastError='目标会话不存在';task.status='PAUSED';await this.persist();continue;}
      if(target.status==='running')continue;
      const scheduledAt=task.pendingRunAt||task.nextRunAt;
      task.pendingRunAt=scheduledAt;await this.persist();
      let succeeded=false;
      try{
        await this.options.run(task,`schedule:${task.id}:${scheduledAt}`);
        task.lastRunAt=Date.now();task.lastError=undefined;succeeded=true;
      }catch(error){task.lastError=error instanceof Error?error.message:String(error);}
      task.pendingRunAt=undefined;
      if(task.schedule.frequency==='ONCE')task.status=succeeded?'COMPLETED':'PAUSED';
      else task.nextRunAt=nextAutomationAt(task.schedule,task.anchor);
      task.updatedAt=Date.now();await this.persist();
    }
    if(this.options.recoverNativeZcode&&Date.now()>=this.nextNativeRecoveryAt){
      this.nextNativeRecoveryAt=Date.now()+30000;
      for(const task of await zcodeFailedDispatchesAsync()){
        if(this.nativeRecoveryAttempts.has(task.runId))continue;
        const key=(value:string)=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
        // A desktop or manual direct turn may already be working on this scope.
        if((await this.options.threads()).some(thread=>thread.projectPath&&key(thread.projectPath)===key(task.workspacePath)&&thread.status==='running'))continue;
        this.nativeRecoveryAttempts.add(task.runId);
        try{await this.options.recoverNativeZcode(task,`zcode-recovery:${task.runId}`);}
        catch(error){console.warn('ZCode native dispatch recovery failed:',String(error));}
      }
      // Receipts persist across restarts; this set only bounds attempts per scan window.
      if(this.nativeRecoveryAttempts.size>200)this.nativeRecoveryAttempts=new Set([...this.nativeRecoveryAttempts].slice(-100));
    }
    this.syncTimer();
  }
}
