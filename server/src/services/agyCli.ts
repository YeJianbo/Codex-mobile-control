import {execa} from 'execa';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {agyCliIsolation} from './agyCliProfile.js';
import {AgyTurnThinkingReader,readAgyTurnCursor,reconcileAgyTurnResult,type AgyTurnCursor} from './agyTurnResult.js';

// Error classification patterns adapted from acking-you/liftgate (MIT License, Copyright (c) 2026 acking-you).
export type AgyStderrErrorKind = 'quota' | 'busy' | 'auth' | 'error';

export function classifyAgyStderrError(text: string): { kind: AgyStderrErrorKind; line: string } | undefined {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const lower = line.toLowerCase();
    if (
      lower.includes('individual quota') ||
      lower.includes('quota reached') ||
      lower.includes('quota_exhausted') ||
      lower.includes('insufficient_quota') ||
      lower.includes('quota exhausted') ||
      lower.includes('quota exceeded') ||
      lower.includes('quota limit') ||
      lower.includes('quota will reset') ||
      lower.includes('exhausted your quota') ||
      lower.includes('exhausted your capacity') ||
      lower.includes('upgrade your subscription') ||
      lower.includes('increase your limits') ||
      lower.includes('usage limit') ||
      lower.includes('daily limit') ||
      lower.includes('monthly limit') ||
      lower.includes('credit balance') ||
      lower.includes('billing hard limit') ||
      (lower.includes('quota') && lower.includes('reset')) ||
      line.includes('额度') ||
      line.includes('配额')
    ) {
      return { kind: 'quota', line };
    }
    const isTransientRetry = /transient\s+503\b.*retrying/i.test(line);
    if (
      !isTransientRetry &&
      (line.includes('RESOURCE_EXHAUSTED') ||
        line.includes('(code 429)') ||
        line.includes('MODEL_CAPACITY_EXHAUSTED') ||
        lower.includes('no capacity available') ||
        lower.includes('too many requests') ||
        lower.includes('rate limit') ||
        line.includes('(code 503)') ||
        line.includes('Service Unavailable'))
    ) {
      return { kind: 'busy', line };
    }
    if (
      line.includes('UNAUTHENTICATED') ||
      line.includes('PERMISSION_DENIED') ||
      lower.includes('authentication failed') ||
      lower.includes('token refresh failed') ||
      lower.includes('not logged in') ||
      lower.includes('please sign in') ||
      line.includes('尚未登录')
    ) {
      return { kind: 'auth', line };
    }
  }
  const last = lines[lines.length - 1];
  return last ? { kind: 'error', line: last } : undefined;
}

export function formatAgyStderrError(stderr: string): string {
  const trimmed = stderr.trim();
  if (!trimmed) return '';
  const classified = classifyAgyStderrError(trimmed);
  if (!classified || classified.kind === 'error') return trimmed;
  const prefix =
    classified.kind === 'quota'
      ? 'AGY 配额已用尽，请等待重置或升级订阅后重试'
      : classified.kind === 'busy'
        ? 'AGY 服务当前繁忙或限流，请稍后重试'
        : 'AGY 登录状态已失效，请重新登录后重试';
  return `${prefix}：${classified.line}`;
}

type Turn={stdout:PassThrough;stderr:PassThrough;done:Promise<{exitCode:number}>;resolve:(value:{exitCode:number})=>void;terminal:boolean;cursor?:AgyTurnCursor;responses:Map<string,string>;thinkingReader?:AgyTurnThinkingReader;thinkingTimer?:ReturnType<typeof setTimeout>;lastThinkingPollAt:number;seal?:ReturnType<typeof setImmediate>};
class AgyConnection {
  readonly child:any;
  private current?:Turn;
  private drained=false;
  private exit?:{exitCode:number};
  private ended=false;
  private closing?:Promise<void>;
  private stderr='';
  private stderrForwarded=false;
  private idleTimer?:ReturnType<typeof setTimeout>;
  private session?:string;
  idleAt=0;
  constructor(readonly signature:string,command:string,args:string[],cwd:string|undefined,launch:typeof execa,private terminate:typeof execa,private removed:()=>void,parentThreadId?:string,private readonly thinkingPollMs=500){
    const conversation=args.indexOf('--conversation');if(conversation>=0)this.session=args[conversation+1];
    const worker=fileURLToPath(new URL('./agyCliWorker.js',import.meta.url));
    this.child=launch(process.execPath,[worker,command,...args],{cwd,...(parentThreadId?{env:{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:parentThreadId}}:{}),windowsHide:true,reject:false,buffer:false,stdin:'pipe',ipc:true});
    this.child.stdin?.on('error',(error:Error)=>{if(this.current&&!this.current.terminal){this.current.stderr.write(error.message+'\n');this.finish(1);}});
    this.child.stderr?.on('data',(chunk:Buffer)=>{this.stderr=(this.stderr+chunk.toString()).slice(-6000);if(this.current){this.stderrForwarded=true;this.current.stderr.write(chunk);}});
    const reader=createInterface({input:this.child.stdout});
    reader.on('line',line=>{
      const turn=this.current;if(!turn)return;
      let record;try{record=JSON.parse(line);}catch{turn.stdout.write(line+'\n');return;}
      if(record.event==='init'&&typeof record.conversation_id==='string'){
        this.session=record.conversation_id;
        // A new session's first turn starts before the CLI announces the conversation,
        // so sample the native cursor as soon as init arrives; never replace one.
        if(this.current&&!this.current.cursor)this.current.cursor=readAgyTurnCursor(this.session);
        if(!turn.terminal){
          this.ensureThinkingReader(turn);
          this.scheduleThinkingPoll(turn);
        }
      }
      const update=record.step_update;
      const updateStep=typeof update?.step_index==='number'||typeof update?.step_index==='string'?Number(update.step_index):Number.NaN;
      const hasNativeThinking=update&&update.step_type!=='tool'&&(typeof update.thinking_delta==='string'&&update.thinking_delta||typeof update.thinking==='string'&&update.thinking||update.step_type==='thinking'&&(typeof update.text_delta==='string'&&update.text_delta||typeof update.text==='string'&&update.text));
      if(hasNativeThinking&&Number.isFinite(updateStep)&&!turn.terminal){
        const full=typeof update.thinking==='string'&&update.thinking?update.thinking:(update.step_type==='thinking'&&typeof update.text==='string'&&update.text?update.text:'');
        const delta=typeof update.thinking_delta==='string'&&update.thinking_delta?update.thinking_delta:(update.step_type==='thinking'&&typeof update.text_delta==='string'&&update.text_delta?update.text_delta:'');
        this.ensureThinkingReader(turn)?.markNativeStep(updateStep,full||undefined,delta||undefined);
      }
      if(record.event==='step_update'&&!hasNativeThinking&&!turn.terminal){
        if(this.session&&!turn.cursor)turn.cursor=readAgyTurnCursor(this.session);
        const thoughtReader=this.ensureThinkingReader(turn);
        if(thoughtReader){
          const now=Date.now();
          if(!turn.lastThinkingPollAt||now-turn.lastThinkingPollAt>=this.thinkingPollMs){
            this.flushThinking(turn,false);
            turn.lastThinkingPollAt=now;
            this.scheduleThinkingPoll(turn);
          }else if(!turn.thinkingTimer){
            this.scheduleThinkingPoll(turn);
          }
        }
      }
      if(update?.step_type==='agent_response'&&typeof update.text_delta==='string'){
        const id=String(update.step_index);turn.responses.set(id,(turn.responses.get(id)||'')+update.text_delta);
      }
      if(record.event==='result'){
        // Only the first result drains native SQLite thinking; duplicate results
        // still pass through for integrity checks without reopening the DB.
        if(!turn.terminal){
          if(this.session&&!turn.cursor)turn.cursor=readAgyTurnCursor(this.session);
          this.ensureThinkingReader(turn);
          this.flushThinking(turn,true);
          turn.terminal=true;
          this.disposeThinking(turn);
        }
        record.result=reconcileAgyTurnResult(record.result,turn.cursor,turn.responses);
      }
      // Keep AGY's conversation-wide usage snapshot intact across CLI restarts.
      // The session owner replaces cumulative counters rather than adding them.
      turn.stdout.write(JSON.stringify(record)+'\n');
      if(record.event==='result'&&!turn.seal){
        // Drain any already-buffered duplicate result or final suffix into this turn.
        turn.seal=setImmediate(()=>this.finish(0));
      }
    });
    reader.on('close',()=>{this.drained=true;this.finishExit();});
    void Promise.resolve(this.child).then(result=>{this.exit={exitCode:result.exitCode??1};this.finishExit();},error=>{this.stderr=(this.stderr+'\n'+error.message).slice(-6000);this.exit={exitCode:1};this.finishExit();});
  }
  private ensureThinkingReader(turn:Turn):AgyTurnThinkingReader|undefined{
    if(this.current!==turn||turn.terminal||this.ended||this.closing)return;
    if(turn.thinkingReader)return turn.thinkingReader;
    if(!turn.cursor&&this.session)turn.cursor=readAgyTurnCursor(this.session);
    if(!turn.cursor)return;
    turn.thinkingReader=new AgyTurnThinkingReader(turn.cursor.file,turn.cursor.step);
    return turn.thinkingReader;
  }
  private flushThinking(turn:Turn,force:boolean){
    if(this.current!==turn||(turn.terminal&&!force)||this.ended||this.closing)return;
    const reader=turn.thinkingReader;if(!reader)return;
    for(const chunk of reader.read(force)){
      turn.stdout.write(JSON.stringify({
        event:'step_update',
        conversation_id:this.session,
        step_update:{
          conversation_id:this.session,
          step_index:chunk.stepIndex,
          step_type:'thinking',
          state:chunk.done?'DONE':'ACTIVE',
          ...(chunk.snapshot?{thinking:chunk.text}:{thinking_delta:chunk.text}),
        },
      })+'\n');
    }
  }
  private scheduleThinkingPoll(turn:Turn){
    clearTimeout(turn.thinkingTimer);turn.thinkingTimer=undefined;
    if(this.current!==turn||turn.terminal||this.ended||this.closing||(!turn.thinkingReader&&!this.session))return;
    const elapsed=turn.lastThinkingPollAt?Date.now()-turn.lastThinkingPollAt:0;
    const delay=turn.lastThinkingPollAt?Math.max(1,this.thinkingPollMs-elapsed):this.thinkingPollMs;
    turn.thinkingTimer=setTimeout(()=>{
      turn.thinkingTimer=undefined;
      if(this.current!==turn||turn.terminal||this.ended||this.closing)return;
      this.ensureThinkingReader(turn);
      this.flushThinking(turn,false);
      turn.lastThinkingPollAt=Date.now();
      this.scheduleThinkingPoll(turn);
    },delay);
    turn.thinkingTimer.unref?.();
  }
  private disposeThinking(turn?:Turn){
    if(!turn)return;
    clearTimeout(turn.thinkingTimer);turn.thinkingTimer=undefined;
    turn.thinkingReader?.close();turn.thinkingReader=undefined;
  }
  get busy(){return Boolean(this.current);}
  get isIdle(){return this.idleAt>0&&!this.current&&this.usable;}
  get usable(){return !this.ended&&!this.closing&&!this.drained&&this.child.stdin?.writable===true;}
  private finishExit(){
    if(!this.exit||!this.drained)return;
    this.ended=true;clearTimeout(this.idleTimer);this.idleTimer=undefined;this.removed();
    // If the exit wins the race against the result's seal, a received terminal result
    // still means the turn ended through its own SUCCESS/ERROR payload, not the exit code.
    const resultSeen=this.current?.terminal===true;
    const exitCode=resultSeen?0:this.exit.exitCode;
    if(this.current&&this.stderr){
      if(!this.stderrForwarded){
        this.current.stderr.write(exitCode!==0?formatAgyStderrError(this.stderr):this.stderr);
      }else if(exitCode!==0){
        const classified=classifyAgyStderrError(this.stderr);
        if(classified&&classified.kind!=='error'){
          const prefix=classified.kind==='quota'?'AGY 配额已用尽，请等待重置或升级订阅后重试':classified.kind==='busy'?'AGY 服务当前繁忙或限流，请稍后重试':'AGY 登录状态已失效，请重新登录后重试';
          this.current.stderr.write('\n'+prefix);
        }
      }
    }
    this.finish(exitCode);
  }
  private finish(exitCode:number){
    const turn=this.current;if(!turn)return;
    turn.terminal=true;
    this.disposeThinking(turn);
    clearImmediate(turn.seal);this.current=undefined;
    turn.stdout.end();turn.stderr.end();turn.resolve({exitCode});
  }
  run(input:string){
    if(!this.usable||this.current)throw Error('AGY 进程已退出或仍有任务，保留消息后重试');
    clearTimeout(this.idleTimer);this.idleTimer=undefined;this.idleAt=0;this.stderr='';this.stderrForwarded=false;
    let resolve!:Turn['resolve'];const done=new Promise<{exitCode:number}>(r=>{resolve=r;});
    const turn:Turn={stdout:new PassThrough(),stderr:new PassThrough(),done,resolve,terminal:false,cursor:readAgyTurnCursor(this.session),responses:new Map(),lastThinkingPollAt:0};this.current=turn;
    if(turn.cursor){this.ensureThinkingReader(turn);this.scheduleThinkingPoll(turn);}
    try{this.child.stdin.write(input);}catch(error){turn.stderr.write(String((error as Error)?.message||error)+'\n');this.finish(1);}
    return {pid:this.child.pid,stdout:turn.stdout,stderr:turn.stderr,then:done.then.bind(done),interrupt:()=>this.close(true)};
  }
  steer(input:string){
    const turn=this.current;
    if(!this.usable||!turn||turn.terminal)throw Error('AGY 当前轮次已结束，引导消息仍保留在队列中');
    this.child.stdin.write(input);
  }
  idle(timeout:number,onExpired:()=>void){
    clearTimeout(this.idleTimer);this.idleTimer=undefined;
    if(!this.usable||this.current)return;
    this.idleAt=Date.now();
    this.idleTimer=setTimeout(()=>{this.idleTimer=undefined;if(this.idleAt>0&&!this.current)onExpired();},timeout);
    this.idleTimer.unref?.();
  }
  close(force=false):Promise<void>{
    if(this.closing)return this.closing;
    clearTimeout(this.idleTimer);this.idleTimer=undefined;this.idleAt=0;
    if(this.current){this.current.terminal=true;this.disposeThinking(this.current);}
    this.closing=(async()=>{
      if(this.ended){if(this.current)this.finish(this.exit?.exitCode??0);return;}
      if(!force){try{this.child.stdin?.end();}catch{}}
      const exited=async(timeout:number)=>{let timer:ReturnType<typeof setTimeout>|undefined;return Promise.race([Promise.resolve(this.child).then(()=>true,()=>true),new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),timeout);})]).finally(()=>clearTimeout(timer));};
      if(force||!await exited(1500)){
        if(process.platform==='win32'&&this.child.pid){
          const result=await this.terminate(path.join(process.env.SystemRoot!,'System32','taskkill.exe'),['/PID',String(this.child.pid),'/T','/F'],{windowsHide:true,reject:false,timeout:5000});
          if(result.exitCode!==0&&!await exited(1000))throw Error('停止失败：AGY 后台进程仍在运行，请重试');
        }else if(this.child.kill()===false&&!await exited(1000))throw Error('停止失败：AGY 后台进程仍在运行，请重试');
        else if(!await exited(1000)){
          this.child.kill?.('SIGKILL');
          if(!await exited(1000))throw Error('停止失败：AGY 后台进程仍在运行，请重试');
        }
      }
      await exited(5000);
      this.ended=true;
      if(this.current)this.finish(this.exit?.exitCode??(force?1:0));
      this.disposeThinking(this.current);
      this.removed();
    })().catch(error=>{this.closing=undefined;throw error;});
    return this.closing;
  }
}

export class AgyCliPool {
  private connections=new Map<string,AgyConnection>();
  private locks=new Map<string,Promise<void>>();
  constructor(private launch:typeof execa=execa,private terminate:typeof execa=execa,private idleMs=300000,private maxIdle=4,private thinkingPollMs=500){}
  private withLock<T>(id:string,fn:()=>Promise<T>):Promise<T>{
    const prev=this.locks.get(id)??Promise.resolve();
    const next=prev.then(fn,fn);
    const tail=next.then(()=>undefined,()=>undefined);
    this.locks.set(id,tail);
    void tail.finally(()=>{if(this.locks.get(id)===tail)this.locks.delete(id);});
    return next;
  }
  private touch(id:string,connection:AgyConnection){
    if(this.connections.get(id)!==connection)return;
    this.connections.delete(id);
    this.connections.set(id,connection);
  }
  async run(id:string,command:string,args:string[],cwd:string|undefined,input:string,parentThreadId?:string){
    return this.withLock(id,async()=>{
      // The worker surfaces an invalid isolation config on its own stderr, but a
      // worker that dies before the first turn would only produce a generic
      // "process exited" error. Validate here so the real message reaches the turn.
      const modelIndex=args.indexOf('--model');
      const isolation=agyCliIsolation(modelIndex<0?undefined:args[modelIndex+1]);
      // --conversation is only needed for a newly spawned process; a live process owns that session.
      const stableArgs=args.filter((arg,index)=>arg!=='--conversation'&&args[index-1]!=='--conversation');
      const signature=JSON.stringify([command,cwd,stableArgs,parentThreadId,isolation.environment,isolation.revision]);
      let connection=this.connections.get(id);
      if(connection?.busy)throw Error('AGY 进程已退出或仍有任务，保留消息后重试');
      if(connection&&(!connection.usable||connection.signature!==signature)){
        await connection.close();
        if(this.connections.get(id)===connection)this.connections.delete(id);
        connection=undefined;
      }
      if(!connection){
        const created=new AgyConnection(signature,command,args,cwd,this.launch,this.terminate,()=>{if(this.connections.get(id)===created)this.connections.delete(id);},parentThreadId,this.thinkingPollMs);
        connection=created;this.connections.set(id,connection);
      }else{
        this.touch(id,connection);
      }
      // Wrap the thenable turn handle so async return does not wait for its completion.
      return {process:connection.run(input)};
    });
  }
  steer(id:string,input:string){
    const connection=this.connections.get(id);
    if(!connection)throw Error('AGY 当前轮次不可引导，引导消息仍保留在队列中');
    connection.steer(input);
  }
  release(id:string){
    const connection=this.connections.get(id);if(!connection||connection.busy)return;
    if(!connection.usable){void connection.close().catch(()=>{});return;}
    this.touch(id,connection);
    connection.idle(this.idleMs,()=>{void connection.close().catch(()=>{});});
    const idle=[...this.connections.values()].filter(c=>c.isIdle);
    const excess=idle.length-this.maxIdle;
    for(let i=0;i<excess;i++)void idle[i].close().catch(()=>{});
  }
  async forget(id:string){await this.withLock(id,async()=>{await this.connections.get(id)?.close(true);});}
  async close(){await Promise.all([...this.connections.values()].map(c=>c.close(true)));}
}
