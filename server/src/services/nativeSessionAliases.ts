import type {StateStore} from './stateStore.js';

/** Shared alias snapshot state for the native session indexes.
 * Synchronous readers (isAliasedThread, mapping) only ever see the published
 * map; builders publish into it atomically. A monotonic sequence guards
 * publication: a slow async refresh started before a newer registration or
 * refresh can never overwrite the newer snapshot. Each index owns its own
 * instance, so registrations and refreshes stay independent. */
export class NativeSessionAliases {
  private snapshot=new Map<string,string>();
  private aliasedThreads=new Set<string>();
  private seq=0;
  private builder?:()=>Promise<Map<string,string>>;
  private syncBuild?:()=>Map<string,string>;
  private refreshFlight?:Promise<void>;

  private publish(current:Map<string,string>){
    this.snapshot=current;
    this.aliasedThreads=new Set(current.values());
  }
  current():Map<string,string>{
    // A synchronous provider stays dynamic: re-running it on every lookup
    // (and republishing) is the original contract, so membership follows
    // the provider's latest build rather than the registration snapshot.
    if(this.syncBuild)this.publish(this.syncBuild());
    return this.snapshot;
  }
  hasThread(threadId:string){return this.aliasedThreads.has(threadId);}
  /** Synchronous provider (in-memory); publishes immediately and
   * invalidates any async refresh still in flight. */
  setAliases(build:()=>Map<string,string>){
    this.seq++;
    this.builder=undefined;
    this.syncBuild=build;
    this.refreshFlight=undefined;
    this.publish(build());
  }
  /** Async provider (production watcher): refreshes through the Rust
   * sidebar projection, coalesced into one flight per refresh round.
   * No fire-and-forget: the first list/read awaits the refresh itself, so a
   * failed read surfaces to the caller. The published snapshot is kept only
   * for synchronous membership queries (isAliasedThread). */
  setAliasesAsync(build:()=>Promise<Map<string,string>>){
    this.seq++;
    this.builder=build;
    this.syncBuild=undefined;
    this.refreshFlight=undefined;
  }
  /** Watcher teardown: in-flight refreshes must not publish afterwards.
   * The last published snapshot is retained for membership queries.
   * Returns whether the owner was the active async provider. */
  invalidateRefresh(owner:()=>Promise<Map<string,string>>){
    if(this.builder!==owner)return false;
    this.seq++;
    this.builder=undefined;
    this.syncBuild=undefined;
    this.refreshFlight=undefined;
    return true;
  }
  refresh():Promise<void>{
    if(this.refreshFlight)return this.refreshFlight;
    const build=this.builder;
    if(!build)return Promise.resolve();
    const seq=++this.seq;
    const flight=build()
      .then(current=>{if(seq===this.seq)this.publish(current);})
      .finally(()=>{if(this.refreshFlight===flight)this.refreshFlight=undefined;});
    this.refreshFlight=flight;
    return flight;
  }
}

/** Async Rust projection batch (session field included), cached by
 * agent-meta revision; test doubles without it keep per-thread reads. */
export function sessionAliasProvider(store:StateStore,prefix:string):()=>Promise<Map<string,string>>{
  return async()=>{
    const ids=store.threads.filter(thread=>thread.id.startsWith(prefix)).map(thread=>thread.id);
    const metas=typeof store.sidebarAgentMeta==='function'
      ? await store.sidebarAgentMeta(ids)
      : new Map(ids.map(id=>[id,store.readAgentMeta(id)] as const));
    const aliases=new Map<string,string>();
    for(const [threadId,meta] of metas){
      const session=(meta as {session?:unknown}|undefined)?.session;
      if(typeof session==='string'&&session)aliases.set(session,threadId);
    }
    return aliases;
  };
}
