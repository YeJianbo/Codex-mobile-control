import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {CrossHarnessTasks} from '../dist/services/crossHarnessTasks.js';
import {HuddleDelivery} from '../dist/services/huddleDelivery.js';

// Isolated live-session peer fixture: two gateway-hosted ordinary sessions
// (pi + claude) in one project exchange messages through the durable mailbox
// without any new turn being started, plus grant budget/revocation,
// recipient acknowledgement, restart read-back and live->task mail.
// No real model is contacted: every harness call is the mock below.

const home=mkdtempSync(path.join(tmpdir(),'cross-harness-peer-live-'));
const file=path.join(home,'peer-live.sqlite');
const projectA=path.join(home,'project-a'),projectB=path.join(home,'project-b');
for(const directory of [projectA,projectB])mkdirSync(directory,{recursive:true});

const A={sessionId:'pi-11111111-1111-4111-8111-111111111111',agent:'pi',model:'pi::test-a',name:'Alpha',projectPath:projectA,running:true,canSteer:false,files:['docs/peer-contract.md']};
const J={sessionId:'pi-88888888-8888-4888-8888-888888888888',agent:'pi',model:'pi::test-j',name:'Juliett',projectPath:projectA,running:true,canSteer:false,files:['docs/peer-contract.md']};
const B={sessionId:'claude-22222222-2222-4222-8222-222222222222',agent:'claude',model:'claude::test-b',name:'Bravo',projectPath:projectA,running:true,canSteer:false};
const C={sessionId:'pi-33333333-3333-4333-8333-333333333333',agent:'pi',model:'pi::test-c',name:'Charlie',projectPath:projectB,running:true,canSteer:false};
const D={sessionId:'pi-44444444-4444-4444-8444-444444444444',agent:'pi',model:'pi::test-d',name:'Idle',projectPath:projectA,running:false,canSteer:false};
const E={sessionId:'codex-55555555-5555-4555-8555-555555555555',agent:'codex',model:'codex::test-e',name:'Echo',projectPath:projectB,running:true,canSteer:true};
const F={sessionId:'zcode-66666666-6666-4666-8666-666666666666',agent:'zcode',model:'zcode::test-f',name:'Foxtrot',projectPath:projectB,running:true,canSteer:true};
const G={sessionId:'pi-77777777-7777-4777-8777-777777777777',agent:'pi',model:'pi::test-g',name:'Golf',projectPath:projectB,running:true,canSteer:true};
const sessions=[A,B,C,D,E,F];

const receipts=new Map(),histories=new Map(),runningIds=new Set(),submitted=[],steered=[],published=[];
let sends=0;
const port={
  submit:async command=>{
    submitted.push(command);sends++;
    const child=command.threadId||`task-child-${sends}`;
    receipts.set(command.requestId,{state:'accepted',threadId:child});
    const events=histories.get(child)||[];histories.set(child,events);
    events.push({type:'turn.started',threadId:child,turnId:`turn-${sends}`,requestId:command.requestId,createdAt:new Date().toISOString()});
    runningIds.add(child);
  },
  receipt:async id=>receipts.get(id),
  requestThread:()=>undefined,
  events:async id=>histories.get(id)||[],
  running:id=>runningIds.has(id),
  steer:async(threadId,text,requestId)=>{
    steered.push({threadId,text,requestId});
    return {delivery:'guide'};
  },
  allowsUnattributedStart:()=>false,
  interrupt:async()=>{},
  relate:()=>{},
  publishEvent:event=>published.push(event),
  liveSessions:()=>sessions,
};
const finishTurn=async(task,service)=>{
  const child=task.childId,events=histories.get(child)||[];
  const start=events.filter(event=>event.type==='turn.started').at(-1);
  if(start&&!events.some(event=>event.type==='turn.completed'&&event.turnId===start.turnId)){
    events.push({type:'message.delta',threadId:child,turnId:start.turnId,itemId:'answer',text:'done',textComplete:true,createdAt:new Date().toISOString()});
    events.push({type:'turn.completed',threadId:child,turnId:start.turnId,status:'completed',createdAt:new Date().toISOString()});
  }
  runningIds.delete(child);
  return service.inspect(task.id);
};

let tasks=new CrossHarnessTasks(file,port);
try{
  // A thread id the trusted host does not list is nobody, however spelled.
  await assert.rejects(tasks.peerHistory('pi-forged'),/不是由网关管理的子任务或网关托管活动会话/);
  await assert.rejects(tasks.peerSend('pi-forged',{targetTaskId:B.sessionId,text:'x'}),/不是由网关管理的子任务或网关托管活动会话/);

  // Discovery: only running, authorized participants, safe fields only.
  const liveForA=tasks.peerLiveTargets(A.sessionId);
  const bTarget=liveForA.find(row=>row.sessionId===B.sessionId);
  assert.ok(bTarget,'the running same-project ordinary session is discoverable');
  assert.equal(bTarget.scope,'same-project');assert.equal(bTarget.canReceive,'mailbox');assert.equal(bTarget.running,true);
  assert.equal('projectPath' in bTarget,false,'the live projection carries no project paths');
  assert.equal(bTarget.participantId,B.sessionId);
  assert.equal(liveForA.some(row=>row.sessionId===D.sessionId),false,'an idle session is not actively discoverable');
  assert.equal(liveForA.some(row=>row.sessionId===C.sessionId),false,'another project without a grant is invisible');
  assert.equal((await tasks.peerTargets(A.sessionId)).some(row=>row.taskId===B.sessionId&&row.kind==='session'),true,'legacy discovery gains the live session');
  const whole=tasks.peerLiveProjection();
  assert.deepEqual(whole.map(row=>row.sessionId).sort(),[A,B,C,E,F].map(row=>row.sessionId).sort(),'the local projection lists every running hosted session');

  // Mailbox send: queued durably, no submit, no steer, sender is the bound
  // session even when the input tries to name someone else.
  const sent=await tasks.peerSend(A.sessionId,{targetTaskId:B.sessionId,text:'请确认接口字段',clientRequestId:'live-1',senderTaskId:C.sessionId});
  assert.equal(sent.message.state,'inboxed','a mailbox row is inboxed at insert, releasing its transport slot');assert.equal(sent.message.deliveryMode,'mailbox');assert.equal(sent.duplicate,false);
  assert.equal(published.filter(event=>event.threadId===B.sessionId&&event.itemId===`peer-message:${sent.message.messageId}`).length,1,'mailbox arrival publishes one realtime event');
  assert.equal(sent.message.senderTaskId,A.sessionId);
  assert.equal(sends,0,'a mailbox delivery must not start a turn');assert.equal(steered.length,0);
  const replay=await tasks.peerSend(A.sessionId,{targetTaskId:B.sessionId,text:'请确认接口字段',clientRequestId:'live-1'});
  assert.equal(replay.duplicate,true);assert.equal(replay.message.messageId,sent.message.messageId);
  await assert.rejects(tasks.peerSend(A.sessionId,{targetTaskId:B.sessionId,text:'不同内容',clientRequestId:'live-1'}),/请求 ID 已用于其他 peer 消息/);

  // The recipient reads the mailbox inside its own running turn.
  const bHistory=await tasks.peerHistory(B.sessionId);
  const incoming=bHistory.find(row=>row.messageId===sent.message.messageId);
  assert.equal(incoming.direction,'incoming');assert.equal(incoming.senderTaskId,A.sessionId);
  assert.equal(incoming.text,'请确认接口字段');assert.equal(incoming.state,'inboxed');
  assert.equal((await tasks.peerHistory(A.sessionId)).find(row=>row.messageId===sent.message.messageId).direction,'outgoing');
  // Neither a plain history read nor the management activity surface marks
  // the recipient's mail read; only the recipient's explicit read does.
  await tasks.peerActivityFor(B.sessionId);
  assert.equal((await tasks.peerHistory(B.sessionId)).find(row=>row.messageId===sent.message.messageId).state,'inboxed','management reads never mark read');
  const explicitlyRead=(await tasks.peerHistory(B.sessionId,20,{markRead:true})).find(row=>row.messageId===sent.message.messageId);
  assert.equal(explicitlyRead.state,'read');assert.ok(explicitlyRead.readAt,'an explicit recipient read stamps readAt');
  assert.equal((await tasks.peerHistory(A.sessionId)).find(row=>row.messageId===sent.message.messageId).state,'read','the sender sees the recipient read state');

  // An inboxed mailbox message is already readable, so it can be answered.
  const reply=await tasks.peerSend(B.sessionId,{targetTaskId:A.sessionId,text:'字段确认如下',replyTo:sent.message.messageId,clientRequestId:'live-reply-1'});
  assert.equal(reply.message.state,'inboxed');assert.equal(reply.message.depth,1);assert.equal(sends,0);

  // More than six bidirectional mailbox messages: inboxed rows release the
  // transport slot, so the pair keeps exchanging without any new turn.
  for(let i=0;i<4;i++){
    assert.equal((await tasks.peerSend(A.sessionId,{targetTaskId:B.sessionId,text:`往返 A${i}`,clientRequestId:`roundtrip-a-${i}`})).message.state,'inboxed');
    assert.equal((await tasks.peerSend(B.sessionId,{targetTaskId:A.sessionId,text:`往返 B${i}`,clientRequestId:`roundtrip-b-${i}`})).message.state,'inboxed');
  }
  await tasks.peerTick();
  assert.equal(sends,0,'eight mailbox messages started no turn');
  assert.equal((await tasks.peerHistory(A.sessionId)).find(row=>row.messageId===reply.message.messageId).text,'字段确认如下');

  // Boundaries: idle target, foreign project without a grant, self.
  await assert.rejects(tasks.peerSend(A.sessionId,{targetTaskId:D.sessionId,text:'x'}),/尚未运行/);
  await assert.rejects(tasks.peerSend(A.sessionId,{targetTaskId:C.sessionId,text:'x'}),/跨项目需要本机授权/);
  await assert.rejects(tasks.peerSend(A.sessionId,{targetTaskId:A.sessionId,text:'x'}),/不能向自己/);

  // Per-session proof: the host mints one proof per session; possession of
  // session A's proof must not authenticate session B, and an ordinary
  // session without any proof gets no peer access at all.
  const proofA=await tasks.issuePeerProof(A.sessionId);
  const proofB=await tasks.issuePeerProof(B.sessionId);
  assert.notEqual(proofA,proofB);
  assert.equal(await tasks.issuePeerProof(A.sessionId),proofA,'issuance is stable per session while the gateway lives');
  assert.equal(await tasks.verifyPeerProof(A.sessionId,proofA),true);
  assert.equal(await tasks.verifyPeerProof(B.sessionId,proofA),false,"session A's proof swapped onto session B must fail");
  assert.equal(await tasks.verifyPeerProof(A.sessionId,proofB),false);
  assert.equal(await tasks.verifyPeerProof(A.sessionId,''),false);
  assert.equal(await tasks.verifyPeerProof(A.sessionId,undefined),false);
  assert.equal(await tasks.peerProofRequired(A.sessionId),true,'ordinary live sessions are strict');
  await tasks.assertPeerProof(A.sessionId,proofA);
  await assert.rejects(()=>tasks.assertPeerProof(B.sessionId,proofA),/会话证明/);
  await assert.rejects(()=>tasks.assertPeerProof(B.sessionId,undefined),/会话证明/,'no proof means no ordinary-mailbox access');
  await assert.rejects(()=>tasks.issuePeerProof('bad id with spaces'),/无效/);

  // Activity read for the console surface: newest first, capped, labelled.
  const activity=await tasks.peerActivityFor(B.sessionId,100);
  assert.ok(activity.messages.length<=24,'activity history is capped at 24');
  const activityRow=activity.messages.find(row=>row.messageId===sent.message.messageId);
  assert.equal(activityRow.senderLabel,'Alpha');assert.equal(activityRow.targetLabel,'Bravo');
  assert.equal(activityRow.text,'请确认接口字段');
  assert.equal(await tasks.peerActivityFor('pi-99999999-9999-4999-8999-999999999999'),undefined,'unknown sessions have no activity');

  // Pi extension carries the proof as a header over the real gateway module:
  // a fake loopback gateway captures it, and the tool result never leaks it.
  {
    const {createServer}=await import('node:http');
    const {mkdtempSync:mkHome,writeFileSync}=await import('node:fs');
    const gatewayHome=mkHome(path.join(tmpdir(),'cross-harness-peer-proof-home-'));
    const seenHeaders=[],seenRequests=[];
    const gateway=createServer((req,res)=>{
      seenHeaders.push(req.headers);
      const chunks=[];req.on('data',chunk=>chunks.push(chunk));req.on('end',()=>{
        const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):undefined;
        seenRequests.push({method:req.method,url:req.url,body});
        const reply=req.url.includes('/huddle/declare-role')?{agent:{agentId:A.sessionId,role:'实现'}}
          :req.url.includes('/huddle/discover-agents')?{agents:[{agentId:B.sessionId,role:'审查'}]}
          :req.url.includes('/huddle/read-handoff')?{handoff:{handoffId:'handoff-1',text:'交接内容'}}
          :{targets:[],messages:[]};
        res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(reply));
      });
    });
    await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));
    writeFileSync(path.join(gatewayHome,'server.json'),JSON.stringify({token:'test-token',port:gateway.address().port}));
    const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME;
    const previousChild=process.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID;
    const previousProof=process.env.CODEX_MOBILE_CONTROL_PEER_PROOF;
    const previousAskParent=process.env.CODEX_MOBILE_CONTROL_ASK_PARENT;
    process.env.CODEX_MOBILE_CONTROL_HOME=gatewayHome;
    process.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID=A.sessionId;
    process.env.CODEX_MOBILE_CONTROL_PEER_PROOF=proofA;
    process.env.CODEX_MOBILE_CONTROL_ASK_PARENT='1';
    try{
      const {default:piPeerExtension}=await import('../dist/services/piPeerExtension.js');
      const tools=new Map();
      piPeerExtension({registerTool:tool=>tools.set(tool.name,tool)});
      assert.deepEqual([...tools.keys()].sort(),['cross_harness_ask_parent','cross_harness_peer_history','cross_harness_peer_send','cross_harness_peers','declare_role','discover_agents','huddle_me','publish_event','read_handoff','send_peer_message']);
      const peersResult=await tools.get('cross_harness_peers').execute('call-1',{},undefined);
      assert.equal(seenHeaders.at(-1)['x-peer-session-proof'],proofA,'the Pi extension presents the injected proof as a header');
      assert.equal(tools.get('cross_harness_peers').parameters.properties.includeIdle.type,'boolean','Pi discovery exposes includeIdle');
      assert.equal(tools.get('cross_harness_peer_history').parameters.properties.markRead.type,'boolean','Pi history exposes markRead');
      assert.match(tools.get('cross_harness_peer_send').description,/忙时.*不打断.*自然空闲.*ask.*tell 达到设定条数后合并唤醒/);
      assert.match(tools.get('send_peer_message').description,/忙时.*不打断.*自然空闲.*ask.*tell 达到设定条数后合并唤醒/);
      await tools.get('cross_harness_peers').execute('call-1b',{query:' Bravo ',limit:5,includeIdle:false},undefined);
      assert.equal(seenRequests.at(-1).url,`/api/cross-harness/peer/targets?childId=${A.sessionId}&query=Bravo&limit=5&includeIdle=0`,'Pi discovery options reach the gateway endpoint');
      assert.equal(JSON.stringify(peersResult).includes(proofA),false,'the proof never appears in tool output or parameters');
      // Huddle tools forward to the agent-bus entry under the same binding:
      // injected childId in the body, proof only as a header, same results.
      const declared=await tools.get('declare_role').execute('call-huddle-1',{role:' 实现 ',childId:'forged-child'},undefined);
      assert.deepEqual(JSON.parse(declared.content[0].text),{agent:{agentId:A.sessionId,role:'实现'}});
      assert.equal(seenRequests.at(-1).url,'/api/cross-harness/huddle/declare-role');
      assert.deepEqual(seenRequests.at(-1).body,{childId:A.sessionId,role:'实现'},'Pi declare_role sends the injected child and a trimmed role, never a caller-named sender');
      assert.equal(seenHeaders.at(-1)['x-peer-session-proof'],proofA);
      assert.equal(JSON.stringify(declared).includes(proofA),false);
      const discovered=await tools.get('discover_agents').execute('call-huddle-2',{},undefined);
      assert.deepEqual(JSON.parse(discovered.content[0].text),{agents:[{agentId:B.sessionId,role:'审查'}]});
      assert.equal(seenRequests.at(-1).url,'/api/cross-harness/huddle/discover-agents');
      assert.deepEqual(seenRequests.at(-1).body,{childId:A.sessionId});
      const handoff=await tools.get('read_handoff').execute('call-huddle-3',{handoffId:'handoff-1'},undefined);
      assert.deepEqual(JSON.parse(handoff.content[0].text),{handoff:{handoffId:'handoff-1',text:'交接内容'}});
      assert.equal(seenRequests.at(-1).url,'/api/cross-harness/huddle/read-handoff');
      assert.deepEqual(seenRequests.at(-1).body,{childId:A.sessionId,handoffId:'handoff-1'});
      assert.equal(seenHeaders.at(-1)['x-peer-session-proof'],proofA,'huddle calls carry the same proof header as peer calls');
      delete process.env.CODEX_MOBILE_CONTROL_PEER_PROOF;
      await tools.get('cross_harness_peer_history').execute('call-2',{limit:5},undefined);
      assert.equal(seenHeaders.at(-1)['x-peer-session-proof'],undefined,'without an injected proof no header is invented');
      assert.equal(seenRequests.at(-1).url,`/api/cross-harness/peer/history?childId=${A.sessionId}&limit=5`,'Pi history preview omits markRead by default');
      await tools.get('cross_harness_peer_history').execute('call-2b',{limit:5,markRead:true},undefined);
      assert.equal(seenRequests.at(-1).url,`/api/cross-harness/peer/history?childId=${A.sessionId}&limit=5&markRead=1`,'explicit recipient read forwards markRead=1');
    }finally{
      if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
      if(previousChild===undefined)delete process.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID;else process.env.CODEX_MOBILE_CONTROL_PEER_CHILD_ID=previousChild;
      if(previousProof===undefined)delete process.env.CODEX_MOBILE_CONTROL_PEER_PROOF;else process.env.CODEX_MOBILE_CONTROL_PEER_PROOF=previousProof;
      if(previousAskParent===undefined)delete process.env.CODEX_MOBILE_CONTROL_ASK_PARENT;else process.env.CODEX_MOBILE_CONTROL_ASK_PARENT=previousAskParent;
      gateway.close();rmSync(gatewayHome,{recursive:true,force:true});
    }
  }

  // Restart: a fresh service over the same file reads the mailbox back, and
  // a drain pass still starts no turn for mailbox rows. A historical
  // mailbox row still stored as 'queued' migrates to 'inboxed' on open.
  tasks.close();
  {
    const legacyDb=new DatabaseSync(file);
    legacyDb.prepare("INSERT INTO peer_messages(id,roundId,senderTaskId,senderChildId,targetTaskId,targetChildId,replyTo,parentId,projectPath,text,fingerprint,deliveryPolicy,deliveryMode,depth,state,createdAt) VALUES('legacy-mailbox-1','legacy-round-1',?,?,?,?,NULL,?,?,?,?,?,?,0,'queued',?)")
      .run(A.sessionId,A.sessionId,B.sessionId,B.sessionId,'live:'+A.sessionId,projectA,'历史邮箱消息','legacy-fingerprint','{}','mailbox','2026-01-01T00:00:00.000Z');
    legacyDb.close();
  }
  tasks=new CrossHarnessTasks(file,port);
  await tasks.peerTick();
  assert.equal(sends,0,'mailbox rows never become turns after restart');
  const legacy=(await tasks.peerHistory(B.sessionId)).find(row=>row.messageId==='legacy-mailbox-1');
  assert.equal(legacy.state,'inboxed','historical queued mailbox rows migrate to inboxed');
  assert.equal(legacy.deliveredAt,'2026-01-01T00:00:00.000Z','migration stamps the inbox time from the row');
  const afterRestart=(await tasks.peerHistory(B.sessionId)).find(row=>row.messageId===sent.message.messageId);
  assert.equal(afterRestart.state,'read');assert.equal(afterRestart.deliveryMode,'mailbox');
  assert.equal((await tasks.peerHistory(A.sessionId)).find(row=>row.messageId===reply.message.messageId).depth,1);
  assert.equal(await tasks.verifyPeerProof(A.sessionId,proofA),true,'proof hashes survive restart so a still-running session keeps its proof');
  await assert.rejects(()=>tasks.assertPeerProof(B.sessionId,proofA),/会话证明/,'a swapped proof still fails after restart');

  // Existing peer grants link two live sessions across the project boundary;
  // revocation fails queued mail and closes discovery.
  const grantAC=await tasks.addPeerGrant({firstTaskId:A.sessionId,secondTaskId:C.sessionId,maxMessages:1});
  const cTarget=tasks.peerLiveTargets(A.sessionId).find(row=>row.sessionId===C.sessionId);
  assert.equal(cTarget.scope,'grant');assert.equal(cTarget.grantId,grantAC.id);assert.equal(cTarget.crossProject,true);
  assert.equal(tasks.peerLiveTargets(B.sessionId).some(row=>row.sessionId===C.sessionId),false,'the grant is pair-scoped, not project-wide');
  const cross=await tasks.peerSend(A.sessionId,{targetTaskId:C.sessionId,text:'跨项目核对',clientRequestId:'grant-1'});
  assert.equal(cross.message.grantId,grantAC.id);assert.equal(cross.message.deliveryMode,'mailbox');
  assert.equal((await tasks.peerHistory(C.sessionId)).find(row=>row.messageId===cross.message.messageId).text,'跨项目核对');
  await assert.rejects(
    tasks.peerSend(C.sessionId,{targetTaskId:A.sessionId,text:'超出显式授权预算'}),
    /这对跨项目子任务已达到本次通信上限/,
    'an explicit grant maxMessages=1 still rejects the second message in either direction',
  );

  const grantAE=await tasks.addPeerGrant({firstTaskId:A.sessionId,secondTaskId:E.sessionId,maxMessages:5});
  const doomed=await tasks.peerSend(A.sessionId,{targetTaskId:E.sessionId,text:'将被撤销',clientRequestId:'revoke-1'});
  assert.equal(doomed.message.deliveryMode,'mailbox','a grant never authorizes steering');
  await tasks.revokePeerGrant(grantAE.id);
  assert.equal((await tasks.peerHistory(E.sessionId)).find(row=>row.messageId===doomed.message.messageId).state,'failed','revocation fails unread grant mail');
  assert.equal(await tasks.claimPeerMail(E.sessionId),undefined);
  assert.deepEqual(await tasks.peerHistory(E.sessionId,1,{messageId:doomed.message.messageId,markRead:true}),[]);
  assert.equal(tasks.peerLiveTargets(A.sessionId).some(row=>row.sessionId===E.sessionId),false);
  await assert.rejects(tasks.peerSend(A.sessionId,{targetTaskId:E.sessionId,text:'撤销后'}),/跨项目需要本机授权/);
  assert.equal((await tasks.readPeerGrantMessages(grantAE.id,10)).length,1,'the revoked exchange remains readable for local review');

  // A grant permits mailbox delivery even when the host can steer. Injection
  // and the recipient's explicit read are distinct acknowledgements.
  sessions.push(G);
  const grantAG=await tasks.addPeerGrant({firstTaskId:A.sessionId,secondTaskId:G.sessionId,maxMessages:5});
  const granted=await tasks.peerSend(A.sessionId,{targetTaskId:G.sessionId,text:'请核对字段',clientRequestId:'mail-1'});
  assert.equal(granted.message.deliveryMode,'mailbox');
  assert.equal(granted.message.grantId,grantAG.id);
  await tasks.peerTick();
  const messageId=granted.message.messageId;
  const claim=await tasks.claimPeerMail(G.sessionId);
  assert.deepEqual(claim.ids,[messageId]);
  assert.equal(await tasks.confirmPeerMail(F.sessionId,claim.claim),false);
  assert.equal(await tasks.confirmPeerMail(G.sessionId,claim.claim),true);
  assert.equal(await tasks.claimPeerMail(G.sessionId),undefined);
  const gView=(await tasks.peerHistory(G.sessionId,1,{messageId}))[0];
  assert.equal(gView.state,'inboxed');assert.equal(gView.deliveryState,'injected');
  assert.equal((await tasks.peerHistory(G.sessionId,1,{messageId,markRead:true}))[0].state,'read');
  assert.equal((await tasks.peerInboxSummary(G.sessionId)).unread,0);

  const grantAF=await tasks.addPeerGrant({firstTaskId:A.sessionId,secondTaskId:F.sessionId,maxMessages:5});
  await tasks.peerSend(A.sessionId,{targetTaskId:F.sessionId,text:'认领后撤销',clientRequestId:'mail-2'});
  const pendingClaim=await tasks.claimPeerMail(F.sessionId);
  await tasks.revokePeerGrant(grantAF.id);
  assert.equal(await tasks.confirmPeerMail(F.sessionId,pendingClaim.claim),false);
  assert.equal(await tasks.claimPeerMail(F.sessionId),undefined);
  assert.equal(steered.length,0);assert.equal(sends,0);

  // Mixed direction: an ordinary live->task peer send also defaults to the
  // mailbox (inboxed + realtime event, no new turn, no directory claim).
  const task=await tasks.create({id:randomUUID(),parentId:'live-parent',projectPath:projectA,model:'zcode::test',text:'task work',name:'Task'});
  // Historical child-task path stays compatible: no proof is required.
  assert.equal(await tasks.peerProofRequired(task.childId),false);
  await tasks.assertPeerProof(task.childId,undefined);
  const taskActivity=await tasks.peerActivityFor(task.id);
  assert.ok(taskActivity!==undefined&&taskActivity.sessionId===task.childId,'activity resolves a task participant by task id too');
  await finishTurn(task,tasks);
  const before=sends;
  const toTask=await tasks.peerSend(A.sessionId,{targetTaskId:task.id,text:'请接着处理',clientRequestId:'live-to-task-1'});
  assert.equal(toTask.message.deliveryMode,'mailbox','ordinary peer sends to a child task default to mailbox');
  assert.equal(toTask.message.state,'inboxed');
  await tasks.peerTick();
  assert.equal(sends,before,'mailbox delivery to a task starts no new turn');
  assert.equal(published.filter(event=>event.threadId===task.childId&&event.itemId===`peer-message:${toTask.message.messageId}`).length,1,'task mailbox arrival publishes one realtime event');
  assert.equal((await tasks.peerHistory(A.sessionId)).find(row=>row.messageId===toTask.message.messageId).state,'inboxed');
  const taskIncoming=(await tasks.peerHistory(task.childId)).find(row=>row.messageId===toTask.message.messageId);
  assert.equal(taskIncoming.direction,'incoming');assert.equal(taskIncoming.state,'inboxed');
  // The task recipient can read and reply from its own next turn.
  const taskReply=await tasks.peerSend(task.childId,{targetTaskId:A.sessionId,text:'已读，继续处理',replyTo:toTask.message.messageId,clientRequestId:'task-reply-1'});
  assert.equal(taskReply.message.state,'inboxed');assert.equal(taskReply.message.depth,1);assert.equal(sends,before);

  // Huddle group grant: two child tasks with different parents in ONE
  // project communicate on the same-project message scope alone, and the
  // console cross-project grant still refuses same-project pairs. The
  // group grant the agent bus creates on a human-confirmed join remains
  // as pair bookkeeping/review metadata; it no longer gates in-project
  // sends (cross-project pairs still need a real grant).
  const huddleA=await tasks.create({id:randomUUID(),parentId:'huddle-parent-a',projectPath:projectA,model:'zcode::test',text:'Huddle A',name:'HuddleA',writablePaths:['.'],approval:'auto'});
  const huddleB=await tasks.create({id:randomUUID(),parentId:'huddle-parent-b',projectPath:projectA,model:'zcode::test',text:'Huddle B',name:'HuddleB',writablePaths:['.'],approval:'auto'});
  await finishTurn(huddleA,tasks);await finishTurn(huddleB,tasks);
  // Same-project pairs of different parents communicate freely now; the
  // group grant below only adds quota/review bookkeeping, it is not the
  // authorization gate for an in-project pair anymore.
  const noGrant=await tasks.peerSend(huddleA.childId,{targetTaskId:task.id,text:'跨父同项目直发'});
  assert.equal(noGrant.message.state,'inboxed','an ordinary task->task send lands in the mailbox');
  assert.equal(noGrant.message.deliveryMode,'mailbox');
  await assert.rejects(()=>tasks.addPeerGrant({firstTaskId:huddleA.id,secondTaskId:huddleB.id,maxMessages:2}),/不同项目/,'the console grant still refuses same-project pairs');
  const huddleGrant=await tasks.addHuddlePeerGrant({firstTaskId:huddleA.childId,secondTaskId:huddleB.id,maxMessages:1});
  assert.equal(huddleGrant.created,true,'group grant creation reports a new row even when addressed by session id');
  assert.equal((await tasks.addHuddlePeerGrant({firstTaskId:huddleA.id,secondTaskId:huddleB.id,maxMessages:1})).created,false,'re-joining reuses the pair grant instead of minting a second');
  assert.equal((await tasks.addHuddlePeerGrant({firstTaskId:huddleA.id,secondTaskId:huddleB.id,maxMessages:1})).grant.id,huddleGrant.grant.id);
  const huddleSent=await tasks.peerSend(huddleA.childId,{targetTaskId:huddleB.childId,text:'组内交接',clientRequestId:'huddle-grant-1'});
  assert.equal(huddleSent.message.grantId,undefined,'an in-project pair keeps its historical path: the group grant row does not re-scope it');
  assert.equal(huddleSent.message.targetTaskId,huddleB.id);
  await tasks.peerTick();
  assert.equal((await tasks.peerHistory(huddleB.childId)).find(row=>row.messageId===huddleSent.message.messageId).state,'inboxed');
  const overGrantQuota=await tasks.peerSend(huddleB.childId,{targetTaskId:huddleA.id,text:'无配额门'});
  assert.equal(overGrantQuota.message.state,'inboxed','no grant quota gates an in-project pair');
  await finishTurn(huddleB,tasks);
  await tasks.peerTick();
  assert.equal((await tasks.peerHistory(huddleA.childId)).find(row=>row.messageId===overGrantQuota.message.messageId).state,'inboxed');
  await tasks.revokePeerGrant(huddleGrant.grant.id);
  const afterRevoke=await tasks.peerSend(huddleA.childId,{targetTaskId:huddleB.id,text:'撤销后'});
  assert.equal(afterRevoke.message.state,'inboxed','revoking the redundant group grant does not block in-project messaging');
  assert.equal((await tasks.readPeerGrantMessages(huddleGrant.grant.id,10)).length,0,'in-project messages are not recorded under the group grant');

  // Workflow synthetic ids (workflow:<runId>:<nodeId>, the agent id Huddle
  // discovery returns for a node) resolve to the node's task, but the
  // authorization stays run-scoped: the same run sends, another run and an
  // unbound node do not.
  const wfRun='huddle-wf-run-1';
  await tasks.intendWorkflowStep({runId:wfRun,nodeId:'n1',requestId:'huddle-wf-req-1',projectPath:projectA,model:'zcode::test',permission:'auto',title:'Node1'});
  const wfFirst=await tasks.bindWorkflowStep({runId:wfRun,nodeId:'n1',requestId:'huddle-wf-req-1',threadId:'wf-thread-1'});
  await tasks.intendWorkflowStep({runId:wfRun,nodeId:'n2',requestId:'huddle-wf-req-2',projectPath:projectA,model:'zcode::test',permission:'auto',title:'Node2'});
  const wfSecond=await tasks.bindWorkflowStep({runId:wfRun,nodeId:'n2',requestId:'huddle-wf-req-2',threadId:'wf-thread-2'});
  await tasks.intendWorkflowStep({runId:'huddle-wf-run-2',nodeId:'n1',requestId:'huddle-wf-req-3',projectPath:projectA,model:'zcode::test',permission:'auto',title:'Other'});
  const wfOther=await tasks.bindWorkflowStep({runId:'huddle-wf-run-2',nodeId:'n1',requestId:'huddle-wf-req-3',threadId:'wf-thread-3'});
  await tasks.intendWorkflowStep({runId:wfRun,nodeId:'n3',requestId:'huddle-wf-req-4',projectPath:projectA,model:'zcode::test',permission:'auto',title:'Later'});
  assert.ok(wfFirst&&wfSecond&&wfOther,'workflow fixtures bind to their gateway thread ids');
  const wfSent=await tasks.peerSend('wf-thread-1',{targetTaskId:`workflow:${wfRun}:n2`,text:'同 run 交接'});
  assert.equal(wfSent.message.targetTaskId,wfSecond.taskId,'the synthetic node id resolves to the bound node task');
  assert.equal((await tasks.peerTargets('wf-thread-1'))[0].taskId,wfSecond.taskId,'same-workflow targets rank first in discovery');
  await tasks.peerTick();
  // Delivery to a workflow node waits for its own turn boundary (the guide /
  // follow-up paths are covered by workflow-peer-runs.test.mjs); acceptance
  // into the same pipeline with the resolved node task is what matters here.
  assert.equal((await tasks.peerHistory('wf-thread-2')).find(row=>row.messageId===wfSent.message.messageId)?.state,'queued');
  const crossRun=await tasks.peerSend('wf-thread-1',{targetTaskId:'workflow:huddle-wf-run-2:n1',text:'跨 run 同项目'});
  assert.equal(crossRun.message.state,'inboxed','another workflow run in the same project is addressable as a mailbox target');
  assert.equal(crossRun.message.deliveryMode,'mailbox');
  assert.equal(crossRun.message.targetTaskId,wfOther.taskId);
  await assert.rejects(tasks.peerSend('wf-thread-1',{targetTaskId:`workflow:${wfRun}:n3`,text:'未绑定'}),/不存在/,'an unbound node has no task to address yet');

  // Workflow generation getter for the agent bus: unknown runs answer
  // undefined (never a guessed 1), a live run reads 1, reopen increments.
  assert.equal(tasks.workflowRunGeneration('huddle-no-such-run'),undefined);
  assert.equal(tasks.workflowRunGeneration(wfRun),1);
  const genRun='huddle-wf-gen-run';
  await tasks.intendWorkflowStep({runId:genRun,nodeId:'g1',requestId:'huddle-wf-gen-1',projectPath:projectA,model:'zcode::test',permission:'auto',title:'Gen'});
  assert.equal(tasks.workflowRunGeneration(genRun),1);
  assert.equal((await tasks.reopenWorkflowRun(genRun,{retryId:'huddle-wf-gen-retry-1'})).generation,2);
  assert.equal(tasks.workflowRunGeneration(genRun),2,'reopen advances the generation read_handoff checks against');

  // Live projection carries the session id on task entries too, so consumers
  // need no task->childId reverse lookup. The preserved host path starts
  // the running round this check needs (ordinary peer mail starts none).
  await tasks.peerSendFromHost({targetTaskId:task.id,text:'成员投影用运行轮次',clientRequestId:'projection-running-1'});
  await tasks.peerTick();
  const taskTarget=tasks.peerLiveTargets(A.sessionId).find(row=>row.taskId===task.id);
  assert.ok(taskTarget,'the running task target is in the live projection');
  assert.equal(taskTarget.sessionId,task.childId);
  assert.equal(taskTarget.participantId,task.id);

  // Host/human sender: the same durable queue, idempotency, pending cap and
  // delivery drain as agent senders, under the fixed host participant (there
  // is no HTTP route to this entry).
  const hostSent=await tasks.peerSendFromHost({targetTaskId:B.sessionId,text:'协作台人类消息',clientRequestId:'host-1'});
  assert.equal(hostSent.message.senderTaskId,'host');
  assert.equal(hostSent.message.state,'inboxed');assert.equal(hostSent.message.deliveryMode,'mailbox');assert.equal(hostSent.duplicate,false);
  const hostReplay=await tasks.peerSendFromHost({targetTaskId:B.sessionId,text:'协作台人类消息',clientRequestId:'host-1'});
  assert.equal(hostReplay.duplicate,true);assert.equal(hostReplay.message.messageId,hostSent.message.messageId);
  await assert.rejects(tasks.peerSendFromHost({targetTaskId:B.sessionId,text:'不同内容',clientRequestId:'host-1'}),/请求 ID 已用于其他/);
  const hostIncoming=(await tasks.peerHistory(B.sessionId)).find(row=>row.messageId===hostSent.message.messageId);
  assert.equal(hostIncoming.direction,'incoming');assert.equal(hostIncoming.senderTaskId,'host');
  assert.equal((await tasks.peerActivityFor(B.sessionId,24)).messages.find(row=>row.messageId===hostSent.message.messageId).senderLabel,'人类操作者');
  await assert.rejects(tasks.peerSendFromHost({targetTaskId:'no-such-target',text:'x'}),/不存在/);
  await assert.rejects(tasks.peerSendFromHost({targetTaskId:D.sessionId,text:'x'}),/尚未运行/,'host sends keep the target liveness checks');
  const hostReply=await tasks.peerSendFromHost({targetTaskId:B.sessionId,text:'回复你的确认',replyTo:reply.message.messageId});
  assert.equal(hostReply.message.depth,reply.message.depth+1,'a host reply quotes a target-sent message and advances depth');
  await assert.rejects(tasks.peerSendFromHost({targetTaskId:B.sessionId,text:'引用无效',replyTo:sent.message.messageId}),/回复引用/,'a host reply cannot quote a message from someone else');
  await finishTurn(huddleB,tasks);
  const beforeHostTask=sends;
  const hostToTask=await tasks.peerSendFromHost({targetTaskId:huddleB.id,text:'人类指派复核',clientRequestId:'host-task-1'});
  await tasks.peerTick();
  assert.equal(sends,beforeHostTask+1,'a host message to a task lands through the ordinary follow-up round');
  assert.equal((await tasks.peerHistory(huddleB.childId)).find(row=>row.messageId===hostToTask.message.messageId).state,'delivered');
  assert.match(submitted.at(-1).text,/人类操作者（协作台群聊）/);
  const hostToWf=await tasks.peerSendFromHost({targetTaskId:`workflow:${wfRun}:n2`,text:'人类查看节点'});
  assert.equal(hostToWf.message.targetTaskId,wfSecond.taskId);
  assert.equal(hostToWf.message.senderTaskId,'host');
  for(let i=0;i<4;i++)await tasks.peerSendFromHost({targetTaskId:B.sessionId,text:`排队 ${i}`});
  // Inboxed host mail releases the transport slot; queued follow-ups still
  // keep the per-pair pending ceiling of six.
  const pastSix=await tasks.peerSendFromHost({targetTaskId:B.sessionId,text:'超六续发'});
  assert.equal(pastSix.message.state,'inboxed');
  for(let i=0;i<6;i++){
    const pending=await tasks.peerSendFromHost({targetTaskId:huddleB.id,text:`在途 ${i}`});
    assert.equal(pending.message.state,'queued');
  }
  await assert.rejects(tasks.peerSendFromHost({targetTaskId:huddleB.id,text:'第七个在途'}),/双方之间排队中的 peer 消息过多/,'six queued rows still fill the per-pair pending cap');

  // Discovery shaping: many idle historical tasks never flood one call.
  // Active participants rank first, idle continuable ones follow (most
  // recent first), the default page caps at 20, includeIdle:false drops
  // idle entirely, and a query still searches the full history.
  for(let i=0;i<25;i++){
    const bulk=await tasks.create({id:randomUUID(),parentId:'bulk-parent',projectPath:projectA,model:'zcode::test',text:`Bulk ${i}`,name:`Bulk${String(i).padStart(2,'0')}`});
    await finishTurn(bulk,tasks);
  }
  sessions.push(J);
  const browsed=await tasks.peerTargets(A.sessionId);
  assert.equal(browsed.length,20,'the default peer target page is capped');
  assert.equal(browsed[0].taskId,J.sessionId,'shared-file overlap ranks before other active participants');
  assert.equal(browsed[0].running,true,'active participants rank first');
  const firstIdle=browsed.findIndex(row=>row.running===false);
  assert.ok(firstIdle>0&&browsed.slice(0,firstIdle).every(row=>row.running===true),'idle continuable participants follow the active tier');
  assert.equal((await tasks.peerTargets(A.sessionId,{limit:2})).length,2);
  assert.ok((await tasks.peerTargets(A.sessionId,{includeIdle:false})).every(row=>row.running===true),'includeIdle:false drops idle participants');
  const searched=await tasks.peerTargets(A.sessionId,{query:'bulk07'});
  assert.equal(searched.length,1,'history search finds an idle participant by name');
  assert.equal(searched[0].name,'Bulk07');assert.equal(searched[0].running,false);

  const hosted={sessionId:'antigravity-99999999-9999-4999-8999-999999999999',agent:'antigravity',projectPath:projectA,running:true,canSteer:false};
  sessions.push(hosted);
  const wakeTexts=[];
  let receiptLost=true;
  const hostedDelivery=new HuddleDelivery({
    claimPeerMail:(...args)=>tasks.claimPeerMail(...args),
    reservePeerWake:(...args)=>tasks.reservePeerWake(...args),
    async confirmPeerMail(...args){
      if(receiptLost){receiptLost=false;throw Error('fixture: lost wake receipt');}
      return tasks.confirmPeerMail(...args);
    },
    finishPeerMail:(...args)=>tasks.finishPeerMail(...args),
  },{
    available:()=>true,busy:()=>false,
    hosted:{completed:()=>true,wake:async(_id,_claim,text)=>{wakeTexts.push(text);}},
  });
  try {
    await tasks.peerSend(A.sessionId,{kind:'ask',targetTaskId:hosted.sessionId,text:'first hosted wake'});
    const wake=()=>hostedDelivery.deliverHosted(hosted.sessionId,()=>false);
    await assert.rejects(wake(),/fixture: lost wake receipt/);
    await wake();
    assert.equal(wakeTexts.length,1);
    await tasks.peerSend(A.sessionId,{kind:'ask',targetTaskId:hosted.sessionId,text:'independent hosted wake'});
    await wake();
    assert.equal(wakeTexts.length,2);
    assert.match(wakeTexts[1],/independent hosted wake/);
    assert.doesNotMatch(wakeTexts[1],/first hosted wake/);
  } finally {
    hostedDelivery.close();
  }

  console.log('cross-harness live-session mailbox, grant, acknowledgement and restart rules: ok');
}finally{
  await tasks.close();rmSync(home,{recursive:true,force:true});
}
