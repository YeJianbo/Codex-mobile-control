import type {ThreadRecord} from '../types.js';

type Entry={id:string;source:string;sourceStatus:ThreadRecord['status'];revision:number;at:number;status:ThreadRecord['status'];pending?:Promise<void>;dueNotified?:boolean};
const RECHECK_MS=5000;
const STATIC_RECHECK_MS=60000;
// Running entries must notice completion/failure within seconds. Static
// error/interrupted history entries back off to 60s so a long tail of
// finished-failed threads does not invalidate the sidebar delta cache and
// re-issue thread/read every 5s. Other statuses keep the legacy 5s
// cadence: sidebar-status.test.mjs asserts a completed entry signals
// again 5s after a discarded pending result, so widening those to 60s
// would break that contract.
const recheckIntervalMs=(status:ThreadRecord['status'])=>status==='error'||status==='interrupted'?STATIC_RECHECK_MS:RECHECK_MS;
// at===0 is the never-refreshed / lifecycle-changed sentinel: always due,
// regardless of interval (and of the wall-clock origin in mocked time).
const recheckDue=(at:number,now:number,status:ThreadRecord['status'])=>at===0||now-at>=recheckIntervalMs(status);
const isStaticStatus=(status:ThreadRecord['status'])=>status==='error'||status==='interrupted';
// Separate bounds per partition: at least 4096 static history entries fit,
// and neither partition can evict the other's entries.
const ACTIVE_MAX=1024;
const STATIC_MAX=4096;
export class SidebarStatusCache {
  // Access-ordered maps: a hit moves its entry to the tail, so eviction
  // only ever looks at the head and stays O(1).
  private activeEntries=new Map<string,Entry>();
  private staticEntries=new Map<string,Entry>();
  // Entries refused by a full partition live here only while their first
  // check is in flight, so concurrent reads still dedupe by id.
  private overflowPending=new Map<string,Entry>();
  revision=0;
  private dueRevisionCount=0;
  private holds(entry:Entry){return this.activeEntries.get(entry.id)===entry||this.staticEntries.get(entry.id)===entry;}
  // Place entry in its status partition. False when the partition is full
  // and its head must be kept (pending, or a still-unexpired static entry);
  // existing entries are then never evicted for a newcomer.
  private admit(entry:Entry):boolean{
    const isStatic=isStaticStatus(entry.status);
    const target=isStatic?this.staticEntries:this.activeEntries;
    const source=isStatic?this.activeEntries:this.staticEntries;
    const capacity=isStatic?STATIC_MAX:ACTIVE_MAX;
    if(target.get(entry.id)===entry){target.delete(entry.id);target.set(entry.id,entry);return true;}
    while(target.size>=capacity){
      const oldestId=target.keys().next().value!;
      const oldest=target.get(oldestId)!;
      if(oldest.pending||(isStatic&&!recheckDue(oldest.at,Date.now(),oldest.status)))return false;
      target.delete(oldestId);
    }
    source.delete(entry.id);
    target.set(entry.id,entry);
    return true;
  }
  // Poll from the sidebar view revision: an entry crossing its recheck interval
  // due time bumps the revision exactly once until read() refreshes it, so
  // the sidebar delta fast path stays valid between real expiries instead
  // of expiring every second, while running/waiting statuses are still
  // rechecked on their real due time. Pending entries are already being
  // rechecked and never signal.
  recheckRevision(now=Date.now()):number{
    for(const entries of [this.activeEntries,this.staticEntries])
      for(const entry of entries.values()){
        if(!entry.dueNotified&&!entry.pending&&recheckDue(entry.at,now,entry.status)){
          entry.dueNotified=true;this.dueRevisionCount++;
        }
      }
    return this.dueRevisionCount;
  }
  read(thread:Pick<ThreadRecord,'id'|'status'|'updatedAt'>,refresh:()=>Promise<string>):ThreadRecord['status']{
    const source=JSON.stringify([thread.updatedAt,thread.status]);
    let entry=this.activeEntries.get(thread.id)??this.staticEntries.get(thread.id)??this.overflowPending.get(thread.id);
    if(!entry){entry={id:thread.id,source,sourceStatus:thread.status,revision:0,at:0,status:thread.status};}
    else if(entry.source!==source){
      if(entry.sourceStatus!==thread.status){entry.at=0;entry.dueNotified=false;}
      entry.source=source;entry.sourceStatus=thread.status;entry.revision++;entry.status=thread.status;
    }
    // Admission also records the access. A refused entry with no cached
    // home is tracked in overflowPending so its first check still runs
    // (and dedupes) even though it will not occupy the cache afterwards.
    if(this.admit(entry))this.overflowPending.delete(entry.id);
    else if(!this.holds(entry))this.overflowPending.set(entry.id,entry);
    if(!entry.pending&&recheckDue(entry.at,Date.now(),entry.status)){
      const target=entry,revision=entry.revision;
      // Streaming timestamps invalidate stale results without restarting the
      // status-check interval. Actual lifecycle changes still recheck at once.
      target.at=Date.now();target.dueNotified=false;
      // Updated metadata invalidates the result, not the work already in flight.
      target.pending=Promise.resolve().then(refresh).then(status=>{if(target.revision===revision&&target.status!==status){
          target.status=status as ThreadRecord['status'];
          this.revision++;
          if(this.holds(target))this.admit(target);
        }})
        .catch(()=>{}).finally(()=>{if(target.revision===revision){target.at=Date.now();target.dueNotified=false;}target.pending=undefined;
          // Overflow entries leave no static trace behind; a check that
          // found the thread live gets one attempt at the active pool.
          if(this.overflowPending.get(target.id)===target){this.overflowPending.delete(target.id);if(!isStaticStatus(target.status))this.admit(target);}
        });
    }
    return entry.status;
  }
}
