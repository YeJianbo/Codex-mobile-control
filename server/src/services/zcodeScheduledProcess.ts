import {PassThrough} from 'node:stream';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {RunOptions} from './zcodeClient.js';
import {createAcpDispatch} from './acpPromptDispatch.js';
import {zcodeToolStream} from './zcodeStream.js';
import {readZcodeScheduledRun,scheduleZcodeSubagent} from './zcodeScheduledRun.js';
import {zcodeAutomationRequest} from './zcodeAutomations.js';
import {withZcodeRuntime,stopZcodeSession,resolveZcodeWorkspaceCwd} from './zcodeRuntime.js';

/** The desktop scheduler owns session creation and project lineage. This
 * observer never resumes a second runtime or sends a direct message. */
export function zcodeScheduledProcess(options:RunOptions){
  const stdout=new PassThrough(),stderr=new PassThrough(),dispatch=createAcpDispatch(),abort=new AbortController();
  let resolve!:(result:{exitCode:number})=>void;
  const done=new Promise<{exitCode:number}>(r=>resolve=r);
  let ending=false,automationId:string|undefined,sessionId=options.session,turnId:string|undefined,scheduledCwd:string|undefined;
  let phase:'not_started'|'uncertain'|'written'='not_started';
  const write=(record:unknown)=>{if(!ending)stdout.write(JSON.stringify(record)+'\n');};
  const finish=(code:number)=>{if(ending)return;dispatch.settle({phase,...(sessionId?{session:sessionId}:{})});ending=true;abort.abort();stdout.end();stderr.end();resolve({exitCode:code});};
  setImmediate(()=>{void(async()=>{
    if(ending)return;
    if(!options.subagentMcp||options.permission!=='full'||options.images?.length)throw Error('ZCode 原生定时子代理目前需要继承完全访问，且不支持图片；范围受限任务请使用 direct 通道');
    // The scheduler saves the workspace verbatim and model requests route by
    // exact match, so submit the owning runtime's registered path.
    const scheduled=await resolveZcodeWorkspaceCwd(options.cwd);
    scheduledCwd=scheduled;
    phase='uncertain';
    const native=await scheduleZcodeSubagent({requestId:options.requestId||randomUUID(),sessionId,cwd:scheduled,model:options.model,effort:options.effort,prompt:options.prompt,mode:options.mode==='plan'?'plan':'yolo'},options.executable);
    automationId=native.automationId;phase='written';
    if(ending){await zcodeAutomationRequest('cancel-subagent',{id:automationId,sessionId:options.session},options.executable);return;}
    dispatch.settle({phase,...(sessionId?{session:sessionId}:{})});
    let cursor={at:0,id:''},state='',failures=0;
    const texts=new Map<string,string>(),tools=zcodeToolStream(write);
    while(!ending){
      let snapshot;
      try{snapshot=readZcodeScheduledRun(automationId!,sessionId,cursor);failures=0;}
      catch(reason){
        // Observation failures do not imply the native task stopped. Keep its
        // lease and retry reads with backoff; never resend on an uncertain read.
        if(++failures===1||failures%20===0)stderr.write(`ZCode 调度状态读取失败：${reason instanceof Error?reason.message:String(reason)}\n`);
        await delay(Math.min(15000,1500*failures),undefined,{signal:abort.signal});continue;
      }
      if(snapshot.sessionId&&sessionId!==snapshot.sessionId){sessionId=snapshot.sessionId;write({type:'system',session_id:sessionId,model:decodeURIComponent(options.model.slice(options.model.indexOf('/')+1))});}
      // A resumed round also needs to report its native identity.
      if(state===''&&sessionId)write({type:'system',session_id:sessionId});
      cursor=snapshot.cursor||cursor;turnId=snapshot.turnId;
      if(state!==snapshot.status){state=snapshot.status;write({type:'system',subtype:'native_schedule',automation_id:automationId,request_id:options.requestId,status:state,label:snapshot.label,native_turn_id:turnId});}
      for(const part of snapshot.parts){
        if(part.type==='text'&&typeof part.text==='string'&&!part.synthetic&&!part.ignored){
          const old=texts.get(part.id)||'',delta=part.text.startsWith(old)?part.text.slice(old.length):part.text;texts.set(part.id,part.text);
          if(delta)write({type:'assistant',message:{id:part.id,content:[{type:'text',text:delta}]}});
        }else if(part.type==='tool')tools('part.upserted',{part});
      }
      if(['completed','failed','cancelled','skipped'].includes(state)&&snapshot.drained!==false){
        const failed=state!=='completed'&&state!=='cancelled';
        write({type:'result',is_error:failed,result:failed?snapshot.error||snapshot.label:'',...(snapshot.usage?{usage:snapshot.usage}:{})});finish(failed?1:0);return;
      }
      await delay(snapshot.drained===false?10:1500,undefined,{signal:abort.signal});
    }
  })().catch(reason=>{
    if(ending)return;dispatch.settle({phase,error:reason,...(sessionId?{session:sessionId}:{})});
    write({type:'result',is_error:true,result:reason instanceof Error?reason.message:String(reason)});finish(1);
  });});
  return {stdout,stderr,promptDispatch:dispatch.promise,then:done.then.bind(done),
    async steer(){throw Error('原生定时子代理请在本轮结束后使用 followup 继续，避免直接发送消息');},
    async interrupt(){
      if(!automationId)throw Error('原生定时任务仍在创建，请稍后重试');
      const pending=await zcodeAutomationRequest('cancel-subagent',{id:automationId,sessionId:options.session},options.executable);
      if(pending.cancelled){finish(0);return;}
      if(!sessionId||!turnId)throw Error('原生任务已被调度，请等待执行状态确认后重试');
      const stopped=await withZcodeRuntime(scheduledCwd??options.cwd,async request=>{
        await stopZcodeSession(request,sessionId!,turnId);return true;
      },sessionId);
      if(!stopped)throw Error('原生任务已在 ZCode 桌面后端执行，当前连接无法确认停止；请在原生会话停止');
      finish(0);
    },
    // Detach only; shutting down this observer must not interrupt native work.
    kill(){finish(0);return true;},
  };
}
