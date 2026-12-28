import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';
import {MessageChannel, type MessagePort, workerData} from 'node:worker_threads';
import {fileURLToPath} from 'node:url';

import net from 'node:net';
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

// Only the launcher receives this one-use ticket. Consume it before loading
// any harness so it cannot propagate to CLI or tool environments.
type Kind='read'|'write';
const ticketName={read:'CMC_HOST_READER',write:'CMC_HOST_WRITER'};
async function inheritPipe(kind:Kind){
  const ticket=process.env[ticketName[kind]];
  delete process.env[ticketName[kind]];
  if(process.platform!=='win32'||!ticket||!/^[a-f0-9]{96}$/.test(ticket))return;
  const nonce=randomBytes(32),key=Buffer.from(ticket.slice(32),'hex');
  const socket=net.createConnection('\\\\.\\pipe\\cmc-'+kind+'-'+ticket.slice(0,32));
  return new Promise<net.Socket|undefined>(resolve=>{
    let data=Buffer.alloc(0);
    const timer=setTimeout(()=>socket.destroy(),1500);
    const closed=()=>{clearTimeout(timer);resolve(undefined);};
    const read=(part:Buffer)=>{
      data=Buffer.concat([data,part]);
      if(data.length<64)return;
      const proof=(side:string)=>createHmac('sha256',key).update(side).update(nonce).update(data.subarray(0,32)).digest();
      if(data.length!==64||!timingSafeEqual(data.subarray(32),proof('server'))){socket.destroy();return;}
      socket.off('data',read);socket.off('close',closed);clearTimeout(timer);
      socket.write(proof('client'));socket.unref();resolve(socket);
    };
    socket.once('close',closed).once('error',()=>socket.destroy()).on('data',read);
    socket.write(nonce);
  });
}
const [reader,writer]=await Promise.all([inheritPipe('read'),inheritPipe('write')]);
const inherited:Partial<Record<Kind,net.Socket>>={read:reader,write:writer};
const shared=new Set<Kind>();

// Reserve one pipe in the existing Rust process. A failed launch does not
// leave a reusable endpoint. A standalone host still starts its own worker.
async function offerHostPipe(kind:Kind):Promise<NodeJS.ProcessEnv>{
  if(process.platform!=='win32'||broker||!owners.has(kind)||shared.has(kind))return {};
  const ticket=randomBytes(48).toString('hex');
  const channel=new RustChannel({kind,lane:'hostPipe',args:[ticket]});
  return new Promise(resolve=>{
    const timer=setTimeout(()=>{channel.close();resolve({});},1000);
    channel.once('line',line=>{clearTimeout(timer);resolve(line==='ready'?{[ticketName[kind]]:ticket}:{});});
    channel.once('stop',()=>{clearTimeout(timer);resolve({});});
  });
}

export async function hostTransportEnv(withWriter:boolean):Promise<NodeJS.ProcessEnv>{
  const [read,write]=await Promise.all([offerHostPipe('read'),withWriter?offerHostPipe('write'):undefined]);
  return {...read,...write};
}
type Metric='sent'|'success'|'failed'|'timeout'|'timeout_queued'|'timeout_sent'|'timeout_before_ready'|'late_success'|'late_failure'|'unavailable'|'invalid'|'rejected'|'fallback'|'busy'|'one_shot'|'reader_retry'
  |`one_shot_${string}`|import('./huddleSubagents.js').RustRejectionMetric;
type Open={kind:Kind;lane:string;args:string[]};
type Request={id:number;open?:Open;line?:string}|{op:string;metric:Metric};
type Response={id:number;line?:string;reason?:string};
const broker:MessagePort|undefined=workerData?.cmcRustPort;
const owners=new Map<Kind,ReturnType<typeof start>>();
const counters=new Map<string,Partial<Record<Metric,number>>>();
const errors=new Map<string,number>();
const retryAt={read:0,write:0};
const launches={read:0,write:0};
let next=0;
const remote=new Map<number,RustChannel>();

export function rustCount(op:string,metric:Metric){
  if(broker){broker.postMessage({op,metric});return;}
  let row=counters.get(op);
  if(!row)counters.set(op,row={});
  row[metric]=(row[metric]??0)+1;
}
export function rustDiagnostics(){
  return {
    processes:owners.size-shared.size,sharedReader:shared.has('read'),sharedWriter:shared.has('write'),launches:{...launches},
    channels:Object.fromEntries(Array.from(owners,([kind,owner])=>[kind,owner.size()])),
    operations:Object.fromEntries(Array.from(counters,([op,row])=>{
      // Each request settles once. Fallback describes its subsequent handling.
      const settled=(row.success??0)+(row.failed??0)+(row.timeout??0)+(row.unavailable??0)+
        (row.rejected??0)+(row.invalid??0)+(row.busy??0);
      return [op,{...row,settled,successRate:settled?(row.success??0)/settled:null}];
    })),errors:Object.fromEntries(errors),
  };
}

let windowEnd=0,remaining=0;
function diagnostic(kind:Kind,reason:string){
  const key=kind+'.'+reason;
  errors.set(key,(errors.get(key)??0)+1);
  if(reason==='checkpoint_busy')return; // Count post-commit contention without consuming the failure log budget.
  if(Date.now()>=windowEnd){windowEnd=Date.now()+60000;remaining=8;}
  if(remaining>0){remaining--;console.warn('[cmc-mux]',key);}
}

// Only fixed diagnostic codes cross the logging boundary. Never forward raw stderr.
const codes=new Set(['checkpoint_busy','checkpoint_failed','sqlite_busy','read_failed','encode_failed','reply_too_large','invalid_request','panic','write_failed','queue_full','stopped','closed','overloaded','busy','capacity','invalid','failed','shutdown','io','limit']);
const stderrCodes=new Map([
  ['cmc-write sqlite event_busy','event_busy'],['cmc-write sqlite busy','sqlite_busy'],['cmc-write sqlite tx','write_failed'],['cmc-write sqlite error','write_failed'],
  ['cmc-mux: invalid open','invalid_open'],['cmc-mux: input failed','input_failed'],['cmc-mux: output closed','output_closed'],
  ['cmc-mux: request failed','request_failed'],['cmc-mux: handler failed','handler_failed'],
]);
function safe(value:string){return codes.has(value)?value:'unknown';}
function start(kind:Kind){
  const file=kind==='read'?'cmc-read':process.platform==='win32'?'cmc-write-v2':'cmc-write';
  const binary=fileURLToPath(new URL('../../dist/services/'+file+(process.platform==='win32'?'.exe':''),import.meta.url));
  const peer=inherited[kind]?.destroyed?undefined:inherited[kind];
  delete inherited[kind];
  if(peer)shared.add(kind);
  const child=peer?undefined:spawn(binary,['--mux'],{windowsHide:true,stdio:'pipe'});
  if(child)launches[kind]++;
  const transport=peer??child!,stdin=peer??child!.stdin,stdout=peer??child!.stdout;
  const channels=new Map<number,RustChannel>();
  let ending=false;
  const draining=new Set<number>();
  const stop=()=>{
    if(ending)return;
    ending=true;
    diagnostic(kind,'pipe_failed');
    if(peer)peer.destroy();else child!.kill();
  };
  transport.on('error',stop);
  if(child)stdin.on('error',stop);
  if(child)stdout.on('error',stop);
  child?.stderr.on('error',stop);
  const frames=createInterface({input:stdout,crlfDelay:Infinity});
  frames.on('error',stop);
  frames.on('line',frame=>{
    const tab=frame.indexOf('\t');
    const id=Number(frame.slice(0,tab));
    const channel=channels.get(id);
    if(tab<1||frame[tab+2]!=='\t')return stop();
    if(!channel){diagnostic(kind,'unknown_channel');return;}
    const op=frame[tab+1],body=frame.slice(tab+3);
    if(op==='=')channel.receive(body);
    else if(op==='-'){
      channels.delete(id);
      if(draining.delete(id)&&!draining.size)transport.unref();
      const reason=safe(body);
      if(reason!=='stopped')diagnostic(kind,reason);
      channel.finish(reason);
    }else stop();
  });
  let partial='',overflow=false;
  child?.stderr.setEncoding('utf8').on('data',(chunk:string)=>{
    const parts=chunk.split('\n');
    for(let i=0;i<parts.length;i++){
      if(partial.length+parts[i].length>128)overflow=true;
      if(!overflow)partial+=parts[i];
      if(i+1===parts.length)break;
      const code=partial.trim();
      diagnostic(kind,overflow?'stderr':code.startsWith('cmc:')?safe(code.slice(4)):
        (stderrCodes.get(code)??'stderr'));
      partial='';overflow=false;
    }
  });
  transport.once('close',()=>{
    if(peer)shared.delete(kind);
    ending=true;
    owners.delete(kind);
    if(!peer)retryAt[kind]=Date.now()+1000;
    diagnostic(kind,'exit');
    for(const ch of channels.values())ch.finish(peer?'owner_exit':'exit');
    channels.clear();
  });
  transport.unref();
  if(child)for(const stream of [child.stdin,child.stdout,child.stderr])(stream as {unref?:()=>void}).unref?.();
  function frame(id:number,op:string,data=''){
    stdin.write(id+'\t'+op+'\t'+data+'\n');
  }
  return {
    size:()=>channels.size,
    attach(ch:RustChannel,config:Open){
      if(ending||channels.size>=128||stdin.writableLength>32*1024*1024){
        queueMicrotask(()=>ch.finish('capacity'));return;
      }
      channels.set(ch.id,ch);
      frame(ch.id,'+',JSON.stringify({lane:config.lane,args:config.args}));
    },
    send(ch:RustChannel,line?:string){
      if(ending||!channels.has(ch.id))return;
      if(line===undefined){
        // A final close may be the last outstanding await in an otherwise
        // idle process. Keep the event loop alive through the terminal frame.
        draining.add(ch.id);transport.ref();
        frame(ch.id,'-');return;
      }
      if(stdin.writableLength>32*1024*1024){ch.close('capacity');return;}
      frame(ch.id,'=',line);
    },
  };
}

// Closing a lane drains its accepted writes. A terminal frame or process exit
// is the only evidence that a lost acknowledgement can be reconciled.
export class RustChannel extends EventEmitter {
  readonly id=++next;
  private closing?:string;
  private ended=false;
  private owner?:ReturnType<typeof start>;
  constructor(config:Open){
    super();
    if(broker){
      remote.set(this.id,this);
      broker.postMessage({id:this.id,open:config});
      return;
    }
    const {kind}=config;
    if(Date.now()<retryAt[kind]){
      queueMicrotask(()=>this.finish('unavailable'));return;
    }
    this.owner=owners.get(kind);
    if(!this.owner){
      this.owner=start(kind);
      owners.set(kind,this.owner);
    }
    this.owner.attach(this,config);
  }
  send(line:string){
    if(this.ended||this.closing)return;
    if(broker)broker.postMessage({id:this.id,line});
    else this.owner?.send(this,line);
  }
  close(reason='closed'){
    if(this.ended||this.closing)return;
    this.closing=reason;
    if(broker)broker.postMessage({id:this.id});
    else this.owner?.send(this);
  }
  receive(line:string){if(!this.closing)this.emit('line',line);}
  finish(reason:string){
    if(this.ended)return;
    this.ended=true;
    remote.delete(this.id);
    this.emit('stop',this.closing??reason);
  }
  get stopped(){return this.ended;}
}

if(broker){
  broker.on('message',({id,line,reason}:Response)=>{
    const ch=remote.get(id);
    if(line===undefined)ch?.finish(reason??'exit');
    else ch?.receive(line);
  });
  broker.on('close',()=>{for(const ch of remote.values())ch.finish('exit');});
  broker.unref();
}

export function rustWorkerPort(channels?:Set<RustChannel>){
  const {port1,port2}=new MessageChannel();
  const mapped=new Map<number,RustChannel>();
  port1.on('message',(msg:Request)=>{
    if('metric' in msg){rustCount(msg.op,msg.metric);return;}
    const {id,open,line}=msg;
    if(open){
      const ch=new RustChannel(open);
      mapped.set(id,ch);
      channels?.add(ch);
      ch.on('line',(line:string)=>port1.postMessage({id,line}));
      ch.once('stop',(reason:string)=>{
        mapped.delete(id);
        channels?.delete(ch);
        port1.postMessage({id,reason});
      });
    }else if(line===undefined)mapped.get(id)?.close();
    else mapped.get(id)?.send(line);
  });
  port1.on('close',()=>{for(const ch of mapped.values())ch.close();mapped.clear();});
  port1.unref();
  return port2;
}
