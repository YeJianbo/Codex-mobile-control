import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {StringDecoder} from 'node:string_decoder';
import {appHome} from './paths.js';
import {hostTransportEnv} from './rustTransport.js';
import {rustRead} from './rustRead.js';
import {gatewayPolicy} from './gatewayPolicy.js';
import {piPoolMaxSessions} from './piRpc.js';
import {SubmissionFailure,SubmissionFailureKind} from './submissionErrors.js';

export type AgentHostInfo={port:number;token:string;pid:number;version:string;startedAt:string;revision?:string;piMaxSessions?:number};
export type AgentHostEvent={seq:number;event:unknown};
export type HostEventCursor={scope:string;hostId:string;seq:number};
export type AgentHostEventIdentity={eventId?:string;createdAt?:string};
export type AgentHostEventMeta={historyOnly?:boolean;acknowledge?:()=>void;failed?:(error:unknown,eventIdentity?:AgentHostEventIdentity)=>void;persistOnly?:boolean;eventIdentity?:AgentHostEventIdentity;scope:string;hostId?:string;seq:number;authoritativePersistence:boolean;staleLifecycle:boolean;sequenceGap:boolean};
type Request={type:'request';id:string;method:string;params:unknown[]};
type Hello={type:'hello';token:string;gatewayRevision?:string;clientId?:string;hostId?:string;seq?:number};
type Ack={type:'ack';seq:number};
type Ready={type:'ready';version:string;revision?:string;geminiPolicyRevision?:string;pid:number;running:string[];seq:number;hostId?:string;authoritativePersistence?:boolean};
type Response={type:'response';id:string;ok:boolean;result?:unknown;error?:string;errorKind?:SubmissionFailureKind};
const submissionFailureKinds:readonly string[]=['writer_occupied','not_started','uncertain','failed'];
type EventMessage={type:'event';seq:number;event:unknown;hostId?:string};
type ThreadCreated={type:'thread-created';requestId?:string;threadId:string};
type ServerMessage=Response|EventMessage|Ready|ThreadCreated;
type ClientMessage=Request|Hello|Ack;

// The gateway and desktop sidecars control multiple hosts, even when started
// from a scoped worker's shell. Keep independently supplied allowlists.
export function clearInheritedAgentHostScope(env:NodeJS.ProcessEnv=process.env){
  const scope=env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE;
  const agents=env.CODEX_MOBILE_CONTROL_AGENTS;
  if(scope&&(agents===baseHostScope(scope)||agents==='none'))delete env.CODEX_MOBILE_CONTROL_AGENTS;
  delete env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE;
}

export function agentHostInfoPath(scope=process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE||''){
  if(scope&&!/^[a-z][a-z0-9-]{0,40}$/.test(scope))throw Error('执行器分组无效');
  return path.join(appHome(),`agent-host${scope?'-'+scope:''}.json`);
}
export function readAgentHostInfo(scope?:string):AgentHostInfo|null{
  try{const value=JSON.parse(fs.readFileSync(agentHostInfoPath(scope),'utf8')) as AgentHostInfo;return typeof value.port==='number'&&typeof value.token==='string'&&typeof value.pid==='number'?value:null;}catch{return null;}
}
// Async twin for async paths (ensure/start/reconnect): identical validation,
// no event-loop blocking, and the descriptor — token included — never
// leaves this process. The sync form remains only for synchronous callers
// (constructors that must snapshot state before any await can run).
export async function readAgentHostInfoAsync(scope?:string):Promise<AgentHostInfo|null>{
  try{const value=JSON.parse(await fsp.readFile(agentHostInfoPath(scope),'utf8')) as AgentHostInfo;return typeof value.port==='number'&&typeof value.token==='string'&&typeof value.pid==='number'?value:null;}catch{return null;}
}
// Older delegation hosts have four slots and no capacity in their descriptor.
export function delegationPiLimit(host:AgentHostInfo|null){
  if(!host||!alive(host.pid))return piPoolMaxSessions('subagents');
  return host.piMaxSessions??4;
}
let cachedPackageVersion='';
function packageVersion(){return cachedPackageVersion;}
// Capture the installed code once at module load. Reusing a release number must
// not make a host that loaded the previous build appear current after deployment.
let runtimeRevision='';
let geminiPolicyRevision='';
type HostRevisionResult={revision:string;policyRevision:string;version:string};
const revisionReady=(async()=>{
  const roots=[fileURLToPath(new URL('../',import.meta.url)),fileURLToPath(new URL('../../scripts/',import.meta.url))];
  // Gateway entry and pure route registrars are never loaded by the hosts;
  // standalone script entries are hot-installed independently. Exact paths
  // only; adapters, policies, permissions and dynamic deps stay versioned.
  const extension=import.meta.url.endsWith('.ts')?'ts':'js';
  const exclude=[
    ...['cross-harness-mcp.mjs','claude-desktop-peer-mcp.mjs','public-entry.mjs','public-routes.mjs','public-services.mjs','tunnel-relay.mjs']
      .map(name=>path.join(roots[1],name)),
    ...['index','routes/crossHandoff','routes/crossHarnessTasks','routes/gatewaySettings','routes/geminiWebAdvisor',
      'routes/huddle','routes/modelDirectory','routes/network','routes/shell','routes/sidebar','routes/threadReading',
      'routes/usage','routes/workflowDagStudio','routes/workspace','harnesses/routes','channels/routes',
      'services/threadToolsRoutes']
      .map(name=>path.join(roots[0],`${name}.${extension}`)),
  ];
  const policy=[...['agentSessions','subagentPolicy','zcodeClient','harnessAcp','opencodePolicy','opencodeConfig',
      'piRpc','piRpcAdapter','piWorkspaceExtension']
      .map(name=>`./${name}.${extension}`),
    '../../scripts/opencode-mobile-policy.mjs',
    '../../scripts/opencode-mobile-policy-shared.mjs',
    '../../scripts/opencode-mobile-policy-v2/index.mjs',
  ].map(name=>({name,path:fileURLToPath(new URL(name,import.meta.url))}));
  const packagePath=fileURLToPath(new URL('../../package.json',import.meta.url));
  const result=await rustRead<HostRevisionResult>('runtime_revision',{roots,exclude,policy,package:packagePath});
  if(!result||!/^[a-f0-9]{64}$/.test(result.revision)||!/^[a-f0-9]{64}$/.test(result.policyRevision)||!result.version){
    throw Object.assign(new Error('执行器版本读取失败，请检查 cmc-read'),{statusCode:503});
  }
  runtimeRevision=result.revision;
  geminiPolicyRevision=result.policyRevision;
  cachedPackageVersion=result.version;
})();
// The host handshake awaits the original promise, even if startup failed
// before any client connected. Never publish an empty revision.
void revisionReady.catch(()=>{});
// A second upgrade can arrive while the first scoped host is still draining.
// One deterministic endpoint per build lets the gateway and desktop converge.
export function baseHostScope(scope:string){return scope.replace(/-rev-[a-f0-9]{16}$/,'');}
export async function currentHostScope(scope:string){
  await revisionReady;
  return baseHostScope(scope)+'-rev-'+runtimeRevision.slice(0,16);
}
export async function existingHostGenerations(){
  // Startup reattach stays local and async: it must not wait on a cold
  // reader process, the descriptors are tiny, and the pid liveness check
  // is local anyway. Only the synchronous descriptor reads are removed
  // from this path; the sync reader remains for synchronous callers.
  const names=await fsp.readdir(appHome()).catch(()=>[] as string[]);
  const scopes=names.flatMap(name=>{
    const scope=/^agent-host-([a-z][a-z0-9-]*-rev-[a-f0-9]{16})\.json$/.exec(name)?.[1];
    return scope?[scope]:[];
  });
  const infos=await Promise.all(scopes.map(scope=>readAgentHostInfoAsync(scope)));
  return scopes.filter((_,i)=>{const info=infos[i];return !!info&&info.pid>0&&alive(info.pid);});
}
function alive(pid:number){try{process.kill(pid,0);return true;}catch{return false;}}

// Only a refused connection proves the owner is gone. A busy listener
// must not cause another worker to start for the same scope.
function endpointAlive(info:AgentHostInfo){
  return new Promise<boolean>(resolve=>{
    const socket=net.createConnection({host:'127.0.0.1',port:info.port});
    const done=(value:boolean)=>{socket.destroy();resolve(value);};
    socket.once('connect',()=>done(true));
    socket.once('error',error=>done((error as NodeJS.ErrnoException).code!=='ECONNREFUSED'));
    socket.setTimeout(1000,()=>done(true));
  });
}

export class AgentHostServer{
  private readonly hostId=randomUUID();
  private seq=0;
  private pending:AgentHostEvent[]=[];
  private sockets=new Set<net.Socket>();
  private inFlight=0;
  private gatewayRevision?:string;
  get superseded(){return !!this.gatewayRevision&&this.gatewayRevision!==runtimeRevision;}
  get processing(){return this.inFlight>0;}
  private readonly acks=new Map<string,{seq:number;at:number;connected:boolean}>();
  private server?:net.Server;
  private readonly startedAt=new Date().toISOString();
  constructor(private readonly token:string,private readonly version:string,private readonly handle:(method:string,params:unknown[])=>Promise<unknown>,private readonly running:()=>string[],private readonly created:(requestId:string|undefined,threadId:string)=>void){}
  async listen(scope?:string){
    await revisionReady;
    this.server=net.createServer(socket=>this.accept(socket));
    await new Promise<void>((resolve,reject)=>{this.server!.once('error',reject);this.server!.listen(0,'127.0.0.1',()=>resolve());});
    const address=this.server.address();
    if(!address||typeof address==='string')throw Error('无法获取执行器端口');
    const info:AgentHostInfo={port:address.port,token:this.token,pid:process.pid,version:this.version,startedAt:this.startedAt,revision:runtimeRevision};
    if(baseHostScope(scope??process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE??'')==='subagents')info.piMaxSessions=piPoolMaxSessions('subagents');
    const file=agentHostInfoPath(scope);await fsp.mkdir(path.dirname(file),{recursive:true});
    await fsp.writeFile(file+'.tmp',JSON.stringify(info));
    await fsp.rename(file+'.tmp',file);
    return info;
  }
  private accept(socket:net.Socket){
    let authed=false;
    let clientKey:string|undefined;
    let buffer='';const decoder=new StringDecoder('utf8');
    const write=(message:ServerMessage)=>socket.write(JSON.stringify(message)+'\n');
    socket.on('data',chunk=>{
      buffer+=decoder.write(chunk);
      let start=0;
      try{
      while(true){
        const index=buffer.indexOf('\n',start);
        if(index<0)break;
        const line=buffer.slice(start,index);start=index+1;
        if(!line.trim())continue;
        let message:ClientMessage;
        try{message=JSON.parse(line) as ClientMessage;}catch{continue;}
        if(message.type==='hello'){
          if(!this.server?.listening){socket.destroy();return;}
          if(message.token!==this.token){socket.destroy();return;}
          authed=true;this.sockets.add(socket);
          // Only the gateway advertises its generation. A desktop reattach
          // must not change the reuse window for a live gateway's pool.
          if(message.gatewayRevision)this.gatewayRevision=message.gatewayRevision;
          const stableId=typeof message.clientId==='string'&&/^[a-z0-9-]{1,64}$/i.test(message.clientId)?message.clientId:undefined;
          clientKey=stableId??`ephemeral:${randomUUID()}`;
          // A reconnecting client replays only what it has not applied. A
          // client from a previous host (or a brand-new one) gets the whole
          // retained ring and deduplicates by seq on its side.
          const since=message.hostId===this.hostId&&typeof message.seq==='number'&&message.seq>=0?Math.floor(message.seq):0;
          this.acks.set(clientKey,{seq:since,at:Date.now(),connected:true});
          write({type:'ready',version:this.version,revision:runtimeRevision,geminiPolicyRevision,pid:process.pid,running:this.running(),seq:this.seq,hostId:this.hostId,authoritativePersistence:true});
          for(const entry of this.pending)if(entry.seq>since)write({type:'event',seq:entry.seq,event:entry.event,hostId:this.hostId});
          continue;
        }
        if(!authed)return void socket.destroy();
        if(message.type==='ack'){
          if(clientKey){const current=this.acks.get(clientKey);this.acks.set(clientKey,{seq:Math.max(current?.seq??0,message.seq),at:Date.now(),connected:true});this.prunePending();}
          continue;
        }
        if(message.type!=='request')continue;
        this.inFlight++;
        void this.handle(message.method,message.params).then(
          result=>write({type:'response',id:message.id,ok:true,result}),
          error=>write({type:'response',id:message.id,ok:false,error:String((error as Error)?.message||error),...(error instanceof SubmissionFailure?{errorKind:error.kind}:{})}),
        ).finally(()=>{this.inFlight--;});
      }
      }finally{buffer=buffer.slice(start);}
    });
    const drop=()=>{
      this.sockets.delete(socket);
      if(clientKey){
        // Stable client ids keep their watermark after a disconnect so a
        // second client cannot ack-prune events the first has not seen;
        // the watermark expires after ten minutes without a reconnect.
        if(clientKey.startsWith('ephemeral:'))this.acks.delete(clientKey);
        else{const current=this.acks.get(clientKey);this.acks.set(clientKey,{seq:current?.seq??0,at:Date.now(),connected:false});}
        this.prunePending();
      }
    };
    socket.on('close',drop);
    socket.on('error',drop);
  }
  private prunePending(){
    const now=Date.now();
    for(const [key,ack] of this.acks)if(!ack.connected&&now-ack.at>10*60*1000)this.acks.delete(key);
    if(this.acks.size>128){
      const stale=[...this.acks].filter(([,ack])=>!ack.connected).sort((a,b)=>a[1].at-b[1].at);
      for(const [key] of stale){if(this.acks.size<=128)break;this.acks.delete(key);}
    }
    if(!this.acks.size)return;
    const cutoff=Math.min(...[...this.acks.values()].map(ack=>ack.seq));
    if(cutoff>0&&this.pending.length){
      // pending is seq-ordered, so acked entries form a prefix. Only splice
      // once that prefix is worth removing (>=64, or over half the ring);
      // small acks merely scan a bounded prefix instead of copying the
      // whole array on every ack (the old O(N^2) filter under backlog).
      let count=0;
      while(count<this.pending.length&&this.pending[count].seq<=cutoff)count++;
      if(count>=64||count>this.pending.length/2)this.pending.splice(0,count);
    }
  }
  publish(event:unknown){
    const entry={seq:++this.seq,event};
    this.pending.push(entry);
    if(this.pending.length>4000)this.pending.splice(0,this.pending.length-4000);
    for(const socket of this.sockets)socket.write(JSON.stringify({type:'event',...entry,hostId:this.hostId})+'\n');
  }
  threadCreated(requestId:string|undefined,threadId:string){
    this.created(requestId,threadId);
    for(const socket of this.sockets)socket.write(JSON.stringify({type:'thread-created',requestId,threadId})+'\n');
  }
  get clients(){return this.sockets.size;}
  close(){
    for(const socket of this.sockets)socket.destroy();
    this.acks.clear();
    this.server?.close();
  }
}

export class AgentHostClient{
  private socket?:net.Socket;
  private lastEndpoint?:AgentHostInfo;
  private ready=false;
  private buffer='';
  private nextId=0;
  private readonly waiting=new Map<string,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>();
  private readonly events:(event:unknown,meta?:AgentHostEventMeta)=>void;
  private readonly running:(ids:string[])=>void;
  private readonly created:(requestId:string|undefined,threadId:string)=>void;
  private connecting?:Promise<void>;
  private readyWait?:{resolve:()=>void;reject:(error:Error)=>void};
  private lastAck=0;
  private sentAck=0;
  private ackTimer?:NodeJS.Timeout;
  private ackPendingCount=0;
  private appliedSeq=0;
  private readonly clientId=randomUUID();
  private readySeq=0;
  private readyRunning=new Set<string>();
  private hostId?:string;
  private readonly failedPersistence=new Map<number,{historyOnly:boolean;eventId?:string;createdAt?:string}>();
  private readonly activeTurns=new Map<string,{turnId?:string;seq:number}>();
  private readonly terminatedTurns=new Map<string,Set<string>>();
  private readonly resolvedApprovals=new Set<string>();
  private readonly pendingApprovals=new Set<string>();
  private idleTimer?:NodeJS.Timeout;
  private lastActivityAt=Date.now();
  authoritativePersistence=false;
  version='';
  private revision?:string;
  piMaxSessions?:number;
  private remoteGeminiPolicyRevision?:string;
  runningIds=new Set<string>();
  constructor(events:(event:unknown,meta?:AgentHostEventMeta)=>void,running:(ids:string[])=>void,created:(requestId:string|undefined,threadId:string)=>void,private readonly onDisconnect?:()=>void,private readonly scope='',private readonly onReady?:()=>void,private resume?:HostEventCursor|null|(()=>Promise<HostEventCursor|null>)){
    this.events=events;this.running=running;this.created=created;
    if(resume&&typeof resume!=='function'){this.hostId=resume.hostId;this.appliedSeq=this.lastAck=resume.seq;}
  }
  get connected(){return this.ready;}
  get outdated(){return this.version!==packageVersion()||this.revision!==runtimeRevision;}
  get outdatedGeminiPolicy(){return this.remoteGeminiPolicyRevision!==geminiPolicyRevision;}
  async connect(){await this.ensure();}
  async connectExisting(){await this.ensure(true);}
  // Background recovery may replay an existing owner but must not create
  // a new process under an obsolete generation just to obtain an empty list.
  async reconnectExisting(){
    await this.connectExisting();
    if(this.connected||!this.lastEndpoint)return;
    const previous=this.lastEndpoint;
    if(alive(previous.pid)&&await endpointAlive(previous))throw Error('执行器仍在线，等待重连');
    if(this.connected||this.connecting||this.lastEndpoint!==previous)return;
    this.runningIds.clear();
    this.running([]);
  }
  get canDetach(){
    return !this.connecting&&!this.waiting.size&&!this.runningIds.size&&!this.activeTurns.size
      &&!this.pendingApprovals.size&&!this.failedPersistence.size&&this.lastAck>=this.appliedSeq;
  }
  async restartIfIdle(){
    // A stale host can only retire once its clients detach. Never kill it:
    // another client may have a turn in preflight on the same host. The
    // codex host keeps its own generation rules and is excluded here.
    if(this.canDetach&&gatewayPolicy.host_replay_restart_idle(this.scope==='codex'?1:0,this.ready?1:0,this.connecting?1:0,this.outdated?1:0,this.waiting.size?1:0,this.runningIds.size?1:0))this.close();
  }
  // Detach after a quiet minute so the host's own idle timer can retire it;
  // the next request reattaches or restarts it through ensure(). close()
  // clears the socket first, so drop() stays silent and the caller's
  // reconnect-on-disconnect path never fires — no idle restart loop. Any
  // live turn, pending approval, in-flight request or ongoing connect
  // blocks the detach and re-arms instead. The codex host keeps its own
  // generation rules and is excluded, matching restartIfIdle.
  private noteActivity(){
    this.lastActivityAt=Date.now();
    this.armIdleTimer();
  }
  private armIdleTimer(){
    if(this.idleTimer||this.scope==='codex'||!this.socket||this.socket.destroyed)return;
    const delay=Math.max(0,60000-(Date.now()-this.lastActivityAt));
    this.idleTimer=setTimeout(()=>{
      this.idleTimer=undefined;
      if(!this.ready||!this.socket||this.socket.destroyed)return;
      if(Date.now()-this.lastActivityAt<60000){this.armIdleTimer();return;}
      if(!this.canDetach){
        this.noteActivity();return;
      }
      this.close();
    },delay);
    this.idleTimer.unref?.();
  }
  private clearIdleTimer(){if(this.idleTimer){clearTimeout(this.idleTimer);this.idleTimer=undefined;}}
  // A new turn must not start on an outdated generation. When this scoped
  // host is idle the client detaches so the host exits on its own idle
  // timer (never killed) and the next attempt starts the current build;
  // while the host still runs turns the caller retries later instead of
  // silently executing on the old build. Reads, steering and approvals of
  // in-flight turns are not fresh turns and keep their owning host.
  private async freshTurnHost(threadId?:string){
    // 0 = proceed, 1 = block on the live connection, 2 = detach and block
    // so the host exits idle and the next attempt starts the current build.
    const action=gatewayPolicy.host_replay_fresh_turn(this.ready?1:0,this.scope?1:0,this.scope==='codex'?1:0,this.outdated?1:0,threadId&&this.runningIds.has(threadId)?1:0,this.waiting.size?1:0,this.runningIds.size?1:0);
    if(!action)return;
    if(action===2&&this.canDetach)this.close();
    throw new SubmissionFailure('not_started','执行器正在更新或退出，请稍后重试');
  }
  private async ensure(existingOnly=false,firstMethod?:string,freshTurn?:string):Promise<void>{
    if(this.ready&&this.socket&&!this.socket.destroyed){
      if(freshTurn!==undefined)await this.freshTurnHost(freshTurn||undefined);
      return;
    }
    await revisionReady;
    if(this.connecting){
      await this.connecting;
      if(existingOnly)return;
      if(this.connected){
        if(freshTurn!==undefined)await this.freshTurnHost(freshTurn||undefined);
        return;
      }
      return this.ensure(false,firstMethod,freshTurn);
    }
    this.connecting=(async()=>{
      // Load once under the connection lock. Reconnects keep the live ACK.
      if(typeof this.resume==='function'){
        const cursor=await this.resume();
        this.resume=cursor;
        if(cursor){this.hostId=cursor.hostId;this.appliedSeq=this.lastAck=cursor.seq;}
      }
      let info=await readAgentHostInfoAsync(this.scope);
      if(info&&alive(info.pid)){
        try{await this.attach(info);return;}
        catch(error){
          // Windows can reuse a stopped host's PID for an unrelated process.
          // A refused endpoint has accepted no commands, so it is safe to start
          // a new owner; never kill the process occupying that recycled PID.
          if((error as NodeJS.ErrnoException).code!=='ECONNREFUSED')throw error;
          const fresh=await readAgentHostInfoAsync(this.scope);
          if(fresh&&(fresh.port!==info.port||fresh.token!==info.token)){
            await this.attach(fresh);return;
          }
        }
      }
      if(existingOnly)return;
      if(baseHostScope(this.scope)!==this.scope&&this.scope!==await currentHostScope(this.scope)){
        throw new SubmissionFailure('not_started','原执行器已退出，请刷新任务状态');
      }
      info=await this.start(firstMethod);
      await this.attach(info);
    })().finally(()=>{this.connecting=undefined;});
    await this.connecting;
    if(existingOnly)return;
    if(this.connected){
      if(freshTurn!==undefined)await this.freshTurnHost(freshTurn||undefined);
      return;
    }
    return this.ensure(false,firstMethod,freshTurn);
  }
  private async start(firstMethod?:string):Promise<AgentHostInfo>{
    // `codex` scope 必须只有一个执行者,启动锁语义单列(见 startCodex);
    // 其它 scope 同样只有一个执行者:并发首用合并到同一次启动,锁只由原
    // owner 回收(持有者存活时等待其发布的宿主信息,绝不删锁另起第二个)。
    if(this.scope==='codex')return this.startCodex();
    const file=agentHostInfoPath(this.scope);
    await fsp.mkdir(path.dirname(file),{recursive:true});
    const entry=file.replace(/\.json$/,'.lock');
    const lockToken=`${process.pid}:${randomUUID()}`;
    let ownsLock=false;
    const releaseLock=async()=>{
      if(!ownsLock)return;ownsLock=false;
      try{const current=await fsp.readFile(entry,'utf8');if(current.trim()===lockToken)await fsp.rm(entry,{force:true});}catch{}
    };
    const sleep=()=>new Promise(resolve=>setTimeout(resolve,200));
    try{
      const deadline=Date.now()+30000;
      while(!ownsLock){
        try{await fsp.writeFile(entry,lockToken,{flag:'wx'});ownsLock=true;break;}catch{
          let raw='';
          try{raw=await fsp.readFile(entry,'utf8');}catch{continue;}
          const holderPid=Number.parseInt(raw.split(':')[0]||'',10);
          const recycle=async()=>{
            let again='';
            try{again=await fsp.readFile(entry,'utf8');}catch{return;}
            if(again===raw)await fsp.rm(entry,{force:true}).catch(()=>{});
          };
          if(Number.isFinite(holderPid)&&alive(holderPid)){
            const fresh=await readAgentHostInfoAsync(this.scope);
            if(fresh&&alive(fresh.pid)&&await endpointAlive(fresh))return fresh;
            if(Date.now()>deadline)throw Error('执行器正在启动，请稍后重试');
            await sleep();
          }else if(Number.isFinite(holderPid))await recycle();
          else{
            const stat=await fsp.stat(entry).catch(()=>undefined);
            if(stat&&Date.now()-stat.mtimeMs>10000)await recycle();
            else{
              if(Date.now()>deadline)throw Error('执行器正在启动，请稍后重试');
              await sleep();
            }
          }
        }
      }
      const existing=await readAgentHostInfoAsync(this.scope);
      if(existing&&alive(existing.pid)&&await endpointAlive(existing))return existing;
      await fsp.rm(file,{force:true});
      const env={...process.env};
      // A direct primary prewarm can run in a worker shell before gateway startup.
      const agent=baseHostScope(this.scope);
      if(!agent||agent==='primary')clearInheritedAgentHostScope(env);
      const enabled=env.CODEX_MOBILE_CONTROL_AGENTS;
      const directory=path.dirname(fileURLToPath(import.meta.url)),args=[path.join(directory,'..',this.scope==='codex'?'codexHost.js':'agentHost.js')];
      if(this.scope==='zcode'&&(firstMethod==='models'||firstMethod==='pickerCatalog'||firstMethod==='backends'))args.push('--zcode-catalog');
      // Native clients such as Pi spawn their own console children. Give the
      // host a hidden console to inherit instead of only hiding the host itself.
      const command=process.platform==='win32'?path.join(directory,'hidden-console-launcher.exe'):process.execPath;
      const child=spawn(command,process.platform==='win32'?['--background',process.execPath,...args]:args,{detached:true,stdio:'ignore',windowsHide:true,env:{...env,...await hostTransportEnv(this.scope!=='codex'),CODEX_MOBILE_CONTROL_AGENT_HOST:'1',CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE:this.scope,
        ...(agent&&!['subagents','gemini','primary'].includes(agent)?{CODEX_MOBILE_CONTROL_AGENTS:!enabled||enabled.split(',').includes(agent)?agent:'none'}:{})}});
      // A missing launcher (dev layout) must not crash the whole gateway with an
      // unhandled 'error' event; the wait loop below reports the timeout and the
      // caller's reconnect path retries.
      child.once('error',()=>{});
      child.unref();
      const waitUntil=Date.now()+15000;
      while(Date.now()<waitUntil){
        const fresh=await readAgentHostInfoAsync(this.scope);
        if(fresh&&alive(fresh.pid))return fresh;
        await new Promise(resolve=>setTimeout(resolve,200));
      }
      throw Error('执行器启动超时，请重试');
    }finally{await releaseLock();}
  }
  private async startCodex():Promise<AgentHostInfo>{
    const file=agentHostInfoPath(this.scope);
    await fsp.mkdir(path.dirname(file),{recursive:true});
    const entry=file.replace(/\.json$/,'.lock');
    const lockToken=`${process.pid}:${randomUUID()}`;
    let ownsLock=false;
    const sleep=()=>new Promise(resolve=>setTimeout(resolve,200));
    // 锁只由原 owner 回收: 删除前核对内容仍是自己的 token。
    const releaseLock=async()=>{
      if(!ownsLock)return;ownsLock=false;
      try{const current=await fsp.readFile(entry,'utf8');if(current.trim()===lockToken)await fsp.rm(entry,{force:true});}catch{}
    };
    try{
      const deadline=Date.now()+30000;
      // 活着的 holder 持有启动锁时绝不删锁自启; holder 已死才按内容比对回收后靠 wx 重抢。
      while(!ownsLock){
        try{await fsp.writeFile(entry,lockToken,{flag:'wx'});ownsLock=true;break;}catch{
          let raw='';
          try{raw=await fsp.readFile(entry,'utf8');}catch{continue;}
          const holderPid=Number.parseInt(raw.split(':')[0]||'',10);
          const recycle=async()=>{
            let again='';
            try{again=await fsp.readFile(entry,'utf8');}catch{return;}
            if(again===raw)await fsp.rm(entry,{force:true}).catch(()=>{});
          };
          if(Number.isFinite(holderPid)){
            if(alive(holderPid)){
              if(Date.now()>deadline)throw Error('Codex 执行器正在启动，请稍后重试');
              await sleep();
            }else await recycle();
          }else{
            // 内容不可解析多半是写入中; 只有锁明显陈旧才回收。
            const stat=await fsp.stat(entry).catch(()=>undefined);
            if(stat&&Date.now()-stat.mtimeMs>10000)await recycle();
            else{
              if(Date.now()>deadline)throw Error('Codex 执行器正在启动，请稍后重试');
              await sleep();
            }
          }
        }
      }
      // 拿到独占锁后再探测: 兼容的运行实例直接复用; 端点仍活着但不兼容(更新/退出中)时等它退完, 不趁早起第二个。
      for(;;){
        const existing=await readAgentHostInfoAsync(this.scope);
        if(!existing||!alive(existing.pid))break;
        if(!await endpointAlive(existing))break;
        if(existing.version===packageVersion()&&existing.revision===runtimeRevision)return existing;
        if(Date.now()>deadline)throw Error('Codex 执行器正在更新或退出，请稍后重试');
        await sleep();
      }
      await fsp.rm(file,{force:true});
      const enabled=process.env.CODEX_MOBILE_CONTROL_AGENTS;
      const directory=path.dirname(fileURLToPath(import.meta.url)),args=[path.join(directory,'..','codexHost.js')];
      const command=process.platform==='win32'?path.join(directory,'hidden-console-launcher.exe'):process.execPath;
      const child=spawn(command,process.platform==='win32'?['--background',process.execPath,...args]:args,{detached:true,stdio:'ignore',windowsHide:true,env:{...process.env,...await hostTransportEnv(false),CODEX_MOBILE_CONTROL_AGENT_HOST:'1',CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE:this.scope,
        ...{CODEX_MOBILE_CONTROL_AGENTS:!enabled||enabled.split(',').includes(this.scope)?this.scope:'none'}}});
      child.once('error',()=>{});
      child.unref();
      const waitUntil=Date.now()+15000;
      while(Date.now()<waitUntil){
        const fresh=await readAgentHostInfoAsync(this.scope);
        if(fresh&&alive(fresh.pid))return fresh;
        await new Promise(resolve=>setTimeout(resolve,200));
      }
      throw Error('执行器启动超时，请重试');
    }finally{await releaseLock();}
  }
  private async attach(info:AgentHostInfo){
    await new Promise<void>((resolve,reject)=>{
      const socket=net.createConnection({host:'127.0.0.1',port:info.port});
      const timer=setTimeout(()=>{socket.destroy();reject(Error('执行器握手超时'));},8000);
      const fail=(error:Error)=>{clearTimeout(timer);socket.destroy();reject(error);};
      const ready=(error?:Error)=>{clearTimeout(timer);this.readyWait=undefined;if(error){socket.destroy();reject(error);}else{this.ready=true;resolve();}};
      this.readyWait={resolve:()=>{
        this.lastEndpoint=info;
        if(baseHostScope(this.scope)==='subagents')this.piMaxSessions=delegationPiLimit(info);
        ready();
      },reject:error=>ready(error)};
      socket.once('error',fail);
      socket.once('connect',()=>{
        socket.off('error',fail);
        socket.setNoDelay(true);
        this.socket=socket;this.buffer='';
        this.listen(socket);
        socket.write(JSON.stringify({type:'hello',token:info.token,clientId:this.clientId,hostId:this.hostId,gatewayRevision:this.resume!==undefined&&this.scope!=='codex'?runtimeRevision:undefined,seq:this.resume===undefined?this.appliedSeq:this.lastAck})+'\n');
      });
    });
  }
  private listen(socket:net.Socket){
    const decoder=new StringDecoder('utf8');
    socket.on('data',chunk=>{
      this.noteActivity();
      this.buffer+=decoder.write(chunk);
      let start=0;
      try{
      while(true){
        const index=this.buffer.indexOf('\n',start);
        if(index<0)break;
        const line=this.buffer.slice(start,index);start=index+1;
        if(!line.trim())continue;
        let message:ServerMessage;
        try{message=JSON.parse(line) as ServerMessage;}catch{continue;}
        if(message.type==='ready'){
          const newHost=gatewayPolicy.host_replay_ready_generation(message.hostId?1:0,message.hostId&&this.hostId&&message.hostId===this.hostId?1:0,message.seq,this.appliedSeq);
          if(newHost){this.hostId=message.hostId;this.appliedSeq=0;this.lastAck=0;this.sentAck=0;this.ackPendingCount=0;this.clearAckTimer();this.activeTurns.clear();this.terminatedTurns.clear();this.resolvedApprovals.clear();this.pendingApprovals.clear();this.failedPersistence.clear();}
          else if(message.hostId)this.hostId=message.hostId;
          this.authoritativePersistence=message.authoritativePersistence===true;
          this.readySeq=message.seq;
          this.readyRunning=new Set(message.running);
          for(const id of [...this.activeTurns.keys()])if(!this.readyRunning.has(id))this.activeTurns.delete(id);
          this.version=message.version;this.revision=message.revision;this.remoteGeminiPolicyRevision=message.geminiPolicyRevision;this.runningIds=new Set(message.running);this.running(message.running);
          this.flushAck();
          this.readyWait?.resolve();
          try{this.onReady?.();}catch{}
          continue;
        }
        if(message.type==='event'){
          // Replay gate: 0 apply, 1 apply with sequence gap, 2 drop a
          // foreign host's event, 3 drop an already-applied duplicate,
          // 4 drop a duplicate that is already acked (confirm it again).
          const gate=gatewayPolicy.host_replay_event(message.hostId?1:0,this.hostId?1:0,message.hostId&&this.hostId&&message.hostId===this.hostId?1:0,message.seq,this.appliedSeq,this.lastAck);
          if(gate===2)continue;
          if(gate>=3){
            if(gate===4){this.failedPersistence.delete(message.seq);this.noteAck(message.seq);continue;}
            const replayHost=message.hostId??this.hostId;
            const failed=this.failedPersistence.get(message.seq);
            if(!failed||!replayHost)continue;
            // Reconnect only repairs persistence for an explicitly failed
            // sequence. Keep the UI/execution side effects from running again.
            this.failedPersistence.delete(message.seq);
            const callbacks=this.persistenceCallbacks(replayHost,message.seq,failed.historyOnly);
            const eventIdentity=failed.eventId!==undefined||failed.createdAt!==undefined?{
              ...(failed.eventId!==undefined?{eventId:failed.eventId}:{}),
              ...(failed.createdAt!==undefined?{createdAt:failed.createdAt}:{}),
            }:undefined;
            this.events(message.event,{scope:this.scope,hostId:replayHost,seq:message.seq,authoritativePersistence:this.authoritativePersistence,staleLifecycle:false,sequenceGap:false,historyOnly:failed.historyOnly,persistOnly:true,...(eventIdentity?{eventIdentity}:{}),...callbacks});
            continue;
          }
          const sequenceGap=gate===1;
          this.appliedSeq=message.seq;
          const event=message.event as {type?:string;threadId?:string;turnId?:string;approvalId?:string};
          let staleLifecycle=false,historyOnly=false;
          if(event.type==='approval.requested'&&typeof event.approvalId==='string'&&event.approvalId&&!this.resolvedApprovals.has(event.approvalId))this.pendingApprovals.add(event.approvalId);
          if(event.type==='approval.resolved'&&typeof event.approvalId==='string'&&event.approvalId){
            this.pendingApprovals.delete(event.approvalId);
            // Same capped-set decision as the gateway's settled approvals:
            // 0 duplicate, 1 record, 2 record and evict the oldest (cap 512).
            const approvalAction=gatewayPolicy.host_approval_resolved(this.resolvedApprovals.has(event.approvalId)?1:0,0,this.resolvedApprovals.size);
            if(approvalAction===0)staleLifecycle=true;
            else{
              this.resolvedApprovals.add(event.approvalId);
              if(approvalAction===2)this.resolvedApprovals.delete(this.resolvedApprovals.values().next().value!);
            }
          }
          if(event.threadId){
            if(event.type==='turn.completed'){
              const active=this.activeTurns.get(event.threadId);
              const alreadyTerminated=event.turnId?this.terminatedTurns.get(event.threadId)?.has(event.turnId):false;
              // Bitmask: 1 stale, 2 record terminated (even when stale),
              // 4 clear live ownership, 8 evict oldest terminated (cap 32).
              const action=gatewayPolicy.host_replay_turn_completed(staleLifecycle?1:0,alreadyTerminated?1:0,active?.turnId?1:0,active?.turnId&&event.turnId?(active.turnId===event.turnId?1:2):0,event.turnId?1:0,this.terminatedTurns.get(event.threadId)?.size??0);
              if(action&1)staleLifecycle=true;
              if(action&2){
                let turns=this.terminatedTurns.get(event.threadId);
                if(!turns){turns=new Set();this.terminatedTurns.set(event.threadId,turns);}
                turns.add(event.turnId!);
                if(action&8)turns.delete(turns.values().next().value!);
              }
              if(action&4){
                this.activeTurns.delete(event.threadId);
                this.runningIds.delete(event.threadId);
              }
            }else if(event.type==='turn.started'){
              const terminated=event.turnId?this.terminatedTurns.get(event.threadId)?.has(event.turnId):false;
              const inactiveReplay=message.seq<=this.readySeq&&!this.readyRunning.has(event.threadId);
              // A whole turn can start and finish during a gateway outage.
              // Its start belongs in the transcript, never in live ownership.
              // Bitmask: 1 stale, 2 history-only, 4 activate live ownership.
              const action=gatewayPolicy.host_replay_turn_started(staleLifecycle?1:0,terminated?1:0,inactiveReplay?1:0,this.resume!==undefined?1:0);
              if(action&1)staleLifecycle=true;
              historyOnly=(action&2)!==0;
              if(action&4){
                this.activeTurns.set(event.threadId,{turnId:event.turnId,seq:message.seq});
                this.runningIds.add(event.threadId);
              }
            }
          }
          const hostId=message.hostId??this.hostId,seq=message.seq;
          // Only the gateway writes the transcript. Its ACK must follow the
          // transaction, or a process exit can prune an uncommitted tail.
          const callbacks=this.persistenceCallbacks(hostId,seq,historyOnly);
          this.events(message.event,{scope:this.scope,hostId,seq,authoritativePersistence:this.authoritativePersistence,staleLifecycle,sequenceGap,historyOnly,...callbacks});
          if(!callbacks.acknowledge)this.noteAck(seq);
          continue;
        }
        if(message.type==='thread-created'){this.created(message.requestId,message.threadId);continue;}
        const waiter=this.waiting.get(message.id);
        if(!waiter)continue;
        this.waiting.delete(message.id);
        if(message.ok)waiter.resolve(message.result);
        else if(message.errorKind&&submissionFailureKinds.includes(message.errorKind))waiter.reject(new SubmissionFailure(message.errorKind,message.error||'执行器请求失败'));
        else waiter.reject(Error(message.error||'执行器请求失败'));
      }
      }finally{this.buffer=this.buffer.slice(start);}
    });
    const drop=()=>{
      if(this.socket!==socket)return;
      this.clearIdleTimer();
      this.clearAckTimer();
      this.ready=false;this.socket=undefined;
      this.readyWait?.reject(Error('执行器连接已断开'));this.readyWait=undefined;
      for(const waiter of this.waiting.values())waiter.reject(Error('执行器连接已断开'));
      this.waiting.clear();this.onDisconnect?.();
    };
    socket.on('close',drop);socket.on('error',drop);
  }
  private ack(seq:number){if(this.socket?.writable)this.socket.write(JSON.stringify({type:'ack',seq})+'\n');}
  // Coalesce acks: events only advance lastAck; one ack for the latest seq
  // goes out after 32 pending events or a 50ms timer, whichever comes
  // first (and on ready/close via flushAck). appliedSeq still advances
  // per event, and hello replays from appliedSeq, so a delayed ack never
  // loses the watermark across a reconnect.
  private persistenceCallbacks(hostId:string|undefined,seq:number,historyOnly:boolean):{acknowledge?:()=>void;failed?:(error:unknown,eventIdentity?:AgentHostEventIdentity)=>void}{
    if(this.resume===undefined||!hostId)return {};
    return {
      acknowledge:()=>{
        if(this.hostId!==hostId)return;
        this.failedPersistence.delete(seq);
        this.noteAck(seq);
      },
      failed:(error,eventIdentity)=>{
        if(this.hostId!==hostId)return;
        if(error&&typeof error==='object'&&(error as {code?:unknown}).code==='EVENT_WRITE_UNCERTAIN')return;
        const previous=this.failedPersistence.get(seq);
        const eventId=eventIdentity?.eventId??previous?.eventId;
        const createdAt=eventIdentity?.createdAt??previous?.createdAt;
        this.failedPersistence.set(seq,{historyOnly,...(eventId!==undefined?{eventId}:{}),...(createdAt!==undefined?{createdAt}:{})});
      },
    };
  }
  private noteAck(seq:number){
    if(seq>this.lastAck)this.lastAck=seq;
    this.ackPendingCount++;
    if(this.ackPendingCount>=32){this.flushAck();return;}
    if(!this.ackTimer){
      this.ackTimer=setTimeout(()=>{this.ackTimer=undefined;this.flushAck();},50);
      this.ackTimer.unref?.();
    }
  }
  private flushAck(){
    if(this.ackTimer){clearTimeout(this.ackTimer);this.ackTimer=undefined;}
    this.ackPendingCount=0;
    if(this.lastAck<=this.sentAck||!this.socket?.writable)return;
    this.sentAck=this.lastAck;
    this.ack(this.lastAck);
  }
  private clearAckTimer(){if(this.ackTimer){clearTimeout(this.ackTimer);this.ackTimer=undefined;}}
  async request(method:string,params:unknown[]=[]):Promise<unknown>{
    const command=method==='handle'&&params[0]&&typeof params[0]==='object'?(params[0] as {type?:unknown;threadId?:unknown}):undefined;
    const freshTurn=command&&['thread.start','turn.start','huddle.wake'].includes(String(command.type))
      ?(typeof command.threadId==='string'?command.threadId:'')
      :undefined;
    await this.ensure(false,method,freshTurn);
    const socket=this.socket;
    if(!socket)throw Error('执行器未连接');
    const id=String(++this.nextId);
    this.noteActivity();
    return new Promise<unknown>((resolve,reject)=>{
      if(method==='models'||method==='pickerCatalog'){
        const timer=setTimeout(()=>{
          if(this.waiting.delete(id)){
            console.warn('[model directory]',{source:method,status:'timeout',ms:90000});
            reject(Error('Model catalog RPC timed out'));
          }
        },90000);
        timer.unref();
        this.waiting.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
      }else this.waiting.set(id,{resolve,reject});
      socket.write(JSON.stringify({type:'request',id,method,params})+'\n');
    });
  }
  close(){
    this.clearIdleTimer();
    this.flushAck();
    this.clearAckTimer();
    this.ready=false;const socket=this.socket;this.socket=undefined;socket?.destroy();
    this.readyWait?.reject(Error('执行器连接已关闭'));this.readyWait=undefined;
    for(const waiter of this.waiting.values())waiter.reject(Error('执行器连接已关闭'));
    this.waiting.clear();
  }
}
export function randomHostToken(){return randomUUID()+randomUUID();}
