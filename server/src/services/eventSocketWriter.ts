import {gatewayPolicy} from './gatewayPolicy.js';
import type {WebSocket} from 'ws';
import type {Socket} from 'node:net';

export type EventDisconnectCause='peer_close'|'socket_error'|'heartbeat_timeout'|'unauthorized'|'not_open'|'backpressure';
type Disconnected=(client:WebSocket,cause:EventDisconnectCause,closeCode?:number,errorCode?:string)=>void;
export type EventPayload={text:string;bytes:number;streamAt?:number;utf8?:Buffer};

const closeGraceMs=gatewayPolicy.command_close_grace_ms();
type SocketBatch={timer?:NodeJS.Timeout;bytes:number;flush:()=>void};
type SocketState={batch?:SocketBatch;lastStreamAt?:number};

export function encodeEventPayload<T extends {type:string}>(event:T):EventPayload {
  const text=JSON.stringify(event);
  const streamKind=event.type==='message.delta'?1:event.type==='tool.output'?2:0;
  const streamAt=gatewayPolicy.command_stream_marked(streamKind)===1?performance.now():undefined;
  return {text,bytes:Buffer.byteLength(text),streamAt};
}

/** Bound each socket's pending writes; committed history handles reconnection. */
export class EventSocketWriter {
  private readonly sockets=new WeakMap<Socket,SocketState>();
  constructor(private readonly disconnected:Disconnected){}

  send(client:WebSocket,payload:EventPayload):void {
    if(client.readyState!==client.OPEN)return;
    const socket=(client as WebSocket&{_socket?:Socket})._socket;
    const current=socket&&this.sockets.get(socket);
    const gap=payload.streamAt!==undefined&&current?.lastStreamAt!==undefined?payload.streamAt-current.lastStreamAt:Infinity;
    const action=gatewayPolicy.event_write(client.bufferedAmount,payload.bytes,current?.batch?.bytes??-1,
      +!!current?.batch?.timer,gap,+(payload.streamAt!==undefined));
    if(action<0){
      this.disconnected(client,'backpressure',1013);
      const timer=setTimeout(()=>client.terminate(),closeGraceMs);timer.unref();
      client.once('close',()=>clearTimeout(timer));
      try{client.close(1013,'Client is too slow; reconnect to restore history');}
      catch{clearTimeout(timer);client.terminate();}
      return;
    }
    try{
      const sent=(error?:Error)=>{if(error)this.failed(client,error);};
      if(!socket){client.send(payload.text,sent);return;}
      // One WeakMap entry per socket holds both the open batch and the last
      // stream timestamp, so a streaming frame costs one lookup instead of
      // a batch get plus a lastStreamAt set on a second WeakMap.
      const state:SocketState=current??{};
      if(!current)this.sockets.set(socket,state);
      // Batch synchronous bursts; only fast deltas can span event-loop turns.
      let batch=state.batch;
      if(!batch){
        socket.cork();
        const flush=()=>{
          if(state.batch!==batch)return;
          state.batch=undefined;
          socket.uncork();
        };
        batch={bytes:0,flush};
        state.batch=batch;
        if(action>2){
          batch.timer=setTimeout(flush,action);
        }else queueMicrotask(flush);
      }else if(action===1){
        clearTimeout(batch.timer);
        batch.timer=undefined;
        queueMicrotask(batch.flush);
      }
      if(payload.streamAt!==undefined)state.lastStreamAt=payload.streamAt;
      // Reuse the encoded bytes across recipients, retaining the text opcode.
      client.send(payload.utf8??=Buffer.from(payload.text),{binary:false},sent);
      // Bytes queued by earlier batches must not trigger a flush per frame.
      batch.bytes+=payload.bytes;
      if(action===2){clearTimeout(batch.timer);batch.flush();}
    }catch(error){this.failed(client,error);}
  }

  private failed(client:WebSocket,error:unknown):void {
    const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
    this.disconnected(client,'socket_error',undefined,typeof code==='string'&&/^[A-Z0-9_]{1,64}$/.test(code)?code:undefined);
    client.terminate();
  }
}
