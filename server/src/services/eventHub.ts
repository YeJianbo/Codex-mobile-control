import {gatewayPolicy} from './gatewayPolicy.js';
import type { WebSocket } from "ws";
import type { GatewayEvent } from "../types.js";
import type { AgentHostEventMeta } from "./agentHostProtocol.js";
import type { StateStore } from "./stateStore.js";
import { protocolMetadata } from "../protocol.js";
import { randomUUID } from "node:crypto";
import {performance} from 'node:perf_hooks';
import {scheduledMessage,subagentNotificationEvent} from './messageSource.js';
import {deferLiveActivityDetails,mobileDeferredActivityTypes} from './mobileActivityDetails.js';
import {encodeEventPayload,EventSocketWriter,type EventPayload,type EventDisconnectCause} from './eventSocketWriter.js';

const heartbeatIntervalMs = Number(process.env.CODEX_MOBILE_CONTROL_WS_HEARTBEAT_MS || "25000");
const focusedStreamTypes=new Set(['message.delta','context.compaction','usage.updated','thread.settings.updated',...mobileDeferredActivityTypes]);
// A credential verdict is reused for at most this long. Streaming frames arrive
// far faster than a credential can be revoked, so re-reading devices and web
// sessions per client per frame is wasted work; the first live frame of a
// connection, anything past this window, closeUnauthorized() and the heartbeat
// sweep still revalidate strictly.
const authorizationReuseMs=1000;

type ConnectionRoute='local'|'public'|'unknown';
type DisconnectCause=EventDisconnectCause;
type ConnectionState={
  id:string;openedAt:number;lastPongAt?:number;lastPingAt?:number;lastAuthAt?:number;awaitingPong:boolean;
  route:ConnectionRoute;authorized:()=>boolean;deferActivities:boolean;streamThread?:string;
};
export type EventConnectionDiagnostic={
  event:'opened'|'closed';connectionId:string;route:ConnectionRoute;stream:'all'|'thread'|'notifications';
  durationMs:number;bufferedBytes:number;heartbeatDelayMs:number;pongAgeMs?:number;pingAgeMs?:number;
  cause?:DisconnectCause;closeCode?:number;errorCode?:string;
};
export type EventLoopStall={at:string;delayMs:number;cpuUserMs:number;cpuSystemMs:number;utilization:number;rssMb:number;heapMb:number;connections:number};

// One pending stream per thread: token fragments coalesce for 45ms (or
// 2048 chars) and flush before any control event for that thread, so the
// published order never changes while tiny delta events are merged. An
// owner holds its own instance, so sources sharing one hub never mix.
export class StreamDeltaBuffer {
  private readonly pending=new Map<string,{type:'message.delta'|'reasoning.summary';turnId?:string;itemId?:string;phase?:'commentary'|'final_answer';parts:string[];length:number;timer:NodeJS.Timeout}>();

  constructor(private readonly publish:(event:GatewayEvent)=>void){}

  buffer(stream:{type:'message.delta'|'reasoning.summary';threadId:string;turnId?:string;itemId?:string;phase?:'commentary'|'final_answer'},text:string):void{
    if(!text)return;
    const existing=this.pending.get(stream.threadId);
    if(existing&&(existing.type!==stream.type||existing.turnId!==stream.turnId||existing.itemId!==stream.itemId||existing.phase!==stream.phase))this.flush(stream.threadId);
    let pending=this.pending.get(stream.threadId);
    if(!pending){
      pending={type:stream.type,turnId:stream.turnId,itemId:stream.itemId,phase:stream.phase,parts:[],length:0,timer:setTimeout(()=>this.flush(stream.threadId),45)};
      pending.timer.unref?.();
      this.pending.set(stream.threadId,pending);
    }
    pending.parts.push(text);pending.length+=text.length;
    if(pending.length>=2048)this.flush(stream.threadId);
  }
  flush(threadId:string):void{
    const pending=this.pending.get(threadId);if(!pending)return;
    this.pending.delete(threadId);clearTimeout(pending.timer);
    const text=pending.parts.join('');
    if(pending.type==='message.delta')this.publish({type:'message.delta',threadId,text,...(pending.turnId?{turnId:pending.turnId}:{}),...(pending.itemId?{itemId:pending.itemId}:{}),...(pending.phase?{phase:pending.phase}:{})});
    else this.publish({type:'reasoning.summary',threadId,text,...(pending.turnId?{turnId:pending.turnId}:{}),...(pending.itemId?{itemId:pending.itemId}:{})});
  }
  flushAll():void{for(const threadId of[...this.pending.keys()])this.flush(threadId);}
}

export class EventHub {
  private readonly listeners=new Set<(event:GatewayEvent)=>void>();
  private readonly controlListeners=new Set<(event:GatewayEvent)=>void>();
  subscribe(listener:(event:GatewayEvent)=>void,{skipDeltas=false}={}){
    const target=skipDeltas?this.controlListeners:this.listeners;
    target.add(listener);
    return ()=>{target.delete(listener);};
  }

  private readonly connectionState = new Map<WebSocket, ConnectionState>();
  private readonly socketWriter=new EventSocketWriter((client,cause,code,errorCode)=>this.remove(client,cause,code,errorCode));
  private readonly heartbeatTimer: NodeJS.Timeout;
  private lastHeartbeatAt=performance.now();
  private heartbeatDelayMs=0;
  private maxHeartbeatDelayMs=0;
  private cpuSample=process.cpuUsage();
  private loopSample=performance.eventLoopUtilization();
  private lastStall?:EventLoopStall;
  private historyWriteError?:string;
  // Listeners see a completion before the asynchronous history transaction
  // commits. Keep that exact event visible to status probes during the gap.
  private readonly pendingCompletions=new Map<string,Extract<GatewayEvent,{type:'turn.completed'}>>();
  pendingCompletion(threadId:string){return this.pendingCompletions.get(threadId);}
  persistenceStatus(){return {ok:!this.historyWriteError,error:this.historyWriteError};}
  performanceStatus(){
    let bufferedBytes=0;for(const client of this.connectionState.keys())bufferedBytes+=client.bufferedAmount;
    return {connections:this.connectionState.size,bufferedBytes,heartbeatDelayMs:Math.round(this.heartbeatDelayMs),maxHeartbeatDelayMs:this.maxHeartbeatDelayMs,lastStall:this.lastStall,persistenceOk:!this.historyWriteError};
  }

  constructor(private readonly store: StateStore,private readonly isSubagent:(threadId:string)=>boolean=()=>false,
    private readonly diagnose:(record:EventConnectionDiagnostic)=>void=()=>{},private readonly onStall:(record:EventLoopStall)=>void=()=>{}) {
    this.heartbeatTimer = setInterval(() => this.checkHeartbeats(), heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  async add(client: WebSocket, authorized: () => boolean = () => true,deferActivities=false,streamThread?:string,route:ConnectionRoute='unknown',lastEventId?:string): Promise<void> {
    // Attach lifecycle handlers before the async flush: an 'error' emitted
    // with no listener throws on EventEmitter sockets, and a disconnect
    // during the flush must be observed rather than left unhandled.
    client.on("pong", () => {const state=this.connectionState.get(client);if(state){state.lastPongAt=performance.now();state.awaitingPong=false;}});
    client.on("close", (code:number) => this.remove(client,'peer_close',code));
    client.on("error", (error:Error&{code?:string}) => this.remove(client,'socket_error',undefined,
      typeof error.code==='string'&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code:undefined));
    const arriving:GatewayEvent[]=[];
    if(this.store.hasPendingEvents?.()){
      // Live delivery precedes persistence. Bridge the interval between the
      // replay watermark and registration, including events still in flight.
      const unsubscribe=this.subscribe(event=>{
        if(client.readyState!==client.OPEN)return;
        if(gatewayPolicy.command_arriving_over(arriving.length,2048)===1){client.close(1013,'reconnect to restore history');return;}
        arriving.push(event);
      });
      try{
        await this.store.flushEventsAsync(true);
      }catch{
        // Explicit, reconnectable failure: no 'connected' frame and no replay
        // of a history whose pending tail may be missing or out of order.
        // Closing here instead of rejecting keeps every caller (including
        // fire-and-forget test harnesses) free of unhandled rejections; the
        // transport catch remains as a backstop for unexpected failures.
        if(client.readyState===client.OPEN){
          try{client.close(1011,'history flush failed; reconnect to restore history');}
          catch{client.terminate();}
        }
        return;
      }finally{unsubscribe();}
      if(client.readyState!==client.OPEN)return;
    }
    if(!authorized()){client.close(1008,'unauthorized');return;}
    this.connectionState.set(client,{
      id:randomUUID(),openedAt:performance.now(),awaitingPong:false,route,authorized,streamThread,
      deferActivities:deferActivities||this.connectionState.get(client)?.deferActivities===true,
    });
    this.report(client,'opened');
    const metadata = protocolMetadata();
    const events=this.store.events;
    const cursor=lastEventId?events.findIndex(event=>event.eventId===lastEventId):-1;
    const replay=gatewayPolicy.event_replay(events.length,cursor,+!!lastEventId);
    const replayGap=replay<0;
    this.send(client, {
      type: "connected",
      serverVersion: metadata.version,
      protocolVersion: metadata.protocolVersion,
      minAndroidProtocolVersion: metadata.minAndroidProtocolVersion,
      capabilities: metadata.capabilities,
      ...(replayGap?{replayGap:true}:{}),
    });
    for(const event of events.slice(replayGap?~replay:replay)){
      this.send(client, { ...event, replayed: true });
    }
    if(arriving.length){
      const persisted=new Set(events.map(event=>event.eventId));
      for(const event of arriving)if(!persisted.has(event.eventId))this.send(client,event);
    }
  }

  setStreamThread(client:WebSocket,threadId?:string):void{
    const state=this.connectionState.get(client);
    if(state)state.streamThread=threadId;
  }
  focusStream(client:WebSocket,threadId:string,requestId:string):void{
    if(!this.connectionState.has(client))return;
    this.setStreamThread(client,threadId);
    this.socketWriter.send(client,encodeEventPayload({type:'thread.focused',threadId,requestId}));
  }
  private isRestrictedThreadEvent(event:GatewayEvent):boolean{
    if(!('threadId' in event)||!event.threadId)return false;
    return Boolean(this.store.isEphemeral?.(event.threadId)||this.store.sideParent?.(event.threadId));
  }

  private route({streamThread,deferActivities}:ConnectionState,event:GatewayEvent,restricted=this.isRestrictedThreadEvent(event)):number{
    const threadId='threadId' in event?event.threadId:undefined;
    const stream=streamThread===undefined?0:streamThread===threadId?2:1;
    const terminal=event.type==='terminal.output';
    return gatewayPolicy.event_route(stream,+restricted,+(!!threadId&&focusedStreamTypes.has(event.type)),
      +terminal,+(terminal&&!!event.commandId),+deferActivities);
  }

  publish(event: GatewayEvent, persist=true, host?:AgentHostEventMeta): void {
    if(persist&&host?.persistOnly&&host.hostId){
      try{
        const persisted=this.store.hostCursor(host.scope);
        if(persisted&&persisted.hostId===host.hostId&&persisted.seq>=host.seq){this.historyWriteError=undefined;host.acknowledge?.();return;}
      }catch{}
    }
    const assignedEventId=event.eventId===undefined;
    const assignedCreatedAt=event.createdAt===undefined;
    if(host?.persistOnly&&host.eventIdentity){
      if(assignedEventId&&host.eventIdentity.eventId!==undefined)event={...event,eventId:host.eventIdentity.eventId};
      if(assignedCreatedAt&&host.eventIdentity.createdAt!==undefined)event={...event,createdAt:host.eventIdentity.createdAt};
    }
    if(event.type==='user.message'){
      const notification=subagentNotificationEvent(event.text,event.threadId??'');
      if(notification){const {text,...receipt}=event;event={...receipt,...notification};}
      else event={...event,...scheduledMessage(event.text)};
    }
    const evKind=event.type==='message.delta'?1:event.type==='tool.output'?2:event.type==='turn.completed'?3:event.type==='goal.completed'?4:event.type==='user.message'?5:0;
    const isSub=(event.type==='turn.completed'||event.type==='goal.completed')?this.isSubagent(event.threadId):false;
    if(gatewayPolicy.command_completed_tag(evKind,isSub?1:0)===1)event={...event,subagent:true};
    const eventId=event.eventId??randomUUID(),createdAt=event.createdAt??new Date().toISOString();
    event = { ...event, eventId, createdAt };
    const eventIdentity=assignedEventId||assignedCreatedAt?{
      ...(assignedEventId?{eventId}:{}),
      ...(assignedCreatedAt?{createdAt}:{}),
    }:undefined;
    const cursor=host?.hostId?{scope:host.scope,hostId:host.hostId,seq:host.seq}:undefined;
    const write=persist?this.store.appendEvent(event,cursor,host?.historyOnly):undefined;
    if(!host?.historyOnly&&!host?.persistOnly&&!host?.staleLifecycle){
      if(event.type==='turn.started')this.pendingCompletions.delete(event.threadId);
      if(write&&event.type==='turn.completed'){
        const completion=event;
        this.pendingCompletions.set(completion.threadId,completion);
        const settled=()=>{
          if(this.pendingCompletions.get(completion.threadId)===completion)this.pendingCompletions.delete(completion.threadId);
        };
        void write.then(settled,settled);
      }
    }
    if(write)void write.then(()=>{host?.acknowledge?.();this.historyWriteError=undefined;},error=>{
      host?.failed?.(error,eventIdentity);
      const firstFailure=gatewayPolicy.command_history_warn_once(this.historyWriteError?1:0)===1;
      this.historyWriteError=error instanceof Error?error.message:String(error);
      // Keep the live stream available, but never claim that an unsaved event is recoverable.
      if(firstFailure){
        console.error('Gateway history write failed',error);
        this.publish({type:'warning',title:'历史记录保存失败',detail:'当前内容仍会实时显示，尚未保存的内容无法在断线后恢复。请检查电脑存储空间和文件权限。'},false);
      }
    });
    if(host?.historyOnly||host?.persistOnly)return;
    this.notify(this.listeners,event);
    if(gatewayPolicy.command_notify_control(evKind)===1)this.notify(this.controlListeners,event);
    if(this.connectionState.size){
      const now=performance.now();
      let deferred:ReturnType<typeof deferLiveActivityDetails>|undefined;
      let fullPayload:EventPayload|undefined,deferredPayload:EventPayload|undefined;
      // Deleting the current Map entry does not skip the next recipient.
      // Only the focus check varies by connection for private threads.
      const restricted=this.isRestrictedThreadEvent(event);
      for(const [client,state] of this.connectionState){
        if(!this.authorizationValid(state,now)){
          this.remove(client,'unauthorized',1008);
          client.close(1008,'unauthorized');
          continue;
        }
        const route=this.route(state,event,restricted);
        if(!route)continue;
        const defersDetails=route===2;
        if(defersDetails)deferred??=deferLiveActivityDetails(event);
        const payload=defersDetails&&deferred&&deferred!==event
          ?deferredPayload??=encodeEventPayload(deferred):fullPayload??=encodeEventPayload(event);
        this.socketWriter.send(client,payload);
      }
    }
  }

  private authorizationValid(state:ConnectionState,now:number):boolean{
    const ageMs=state.lastAuthAt===undefined?-1:Math.round(now-state.lastAuthAt);
    if(gatewayPolicy.command_auth_reuse(state.lastAuthAt===undefined?0:1,ageMs,authorizationReuseMs)===1)return true;
    if(!state.authorized())return false;
    state.lastAuthAt=now;
    return true;
  }

  private notify(listeners:Set<(event:GatewayEvent)=>void>,event:GatewayEvent):void{
    for(const listener of listeners){
      try{listener(event);}catch{console.error('Gateway event subscriber failed');}
    }
  }

  closeUnauthorized(): void {
    // Explicit revocation always bypasses the live frame verdict cache.
    const now=performance.now();
    for (const [client,state] of this.connectionState) {
      if (!state.authorized()) { this.remove(client,'unauthorized',1008);client.close(1008, "unauthorized"); }
      else state.lastAuthAt=now;
    }
  }

  private send(client: WebSocket, event: GatewayEvent): void {
    const state=this.connectionState.get(client);
    const route=state&&this.route(state,event);
    if(!route)return;
    this.socketWriter.send(client,encodeEventPayload(route===2?deferLiveActivityDetails(event):event));
  }

  private checkHeartbeats(): void {
    const now=performance.now();
    this.heartbeatDelayMs=Math.max(0,Math.round(now-this.lastHeartbeatAt-heartbeatIntervalMs));
    this.maxHeartbeatDelayMs=Math.max(this.maxHeartbeatDelayMs,this.heartbeatDelayMs);
    this.lastHeartbeatAt=now;
    const cpu=process.cpuUsage(this.cpuSample);this.cpuSample=process.cpuUsage();
    const loop=performance.eventLoopUtilization(this.loopSample);this.loopSample=performance.eventLoopUtilization();
    if(gatewayPolicy.command_stall_detected(this.heartbeatDelayMs,1500)===1){
      const memory=process.memoryUsage();
      this.lastStall={at:new Date().toISOString(),delayMs:this.heartbeatDelayMs,cpuUserMs:Math.round(cpu.user/1000),cpuSystemMs:Math.round(cpu.system/1000),
        utilization:Math.round(loop.utilization*1000)/1000,rssMb:Math.round(memory.rss/1048576),heapMb:Math.round(memory.heapUsed/1048576),connections:this.connectionState.size};
      this.onStall(this.lastStall);
    }
    this.closeUnauthorized();
    for (const [client,state] of this.connectionState) {
      const action=gatewayPolicy.event_heartbeat(+(client.readyState===client.OPEN),+state.awaitingPong,this.heartbeatDelayMs,heartbeatIntervalMs);
      if (action===0) {
        this.remove(client,'not_open');
        continue;
      }
      if (action<0) {
        this.remove(client,'heartbeat_timeout');
        client.terminate();
        continue;
      }
      state.awaitingPong=true;state.lastPingAt=now;
      client.ping();
    }
  }

  private report(client:WebSocket,event:'opened'|'closed',cause?:DisconnectCause,closeCode?:number,errorCode?:string):void{
    const state=this.connectionState.get(client);if(!state)return;
    const now=performance.now(),age=(at:number|undefined)=>at===undefined?undefined:Math.max(0,Math.round(now-at));
    this.diagnose({event,connectionId:state.id,route:state.route,
      stream:state.streamThread===undefined?'all':state.streamThread?'thread':'notifications',
      durationMs:age(state.openedAt)!,bufferedBytes:client.bufferedAmount,heartbeatDelayMs:this.heartbeatDelayMs,
      pongAgeMs:age(state.lastPongAt),pingAgeMs:age(state.lastPingAt),cause,closeCode,errorCode});
  }

  private remove(client: WebSocket,cause:DisconnectCause,closeCode?:number,errorCode?:string): void {
    if(!this.connectionState.has(client))return;
    this.report(client,'closed',cause,closeCode,errorCode);
    this.connectionState.delete(client);
  }
}
