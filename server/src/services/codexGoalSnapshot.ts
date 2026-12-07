import {isMainThread} from 'node:worker_threads';
import {readCodexGoalSnapshot,type CodexGoal} from './codexGoals.js';
import {historyWorkerCall} from './historyWorkers.js';

/**
 * Codex's goals database used to be opened and queried synchronously on the
 * main event loop for every sidebar render, status check and scheduler tick.
 * Serve the last background snapshot (staleness bounded by one TTL) and
 * refresh single-flight on a background lane instead.
 */
class CodexGoalSnapshotService{
  private current:Map<string,CodexGoal>|null=null;
  private reading?:Promise<Map<string,CodexGoal>|null>;
  private at=0;
  private readSeq=0;
  private failures=0;
  private static readonly TTL_MS=3000;
  private static readonly MAX_BACKOFF_MS=60000;
  /** Effective TTL: a broken database must not turn every request into a new
   * worker task, so failures stretch the interval instead of retrying hot. */
  private get ttlMs():number{
    return CodexGoalSnapshotService.TTL_MS*Math.min(1<<Math.min(this.failures,6),64);
  }
  snapshot():Map<string,CodexGoal>|null{
    if(Date.now()-this.at>=this.ttlMs)this.refresh();
    return this.current;
  }
  goals():Map<string,CodexGoal>{
    const current=this.snapshot();
    return new Map([...current??[]].filter(([,goal])=>goal.status!=='complete'));
  }
  /** A goal write happened: the next refresh must scan, and an older read
   * that is still in flight must not publish over the post-write state. */
  invalidate(){
    this.at=0;this.readSeq++;this.reading=undefined;
  }
  /** Force a synchronous post-write refresh (goal/continue answers with it). */
  refreshNow():Promise<Map<string,CodexGoal>|null>{
    this.invalidate();
    return this.refresh();
  }
  refresh():Promise<Map<string,CodexGoal>|null>{
    const seq=this.readSeq;
    this.reading??=(isMainThread?historyWorkerCall<Map<string,CodexGoal>|null>('readCodexGoalSnapshot',[],'background'):
      Promise.resolve(readCodexGoalSnapshot()))
      .then(snapshot=>{
        if(snapshot===null&&this.current!==null)this.failures=Math.min(this.failures+1,6);
        else this.failures=0;
        // Only the newest read may publish: a scan that started before a goal
        // write must never overwrite the snapshot taken after it.
        if(seq===this.readSeq){this.current=snapshot;this.at=Date.now();}
        return snapshot;
      })
      .catch(error=>{
        this.failures=Math.min(this.failures+1,6);
        this.at=Date.now();
        console.warn('Codex goal snapshot refresh failed:',(error as Error).message);
        return null;
      })
      .finally(()=>{this.reading=undefined;});
    return this.reading;
  }
}

export const codexGoalSnapshot=new CodexGoalSnapshotService();
