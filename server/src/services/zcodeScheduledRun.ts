import path from 'node:path';
import {existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {zcodeHome} from './zcodeAccount.js';
import {zcodeExecutionState} from './zcodeAutomationExecution.js';
import {zcodeAutomationRequest,zcodeAutomationSelection} from './zcodeAutomations.js';
import type {AgentExecutable} from './agentExecutable.js';

type Row=Record<string,any>;
export type ZcodeScheduledSnapshot={status:string;label:string;sessionId?:string;turnId?:string;parts:Row[];cursor?:{at:number;id:string};drained?:boolean;error?:string;usage?:Row;result?:string};
/** A native run's promoted input identifies this round, never the session's
 * previous outcome. Reads are bounded and use the existing native databases. */
export function readZcodeScheduledRun(automationId:string,sessionId:string|undefined,cursor={at:0,id:''},files={runs:path.join(zcodeHome(),'v2','tasks-index.sqlite'),sessions:path.join(process.env.ZCODE_STORAGE_DIR||path.join(zcodeHome(),'cli'),'db','db.sqlite')}):ZcodeScheduledSnapshot{
  if(!existsSync(files.runs)||!existsSync(files.sessions))throw Error('ZCode 原生任务数据库不可用');
  const runs=new DatabaseSync(files.runs,{readOnly:true});let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(files.sessions,{readOnly:true});runs.exec('PRAGMA busy_timeout=100');db.exec('PRAGMA busy_timeout=100; BEGIN');
    const run=runs.prepare('SELECT * FROM automation_runs WHERE automation_id=? ORDER BY created_at DESC,run_id DESC LIMIT 1').get(automationId) as Row|undefined;
    if(!run)return {status:'scheduled',label:'已调度',parts:[]};
    if(sessionId&&run.session_id&&run.session_id!==sessionId)throw Error('ZCode 定时任务派发到了不同会话');
    sessionId=run.session_id||sessionId;
    if(!sessionId){const state=zcodeExecutionState(run)!;return {...state,...(state.status==='completed'?{status:'dispatched',label:'已投递，执行状态待确认'}:{}),parts:[]};}
    const input=db.prepare('SELECT status,promoted_message_id FROM session_input WHERE id=? AND session_id=?').get('queue_'+run.run_id,sessionId) as Row|undefined;
    const message=input?.promoted_message_id?db.prepare('SELECT data FROM message WHERE id=? AND session_id=?').get(input.promoted_message_id,sessionId) as Row|undefined:undefined;
    const turnId=message&&JSON.parse(message.data)?.anchor?.turnId;
    const turn=turnId?db.prepare('SELECT * FROM turn_usage WHERE session_id=? AND turn_id=?').get(sessionId,turnId) as Row|undefined:undefined;
    const state=zcodeExecutionState(run,input,turn)!;
    if(!turnId)return {...state,sessionId,...(state.status==='completed'?{status:'dispatched',label:'已投递，执行状态待确认'}:{}),parts:[]};
    const parts=db.prepare(`SELECT p.id,p.time_updated,p.data FROM part p JOIN message m ON m.id=p.message_id AND m.session_id=p.session_id
      WHERE p.session_id=? AND json_extract(m.data,'$.anchor.turnId')=? AND json_extract(m.data,'$.role')='assistant'
      AND (p.time_updated>? OR (p.time_updated=? AND p.id>?)) ORDER BY p.time_updated,p.id LIMIT 128`).all(sessionId,turnId,cursor.at,cursor.at,cursor.id) as Row[];
    const last=parts.at(-1);
    const usage=turn?{input_tokens:turn.input_tokens,output_tokens:turn.output_tokens,total_tokens:turn.computed_total_tokens,thinking_tokens:turn.reasoning_tokens,cache_read_input_tokens:turn.cache_read_input_tokens,cache_creation_input_tokens:turn.cache_creation_input_tokens}:undefined;
    const failed=db.prepare('SELECT error_message FROM model_usage WHERE session_id=? AND turn_id=? AND error_message IS NOT NULL ORDER BY started_at DESC LIMIT 1').get(sessionId,turnId) as Row|undefined;
    const latest=db.prepare(`SELECT p.data FROM part p JOIN message m ON m.id=p.message_id AND m.session_id=p.session_id
      WHERE p.session_id=? AND json_extract(m.data,'$.anchor.turnId')=? AND json_extract(m.data,'$.role')='assistant'
      AND json_extract(p.data,'$.type')='text' AND coalesce(json_extract(p.data,'$.synthetic'),0)=0 AND coalesce(json_extract(p.data,'$.ignored'),0)=0
      ORDER BY p.time_updated DESC,p.id DESC LIMIT 1`).get(sessionId,turnId) as Row|undefined;
    return {...state,sessionId,...(state.status==='completed'&&turn?.status!=='completed'?{status:'started',label:'已开始'}:{}),turnId,parts:parts.map(row=>({id:row.id,...JSON.parse(row.data)})),cursor:last?{at:last.time_updated,id:last.id}:cursor,drained:parts.length<128,usage,error:failed?.error_message||state.error,result:latest?JSON.parse(latest.data).text:undefined};
  }finally{if(db?.isTransaction)db.exec('ROLLBACK');db?.close();runs.close();}
}

export async function scheduleZcodeSubagent(input:{requestId:string;sessionId?:string;cwd:string;model:string;effort?:string;prompt:string;mode:string},executable:AgentExecutable){
  return zcodeAutomationRequest('enqueue-subagent',{
    requestId:input.requestId,
    task:{title:'CMC subagent '+input.requestId,prompt:input.prompt,workspacePath:input.cwd,...(input.sessionId?{targetTaskId:input.sessionId}:{}),mode:input.mode,
      modelSelection:zcodeAutomationSelection('zcode::'+input.model,input.effort),cronExpr:'* * * * *',recurring:false,maxRuns:1},
    timing:{nextRunAt:Date.now()+2000,lifecycleStatus:'active'},
  },executable);
}
