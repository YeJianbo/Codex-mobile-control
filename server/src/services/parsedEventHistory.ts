import type {DatabaseSync,StatementSync} from 'node:sqlite';
import type {GatewayEvent} from '../types.js';
import {coalesceMessageDeltas} from './historyEventFold.js';

type HistoryTable='codex_live_events'|'agent_history';
type CachedHistory={events:GatewayEvent[];snapshots:Map<string,number>;bytes:number;lastSeq:number;afterSeq:number;dirty:boolean};
// JSON byte length misses object headers, array slots and separately allocated
// property strings. Thousands of tiny deltas can cost far more than their text.
const maxBytes=8*1024*1024,maxThreads=24;
// One visibly active thread may fold to 20MB+ (Pi keeps 8.9MB of tool output
// even after merging every token fragment). Refusing to cache it made every
// poll re-parse the whole table; allow a single oversized entry by evicting
// everything else, so the open conversation stays warm without raising the
// budget for every other thread.
const maxSingleBytes=32*1024*1024;
const eventBytes=(payload:string)=>512+payload.length*2;

/** One parsed-history budget for all harnesses; SQLite remains the source of truth. */
export class ParsedEventHistory {
  private readonly reads=new Map<string,CachedHistory>();
  private readonly statements=new Map<HistoryTable,StatementSync>();
  private bytes=0;
  constructor(private readonly db:DatabaseSync){}

  markDirty(table:HistoryTable,threadId:string):void{
    const cached=this.reads.get(`${table}:${threadId}`);if(cached)cached.dirty=true;
  }
  invalidate(table:HistoryTable,threadId:string):void{this.evict(`${table}:${threadId}`);}
  private evict(key:string):void{
    const cached=this.reads.get(key);if(cached)this.bytes-=cached.bytes;
    this.reads.delete(key);
  }
  read(table:HistoryTable,threadId:string,afterSeq=0):GatewayEvent[]{
    // A transaction-local view may contain uncommitted inserts or deletes.
    // Never let a rollback leave that view in the shared parsed cache.
    const transactional=this.db.isTransaction,key=`${table}:${threadId}`;
    let cached=transactional?undefined:this.reads.get(key);
    if(cached&&cached.afterSeq!==afterSeq){this.evict(key);cached=undefined;}
    if(cached&&!cached.dirty){this.reads.delete(key);this.reads.set(key,cached);return cached.events.slice();}
    let statement=this.statements.get(table);
    if(!statement){
      statement=this.db.prepare(`SELECT seq,payload FROM ${table} WHERE thread_id=? AND seq>? ORDER BY seq`);
      this.statements.set(table,statement);
    }
    // Stream database rows: a long turn can contain hundreds of MB of replaced
    // diff snapshots. Materializing every payload before parsing multiplies RAM.
    const snapshots=new Map(cached?.snapshots),positions=new Map<string,number>();
    let bytes=cached?.bytes??0,lastSeq=cached?.lastSeq??afterSeq;
    const events:(GatewayEvent|undefined)[]=cached?.events.slice()??[];
    events.forEach((event,index)=>{if(event?.type==='diff.updated'&&event.turnId)positions.set(event.turnId,index);});
    for(const row of statement.iterate(threadId,lastSeq) as Iterable<{seq:number;payload:string}>){
      const event=JSON.parse(row.payload) as GatewayEvent,size=eventBytes(row.payload);
      if(event.type==='diff.updated'&&event.turnId){
        const previous=positions.get(event.turnId);
        if(previous!==undefined){events[previous]=undefined;bytes-=snapshots.get(event.turnId)!;}
        positions.set(event.turnId,events.length);snapshots.set(event.turnId,size);
      }
      bytes+=size;events.push(event);lastSeq=row.seq;
    }
    // A diff replaces the same turn's previous snapshot. Full originals remain
    // on disk for exact event-ID reads; message and tool fragments stay intact.
    const retained=events.filter((event):event is GatewayEvent=>event!==undefined);
    // Pi stores one reasoning.summary row per token fragment (41k rows / 12.7MB
    // in one measured session). Folding before the cache decision keeps the
    // decoded transcript inside the 8MB budget, so polls after the first one no
    // longer re-parse the whole table; exact event-id reads still hit SQLite.
    if(table==='agent_history'){
      const folded=coalesceMessageDeltas(retained);
      const foldedBytes=folded.reduce((sum,event)=>sum+512+JSON.stringify(event).length*2,0);
      if(cached)this.evict(key);
      if(!transactional&&foldedBytes<=maxSingleBytes){
        while(this.reads.size&&(this.reads.size>=maxThreads||this.bytes+foldedBytes>maxBytes))this.evict(this.reads.keys().next().value!);
        this.reads.set(key,{events:folded,snapshots,bytes:foldedBytes,lastSeq,afterSeq,dirty:false});this.bytes+=foldedBytes;
      }
      return folded.slice();
    }
    if(cached)this.evict(key);
    if(!transactional&&bytes<=maxBytes){
      while(this.reads.size&&(this.reads.size>=maxThreads||this.bytes+bytes>maxBytes))this.evict(this.reads.keys().next().value!);
      this.reads.set(key,{events:retained,snapshots,bytes,lastSeq,afterSeq,dirty:false});this.bytes+=bytes;
    }
    // Extending the private cache cannot change an earlier caller's array.
    return retained.slice();
  }
}
