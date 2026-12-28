import path from 'node:path';
import {rustReadSync} from './rustSync.js';

type Row=Record<string,any>;
export function zcodeBoundAutomationTask(task:Row){
  const {workspacePath}=task;
  // The native host registers Windows projects using backslashes and routes
  // model requests by the stored workspace key.
  if(process.platform==='win32'&&typeof workspacePath==='string'&&path.isAbsolute(workspacePath)
    &&(!task.locationKind||task.locationKind==='local')&&(!task.hostId||task.hostId==='local')){
    task={...task,workspacePath:path.resolve(workspacePath)};
  }
  // Existing gateway processes may still send the former hard-coded default.
  if(task.targetTaskId&&task.mode==='build'){const {mode,...inherited}=task;return inherited;}
  return task;
}
export function zcodeExecutionState(run?:Row,input?:Row,turn?:Row){
  if(!run)return undefined;
  const state=(status:string,label:string,error?:string)=>({status,label,runId:run.run_id,...(error?{error}:{})});
  // Queue evidence is authoritative; native runs can already say "running" on admission.
  if(input?.status==='cancelled')return state('cancelled','已取消');
  if(input?.status==='admitted')return state('queued','排队中');
  if(['failed','error'].includes(turn?.status))return state('failed','执行失败',run.error||undefined);
  if(['cancelled','interrupted'].includes(turn?.status))return state('cancelled','已中断');
  if(turn?.status==='completed')return state('completed','已完成');
  if(run.dispatch_status==='failed_to_dispatch')return state('failed','派发失败',run.error||undefined);
  if(['failed','error'].includes(run.outcome)||run.dispatch_status==='failed')return state('failed','执行失败',run.error||undefined);
  if(['cancelled','skipped'].includes(run.outcome))return state(run.outcome,run.outcome==='skipped'?'已跳过':'已取消');
  if(input?.status==='promoted'||input?.promoted_message_id)return state('started','已开始');
  if(run.outcome==='completed')return state('completed','已完成');
  return state('dispatched','已投递，执行状态待确认');
}

/** Bounded indexed lookups; never decode a transcript or use a previous session outcome. */
export function zcodeAutomationExecutions(rows:Row[],runs:{prepare:(sql:string)=>{get:(id:string)=>unknown}},sessionFile?:string){
  const latest=runs.prepare('SELECT * FROM automation_runs WHERE automation_id=? ORDER BY created_at DESC,run_id DESC LIMIT 1');
  const latestRuns=rows.map(row=>latest.get(row.automationId) as Row|undefined);
  let evidence:Array<{input?:Row;turn?:Row}|null>=[];
  if(sessionFile){
    try{
      const res=rustReadSync<{results?:Array<{input?:Row;turn?:Row}|null>}>('zcode_sqlite',{
        mode:'session_evidence',
        sessionFile,
        items:latestRuns.map(run=>({runId:run?.run_id??'',sessionId:run?.session_id??''})),
      });
      evidence=res?.results??[];
    }catch{/* Older native schemas still retain the dispatch evidence. */}
  }
  return rows.map((row,idx)=>{
    const run=latestRuns[idx];
    const hit=evidence[idx];
    return {...row,execution:zcodeExecutionState(run,hit?.input??undefined,hit?.turn??undefined)};
  });
}
