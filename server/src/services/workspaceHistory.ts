import { editedFilePaths } from './agentFileChanges.js';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execa } from 'execa';
import { WorkspaceGit, type Change } from './workspaceGit.js';
import type { GatewayEvent } from '../types.js';

type Actor = Pick<Change,'sessionId'|'harness'|'agentName'|'parentId'|'parentName'|'taskId'> & {root:string};
type Meta = Omit<Change,'commit'|'files'>;
const excluded = /(^|\/)(?:\.git|\.svn|node_modules|\.gradle|\.idea|\.next|\.venv|__pycache__|dist|build|target|coverage|\.cache|artifacts|\.tmp|\.ssh|\.aws|\.gnupg|\.codex-mobile-control|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|ed25519|ecdsa)|credentials(?:\..*)?|secrets?(?:\..*)?|auth\.json|.*\.(?:key|pem|p12|pfx|jks|keystore|log|sqlite(?:-wal|-shm)?|tmp|swp|exe|dll|class))($|\/)/i;
function relativeFile(root:string,file:string) {
  const rel=path.relative(root,path.resolve(root,file)).split(path.sep).join('/');
  if(!rel||path.isAbsolute(rel)||rel==='..'||rel.startsWith('../')||/[:\\\x00-\x1f]/.test(rel)||excluded.test(rel))return;
  return rel;
}
async function snapshot(root:string,rel:string):Promise<Buffer|null|undefined>{
  const file=path.join(root,rel);
  try {
    const info=await lstat(file);
    if(!info.isFile()||info.size>2*1024*1024||path.relative(file,await realpath(file))!=='')return;
    const bytes=await readFile(file);
    if(bytes.includes(0)||bytes.length>2*1024*1024)return;
    return bytes;
  } catch(error) {
    if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
    return;
  }
}


type Files=Map<string,Buffer|null>;
async function contents(root:string,names:string[]):Promise<Files>{
  const files:Files=new Map();
  for(let i=0;i<names.length;i+=8){
    await Promise.all(names.slice(i,i+8).map(async name=>{
      const value=await snapshot(root,name);
      if(value!==undefined)files.set(name,value);
    }));
  }
  return files;
}

class Recording {
  readonly git:WorkspaceGit;
  private writes=Promise.resolve();
  private before=new Map<string,{names:string[];bytes:Promise<Files>}>();
  private shells=new Set<string>();
  private shellStart?:number;
  private deleted?:Promise<Set<string>>;
  private expiry?:NodeJS.Timeout;
  constructor(readonly root:string,dataDir:string,private release:()=>void){
    this.git=new WorkspaceGit(root,dataDir);
  }
  touch(){
    clearTimeout(this.expiry);
    const timer=this.expiry=setTimeout(()=>{void this.writes.then(()=>{if(this.expiry===timer)this.release()})},30*60*1000);
    this.expiry.unref();
  }
  private async paths(flags:string[]){
    const result=await execa('git',['--no-optional-locks','ls-files',...flags,'-z','--','.'],{cwd:this.root,timeout:8000,maxBuffer:2*1024*1024,reject:false});
    if(result.exitCode!==0)return [];
    return result.stdout.split('\0').filter(name=>name&&!name.endsWith('/')&&relativeFile(this.root,name));
  }
  tool(event:Extract<GatewayEvent,{type:'tool.started'}>,cwd:string){
    const name=event.toolName||event.title;
    if(event.toolKind==='commandExecution'||/^(exec_command|bash|shell|run_command|run_shell_command|powershell|terminal)$/i.test(name)){
      this.shells.add(event.threadId);
      if(!this.shellStart){
        this.shellStart=Date.now();
        this.deleted=this.paths(['--deleted']).then(names=>new Set(names)).catch(()=>new Set<string>());
      }
      return;
    }
    if(!event.itemId)return;
    let args;
    if(!event.editPaths?.length){
      if(!event.detail||event.detail[0]!=='{')return;
      try{args=JSON.parse(event.detail);}catch{return;}
    }
    const paths=event.editPaths?.length?event.editPaths:editedFilePaths(name,args);
    if(!paths.length&&/^(edit|write|apply_patch)$/i.test(name)&&typeof args?.path==='string')paths.push(args.path);
    const files=paths.map(f=>relativeFile(this.root,path.resolve(cwd,f))).filter((f):f is string=>!!f);
    const key=event.threadId+'\0'+event.itemId;
    if(files.length&&!this.before.has(key))this.before.set(key,{names:files,bytes:contents(this.root,files)});
  }
  complete(meta:Meta,ok:boolean){
    const key=meta.sessionId+'\0'+meta.itemId;
    const planned=this.before.get(key);
    if(ok&&planned)this.changed(meta,planned.names);
    else this.before.delete(key);
  }
  changed(meta:Meta,names:string[]){
    const files=[...new Set(names.map(f=>relativeFile(this.root,f)).filter((f):f is string=>!!f&&f!=='unknown'))];
    if(!files.length)return;
    const key=meta.sessionId+'\0'+meta.itemId;
    const baseline=this.before.get(key)?.bytes;
    this.before.delete(key);
    // Start the read in the event callback, not when the previous Git write finishes.
    const bytes=contents(this.root,files);
    this.enqueue(async stage=>{
      stage('contents');
      const edits=await bytes;
      if(!edits.size)return;
      stage('check-ignore');
      const result=await execa('git',['check-ignore','-z','--stdin'],{cwd:this.root,input:[...edits.keys()].join('\0')+'\0',reject:false,timeout:5000,env:{LC_ALL:'C'}});
      if(result.exitCode===0)for(const ignored of result.stdout.split('\0'))edits.delete(ignored);
      else if(result.exitCode!==1&&!result.stderr.includes('not a git repository'))throw result;
      if(!edits.size)return;
      stage('baseline');
      const prior=await baseline;
      if(prior)for(const name of prior.keys())if(!edits.has(name))prior.delete(name);
      stage('save');
      await this.git.save(meta,edits,prior);
    });
  }
  end(id:string){
    for(const key of this.before.keys())if(key.startsWith(id+'\0'))this.before.delete(key);
    if(!this.shells.delete(id)||this.shells.size||!this.shellStart)return;
    const since=this.shellStart,deleted=this.deleted!;
    this.shellStart=undefined;
    // A shell can touch anything. Reconcile once when the last overlapping shell turn
    // settles; these observations carry no assertion about the author.
    this.enqueue(async stage=>{
      stage('deleted');
      const prior=await deleted;
      stage('ls-files');
      const candidates=await this.paths(['--modified','--others','--directory','--exclude-standard']);
      const touched:string[]=[];
      for(let i=0;i<candidates.length;i+=24){
        await Promise.all(candidates.slice(i,i+24).map(async name=>{
          try{
            const info=await lstat(path.join(this.root,name));
            if(info.isFile()&&info.mtimeMs>=since)touched.push(name);
          }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT'&&!prior.has(name))touched.push(name);}
        }));
      }
      for(let i=0;i<touched.length;i+=32){
        stage('shell-contents');
        const files=await contents(this.root,touched.slice(i,i+32));
        stage('shell-save');
        if(files.size)await this.git.save({createdAt:new Date().toISOString(),source:'unknown'},files);
      }
    });
  }
  private enqueue(action:(stage:(name:string)=>void)=>Promise<void>){
    let stage='capture';
    this.writes=this.writes.then(()=>action(name=>{stage=name;})).catch(error=>{
      const code=typeof error?.code==='string'&&/^E[A-Z0-9_]{1,30}$/.test(error.code)?error.code:'unknown';
      console.warn('[huddle history]',{stage,code,exitCode:Number.isInteger(error?.exitCode)?error.exitCode:null,
        timedOut:error?.timedOut===true||code==='ETIMEDOUT'||error?.name==='TimeoutError'});
    });
  }
  async close(){clearTimeout(this.expiry);await this.writes;}
}
export class WorkspaceHistory {
  private recordings=new Map<string,Recording>();
  private roots=new Map<string,Promise<string>>();
  private inflight=new Set<Promise<void>>();
  constructor(private dataDir:string,private actor:(id:string)=>Actor|undefined,private projects:()=>string[]=()=>[]){}
  private root(cwd:string){
    const cached=this.roots.get(cwd);
    if(cached)return cached;
    // Git worktrees have distinct toplevels even if they share a common object database.
    const resolved=execa('git',['rev-parse','--show-toplevel'],{cwd,reject:false,timeout:3000}).then(result=>{
      const root=result.exitCode===0?path.resolve(result.stdout):cwd;
      return this.projects().some(p=>!path.relative(p,root))?root:cwd;
    }).catch(()=>cwd);
    this.roots.set(cwd,resolved);
    return resolved;
  }
  private workspace(id:string){
    const actor=this.actor(id);
    if(!actor?.root||!path.isAbsolute(actor.root))return;
    const cwd=path.resolve(actor.root);
    if(cwd===path.parse(cwd).root||!path.relative(cwd,os.homedir())||!path.relative(cwd,this.dataDir)||cwd.startsWith('\\\\'))return;
    return {...actor,root:cwd};
  }
  async repository(id:string){
    const actor=this.workspace(id);
    if(actor)return new WorkspaceGit(await this.root(actor.root),this.dataDir);
  }
  onEvent(event:GatewayEvent){
    if(event.replayed||!('threadId' in event)||!event.threadId)return;
    if(event.type!=='tool.started'&&event.type!=='tool.completed'&&event.type!=='file.changed'&&event.type!=='turn.completed')return;
    if(event.type==='tool.started'&&!event.editPaths?.length&&event.toolKind!=='commandExecution'&&!/write|edit|patch|replace|sed_file|command|bash|shell|terminal/i.test(event.toolName||event.title))return;
    const id=event.threadId;
    const bound=this.workspace(id);
    if(!bound)return;
    const {root:cwd,...actor}=bound;
    const operation=this.root(cwd).then(root=>{
      const key=process.platform==='win32'?root.toLowerCase():root;
      let recording=this.recordings.get(key);
      if(event.type==='turn.completed'){recording?.end(id);return;}
      if(!recording){
        if(event.type==='tool.completed')return;
        recording=new Recording(root,this.dataDir,()=>this.recordings.delete(key));
        this.recordings.set(key,recording);
      }
      recording.touch();
      if(event.type==='tool.started'){recording.tool(event,cwd);return;}
      const meta:Meta={...actor,source:'agent',createdAt:event.createdAt||new Date().toISOString(),turnId:event.turnId,itemId:event.itemId};
      if(event.type==='tool.completed')recording.complete(meta,event.status==='ok');
      else recording.changed(meta,event.files.map(file=>path.resolve(cwd,file)));
    }).catch(()=>console.warn('[huddle history] cannot capture event'));
    this.inflight.add(operation);
    void operation.finally(()=>this.inflight.delete(operation));
  }
  async close(){
    await Promise.all(this.inflight);
    await Promise.all([...this.recordings.values()].map(r=>r.close()));
  }
}
