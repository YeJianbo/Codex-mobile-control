import {codexGoalFile,type CodexGoal,type GoalSnapshotEntry} from './codexGoals.js';
import {rustRead} from './rustRead.js';

type GoalReadPayload={version?:unknown;unchanged?:unknown;goals?:unknown;base?:unknown;removed?:unknown};
type GoalReadResult=
  |{unchanged:true;version:string}
  |{unchanged:false;snapshot:Map<string,CodexGoal>;version:string|null;delta?:true}
  |null;

function payloadVersion(payload:GoalReadPayload):string|null{
  return typeof payload.version==='string'&&payload.version?payload.version:null;
}

function projectedGoalMap(raw:unknown):Map<string,CodexGoal>|null{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const goals=(raw as GoalReadPayload).goals;
  if(!Array.isArray(goals))return null;
  const map=new Map<string,CodexGoal>();
  for(const entry of goals){
    if(!Array.isArray(entry)||entry.length!==2||typeof entry[0]!=='string'||!entry[1]||typeof entry[1]!=='object')return null;
    const [threadId,goal]=entry as GoalSnapshotEntry;
    map.set(threadId,goal);
  }
  return map;
}

async function readBackgroundGoals(knownVersion:string|null,previous:Map<string,CodexGoal>|null):Promise<GoalReadResult>{
  const payload=await rustRead<GoalReadPayload>('codex_goals',{file:codexGoalFile(),delta:true,...(knownVersion?{knownVersion}:{})}).catch(()=>undefined);
  if(!payload||typeof payload!=='object'||Array.isArray(payload))return null;
  if(payload.unchanged===true){
    const version=payloadVersion(payload);
    return version?{unchanged:true,version}:null;
  }
  const snapshot=projectedGoalMap(payload);
  if(snapshot===null)return null;
  if(payload.base!==undefined){
    const version=payloadVersion(payload);
    if(!previous||!knownVersion||payload.base!==knownVersion||!version||!Array.isArray(payload.removed))return null;
    const next=new Map(previous);
    for(const id of payload.removed){
      if(typeof id!=='string')return null;
      next.delete(id);
    }
    for(const [id,goal] of snapshot){
      const objective=goal.objective??previous.get(id)?.objective;
      if(typeof objective!=='string')return null;
      // All optional fields are authoritative, even when a budget or goal ID was cleared.
      next.set(id,{...goal,objective});
    }
    return {unchanged:false,snapshot:next,version,delta:true};
  }
  return {unchanged:false,snapshot,version:payloadVersion(payload)};
}

function sameGoalSnapshot(a:Map<string,CodexGoal>,b:Map<string,CodexGoal>):boolean{
  if(a.size!==b.size)return false;
  for(const [id,goal] of b){
    const prev=a.get(id);
    if(!prev||prev.objective!==goal.objective||prev.status!==goal.status||prev.tokensUsed!==goal.tokensUsed||prev.tokenBudget!==goal.tokenBudget||prev.timeUsedSeconds!==goal.timeUsedSeconds||prev.goalId!==goal.goalId||prev.createdAtMs!==goal.createdAtMs||prev.updatedAtMs!==goal.updatedAtMs)return false;
  }
  return true;
}

/**
 * Codex's goals database used to be opened and queried synchronously on the
 * main event loop for every sidebar render, status check and scheduler tick.
 * Serve the last background snapshot (staleness bounded by one TTL) and
 * refresh single-flight on a background lane instead.
 */
class CodexGoalSnapshotService{
  private current:Map<string,CodexGoal>|null=null;
  private version:string|null=null;
  private reading?:Promise<Map<string,CodexGoal>|null>;
  private afterReading?:Promise<Map<string,CodexGoal>|null>;
  private at=0;
  private readSeq=0;
  private failures=0;
  private static readonly TTL_MS=3000;
  private static readonly MAX_BACKOFF_MS=60000;
  /** Effective TTL: a broken database must not turn every request into a new
   * worker task, so failures stretch the interval instead of retrying hot. */
  private get ttlMs():number{
    return Math.min(CodexGoalSnapshotService.MAX_BACKOFF_MS,CodexGoalSnapshotService.TTL_MS*(1<<Math.min(this.failures,6)));
  }
  snapshot():Map<string,CodexGoal>|null{
    if(Date.now()-this.at>=this.ttlMs)this.refresh();
    return this.current;
  }
  async latest():Promise<Map<string,CodexGoal>|null>{
    this.snapshot();
    while(this.reading)await this.reading;
    return this.failures?null:this.current;
  }
  goals():Map<string,CodexGoal>{
    const current=this.snapshot();
    return new Map([...current??[]].filter(([,goal])=>goal.status!=='complete'));
  }
  async forEdit(threadId:string){
    const seq=this.readSeq,before=this.current;
    const payload=await rustRead<GoalReadPayload>('codex_goals',{file:codexGoalFile(),threadId}).catch(()=>undefined);
    if(this.readSeq!==seq){
      // A write landed while the direct read was in flight; its payload may
      // predate it. Align to the newest snapshot instead: saved() (or a
      // post-invalidation publish) replaced the map identity, while a bare
      // invalidation leaves it untouched and needs a fresh read.
      if(this.current!==before)return this.current?.get(threadId)??null;
      const snapshot=await this.refreshNow();
      return snapshot===null?null:snapshot.get(threadId);
    }
    const snapshot=projectedGoalMap(payload)??await this.refreshNow();
    return snapshot===null?null:snapshot.get(threadId);
  }
  // Invalidate in-flight reads and replace the Map before PATCH resolves.
  // An immediate sidebar delta must never replay the pre-edit objective.
  saved(threadId:string,goal:CodexGoal){
    this.invalidate();
    const next=new Map(this.current);
    const prev=next.get(threadId);
    next.set(threadId,prev&&(!goal.goalId||prev.goalId===goal.goalId)?{...prev,...goal}:goal);
    this.current=next;
  }
  /** A goal write happened: the next refresh must scan, and an older read
   * that is still in flight must not publish over the post-write state. */
  invalidate(){
    this.at=0;this.readSeq++;this.reading=undefined;this.afterReading=undefined;this.version=null;
  }
  /** Force a synchronous post-write refresh (goal/continue answers with it).
   * Concurrent callers share one follow-up scan queued behind the in-flight
   * read instead of each invalidating into a competing full scan: the
   * follow-up starts only after the current read settles, so its database
   * read still executes after every write made before these calls. */
  refreshNow():Promise<Map<string,CodexGoal>|null>{
    if(this.reading){
      if(!this.afterReading){
        const seq=this.readSeq;
        const queued=this.reading.then(()=>{
          if(this.afterReading===queued)this.afterReading=undefined;
          // A write (saved/invalidate) since enqueueing supersedes this
          // queued refresh: settle with the current map instead of
          // invalidating and rescanning over the newer state.
          if(seq!==this.readSeq)return this.current;
          this.invalidate();
          return this.refresh();
        });
        this.afterReading=queued;
      }
      return this.afterReading;
    }
    this.invalidate();
    return this.refresh();
  }
  refresh():Promise<Map<string,CodexGoal>|null>{
    const seq=this.readSeq;
    const known=this.version;
    // A post-write refresh must not deduplicate against a pre-write read.
    this.reading??=readBackgroundGoals(known,this.current)
      .then(result=>{
        // Only the newest read may publish: a scan that started before a goal
        // write must never overwrite the snapshot taken after it. Identical
        // content keeps the previous Map identity: the sidebar delta fast
        // path keys on this object, so a fresh Map per TTL refresh would
        // force a full sidebar rebuild every TTL even when nothing changed.
        if(seq===this.readSeq){
          if(result&&result.unchanged){
            this.version=result.version;
            this.failures=0;
            this.at=Date.now();
            return this.current;
          }
          const snapshot=result?result.snapshot:null;
          if(snapshot===null&&this.current!==null)this.failures=Math.min(this.failures+1,6);
          else this.failures=0;
          this.version=result?result.version:null;
          if(result?.delta||snapshot===null||this.current===null||!sameGoalSnapshot(this.current,snapshot))this.current=snapshot;
          this.at=Date.now();
          return snapshot;
        }
        // Stale scans never hand their snapshot to awaiters: chain to the
        // post-invalidation read, or to the map saved() already replaced.
        return this.reading??this.current;
      })
      .catch(error=>{
        if(seq!==this.readSeq)return this.reading??this.current;
        this.failures=Math.min(this.failures+1,6);
        this.at=Date.now();
        console.warn('Codex goal snapshot refresh failed:',(error as Error).message);
        return null;
      })
      .finally(()=>{if(seq===this.readSeq)this.reading=undefined;});
    return this.reading;
  }
}

export const codexGoalSnapshot=new CodexGoalSnapshotService();
