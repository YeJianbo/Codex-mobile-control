import fs from 'node:fs';
import {writeSync} from 'node:fs';
import path from 'node:path';
import {warmZcodeKeyring} from './services/zcodeAccount.js';
import {AgentHostServer,randomHostToken} from './services/agentHostProtocol.js';
import {HostPeerProofIssuer} from './services/huddleSubagents.js';
import {closeAllPiRpc,piPoolCanRetire} from './services/piRpc.js';
import {appHome} from './services/paths.js';
import {threadAgent} from './services/agentProtocol.js';
import type {EventHub} from './services/eventHub.js';

// Only a catalog-initiated ZCode host needs this local preparation. The
// account reader joins the same promise and still checks the current files.
const zcodeCatalogHost=process.argv[2]==='--zcode-catalog'&&process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE==='zcode'&&process.env.CODEX_MOBILE_CONTROL_AGENTS==='zcode';
if(zcodeCatalogHost){
  void warmZcodeKeyring().catch(()=>{});
  void import('./services/zcodeShared.js').then(m=>m.warmSharedZcodeCatalog()).catch(()=>{});
}
const [{AgentSessions},{StateStore}]=await Promise.all([import('./services/agentSessions.js'),import('./services/stateStore.js')]);
const version=String((JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')) as {version?:string}).version||'');
// The host forwards events to the gateway; only its consumer writes the ring.
const store=StateStore.forAgentHost();
await store.load();
let server:AgentHostServer;
const hub={publish(event:unknown){server.publish(event);}} as unknown as EventHub;
const agents=new AgentSessions(store,hub);
if(zcodeCatalogHost)void agents.models().catch(()=>{});
// Per-session peer proofs are minted here, in the process that actually
// launches Pi/ZCode sessions: the gateway only verifies. Both sides share
// the peer_proofs table in the gateway's cross-harness.sqlite (WAL), keyed
// by the host-determined thread id, so concurrent scoped hosts issuing for
// their own sessions never collide. An older deployed host without this
// wiring simply issues nothing; its in-flight rounds are untouched and its
// ordinary sessions regain strict peer access only after the host is
// replaced (never by killing a running turn).
const peerProofs=new HostPeerProofIssuer(path.join(appHome(),'cross-harness.sqlite'));
agents.peerProofIssuer=childId=>peerProofs.issue(childId);
agents.onThreadCreated=async(requestId,threadId)=>{server.threadCreated(requestId,threadId);};
const running=()=>agents.ownedThreadIds().filter(id=>threadAgent(id)!=='codex');
const methods:Record<string,(params:unknown[])=>Promise<unknown>>={
  validate:async([model,id])=>{await agents.validate(model as string|undefined,id as string|undefined);},
  models:async([refresh])=>agents.models(refresh===true),
  backends:async([viaPublic])=>agents.backends(viaPublic===true),
  pickerCatalog:async([refresh,viaPublic,scope])=>agents.pickerCatalog(refresh===true,viaPublic===true,{piOnly:scope==='pi'||scope==='dispatch:pi'}),
  officialModels:async([agent,refresh])=>agents.officialModels(agent as 'claude'|'antigravity',refresh===true),
  health:async([refresh,viaPublic])=>agents.health(refresh===true,viaPublic===true),
  usage:async([id,agent,model,meta])=>agents.usage(id as string,agent as never,model as string|undefined,meta as Parameters<typeof agents.usage>[3]),
  steer:async([id,text,images,files,requestId,permission,model,effort,options])=>agents.steer(id as string,text as string,images as never,files as never,requestId as string|undefined,permission as string|undefined,model as string|undefined,effort as string|undefined,options as {noPreempt?:boolean}|undefined),
  settings:async([id])=>agents.settings(id as string),
  deepseekSteerable:async([id])=>agents.deepseekSteerable(id as string),
  interruptDesktop:async([id])=>{
    if(typeof id!=='string'||!id)throw Error('缺少要停止的会话');
    await agents.handle({type:'turn.interrupt',threadId:id});
  },
  handle:async([command])=>{await agents.handle(command);},
  interruptExpected:async([id,turnId])=>{
    if(typeof id!=='string'||typeof turnId!=='string'||!id||!turnId)throw Error('缺少要停止的会话或轮次');
    await agents.handle({type:'turn.interrupt',threadId:id,expectedTurnId:turnId});
  },
  resume:async([id])=>{await agents.resume(id as string);},
  control:async([id,operation])=>agents.control(id as string,operation as Parameters<typeof agents.control>[1]),
  resolveApproval:async([id,decision])=>{await agents.resolveApproval(id as string,decision as 'accept'|'decline');},
  answerQuestions:async([id,answers])=>{await agents.answerQuestions(id as string,answers as never);},
  // Native interactions of turns whose send this host owns: ZCode routes them
  // back here, and the gateway forwards them to the phone.
  askQuestionsPublic:async([id,input])=>agents.askQuestionsPublic(id as string,input),
  approveToolCallPublic:async([id,params])=>agents.approveToolCallPublic(id as string,params),
  forget:async([id])=>{await agents.forget(id as string);},
};
server=new AgentHostServer(randomHostToken(),version,async(method,params)=>{
  const handler=methods[method];if(!handler)throw Error(`执行器不支持 ${method}`);
  return handler(params);
},running,()=>{});
try{
  // ZCode runtime state belongs to its native shared backend, including desktop turns.
  // A scoped host must not reset another host's persisted tasks during startup.
  // Desktop DSH turns outlive this host. Their status comes from native history;
  // scanning every native log here would delay the host's control listener.
  for(const thread of store.threads.filter(item=>!process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE&&((store.readAgentMeta(item.id)?.hostScope??'')==='')&&threadAgent(item.id)!=='codex'&&threadAgent(item.id)!=='zcode'&&!item.id.startsWith('claude-desktop-')&&!(threadAgent(item.id)==='deepseek'&&!store.readAgentMeta(item.id)?.subagentPolicy)&&item.status==='running')){
    await store.upsertThread({id:thread.id,status:'interrupted'});
    server.publish({type:'turn.completed',threadId:thread.id,status:'interrupted'});
  }
  await server.listen();
}catch(error){
  await agents.close().catch(()=>{});
  throw error;
}
let idleSince=Date.now();
setInterval(()=>{
  // A disconnected request can still be preparing a turn. Check the
  // live owner sets even if its thread has not reached the store yet.
  if(server.clients||server.processing||agents.ownedThreadIds().length
    ||agents.hasPendingInteractions
    ||!piPoolCanRetire(server.superseded)){idleSince=Date.now();return;}
  if(Date.now()-idleSince>(process.env.CODEX_MOBILE_CONTROL_AGENT_HOST_SCOPE?60000:120000))void shutdown(0,true);
},30000).unref();
let closing=false;
async function shutdown(code:number,idle=false){
  if(closing)return;closing=true;
  if(idle)server.close(); // Stop admissions before awaiting any cleanup.
  try{writeSync(2,`[agent-host-exit] ${new Date().toISOString()} pid=${process.pid} code=${code}\n`);}catch{}
  await peerProofs.close();
  await agents.close().catch(()=>{});
  if(!idle)server.close();
  await closeAllPiRpc();
  await store.flushEventsAsync();
  store.close();
  process.exit(code);
}
process.on('SIGTERM',()=>void shutdown(0));
process.on('SIGINT',()=>void shutdown(0));
