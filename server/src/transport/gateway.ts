import type {FastifyInstance} from 'fastify';
import {randomUUID} from 'node:crypto';
import type {IncomingMessage} from 'node:http';
import {WebSocket, WebSocketServer} from 'ws';
import type {ServerConfig} from '../types.js';
import type {ClientCommand} from '../services/sessionManager.js';
import type {GatewayAuthManager} from '../routes/auth.js';
import type {EventHub} from '../services/eventHub.js';
import type {StateStore} from '../services/stateStore.js';
import type {FollowupQueue} from '../services/followupQueue.js';
import type {DesktopControl} from '../services/desktopControl.js';
import {isLocalDesktopSocket} from '../services/desktopControl.js';
import {gatewayPolicy} from '../services/gatewayPolicy.js';
import {handlePreviewUpgrade} from '../services/previewProxy.js';
import {verifyDeviceProof,deviceProofTarget} from '../services/deviceProof.js';
import {isWriterOccupied,userFacingError} from '../services/userFacingError.js';
import {assertControllableThread} from '../services/cloudSnapshots.js';
import {modelAgent,threadAgent,publicAgentAllowed} from '../services/agentProtocol.js';
import {isPublicProxyRequest} from '../routes/auth.js';
import {WebAuthUnavailable} from './rustGateway.js';
import {zcodeDesktopSteer,ZcodeTurnEnded} from '../services/zcodeDesktopSteer.js';
import {SubmissionNotStartedError} from '../services/commandReceipts.js';
import type {FileAttachment} from '../services/fileUploads.js';

export type GatewayTransportDeps={
  app:FastifyInstance;
  config:ServerConfig;
  store:StateStore;
  hub:EventHub;
  authManager:GatewayAuthManager;
  rustGateway:import('./rustGateway.js').RustGateway;
  remoteDesktop:DesktopControl;
  followups:FollowupQueue;
  clientCommandSchema:{parse:(value:unknown)=>ClientCommand};
  validateAgentModel:(model?:string,threadId?:string,send?:boolean)=>Promise<void>;
  assertProjectAccess:(projectPath?:string,threadId?:string,allowProjectlessAgyDesktop?:boolean)=>Promise<string>;
  interruptCodexThread:(threadId:string,requestId?:string,expectedTurnId?:string)=>Promise<unknown>;
  handleClientCommand:(message:ClientCommand,viaPublic:boolean,identity:ClientCommand)=>Promise<void>;
  steer:(threadId:string,text:string,images:{id:string;name:string}[],files:FileAttachment[],desktopTurnId?:string,requestId?:string,permission?:'ask'|'auto'|'full'|'custom',model?:string,effort?:string)=>Promise<unknown>;
  saveReceipt:(message:ClientCommand,work:()=>Promise<void>)=>Promise<void>;
  markGuided:(requestId:string,threadId:string)=>Promise<void>;
  markQueued:(requestId:string,threadId:string)=>Promise<void>;
  /** Attachment cleanup must not run while a client submission is still preflighting. */
  beginSubmission:(message:{images?:{id:string}[];files?:{id:string}[]})=>void;
  endSubmission:()=>void;
};

/**
 * Realtime transports: the mobile `/ws` event channel and the local-only
 * `/ws/desktop` screen-control channel, installed on the raw HTTP upgrade.
 *
 * The message loop keeps three behaviours that only make sense together:
 * a send onto a live turn is guided into that reply (not queued), a writer that
 * stays occupied is retained in the queue, and every failure answers on the same
 * socket with a user-facing message. Receipt reuse across the guide and queue
 * paths keeps one client request mapped to one durable submission.
 */
export function registerGatewayTransport(deps:GatewayTransportDeps){
  const {app,store,hub,authManager,remoteDesktop,followups}=deps;
  const wss=new WebSocketServer({noServer:true});
  const desktopWss=new WebSocketServer({noServer:true,maxPayload:2*1024*1024});
  app.server.on('upgrade',(request,socket,head)=>{
    if(handlePreviewUpgrade(request,socket,head))return;
    // Keep the original head and any early frames in the socket until proof
    // verification finishes and the message listener has been installed.
    socket.pause();
    const failed=()=>socket.destroy();
    socket.once('error',failed);
    void (async()=>{
      const url=new URL(request.url??'/', 'http://gateway');
      if(url.pathname==='/ws/desktop'){
        const header=request.headers.authorization;
        const token=typeof header==='string'&&header.startsWith('Bearer ')?header.slice(7):url.searchParams.get('token')||'';
        if(gatewayPolicy.command_desktop_precheck(isLocalDesktopSocket(request)?1:0,token?1:0)!==1)return failed();
        const identity=await authManager.authenticateDesktop(token);
        const cert=identity?.certificate;
        const hasCert=cert?1:0;
        const target=deviceProofTarget(request.url??'/ws/desktop',request.headers);
        const proofOk=cert?await verifyDeviceProof(deps.rustGateway,cert,'GET',target,request.headers):true;
        const tokenValid=hasCert&&proofOk?store.isValidDeviceToken(token):false;
        const certMatches=hasCert&&proofOk&&tokenValid?store.certificateForToken(token)===cert:false;
        if(gatewayPolicy.command_desktop_admit(identity?1:0,hasCert,proofOk?1:0,tokenValid?1:0,certMatches?1:0)!==1)return failed();
        if(socket.destroyed)return;
        const time=request.headers['x-device-time'],nonce=request.headers['x-device-nonce'],signature=request.headers['x-device-signature'];
        const deviceProof=cert&&typeof time==='string'&&typeof nonce==='string'&&typeof signature==='string'
          ?{certificate:cert,target,time,nonce,signature}:undefined;
        desktopWss.handleUpgrade(request,socket,head,client=>remoteDesktop.attach(url.searchParams.get('session')||'',token,request.socket.remoteAddress||'',client,()=>authManager.isIdentityActive(identity!),deviceProof));
      }else if(url.pathname==='/ws'){
        const identity=await authManager.authenticateWsUpgrade(request);
        const viaPublic=isPublicProxyRequest(request.headers);
        const cert=identity&&!identity.isAdmin?identity.certificate:undefined;
        const proofOk=cert
          ?await verifyDeviceProof(deps.rustGateway,cert,'GET',deviceProofTarget(request.url??'/ws',request.headers),request.headers)
          :false;
        if(socket.destroyed)return;
        wss.handleUpgrade(request,socket,head,client=>{
          const admit=gatewayPolicy.command_ws_admit(identity?1:0,identity&&authManager.isIdentityActive(identity)?1:0,cert?1:0,proofOk?1:0,viaPublic?1:0,cert&&identity&&store.certificateForTokenHash(identity.tokenHash)===cert?1:0);
          if(admit===1){client.close(1008,'unauthorized');return;}
          if(admit===2){client.close(1008,'device_certificate_required');return;}
          attachClient(client,request,deps,identity!,viaPublic);
          wss.emit('connection',client,request);
        });
      }else return failed();
      socket.off('error',failed);
      socket.resume();
    })().catch(error=>{
      if(error instanceof WebAuthUnavailable && socket.writable){
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      }else failed();
    });
  });
  return {wss,desktopWss};
}

type ClientMessage=ClientCommand|{type:'connection.ping';requestId?:unknown}|{type:'thread.focus';threadId?:unknown;requestId?:unknown};

function attachClient(socket:WebSocket,request:IncomingMessage,deps:GatewayTransportDeps,identity:import('../routes/auth.js').AuthenticatedIdentity,viaPublic:boolean){
  const {authManager,store,hub,config}=deps;
  const url=new URL(request.url??'/',`http://${request.headers.host??'localhost'}`);
  if(gatewayPolicy.command_device_touch(identity.isAdmin?1:0)===1){
    void store.touchDeviceByTokenHash(identity.tokenHash,{
      name:url.searchParams.get('device')??undefined,
      userAgent:request.headers['user-agent'],
    }).catch(error=>deps.app.log.warn({err:error},'设备活动状态写入失败'));
  }else{
    void store.rememberDevice({
      name:url.searchParams.get('device')??undefined,
      userAgent:request.headers['user-agent'],
    }).catch(error=>deps.app.log.warn({err:error},'设备连接信息写入失败'));
  }

  const authorized=()=>authManager.isIdentityActive(identity);
  const streamThread=url.searchParams.get('streamThread');
  const lastEventId=url.searchParams.get('lastEventId')??undefined;
  const attachParams=gatewayPolicy.command_attach_params(streamThread===null?0:1,streamThread===null?-1:streamThread.length,lastEventId===undefined?0:1,lastEventId===undefined?-1:lastEventId.length);
  if(attachParams===1){socket.close(1008,'invalid_stream_thread');return;}
  if(attachParams===2){socket.close(1008,'invalid_event_cursor');return;}
  const attached=hub.add(socket,authorized,url.searchParams.get('activityDetails')==='deferred',streamThread??undefined,viaPublic?'public':'local',lastEventId)
    .catch(error=>{
      deps.app.log.error({error},'Gateway event replay failed');
      try{socket.close(1011,'event_replay_failed');}
      catch{socket.terminate();}
    });
  // Numeric codes fed to the Rust command policy (policy/commands.rs).
  // ping/focus/approval/interrupt stay independent per message: each frame
  // runs its own async handler below, never a per-connection serial queue.
  const kindOf=(type:unknown):number=>type==='connection.ping'?1:type==='thread.focus'?2:type==='thread.start'?3:type==='thread.resume'?4:type==='turn.start'?5:type==='turn.interrupt'?6:7;
  const agentCodeOf=(agent:string):number=>agent==='codex'?1:agent==='zcode'?2:agent==='antigravity'?3:0;
  socket.on('message',raw=>{
    if(!authorized()){socket.close(1008,'unauthorized');return;}
    let preparing=false;
    // Only the schema-validated message may enter guide/queue fallback.
    // Unvalidated raw input never re-enters those paths on failure.
    let validatedMsg:FailureMessage|undefined;
    // Guide/queue fallback is only for failures raised by the dispatch
    // itself. Authorization, public-gate and preflight failures (thrown
    // before dispatchReady) answer with an error and never steer or queue.
    let dispatchReady=false;
    void (async()=>{
      const parsed=JSON.parse(String(raw)) as ClientMessage;
      const rawView=parsed as {type?:unknown;requestId?:unknown;threadId?:unknown};
      const kind=kindOf(rawView.type);
      const reqOk=typeof rawView.requestId==='string'&&rawView.requestId.length>0&&rawView.requestId.length<=128;
      const threadOk=typeof rawView.threadId==='string'&&rawView.threadId.length<=512;
      const route=gatewayPolicy.command_classify(kind,reqOk?1:0,threadOk?1:0);
      if(parsed.type==='connection.ping'){
        if(route!==1)throw new Error('Invalid connection probe');
        socket.send(JSON.stringify({type:'connection.pong',requestId:parsed.requestId}));
        return;
      }
      if(parsed.type==='thread.focus'){
        if(route!==2)throw new Error('Invalid thread subscription');
        // The first focus can arrive while add() is flushing pending history.
        // Wait for registration before acknowledging the new stream.
        await attached;
        if(socket.readyState!==WebSocket.OPEN)return;
        if(!authorized()){socket.close(1008,'unauthorized');return;}
        hub.focusStream(socket,rawView.threadId as string,rawView.requestId as string);
        return;
      }
      const message=deps.clientCommandSchema.parse(parsed);
      validatedMsg=message as unknown as FailureMessage;
      if(gatewayPolicy.command_begin_submission(kind)===1){deps.beginSubmission(message as unknown as {images?:{id:string}[];files?:FileAttachment[]});preparing=true;}
      if('threadId' in message)assertControllableThread(message.threadId||'');
      let agentOk=true;
      if(message.type==='thread.start')agentOk=publicAgentAllowed(modelAgent(message.model));
      else if(message.type==='turn.start'||message.type==='thread.resume')agentOk=publicAgentAllowed(threadAgent(message.threadId));
      if(gatewayPolicy.command_public_gate(kind,viaPublic?1:0,agentOk?1:0,message.type==='debug.echo'?1:0)===1)throw new Error('此助手的公网访问已关闭');

      if(gatewayPolicy.command_preflight_needed(kind)===1
        &&(message.type==='thread.start'||message.type==='thread.resume'||message.type==='turn.start')){
        await deps.validateAgentModel(message.model,'threadId' in message?message.threadId:undefined,gatewayPolicy.command_preflight_send(kind)===1);
        if(gatewayPolicy.command_project_required(kind,message.projectPath?1:0)===1){
          message.projectPath=await deps.assertProjectAccess(message.projectPath,'threadId' in message?message.threadId:undefined,true);
        }
      }
      dispatchReady=true;
      if(message.type==='turn.interrupt'&&gatewayPolicy.command_interrupt_route(kind,agentCodeOf(threadAgent(message.threadId)))===1){
        const completed=await deps.interruptCodexThread(message.threadId,message.requestId,message.expectedTurnId);
        if(completed){
          socket.send(JSON.stringify(completed));
          return;
        }
      }else await deps.handleClientCommand(message,viaPublic,parsed);
    })().catch(async error=>{
      // Fallback reads only the schema-validated message. Raw frames that
      // failed parsing/validation get an error reply and are never guided
      // or queued, so a malformed turn.start cannot smuggle user input in.
      const message:FailureMessage=validatedMsg??{};
      const validated=validatedMsg&&dispatchReady?1:0;
      const kind=kindOf(message.type);
      const hasThread=message.threadId?1:0;
      const replacePresent=message.replaceTurnId?1:0;
      // A send onto a live turn means "并入当前回复", not "排队等下一轮".
      // Try the guide path first, exactly like the 改为引导 action, and only
      // fall back to the retained queue when the agent cannot be steered. The
      // runtime can briefly refuse commands mid-tool; retry before queueing.
      const failureRoute=gatewayPolicy.command_failure_route(kind,validated,replacePresent,message.queueIfBusy===true?1:0,hasThread,isWriterOccupied(error)?1:0,message.mode==='plan'?1:0,message.fast===true?1:0);
      if(failureRoute===1){
        const threadId=message.threadId as string;
        const agent=threadAgent(threadId);
        const guide=async()=>{
          let lastSteerError:unknown=error;
          for(let attempt=0;;attempt++){
            const gap=gatewayPolicy.command_retry_gap(attempt);
            if(gap>0)await new Promise(resolve=>setTimeout(resolve,gap));
            try{
              await deps.steer(threadId,message.text||'',message.images||[],message.files||[],
                undefined,message.requestId,message.permission,message.model,message.effort);
              return;
            }catch(steerError){
              lastSteerError=steerError;
              // Rust owns the transition: never-attempted steers restore the
              // original writer_occupied error (queue fallback may run),
              // exhausted/uncertain steers propagate or fall to desktop.
              const errClass=gatewayPolicy.command_error_class(steerError instanceof SubmissionNotStartedError?1:0,steerError instanceof ZcodeTurnEnded?1:0,isWriterOccupied(steerError)?1:0);
              const action=gatewayPolicy.command_steer_decision(errClass,agentCodeOf(agent),attempt);
              if(action===0)throw error;
              if(action===2)break;
              if(action===3)throw steerError;
            }
          }
          const desktop=gatewayPolicy.command_zcode_desktop(agentCodeOf(agent),isWriterOccupied(lastSteerError)?1:0);
          if(desktop===1||desktop===2){
            if(desktop===1){
              try{await zcodeDesktopSteer.stop(threadId);}catch{}
            }
            if(await zcodeDesktopSteer.deliver(threadId,message.text||'',message.images||[],message.files||[],
              message.requestId,message.model,message.effort))return;
          }
          throw lastSteerError;
        };
        try{
          // Reuse the original submission receipt so reconnects await the same
          // fallback and an unknown delivery stays recorded as uncertain.
          if(gatewayPolicy.command_receipt_mode(agentCodeOf(agent))===1)await deps.saveReceipt({...message,type:message.type} as ClientCommand,guide);
          else{
            await guide();
            if(message.requestId)await deps.markGuided(message.requestId,threadId);
          }
          socket.send(JSON.stringify({type:'message.steered',threadId,requestId:message.requestId}));
          return;
        }catch(steerError){error=steerError;}
      }
      // Direct queue route, or re-routed after a failed guide with the new
      // error facts (restored original or propagated steer error).
      if(failureRoute===2||(failureRoute===1&&gatewayPolicy.command_queue_eligible(kind,validated,replacePresent,hasThread,isWriterOccupied(error)?1:0)===1)){
        try{
          // A line on a busy AGY CLI starts a separate turn. Keep user input
          // pending until a natural completion, including across a gateway restart.
          const threadId=message.threadId as string;
          const queued=await deps.followups.add({id:message.requestId||randomUUID(),threadId,text:message.text||'',images:message.images||[],files:message.files||[],model:message.model,effort:message.effort,mode:message.mode,fast:message.fast,permission:message.permission,sourcePublic:viaPublic,resume:threadAgent(threadId)!=='antigravity',error:userFacingError(error)});
          if(message.requestId)await deps.markQueued(message.requestId,threadId);
          socket.send(JSON.stringify({type:'message.queued',threadId:message.threadId,requestId:message.requestId,queueId:queued.id,message:queued.error}));
          return;
        }catch(queueError){error=queueError;}
      }
      socket.send(JSON.stringify({
        type:'error',
        threadId:message.threadId,
        requestId:message.requestId,
        message:userFacingError(error),
      }));
    }).finally(()=>{if(preparing)deps.endSubmission();});
  });
}

type FailureMessage={type?:string;replaceTurnId?:string;queueIfBusy?:boolean;threadId?:string;requestId?:string;text?:string;images?:{id:string;name:string}[];files?:FileAttachment[];model?:string;effort?:string;mode?:'plan'|'default';fast?:boolean;permission?:'ask'|'auto'|'full'|'custom'};
