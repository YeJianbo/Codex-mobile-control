// Runs under the installed ZCode Electron runtime, which owns ASAR module loading.
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {zcodeAutomationExecutions,zcodeBoundAutomationTask} from './zcodeAutomationExecution.js';

let repo:any;
let lock:Awaited<ReturnType<typeof fs.open>>|undefined,lockPath:string|undefined;
try{
  let input='';for await(const chunk of process.stdin){input+=chunk;if(input.length>1024*1024)throw Error('任务配置过大');}
  const request=JSON.parse(input),directory=path.join(request.archive,'out','host');
  let Repo:any;
  for(const entry of await fs.readdir(directory)){
    if(!/^chunk-[\w-]+\.js$/.test(entry))continue;
    const file=path.join(directory,entry),source=await fs.readFile(file,'utf8');
    if(!source.includes('"AutomationRepo"'))continue;
    const module=await import(pathToFileURL(file).href);
    Repo=Object.values(module).find((value:any)=>typeof value==='function'&&value.name==='AutomationRepo');
    if(Repo)break;
  }
  if(!Repo)throw Error('当前 ZCode 版本没有可接入的原生定时任务接口');
  repo=new Repo(request.database,1000);
  await repo.ensureReady();
  let result:any;
  if(request.operation==='list')result=zcodeAutomationExecutions(await repo.list(),repo.getDatabase(),request.sessionDatabase||path.resolve(path.dirname(request.database),'..','cli','db','db.sqlite'));
  else if(request.operation==='enqueue-subagent'){
    if(typeof request.requestId!=='string'||!/^[\w-]{1,160}$/.test(request.requestId))throw Error('子任务请求 ID 无效');
    let previous=(await repo.list()).find((row:any)=>row.title==='CMC subagent '+request.requestId);
    if(!previous){
      lockPath=request.database+'.subagent-'+request.requestId+'.lock';lock=await fs.open(lockPath,'wx');
      previous=(await repo.list()).find((row:any)=>row.title==='CMC subagent '+request.requestId);
    }
    if(previous){
      if(previous.targetTaskId!==request.task.targetTaskId||previous.prompt!==request.task.prompt||JSON.stringify(previous.modelSelection)!==JSON.stringify(request.task.modelSelection)||previous.mode!==request.task.mode)throw Error('子任务请求 ID 已用于其他派发');
      result=previous;
    }else result=await repo.create(request.task,request.timing);
  }else if(request.operation==='cancel-subagent'){
    const db=repo.getDatabase();db.exec('BEGIN IMMEDIATE');
    try{
      const row=db.prepare('SELECT * FROM automations WHERE automation_id=? AND target_task_id IS ?').get(request.id,request.sessionId??null);
      if(!row||!row.title.startsWith('CMC subagent '))throw Error('原生子任务不存在');
      const run=db.prepare('SELECT 1 FROM automation_runs WHERE automation_id=? LIMIT 1').get(request.id);
      if(run||row.running||row.dispatch_status!=='idle')result={cancelled:false};
      else{
        db.prepare("UPDATE automations SET enabled=0,lifecycle_status='paused',updated_at=? WHERE automation_id=?").run(Date.now(),request.id);
        result={cancelled:true};
      }
      db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }else if(request.operation==='run-now'){
    const db=repo.getDatabase();db.exec('BEGIN IMMEDIATE');
    try{
      const row=await repo.get(request.id);if(!row)throw Error('ZCode 定时任务不存在');
      if(row.updatedAt!==request.expectedUpdatedAt)throw Error('任务状态已改变，请刷新后重试');
      const [view]=zcodeAutomationExecutions([row],db,request.sessionDatabase);
      if(row.running||view.execution&&['queued','started','dispatched'].includes(view.execution.status))throw Error('任务已在派发或执行中，请勿重复运行');
      if(row.lifecycleStatus==='completed')throw Error('一次性任务已结束，请新建任务');
      // Move the next occurrence to now. The native scheduler owns claiming,
      // model resolution and delivery; never claim a run without its dispatcher.
      result=await repo.update(request.id,{}, {nextRunAt:Date.now(),lifecycleStatus:'active',resetRetry:true});
      db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }else if(request.operation==='save'){
    if(request.id){
      const existing=await repo.get(request.id);if(!existing)throw Error('ZCode 定时任务不存在');
      result=await repo.update(request.id,request.task,request.timing);
    }else result=await repo.create(zcodeBoundAutomationTask(request.task),request.timing);
  }else if(request.operation==='delete')result=await repo.delete(request.id);
  else throw Error('未知的定时任务操作');
  process.stdout.write(JSON.stringify({ok:true,result}));
}catch(error){process.stdout.write(JSON.stringify({ok:false,error:error instanceof Error?error.message:String(error)}));process.exitCode=1;}
finally{repo?.close();if(lock){await lock.close();await fs.unlink(lockPath!).catch(()=>{});}}
