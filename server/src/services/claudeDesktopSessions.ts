import {promises as fs,readdirSync,readFileSync,statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {watch} from 'chokidar';
import {rustRead} from './rustRead.js';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import type {StateStore} from './stateStore.js';
import type {EventHub} from './eventHub.js';

type DesktopSession={sessionId:string;cliSessionId:string;file:string;revision:string;thread:ThreadRecord;model?:string;modelLabel?:string;effort?:string};
const home=()=>process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),'.claude');
const desktopRoots=()=>['Claude','Claude-3p'].map(name=>path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),name,'claude-code-sessions'));
const iso=(value:number)=>new Date(Number.isFinite(value)&&value>0?value:0).toISOString();
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
type RustPeer={sessionId:string;pid:number;procStart?:unknown;status?:unknown;entrypoint?:unknown};
type RustDesktopRow={
  id:string;sessionId:string;cliSessionId:string;file:string;
  metaMtimeMs:number;jsonlMtimeMs:number;jsonlSize:number;
  createdMs:number;updatedMs:number;title:string;cwd:string;
  model:string|null;modelLabel:string|null;effort:unknown;
};
type RustClaudeDesktopIndex=
  |{unchanged:true}
  |{unchanged?:false;peers:RustPeer[];rows:RustDesktopRow[];stamp?:string|null};
export type ClaudeDesktopEventSelection={eventIds?:string[];recentSearch?:boolean;count?:number;turns?:number;outputSourceEventId?:string};
function eventSelectionInput(selection?:ClaudeDesktopEventSelection){
  const input:Record<string,unknown>={};
  if(selection?.eventIds!==undefined)input.eventIds=selection.eventIds;
  if(selection?.recentSearch)input.recentSearch=true;
  if(typeof selection?.count==='number'&&Number.isInteger(selection.count)&&selection.count>0)input.count=selection.count;
  if(typeof selection?.turns==='number'&&Number.isInteger(selection.turns)&&selection.turns>0)input.turns=selection.turns;
  if(typeof selection?.outputSourceEventId==='string')input.outputSourceEventId=selection.outputSourceEventId;
  return input;
}
async function readDesktopEvents(file:string,threadId:string,status:string,selection?:ClaudeDesktopEventSelection):Promise<GatewayEvent[]>{
  const events=await rustRead<GatewayEvent[]>('claude_desktop_events',{
    file,threadId,status,maxBytes:8*1024*1024,
    ...eventSelectionInput(selection),
  });
  if(!Array.isArray(events))throw new Error('Claude Desktop 历史读取服务不可用');
  return events;
}

export class ClaudeDesktopSessions{
  private cache:DesktopSession[]=[];
  private at=0;
  private pending?:Promise<DesktopSession[]>;
  private indexStamp?:string;
  private lastPeers:RustPeer[]=[];
  private lastRows:RustDesktopRow[]=[];
  private printProcesses=new Map<string,{value:boolean;verified:boolean;checkedAt:number}>();
  private livePeers=new Set<string>();
  private peerBySession=new Map<string,RustPeer>();
  private desktopMetaCache=new Map<string,{mtimeMs:number;value:Record<string,unknown>}>
  private async isPrintProcess(pid:number,started:unknown):Promise<boolean>{
    const startedKey=String(started??''),key=`${pid}:${startedKey}`,cached=this.printProcesses.get(key);
    // A live process's command line cannot change, so a verdict keyed by pid
    // plus start time holds in both directions until the scan stops seeing
    // that process - no repeat probe. Without a start stamp the pid alone can
    // be recycled by another process, and the verdict keeps its short TTL.
    if(cached&&((startedKey&&cached.verified)||Date.now()-cached.checkedAt<15000))return cached.value;
    let value=false,verified=false;
    try{
      if(process.platform==='win32'){
        const script=`$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if (!$p.CommandLine) { exit 2 }; if ($p.CommandLine -match '(?:^|\\s)(?:-p|--print)(?:\\s|$)') {'1'} else {'0'}`;
        const {execa}=await import('execa');
        const result=await execa(path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:5000,reject:false});
        const output=result.stdout.trim();
        verified=result.exitCode===0&&(output==='0'||output==='1');
        value=verified&&output==='1';
      }else{
        const args=(await fs.readFile(`/proc/${pid}/cmdline`,'utf8')).split('\0');
        value=args.includes('-p')||args.includes('--print');verified=true;
      }
    }catch{}
    this.printProcesses.set(key,{value,verified,checkedAt:Date.now()});
    return value;
  }
  invalidate(){this.at=0;}
  peek(id:string){return this.cache.find(row=>row.thread.id===id)||null;}
  // Any live desktop peer process (busy or idle) owns its session transcript;
  // resuming the same cliSessionId from the gateway would double-write it.
  hasLivePeer(id:string){const row=this.peek(id);return row?this.livePeers.has(row.cliSessionId):true;}
  // The live desktop peer's current inbox, read fresh from its registry file so
  // a session that just exited or switched sockets is never messaged.
  livePeer(id:string){
    const row=this.peek(id);if(!row)return null;
    const peer=this.peerBySession.get(row.cliSessionId);if(!peer)return null;
    try{
      const data=JSON.parse(readFileSync(path.join(home(),'sessions',`${peer.pid}.json`),'utf8'));
      if(data?.sessionId!==row.cliSessionId||data?.pid!==peer.pid)return null;
      return {
        pid:peer.pid,sessionId:row.cliSessionId,
        socketPath:typeof data.messagingSocketPath==='string'?data.messagingSocketPath:undefined,
        status:typeof data.status==='string'?data.status:undefined,
        version:typeof data.version==='string'?data.version:undefined,
        name:typeof data.name==='string'?data.name:undefined,
      };
    }catch{return null;}
  }
  desktopMeta(id:string){
    const uuid=/^claude-desktop-([0-9a-f-]{36})$/i.exec(id)?.[1];if(!uuid)return null;
    for(const root of desktopRoots()){
      let accounts:string[];try{accounts=readdirSync(root);}catch{continue;}
      for(const account of accounts){
        let scopes:string[];try{scopes=readdirSync(path.join(root,account));}catch{continue;}
        for(const scope of scopes){
          const file=path.join(root,account,scope,'local_'+uuid+'.json');
          let stat;try{stat=statSync(file);}catch{continue;}
          const hit=this.desktopMetaCache.get(file);if(hit&&hit.mtimeMs===stat.mtimeMs)return hit.value;
          try{const value=JSON.parse(readFileSync(file,'utf8'));this.desktopMetaCache.set(file,{mtimeMs:stat.mtimeMs,value});if(this.desktopMetaCache.size>64)this.desktopMetaCache.delete(this.desktopMetaCache.keys().next().value!);return value;}catch{return null;}
        }
      }
    }
    return null;
  }
  async list(){
    if(Date.now()-this.at<1500)return this.cache;
    this.pending??=this.scan().finally(()=>{this.pending=undefined;});
    return this.pending;
  }
  async find(id:string){return id.startsWith('claude-desktop-')?(await this.list()).find(row=>row.thread.id===id)||null:null;}
  private async resolveActivePeers(peers:RustPeer[]):Promise<Map<string,boolean>>{
    const active=new Map<string,boolean>(),seenProcesses=new Set<string>(),livePeers:RustPeer[]=[];
    for(const peer of peers){
      if(peer&&typeof peer.sessionId==='string'&&Number.isInteger(peer.pid)&&alive(peer.pid)){
        seenProcesses.add(`${peer.pid}:${String(peer.procStart??'')}`);
        livePeers.push(peer);
      }
    }
    this.livePeers=new Set(livePeers.map(peer=>peer.sessionId));
    this.peerBySession=new Map(livePeers.map(peer=>[peer.sessionId,peer]));
    // Bound process creation when a cold scan finds several legacy peers.
    for(let offset=0;offset<livePeers.length;offset+=4){
      await Promise.all(livePeers.slice(offset,offset+4).map(async peer=>{
        const busy=peer.status==='busy'||(!peer.status&&peer.entrypoint==='sdk-cli'&&await this.isPrintProcess(peer.pid,peer.procStart));
        active.set(peer.sessionId,Boolean(active.get(peer.sessionId)||busy));
      }));
    }
    for(const key of this.printProcesses.keys())if(!seenProcesses.has(key))this.printProcesses.delete(key);
    return active;
  }
  private buildSessions(sourceRows:RustDesktopRow[],active:Map<string,boolean>):DesktopSession[]{
    const rows=new Map<string,DesktopSession>();
    for(const item of sourceRows){
      const status:ThreadRecord['status']=active.get(item.cliSessionId)?'running':'idle';
      const modelLabel=item.modelLabel??undefined;
      const row:DesktopSession={
        sessionId:item.sessionId,cliSessionId:item.cliSessionId,file:item.file,
        revision:`${item.metaMtimeMs}:${item.jsonlMtimeMs}:${item.jsonlSize}:${status}:${modelLabel||''}`,
        model:typeof item.model==='string'?'claude::'+item.model:undefined,modelLabel,effort:item.effort as string|undefined,
        thread:{id:item.id,title:item.title,projectPath:item.cwd,status,createdAt:iso(item.createdMs),updatedAt:iso(item.updatedMs)},
      };
      const old=rows.get(item.id);
      if(!old||old.thread.updatedAt<row.thread.updatedAt)rows.set(item.id,row);
    }
    return [...rows.values()];
  }
  private async scan(){
    const rustIndex=await rustRead<RustClaudeDesktopIndex>('claude_desktop_index',{
      claudeHome:home(),
      roots:desktopRoots(),
      ...(this.indexStamp?{previous:this.indexStamp}:{}),
    });
    if(!rustIndex)throw new Error('Claude Desktop 会话索引服务不可用');
    if(rustIndex.unchanged===true){
      if(!this.indexStamp)throw new Error('Claude Desktop 会话索引服务不可用');
      // Re-check live PIDs even when session files are unchanged so process exits flip running->idle promptly.
      const active=await this.resolveActivePeers(this.lastPeers);
      let changed=false;
      for(const item of this.cache){
        const nextStatus:ThreadRecord['status']=active.get(item.cliSessionId)?'running':'idle';
        if(item.thread.status!==nextStatus){changed=true;break;}
      }
      if(changed)this.cache=this.buildSessions(this.lastRows,active);
      this.at=Date.now();return this.cache;
    }
    if(!Array.isArray(rustIndex.peers)||!Array.isArray(rustIndex.rows))throw new Error('Claude Desktop 会话索引服务不可用');
    this.indexStamp=typeof rustIndex.stamp==='string'?rustIndex.stamp:undefined;
    this.lastPeers=rustIndex.peers;
    this.lastRows=rustIndex.rows;
    const active=await this.resolveActivePeers(rustIndex.peers);
    this.cache=this.buildSessions(rustIndex.rows,active);
    this.at=Date.now();return this.cache;
  }
  private async readEvents(session:DesktopSession,selection?:ClaudeDesktopEventSelection){
    return readDesktopEvents(session.file,session.thread.id,session.thread.status,selection);
  }
  async read(id:string,selection?:ClaudeDesktopEventSelection){
    const session=await this.find(id);if(!session)return null;
    const events=await this.readEvents(session,selection);
    return {...session,events};
  }
  async readEventsByIds(id:string,eventIds:string[]):Promise<(GatewayEvent|null)[]>{
    if(!eventIds.length)return [];
    const session=await this.find(id);if(!session)return eventIds.map(()=>null);
    const events=await this.readEvents(session,{eventIds:[...new Set(eventIds)]});
    const byId=new Map<string,GatewayEvent>();
    for(const event of events)if(typeof event.eventId==='string')byId.set(event.eventId,event);
    return eventIds.map(eventId=>byId.get(eventId)??null);
  }
  async readEventById(id:string,eventId:string,type?:string):Promise<GatewayEvent|null>{
    const session=await this.find(id);if(!session)return null;
    const events=await this.readEvents(session,{eventIds:[eventId]});
    return events.find(event=>event.eventId===eventId&&(type===undefined||event.type===type))??null;
  }
  async readOutputSourceEventById(id:string,eventId:string):Promise<GatewayEvent|null>{
    const session=await this.find(id);if(!session)return null;
    const events=await this.readEvents(session,{outputSourceEventId:eventId});
    return events.find(event=>event.eventId===eventId)??null;
  }
}
export async function readClaudeDesktopEvents(file:string,threadId:string,status:string,selection?:ClaudeDesktopEventSelection):Promise<GatewayEvent[]>{
  return readDesktopEvents(file,threadId,status,selection);
}
export const claudeDesktopSessions=new ClaudeDesktopSessions();
export async function watchClaudeDesktopSessions(store:StateStore,hub:EventHub,owned:(id:string)=>boolean){
  const watcher=watch([...desktopRoots(),path.join(home(),'sessions')],{ignoreInitial:true,depth:3});
  let previous=new Map<string,DesktopSession>(),closed=false,running=false,pending=false,timer:NodeJS.Timeout|undefined;
  const synchronize=async()=>{
    if(running){pending=true;return;}running=true;
    try{do{pending=false;claudeDesktopSessions.invalidate();const current=new Map((await claudeDesktopSessions.list()).map(row=>[row.sessionId,row]));
      for(const [key,row] of current){const old=previous.get(key),id=row.thread.id;if(old?.revision===row.revision||owned(id)||store.isThreadHidden(id))continue;
        await store.upsertThread(row.thread);hub.publish({type:'thread.history.changed',threadId:id},false);
      }
      for(const [key,row] of previous)if(!current.has(key))hub.publish({type:'thread.history.changed',threadId:row.thread.id},false);
      previous=current;
    }while(pending&&!closed);}catch(error){console.warn('Claude Desktop session synchronization failed:',(error as Error).message);}finally{running=false;}
  };
  const schedule=()=>{clearTimeout(timer);timer=setTimeout(()=>void synchronize(),300);};
  watcher.on('all',schedule);watcher.on('error',error=>console.warn('Claude Desktop session watcher failed:',String(error)));
  await synchronize();
  const poll=setInterval(()=>void synchronize(),3000);poll.unref();
  return async()=>{closed=true;clearTimeout(timer);clearInterval(poll);await watcher.close();};
}
