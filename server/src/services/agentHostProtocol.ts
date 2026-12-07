import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {StringDecoder} from 'node:string_decoder';
import {createHash} from 'node:crypto';
import {appHome} from './paths.js';
import {SubmissionFailure,SubmissionFailureKind} from './submissionErrors.js';

export type AgentHostInfo={port:number;token:string;pid:number;version:string;startedAt:string;revision?:string};
export type AgentHostEvent={seq:number;event:unknown};
export type AgentHostEventMeta={scope:string;hostId?:string;seq:number;authoritativePersistence:boolean;staleLifecycle:boolean;sequenceGap:boolean};
type Request={type:'request';id:string;method:string;params:unknown[]};
type Hello={type:'hello';token:string};
type Ack={type:'ack';seq:number};
type Ready={type:'ready';version:string;revision?:string;pid:number;running:string[];seq:number;hostId?:string;authoritativePersistence?:boolean};
type Response={type:'response';id:string;ok:boolean;result?:unknown;error?:string;errorKind?:SubmissionFailureKind};
const submissionFailureKinds:readonly string[]=['writer_occupied','not_started','uncertain','failed'];
type EventMessage={type:'event';seq:number;event:unknown;hostId?:string};
type ThreadCreated={type:'thread-created';requestId?:string;threadId:string};
type ServerMessage=Response|EventMessage|Ready|ThreadCreated;
type ClientMessage=Request|Hello|Ack;

export function agentHostInfoPath(scope=process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE||''){
  if(scope&&!/^[a-z][a-z0-9-]{0,40}$/.test(scope))throw Error('执行器分组无效');
  return path.join(appHome(),`agent-host${scope?'-'+scope:''}.json`);
}
export function readAgentHostInfo(scope?:string):AgentHostInfo|null{
  try{const value=JSON.parse(fs.readFileSync(agentHostInfoPath(scope),'utf8')) as AgentHostInfo;return typeof value.port==='number'&&typeof value.token==='string'&&typeof value.pid==='number'?value:null;}catch{return null;}
}
function packageVersion(){
  try{return String((JSON.parse(fs.readFileSync(new URL('../../package.json',import.meta.url),'utf8')) as {version?:string}).version||'');}catch{return '';}
}
// Capture the installed code once at module load. Reusing a release number must
// not make a host that loaded the previous build appear current after deployment.
const runtimeRevision=(()=>{
  const hash=createHash('sha256');
  const scan=(directory:string,root=directory)=>{
    for(const entry of fs.readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      const file=path.join(directory,entry.name);
      if(entry.isDirectory()){if(entry.name!=='node_modules')scan(file,root);}
      else if(/\.(?:[cm]?[jt]s|py)$/.test(entry.name)&&!entry.name.includes('.test.')){hash.update(path.relative(root,file));hash.update('\0');hash.update(fs.readFileSync(file));hash.update('\0');}
    }
  };
  scan(fileURLToPath(new URL('../',import.meta.url)));
  scan(fileURLToPath(new URL('../../scripts/',import.meta.url)));
  return hash.digest('hex');
})();
function alive(pid:number){try{process.kill(pid,0);return true;}catch{return false;}}

export class AgentHostServer{
  private readonly hostId=randomUUID();
  private seq=0;
  private pending:AgentHostEvent[]=[];
  private sockets=new Set<net.Socket>();
  private server?:net.Server;
  private readonly startedAt=new Date().toISOString();
  constructor(private readonly token:string,private readonly version:string,private readonly handle:(method:string,params:unknown[])=>Promise<unknown>,private readonly running:()=>string[],private readonly created:(requestId:string|undefined,threadId:string)=>void){}
  async listen(scope?:string){
    this.server=net.createServer(socket=>this.accept(socket));
    await new Promise<void>((resolve,reject)=>{this.server!.once('error',reject);this.server!.listen(0,'127.0.0.1',()=>resolve());});
    const address=this.server.address();
    if(!address||typeof address==='string')throw Error('无法获取执行器端口');
    const info:AgentHostInfo={port:address.port,token:this.token,pid:process.pid,version:this.version,startedAt:this.startedAt,revision:runtimeRevision};
    const file=agentHostInfoPath(scope);await fsp.mkdir(path.dirname(file),{recursive:true});
    await fsp.writeFile(file+'.tmp',JSON.stringify(info));
    await fsp.rename(file+'.tmp',file);
    return info;
  }
  private accept(socket:net.Socket){
    let authed=false;
    let buffer='';const decoder=new StringDecoder('utf8');
    const write=(message:ServerMessage)=>socket.write(JSON.stringify(message)+'\n');
    socket.on('data',chunk=>{
      buffer+=decoder.write(chunk);
      for(let index=buffer.indexOf('\n');index>=0;index=buffer.indexOf('\n')){
        const line=buffer.slice(0,index);buffer=buffer.slice(index+1);
        if(!line.trim())continue;
        let message:ClientMessage;
        try{message=JSON.parse(line) as ClientMessage;}catch{continue;}
        if(message.type==='hello'){
          if(message.token!==this.token){socket.destroy();return;}
          authed=true;this.sockets.add(socket);
          write({type:'ready',version:this.version,revision:runtimeRevision,pid:process.pid,running:this.running(),seq:this.seq,hostId:this.hostId,authoritativePersistence:true});
          for(const entry of this.pending)write({type:'event',seq:entry.seq,event:entry.event,hostId:this.hostId});
          continue;
        }
        if(!authed)return void socket.destroy();
        if(message.type==='ack'){
          this.pending=this.pending.filter(entry=>entry.seq>message.seq);
          continue;
        }
        if(message.type!=='request')continue;
        void this.handle(message.method,message.params).then(
          result=>write({type:'response',id:message.id,ok:true,result}),
          error=>write({type:'response',id:message.id,ok:false,error:String((error as Error)?.message||error),...(error instanceof SubmissionFailure?{errorKind:error.kind}:{})}),
        );
      }
    });
    socket.on('close',()=>this.sockets.delete(socket));
    socket.on('error',()=>this.sockets.delete(socket));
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
    this.server?.close();
  }
}

export class AgentHostClient{
  private socket?:net.Socket;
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
  private appliedSeq=0;
  private readySeq=0;
  private readyRunning=new Set<string>();
  private hostId?:string;
  private readonly activeTurns=new Map<string,{turnId?:string;seq:number}>();
  private readonly terminatedTurns=new Map<string,Set<string>>();
  private readonly resolvedApprovals=new Set<string>();
  authoritativePersistence=false;
  version='';
  private revision?:string;
  runningIds=new Set<string>();
  constructor(events:(event:unknown,meta?:AgentHostEventMeta)=>void,running:(ids:string[])=>void,created:(requestId:string|undefined,threadId:string)=>void,private readonly onDisconnect?:()=>void,private readonly scope=''){this.events=events;this.running=running;this.created=created;}
  get connected(){return this.ready;}
  get outdated(){return this.version!==packageVersion()||this.revision!==runtimeRevision;}
  async connect(){await this.ensure();}
  async connectExisting(){await this.ensure(true);}
  async restartIfIdle(){
    // Let the host exit on its own idle timer. A new turn may be in preflight
    // before it appears in runningIds, so a client must never kill it here.
  }
  private async ensure(existingOnly=false):Promise<void>{
    if(this.ready&&this.socket&&!this.socket.destroyed)return;
    if(this.connecting){
      await this.connecting;
      if(existingOnly||this.connected)return;
      return this.ensure();
    }
    this.connecting=(async()=>{
      let info=readAgentHostInfo(this.scope);
      if(info&&alive(info.pid)){
        try{await this.attach(info);return;}
        catch(error){
          // Windows can reuse a stopped host's PID for an unrelated process.
          // A refused endpoint has accepted no commands, so it is safe to start
          // a new owner; never kill the process occupying that recycled PID.
          if((error as NodeJS.ErrnoException).code!=='ECONNREFUSED')throw error;
          const fresh=readAgentHostInfo(this.scope);
          if(fresh&&(fresh.port!==info.port||fresh.token!==info.token)){
            await this.attach(fresh);return;
          }
        }
      }
      if(existingOnly)return;
      info=await this.start();
      await this.attach(info);
    })().catch(error=>{throw error;}).finally(()=>{this.connecting=undefined;});
    return this.connecting;
  }
  private async start():Promise<AgentHostInfo>{
    const file=agentHostInfoPath(this.scope);
    await fsp.mkdir(path.dirname(file),{recursive:true});
    const entry=file.replace(/\.json$/,'.lock');
    try{await fsp.writeFile(entry,String(process.pid),{flag:'wx'});}catch{
      const waitUntil=Date.now()+8000;
      while(Date.now()<waitUntil){
        const fresh=readAgentHostInfo(this.scope);
        if(fresh&&alive(fresh.pid))return fresh;
        await new Promise(resolve=>setTimeout(resolve,200));
      }
      await fsp.rm(entry,{force:true}).catch(()=>{});
      await fsp.writeFile(entry,String(process.pid),{flag:'wx'}).catch(()=>{});
    }
    try{
      await fsp.rm(file,{force:true});
      const enabled=process.env.CODEX_MOBILE_CONTROL_AGENTS;
      const directory=path.dirname(fileURLToPath(import.meta.url)),args=[path.join(directory,'..','agentHost.js')];
      // Native clients such as Pi spawn their own console children. Give the
      // host a hidden console to inherit instead of only hiding the host itself.
      const command=process.platform==='win32'?path.join(directory,'hidden-console-launcher.exe'):process.execPath;
      const child=spawn(command,process.platform==='win32'?['--background',process.execPath,...args]:args,{detached:true,stdio:'ignore',windowsHide:true,env:{...process.env,CODEX_MOBILE_CONTROL_AGENT_HOST:'1',CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE:this.scope,
        ...(this.scope&&this.scope!=='subagents'?{CODEX_MOBILE_CONTROL_AGENTS:!enabled||enabled.split(',').includes(this.scope)?this.scope:'none'}:{})}});
      // A missing launcher (dev layout) must not crash the whole gateway with an
      // unhandled 'error' event; the wait loop below reports the timeout and the
      // caller's reconnect path retries.
      child.once('error',()=>{});
      child.unref();
      const waitUntil=Date.now()+15000;
      while(Date.now()<waitUntil){
        const fresh=readAgentHostInfo(this.scope);
        if(fresh&&alive(fresh.pid))return fresh;
        await new Promise(resolve=>setTimeout(resolve,200));
      }
      throw Error('执行器启动超时，请重试');
    }finally{await fsp.rm(entry,{force:true}).catch(()=>{});}
  }
  private async attach(info:AgentHostInfo){
    await new Promise<void>((resolve,reject)=>{
      const socket=net.createConnection({host:'127.0.0.1',port:info.port});
      const timer=setTimeout(()=>{socket.destroy();reject(Error('执行器握手超时'));},8000);
      const fail=(error:Error)=>{clearTimeout(timer);socket.destroy();reject(error);};
      const ready=(error?:Error)=>{clearTimeout(timer);this.readyWait=undefined;if(error){socket.destroy();reject(error);}else{this.ready=true;resolve();}};
      this.readyWait={resolve:()=>ready(),reject:error=>ready(error)};
      socket.once('error',fail);
      socket.once('connect',()=>{
        socket.off('error',fail);
        socket.setNoDelay(true);
        this.socket=socket;this.buffer='';
        this.listen(socket);
        socket.write(JSON.stringify({type:'hello',token:info.token})+'\n');
      });
    });
  }
  private listen(socket:net.Socket){
    const decoder=new StringDecoder('utf8');
    socket.on('data',chunk=>{
      this.buffer+=decoder.write(chunk);
      for(let index=this.buffer.indexOf('\n');index>=0;index=this.buffer.indexOf('\n')){
        const line=this.buffer.slice(0,index);this.buffer=this.buffer.slice(index+1);
        if(!line.trim())continue;
        let message:ServerMessage;
        try{message=JSON.parse(line) as ServerMessage;}catch{continue;}
        if(message.type==='ready'){
          const newHost=(message.hostId&&message.hostId!==this.hostId)||(!message.hostId&&message.seq<this.appliedSeq);
          if(newHost){this.hostId=message.hostId;this.appliedSeq=0;this.lastAck=0;this.activeTurns.clear();this.terminatedTurns.clear();this.resolvedApprovals.clear();}
          else if(message.hostId)this.hostId=message.hostId;
          this.authoritativePersistence=message.authoritativePersistence===true;
          this.readySeq=message.seq;
          this.readyRunning=new Set(message.running);
          for(const id of [...this.activeTurns.keys()])if(!this.readyRunning.has(id))this.activeTurns.delete(id);
          this.version=message.version;this.revision=message.revision;this.runningIds=new Set(message.running);this.running(message.running);
          if(this.lastAck)this.ack(this.lastAck);
          this.readyWait?.resolve();
          continue;
        }
        if(message.type==='event'){
          if(message.hostId&&this.hostId&&message.hostId!==this.hostId)continue;
          if(message.seq<=this.appliedSeq){this.ack(message.seq);continue;}
          const sequenceGap=this.appliedSeq>0&&message.seq>this.appliedSeq+1;
          this.appliedSeq=message.seq;
          const event=message.event as {type?:string;threadId?:string;turnId?:string;approvalId?:string};
          let staleLifecycle=false;
          if(event.type==='approval.resolved'&&typeof event.approvalId==='string'&&event.approvalId){
            if(this.resolvedApprovals.has(event.approvalId))staleLifecycle=true;
            else{
              this.resolvedApprovals.add(event.approvalId);
              if(this.resolvedApprovals.size>512)this.resolvedApprovals.delete(this.resolvedApprovals.values().next().value!);
            }
          }
          if(event.threadId){
            if(event.type==='turn.completed'){
              const active=this.activeTurns.get(event.threadId);
              const alreadyTerminated=event.turnId?this.terminatedTurns.get(event.threadId)?.has(event.turnId):false;
              if(alreadyTerminated||(active?.turnId&&event.turnId&&active.turnId!==event.turnId)||(active?.turnId&&!event.turnId)){
                staleLifecycle=true;
              }
              if(event.turnId){
                let turns=this.terminatedTurns.get(event.threadId);
                if(!turns){turns=new Set();this.terminatedTurns.set(event.threadId,turns);}
                turns.add(event.turnId);
                if(turns.size>32)turns.delete(turns.values().next().value!);
              }
              if(!staleLifecycle){
                this.activeTurns.delete(event.threadId);
                this.runningIds.delete(event.threadId);
              }
            }else if(event.type==='turn.started'){
              const terminated=event.turnId?this.terminatedTurns.get(event.threadId)?.has(event.turnId):false;
              const inactiveReplay=message.seq<=this.readySeq&&!this.readyRunning.has(event.threadId);
              if(terminated||inactiveReplay)staleLifecycle=true;
              else{
                this.activeTurns.set(event.threadId,{turnId:event.turnId,seq:message.seq});
                this.runningIds.add(event.threadId);
              }
            }
          }
          this.events(message.event,{scope:this.scope,hostId:message.hostId??this.hostId,seq:message.seq,authoritativePersistence:this.authoritativePersistence,staleLifecycle,sequenceGap});
          this.lastAck=Math.max(this.lastAck,message.seq);
          this.ack(message.seq);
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
    });
    const drop=()=>{
      if(this.socket!==socket)return;
      this.ready=false;this.socket=undefined;
      this.readyWait?.reject(Error('执行器连接已断开'));this.readyWait=undefined;
      for(const waiter of this.waiting.values())waiter.reject(Error('执行器连接已断开'));
      this.waiting.clear();this.onDisconnect?.();
    };
    socket.on('close',drop);socket.on('error',drop);
  }
  private ack(seq:number){if(this.socket?.writable)this.socket.write(JSON.stringify({type:'ack',seq})+'\n');}
  async request(method:string,params:unknown[]=[]):Promise<unknown>{
    await this.ensure();
    const socket=this.socket;
    if(!socket)throw Error('执行器未连接');
    const id=String(++this.nextId);
    return new Promise<unknown>((resolve,reject)=>{
      this.waiting.set(id,{resolve,reject});
      socket.write(JSON.stringify({type:'request',id,method,params})+'\n');
    });
  }
  close(){
    this.ready=false;const socket=this.socket;this.socket=undefined;socket?.destroy();
    this.readyWait?.reject(Error('执行器连接已关闭'));this.readyWait=undefined;
    for(const waiter of this.waiting.values())waiter.reject(Error('执行器连接已关闭'));
    this.waiting.clear();
  }
}
export function randomHostToken(){return randomUUID()+randomUUID();}
