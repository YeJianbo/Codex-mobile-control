import {HuddleMailWriter} from './huddleSubagents.js';
import os from 'node:os';
import {stat} from 'node:fs/promises';
import path from 'node:path';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {appHome,codexHome} from './paths.js';
import {agyWorkerCall,metadataWorkerCall} from './historyWorkers.js';
import {rustRead} from './rustRead.js';
import type {Tokens as AgyTokens} from './agySessionTokens.js';
import {zcodeTokenSnapshot} from './zcodeModelContext.js';
import {readTokenSnapshot} from './codexTokenUsage.js';
import {prunePiTranscript,readPiThreadTokens} from './piSessionTokens.js';
import {threadAgent} from './agentProtocol.js';
import type {StateStore} from './stateStore.js';
import type {CrossHarnessTasks} from './crossHarnessTasks.js';
import type {LocalConsoleClient} from './localConsole.js';
import {requireAdminOrPairedDevice} from '../routes/roleAuth.js';

type NativeChild={id:string;parent:string;file:string;archived:boolean;size:number;mtime:number};
// The metadata worker owns its own pipe. Long pruning slices never queue
// in front of the gateway's Huddle messages.
let historyWriter:HuddleMailWriter|undefined;
export async function pruneRetiredHistory(id:string){
  historyWriter??=new HuddleMailWriter(path.join(appHome(),'state.sqlite'));
  const child=await historyWriter.mailbox<{done:boolean;session?:string;days:number;total:number}>({
    op:'retention',action:'prune',childId:id,
  });
  if(child.done&&child.session)await prunePiTranscript(child.session,Date.now()-child.days*86400000,child.total);
  return child.done;
}
// Runs in the metadata worker. A complete per-session token snapshot is not
// enough: the separate per-request index must also have reached the file end.
export async function retentionInventory(cutoff:number):Promise<NativeChild[]>{
  const home=codexHome(),file=path.join(home,'state_5.sqlite'),index=path.join(home,'codexmate','local-console','analytics','activity.sqlite');
  const rows=await rustRead<NativeChild[]>('retention_inventory',{state:file,index,cutoff}).catch(()=>undefined);
  return Array.isArray(rows)?rows:[];
}

type RetentionPort={
  store:StateStore;tasks:CrossHarnessTasks;client:Pick<LocalConsoleClient,'managementRequest'>;
  busy:(id:string)=>boolean;closing:Set<string>;
};
export async function sweepSubagents(port:RetentionPort,now=Date.now()){
  const {store,tasks,client,closing,busy}=port,ledger=store.sessionUsage!;
  // Retention days are re-read around every mutation so a concurrent change
  // stops the sweep; both reads stay on the resident reader instead of
  // spawning a process per candidate.
  const days=await store.retentionDaysAsync(),cutoff=now-days*86400000,until=new Date(cutoff).toISOString();
  // Host idleness and the retention setting are both checked again on the far
  // side of the await: the session can start while retentionDaysAsync is read.
  const idle=(id:string,parent:string)=>!busy(id)&&!busy(parent);
  const ready=async(id:string,parent:string)=>{
    if(!idle(id,parent))return false;
    if(await store.retentionDaysAsync()!==days)return false;
    return idle(id,parent);
  };
  const eligible=async(id:string,parent:string)=>await ready(id,parent)&&await store.canRetireChild(id,parent,until)&&await ready(id,parent);
  let delegated=0,native=0;
  await store.pruneRetiredChildren();
  const candidates=await tasks.retentionCandidates(until);
  for(const task of candidates){
    if(delegated>=16)break;
    const {childId:id,parentId:parent}=task;
    if(threadAgent(id)==='codex'||busy(id)||busy(parent)||closing.has(id))continue;
    const stored=await store.findStoredThreadAsync(id);
    // The read above is asynchronous: a session that started meanwhile is not a candidate.
    if(!idle(id,parent)||closing.has(id))continue;
    if(!stored||stored.status==='running'||stored.readOnly||stored.ephemeral)continue;
    if(stored.updatedAt>=until&&(!id.startsWith('zcode-')||!await eligible(id,parent)))continue;
    const meta=store.readAgentMeta(id);
    if(meta?.workflowPeer||meta?.workflowCoordinator)continue;
    try{
      const snapshot=id.startsWith('pi-')?await readPiThreadTokens(id):
        id.startsWith('zcode-')&&meta?.session?await zcodeTokenSnapshot(meta.session,undefined,meta.tokens):
        id.startsWith('antigravity-')?await agyWorkerCall<AgyTokens>('readAgyThreadTokens',[id]):null;
      if(snapshot?.total!=null)await ledger.combineAsync(id,snapshot);
      else await ledger.syncDelegated([id]);
      if(!(await ready(id,parent))||closing.has(id))continue;
      closing.add(id);
      try{if(await tasks.retireTask(task,until,days,store.retentionFile()))delegated++;}
      finally{closing.delete(id);}
    }catch(error){console.warn('[retention] skipped delegated child',id,(error as Error).message);}
  }
  await store.pruneRetiredChildren();
  const children=await metadataWorkerCall<NativeChild[]>('retentionInventory',[cutoff]);
  // Bound the number of native operations and rotate skipped entries.
  const offset=Math.floor(now/3600000)*12%Math.max(1,children.length);
  for(const child of [...children.slice(offset),...children.slice(0,offset)].slice(0,12)){
    const {id,parent,file,archived,size,mtime}=child;
    if(busy(id)||busy(parent)||closing.has(id)||store.retiredChild(id)||tasks.linked(id)||tasks.descendants(id).length)continue;
    closing.add(id);
    try{
      const snapshot=await readTokenSnapshot(file);
      if(!snapshot?.info.total_token_usage)continue;
      ledger.relate(id,parent);
      await ledger.recordSnapshotAsync(id,snapshot);
      const current=await stat(file);
      if(current.size!==size||current.mtimeMs!==mtime||!await eligible(id,parent))continue;
      const body={ids:[id],source:'subagent'};
      if(!archived){
        // Moving the rollout invalidates its index path. Delete only on a
        // later sweep after the archived copy has also been fully indexed.
        await client.managementRequest('/api/sessions/change',{...body,action:'archive'},30000);
        continue;
      }
      const preview=await client.managementRequest('/api/sessions/delete-preview',body,30000);
      const only=preview.affected?.[0];
      if(!preview.planId||preview.affected?.length!==1||only?.id!==id||!only.isSubagent||!only.archived||
        only.pinned||only.activity!=='idle'||only.logBytes!==size||!(only.updatedAt*1000<cutoff)||!await eligible(id,parent))continue;
      const check=await stat(file);
      if(check.size!==size||check.mtimeMs!==mtime||!await eligible(id,parent))continue;
      const result=await client.managementRequest('/api/sessions/change',{...body,action:'delete',planId:preview.planId},30000);
      if(result.results?.some((r:{id:string;ok:boolean})=>r.id===id&&r.ok)&&await store.retireChild(id,parent))native++;
    }catch(error){console.warn('[retention] skipped native child',id,(error as Error).message);}
    finally{closing.delete(id);}
  }
  await store.pruneRetiredChildren();
  return {delegated,native};
}

export function registerSubagentRetention(app:FastifyInstance,port:RetentionPort){
  const route='/api/mobile-management/statistics/subagent-retention';
  app.get(route,async()=>({days:await port.store.retentionDaysAsync()}));
  app.post(route,async(request,reply)=>{
    if(!await requireAdminOrPairedDevice(request,reply,{message:'需要管理员权限才能修改子代理保留天数'}))return;
    const body=z.object({days:z.number().int().min(1).max(3650)}).strict().safeParse(request.body);
    if(!body.success)return reply.code(400).send({error:'请输入 1 到 3650 之间的整数天数'});
    await port.store.setRetentionDays(body.data.days);
    return body.data;
  });
  // A benchmark or test copy may still point at the user's live console.
  if(path.resolve(appHome())!==path.join(os.homedir(),'.codex-mobile-control')||
    path.resolve(codexHome())!==path.join(os.homedir(),'.codex'))return;
  let running:Promise<void>|undefined;
  const tick=()=>{
    if(running)return;
    running=sweepSubagents(port).then(counts=>{app.log.info(counts,'subagent retention');})
      .catch(error=>app.log.warn({err:error},'subagent retention')).finally(()=>{running=undefined;});
  };
  let timer:NodeJS.Timeout;
  const first=setTimeout(()=>{
    timer=setInterval(tick,3600000).unref();
    tick();
  },3600000-Date.now()%3600000).unref();
  app.addHook('onClose',async()=>{clearTimeout(first);clearInterval(timer);await running;});
}
