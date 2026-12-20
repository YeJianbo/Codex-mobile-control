import path from 'node:path';
import os from 'node:os';
import {rustRead} from './rustRead.js';

export type AgyTurnCursor={session:string;file:string;step:number;executor:number;transcriptFile?:string;transcriptOffset?:number;transcriptPrevText?:string;transcriptLastUserOffset?:number;transcriptUserCount?:number};
/** Byte-level transcript cursor mirroring upstream huddle's mark_offset/mark_text:
 * offset is the file size at capture, prevText the answer tail at capture, and
 * lastUserOffset/userCount locate the USER_INPUT boundary so a later turn can
 * never be answered with the previous turn's PLANNER_RESPONSE. */
export type AgyTranscriptCursor={session?:string;file:string;offset:number;prevText:string;lastUserOffset:number;userCount:number;markerOffset?:number};
export type AgyTurnThinkingChunk={stepIndex:number;text:string;snapshot:boolean;done:boolean};
export const agyThinkingReaderStats={opens:0,versionChecks:0,stepQueries:0};

// One ordered worker owns each thinking cursor. A late snapshot may not
// be applied to a subsequent turn.
async function agyRust<T>(input:unknown,timeoutMs=2000):Promise<T|undefined>{
  const bound=timeoutMs;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    return await Promise.race([
      rustRead<T>('agy_turn_result',input),
      new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),bound);}),
    ]);
  }catch{return undefined;}
  finally{if(timer)clearTimeout(timer);}
}
type AgyRustThinkingReply={unchanged?:boolean;version?:number;generation?:string;pending?:{idx:number;status:number|null;thinking?:string|null}[];steps?:{idx:number;status:number;thinking?:string|null}[]};
let agyThinkingReaderSeq=0;

/** Active-turn thinking reader polling the Rust agy_turn_result worker.
 * Each reader owns one cached Rust connection (readerId + generation);
 * rows are decoded by Rust and diffed here at apply time. */
export class AgyTurnThinkingReader {
  private closed=false;
  private lastDataVersion=-1;
  private scanFromStep:number;
  private pendingSteps=new Set<number>();
  private emitted=new Map<number,string>();
  private nativeSteps=new Set<number>();
  private generation=0;
  private rustOpened=false;
  private rustAttempted=false;
  // Identity of this reader's cached Rust connection, plus the random
  // worker generation token issued for it. data_version values are only
  // comparable on one connection, so the unchanged fast path requires
  // (generation, lastDataVersion) to match jointly; a worker restart,
  // eviction or file switch changes the generation and forces a read.
  private readonly readerId:string;
  private connectionGeneration='';
  private pollChain:Promise<void>=Promise.resolve();
  private activeReads=0;

  constructor(readonly file:string,initialStep:number,externalEmitted?:Map<number,string>){
    this.readerId=`agy-thinking-${++agyThinkingReaderSeq}-${Math.random().toString(36).slice(2,10)}`;
    this.scanFromStep=initialStep;
    if(externalEmitted)this.emitted=externalEmitted;
  }

  markNativeStep(stepIndex:number,full?:string,delta?:string){
    this.nativeSteps.add(stepIndex);
    if(full)this.emitted.set(stepIndex,full);
    else if(delta)this.emitted.set(stepIndex,(this.emitted.get(stepIndex)||'')+delta);
  }

  hasNativeStep(stepIndex:number):boolean{return this.nativeSteps.has(stepIndex);}

  private diffThinking(idx:number,status:number,thinking:string|undefined):AgyTurnThinkingChunk|undefined{
    if(this.nativeSteps.has(idx))return;
    if(!thinking)return;
    const previous=this.emitted.get(idx)||'';
    if(thinking===previous)return;
    const append=!previous||thinking.startsWith(previous);
    const text=append?thinking.slice(previous.length):thinking;
    if(!text)return;
    this.emitted.set(idx,thinking);
    return {stepIndex:idx,text,snapshot:!append,done:status===3};
  }

  /** Poll the Rust thinking worker: same version cursor, pending set, scan cursor
   * and native/emitted dedup, evaluated here at apply time. Rows are
   * decoded by Rust (field 20->3); this method snapshots scanFromStep /
   * pending / lastDataVersion for the request and applies the reply
   * against the current nativeSteps/emitted state, so a native event
   * marked while the poll was in flight still suppresses its chunk and
   * a reply landing after close() (generation change) is discarded.
   * Reads are serialized on pollChain: a non-force poll arriving while
   * another read is active is skipped (the next beat retries), but a
   * forced read — the final drain — waits for the in-flight poll to
   * apply, then runs its own forced read, so in-flight data is either
   * emitted by that poll or re-read here, never dropped. */
  async readAsync(force=false):Promise<AgyTurnThinkingChunk[]>{
    if(this.closed)return [];
    if(!force&&this.activeReads>0)return [];
    const generation=this.generation;
    this.activeReads++;
    const task=this.pollChain.then(()=>this.readOnceAsync(force,generation));
    this.pollChain=task.then(()=>undefined,()=>undefined);
    try{return await task;}
    finally{this.activeReads--;}
  }

  private async readOnceAsync(force:boolean,generation:number):Promise<AgyTurnThinkingChunk[]>{
    if(this.closed||generation!==this.generation)return [];
    try{
      this.rustAttempted=true;
      agyThinkingReaderStats.versionChecks++;
      const reply=await agyRust<AgyRustThinkingReply>({
        action:'thinking',file:this.file,readerId:this.readerId,connectionGeneration:this.connectionGeneration,
        scanFromStep:this.scanFromStep,pending:[...this.pendingSteps],lastDataVersion:this.lastDataVersion,force,
      },1500);
      if(this.closed||generation!==this.generation)return [];
      if(!reply){this.lastDataVersion=-1;return [];}
      if(!this.rustOpened){this.rustOpened=true;agyThinkingReaderStats.opens++;}
      if(typeof reply.generation==='string')this.connectionGeneration=reply.generation;
      if(reply.unchanged){
        if(typeof reply.version==='number')this.lastDataVersion=reply.version;
        return [];
      }
      if(typeof reply.version==='number')this.lastDataVersion=reply.version;
      const pendingRows=Array.isArray(reply.pending)?reply.pending:[];
      const stepRows=Array.isArray(reply.steps)?reply.steps:[];
      agyThinkingReaderStats.stepQueries+=pendingRows.length+1;
      const chunks:AgyTurnThinkingChunk[]=[];
      for(const row of pendingRows){
        if(typeof row?.idx!=='number')continue;
        if(row.status===null){this.pendingSteps.delete(row.idx);continue;}
        if(typeof row.status!=='number')continue;
        if(row.status===3)this.pendingSteps.delete(row.idx);
        const chunk=this.diffThinking(row.idx,row.status,typeof row.thinking==='string'?row.thinking:undefined);
        if(chunk)chunks.push(chunk);
      }
      for(const row of stepRows){
        if(typeof row?.idx!=='number'||typeof row.status!=='number')continue;
        if(row.idx>this.scanFromStep)this.scanFromStep=row.idx;
        if(this.nativeSteps.has(row.idx))continue;
        if(row.status!==3)this.pendingSteps.add(row.idx);
        const chunk=this.diffThinking(row.idx,row.status,typeof row.thinking==='string'?row.thinking:undefined);
        if(chunk)chunks.push(chunk);
      }
      return chunks;
    }catch{
      if(generation===this.generation)this.lastDataVersion=-1;
      return [];
    }
  }

  close(){
    if(this.closed)return;
    this.closed=true;
    this.generation++;
    // Explicitly drop this reader's cached Rust connection (bounded
    // eviction is the backstop if this release is lost). A reader that
    // never polled holds no Rust connection and sends nothing.
    if(this.rustAttempted)void agyRust({action:'thinking_release',readerId:this.readerId,file:this.file},800).catch(()=>{});
    this.pendingSteps.clear();
  }
}

/** One-shot forced thinking read through the Rust worker for online callers. */
export async function readAgyTurnThinkingAsync(before?:AgyTurnCursor,emitted?:Map<number,string>):Promise<AgyTurnThinkingChunk[]>{
  if(!before)return [];
  const reader=new AgyTurnThinkingReader(before.file,before.step,emitted);
  try{return await reader.readAsync(true);}
  finally{reader.close();}
}
function transcriptCursorTargets(session?:string,file?:string):{candidates:string[];fallback:string}|undefined{
  if(file){
    return {candidates:[path.join(path.dirname(file),'transcript_full.jsonl')],fallback:file};
  }
  if(!session||!/^[a-zA-Z0-9_-]{1,100}$/.test(session))return;
  const home=process.env.USERPROFILE||os.homedir();
  const candidates:string[]=[];
  for(const name of ['antigravity-cli','antigravity']){
    const dir=path.join(home,'.gemini',name,'brain',session,'.system_generated','logs');
    candidates.push(path.join(dir,'transcript_full.jsonl'),path.join(dir,'transcript.jsonl'));
  }
  return {candidates,fallback:candidates[0]};
}
/** Transcript boundary via Rust: the boundary runs inside the
 * agy_turn_result Rust worker (streaming scan, no subprocess spawn and no
 * event-loop read). A Rust reply with a zeroed boundary is a legitimate
 * empty cursor (missing/unreadable target), including exotic PLANNER
 * content, which Rust stringifies with JSON.stringify-equivalent
 * semantics. A missing/malformed reply is a Rust failure, not an empty cursor:
 * return undefined instead of fabricating a zero cursor or rescanning
 * synchronously (the caller then simply omits transcript fields). */
export async function readAgyTranscriptCursorAsync(session?:string,file?:string):Promise<AgyTranscriptCursor|undefined>{
  const targets=transcriptCursorTargets(session,file);
  if(!targets)return undefined;
  const reply=await agyRust<{file?:unknown;fileSize?:unknown;prevText?:unknown;lastUserOffset?:unknown;userCount?:unknown}>({
    action:'transcript_cursor',candidates:targets.candidates,fallback:targets.fallback,
  },4000);
  if(reply&&typeof reply.file==='string'&&typeof reply.fileSize==='number'&&typeof reply.prevText==='string'&&typeof reply.lastUserOffset==='number'&&typeof reply.userCount==='number'){
    return {...(session?{session}:{}),file:reply.file,offset:reply.fileSize,prevText:reply.prevText,lastUserOffset:reply.lastUserOffset,userCount:reply.userCount};
  }
  return undefined;
}
/** Native step/executor maxima via the Rust cursor action: same candidate order
 * (antigravity-cli, then antigravity) and step/executor maxima; the
 * paths are built here and Rust returns the first readable candidate. */
async function readAgyNativeCursorRowAsync(session:string):Promise<{file:string;step:number;executor:number}|undefined>{
  const home=process.env.USERPROFILE||os.homedir();
  const files=['antigravity-cli','antigravity'].map(name=>path.join(home,'.gemini',name,'conversations',session+'.db'));
  const row=await agyRust<{file?:unknown;step?:unknown;executor?:unknown}>({action:'cursor',files},2000);
  if(!row||typeof row.file!=='string'||typeof row.step!=='number'||typeof row.executor!=='number')return;
  return {file:row.file,step:row.step,executor:row.executor};
}
/** Turn cursor capture: native step/executor maxima and fallback order
 * come from the Rust cursor action, the transcript boundary from
 * readAgyTranscriptCursorAsync. */
export async function readAgyTurnCursorAsync(session?:string):Promise<AgyTurnCursor|undefined>{
  if(!session||!/^[a-zA-Z0-9_-]{1,100}$/.test(session))return;
  const native=await readAgyNativeCursorRowAsync(session);if(!native)return;
  const transcript=await readAgyTranscriptCursorAsync(session);
  return {session,...native,...(transcript?{transcriptFile:transcript.file,transcriptOffset:transcript.offset,transcriptPrevText:transcript.prevText,transcriptLastUserOffset:transcript.lastUserOffset,transcriptUserCount:transcript.userCount}:{})};
}
// A recovered transport attempt can survive in result.error, just like an old
// ERROR_MESSAGE. Neither overrides a matching, successful native executor.
function recoveredTransportError(message:string):boolean{
  return /^API error \(attempt \d+\): request failed:/i.test(message)&&
    /(?:tls: bad record MAC|\bEOF\b|connection reset by peer|TLS handshake timeout)/i.test(message);
}
/** Verified native completion from one Rust snapshot: a USER_INPUT step
 * after the cursor, a completed final step owned by a NO_TOOL_CALL
 * executor, and no unrecovered error step in this turn. */
async function readNativeCompletedReplyAsync(before:AgyTurnCursor):Promise<{response:string;lastIdx:number}|undefined>{
  const row=await agyRust<{response?:unknown;lastIdx?:unknown}>({action:'native_completed',file:before.file,beforeStep:before.step,beforeExecutor:before.executor},2500);
  if(!row||typeof row.response!=='string'||!row.response||typeof row.lastIdx!=='number')return;
  return {response:row.response,lastIdx:row.lastIdx};
}
/** Tri-state: Rust false = answered "no contradiction" (including its own
 * DB-error false); undefined = transport failure, which the caller must
 * not mistake for a legit false. */
async function nativeExecutorContradictsCompletionAsync(before:AgyTurnCursor):Promise<boolean|undefined>{
  const reply=await agyRust<boolean>({action:'executor_contradicts',file:before.file,beforeExecutor:before.executor},2500);
  return typeof reply==='boolean'?reply:undefined;
}
async function isStaleOrRecoveredTurnErrorAsync(before:AgyTurnCursor,error:string):Promise<boolean>{
  if(recoveredTransportError(error))return true;
  const reply=await agyRust<boolean>({action:'stale_or_recovered',file:before.file,beforeStep:before.step,error},2500);
  return reply===true;
}
/** Transcript candidate via Rust: the same segment/whole decision and
 * late-write/offset/marker guards run in agy_turn_result, so a completion or
 * error reconciliation no longer reads the transcript synchronously on the
 * gateway thread. A missing reply is a failure, not a legitimate empty
 * candidate. */
async function transcriptReplyCandidateAsync(before:AgyTurnCursor,transcript?:AgyTranscriptCursor):Promise<string|undefined>{
  const file=transcript?.file||before.transcriptFile;
  if(!file)return;
  const captureOffset=transcript?.offset??before.transcriptOffset;
  const capturePrev=transcript?.prevText??before.transcriptPrevText??'';
  const captureUsers=transcript?.userCount??before.transcriptUserCount;
  const captureLastUser=transcript?.lastUserOffset??before.transcriptLastUserOffset??-1;
  const input:Record<string,unknown>={
    action:'transcript_candidate',file,prevText:capturePrev,lastUserOffset:captureLastUser,
  };
  if(captureOffset!==undefined)input.offset=captureOffset;
  if(captureUsers!==undefined)input.userCount=captureUsers;
  if(transcript?.markerOffset!==undefined)input.markerOffset=transcript.markerOffset;
  const reply=await agyRust<{candidate?:unknown}>(input,4000);
  if(reply&&typeof reply==='object'&&Object.prototype.hasOwnProperty.call(reply,'candidate')){
    // candidate:null is a legitimate "no new answer".
    return typeof reply.candidate==='string'&&reply.candidate?reply.candidate:undefined;
  }
  // Rust failure/timeout is not a legitimate empty candidate: report no
  // candidate (callers keep the original result) instead of rescanning
  // the whole transcript synchronously.
  return undefined;
}
/** Verified-completion reconciliation in one Rust BEGIN snapshot: the
 * executor gate, final-step response and error scan run in the worker;
 * result/streamed text is passed in and only the completed result
 * object comes back. */
async function reconcileViaSqliteAsync(result:any,before:AgyTurnCursor,streamed?:ReadonlyMap<string,string>):Promise<any|undefined>{
  const streamedObject:Record<string,string>={};
  if(streamed)for(const [key,value] of streamed)streamedObject[key]=value;
  const completed=await agyRust<any>({action:'reconcile_sqlite',file:before.file,beforeStep:before.step,beforeExecutor:before.executor,result,streamed:streamedObject},2500);
  if(!completed||typeof completed!=='object')return;
  return completed;
}
/** SUCCESS repair, ERROR reconciliation and stream-end recovery via the
 * Rust worker, identical branch order to the former sync paths: SUCCESS
 * repair (native first, transcript second; only a prefix relationship or
 * exact streamed agreement is repaired, so a genuinely different final
 * answer is never overwritten), ERROR via SQLite then transcript-assisted
 * recovery (candidate must agree with result/streamed, error must be
 * stale-or-recovered, executor must not contradict), and stream-end
 * recovery synthesizing SUCCESS from verified native completion or a
 * transcript PLANNER agreeing with the streamed agent_response.
 * Transcript candidate scans run through agy_turn_result. */
async function repairSuccessfulResponseAsync(result:any,before:AgyTurnCursor,streamed?:ReadonlyMap<string,string>,transcript?:AgyTranscriptCursor):Promise<any>{
  const current=typeof result.response==='string'?result.response:'';
  const streamedValues=streamed?[...streamed.values()]:[];
  const native=(await readNativeCompletedReplyAsync(before))?.response;
  if(native&&native.trimEnd()!==current.trimEnd()){
    const repairable=!current.trim()||native.trimEnd().startsWith(current.trimEnd())||current.trimEnd().startsWith(native.trimEnd())||streamedValues.some(value=>value.trimEnd()===native.trimEnd());
    if(repairable)return {...result,response:native};
    return result;
  }
  if(native)return result;
  const candidate=await transcriptReplyCandidateAsync(before,transcript);
  if(candidate&&candidate.trimEnd()!==current.trimEnd()){
    const repairable=!current.trim()||candidate.trimEnd().startsWith(current.trimEnd())||current.trimEnd().startsWith(candidate.trimEnd());
    if(repairable)return {...result,response:candidate};
  }
  return result;
}
export async function reconcileAgyTurnResultAsync(result:any,before?:AgyTurnCursor,streamed?:ReadonlyMap<string,string>,transcript?:AgyTranscriptCursor):Promise<any>{
  if(!result||typeof result!=='object'||!before||result.conversation_id!==before.session)return result;
  if(result.status==='SUCCESS')return repairSuccessfulResponseAsync(result,before,streamed,transcript);
  if(result.status!=='ERROR'||typeof result.error!=='string')return result;
  const viaSqlite=await reconcileViaSqliteAsync(result,before,streamed);
  if(viaSqlite)return viaSqlite;
  const candidate=await transcriptReplyCandidateAsync(before,transcript);
  if(!candidate||await nativeExecutorContradictsCompletionAsync(before)!==false)return result;
  const resultMatches=typeof result.response==='string'&&result.response.trimEnd()===candidate.trimEnd();
  const streamedMatches=(streamed?[...streamed.values()]:[]).some(value=>value.trimEnd()===candidate.trimEnd());
  if((!resultMatches&&!streamedMatches)||!await isStaleOrRecoveredTurnErrorAsync(before,result.error))return result;
  const {error,...completed}=result;
  return {...completed,status:'SUCCESS',response:resultMatches?result.response:candidate};
}
export async function recoverCompletedAgyTurnResultAsync(before?:AgyTurnCursor,streamed?:ReadonlyMap<string,string>,transcript?:AgyTranscriptCursor):Promise<any|undefined>{
  if(!before)return;
  const native=await readNativeCompletedReplyAsync(before);
  if(native)return {conversation_id:before.session,status:'SUCCESS',response:native.response};
  const candidate=await transcriptReplyCandidateAsync(before,transcript);
  if(candidate&&(streamed?[...streamed.values()]:[]).some(value=>value.trimEnd()===candidate.trimEnd()))return {conversation_id:before.session,status:'SUCCESS',response:candidate};
  return;
}
