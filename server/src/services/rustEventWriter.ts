import type {HostEventCursor} from './agentHostProtocol.js';
import {RustChannel,rustCount} from './rustTransport.js';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const binary=fileURLToPath(new URL(process.platform==='win32'?'cmc-write-v2.exe':'cmc-write',import.meta.url));
export type EventWriteRow={kind:string;threadId:string|null;payload:string;key?:string;agent:boolean;codex:boolean;active:boolean;threadActive?:boolean;historyOnly?:boolean;completedAtMs?:number};
// mux/write.rs rejects a frame when payload.len()+1 exceeds 32MiB. Leave
// headroom for channel framing and keep one frame well below the hard cap.
export const EVENT_FRAME_BYTES=32*1024*1024-64*1024;
// Large payloads travel as one chunked transaction on this same channel:
// raw payload fragments (no re-encoding of the whole string), paced by a
// per-part progress ack so at most one fragment is in flight. The hard
// bound is SQLite's own maximum payload length, checked on the original
// payload bytes; beyond it the write is rejected explicitly.
const EVENT_CHUNK_CHARS=256*1024;
const EVENT_PAYLOAD_MAX=1_000_000_000;
export type EncodedEventRow={json:string;bytes:number};
export function encodeEventRow(row:EventWriteRow):EncodedEventRow{
  const json=JSON.stringify(row);
  return {json,bytes:Buffer.byteLength(json,'utf8')};
}
export function eventFrameBytes(rows:readonly EncodedEventRow[],trim:number|null,cursors?:HostEventCursor[]):number{
  let rowBytes=rows.length>1?rows.length-1:0;
  for(const row of rows)rowBytes+=row.bytes;
  // {"id":<max safe integer>,"rows":[...],"trim":...} plus optional cursors.
  let bytes=6+16+9+rowBytes+1+8+Buffer.byteLength(JSON.stringify(trim),'utf8');
  if(cursors!==undefined)bytes+=11+Buffer.byteLength(JSON.stringify(cursors),'utf8');
  return bytes+1;
}
// Only a committed transaction can invalidate other threads' parsed windows.
type CommitResult=false|'busy'|'rejected'|{evicted:string[]};
type AckResult='busy'|'rejected'|{evicted:string[]};
type Pending={id:number;op:'event_commit'|'event_seed';finish:(result:AckResult)=>void;reject:(err:Error)=>void};

// false means the batch never entered the pipe. Once sent, only Rust may write it.
export class RustEventWriter {
  private child?:RustChannel;
  private ready=false;
  private startup?:NodeJS.Timeout;
  private pending?:Pending;
  private partAck?:{part:number;resolve:()=>void;reject:(err:Error)=>void};
  private handshake?:Promise<boolean>;
  private resolveHandshake?:(ready:boolean)=>void;
  private rejectHandshake?:(err:Error)=>void;
  private sequence=0;
  private recovering?:Promise<boolean>;
  private cancelRecovery?:()=>void;
  private generation=0;
  private recoveryFailedAt=0;
  private readonly installed=existsSync(binary);
  get available(){return this.installed;}
  get busy(){return this.pending!==undefined;}

  private settleHandshake(ready:boolean){
    clearTimeout(this.startup);
    this.startup=undefined;
    this.resolveHandshake?.(ready);
    this.resolveHandshake=this.rejectHandshake=undefined;
    this.handshake=undefined;
  }
  private disconnect(child:RustChannel,reason:'failed'|'timeout'|'invalid'='failed'){
    if(this.child!==child)return;
    this.ready=false;
    this.child=undefined;
    this.settleHandshake(false);
    // Reconnect pacing belongs to the shared owner (rustTransport's ~1s
    // backoff); the next submission retries once through the merged handshake.
    const partAck=this.partAck;
    if(partAck){
      this.partAck=undefined;
      partAck.reject(Object.assign(new Error('事件写入结果未确认，未重复提交'),{code:'EVENT_WRITE_UNCERTAIN'}));
    }
    const pending=this.pending;
    if(pending){
      rustCount(pending.op,reason);
      const message=pending.op==='event_seed'?'Codex live 历史补齐结果未确认，未重复提交':'事件写入结果未确认，未重复提交';
      const lost=()=>pending.reject(Object.assign(new Error(message),{code:'EVENT_WRITE_UNCERTAIN'}));
      if(child.stopped)lost();else child.once('stop',lost);
    }
    child.close();
  }
  warm(file:string){
    if(this.child||!this.available)return;
    const child=this.child=new RustChannel({kind:'write',lane:'event',args:[file]});
    this.ready=false;
    this.handshake=new Promise<boolean>((resolve,reject)=>{
      this.resolveHandshake=resolve;
      this.rejectHandshake=reject;
    });
    this.handshake.catch(()=>{}); // Preheat may close with no awaiter.
    const fail=()=>this.disconnect(child,'invalid');
    child.once('stop',()=>this.disconnect(child));
    child.on('line',(line:string)=>{
      if(this.child!==child)return;
      let ack;
      try{ack=JSON.parse(line);}catch{return fail();}
      const pending=this.pending;
      if(!this.ready){
        if(ack?.ready!==true||ack.hostCursors!==true||ack.agentTurns!==true||ack.codexBoundaries!==true||ack.codexSeed!==true||ack.nullableThreadId!==true)return fail();
        this.ready=true;
        this.settleHandshake(true);
        return;
      }
      if(this.partAck&&ack?.part===undefined)return fail();
      if(ack?.part!==undefined){
        const waiter=this.partAck;
        if(!pending||pending.op!=='event_commit'||ack.id!==pending.id||ack.part!==waiter?.part||ack.ok!==true)return fail();
        this.partAck=undefined;
        waiter?.resolve();
        return;
      }
      if(!pending||ack?.id!==pending.id||typeof ack.ok!=='boolean')return fail();
      if(ack.ok&&(!Array.isArray(ack.evicted)||!ack.evicted.every((id:unknown)=>typeof id==='string')))return fail();
      if(ack.ok&&pending.op==='event_commit'&&pending.id===1)console.info('[cmc-write] stream transaction committed');
      const refusal=ack.busy===true?'busy':'rejected';
      rustCount(pending.op,ack.ok?'success':refusal);
      pending.finish(ack.ok?{evicted:ack.evicted as string[]}:refusal);
    });
    this.startup=setTimeout(fail,3000).unref();
  }
  private async ensureChannel(file:string):Promise<boolean>{
    if(this.ready)return true;
    if(this.recovering)return this.recovering;
    if(Date.now()-this.recoveryFailedAt<1000)return false;
    const generation=this.generation;
    const recovery=(async():Promise<boolean>=>{
      this.warm(file);
      const starting=this.child;
      const handshake=this.handshake;
      if(!starting||!handshake)return false;
      this.startup?.ref();
      if(await handshake&&this.generation===generation)return this.child===starting&&this.ready;
      if(this.generation!==generation)return false;
      // Startup failed before anything was sent: the shared owner rests for
      // ~1s after death, so wait that window out (timer ref'd while waiters
      // are held) and reopen exactly once.
      await new Promise<void>(resolve=>{
        const timer=setTimeout(()=>{this.cancelRecovery=undefined;resolve();},1050);
        this.cancelRecovery=()=>{clearTimeout(timer);this.cancelRecovery=undefined;resolve();};
      });
      if(this.generation!==generation)return false;
      this.warm(file);
      const retryChild=this.child;
      const retryHandshake=this.handshake;
      if(!retryChild||!retryHandshake)return false;
      this.startup?.ref();
      const ready=await retryHandshake;
      if(ready&&this.generation===generation&&this.child===retryChild&&this.ready){
        this.recoveryFailedAt=0;
        return true;
      }
      this.recoveryFailedAt=Date.now();
      return false;
    })();
    this.recovering=recovery;
    try{return await recovery;}
    finally{if(this.recovering===recovery)this.recovering=undefined;}
  }
  async commit(file:string,rows:EventWriteRow[],trim:number|null,cursors?:HostEventCursor[],encoded?:readonly EncodedEventRow[]):Promise<CommitResult>{
    if(this.pending)throw new Error('事件批次尚未完成');
    if(!await this.ensureChannel(file))return false;
    // A concurrent cold commit may have won the shared handshake.
    if(this.pending)throw new Error('事件批次尚未完成');
    const serialized=encoded??rows.map(encodeEventRow);
    if(eventFrameBytes(serialized,trim,cursors)>EVENT_FRAME_BYTES)return false;
    const child=this.child!;
    const id=++this.sequence;
    let line='{"id":'+JSON.stringify(id)+',"rows":['+serialized.map(item=>item.json).join(',')+'],"trim":'+JSON.stringify(trim);
    if(cursors!==undefined)line+=',"cursors":'+JSON.stringify(cursors);
    line+='}';
    // Allow the event connection's 3s lock wait before timing out the ACK.
    const timeoutMs=6000+Math.min(12000,rows.length*200);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      return await new Promise<CommitResult>((finish,reject)=>{
        this.pending={id,op:'event_commit',finish,reject};
        timer=setTimeout(()=>this.disconnect(child,'timeout'),timeoutMs);
        rustCount('event_commit','sent');child.send(line);
      });
    }finally{
      clearTimeout(timer);
      this.pending=undefined;
    }
  }
  // One large payload as one transaction on this channel: fragments of the
  // original payload string stream in order (never re-encoded as a whole),
  // each paced by a progress ack, and only the final metadata frame asks
  // Rust to verify the declared total and commit exactly once.
  // false means nothing was sent (channel never became ready).
  async commitLarge(file:string,row:EventWriteRow,payload:string,payloadBytes:number,trim:number|null,cursors?:HostEventCursor[]):Promise<CommitResult>{
    if(this.pending)throw new Error('事件批次尚未完成');
    if(!await this.ensureChannel(file))return false;
    if(this.pending)throw new Error('事件批次尚未完成');
    if(payloadBytes>EVENT_PAYLOAD_MAX)return 'rejected';
    const child=this.child!;
    const id=++this.sequence;
    const timeoutMs=6000+Math.min(120000,Math.ceil(payloadBytes/(1024*1024))*100);
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const done=new Promise<CommitResult>((finish,reject)=>{
        this.pending={id,op:'event_commit',finish,reject};
        timer=setTimeout(()=>this.disconnect(child,'timeout'),timeoutMs);
      });
      done.catch(()=>{});
      rustCount('event_commit','sent');
      let offset=0,part=0;
      while(offset<payload.length){
        let end=Math.min(payload.length,offset+EVENT_CHUNK_CHARS);
        if(end<payload.length){
          const code=payload.charCodeAt(end-1);
          if(code>=0xd800&&code<=0xdbff)end--;
        }
        const fragment=payload.slice(offset,end);
        const header=JSON.stringify({id,part,total:payloadBytes,bytes:Buffer.byteLength(fragment)});
        await new Promise<void>((resolve,reject)=>{this.partAck={part,resolve,reject};child.send('@'+header+'\t'+fragment);});
        offset=end;part++;
      }
      const meta={kind:row.kind,threadId:row.threadId,key:row.key,agent:row.agent,codex:row.codex,active:row.active,threadActive:row.threadActive,historyOnly:row.historyOnly,completedAtMs:row.completedAtMs};
      const head={id,part,final:true,total:payloadBytes,row:meta,trim,...(cursors!==undefined?{cursors}:{})};
      child.send('@'+JSON.stringify(head)+'\t');
      return await done;
    }finally{
      clearTimeout(timer);
      this.pending=undefined;
      this.partAck=undefined;
    }
  }
  private async seedRequest(file:string,body:{candidates:string[];types:string[]}):Promise<AckResult>{
    if(this.pending)throw new Error('事件批次尚未完成');
    if(!await this.ensureChannel(file))throw new Error('事件写入器不可用，无法补齐 Codex live 历史');
    if(this.pending)throw new Error('事件批次尚未完成');
    const child=this.child!;
    const id=++this.sequence;
    const line=JSON.stringify({id,rows:[],trim:null,cursors:[],codex_seed:body});
    // Rust checks windows without a write lock, then seeds missing threads under one transaction.
    const timeoutMs=18000;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      return await new Promise<AckResult>((finish,reject)=>{
        this.pending={id,op:'event_seed',finish,reject};
        timer=setTimeout(()=>this.disconnect(child,'timeout'),timeoutMs);
        rustCount('event_seed','sent');child.send(line);
      });
    }finally{
      clearTimeout(timer);
      this.pending=undefined;
    }
  }
  async seedCodexWindows(file:string,candidates:readonly string[],types:readonly string[]):Promise<string[]>{
    if(!candidates.length||!types.length)return [];
    const result=await this.seedRequest(file,{candidates:[...candidates],types:[...types]});
    if(result==='busy')throw new Error('Codex live 历史补齐等待数据库锁超时，事务未提交');
    if(result==='rejected')throw new Error('Codex live 历史补齐事务被拒绝，未提交');
    return result.evicted;
  }
  close(){
    this.generation++;
    this.cancelRecovery?.();
    this.recovering=undefined;
    this.recoveryFailedAt=0;
    const child=this.child;
    if(!child)return;
    // Reject the shared handshake so old awaiters cannot commit after reopen.
    const reject=this.rejectHandshake;
    this.resolveHandshake=this.rejectHandshake=undefined;
    this.handshake=undefined;
    clearTimeout(this.startup);
    this.startup=undefined;
    reject?.(new Error('事件写入器已关闭，首批事件未提交'));
    if(this.pending){
      // A submitted transaction may already have committed. Never retry it.
      this.disconnect(child);
      return;
    }
    this.ready=false;
    this.child=undefined;
    child.close();
  }
}
