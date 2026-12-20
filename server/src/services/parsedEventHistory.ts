import type {DatabaseSync,StatementSync} from 'node:sqlite';
import type {GatewayEvent} from '../types.js';
import {coalesceMessageDeltas} from './historyEventFold.js';

type HistoryTable='codex_live_events'|'agent_history';
type HistoryRow={seq:number;payload:string;folded?:boolean};
type CachedHistory={events:GatewayEvent[];snapshots:Map<string,number>;bytes:number;lastSeq:number;afterSeq:number;dirty:boolean;deferredOnly:boolean};
// JSON byte length misses object headers, array slots and separately allocated
// property strings. Thousands of tiny deltas can cost far more than their text.
// A gateway serving many concurrent conversations rotated the same parsed
// transcripts in and out of a 8MB / 24-thread cache, so every poll re-parsed its
// whole table; the larger budget keeps the active set warm.
const maxBytes=24*1024*1024,maxThreads=48;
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
  clear():void{this.reads.clear();this.bytes=0;}
  pageStart(table:HistoryTable,threadId:string,deferOutput:boolean){
    const page=this.reads.get(`${table}:${threadId}`);
    return page?.deferredOnly&&!deferOutput?undefined:page?.afterSeq;
  }
  private evict(key:string):void{
    const cached=this.reads.get(key);if(cached)this.bytes-=cached.bytes;
    this.reads.delete(key);
  }
  read(table:HistoryTable,threadId:string,afterSeq=0,seed?:readonly HistoryRow[],deferOutput=false):GatewayEvent[]{
    // A transaction-local view may contain uncommitted inserts or deletes.
    // Never let a rollback leave that view in the shared parsed cache.
    const transactional=this.db.isTransaction,key=`${table}:${threadId}`;
    let cached=transactional?undefined:this.reads.get(key);
    // A full page can serve a preview, never the other way round.
    // Retain the previous window until its replacement fits. An oversized
    // full read must not evict the same conversation's compact mobile page.
    if(cached&&(cached.afterSeq!==afterSeq||(!deferOutput&&cached.deferredOnly)))cached=undefined;
    if(cached&&!cached.dirty){this.reads.delete(key);this.reads.set(key,cached);return cached.events.slice();}
    let statement=this.statements.get(table);
    if(!statement){
      statement=this.db.prepare(`SELECT seq,payload FROM ${table} WHERE thread_id=? AND seq>? ORDER BY seq`);
      this.statements.set(table,statement);
    }
    // Stream database rows: a long turn can contain hundreds of MB of replaced
    // diff snapshots. Materializing every payload before parsing multiplies RAM.
    const rows=seed&&!cached&&!transactional?seed:statement.iterate(threadId,cached?.lastSeq??afterSeq) as Iterable<HistoryRow>;
    let bytes=cached?.bytes??0,lastSeq=cached?.lastSeq??afterSeq;
    const snapshots=new Map(cached?.snapshots),positions=new Map<string,number>();
    const events:(GatewayEvent|undefined)[]=[];
    let replacesCachedDiff=false;
    let deferredOnly=cached?.deferredOnly??false;
    const folded=table==='agent_history';
    const stream=(event:GatewayEvent)=>event.type==='message.delta'||event.type==='reasoning.summary';
    const premerged=seed?new Set<GatewayEvent>():undefined;
    for(const row of rows){
      const event=JSON.parse(row.payload) as GatewayEvent;
      let size=eventBytes(row.payload);
      // Match the Rust preview for SQLite reads, appends and richer payloads.
      // Keep hidden entries in place until the mobile visibility filter runs.
      if(deferOutput&&event.type==='tool.output'&&event.eventId){
        if(event.text){
          event.text=event.text.includes('codex_internal_context')?'codex_internal_context':'';
          size=eventBytes(JSON.stringify(event));
        }
        deferredOnly=true;
      }
      if(row.folded)premerged!.add(event);
      if(event.type==='diff.updated'&&event.turnId){
        const previous=positions.get(event.turnId);
        if(previous!==undefined)events[previous]=undefined;
        else if(cached?.snapshots.has(event.turnId))replacesCachedDiff=true;
        bytes-=snapshots.get(event.turnId)??0;
        positions.set(event.turnId,events.length);snapshots.set(event.turnId,size);
      }
      // Unfolded rows already have a serialized size. Re-encoding every
      // command body to weigh the cache costs more than parsing it.
      if(!folded||!stream(event))bytes+=size;
      events.push(event);lastSeq=row.seq;
    }
    if(cached&&lastSeq===cached.lastSeq){
      cached.dirty=false;
      this.reads.delete(key);this.reads.set(key,cached);
      return cached.events.slice();
    }
    const added=events.filter((event):event is GatewayEvent=>event!==undefined);
    let page:GatewayEvent[];
    if(cached&&folded&&!replacesCachedDiff&&cached.events.length){
      // Only the last stream can continue across an append. The folder
      // copies it on change, so previous readers keep their original view.
      const tail=cached.events[cached.events.length-1];
      const suffix=coalesceMessageDeltas([tail,...added],premerged);
      page=cached.events.slice(0,-1).concat(suffix);
      bytes=cached.bytes;
      if(suffix[0]!==tail)bytes-=eventBytes(JSON.stringify(tail));
      for(let i=suffix[0]===tail?1:0;i<suffix.length;i++)bytes+=eventBytes(JSON.stringify(suffix[i]));
    }else{
      // Removing a cached diff can join runs anywhere in the old page.
      const prefix=replacesCachedDiff?cached!.events.filter(event=>
        event.type!=='diff.updated'||!event.turnId||!positions.has(event.turnId)):cached?.events;
      const retained=prefix?prefix.concat(added):added;
      page=folded?coalesceMessageDeltas(retained,premerged):retained;
      if(replacesCachedDiff&&folded)bytes=page.reduce((sum,event)=>sum+eventBytes(JSON.stringify(event)),0);
      else if(folded)for(const event of page)if(stream(event))bytes+=eventBytes(JSON.stringify(event));
    }
    const fits=!transactional&&bytes<=(folded?maxSingleBytes:maxBytes);
    if(cached||fits)this.evict(key);
    if(fits){
      while(this.reads.size&&(this.reads.size>=maxThreads||this.bytes+bytes>maxBytes))this.evict(this.reads.keys().next().value!);
      this.reads.set(key,{events:page,snapshots,bytes,lastSeq,afterSeq,dirty:false,deferredOnly});this.bytes+=bytes;
    }
    // Extending the private cache cannot change an earlier caller's array.
    return page.slice();
  }
}
