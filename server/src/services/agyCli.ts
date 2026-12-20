import {execa} from 'execa';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {agyCliIsolation} from './agyCliProfile.js';
import {AgyTurnThinkingReader,readAgyTurnCursorAsync,reconcileAgyTurnResultAsync,recoverCompletedAgyTurnResultAsync,type AgyTurnCursor} from './agyTurnResult.js';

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

type Turn={stdout:PassThrough;stderr:PassThrough;done:Promise<{exitCode:number}>;resolve:(value:{exitCode:number})=>void;terminal:boolean;cursor?:AgyTurnCursor;responses:Map<string,string>;thinkingReader?:AgyTurnThinkingReader;thinkingTimer?:ReturnType<typeof setTimeout>;lastThinkingPollAt:number;seal?:ReturnType<typeof setImmediate>;queue:Promise<void>;queuePending:number};
class AgyConnection {
  readonly child:any;
  private current?:Turn;
  private drained=false;
  private exit?:{exitCode:number};
  private ended=false;
  private exitFinalizing=false;
  private closing?:Promise<void>;
  private stderr='';
  private stderrForwarded=false;
  private idleTimer?:ReturnType<typeof setTimeout>;
  private session?:string;
  idleAt=0;
  constructor(readonly signature:string,command:string,args:string[],cwd:string|undefined,launch:typeof execa,private terminate:typeof execa,private removed:()=>void,parentThreadId:string|undefined,peerProof:string|undefined,private readonly thinkingPollMs=500){
    const conversation=args.indexOf('--conversation');if(conversation>=0)this.session=args[conversation+1];
    const worker=fileURLToPath(new URL('./agyCliWorker.js',import.meta.url));
    this.child=launch(process.execPath,[worker,command,...args],{cwd,env:{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:parentThreadId,CODEX_MOBILE_CONTROL_PEER_PROOF:parentThreadId?peerProof:undefined},windowsHide:true,reject:false,buffer:false,stdin:'pipe',ipc:true});
    this.child.stdin?.on('error',(error:Error)=>{if(this.current&&!this.current.terminal){this.current.stderr.write(error.message+'\n');this.finish(1);}});
    this.child.stderr?.on('data',(chunk:Buffer)=>{this.stderr=(this.stderr+chunk.toString()).slice(-6000);if(this.current){this.stderrForwarded=true;this.current.stderr.write(chunk);}});
    const reader=createInterface({input:this.child.stdout});
    reader.on('line',line=>{
      const turn=this.current;if(!turn)return;
      // A native-thinking mark lands synchronously at emit time when a
      // reader already exists, so a poll started before this line cannot
      // replay the step once its reply arrives; the queued task then
      // skips re-marking (delta marks append, so marking twice corrupts).
      let nativeMarked=false;
      if(turn.thinkingReader&&!turn.terminal){
        try{
          const native=this.nativeThinkingOf(JSON.parse(line));
          if(native){turn.thinkingReader.markNativeStep(native.step,native.full||undefined,native.delta||undefined);nativeMarked=true;}
        }catch{}
      }
      void this.enqueue(turn,()=>this.handleLine(turn,line,nativeMarked)).catch(()=>{});
    });
    reader.on('close',()=>{this.drained=true;this.finishExit();});
    void Promise.resolve(this.child).then(result=>{this.exit={exitCode:result.exitCode??1};this.finishExit();},error=>{this.stderr=(this.stderr+'\n'+error.message).slice(-6000);this.exit={exitCode:1};this.finishExit();});
  }
  // Per-turn serial queue: line tasks, poll flushes and exit recovery run
  // in enqueue (event) order, so an async Rust reply is always applied
  // before any later line of the same turn is written, and a task whose
  // turn has been finished/replaced aborts at its next guard instead of
  // writing into the next turn.
  private enqueue(turn:Turn,task:()=>Promise<void>):Promise<void>{
    turn.queuePending++;
    const run=turn.queue.then(task,task);
    turn.queue=run.then(()=>undefined,()=>undefined);
    return run.finally(()=>{turn.queuePending--;});
  }
  private nativeThinkingOf(record:any):{step:number;full:string;delta:string}|undefined{
    const update=record?.step_update;
    const step=typeof update?.step_index==='number'||typeof update?.step_index==='string'?Number(update.step_index):Number.NaN;
    const hasNativeThinking=update&&update.step_type!=='tool'&&(typeof update.thinking_delta==='string'&&update.thinking_delta||typeof update.thinking==='string'&&update.thinking||update.step_type==='thinking'&&(typeof update.text_delta==='string'&&update.text_delta||typeof update.text==='string'&&update.text));
    if(!hasNativeThinking||!Number.isFinite(step))return;
    const full=typeof update.thinking==='string'&&update.thinking?update.thinking:(update.step_type==='thinking'&&typeof update.text==='string'&&update.text?update.text:'');
    const delta=typeof update.thinking_delta==='string'&&update.thinking_delta?update.thinking_delta:(update.step_type==='thinking'&&typeof update.text_delta==='string'&&update.text_delta?update.text_delta:'');
    return {step,full,delta};
  }
  private async handleLine(turn:Turn,line:string,nativeMarked:boolean){
    if(this.current!==turn)return;
    let record;try{record=JSON.parse(line);}catch{turn.stdout.write(line+'\n');return;}
    if(record.event==='init'&&typeof record.conversation_id==='string'){
      this.session=record.conversation_id;
      // A new session's first turn starts before the CLI announces the conversation,
      // so sample the native cursor as soon as init arrives; never replace one.
      if(this.current!==turn)return;
      if(!turn.cursor)turn.cursor=await readAgyTurnCursorAsync(this.session);
      if(this.current!==turn)return;
      if(!turn.terminal){
        await this.ensureThinkingReader(turn);
        if(this.current!==turn)return;
        this.scheduleThinkingPoll(turn);
      }
    }
    const update=record.step_update;
    const native=this.nativeThinkingOf(record);
    if(native&&!turn.terminal&&!nativeMarked){
      const reader=await this.ensureThinkingReader(turn);
      if(this.current!==turn)return;
      reader?.markNativeStep(native.step,native.full||undefined,native.delta||undefined);
    }
    if(record.event==='step_update'&&!native&&!turn.terminal){
      if(this.session&&!turn.cursor)turn.cursor=await readAgyTurnCursorAsync(this.session);
      if(this.current!==turn)return;
      const thoughtReader=await this.ensureThinkingReader(turn);
      if(this.current!==turn)return;
      if(thoughtReader){
        const now=Date.now();
        if(!turn.lastThinkingPollAt||now-turn.lastThinkingPollAt>=this.thinkingPollMs){
          await this.flushThinking(turn,false);
          if(this.current!==turn)return;
          turn.lastThinkingPollAt=Date.now();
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
        if(this.session&&!turn.cursor)turn.cursor=await readAgyTurnCursorAsync(this.session);
        if(this.current!==turn)return;
        await this.ensureThinkingReader(turn);
        if(this.current!==turn)return;
        await this.flushThinking(turn,true);
        if(this.current!==turn)return;
        turn.terminal=true;
        this.disposeThinking(turn);
      }
      record.result=await reconcileAgyTurnResultAsync(record.result,turn.cursor,new Map(turn.responses));
      if(this.current!==turn)return;
    }
    // Keep AGY's conversation-wide usage snapshot intact across CLI restarts.
    // The session owner replaces cumulative counters rather than adding them.
    turn.stdout.write(JSON.stringify(record)+'\n');
    if(record.event==='result'&&!turn.seal){
      // Drain any already-buffered duplicate result or final suffix into this turn.
      turn.seal=setImmediate(()=>{
        turn.seal=undefined;
        void (async()=>{
          while(this.current===turn&&turn.queuePending>0)await turn.queue;
          if(this.current===turn)this.finish(0);
        })();
      });
    }
  }
  private async ensureThinkingReader(turn:Turn):Promise<AgyTurnThinkingReader|undefined>{
    if(this.current!==turn||turn.terminal||this.ended||this.closing)return;
    if(turn.thinkingReader)return turn.thinkingReader;
    if(!turn.cursor&&this.session)turn.cursor=await readAgyTurnCursorAsync(this.session);
    if(this.current!==turn||!turn.cursor)return;
    turn.thinkingReader=new AgyTurnThinkingReader(turn.cursor.file,turn.cursor.step);
    return turn.thinkingReader;
  }
  private async flushThinking(turn:Turn,force:boolean){
    if(this.current!==turn||(turn.terminal&&!force)||this.ended||this.closing)return;
    const reader=turn.thinkingReader;if(!reader)return;
    const chunks=await reader.readAsync(force);
    if(this.current!==turn||turn.thinkingReader!==reader||(turn.terminal&&!force))return;
    for(const chunk of chunks){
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
      void this.enqueue(turn,async()=>{
        if(this.current!==turn||turn.terminal||this.ended||this.closing)return;
        await this.ensureThinkingReader(turn);
        if(this.current!==turn)return;
        await this.flushThinking(turn,false);
        if(this.current!==turn)return;
        turn.lastThinkingPollAt=Date.now();
        this.scheduleThinkingPoll(turn);
      }).catch(()=>{});
    },delay);
    turn.thinkingTimer.unref?.();
  }
  private disposeThinking(turn?:Turn){
    if(!turn)return;
    clearTimeout(turn.thinkingTimer);turn.thinkingTimer=undefined;
    turn.thinkingReader?.close();turn.thinkingReader=undefined;
  }
  get conversationId(){return this.session;}
  get busy(){return Boolean(this.current);}
  get isIdle(){return this.idleAt>0&&!this.current&&this.usable;}
  get usable(){return !this.ended&&!this.closing&&!this.drained&&this.child.stdin?.writable===true;}
  private finishExit(){
    if(!this.exit||!this.drained||this.exitFinalizing)return;
    const turn=this.current;
    if(!turn){
      this.ended=true;clearTimeout(this.idleTimer);this.idleTimer=undefined;this.removed();
      return;
    }
    // Recovery runs as the turn's last queued task: every line already
    // emitted for this turn is applied first, and queued tasks behind it
    // abort on their current-turn guard once finish() clears the turn.
    this.exitFinalizing=true;
    void this.enqueue(turn,()=>this.finishExitTurn(turn)).catch(()=>{});
  }
  private async finishExitTurn(turn:Turn){
    if(this.current!==turn)return;
    // Stream ended with no result event: if the native SQLite/transcript
    // cursor proves this turn completed, synthesize its terminal result
    // (after draining buffered thinking) instead of leaving the turn stuck
    // in thinking. Interrupt/close paths mark the turn terminal or closing
    // first, so they never synthesize.
    let recovered=false;
    if(!turn.terminal&&!this.closing&&turn.cursor){
      const recoveredResult=await recoverCompletedAgyTurnResultAsync(turn.cursor,new Map(turn.responses));
      if(recoveredResult&&this.current===turn&&!turn.terminal&&!this.closing){
        await this.ensureThinkingReader(turn);
        if(this.current===turn&&!turn.terminal&&!this.closing){
          await this.flushThinking(turn,true);
          if(this.current===turn&&!turn.terminal&&!this.closing){
            turn.stdout.write(JSON.stringify({event:'result',result:recoveredResult})+'\n');
            turn.terminal=true;
            recovered=true;
          }
        }
      }
    }
    if(this.current!==turn)return;
    this.ended=true;clearTimeout(this.idleTimer);this.idleTimer=undefined;this.removed();
    // If the exit wins the race against the result's seal, a received terminal result
    // still means the turn ended through its own SUCCESS/ERROR payload, not the exit code.
    const resultSeen=recovered||turn.terminal===true;
    const exitCode=resultSeen?0:this.exit?.exitCode??1;
    if(this.stderr){
      if(!this.stderrForwarded){
        turn.stderr.write(exitCode!==0?formatAgyStderrError(this.stderr):this.stderr);
      }else if(exitCode!==0){
        const classified=classifyAgyStderrError(this.stderr);
        if(classified&&classified.kind!=='error'){
          const prefix=classified.kind==='quota'?'AGY 配额已用尽，请等待重置或升级订阅后重试':classified.kind==='busy'?'AGY 服务当前繁忙或限流，请稍后重试':'AGY 登录状态已失效，请重新登录后重试';
          turn.stderr.write('\n'+prefix);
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
  // preparedCursor: null means the async capture already ran inside the
  // pool lock and found no native cursor (do not resample here);
  // undefined means the session was not known at pool entry, so the
  // queued first task samples it (still before any line task runs).
  run(input:string,preparedCursor?:AgyTurnCursor|null){
    if(!this.usable||this.current)throw Error('AGY 进程已退出或仍有任务，保留消息后重试');
    clearTimeout(this.idleTimer);this.idleTimer=undefined;this.idleAt=0;this.stderr='';this.stderrForwarded=false;
    let resolve!:Turn['resolve'];const done=new Promise<{exitCode:number}>(r=>{resolve=r;});
    const turn:Turn={stdout:new PassThrough(),stderr:new PassThrough(),done,resolve,terminal:false,cursor:preparedCursor??undefined,responses:new Map(),lastThinkingPollAt:0,queue:Promise.resolve(),queuePending:0};this.current=turn;
    void this.enqueue(turn,async()=>{
      if(this.current!==turn||preparedCursor===null)return;
      await this.ensureThinkingReader(turn);
      if(this.current!==turn)return;
      this.scheduleThinkingPoll(turn);
    }).catch(()=>{});
    try{this.child.stdin.write(input);}catch(error){turn.stderr.write(String((error as Error)?.message||error)+'\n');this.finish(1);}
    return {pid:this.child.pid,stdout:turn.stdout,stderr:turn.stderr,then:done.then.bind(done),interrupt:()=>this.close(true)};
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
  async run(id:string,command:string,args:string[],cwd:string|undefined,input:string,parentThreadId?:string,peerProof?:string){
    return this.withLock(id,async()=>{
      // The worker surfaces an invalid isolation config on its own stderr, but a
      // worker that dies before the first turn would only produce a generic
      // "process exited" error. Validate here so the real message reaches the turn.
      const modelIndex=args.indexOf('--model');
      const isolation=agyCliIsolation(modelIndex<0?undefined:args[modelIndex+1]);
      // --conversation is only needed for a newly spawned process; a live process owns that session.
      const stableArgs=args.filter((arg,index)=>arg!=='--conversation'&&args[index-1]!=='--conversation');
      const signature=JSON.stringify([command,cwd,stableArgs,parentThreadId,peerProof,isolation.environment,isolation.revision]);
      let connection=this.connections.get(id);
      if(connection?.busy)throw Error('AGY 进程已退出或仍有任务，保留消息后重试');
      if(connection&&(!connection.usable||connection.signature!==signature)){
        await connection.close();
        if(this.connections.get(id)===connection)this.connections.delete(id);
        connection=undefined;
      }
      if(!connection){
        const created=new AgyConnection(signature,command,args,cwd,this.launch,this.terminate,()=>{if(this.connections.get(id)===created)this.connections.delete(id);},parentThreadId,peerProof,this.thinkingPollMs);
        connection=created;this.connections.set(id,connection);
      }else{
        this.touch(id,connection);
      }
      // Known-session capture runs here, inside this session's async lock
      // and before the prompt is written to stdin: the native maxima come
      // from the Rust cmc-read lane and, for a large transcript, the
      // boundary from the Rust seek reader subprocess (async execFile),
      // so this session's lock wait never blocks the event loop or other
      // sessions. A session first learned from the init event keeps the
      // original mid-turn sampling path (now also async).
      const conversationIndex=args.indexOf('--conversation');
      const knownSession=connection.conversationId??(conversationIndex>=0?args[conversationIndex+1]:undefined);
      const preparedCursor=knownSession?await readAgyTurnCursorAsync(knownSession):undefined;
      // Wrap the thenable turn handle so async return does not wait for its completion.
      return {process:connection.run(input,knownSession?(preparedCursor??null):undefined)};
    });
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
  closeIdle(id:string){
    return this.withLock(id,async()=>{
      const connection=this.connections.get(id);
      if(connection?.busy)return false;
      await connection?.close();
      return true;
    });
  }
  async forget(id:string){await this.withLock(id,async()=>{await this.connections.get(id)?.close(true);});}
  async close(){await Promise.all([...this.connections.values()].map(c=>c.close(true)));}
}
