// Vendored copy of server/scripts/dsh-mobile-bridge.mjs for the packaged
// desktop shell: when no native DSH Host is running, the shell spawns a
// trusted local web-profile Host with this plugin inserted via --patch
// (see native-host.mjs). NativeDshHost prefers the live server copy in a
// checkout; keep the wire surface identical when either side changes.
//
// DeepSeek Harness in-process bridge for the mobile gateway (P1 minimal loop).
//
// Loaded by a DSH profile patch (see docs/dsh-mobile-bridge.md). It runs inside
// the DSH host process, so it sees the same live agents, approvals and
// questions the desktop UI sees, and it never competes for a session write
// lock: every session operation goes through the host `sessionController`
// service (cold resume, attachments, requestId idempotency and gap detection
// are the controller's own contracts).
//
// Host contracts verified against @deepseek-ai 0.2.0-rc.2 sources:
// - `webServer` service with `register({kind:'prefix',...})`; plain prefix
//   routes bypass the /api cookie fence, so this bridge enforces loopback +
//   Bearer token itself.
// - `sessionController` (dsh-api-session-controller): list/create/page/follow/
//   prompt/cancel. Profiles without it (e.g. `acp`) get explicit 501 errors
//   from every session endpoint; there is no fallback to a second Agent API.
// - `approval/request` and `user-questions/request` are Agent-scoped Cordis
//   waterfalls. dsh-api-remotes registers a non-prepend listener that forwards
//   them to the browser, so this bridge registers with {prepend:true} and races
//   `next()` against the mobile answer: the first valid answer wins; the other
//   end observes the outcome through the durable approval/asked+decided pair
//   and user-questions projection events carried by follow().
import {randomBytes,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name='cmc-dsh-bridge';
export const inject=['webServer'];

const BRIDGE_VERSION=9;
const LOOPBACK=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);
const MAX_BODY=128*1024*1024;
// Bounded per-client SSE queue: durable events are small, assistant deltas are
// frequent. A client this far behind is closed; its reconnect gets a fresh
// follow snapshot with a gap-free cursor.
const MAX_PENDING=512;

const bridgeHome=()=>process.env.CMC_DSH_BRIDGE_HOME||path.join(os.homedir(),'.codex-mobile-control','dsh-bridge');

class BridgeUnavailable extends Error{
  constructor(message){super(message);this.status=501;this.code='bridge/host-profile';}
}

export function apply(ctx){
  const token=randomBytes(32).toString('hex');
  const dir=bridgeHome();
  fs.mkdirSync(dir,{recursive:true});
  // One endpoint file per host pid: parallel DSH hosts never overwrite or
  // delete each other's live endpoints; cleanup only removes our own file.
  const endpointFile=path.join(dir,`endpoint-${process.pid}.json`);

  let controller=null;
  let sessionAgents=null;
  let permissionPresets=null;
  let commands=null;
  let goals=null;
  let settingsSvc=null;
  let settingsControllerSvc=null;
  const requireController=()=>{
    if(!controller)throw new BridgeUnavailable('sessionController service is unavailable in this host profile; the bridge requires a web/desktop profile host');
    return controller;
  };
  const capabilities=()=>controller?['sessions','models','create','page','follow','prompt','cancel','approval','questions',...(commands?['compact']:[]),...(goals?['goal']:[]),...(settingsSvc?['settings']:[])]:[];
  const requireSettings=()=>{
    if(!settingsSvc)throw new BridgeUnavailable('settings service is unavailable in this host profile');
    return settingsSvc;
  };
  // Field-by-field projection of one redacted descriptor, mirroring the
  // settings-controller's namespaceView: nothing beyond the declared
  // facts rides the wire, and secret values never do (redactSecrets).
  const settingsView=(descriptor)=>({
    ns:String(descriptor.ns),
    autoGenerate:descriptor.autoGenerate,
    schema:descriptor.schema,
    value:descriptor.value,
    ...(descriptor.base===undefined?{}:{base:descriptor.base}),
    ...(descriptor.user===undefined?{}:{user:descriptor.user}),
    applies:descriptor.applies,
    secrets:(descriptor.secrets??[]).map(secret=>({path:[...secret.path],set:secret.set})),
    revision:descriptor.revision,
  });
  const settingsViews=()=>requireSettings().describe({redactSecrets:true}).map(settingsView);
  // Real document availability: the Host's own prepareDocument path must
  // resolve to an existing file. The upstream controller hardcodes
  // hasDocument:true because its provider always owns the profile patch;
  // through this bridge the honest answer additionally requires the
  // patch file to actually be there — otherwise the header action would
  // offer an open that can only fail.
  const settingsDocumentAvailable=async()=>{
    try{
      const svc=requireSettings();
      const docPath=typeof svc.prepareDocument==='function'?await svc.prepareDocument():svc.documentPath;
      return typeof docPath==='string'&&docPath.length>0&&fs.statSync(docPath).isFile();
    }catch{return false;}
  };
  const settingsWriteError=(error)=>{
    if(error&&typeof error==='object'&&error.code==='SETTINGS_CONFLICT'){
      return Object.assign(new Error(error.message),{status:409,code:'settings/conflict',expected:error.expected,actual:error.actual});
    }
    return Object.assign(new Error(error instanceof Error?error.message:String(error)),{status:400,code:'settings/rejected'});
  };
  const validSettingsOps=(ops)=>{
    if(!Array.isArray(ops)||!ops.length||ops.length>50)return false;
    return ops.every(op=>op&&typeof op==='object'&&!Array.isArray(op)
      &&(op.op==='set'||op.op==='unset')
      &&Array.isArray(op.path)&&op.path.length<=8&&op.path.every(part=>typeof part==='string'&&part.length<=128)
      &&(op.op==='unset'||'value' in op));
  };

  const clients=new Map(); // clientId -> client
  const pendingApprovals=new Map();
  const pendingQuestions=new Map();

  const writeEndpoint=()=>{
    const port=ctx.webServer?.port;
    if(!Number.isInteger(port)||port<=0)return false;
    const body=JSON.stringify({url:`http://127.0.0.1:${port}/cmc/dsh`,token,pid:process.pid,version:BRIDGE_VERSION,startedAt:new Date().toISOString()});
    fs.writeFileSync(endpointFile,body,{mode:0o600});
    return true;
  };

  const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
  const readBody=async(req)=>{
    let body='';
    for await(const chunk of req){body+=chunk;if(body.length>MAX_BODY)throw Object.assign(new Error('request body too large'),{status:413});}
    return JSON.parse(body||'{}');
  };
  const remoteStatus=(error)=>{
    const code=error?.code||error?.name||'';
    if(code==='session/writer-held')return 409;
    if(String(code).startsWith('session/')||String(code).startsWith('gateway/'))return 400;
    return 500;
  };

  // ---- SSE plumbing -------------------------------------------------------
  const makeClient=(req,res)=>{
    const clientId=randomUUID();
    const client={clientId,res,follows:new Map(),pending:[],dead:false,draining:false,timer:null};
    const flush=()=>{
      if(client.dead||client.draining||client.pending.length===0)return;
      const frame=client.pending.join('');
      client.pending.length=0;
      let ok=true;
      try{ok=res.write(frame);}catch{ok=false;}
      if(!ok){
        client.draining=true;
        res.once('drain',()=>{client.draining=false;flush();});
      }
    };
    client.send=(event,data)=>{
      if(client.dead)return;
      client.pending.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if(client.pending.length>MAX_PENDING){
        closeClient();
        return;
      }
      flush();
    };
    const closeClient=()=>{
      if(client.dead)return;
      client.dead=true;
      for(const stop of client.follows.values())stop.abort();
      client.follows.clear();
      if(client.timer)clearInterval(client.timer);
      clients.delete(clientId);
      try{res.end();}catch{}
    };
    client.close=closeClient;
    client.timer=setInterval(()=>{try{res.write(': ping\n\n');}catch{closeClient();}},15000);
    req.on('close',closeClient);
    res.on('error',closeClient);
    clients.set(clientId,client);
    return client;
  };
  const broadcast=(event,data)=>{for(const client of clients.values())client.send(event,data);};

  const attachSession=(client,sessionId)=>{
    if(!sessionId||typeof sessionId!=='string')throw Object.assign(new Error('sessionId is required'),{status:400});
    if(client.follows.has(sessionId))return{ok:true,clientId:client.clientId,attached:true,duplicate:true};
    requireController();
    const stopFollow=new AbortController();
    client.follows.set(sessionId,stopFollow);
    (async()=>{
      try{
        const stream=requireController().follow({address:{kind:'session',sessionId},assistantStream:true},stopFollow.signal);
        for await(const frame of stream){
          if(stopFollow.signal.aborted)break;
          if(frame.type==='snapshot'){
            client.send('session.snapshot',{sessionId,header:frame.header,cursor:frame.cursor,records:frame.records,hasMore:frame.hasMore,projections:frame.projections,assistantStream:frame.assistantStream});
          }else if(frame.type==='event'){
            client.send('session.event',{sessionId,event:frame.event});
          }else if(frame.type==='assistant-stream'){
            client.send('assistant.stream',{sessionId,frame:frame.frame});
          }
        }
      }catch(error){
        if(!stopFollow.signal.aborted){
          // follow() throws gateway/internal on a seq gap by contract; the
          // client must re-attach to get a fresh snapshot cursor.
          client.send('session.gap',{sessionId,message:error instanceof Error?error.message:String(error)});
        }
      }finally{
        if(client.follows.get(sessionId)===stopFollow)client.follows.delete(sessionId);
      }
    })();
    return{ok:true,clientId:client.clientId,attached:true};
  };

  // ---- approval / user-questions waterfalls (prepend, race both ends) ------
  // Race the request signal without leaving a listener behind when another
  // racer settles first (the signal usually fires much later, on turn teardown).
  const abortRace=(signal,onAbort)=>{
    let settle;
    const promise=new Promise(resolve=>{settle=resolve;});
    if(!signal)return {promise,cleanup(){}};
    const listener=()=>settle(onAbort());
    signal.addEventListener('abort',listener,{once:true});
    return {promise,cleanup(){signal.removeEventListener('abort',listener);}};
  };

  ctx.on('approval/request',async(req,next)=>{
    const requestId=randomUUID();
    const sessionId=req?.agent?.session?.id??req?.agent?.id;
    let answerMobile;
    const mobile=new Promise(resolve=>{answerMobile=resolve;});
    const payload={requestId,sessionId,toolName:req?.toolName,callId:req?.callId,reason:req?.reason};
    const entry={answerMobile,settled:false,sessionId,payload};
    pendingApprovals.set(requestId,entry);
    broadcast('approval.requested',payload);
    const aborted=abortRace(req?.signal,()=>'cancelled');
    try{
      // Outcome vocabulary is the host's own: allowed-once|rejected|cancelled|
      // unavailable; anything else is normalized to unavailable by the host.
      return await Promise.race([Promise.resolve().then(()=>next()),mobile,aborted.promise]);
    }finally{
      aborted.cleanup();
      entry.settled=true;
      pendingApprovals.delete(requestId);
      broadcast('approval.resolved',{requestId,sessionId});
    }
  },{prepend:true});

  ctx.on('user-questions/request',async(req,next)=>{
    const requestId=randomUUID();
    const sessionId=req?.agent?.session?.id??req?.agent?.id;
    let answerMobile;
    const mobile=new Promise(resolve=>{answerMobile=resolve;});
    const payload={requestId,sessionId,questions:req?.questions,callId:req?.wait?.callId};
    const entry={answerMobile,settled:false,sessionId,payload};
    pendingQuestions.set(requestId,entry);
    broadcast('question.requested',payload);
    const aborted=abortRace(req?.signal,()=>({__aborted:true}));
    try{
      const outcome=await Promise.race([Promise.resolve().then(()=>next()),mobile,aborted.promise]);
      if(outcome?.__aborted)throw Object.assign(new Error('question aborted'),{name:'UserQuestionError',code:'ASK_ABORTED'});
      return outcome;
    }finally{
      aborted.cleanup();
      entry.settled=true;
      pendingQuestions.delete(requestId);
      broadcast('question.resolved',{requestId,sessionId});
    }
  },{prepend:true});

  // ---- HTTP routes --------------------------------------------------------
  const handler=async(req,res)=>{
    const remote=req.socket?.remoteAddress||'';
    if(!LOOPBACK.has(remote)){res.writeHead(403);res.end();return;}
    if(req.headers.authorization!==`Bearer ${token}`){json(res,401,{ok:false,error:'unauthorized'});return;}
    const url=new URL(req.url||'/',`http://${req.headers.host||'127.0.0.1'}`);
    const route=url.pathname.slice('/cmc/dsh'.length)||'/';
    try{
      if(route==='/'||route==='/state'){
        json(res,200,{ok:true,pid:process.pid,version:BRIDGE_VERSION,capabilities:capabilities()});
        return;
      }
      if(route==='/sessions'){
        const listed=await requireController().list({},AbortSignal.timeout(30000));
        json(res,200,{ok:true,items:listed?.items??[]});
        return;
      }
      if(route==='/models'&&req.method==='GET'){
        const catalog=await requireController().modelCatalog();
        json(res,200,{ok:true,...catalog});
        return;
      }
      if(route==='/session/owner'&&req.method==='POST'){
        requireController();
        const input=await readBody(req);
        json(res,200,{ok:true,live:!!sessionAgents.get(input.sessionId)});
        return;
      }
      if(route==='/session/model'&&req.method==='POST'){
        const input=await readBody(req);
        const result=await requireController().selectModel({sessionId:input.sessionId,provider:input.provider,model:input.model,reasoningEffort:input.reasoningEffort});
        json(res,200,{ok:true,...result});
        return;
      }
      if(route==='/session/control'&&req.method==='POST'){
        const input=await readBody(req);
        if(typeof input.sessionId!=='string'||!['compact','goal'].includes(input.kind)||input.objective!==undefined&&(typeof input.objective!=='string'||!input.objective.trim()||input.objective.length>200000)||input.status!==undefined&&!['active','paused','complete'].includes(input.status)){
          json(res,400,{ok:false,error:'invalid session control'});return;
        }
        if(input.kind==='compact'&&!commands||input.kind==='goal'&&!goals)throw new BridgeUnavailable('native session control service is unavailable');
        const found=await requireController().resolveAgent(input.sessionId);
        if('error' in found)throw found.error;
        const agent=found.agent;
        if(input.kind==='goal'){
          const current=goals.get(agent);
          const ref=current?{id:current.id,revision:current.revision}:null;
          if(input.objective!==undefined){
            if(current&&current.phase!=='complete')goals.edit(agent,ref,{objective:input.objective.trim()});
            else goals.create(agent,{objective:input.objective.trim()});
          }else if(input.status!==undefined){
            if(!current){json(res,409,{ok:false,error:'no current goal'});return;}
            if(input.status==='active')goals.resume(agent,ref);
            else if(input.status==='paused')goals.pause(agent,ref);
            else goals.clear(agent,ref);
          }
          json(res,200,{ok:true,goal:goals.get(agent)??null});return;
        }
        if(!commands.list(agent).some(item=>item.name==='compact'))throw new BridgeUnavailable('native command is unavailable: compact');
        const execution=await commands.execute(agent,'/compact',[],AbortSignal.timeout(120000));
        if(execution?.result.kind!=='success')throw Error(execution?.result.text||'native command did not complete');
        json(res,200,{ok:true,result:execution.result});return;
      }
      if(route==='/session/permission'&&req.method==='POST'){
        const input=await readBody(req);
        const preset={ask:'workspace-write',full:'danger-full-access',auto:'auto'}[input.permission];
        if(!preset){json(res,400,{ok:false,error:'invalid permission mode'});return;}
        if(!permissionPresets)throw new BridgeUnavailable('permissionPresets service is unavailable');
        const found=await requireController().resolveAgent(input.sessionId);
        if('error' in found)throw found.error;
        const agent=found.agent;
        const header=agent.session.header;
        if(agent.parentAgent||header?.origin==='subagent'||header?.parentSession||header?.delegationDepth>0){json(res,403,{ok:false,error:'delegated session permissions belong to its parent'});return;}
        permissionPresets.set(agent.session,preset);
        const actual=permissionPresets.current(agent.session);
        if(actual!==preset)throw Error('DSH did not confirm permission preset '+preset);
        json(res,200,{ok:true,permission:input.permission,preset:actual});return;
      }
      if(route==='/settings/describe'&&req.method==='GET'){
        json(res,200,{ok:true,writable:requireSettings().writable!==false,hasDocument:await settingsDocumentAvailable(),namespaces:settingsViews()});
        return;
      }
      if(route==='/settings/mutate'&&req.method==='POST'){
        const input=await readBody(req);
        if(typeof input.ns!=='string'||!input.ns||input.ns.length>128||!validSettingsOps(input.ops)
          ||input.expectedRevision!==undefined&&input.expectedRevision!==null&&(!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0)){
          json(res,400,{ok:false,error:'invalid settings mutation',code:'gateway/bad-request'});return;
        }
        try{
          await requireSettings().mutate(input.ns,input.ops,input.expectedRevision??undefined);
        }catch(error){throw settingsWriteError(error);}
        const view=settingsViews().find(candidate=>candidate.ns===input.ns);
        if(!view)throw Object.assign(new Error(`settings namespace "${input.ns}" was disposed after the mutate`),{status:500,code:'gateway/internal'});
        json(res,200,{ok:true,...view});
        return;
      }
      if(route==='/settings/update'&&req.method==='POST'){
        const input=await readBody(req);
        if(typeof input.ns!=='string'||!input.ns||input.ns.length>128||!input.patch||typeof input.patch!=='object'||Array.isArray(input.patch)
          ||input.expectedRevision!==undefined&&input.expectedRevision!==null&&(!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0)){
          json(res,400,{ok:false,error:'invalid settings update',code:'gateway/bad-request'});return;
        }
        try{
          await requireSettings().update(input.ns,input.patch,input.expectedRevision??undefined);
        }catch(error){throw settingsWriteError(error);}
        const view=settingsViews().find(candidate=>candidate.ns===input.ns);
        if(!view)throw Object.assign(new Error(`settings namespace "${input.ns}" was disposed after the update`),{status:500,code:'gateway/internal'});
        json(res,200,{ok:true,...view});
        return;
      }
      if(route==='/settings/openSettingsDocument'&&req.method==='POST'){
        // The request body is deliberately ignored: the document opened
        // is always the Host's own profile patch (the settings
        // controller's prepareDocument), never a renderer-supplied path.
        await readBody(req).catch(()=>({}));
        if(!settingsControllerSvc)throw new BridgeUnavailable('settingsController service is unavailable in this host profile');
        if(!await settingsDocumentAvailable())throw Object.assign(new Error('settings document is unavailable'),{status:404,code:'settings/document-unavailable'});
        const result=await settingsControllerSvc.openSettingsDocument(AbortSignal.timeout(30000));
        json(res,200,{ok:true,...result});
        return;
      }
      if(route==='/events'){
        res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});
        const client=makeClient(req,res);
        client.send('ready',{clientId:client.clientId,pid:process.pid,version:BRIDGE_VERSION,capabilities:capabilities(),sessionController:controller!==null});
        for(const entry of pendingApprovals.values())if(!entry.settled)client.send('approval.requested',entry.payload);
        for(const entry of pendingQuestions.values())if(!entry.settled)client.send('question.requested',entry.payload);
        return;
      }
      if(route==='/attach'&&req.method==='POST'){
        const input=await readBody(req);
        const client=clients.get(input.clientId);
        if(!client||client.dead){json(res,409,{ok:false,error:'unknown clientId; open /cmc/dsh/events first and use the ready frame clientId'});return;}
        json(res,200,attachSession(client,input.sessionId));
        return;
      }
      if(route==='/detach'&&req.method==='POST'){
        const input=await readBody(req);
        const client=clients.get(input.clientId);
        if(!client){json(res,409,{ok:false,error:'unknown clientId'});return;}
        const stop=client.follows.get(input.sessionId);
        if(stop)stop.abort();
        json(res,200,{ok:true});
        return;
      }
      if(route==='/session/create'&&req.method==='POST'){
        const input=await readBody(req);
        const created=await requireController().create({cwd:input.cwd,sessionId:input.sessionId});
        json(res,200,{ok:true,sessionId:created.sessionId});
        return;
      }
      if(route==='/session/page'&&req.method==='POST'){
        const input=await readBody(req);
        const page=await requireController().page({address:{kind:'session',sessionId:input.sessionId},throughSeq:input.throughSeq,beforeSeq:input.beforeSeq,maxMessages:input.maxMessages},AbortSignal.timeout(30000));
        json(res,200,{ok:true,records:page.records,hasMore:page.hasMore});
        return;
      }
      if(route==='/prompt'&&req.method==='POST'){
        const input=await readBody(req);
        const text=String(input.text||'');
        const content=input.content??[{type:'text',text}];
        if(!Array.isArray(content)||!content.length||content.some(part=>!part||!['text','image'].includes(part.type)||part.type==='text'&&typeof part.text!=='string'||part.type==='image'&&(typeof part.mediaType!=='string'||typeof part.data!=='string'))){json(res,400,{ok:false,error:'invalid message content'});return;}
        const requestId=typeof input.requestId==='string'&&input.requestId?input.requestId:randomUUID();
        // Controller contract: a repeated requestId on the same live agent is
        // acknowledged without admitting a second message (idempotent).
        const result=await requireController().prompt({requestId,sessionId:input.sessionId,mode:input.mode==='steer'?'steer':'queue',content,clientTimeZone:input.clientTimeZone},AbortSignal.timeout(120000));
        json(res,200,{ok:true,requestId,result});
        return;
      }
      if(route==='/cancel'&&req.method==='POST'){
        const input=await readBody(req);
        // cancel() is synchronous on the controller, but a wedged host must not
        // hold the gateway's turn.interrupt forever: cap it like every other
        // session endpoint (30s, aligned with the client's own timeout).
        let timer;
        try{
          const result=await Promise.race([
            Promise.resolve().then(()=>requireController().cancel({sessionId:input.sessionId})),
            new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(new Error('cancel timed out'),{status:504})),30000);})
          ]);
          json(res,200,{ok:true,result});
        }finally{clearTimeout(timer);}
        return;
      }
      if(route==='/approval.answer'&&req.method==='POST'){
        const input=await readBody(req);
        const entry=pendingApprovals.get(input.requestId);
        if(!entry){json(res,404,{ok:false,error:'approval request not found or already resolved'});return;}
        if(entry.settled){json(res,409,{ok:false,error:'approval already resolved'});return;}
        const decision=input.decision==='allow'?'allowed-once':input.decision==='reject'?'rejected':null;
        if(!decision){json(res,400,{ok:false,error:'decision must be allow or reject'});return;}
        entry.settled=true;
        broadcast('approval.resolved',{requestId:input.requestId,outcome:decision,source:'mobile'});
        entry.answerMobile(decision);
        json(res,200,{ok:true,outcome:decision});
        return;
      }
      if(route==='/question.answer'&&req.method==='POST'){
        const input=await readBody(req);
        const entry=pendingQuestions.get(input.requestId);
        if(!entry){json(res,404,{ok:false,error:'question request not found or already resolved'});return;}
        if(entry.settled){json(res,409,{ok:false,error:'question already resolved'});return;}
        const answers=Array.isArray(input.answers)?input.answers:[];
        const invalid=answers.some(a=>!a||typeof a.id!=='string'||!Array.isArray(a.selected));
        if(invalid){json(res,400,{ok:false,error:'answers must be [{id,selected[],custom?}] covering every question exactly once'});return;}
        entry.settled=true;
        broadcast('question.resolved',{requestId:input.requestId,source:'mobile'});
        entry.answerMobile({answers});
        json(res,200,{ok:true});
        return;
      }
      json(res,404,{ok:false,error:'not found'});
    }catch(error){
      if(error instanceof SyntaxError){json(res,400,{ok:false,error:'invalid JSON body'});return;}
      const status=error?.status??remoteStatus(error);
      json(res,status,{ok:false,error:error instanceof Error?error.message:String(error),code:error?.code||error?.name||undefined,...(error?.expected!==undefined?{expected:error.expected,actual:error.actual}:{})});
    }
  };

  ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:'/cmc/dsh',handler}),'dsh mobile bridge routes');

  // Root-context listeners receive every Agent-scoped dispatch (dsh-scope
  // filter passes untagged contexts), so one broadcast set covers all agents.
  ctx.on('agent/status',({agent,status})=>{
    const header=agent?.session?.header;
    if(header?.origin==='subagent'||header?.parentSession||header?.delegationDepth>0)return;
    broadcast('agent.status',{sessionId:agent?.session?.id??agent?.id,status});
  });

  // sessionController arrives late in profiles that have it; inject registers
  // a scope that becomes available exactly when the service does. Connected
  // clients get a capabilities frame so they can enable session endpoints
  // without reconnecting.
  ctx.inject(['sessionController','agents'],scope=>{
    controller=scope.sessionController;
    sessionAgents=scope.agents;
    broadcast('capabilities',{capabilities:capabilities(),sessionController:true});
    scope.effect(()=>()=>{controller=null;sessionAgents=null;},'dsh mobile bridge controller handle');
  });
  ctx.inject(['permissionPresets'],scope=>{
    permissionPresets=scope.permissionPresets;
    scope.effect(()=>()=>{permissionPresets=null;},'dsh mobile bridge permission handle');
  });
  ctx.inject(['commands'],scope=>{
    commands=scope.commands;
    scope.effect(()=>()=>{commands=null;},'dsh mobile bridge command handle');
  });
  ctx.inject(['goals'],scope=>{
    goals=scope.goals;
    scope.effect(()=>()=>{goals=null;},'dsh mobile bridge goal handle');
  });
  ctx.inject(['settings'],scope=>{
    settingsSvc=scope.settings;
    broadcast('capabilities',{capabilities:capabilities()});
    scope.effect(()=>()=>{settingsSvc=null;},'dsh mobile bridge settings handle');
  });
  ctx.inject(['settingsController'],scope=>{
    settingsControllerSvc=scope.settingsController;
    scope.effect(()=>()=>{settingsControllerSvc=null;},'dsh mobile bridge settings controller handle');
  });

  // The listening port is only known after the webserver service initializes.
  if(!writeEndpoint()){
    const timer=setInterval(()=>{if(writeEndpoint())clearInterval(timer);},50);
    timer.unref?.();
    ctx.effect(()=>()=>clearInterval(timer),'dsh mobile bridge endpoint timer');
  }
  ctx.effect(()=>()=>{
    try{fs.rmSync(endpointFile,{force:true});}catch{}
    for(const client of clients.values())client.close();
    for(const entry of pendingApprovals.values())entry.answerMobile('unavailable');
    for(const entry of pendingQuestions.values())entry.answerMobile(undefined);
    pendingApprovals.clear();
    pendingQuestions.clear();
  },'dsh mobile bridge endpoint cleanup');
}
