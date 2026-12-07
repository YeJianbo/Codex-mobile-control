import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execa} from 'execa';
import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import {findAgentExecutable} from './agentExecutable.js';
import type {AgentExecutable} from './agentExecutable.js';
import {zcodeHome,zcodeEnvironment} from './zcodeAccount.js';
import {automationRule,zcodeSchedule,nextAutomationAt,type AutomationSchedule} from './automationSchedule.js';

export type ZcodeFailedDispatch={automationId:string;runId:string;prompt:string;workspacePath:string;modelSelection:{providerId:string;modelId:string;options:{reasoningLevel:string}};mode:'yolo'|'edit'|'build'|'plan'};

/** Only recover a terminal pre-dispatch selection failure, never an uncertain send. */
export function zcodeFailedDispatches(now=Date.now()):ZcodeFailedDispatch[]{
  const file=path.join(zcodeHome(),'v2','tasks-index.sqlite');
  if(!existsSync(file))return [];
  const db=new DatabaseSync(file,{readOnly:true});
  const sessionFile=path.join(process.env.ZCODE_STORAGE_DIR||path.join(zcodeHome(),'cli'),'db','db.sqlite');
  let sessions:DatabaseSync|undefined;
  try{
    if(existsSync(sessionFile))sessions=new DatabaseSync(sessionFile,{readOnly:true});
    const rows=db.prepare(`SELECT a.automation_id,a.prompt,a.workspace_path,a.model_selection,a.mode,r.run_id,r.created_at
      FROM automation_runs r JOIN automations a ON a.automation_id=r.automation_id
      WHERE r.dispatch_status='failed_to_dispatch' AND r.session_id IS NULL AND r.outcome IS NULL
        AND r.model_selection IS NULL
        AND r.error='Automation 模型选择不可用，请重新选择模型与思考档位'
        AND r.updated_at>=? AND r.updated_at<=? AND a.running=0 AND a.enabled=0
        AND a.target_task_id IS NULL
        AND a.location_kind='local' AND (a.host_id IS NULL OR a.host_id='local')
        AND a.bot_delivery_target IS NULL AND (a.additional_directories IS NULL OR a.additional_directories='[]')
        AND a.lifecycle_status='failed' AND a.updated_at<=r.updated_at
        AND NOT EXISTS(SELECT 1 FROM automation_runs newer WHERE newer.automation_id=r.automation_id AND newer.created_at>r.created_at)
      ORDER BY r.updated_at DESC LIMIT 20`).all(now-20*60*1000,now) as any[];
    return rows.flatMap(row=>{
      let selection:any;try{selection=JSON.parse(row.model_selection);}catch{return [];}
      // No implicit model, effort or access-mode fallback at this boundary.
      if(![selection?.providerId,selection?.modelId,selection?.options?.reasoningLevel,row.prompt,row.workspace_path].every(value=>typeof value==='string'&&value.trim())||!['yolo','edit','build','plan'].includes(row.mode))return [];
      // A manual alternate-channel submission may exist despite the failed native run.
      if(sessions?.prepare('SELECT 1 FROM input_history h JOIN session s ON s.id=h.session_id WHERE h.time_created>=? AND s.directory=? AND instr(h.text,?)>0 LIMIT 1').get(row.created_at,row.workspace_path,row.prompt))return [];
      return [{automationId:row.automation_id,runId:row.run_id,prompt:row.prompt,workspacePath:row.workspace_path,modelSelection:selection,mode:row.mode}];
    });
  }finally{sessions?.close();db.close();}
}

export async function zcodeAutomationModels(){
  const executable=await findAgentExecutable('zcode');let cli=executable.args?.[0]||executable.command;
  if(/\.(cmd|bat)$/i.test(cli)){
    const body=await fs.readFile(cli,'utf8');cli=[...body.matchAll(/"([^"\r\n]+\.(?:cjs|js))"/gi)].map(match=>match[1]).find(file=>/zcode/i.test(file))||cli;
  }
  const env=await zcodeEnvironment(cli);
  const [builtin,settings]=await Promise.all([fs.readFile(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,'utf8').then(JSON.parse),fs.readFile(path.join(zcodeHome(),'v2','setting.json'),'utf8').then(JSON.parse)]);
  // Future schedules must be configurable before time-limited entitlements open.
  // These choices stay local to the task editor and never enter the live picker.
  return (builtin.config?.providerConfigRules?.providerRules||[]).flatMap((rule:any)=>{
    if(rule.config?.access?.accountType!==settings.providerFamilyDomain||!['start-plan','individual-coding-plan','team-coding-plan'].includes(rule.config.access.mode))return [];
    if(rule.config.access.mode==='team-coding-plan'&&settings.providerFamilyConnectionSelections?.[settings.providerFamilyDomain]?.kind!=='team-coding-plan')return [];
    return (rule.config.builtinModelIds||[]).map((model:string)=>{
      let levels:string[]=[];
      for(const entry of builtin.config?.modelConfigRules?.modelRules||[]){
        try{if(new RegExp(entry.modelMatch,'i').test(model)&&entry.config?.optionSpecs?.reasoningLevel?.values)levels=entry.config.optionSpecs.reasoningLevel.values;}catch{/* Ignore unsupported native match rules. */}
      }
      return {model:`zcode::${encodeURIComponent(rule.providerId)}/${encodeURIComponent(model)}`,harness:'zcode',displayName:model,shortName:model,providerId:rule.providerId,providerName:rule.providerName||rule.providerId,
        supportedReasoningEfforts:levels.map(reasoningEffort=>({reasoningEffort})),defaultReasoningEffort:levels.includes('high')?'high':levels[0]||''};
    });
  });
}

let listRevision=0;
let listCache:{key:string;at:number;rows:any[]}|undefined;
let listReading:{key:string;revision:number;promise:Promise<any>}|undefined;
export async function zcodeAutomationRequest(operation:string,fields:Record<string,unknown>={},configuredExecutable?:AgentExecutable){
  const key=JSON.stringify([configuredExecutable,zcodeHome(),process.env.ZCODE_STORAGE_DIR]);
  if(operation==='list'){
    if(listCache?.key===key&&Date.now()-listCache.at<3000)return structuredClone(listCache.rows);
    if(listReading?.key===key&&listReading.revision===listRevision)return structuredClone(await listReading.promise);
  }else{listRevision++;listCache=undefined;}
  const revision=listRevision;
  const execute=async()=>{
  let executable;try{executable=configuredExecutable??await findAgentExecutable('zcode');}catch(error){if(operation==='list'&&/^未找到 /.test(String(error instanceof Error?error.message:error)))return [];throw error;}
  let cli=executable.args?.[0]||executable.command;
  if(/\.(cmd|bat)$/i.test(cli)){
    const body=await fs.readFile(cli,'utf8');
    cli=[...body.matchAll(/"([^"\r\n]+\.(?:cjs|js))"/gi)].map(match=>match[1]).find(file=>/zcode/i.test(file))||cli;
  }
  const candidates=[path.resolve(path.dirname(cli),'..'),path.join(path.dirname(cli),'resources')];
  let resources='';for(const candidate of candidates)if(await fs.stat(path.join(candidate,'app.asar')).then(()=>true).catch(()=>false)){resources=candidate;break;}
  if(!resources)throw Error('无法定位 ZCode 原生定时任务组件');
  const root=path.dirname(resources);
  const binary=process.platform==='win32'?path.join(root,'ZCode.exe'):process.execPath;
  const database=path.join(zcodeHome(),'v2','tasks-index.sqlite');
  if(operation==='list'&&!await fs.stat(database).then(()=>true).catch(()=>false))return [];
  const child=await execa(binary,[fileURLToPath(new URL('./zcodeAutomationWorker.js',import.meta.url))],{
    input:JSON.stringify({archive:path.join(resources,'app.asar'),database,sessionDatabase:path.join(process.env.ZCODE_STORAGE_DIR||path.join(zcodeHome(),'cli'),'db','db.sqlite'),operation,...fields}),
    env:{ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,reject:false,timeout:15000,maxBuffer:4*1024*1024,
  });
  let result:any;try{result=JSON.parse(child.stdout);}catch{throw Error('ZCode 原生定时任务接口没有返回有效结果');}
  if(!result.ok)throw Error(result.error||'ZCode 定时任务操作失败');
  return result.result;
  };
  const promise=execute(),reading={key,revision,promise};
  if(operation==='list')listReading=reading;
  try{
    const result=await promise;
    if(operation==='list'&&revision===listRevision)listCache={key,at:Date.now(),rows:structuredClone(result)};
    return result;
  }finally{
    if(listReading===reading)listReading=undefined;
    if(operation!=='list'){listRevision++;listCache=undefined;}
  }
}
export function zcodeAutomationView(row:any){
  const frequencies:Record<string,AutomationSchedule['frequency']>={minute:'MINUTELY',hourly:'HOURLY',daily:'DAILY',weekly:'WEEKLY'};
  const rule=row.scheduleRule,frequency=frequencies[rule?.unit];
  let rrule=row.cronExpr;
  if(row.recurring===false&&Number.isFinite(row.nextRunAt??row.lastRunAt))rrule=automationRule({frequency:'ONCE',interval:1,at:row.nextRunAt??row.lastRunAt});
  if(frequency){const calendar=frequency==='DAILY'||frequency==='WEEKLY';rrule=automationRule({frequency,interval:rule.interval,
    ...(calendar?{hour:rule.hour,minute:rule.minute}:{}),...(frequency==='WEEKLY'?{days:(rule.weekdays||[1]).map((day:number)=>['MO','TU','WE','TH','FR','SA','SU'][day-1])}: {})});}
  const selection=row.modelSelection;
  return {id:'zcode:'+row.automationId,name:row.title,prompt:row.prompt,status:row.enabled&&row.lifecycleStatus==='active'?'ACTIVE':'PAUSED',ended:row.lifecycleStatus==='completed',
    kind:row.targetTaskId?'heartbeat':'cron',threadId:row.targetTaskId?'zcode-'+row.targetTaskId:'',threadTitle:row.title,threadPath:row.workspacePath||'',
    rrule,nextRunAt:row.enabled&&row.lifecycleStatus==='active'?row.nextRunAt??null:null,lastRunAt:row.lastRunAt??null,updatedAt:row.updatedAt||0,
    model:selection?`zcode::${encodeURIComponent(selection.providerId)}/${encodeURIComponent(selection.modelId)}`:'',effort:selection?.options?.reasoningLevel||'',
    harness:'zcode',scheduler:'native',lastError:row.lastError||row.execution?.error||'',execution:row.execution,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone};
}
export function zcodeAutomationSelection(model:string,effort?:string){
  if(!model.startsWith('zcode::'))throw Error('请选择 ZCode 模型');
  const ref=model.slice(7),slash=ref.indexOf('/');
  if(slash<=0||slash===ref.length-1)throw Error('ZCode 模型编号无效');
  const providerId=decodeURIComponent(ref.slice(0,slash)),modelId=decodeURIComponent(ref.slice(slash+1));
  return {providerId,modelId,...(effort?{options:{reasoningLevel:effort}}:{})};
}
export async function saveZcodeAutomation(id:string|undefined,edit:any,target?:{sessionId:string;projectPath:string;model?:string;effort?:string},request=zcodeAutomationRequest){
  const task:any={...(edit.name!==undefined?{title:edit.name}:{}),...(edit.prompt!==undefined?{prompt:edit.prompt}:{})};
  let timing:any={};
  if(edit.schedule){const schedule=zcodeSchedule(edit.schedule);Object.assign(task,{cronExpr:schedule.cronExpr,scheduleRule:schedule.scheduleRule,scheduleEditedByUser:true,recurring:edit.schedule.frequency!=='ONCE',maxRuns:edit.schedule.frequency==='ONCE'?1:null});timing.nextRunAt=schedule.nextRunAt;}
  if(!id){
    if(!target?.projectPath||!target.sessionId||!edit.schedule)throw Error('请选择 ZCode 会话并设置运行时间');
    // A bound task inherits its session's access mode; dispatch must not reset it.
    Object.assign(task,{workspacePath:target.projectPath,targetTaskId:target.sessionId});
    if(target.model)task.modelSelection=zcodeAutomationSelection(target.model,target.effort);
  }else if(edit.threadId)throw Error('ZCode 原生任务不能改绑会话，请在目标会话新建任务');
  if(edit.effort!==undefined&&!edit.model)throw Error('请同时选择定时任务的模型');
  if(edit.model)task.modelSelection=zcodeAutomationSelection(edit.model,edit.effort);
  if(edit.status)timing.lifecycleStatus=edit.status==='ACTIVE'?'active':'paused';
  if(timing.lifecycleStatus==='active'&&!edit.schedule){
    const row=(await request('list')).find((row:any)=>row.automationId===id);
    if(!row)throw Error('ZCode 定时任务不存在');
    if(row.lifecycleStatus==='completed')throw Error('一次性任务已结束，请新建任务');
    const view=zcodeAutomationView(row);if(!view.nextRunAt||view.nextRunAt<Date.now()){
      const r=row.scheduleRule;if(!r)throw Error('请重新设置运行时间后启用任务');
      const frequency=({minute:'MINUTELY',hourly:'HOURLY',daily:'DAILY',weekly:'WEEKLY'} as any)[r.unit];
      const calendar=['DAILY','WEEKLY'].includes(frequency);
      timing.nextRunAt=nextAutomationAt({frequency,interval:r.interval,...(calendar?{hour:r.hour,minute:r.minute}:{}),...(frequency==='WEEKLY'?{days:(r.weekdays||[1]).map((d:number)=>['MO','TU','WE','TH','FR','SA','SU'][d-1])}: {})},r.anchorAt||row.createdAt);
    }
  }
  return zcodeAutomationView(await request('save',{id,task,timing}));
}
