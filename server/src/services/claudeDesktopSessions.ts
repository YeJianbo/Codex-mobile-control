import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {watch} from 'chokidar';
import {isMainThread} from 'node:worker_threads';
import {execa} from 'execa';
import {historyWorkerCall} from './historyWorkers.js';
import type {GatewayEvent,ThreadRecord} from '../types.js';
import type {StateStore} from './stateStore.js';
import type {EventHub} from './eventHub.js';

type DesktopSession={sessionId:string;cliSessionId:string;file:string;revision:string;thread:ThreadRecord;model?:string;modelLabel?:string;effort?:string};
const home=()=>process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),'.claude');
const desktopRoots=()=>['Claude','Claude-3p'].map(name=>path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local'),name,'claude-code-sessions'));
const iso=(value:number)=>new Date(Number.isFinite(value)&&value>0?value:0).toISOString();
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function directories(root:string){try{return (await fs.readdir(root,{withFileTypes:true})).filter(e=>e.isDirectory()).map(e=>path.join(root,e.name));}catch{return [];}}
async function readJson(file:string){try{return JSON.parse(await fs.readFile(file,'utf8'));}catch{return null;}}
async function desktopModelLabels(root:string):Promise<Map<string,string>>{
  const library=path.join(path.dirname(root),'configLibrary'),meta=await readJson(path.join(library,'_meta.json'));
  if(typeof meta?.appliedId!=='string'||! /^[0-9a-f-]{36}$/i.test(meta.appliedId))return new Map();
  const profile=await readJson(path.join(library,meta.appliedId+'.json'));
  const labels=new Map<string,string>();
  for(const model of Array.isArray(profile?.inferenceModels)?profile.inferenceModels:[]){
    if(typeof model?.name==='string'&&typeof model.labelOverride==='string'&&model.labelOverride.trim())labels.set(model.name,model.labelOverride.trim());
  }
  return labels;
}

export class ClaudeDesktopSessions{
  private cache:DesktopSession[]=[];
  private metadata=new Map<string,{revision:string;value:any}>();
  private at=0;
  private pending?:Promise<DesktopSession[]>;
  private printProcesses=new Map<string,{value:boolean;checkedAt:number}>();
  private async isPrintProcess(pid:number,started:unknown):Promise<boolean>{
    const key=`${pid}:${String(started??'')}`,cached=this.printProcesses.get(key);
    if(cached&&(cached.value||Date.now()-cached.checkedAt<15000))return cached.value;
    let value=false;
    try{
      if(process.platform==='win32'){
        const script=`$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($p.CommandLine -match '(?:^|\\s)(?:-p|--print)(?:\\s|$)') {'1'} else {'0'}`;
        const result=await execa(path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:5000,reject:false});
        value=result.exitCode===0&&result.stdout.trim()==='1';
      }else{
        const args=(await fs.readFile(`/proc/${pid}/cmdline`,'utf8')).split('\0');
        value=args.includes('-p')||args.includes('--print');
      }
    }catch{}
    this.printProcesses.set(key,{value,checkedAt:Date.now()});
    return value;
  }
  invalidate(){this.at=0;}
  async list(){
    if(Date.now()-this.at<1500)return this.cache;
    this.pending??=this.scan().finally(()=>{this.pending=undefined;});
    return this.pending;
  }
  async find(id:string){return id.startsWith('claude-desktop-')?(await this.list()).find(row=>row.thread.id===id)||null:null;}
  private async scan(){
    const active=new Map<string,boolean>(),seenProcesses=new Set<string>();
    const peerRoot=path.join(home(),'sessions');
    for(const name of await fs.readdir(peerRoot).catch(()=>[])){
      if(!/^\d+\.json$/.test(name))continue;
      const peer=await readJson(path.join(peerRoot,name));
      if(peer&&typeof peer.sessionId==='string'&&Number.isInteger(peer.pid)&&alive(peer.pid)){
        const key=`${peer.pid}:${String(peer.procStart??'')}`;seenProcesses.add(key);
        const busy=peer.status==='busy'||(!peer.status&&peer.entrypoint==='sdk-cli'&&await this.isPrintProcess(peer.pid,peer.procStart));
        active.set(peer.sessionId,Boolean(active.get(peer.sessionId)||busy));
      }
    }
    for(const key of this.printProcesses.keys())if(!seenProcesses.has(key))this.printProcesses.delete(key);
    const rows=new Map<string,DesktopSession>(),seen=new Set<string>();
    for(const root of desktopRoots()){
      const labels=path.basename(path.dirname(root))==='Claude-3p'?await desktopModelLabels(root):new Map<string,string>();
      for(const account of await directories(root))for(const scope of await directories(account)){
      for(const name of await fs.readdir(scope).catch(()=>[])){
        if(!/^local_[0-9a-f-]+\.json$/i.test(name))continue;
        const metaFile=path.join(scope,name),m=await fs.stat(metaFile).catch(()=>null);
        if(!m)continue;
        seen.add(metaFile);
        const revision=`${m.mtimeMs}:${m.size}`,cached=this.metadata.get(metaFile);
        const meta=cached?.revision===revision?cached.value:await readJson(metaFile);
        if(meta)this.metadata.set(metaFile,{revision,value:meta});
        else this.metadata.delete(metaFile);
        if(!meta||meta.isArchived||typeof meta.sessionId!=='string'||typeof meta.cliSessionId!=='string'||typeof meta.cwd!=='string'||!meta.cwd)continue;
        if(!/^[0-9a-f-]{36}$/i.test(meta.cliSessionId)||!/^local_[0-9a-f-]{36}$/i.test(meta.sessionId))continue;
        const project=meta.cwd.replace(/[^a-zA-Z0-9]/g,'-'),file=path.join(home(),'projects',project,meta.cliSessionId+'.jsonl');
        const s=await fs.stat(file).catch(()=>null);
        if(!s)continue;
        const updated=Math.max(Number(meta.lastActivityAt)||0,s.mtimeMs,Number(meta.createdAt)||0);
        const status:ThreadRecord['status']=active.get(meta.cliSessionId)?'running':'idle';
        const id='claude-desktop-'+meta.sessionId.slice(6);
        const modelLabel=typeof meta.model==='string'?labels.get(meta.model):undefined;
        const row={sessionId:meta.sessionId,cliSessionId:meta.cliSessionId,file,revision:`${m.mtimeMs}:${s.mtimeMs}:${s.size}:${status}:${modelLabel||''}`,model:typeof meta.model==='string'?'claude::'+meta.model:undefined,modelLabel,effort:meta.effort,
          thread:{id,title:typeof meta.title==='string'&&meta.title.trim()?meta.title:'Claude 会话',projectPath:meta.cwd,status,createdAt:iso(Number(meta.createdAt)||m.birthtimeMs),updatedAt:iso(updated)}};
        const old=rows.get(id);if(!old||old.thread.updatedAt<row.thread.updatedAt)rows.set(id,row);
      }
    }
    }
    for(const key of this.metadata.keys())if(!seen.has(key))this.metadata.delete(key);
    this.cache=[...rows.values()];this.at=Date.now();return this.cache;
  }
  async read(id:string){
    const session=await this.find(id);if(!session)return null;
    const events=isMainThread?await historyWorkerCall<GatewayEvent[]>('readClaudeDesktopEvents',[session.file,id,session.thread.status]):await readClaudeDesktopEvents(session.file,id,session.thread.status);
    return {...session,events};
  }
}
export async function readClaudeDesktopEvents(file:string,threadId:string,status:string):Promise<GatewayEvent[]>{
  const handle=await fs.open(file,'r');let text:string;
  try{const stat=await handle.stat(),start=Math.max(0,stat.size-8*1024*1024),buffer=Buffer.alloc(stat.size-start),read=await handle.read(buffer,0,buffer.length,start);text=buffer.subarray(0,read.bytesRead).toString('utf8');if(start)text=text.slice(text.indexOf('\n')+1);}
  finally{await handle.close();}
  const events:GatewayEvent[]=[];let turnId='',lastStop='';
  for(const line of text.split('\n')){
    let row:any;try{row=JSON.parse(line);}catch{continue;}
    if(row.isSidechain||row.isMeta||!['user','assistant'].includes(row.type)||!row.uuid)continue;
    const at=typeof row.timestamp==='string'?row.timestamp:undefined,blocks=Array.isArray(row.message?.content)?row.message.content:[],base={threadId,createdAt:at};
    if(row.type==='user'){
      const value=typeof row.message?.content==='string'?row.message.content:blocks.filter((b:any)=>b.type==='text').map((b:any)=>b.text||'').join('\n');
      if(value.trim()){
        turnId='claude-turn:'+row.uuid;lastStop='';
        events.push({...base,type:'turn.started',turnId,eventId:`claude-desktop:${row.uuid}:turn`});
        events.push({...base,type:'user.message',turnId,itemId:row.uuid,eventId:`claude-desktop:${row.uuid}:user`,text:value});
      }
      for(const block of blocks)if(block.type==='tool_result'&&block.tool_use_id){
        const value=typeof block.content==='string'?block.content:Array.isArray(block.content)?block.content.filter((x:any)=>x.type==='text').map((x:any)=>x.text||'').join('\n'):'';
        if(value)events.push({...base,type:'tool.output',turnId,itemId:block.tool_use_id,eventId:`claude-desktop:${row.uuid}:${block.tool_use_id}:output`,text:value});
        events.push({...base,type:'tool.completed',turnId,itemId:block.tool_use_id,eventId:`claude-desktop:${row.uuid}:${block.tool_use_id}:done`,status:block.is_error?'error':'ok'});
      }
    }else{
      lastStop=row.message?.stop_reason||lastStop;
      for(let index=0;index<blocks.length;index++){
        const block=blocks[index],eventId=`claude-desktop:${row.uuid}:${index}`;
        if(block.type==='text'&&block.text)events.push({...base,type:'message.delta',turnId,itemId:row.uuid,eventId,text:block.text,textComplete:true});
        else if(block.type==='thinking'&&block.thinking)events.push({...base,type:'reasoning.summary',turnId,itemId:row.uuid,eventId,text:block.thinking});
        else if(block.type==='tool_use'&&block.id)events.push({...base,type:'tool.started',turnId,itemId:block.id,eventId,title:block.name||'执行工具',detail:JSON.stringify(block.input??{})});
      }
      if(lastStop==='end_turn'&&turnId){events.push({...base,type:'turn.completed',turnId,eventId:`claude-desktop:${row.uuid}:end`,status:'completed'});lastStop='';}
    }
  }
  return events;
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
