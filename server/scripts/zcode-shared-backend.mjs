import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const alive=pid=>{try{if(pid>0){process.kill(pid,0);return true;}}catch(error){return error.code==='EPERM';}return false;};
const workspaceKey=cwd=>process.platform==='win32'?path.resolve(cwd).toLowerCase():path.resolve(cwd);
// The desktop opens scratch sessions under <cwd>\workspace\<uuid>; those belong to
// the runtime that owns the parent directory, but unrelated workspaces still do not.
const workspaceWithin=(root,candidate)=>{
  const relative=path.relative(workspaceKey(root),workspaceKey(candidate));
  return relative===''||(relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative));
};
const readOnlyMethods=new Set(['session/list','session/read','session/messages','session/events','session/usage','usage/stats','v4/usage/stats','v4/conversation/usage','plugins/list','plugins/overview','plugins/referenceCatalog','plugins/referenceCatalogWithCategory','plugins/listUiSurfaces','skills/referenceCatalog','workflows/list','mcp/list','process/childProcesses','workspace/readPresentation']);
function isReadOnlyBridgeRequest(message){
  if(!message||typeof message.method!=='string')return false;
  if(readOnlyMethods.has(message.method))return true;
  if(message.method==='session/create'&&message.params?.persistence==='deferred')return true;
  if(message.method==='session/close'&&message.params?.expectedPersistence==='deferred')return true;
  return false;
}
async function context(configPath){
  const config=JSON.parse(await fs.readFile(configPath,'utf8'));
  const {WebSocket,WebSocketServer}=createRequire(path.join(config.gatewayRoot,'package.json'))('ws');
  return {config,WebSocket,WebSocketServer,directory:path.dirname(configPath),endpointPath:path.join(path.dirname(configPath),'endpoint.json')};
}
async function open(ctx){
  const endpoint=JSON.parse(await fs.readFile(ctx.endpointPath,'utf8'));
  if(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint.url)||typeof endpoint.token!=='string'||endpoint.token.length<32)throw Error('ZCode 共享端点无效');
  const socket=new ctx.WebSocket(endpoint.url,{headers:{Authorization:'Bearer '+endpoint.token},handshakeTimeout:1000,perMessageDeflate:false});
  socket.on('error',()=>{});
  try{await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);socket.once('close',()=>reject(Error('ZCode 共享连接关闭')));});return socket;}
  catch(error){socket.terminate();throw error;}
}
export async function connectSharedZcode(configPath){
  const ctx=await context(configPath);
  try{return await open(ctx);}catch{}
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--serve',configPath],{detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});
  await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});child.unref();
  const deadline=Date.now()+15000;
  while(Date.now()<deadline){try{return await open(ctx);}catch{}await sleep(100);}
  throw Error('ZCode 共享后端启动超时');
}
export async function readSharedZcodeStatus(configPath){
  const ctx=await context(configPath);let socket;
  try{socket=await open(ctx);}catch{return null;}
  try{return await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('ZCode shared status timed out')),3000);
    socket.once('message',data=>{clearTimeout(timer);try{resolve(JSON.parse(data.toString()));}catch(error){reject(error);}});
    socket.once('close',()=>{clearTimeout(timer);reject(Error('ZCode shared status closed'));});
    socket.send(JSON.stringify({type:'status'}));
  });}finally{socket.close();}
}

/** One runtime per workspace; disconnecting a UI never terminates another UI's turn. */
export class ZcodeWorkspaceBridge{
  constructor({child,startChild,cwd,idleMs=60000,onIdle=()=>{},legacyBlocked=()=>false}){
    this.child=null;this.startChild=startChild;this.cwd=cwd;this.idleMs=idleMs;this.onIdle=onIdle;
    this.peers=new Set();this.requests=new Map();this.reverse=new Map();this.owners=new Map();this.active=new Set();this.watched=new Set();
    this.seq=0;this.closed=false;this.idleTimer=null;this.startup=new Map();this.legacyBlocked=legacyBlocked;this.createQueue=[];
    this.bootstrap=new Map();this.queue=[];this.waking=null;this.streams=new Map();this.activity=0;this.reclaiming=false;this.lastUsedAt=Date.now();
    if(child)this.bindChild(child);
  }
  bindChild(child){
    this.child=child;
    this.syncedAccount=undefined;
    this.reader=createInterface({input:child.stdout});this.reader.on('line',line=>{try{this.receive(JSON.parse(line));}catch{}});
    child.stderr?.resume();
    const exited=()=>{if(this.child===child){this.dispose(false);this.onIdle();}};
    child.once('exit',exited);child.once('error',exited);
  }
  write(message){if(!this.closed&&this.child?.stdin?.writable)this.child.stdin.write(JSON.stringify(message)+'\n');}
  send(peer,message){if(this.peers.has(peer))peer.send(message);}
  attach(peer){
    if(this.closed)throw Error('ZCode 共享运行时已关闭');
    peer.sessions=new Set();peer.subscriptions=new Set();peer.leasedSessions=new Set();this.peers.add(peer);this.idle();
  }
  // The desktop gates every request on startup/storageState=ready for 30s. A
  // sleeping runtime emits no startup frames on attach, so waking it has to be
  // driven by the attach itself rather than the first RPC — that first RPC is
  // exactly what the desktop is holding back until storage reports ready.
  replayStartup(peer){
    if(this.child){for(const message of this.startup.values())this.send(peer,message);return;}
    if(this.startChild&&peer.role==='desktop')this.wake();
  }
  request(peer,message){
    if(!this.peers.has(peer)||!message||typeof message!=='object')return;
    // An attached desktop observer is not an execution lease. Only its first
    // actual RPC starts a native host; restoration never replays user commands.
    if(typeof message.method==='string'&&(!this.child||this.waking)){
      this.queue.push({peer,message});this.wake();return;
    }
    this.dispatch(peer,message);
  }
  wake(){
    if(this.waking||this.closed)return;
    this.waking=Promise.resolve().then(async()=>{
      if(this.closed||(!this.peers.size&&!this.queue.length&&!this.active.size)){
        this.waking=null;this.dispose(false);this.onIdle();return;
      }
      if(!this.child){this.lastUsedAt=Date.now();this.startup.clear();this.bindChild(this.startChild());}
      for(const message of this.bootstrap.values()){
        if(this.closed){this.waking=null;return;}
        const reply=await this.internal(message.method,message.params);
        if(this.closed){this.waking=null;return;}
        if(!reply||reply.error)throw Error(reply?.error?.message||'ZCode runtime restore failed');
        if(message.method==='provider/updateAccountConfig'){
          this.syncedAccount=message.gateway?{params:message.params,result:reply.result}:undefined;
        }
      }
      this.waking=null;
      if(this.closed)return;
      const queue=this.queue.splice(0);
      for(const {peer,message}of queue)this.dispatch(peer,message);
      if(!this.peers.size&&!this.active.size&&!this.reverse.size&&!this.requests.size&&!this.hasActiveLeases()){
        void this.reclaim();
        return;
      }
      this.idle();
    }).catch(error=>{
      this.waking=null;
      for(const {peer,message}of this.queue.splice(0))this.send(peer,{id:message.id,error:{code:-32603,message:error.message}});
      this.dispose();
      this.onIdle();
    });
  }
  internal(method,params){
    return new Promise(resolve=>{
      const id='idle-'+(++this.seq),timer=setTimeout(()=>{this.requests.delete(id);resolve(null);},5000);timer.unref?.();
      this.requests.set(id,{resolve,timer});this.write({id,method,params});
    });
  }
  dispatch(peer,message){
    if(!this.peers.has(peer)||!message||typeof message!=='object')return;
    if(message.id!==undefined&&!message.method){
      const entry=this.reverse.get(String(message.id));
      if(!entry||entry.peer!==peer)return;
      this.reverse.delete(String(message.id));clearTimeout(entry.timer);
      this.write({...message,id:entry.originalId});this.idle();return;
    }
    if(typeof message.method!=='string')return;
    const readOnly=isReadOnlyBridgeRequest(message);
    this.activity++;if(!readOnly)this.lastUsedAt=Date.now();clearTimeout(this.idleTimer);
    if(message.method==='bridge/lease'){
      const leaseSid=message.params?.sessionId;
      if(message.params?.action==='release'){
        if(typeof leaseSid==='string'){peer.subscriptions.delete(leaseSid);peer.leasedSessions?.delete(leaseSid);}
        else{peer.subscriptions.clear();peer.leasedSessions?.clear();}
      }
      if(message.id!==undefined)this.send(peer,{id:message.id,result:{ok:true,mode:'idle-observer'}});
      this.idle();
      return;
    }
    if(this.legacyBlocked(message)){
      this.send(peer,{id:message.id,error:{code:-32010,message:'该会话仍在旧 ZCode 后端执行，结束后即可连接共享会话'}});return;
    }
    const sid=message.params?.sessionId;
    const wp=message.params?.workspace?.workspacePath;
    // Native settings APIs resolve their explicit workspace, independently of
    // this process's cwd (the desktop uses a dedicated plugin-workspace host).
    // Session operations must still stay with the runtime that owns the session.
    const sessionScoped=typeof sid==='string'||message.method.startsWith('session/')||message.method.startsWith('v4/');
    if(wp&&sessionScoped&&(typeof wp!=='string'||!path.isAbsolute(wp)||!workspaceWithin(this.cwd,wp))){
      this.send(peer,{id:message.id,error:{code:-32602,message:'Workspace does not match shared runtime'}});return;
    }
    if(!readOnly&&typeof sid==='string'){peer.sessions.add(sid);this.routeWaiting(sid);}
    // A desktop window may release a runtime it only observes. Keep running sessions.
    if(message.method==='session/close'&&this.active.has(sid)){
      this.send(peer,{id:message.id,error:{code:-32010,message:'Session is still running'}});return;
    }
    if(message.method==='session/subscribe'&&sid){peer.subscriptions.add(sid);peer.leasedSessions?.add(sid);}
    const sends=message.method==='session/send'||message.method==='v4/command'&&message.params?.type==='sendText';
    const creates=message.method==='session/create'&&!readOnly;
    const createsV4=message.method==='v4/command'&&message.params?.type==='createSession'&&!sid;
    const previousOwner=this.owners.get(sid);
    if((sends||creates)&&sid)this.owners.set(sid,peer);
    if(message.method==='provider/updateAccountConfig'){
      const cached=this.syncedAccount,revision=message.params?.revision;
      if(peer.role==='gateway'&&message.id!==undefined&&typeof revision==='string'&&revision&&
        cached?.params?.revision===revision&&isDeepStrictEqual(cached.params,message.params)){
        this.send(peer,{id:message.id,result:cached.result});this.idle();return;
      }
      // Invalidate on send. A → B → A must forward the second A even while B is pending.
      this.syncedAccount=undefined;
      this.lastAccountRequest=undefined;
    }
    if(message.id===undefined){this.write(message);this.idle();return;}
    const id='bridge-'+(++this.seq);
    if(message.method==='provider/updateAccountConfig')this.lastAccountRequest=id;
    const timer=setTimeout(()=>{const request=this.requests.get(id);this.requests.delete(id);if(request?.createdSid&&this.owners.get(request.createdSid)===peer){this.owners.delete(request.createdSid);peer.sessions.delete(request.createdSid);}this.finishCreate(id);this.send(peer,{id:message.id,error:{code:-32022,message:'ZCode shared request timed out'}});this.idle();},180000);timer.unref?.();
    this.requests.set(id,{peer,id:message.id,method:message.method,params:message.params,sid,sends,claims:sends||creates,readOnly,previousOwner,timer,createsV4});
    if(createsV4){this.createQueue.push({id,message:{...message,id}});this.startCreate();}else this.write({...message,id});
  }
  startCreate(){const item=this.createQueue[0];if(!item||item.started)return;item.started=true;this.write(item.message);}
  finishCreate(id){const index=this.createQueue.findIndex(item=>item.id===id);if(index<0)return;this.createQueue.splice(index,1);if(index===0)this.startCreate();}
  receive(message){
    if(this.closed)return;
    if(message.id!==undefined&&typeof message.method==='string'){
      const sid=message.params?.sessionId;
      const entry={originalId:message.id,message,sid,peer:null,timer:null};
      const id='reverse-'+(++this.seq);
      entry.timer=setTimeout(()=>{if(!this.reverse.delete(id))return;this.write({id:entry.originalId,error:{code:-32022,message:'ZCode interaction timed out'}});this.idle();},180000);entry.timer.unref?.();
      this.reverse.set(id,entry);this.routeReverse(id,entry);return;
    }
    if(message.id!==undefined){
      const key=String(message.id),request=this.requests.get(key);if(!request)return;
      this.requests.delete(key);clearTimeout(request.timer);
      if(request.createsV4){const sid=message.result?.result?.sessionId,accepted=!message.error&&['accepted','duplicate'].includes(message.result?.status);if(accepted&&typeof sid==='string'&&this.peers.has(request.peer)){this.owners.set(sid,request.peer);request.peer.sessions.add(sid);this.routeWaiting(sid);}else if(request.createdSid&&this.owners.get(request.createdSid)===request.peer){this.owners.delete(request.createdSid);request.peer.sessions.delete(request.createdSid);}this.finishCreate(key);}
      if(request.resolve){request.resolve(message);return;}
      if(!message.error){
        if(['provider/updateAccountConfig','runtime/capabilities','workspace/updateInteractionPreferences','workspace/updateModelIoPreferences','workspace/updateOffPeakToolPolicy','workspace/updateDynamicWorkflowPolicy'].includes(request.method)){
          const workspace=request.params?.workspace?.workspacePath||'';
          const entry={method:request.method,params:request.params};
          if(request.method!=='provider/updateAccountConfig')this.bootstrap.set(request.method+'|'+workspace,entry);
          else if(key===this.lastAccountRequest){
            entry.gateway=request.peer.role==='gateway';
            this.bootstrap.set(request.method+'|'+workspace,entry);
            if(entry.gateway&&![...this.requests.values()].some(r=>r.method===request.method)){
              this.syncedAccount={params:request.params,result:message.result};
            }
          }
        }
        if(request.method.startsWith('v4/')&&/\/(?:un)?subscribe$/.test(request.method)){
          const params=request.params||{},key=JSON.stringify([request.method.replace(/\/(?:un)?subscribe$/,''),params.topic||params.sessionId||'',params.subscriptionId||'',params.connectionId||'']);
          if(request.method.endsWith('/unsubscribe'))this.streams.delete(key);else this.streams.set(key,{peer:request.peer});
        }
      }
      const rejected=message.error||request.method==='v4/command'&&request.sends&&!['accepted','duplicate'].includes(message.result?.status);
      if(rejected&&request.claims&&this.owners.get(request.sid)===request.peer){if(request.previousOwner)this.owners.set(request.sid,request.previousOwner);else this.owners.delete(request.sid);}
      if(!message.error&&request.method==='session/close'){
        this.watched.delete(request.sid);this.owners.delete(request.sid);
        for(const p of this.peers){p.subscriptions?.delete(request.sid);p.leasedSessions?.delete(request.sid);}
      }
      if(!rejected&&!request.readOnly&&request.method!=='session/close'&&request.sid){
        request.peer.leasedSessions?.add(request.sid);
        if(!this.watched.has(request.sid)){
          this.watched.add(request.sid);
          // session/read selects the legacy event delivery format without adding
          // a permanent legacy subscriber that pins the native resident pool.
          if(request.peer.role==='desktop')void this.internal('session/read',{sessionId:request.sid,deliveryKind:'desktop-continuous',contentProfile:'index'});
        }
      }
      if(request.createsV4&&!message.error&&typeof message.result?.result?.sessionId==='string'){
        const sessionId=message.result.result.sessionId;
        request.peer.leasedSessions?.add(sessionId);
        this.watched.add(sessionId);
        void this.internal('session/read',{sessionId,deliveryKind:'desktop-continuous',contentProfile:'index'});
      }
      this.send(request.peer,{...message,id:request.id});this.idle();return;
    }
    if(message.method==='startup/storageState')this.startup.set(message.params?.databaseId||'session',message);
    if(message.method==='session/event'){
      const sid=message.params?.sessionId,type=message.params?.type;
      if(type==='turn.started')this.active.add(sid);
      if(type==='turn.completed'||type==='turn.failed')this.active.delete(sid);
      for(const peer of this.peers)if(peer.subscriptions.has(sid))this.send(peer,message);
    }else{
      for(const peer of this.peers)this.send(peer,message);
    }
    this.idle();
  }
  routeReverse(id,entry){
    const owner=this.owners.get(entry.sid);
    // Provider/preferences can arrive while session/create itself is still pending.
    const pending=[...this.requests.values()].reverse().find(request=>this.peers.has(request.peer)&&(!entry.sid||request.sid===entry.sid))?.peer;
    const eligible=[...this.peers].filter(peer=>!entry.sid||peer.sessions.has(entry.sid));
    const creating=entry.message.method==='session/requestRuntimePreferences'&&this.createQueue[0]?.started?this.requests.get(this.createQueue[0].id)?.peer:null;
    // The desktop owns native account verification (including Start Plan's
    // challenge flow). Permissions and user questions still follow session ownership.
    const providerHost=entry.message.method==='interaction/requestProviderRuntimeHeaders'?[...this.peers].find(peer=>peer.role==='desktop'):null;
    const peer=providerHost||(this.peers.has(owner)?owner:pending||eligible.find(peer=>peer.role==='desktop')||eligible[0]||(this.peers.has(creating)?creating:null));
    if(!peer)return;
    if(peer===creating&&entry.sid&&!owner&&!eligible.length){const request=this.requests.get(this.createQueue[0].id);request.createdSid=entry.sid;this.owners.set(entry.sid,peer);peer.sessions.add(entry.sid);}
    entry.peer=peer;this.send(peer,{...entry.message,id});
  }
  routeWaiting(sid){for(const [id,entry]of this.reverse)if(!entry.peer&&(!entry.sid||entry.sid===sid))this.routeReverse(id,entry);}
  hasActiveLeases(){
    if(this.streams.size>0)return true;
    for(const peer of this.peers)if(peer.leasedSessions?.size>0||peer.subscriptions?.size>0)return true;
    return false;
  }
  detach(peer){
    if(!this.peers.delete(peer))return;
    this.queue=this.queue.filter(entry=>entry.peer!==peer);
    if(!this.peers.size&&!this.child&&!this.queue.length){this.dispose(false);this.onIdle();return;}
    // Native V4 subscriptions remain in the child until explicitly removed or
    // the last observer leaves. Do not suspend their publisher under a live UI.
    for(const item of [...this.createQueue])if(!item.started&&this.requests.get(item.id)?.peer===peer){const request=this.requests.get(item.id);clearTimeout(request.timer);this.requests.delete(item.id);this.finishCreate(item.id);}
    for(const [sid,owner]of this.owners)if(owner===peer)this.owners.delete(sid);
    for(const [id,entry]of this.reverse)if(entry.peer===peer){entry.peer=null;this.routeReverse(id,entry);}
    this.idle();
  }
  idle(){
    clearTimeout(this.idleTimer);
    if(this.closed||!this.child||this.waking||this.reclaiming||this.active.size||this.reverse.size||this.requests.size)return;
    if(this.peers.size&&this.hasActiveLeases())return;
    this.idleTimer=setTimeout(()=>void this.reclaim(),Math.max(1,this.idleMs-(Date.now()-this.lastUsedAt)));this.idleTimer.unref?.();
  }
  async reclaim(){
    if(this.reclaiming||this.closed||!this.child)return;
    this.reclaiming=true;const activity=this.activity;
    const snapshots=await Promise.all([...this.watched].map(sessionId=>this.internal('session/read',{sessionId,contentProfile:'index'})));
    this.reclaiming=false;
    if(this.closed||this.activity!==activity||this.waking||this.active.size||this.reverse.size||this.requests.size){this.idle();return;}
    if(this.peers.size&&this.hasActiveLeases())return;
    const terminal=new Set(['completed','failed','cancelled','exited','done','terminated']);
    const busy=snapshots.some(row=>{
      if(row?.error?.code===-32004)return false; // Native resident pool already released it.
      const projection=row?.result?.projection;
      return !projection||['running','waiting','blocked'].includes(projection.status)||projection.target?.status==='active'||projection.pendingSteerInputs?.length
        ||projection.pendingPermissions?.length||projection.activeToolCalls?.some(tool=>['pending','running'].includes(tool.status))
        ||projection.backgroundJobs?.some(job=>!terminal.has(job.status||job.state));
    });
    if(busy){this.lastUsedAt=Date.now();this.idle();return;}
    if(this.peers.size&&this.startChild){this.releaseChild();return;}
    this.dispose();this.onIdle();
  }
  releaseChild(){
    const child=this.child;if(!child)return;
    this.child=null;this.reader?.close();this.startup.clear();this.watched.clear();this.terminate(child);
  }
  terminate(child){
    child.stdin.end();
    const timer=setTimeout(()=>{
      if(process.platform==='win32'&&child.pid)spawn(path.join(process.env.SystemRoot,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on('error',()=>{});
      else child.kill();
    },5000);timer.unref?.();child.once('exit',()=>clearTimeout(timer));
  }
  dispose(kill=true){
    if(this.closed)return;this.closed=true;clearTimeout(this.idleTimer);this.reader?.close();
    for(const entry of this.requests.values()){clearTimeout(entry.timer);entry.resolve?.(null);}
    for(const entry of this.reverse.values())clearTimeout(entry.timer);
    this.requests.clear();this.reverse.clear();this.createQueue.length=0;this.queue.length=0;this.bootstrap.clear();this.streams.clear();
    for(const peer of this.peers)peer.close();this.peers.clear();
    if(kill&&this.child)this.terminate(this.child);
  }
}

export function attachSharedZcodeSocket(ctx,runtimes,socket){
    let runtime,peer;
    const timeout=setTimeout(()=>socket.close(1008,'attach timeout'),5000);
    socket.on('error',()=>{});
    socket.on('message',data=>{
      let message;try{message=JSON.parse(data.toString());}catch{return void socket.close(1007);}
      if(!runtime){
        if(message.type==='status'){
          clearTimeout(timeout);socket.send(JSON.stringify({type:'status',pid:process.pid,runtimes:[...runtimes.values()].filter(runtime=>!runtime.closed).map(runtime=>({cwd:runtime.cwd,providerConfigFile:runtime.providerConfigFile,pid:runtime.child?.pid??null,state:runtime.child?'running':'sleeping',clients:runtime.peers.size,clientRoles:[...runtime.peers].map(peer=>peer.role),activeSessions:[...runtime.active],pendingInteractions:runtime.reverse.size}))}));socket.close();return;
        }
        if(message.type!=='attach'||!['desktop','gateway'].includes(message.role)||typeof message.cwd!=='string'||!path.isAbsolute(message.cwd))return void socket.close(1008);
        clearTimeout(timeout);const key=workspaceKey(message.cwd);
        runtime=runtimes.get(key);
        if(runtime?.closed){runtimes.delete(key);runtime=null;}
        if(!runtime&&message.role==='gateway')runtime=[...runtimes.values()].filter(row=>!row.closed&&workspaceWithin(row.cwd,message.cwd)).sort((a,b)=>workspaceKey(b.cwd).length-workspaceKey(a.cwd).length)[0];
        if(!runtime){
          const env={...process.env,...ctx.config.env};
          // A ZCode terminal can launch AGY, whose update probe can open Windows Terminal.
          if(process.platform==='win32')env.AGY_CLI_DISABLE_AUTO_UPDATE='true';
          // The override belongs to the desktop's process manager, not its native children.
          delete env.ZCODE_AGENT_SERVER_COMMAND;delete env.ZCODE_AGENT_SERVER_ARGS_JSON;
          for(const [name,value]of Object.entries(message.env||{}))if(/^ZCODE_/.test(name)&&!['ZCODE_AGENT_SERVER_COMMAND','ZCODE_AGENT_SERVER_ARGS_JSON'].includes(name)&&typeof value==='string')env[name]=value;
          const startChild=()=>spawn(ctx.config.command,[...(ctx.config.args||[]),'app-server','--stdio','--surface','desktop'],{cwd:message.cwd,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
          const legacyBlocked=request=>{
            const sid=request.params?.sessionId,topic=request.params?.topic;
            return(ctx.config.legacySessions||[]).some(id=>(id===sid||typeof topic==='string'&&topic.includes(id))&&(ctx.config.legacyOwners?.[id]||ctx.config.legacyPids||[]).some(alive));
          };
          const owned=new ZcodeWorkspaceBridge({startChild,cwd:message.cwd,legacyBlocked,onIdle:()=>{if(runtimes.get(key)===owned)runtimes.delete(key);}});
          owned.providerConfigFile=env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
          runtime=owned;
          runtimes.set(key,runtime);
        }
        peer={role:message.role,send:value=>{if(socket.readyState===ctx.WebSocket.OPEN){if(socket.bufferedAmount>32*1024*1024)socket.close(1013,'consumer too slow');else socket.send(JSON.stringify(value));}},close:()=>socket.close(1011,'ZCode runtime exited')};
        if(runtime.closed)return void socket.close(1011,'ZCode runtime exited');
        runtime.attach(peer);peer.send({type:'attached',pid:runtime.child?.pid??null});runtime.replayStartup(peer);return;
      }
      runtime.request(peer,message);
    });
    socket.on('close',()=>{clearTimeout(timeout);if(peer)runtime.detach(peer);});
}

async function serve(configPath){
  const ctx=await context(configPath),lockPath=path.join(ctx.directory,'owner.lock');
  await fs.mkdir(ctx.directory,{recursive:true});
  for(;;){
    try{const lock=await fs.open(lockPath,'wx',0o600);await lock.writeFile(String(process.pid));await lock.close();break;}
    catch(error){if(error.code!=='EEXIST')throw error;let pid=0;try{pid=Number(await fs.readFile(lockPath,'utf8'));}catch{}if(!pid||alive(pid))return;await fs.unlink(lockPath).catch(()=>{});}
  }
  const token=crypto.randomBytes(32).toString('hex'),runtimes=new Map();
  const server=new ctx.WebSocketServer({host:'127.0.0.1',port:0,perMessageDeflate:false,maxPayload:32*1024*1024,verifyClient:({req})=>req.headers.authorization==='Bearer '+token});
  await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
  const endpoint={url:'ws://127.0.0.1:'+server.address().port,token,pid:process.pid};
  await fs.writeFile(ctx.endpointPath+'.pending',JSON.stringify(endpoint),{mode:0o600});await fs.rename(ctx.endpointPath+'.pending',ctx.endpointPath);
  server.on('connection',socket=>attachSharedZcodeSocket(ctx,runtimes,socket));
  const cleanup=async()=>{
    for(const runtime of runtimes.values())runtime.dispose();server.close();
    try{if(JSON.parse(await fs.readFile(ctx.endpointPath,'utf8')).pid===process.pid)await fs.unlink(ctx.endpointPath);}catch{}
    await fs.unlink(lockPath).catch(()=>{});
  };
  process.once('SIGTERM',()=>void cleanup().finally(()=>process.exit(0)));
  process.once('SIGINT',()=>void cleanup().finally(()=>process.exit(0)));
  let idleSince=Date.now();
  setInterval(()=>{for(const [key,runtime]of runtimes)if(runtime.closed)runtimes.delete(key);if(runtimes.size||server.clients.size)idleSince=Date.now();else if(Date.now()-idleSince>60000)void cleanup().finally(()=>process.exit(0));},10000).unref();
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--serve'){
  serve(process.argv[3]).catch(error=>{process.stderr.write(String(error.message)+'\n');process.exitCode=1;});
}
