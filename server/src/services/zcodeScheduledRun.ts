import path from 'node:path';
import {existsSync} from 'node:fs';
import {zcodeHome} from './zcodeAccount.js';
import {zcodeExecutionState} from './zcodeAutomationExecution.js';
import {zcodeAutomationRequest,zcodeAutomationSelection} from './zcodeAutomations.js';
import type {AgentExecutable} from './agentExecutable.js';
import {rustReadSync} from './rustSync.js';

type Row=Record<string,any>;
export type ZcodeScheduledSnapshot={status:string;label:string;sessionId?:string;turnId?:string;parts:Row[];cursor?:{at:number;id:string};drained?:boolean;error?:string;usage?:Row;result?:string};
/** A native run's promoted input identifies this round, never the session's
 * previous outcome. SQLite reads run inside Rust cmc-read. */
export function readZcodeScheduledRun(automationId:string,sessionId:string|undefined,cursor={at:0,id:''},files={runs:path.join(zcodeHome(),'v2','tasks-index.sqlite'),sessions:path.join(process.env.ZCODE_STORAGE_DIR||path.join(zcodeHome(),'cli'),'db','db.sqlite')}):ZcodeScheduledSnapshot{
  if(!existsSync(files.runs)||!existsSync(files.sessions))throw Error('ZCode 原生任务数据库不可用');
  const res=rustReadSync<{
    found:boolean;sessionMismatch?:boolean;run?:Row;sessionId?:string|null;input?:Row|null;turnId?:string|null;
    turn?:Row|null;parts?:Row[];failedError?:string|null;latestData?:string|null;
  }>('zcode_sqlite',{
    mode:'scheduled_run',runsFile:files.runs,sessionsFile:files.sessions,
    automationId,sessionId:sessionId??'',cursorAt:cursor.at,cursorId:cursor.id,
  });
  if(!res.found)return {status:'scheduled',label:'已调度',parts:[]};
  if(res.sessionMismatch)throw Error('ZCode 定时任务派发到了不同会话');
  const run=res.run!;
  const resolvedSession=res.sessionId||undefined;
  if(!resolvedSession){const state=zcodeExecutionState(run)!;return {...state,...(state.status==='completed'?{status:'dispatched',label:'已投递，执行状态待确认'}:{}),parts:[]};}
  const input=res.input??undefined;
  const turn=res.turn??undefined;
  const state=zcodeExecutionState(run,input,turn)!;
  const turnId=res.turnId||undefined;
  if(!turnId)return {...state,sessionId:resolvedSession,...(state.status==='completed'?{status:'dispatched',label:'已投递，执行状态待确认'}:{}),parts:[]};
  const parts=res.parts??[];
  const last=parts.at(-1);
  const usage=turn?{input_tokens:turn.input_tokens,output_tokens:turn.output_tokens,total_tokens:turn.computed_total_tokens,thinking_tokens:turn.reasoning_tokens,cache_read_input_tokens:turn.cache_read_input_tokens,cache_creation_input_tokens:turn.cache_creation_input_tokens}:undefined;
  return {
    ...state,
    sessionId:resolvedSession,
    ...(state.status==='completed'&&turn?.status!=='completed'?{status:'started',label:'已开始'}:{}),
    turnId,
    parts:parts.map(row=>({id:row.id,...JSON.parse(row.data)})),
    cursor:last?{at:last.time_updated,id:last.id}:cursor,
    drained:parts.length<128,
    usage,
    error:res.failedError||state.error,
    result:res.latestData?JSON.parse(res.latestData).text:undefined,
  };
}

export async function scheduleZcodeSubagent(input:{requestId:string;sessionId?:string;cwd:string;model:string;effort?:string;prompt:string;mode:string},executable:AgentExecutable){
  return zcodeAutomationRequest('enqueue-subagent',{
    requestId:input.requestId,
    task:{title:'CMC subagent '+input.requestId,prompt:input.prompt,workspacePath:input.cwd,...(input.sessionId?{targetTaskId:input.sessionId}:{}),mode:input.mode,
      modelSelection:zcodeAutomationSelection('zcode::'+input.model,input.effort),cronExpr:'* * * * *',recurring:false,maxRuns:1},
    timing:{nextRunAt:Date.now()+2000,lifecycleStatus:'active'},
  },executable);
}
