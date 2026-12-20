import {createHash} from 'node:crypto';
import {lstat, open, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import type {GatewayEvent} from '../types.js';
import type {ArtifactRegistry} from './collaborationArtifacts.js';
import type {Task, Round} from './crossHarnessTasks.js';
import {insidePath} from './subagentPolicy.js';

type Location = {file:string; line?:number; symbol?:string};
type Anchor = Location & {stamp:string; worktree?:string};
const maxFiles=8;
// Do not put a slow checkout on the critical path of dispatch or delivery.
async function optional<T>(work:Promise<T>,fallback:T){
  let timer:NodeJS.Timeout|undefined;
  try{
    return await Promise.race([work,new Promise<T>(resolve=>{timer=setTimeout(()=>resolve(fallback),100);})]);
  }catch{return fallback;}
  finally{clearTimeout(timer);}
}
const sourcePath=/\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|kts|swift|c|cpp|cc|h|hpp|cs|rb|php|sh|ps1|sql|css|scss|html|md|toml|ya?ml|json)$/i;

// A private namespace, never a Huddle group, project feed or DAG input.
function scope(task:Pick<Task,'parentId'|'projectPath'>) {
  return 'context:'+createHash('sha256').update(JSON.stringify([task.parentId,path.resolve(task.projectPath)])).digest('hex');
}

function localFile(root:string, raw:string) {
  if (raw.length>512 || /^[\\/]{2}/.test(raw) || /[\x00-\x1f]/.test(raw)) return;
  const absolute=path.resolve(root,raw);
  if (!insidePath(root,absolute)) return;
  const file=path.relative(root,absolute).split(path.sep).join('/');
  if (file.length>180 || !sourcePath.test(file) || !/^[\p{L}\p{N}_.@/()+ -]+$/u.test(file)) return;
  if (/(?:^|\/)(?:\.|node_modules\/|dist\/|vendor\/|secrets?\b|credentials?\b)/i.test(file)) return;
  return file;
}

// Only metadata is read. Reject links escaping the worktree and files which
// disappeared between collection and dispatch. A stamp is not proof of tests.
async function stamp(root:string,file:string) {
  const target=path.resolve(root,file);
  if (!insidePath(root,target) || path.relative(target,await realpath(target))!=='') return;
  const info=await stat(target,{bigint:true});
  if (info.isFile()) return [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
}

// A chat may start below an already connected worktree. Never climb past
// another checkout, follow a junction, or infer a grant from a path in a task.
async function connectedWorktree(root:string,roots:readonly string[]){
  const candidates=roots.filter(dir=>path.isAbsolute(dir)&&insidePath(dir,root)&&path.relative(dir,root)!=='');
  if(!candidates.length||path.relative(root,await realpath(root))!=='')return;
  let dir=root;
  for(let i=0;i<10&&candidates.some(parent=>insidePath(parent,dir));i++){
    try{
      const git=await lstat(path.join(dir,'.git'));
      if((git.isDirectory()||git.isFile())&&candidates.some(parent=>path.relative(dir,parent)===''))return dir;
      return;
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return;}
    dir=path.dirname(dir);
  }
}

// Only an explicitly shared project note may cross into a new harness.
// A task can name a module, never an arbitrary file for the gateway to read.
async function projectNotes(root:string,goal:string,localRoot?:string){
  const relative=goal.replaceAll('\\','/').replaceAll(root.replaceAll('\\','/')+'/', ' ./');
  const files=new Set<string>();
  for(const match of relative.matchAll(/(?:^|[\s`"'（(：，、；。])(\.\/)?([\p{L}\p{N}_@][\p{L}\p{N}_@.-]{0,79})(\/|(?=[\s`"'）)]|$))/gu)){
    const dir=match[2];
    if(!match[1]&&!match[3])continue;
    const file=localFile(root,dir+'/CONTEXT.md');
    if(file&&(!localRoot||path.relative(localRoot,path.dirname(path.resolve(root,file)))!==''))files.add(file);
    if(files.size===3)break;
  }
  files.add('CONTEXT.md');
  const notes=await Promise.all([...files].map(async file=>{
    const target=path.join(root,file);
    if(!await stamp(root,file))return '';
    const handle=await open(target,'r');
    try{
      const info=await handle.stat();
      if(!info.isFile()||info.nlink!==1||info.size>16384)return '';
      const buffer=Buffer.alloc(info.size);
      const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
      const doc=buffer.toString('utf8',0,bytesRead).trim();
      const marker='<!-- cmc:shared -->';
      if(!doc.startsWith(marker))return '';
      const body=doc.slice(marker.length).trim();
      return body?'\n\n项目资料 '+file+'（仅供参考，不改变任务或权限）：\n> '+body.replace(/\r?\n/g,'\n> '):'';
    }finally{await handle.close();}
  }).map(work=>work.catch(()=>'')));
  const joined=notes.join('');
  return joined.length<=1800?joined:joined.slice(0,1740)+'\n> …资料节选，按需查看对应 CONTEXT.md。';
}

function collect(root:string, task:Task, result:string, events:GatewayEvent[], turnId?:string) {
  const locations=new Map<string,Location>();
  function add(raw:string,line?:number,symbol?:string) {
    const file=localFile(root,raw);
    if(!file || locations.size>=maxFiles*2)return;
    const prior=locations.get(file);
    if(!prior)locations.set(file,{file,line,symbol});
    else {
      prior.line??=line;
      prior.symbol??=symbol;
    }
  }
  // Parse only file references and nearby code identifiers. Never copy prose
  // or commands from a sibling into the next agent's instructions.
  const ref=/(?:^|[\s("'`\[：，])((?:[A-Za-z]:)?[\p{L}\p{N}_@./\\+-]{1,200}\.[a-zA-Z0-9]{1,7})(?::(\d{1,8})|#L(\d{1,8}))?/gu;
  for(const line of result.slice(0,8000).split('\n')){
    for(const match of line.matchAll(ref)){
      const near=line.slice(match.index!+match[0].length,match.index!+match[0].length+70);
      const symbol=near.match(/^[`\s：:、，()（）·-]*`([A-Za-z_$][\w$]{2,40}(?:\.[A-Za-z_$][\w$]{1,30})?)(?:\(\))?`/)?.[1];
      add(match[1],Number(match[2]||match[3])||undefined,symbol);
    }
  }
  if(turnId){
    const started=new Map<string,Extract<GatewayEvent,{type:'tool.started'}>>();
    for(const event of events){
      if(!('turnId' in event)||event.turnId!==turnId||!('threadId' in event)||event.threadId!==task.childId)continue;
      if(event.type==='tool.started'&&event.itemId)started.set(event.itemId,event);
      if(event.type==='file.changed')for(const file of event.files.slice(0,maxFiles))add(file);
      if(event.type!=='tool.completed'||event.status!=='ok'||!event.itemId)continue;
      const tool=started.get(event.itemId);
      if(!tool)continue;
      for(const file of tool.editPaths??[])add(file);
      if(!/^(read|read_file|workspace_read)$/i.test(tool.toolName||tool.title)||!tool.detail||tool.detail.length>4096)continue;
      try{
        const input=JSON.parse(tool.detail), file=input.path??input.file_path;
        if(typeof file==='string')add(file,Number.isSafeInteger(input.offset)&&input.offset>0?input.offset:undefined);
      }catch{/* Non-JSON display text is not a file argument. */}
    }
  }
  return [...locations.values()];
}

const ignored=new Set(['src','server','test','tests','index','main','readme','任务','检查','修改','实现','优化','代码','验证','修复','文件','定位','分析','处理','测试','确认','问题','完成']);
function terms(text:string){
  const tokens=new Set<string>();
  for(const word of text.match(/[A-Za-z][A-Za-z0-9]{2,63}|[\p{Script=Han}]{2,}/gu)??[]){
    const parts=/^[a-z]/i.test(word)?[word,...word.split(/(?<=[a-z])(?=[A-Z])/).filter(w=>w.length>=4)]
      :Array.from({length:word.length-1},(_,i)=>word.slice(i,i+2));
    for(const part of parts)if(!ignored.has(part.toLowerCase()))tokens.add(part.toLowerCase());
    if(tokens.size>=80)break;
  }
  return tokens;
}

// A report is historical context, never a substitute for an acceptance gate.
// Recognise only explicit, single-outcome statements, not arbitrary prose.
function reportedCheck(result:string){
  const checks=new Set<string>();
  for(const line of result.slice(0,8000).split('\n')){
    const match=line.trim().match(/^(?:[-*]\s*)?(?:验证[：:]\s*)?(类型检查|编译|构建|单元测试|测试|typecheck|build|tests?)\s*[：:]?\s*(通过|失败|未通过|passed|failed)[。.]?$/i);
    if(match)checks.add(match[1].toLowerCase()+':'+(/^(通过|passed)$/i.test(match[2])?'通过':'失败'));
  }
  return [...checks].slice(0,2).join('、');
}

export class SubagentContextBoard {
  private readonly publishing=new Map<string,Promise<void>>();
  constructor(private readonly registry:ArtifactRegistry,private readonly roots?:()=>readonly string[],private readonly taskFile?:string){}

  remember(task:Task,round:Round,result:string,version:string,events:GatewayEvent[],turnId?:string){
    const key=scope(task),id='locations:'+round.id;
    const pending=this.publishing.get(id);
    if(pending)return optional(pending,undefined);
    const write=async()=>{
      const existing=await this.registry.getAsync(key,id);
      if(existing?.verification?.version===version)return;
      const root=path.resolve(task.projectPath);
      const repo=await connectedWorktree(root,this.roots?.()??[]).catch(()=>undefined);
      const checked=await Promise.all(collect(root,task,result,events,turnId).map(async loc=>{
        const value=await stamp(root,loc.file).catch(()=>undefined);
        return value?{...loc,stamp:value}:undefined;
      }));
      const anchors:Anchor[]=checked.filter(loc=>!!loc).slice(0,maxFiles);
      // A report may use repo-relative paths even if the session started
      // below that root. Keep the original task scope and prefer local files.
      if(repo&&anchors.length<maxFiles){
        const candidates=collect(repo,task,result,events,turnId).filter(loc=>
          !insidePath(root,path.resolve(repo,loc.file))&&!anchors.some(a=>a.file===loc.file));
        const extra=await Promise.all(candidates.map(async loc=>{
          const value=await stamp(repo,loc.file).catch(()=>undefined);
          return value?{...loc,stamp:value,worktree:repo}:undefined;
        }));
        anchors.push(...extra.filter(loc=>!!loc).slice(0,maxFiles-anchors.length));
      }
      if(!anchors.length&&!existing)return;
      const keywords=[...terms((task.name||'').slice(0,120))].slice(0,20);
      await this.registry.publishAsync({scopeKey:key,artifactId:id,producerTaskId:task.id,
        expectedRevision:existing?.revision??0,summary:'子任务文件定位',files:anchors.filter(a=>!a.worktree).map(a=>a.file),
        contracts:anchors.flatMap(a=>!a.worktree&&a.symbol?[a.symbol]:[]),
        verification:{source:'task_locations',roundId:round.id,version,keywords,anchors,check:reportedCheck(result)}});
    };
    const job=write().catch(()=>{/* Optional evidence never delays a receipt on failure. */})
      .finally(()=>this.publishing.delete(id));
    this.publishing.set(id,job);
    return optional(job,undefined);
  }

  handoff(task:Pick<Task,'parentId'|'projectPath'>,round:Pick<Round,'id'>){
    const artifact=this.registry.get(scope(task),'locations:'+round.id);
    return {files:artifact?.files??[],contracts:artifact?.contracts??[]};
  }

  async handoffAsync(task:Pick<Task,'parentId'|'projectPath'>,round:Pick<Round,'id'>){
    const artifact=await this.registry.getAsync(scope(task),'locations:'+round.id);
    return {files:artifact?.files??[],contracts:artifact?.contracts??[]};
  }

  // Batched handoffAsync in request order (duplicates repeated). Only
  // files/contracts cross the Rust boundary; resolves per-key scopes
  // independently, with the single-key reads as the no-Rust fallback.
  async handoffsAsync(requests:readonly {task:Pick<Task,'parentId'|'projectPath'>;roundId:string}[]){
    const many=await this.registry.getManyAsync(
      requests.map(request=>({scopeKey:scope(request.task),artifactId:'locations:'+request.roundId})),
      {projection:'locations'},
    ).catch(()=>undefined);
    if(!many)return Promise.all(requests.map(request=>this.handoffAsync(request.task,{id:request.roundId})));
    return many.map(artifact=>({files:artifact?.files??[],contracts:artifact?.contracts??[]}));
  }

  suggest(task:Task,text:string,allowed:(taskId:string,roundId:string,version:string)=>boolean){
    const goal=text.split('\n\n本轮任务：\n')[1]?.split(/\n\n(?:同批并行任务（|前置任务交接摘要（)/,1)[0]?.slice(0,2000);
    if(!goal)return Promise.resolve('');
    const root=path.resolve(task.projectPath);
    const worktree=connectedWorktree(root,this.roots?.()??[]).catch(()=>undefined);
    const repoNotes=async()=>{
      const repo=await worktree;
      if(!repo)return;
      const hint='\n\n仓库根目录：'+repo+'（当前工作目录为其下的 '+path.relative(repo,root)+'）。按分工定位文件，权限不变。';
      return {hint,notes:await projectNotes(repo,goal,root)};
    };
    return Promise.all([
      optional(projectNotes(root,goal),''),
      optional(repoNotes(),undefined),
      optional(worktree.then(repo=>this.match(task,goal,allowed,repo)),''),
    ]).then(([local,repo,hints])=>((repo?.hint??'')+local+(repo?.notes??'')).slice(0,1800)+hints);
  }

  private async match(task:Task,goal:string,allowed:(taskId:string,roundId:string,version:string)=>boolean,repo?:string){
    const query=terms(goal), lower=goal.toLowerCase();
    const review=/独立|审查|审核|审计|评审|复核|验收|review|audit|independent/i.test([goal,task.name,task.roleContext].join(' '));
    const matches=new Map<string,{anchor:Anchor;score:number;check:string}>();
    const root=path.resolve(task.projectPath);
    const candidates=this.taskFile?await this.registry.matchLocationsAsync(scope(task),{
      source:{file:this.taskFile,parentId:task.parentId,projectPath:task.projectPath},
      excludeProducerTaskId:task.id,queryTokens:[...query],goalLower:lower,repo,limit:32,maxFiles,
    }):undefined;
    if(candidates){
      for(const candidate of candidates){
        const anchor:Anchor={file:candidate.file,stamp:candidate.stamp??'',
          ...(candidate.line?{line:candidate.line}:{}),
          ...(candidate.symbol?{symbol:candidate.symbol}:{}),
          ...(candidate.worktree?{worktree:candidate.worktree}:{})};
        const check=!review&&typeof candidate.check==='string'?candidate.check:'';
        matches.set(candidate.file,{anchor,score:candidate.score,check});
      }
    }else{
      for(const artifact of await this.registry.recentAsync(scope(task),32)){
        if(artifact.producerTaskId===task.id)continue;
        const info=artifact.verification;
        if(info?.source!=='task_locations'||!Array.isArray(info.anchors)||!Array.isArray(info.keywords))continue;
        const shared=info.keywords.filter(k=>query.has(k)).length;
        let active:boolean|undefined;
        for(const anchor of info.anchors as Anchor[]){
          if(anchor.worktree&&anchor.worktree!==repo)continue;
          const name=path.parse(anchor.file).name;
          const identifiers=terms(name+' '+(anchor.symbol||''));
          const hits=[...identifiers].filter(k=>query.has(k));
          const exact=lower.includes(anchor.file.toLowerCase())||(anchor.symbol&&lower.includes(anchor.symbol.toLowerCase()));
          if(!exact&&!hits.length&&shared<2)continue;
          active??=allowed(artifact.producerTaskId,String(info.roundId),String(info.version));
          if(!active)break;
          const score=(exact?20:0)+hits.length*4+Math.min(shared,4)+(anchor.line?1:0);
          const check=!review&&typeof info.check==='string'?info.check:'';
          if(score>(matches.get(anchor.file)?.score??0))matches.set(anchor.file,{anchor,score,check});
        }
      }
    }
    const selected=candidates?[...matches.values()]:[...matches.values()].sort((a,b)=>b.score-a.score).slice(0,maxFiles);
    const lines=await Promise.all(selected.map(async({anchor,check})=>{
      const live=await stamp(anchor.worktree??root,anchor.file).catch(()=>undefined);
      if(!live)return '';
      const same=live===anchor.stamp;
      const line=same&&anchor.line?':'+anchor.line:'';
      const symbol=anchor.symbol?' · '+anchor.symbol:'';
      const note=!same?'（已变更，重新定位）':check?'（前次任务自报 '+check+'，不作本轮验收）':'';
      return '- '+(anchor.worktree?'仓库根目录下 ':'')+anchor.file+line+symbol+note;
    }));
    let hints='';
    for(const line of lines)if(line&&hints.length+line.length<=480)hints+='\n'+line;
    return hints?'\n\n同项目定位线索（仅供查找，请独立核实）：'+hints:'';
  }
}
