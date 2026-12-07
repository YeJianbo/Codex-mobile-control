import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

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
export function zcodeAutomationExecutions(rows:Row[],runs:DatabaseSync,sessionFile?:string){
  let sessions:DatabaseSync|undefined;
  try{
    if(sessionFile){try{sessions=new DatabaseSync(sessionFile,{readOnly:true});sessions.exec('PRAGMA busy_timeout=100');}catch{sessions?.close();sessions=undefined;}}
    const latest=runs.prepare('SELECT * FROM automation_runs WHERE automation_id=? ORDER BY created_at DESC,run_id DESC LIMIT 1');
    return rows.map(row=>{
      const run=latest.get(row.automationId) as Row|undefined;
      let input:Row|undefined,turn:Row|undefined;
      if(run&&sessions){try{
        input=sessions.prepare('SELECT status,promoted_message_id FROM session_input WHERE id=? AND session_id=?').get('queue_'+run.run_id,run.session_id) as Row|undefined;
        if(input?.promoted_message_id){
          const message=sessions.prepare('SELECT data FROM message WHERE id=? AND session_id=?').get(input.promoted_message_id,run.session_id) as Row|undefined;
          const turnId=message&&JSON.parse(message.data)?.anchor?.turnId;
          if(turnId)turn=sessions.prepare('SELECT status FROM turn_usage WHERE session_id=? AND turn_id=?').get(run.session_id,turnId) as Row|undefined;
        }
      }catch{/* Older native schemas still retain the dispatch evidence. */}}
      return {...row,execution:zcodeExecutionState(run,input,turn)};
    });
  }finally{sessions?.close();}
}
