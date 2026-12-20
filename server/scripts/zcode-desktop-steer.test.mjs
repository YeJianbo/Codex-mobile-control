import test from 'node:test';
import assert from 'node:assert/strict';
import {ZcodeDesktopSteer,holdTurnDefaults,readyRetryDefaults} from '../src/services/zcodeDesktopSteer.ts';
import {submissionFailureKind} from '../src/services/submissionErrors.ts';
// deliver() now keeps an interaction hold alive for the whole turn, and a send
// to a waking runtime retries in place; the mocks here never become ready on
// their own, so shrink both to keep the test process short.
holdTurnDefaults.startWaitMs=60;
holdTurnDefaults.maxMs=150;
holdTurnDefaults.pollMs=20;
readyRetryDefaults.budgetMs=150;
readyRetryDefaults.gapMs=10;
import {zcodeDesktopSteer} from '../src/services/zcodeDesktopSteer.ts';
import {AgentSessions} from '../src/services/agentSessions.ts';
import {withZcodeRuntime} from '../src/services/zcodeRuntime.ts';
import {WebSocketServer} from 'ws';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readZcodeMobileQueueInputs} from '../src/services/zcodeNativeSessions.ts';

const native={sessionId:'sess_real',thread:{id:'zcode_alias',projectPath:'/project'}};
const find=async id=>id===native.thread.id?native:undefined;
const snapshot=status=>({projection:{sessionId:native.sessionId,status,currentTurnId:'turn_1'}});

test('send now promotes only the selected native mobile input and never submits it a second time',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-zcode-send-now-'));
  const previous=process.env.ZCODE_STORAGE_DIR;
  process.env.ZCODE_STORAGE_DIR=root;
  await fs.mkdir(path.join(root,'db'));
  const db=new DatabaseSync(path.join(root,'db','db.sqlite'));
  try{
    db.exec('CREATE TABLE session_input(id TEXT PRIMARY KEY, session_id TEXT, status TEXT, delivery TEXT, payload TEXT)');
    const add=db.prepare("INSERT INTO session_input VALUES (?,?,'admitted','queue',?)");
    const payload=(sourceCommandId,inputOrigin='mobile')=>JSON.stringify({intent:{sourceCommandId,inputOrigin,clientId:'codex-mobile-control',attachmentRefs:['original-image']}});
    add.run('queue_mobile',native.sessionId,payload('mobile'));
    add.run('queue_desktop',native.sessionId,payload('desktop','desktop'));
    add.run('queue_foreign','another_session',payload('foreign'));
    const commands=[];
    const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
      assert.equal(method,'v4/command');
      commands.push(params);
      db.prepare("UPDATE session_input SET status='promoted' WHERE id=?").run(params.payload.queueItemId);
      return {status:'accepted'};
    }),find);
    service.holdTurn=async()=>{};
    assert.deepEqual([...await readZcodeMobileQueueInputs(native.sessionId,['mobile','foreign','desktop'])],[['mobile','admitted']]);
    await assert.rejects(service.sendQueuedNow(native.thread.id,'desktop'),/待发队列/);
    await assert.rejects(service.sendQueuedNow(native.thread.id,'foreign'),/待发队列/);
    assert.deepEqual(await service.sendQueuedNow(native.thread.id,'mobile'),{delivery:'sent'});
    assert.deepEqual(await service.sendQueuedNow(native.thread.id,'mobile'),{delivery:'sent'});
    assert.equal(commands.length,1);
    assert.equal(commands[0].type,'sendQueuedNow');
    assert.deepEqual(commands[0].payload,{queueItemId:'queue_mobile'});
    assert.equal(db.prepare('SELECT payload FROM session_input WHERE id=?').get('queue_mobile').payload,payload('mobile'));
  }finally{
    db.close();
    if(previous===undefined)delete process.env.ZCODE_STORAGE_DIR;else process.env.ZCODE_STORAGE_DIR=previous;
    await fs.rm(path.join(root,'db','db.sqlite'),{force:true});
    await fs.rmdir(path.join(root,'db'));
    await fs.rmdir(root);
  }
});

test('the queue gate reads turn activity from the runtime projection without waking anything',async()=>{
  const read=sessionRead=>async(_cwd,operation)=>operation(async method=>{
    assert.equal(method,'session/read');return sessionRead;});
  // A live turn reports running even when its DB rows have gone quiet.
  const live=new ZcodeDesktopSteer(async()=>{throw Error('runtime must not start for a probe');},find,
    read(snapshot('running')));
  assert.equal(await live.runtimeTurnActive('zcode_alias'),true);
  // Anything else — idle, finished, mismatched session, no runtime — is idle.
  for(const projection of [snapshot('idle'),snapshot('completed'),snapshot('interrupted'),{projection:{sessionId:'other',status:'running',currentTurnId:'turn_1'}}]){
    const service=new ZcodeDesktopSteer(async()=>{throw Error('runtime must not start for a probe');},find,read(projection));
    assert.equal(await service.runtimeTurnActive('zcode_alias'),false,JSON.stringify(projection));
  }
  const offline=new ZcodeDesktopSteer(async()=>null,find,async()=>null);
  assert.equal(await offline.runtimeTurnActive('zcode_alias'),false);
});

test('automatic scheduling distinguishes idle from a probe it could not complete',async()=>{
  // runtimeTurnActive folds a failed probe into "not running". For a queue send
  // that is the safe answer; for starting a turn nobody asked for it is not —
  // an unreachable runtime must read as unknown, not as proof of idle.
  const read=sessionRead=>async(_cwd,operation)=>operation(async method=>{
    assert.equal(method,'session/read');return sessionRead;});
  const running=new ZcodeDesktopSteer(async()=>{throw Error('runtime must not start for a probe');},find,read(snapshot('running')));
  assert.equal(await running.runtimeTurnState('zcode_alias'),'running');
  const idle=new ZcodeDesktopSteer(async()=>{throw Error('runtime must not start for a probe');},find,read(snapshot('idle')));
  assert.equal(await idle.runtimeTurnState('zcode_alias'),'idle');
  // No runtime serves the workspace: a closed desktop cannot be running a turn.
  const offline=new ZcodeDesktopSteer(async()=>null,find,async()=>null);
  assert.equal(await offline.runtimeTurnState('zcode_alias'),'idle');
  // The connection dropped mid-probe: the turn may still be live behind it.
  const dropped=new ZcodeDesktopSteer(async()=>{throw Error('runtime must not start for a probe');},find,async()=>{throw Error('ZCode 共享运行时已关闭');});
  assert.equal(await dropped.runtimeTurnState('zcode_alias'),'unknown');
  // A missing native session is not evidence of an idle turn either.
  const missing=new ZcodeDesktopSteer(async()=>null,async()=>undefined,async()=>null);
  assert.equal(await missing.runtimeTurnState('zcode_alias'),'unknown');
});

test('a send during a running turn merges as a guide instead of parking in the queue',async()=>{
  // 手机发送键在运行中就是"并入当前回复"：投的是 guide 而不是 queue，
  // 否则手机会显示"已发送，等待本轮结束后回答"——用户明确拒绝这个行为。
  const sent=[];
  const running=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return snapshot('running');
    if(method==='session/setModel')return {};
    if(method==='v4/command'&&params.type==='sendText'){
      sent.push(params.payload.requestedDelivery);
      return {status:'accepted',result:{type:'inputAccepted',delivery:'guide',inputId:'mobile-send'}};
    }
    return {};
  }),find,async()=>null);
  assert.deepEqual(await running.deliver('zcode_alias','并入消息',[],[],'mobile-send'),{delivery:'guide'});
  assert.deepEqual(sent,['guide']);
  // An idle session starts right away via the native startNow admission.
  const idle=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async method=>{
    if(method==='session/read')return snapshot('idle');
    return {status:'accepted',result:{type:'inputAccepted',delivery:'startNow',inputId:'mobile-send'}};
  }),find,async()=>null);
  assert.deepEqual(await idle.deliver('zcode_alias','直接发送',[],[],'mobile-send'),{delivery:'startNow'});
});

test("a running turn carries the phone's model pick on the guide, never via setModel",async()=>{
  // session/setModel during a live turn cancels the in-flight model request
  // ("Model request was cancelled.") and the reply vanishes. The pick must ride
  // the message itself as modelSelection.
  const calls=[];let payload;
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    calls.push(method);
    if(method==='session/read')return snapshot('running');
    if(method==='v4/command'&&params.type==='sendText'){payload=params.payload;return {status:'accepted',result:{type:'inputAccepted',delivery:'guide',inputId:'mobile-send'}};}
    return {};
  }),find,async()=>null);
  await service.deliver('zcode_alias','带模型引导',[],[],'mobile-send','zcode::new-provider/GLM-5.3-Flash','max');
  assert.equal(calls.includes('session/setModel'),false,'运行中绝不调用 setModel');
  assert.deepEqual(payload.modelSelection,{providerId:'new-provider',modelId:'GLM-5.3-Flash',options:{reasoningLevel:'max'}});
  assert.equal(payload.requestedDelivery,'guide');
  // No pick → no modelSelection key at all.
  payload=undefined;
  await service.deliver('zcode_alias','无模型',[],[],'mobile-send-2');
  assert.equal(payload.modelSelection,undefined);
});

test('a queue delivery ZCode parked despite an idle session is promoted natively',async()=>{
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return snapshot('idle');
    if(method==='v4/command'&&params.type==='sendText')return {status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:'mobile-send'}};
    if(params.type==='setFollowupMode'||params.type==='setAutoDrain')return {status:'accepted'};
    if(method==='session/events')return {events:[{type:'turn.steerQueued',payload:{delivery:'queue',intent:{sourceCommandId:'mobile-send',admittedDelivery:'queue'}}}]};
    assert.equal(params.type,'sendQueuedNow');
    assert.equal(params.payload.queueItemId,'queue_mobile-send');
    return {status:'accepted'};
  }),find,async()=>null);
  assert.deepEqual(await service.deliver('zcode_alias','排队',[],[],'mobile-send'),{delivery:'startNow'});
});

test('an idle send pins the session to guide followup mode',async()=>{
  // ZCode's admission fallback is config.followupMode==='guide' ? 'guide' :
  // 'queue', and sessions default to queue — that default is what let a stale
  // idle read park a send as 待处理 on a live turn. Pin guide while idle.
  const commands=[];
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return snapshot('idle');
    if(method==='v4/command'){commands.push({type:params.type,payload:params.payload});return {status:'accepted',result:{type:'inputAccepted',delivery:'startNow',inputId:'mobile-send'}};}
    return {};
  }),find,async()=>null);
  assert.deepEqual(await service.deliver('zcode_alias','直接发送',[],[],'mobile-send'),{delivery:'startNow'});
  assert.deepEqual(commands.filter(c=>c.type==='setFollowupMode').map(c=>c.payload),[{mode:'guide'}]);
  // ...and a running send never touches the mode.
  commands.length=0;
  const live=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return snapshot('running');
    if(method==='v4/command'){commands.push({type:params.type,payload:params.payload});return {status:'accepted',result:{type:'inputAccepted',delivery:'guide',inputId:'mobile-send'}};}
    return {};
  }),find,async()=>null);
  assert.deepEqual(await live.deliver('zcode_alias','运行中',[],[],'mobile-send-2'),{delivery:'guide'});
  assert.equal(commands.some(c=>c.type==='setFollowupMode'),false,'运行中不改 followupMode');
});

test('a rejected promotion hands the text back to the child path',async()=>{
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return snapshot('idle');
    if(params.type==='sendText')return {status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:'mobile-send'}};
    if(params.type==='setFollowupMode'||params.type==='setAutoDrain')return {status:'accepted'};
    if(method==='session/events')return {events:[{type:'turn.steerQueued',payload:{delivery:'queue',intent:{sourceCommandId:'mobile-send',admittedDelivery:'queue'}}}]};
    if(params.type==='sendQueuedNow')return {status:'rejected',reasonCode:'busy'};
    assert.equal(params.type,'deleteQueueItem');
    return {status:'accepted'};
  }),find,async()=>null);
  assert.equal(await service.deliver('zcode_alias','排队',[],[],'mobile-send'),undefined);
});

test('a question raised by a gateway-submitted desktop turn reaches the phone',async()=>{
  // Submitting through the runtime transfers session ownership to the gateway,
  // so ZCode's requestUserInput arrives as a reverse RPC. Without a handler the
  // card never appeared and the native call died on its three-minute timeout.
  const asked=[];
  let reverse;
  const service=new ZcodeDesktopSteer(async(_cwd,operation,_sessionId,reverseRequest)=>{
    reverse=reverseRequest;
    return operation(async(method,params)=>{
      if(method==='session/read')return snapshot('running');
      if(params.type==='setAutoDrain')return {status:'accepted'};
      assert.equal(method,'v4/command');
      assert.equal(params.type,'sendText');
      assert.equal(params.payload.requestedDelivery,'guide');
      return {status:'accepted',result:{type:'inputAccepted',delivery:'guide',inputId:'mobile-send'}};
    });
  },find,async()=>null);
  const result=await service.deliver('zcode_alias','发问题前的消息',[],[],'mobile-send',undefined,undefined,{
    ask:async params=>{asked.push(params);return {q0:'我的回答'};},
    approve:async()=>true,
  });
  assert.deepEqual(result,{delivery:'guide'});
  assert.equal(typeof reverse,'function','投递必须挂上反向交互处理');
  // 原生提问 → 手机卡片 → answers 回给运行时。
  const answer=await reverse('interaction/requestUserInput',{questions:[{question:'选哪个？',header:'确认',options:[{label:'A'},{label:'B'}]}]});
  assert.deepEqual(asked,[{questions:[{question:'选哪个？',header:'确认',options:[{label:'A'},{label:'B'}]}]}]);
  assert.deepEqual(answer,{action:'accept',content:{answers:{q0:'我的回答'}}});
  // 用户取消/未答 → cancel，运行时不会拿到伪造答案。
  reverse=undefined;
  await service.deliver('zcode_alias','再来一条',[],[],'mobile-send-2',undefined,undefined,{ask:async()=>null});
  assert.deepEqual(await reverse('interaction/requestUserInput',{prompt:'继续吗？'}),{action:'cancel'});
  // 没有审批处理器时必须安全拒绝，绝不默默放行。
  assert.deepEqual(await reverse('interaction/requestPermission',{toolName:'Bash',input:{command:'ls'}}),{decision:'deny'});
  // 提供审批处理器后，权限请求走同一个反向通道并采纳结果。
  let approved;
  await service.deliver('zcode_alias','第三条',[],[],'mobile-send-3',undefined,undefined,{approve:async params=>{approved=params;return true;}});
  assert.deepEqual(await reverse('interaction/requestPermission',{toolName:'Bash',input:{command:'pwd'}}),{decision:'allow'});
  assert.equal(approved.toolCall.title,'Bash');
  assert.deepEqual(approved.toolCall.rawInput,{command:'pwd'});
});

test('an unreachable runtime keeps the child path and a lost receipt stays uncertain',async()=>{
  const offline=new ZcodeDesktopSteer(async()=>null,find);
  assert.equal(await offline.deliver('zcode_alias','x'),undefined);
  const lost=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async method=>{
    if(method==='session/read')return snapshot('running');
    if(method==='v4/command')return {status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:'mobile-send'}};
    throw Error('connection closed');
  }),find,async()=>null);
  await assert.rejects(lost.deliver('zcode_alias','x',[],[],'mobile-send'),error=>submissionFailureKind(error)==='uncertain');
});

test('a failed native wake keeps the message unsent and manually retryable',async()=>{
  const calls=[];
  const starting=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    calls.push([method,params]);
    if(method==='session/read')return snapshot('idle');
    throw Error('Session runtime is not ready');
  }),find,async()=>null);
  await assert.rejects(starting.deliver('zcode_alias','x',[],[],'mobile-send'),error=>submissionFailureKind(error)==='not_started');
  assert.deepEqual(calls.map(([method])=>method),['session/read','v4/command','session/lifecycle/ensureReady']);
  assert.deepEqual(calls.at(-1)[1],{sessionId:native.sessionId});
});

for(const inactiveError of [Error('Session runtime is not ready'),Object.assign(Error('Session is not active: '+native.sessionId),{code:-32004})]){
test(`a cold projection wakes the native session before sending: ${inactiveError.message}`,async()=>{
  let ready=false;
  const commands=[];
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read'){
      if(!ready)throw inactiveError;
      return snapshot('idle');
    }
    if(method==='session/lifecycle/ensureReady'){
      assert.deepEqual(params,{sessionId:native.sessionId});
      ready=true;
      return {completed:true};
    }
    if(method==='v4/command'&&params.type==='sendText'){
      assert.equal(ready,true);
      commands.push(params.commandId);
      return {status:'accepted',result:{delivery:'startNow'}};
    }
    return {status:'accepted'};
  }),find,async()=>null);
  assert.deepEqual(await service.deliver('zcode_alias','x',[],[],'cold-message'),{delivery:'startNow'});
  assert.deepEqual(commands,['cold-message']);
});
}

test('a send to a waking runtime retries until ready instead of being retained',async()=>{
  // A woken runtime gates commands on startup readiness for up to 30s. The
  // queue's slow auto-retry loop turned that window into minutes of "运行时尚
  // 在启动" — the send must simply wait it out in place.
  let attempts=0,wakes=0;
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return snapshot('idle');
    if(method==='session/lifecycle/ensureReady'){wakes++;return {completed:true};}
    if(method==='v4/command'&&params.type==='sendText'){
      assert.equal(params.commandId,'mobile-send');
      attempts++;
      if(attempts<3)throw Error('Session runtime is not ready');
      return {status:'accepted',result:{type:'inputAccepted',delivery:'startNow',inputId:'mobile-send'}};
    }
    return {};
  }),find,async()=>null);
  assert.deepEqual(await service.deliver('zcode_alias','唤醒中',[],[],'mobile-send'),{delivery:'startNow'});
  assert.equal(attempts,3,'就绪前重试，就绪后放行');
  assert.equal(wakes,1);
});

test('a startNow parked by a live turn is pulled back and merged as a guide',async()=>{
  // The projection read said idle, ZCode admitted the send as a queue item — a
  // live turn was running after all. The send button means merge: delete the
  // parked item and resend as a guide instead of letting it queue.
  const sends=[],deleted=[];let reads=0;
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return ++reads===1?snapshot('idle'):snapshot('running');
    if(method==='session/events')return {events:[{type:'turn.steerQueued',payload:{delivery:'queue',intent:{sourceCommandId:'mobile-send',admittedDelivery:'queue'}}}]};
    if(method==='v4/command'){
      if(params.type==='sendText'){sends.push(params.payload.requestedDelivery);return {status:'accepted',result:{type:'inputAccepted',delivery:sends.length===1?'queue':'guide',inputId:'x'}};}
      if(params.type==='deleteQueueItem'){deleted.push(params.payload.queueItemId);return {status:'accepted'};}
      return {status:'accepted'};
    }
    return {};
  }),find,async()=>null);
  assert.deepEqual(await service.deliver('zcode_alias','误判空闲',[],[],'mobile-send'),{delivery:'guide'});
  assert.deepEqual(sends,['startNow','guide']);
  assert.deepEqual(deleted,['queue_mobile-send']);
});

test('a merged guide restores the native queue drain interrupted by it',async()=>{
  const commands=[];
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return snapshot('running');
    if(method==='v4/command'){commands.push({type:params.type,payload:params.payload});return {status:'accepted',result:{type:'inputAccepted',delivery:'guide',inputId:'x'}};}
    return {};
  }),find,async()=>null);
  assert.deepEqual(await service.deliver('zcode_alias','引导自检',[],[],'mobile-send'),{delivery:'guide'});
  assert.deepEqual(commands.filter(c=>c.type==='setAutoDrain').map(c=>c.payload),[{autoDrain:true}]);
  assert.equal(commands.filter(c=>c.type==='sendText').length,1);
});

test('stopping a waking runtime waits for readiness',async()=>{
  let attempts=0,stopped=false;
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async method=>{
    if(method==='session/read')return stopped?snapshot('idle'):snapshot('running');
    if(method==='session/stop'){attempts++;if(attempts<2)throw Error('Session runtime is not ready');stopped=true;return {};}
    return {};
  }),find,async()=>null);
  await service.stop('zcode_alias','turn_1');
  assert.equal(attempts,2,'stop 在就绪前重试而不是报错');
});

test('desktop steer targets the native session on its original runtime',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'zcode-steer-images-')),previous=process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  t.after(async()=>{if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previous;await fs.rm(home,{recursive:true,force:true});});
  await fs.mkdir(path.join(home,'uploads'));const imageId='32769334-d8d9-4b48-a0d7-d10ebd48a590.png';
  await fs.writeFile(path.join(home,'uploads',imageId),Buffer.from([1,2,3]));
  const calls=[];
  const runtime=async(cwd,operation)=>{
    assert.equal(cwd,'/project');
    return operation(async(method,params)=>{
      calls.push({method,params});
      return method==='session/read'?snapshot('running'):{status:'accepted',result:{delivery:'guide'}};
    });
  };
  const service=new ZcodeDesktopSteer(runtime,find);
  assert.equal(await service.canSteer('zcode_alias'),true);
  await service.steer('zcode_alias','fixture',[{id:imageId,name:'photo.png'}]);
  // The guide's merge pauses ZCode's native queue drain; steer restores it.
  assert.deepEqual(calls.map(call=>call.method),['session/read','session/read','v4/command','v4/command']);
  const command=calls.filter(call=>call.params.type==='sendText').at(-1).params;
  assert.equal(command.sessionId,'sess_real');assert.equal(command.payload.text,'fixture');
  assert.equal(command.payload.requestedDelivery,'guide');
  assert.deepEqual(command.payload.attachments,[{ref:path.join(home,'uploads',imageId),mime:'image/png',fileName:'photo.png',bytes:3}]);
});

test('stopped, mismatched and unavailable sessions never submit a guide',async()=>{
  for(const projection of [snapshot('idle'),{projection:{sessionId:'other',status:'running',currentTurnId:'turn'}}]){
    const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async method=>{
      assert.equal(method,'session/read');return projection;
    }),find);
    assert.equal(await service.canSteer('zcode_alias'),false);
    // A turn that is no longer live is reported as ended: the route stops the
    // remainder and sends the text as the next turn instead of dropping it.
    await assert.rejects(service.steer('zcode_alias','fixture'),/轮次已结束/);
  }
  const offline=new ZcodeDesktopSteer(async()=>null,find);
  assert.equal(await offline.canSteer('zcode_alias'),false);
  await assert.rejects(offline.steer('zcode_alias','fixture'),/共享后端不可用/);
});

test('a lost response after submission is uncertain and must not be replayed automatically',async()=>{
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async method=>{
    if(method==='session/read')return snapshot('running');
    throw Error('connection closed');
  }),find);
  await assert.rejects(service.steer('zcode_alias','fixture'),error=>submissionFailureKind(error)==='uncertain');
});

test('desktop guide resolves the current protocol admission from the matching native intent',async()=>{
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return {...snapshot('running'),runtime:{eventSeq:40}};
    if(method==='v4/command'){
      assert.equal(params.commandId,'mobile-guide');
      return {status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:'mobile-guide'}};
    }
    assert.equal(method,'session/events');assert.equal(params.afterSeq,40);
    return {events:[{type:'turn.steerQueued',payload:{delivery:'guide',intent:{sourceCommandId:'mobile-guide',admittedDelivery:'guide'}}}]};
  }),find);
  assert.deepEqual(await service.steer('zcode_alias','fixture',[],[],'mobile-guide'),{delivery:'guide'});
});

test('a guide ZCode queues is promoted with sendQueuedNow and verified to have started',async()=>{
  const calls=[];let promoted=false;
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    calls.push({method,params});
    if(method==='session/read'){
      // After sendQueuedNow the promoted item runs as its own turn; the
      // verification poll must observe that instead of trusting the receipt.
      return {projection:{sessionId:native.sessionId,status:'running',currentTurnId:promoted?'turn_2':'turn_1'},runtime:{eventSeq:40}};
    }
    if(method==='v4/command'&&params.type==='sendText')return {status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:'mobile-guide'}};
    if(method==='v4/command'&&params.type==='sendQueuedNow'){
      assert.equal(params.payload.queueItemId,'queue_mobile-guide');
      promoted=true;
      return {status:'accepted'};
    }
    if(method==='session/events')return {events:[{type:'turn.steerQueued',payload:{delivery:'queue',intent:{sourceCommandId:'mobile-guide',admittedDelivery:'queue',queueItemId:'queue_mobile-guide'}}}]};
    throw Error('unexpected '+method);
  }),find);
  assert.deepEqual(await service.steer('zcode_alias','fixture',[],[],'mobile-guide'),{delivery:'resume'});
  // sendQueuedNow preempts natively; a plain session/stop would pause ZCode's
  // queue auto-drain and strand the text it was supposed to deliver.
  assert.equal(calls.some(call=>call.method==='session/stop'),false);
  assert.deepEqual(calls.filter(call=>call.method==='v4/command').map(call=>call.params.type),['sendText','sendQueuedNow']);
});

test('an unconfirmed promotion is reported uncertain instead of stranding the text silently',async()=>{
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return {projection:{sessionId:native.sessionId,status:'running',currentTurnId:'turn_1'},runtime:{eventSeq:40}};
    if(method==='v4/command'&&params.type==='sendText')return {status:'accepted',result:{type:'inputAccepted',delivery:'queue',inputId:'mobile-guide'}};
    if(method==='v4/command'&&params.type==='sendQueuedNow')return {status:'accepted'};
    if(method==='session/events')return {events:[]};
    throw Error('unexpected '+method);
  }),find);
  await assert.rejects(service.steer('zcode_alias','fixture',[],[],'mobile-guide'),error=>submissionFailureKind(error)==='uncertain');
});

test('a rejected promotion removes the queued item and hands the text back for direct sending',async()=>{
  const calls=[];let stopped=false;
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    calls.push({method,params});
    if(method==='session/read')return {projection:{sessionId:native.sessionId,status:stopped?'idle':'running',currentTurnId:stopped?undefined:'turn_1'},runtime:{eventSeq:40}};
    if(method==='v4/command'&&params.type==='sendText')return {status:'accepted',result:{type:'inputAccepted',admittedDelivery:'queue',inputId:'mobile-guide'}};
    if(method==='v4/command'&&params.type==='sendQueuedNow')throw Object.assign(Error('sendQueuedNowRequiresRunning'),{code:1003});
    if(method==='v4/command'&&params.type==='deleteQueueItem'){
      assert.equal(params.payload.queueItemId,'queue_mobile-guide');
      return {status:'accepted'};
    }
    if(method==='session/stop'){stopped=true;return {};}
    throw Error('unexpected '+method);
  }),find);
  // ZcodeTurnEnded: the route stops the remainder and resubmits the text as
  // the next turn — with the composer's model — instead of leaving it queued.
  await assert.rejects(service.steer('zcode_alias','fixture',[],[],'mobile-guide'),/轮次已结束/);
  assert.deepEqual(calls.filter(call=>call.method==='v4/command').map(call=>call.params.type),['sendText','sendQueuedNow','deleteQueueItem']);
  assert.equal(calls.some(call=>call.method==='session/stop'),true);
});

test('when the queued item already drained on its own the guide reports queue without a duplicate',async()=>{
  const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async(method,params)=>{
    if(method==='session/read')return {projection:{sessionId:native.sessionId,status:'running',currentTurnId:'turn_1'},runtime:{eventSeq:40}};
    if(method==='v4/command'&&params.type==='sendText')return {status:'accepted',result:{type:'inputAccepted',admittedDelivery:'queue',inputId:'mobile-guide'}};
    if(method==='v4/command'&&params.type==='sendQueuedNow')throw Object.assign(Error('sendQueuedNowRequiresRunning'),{code:1003});
    // queue.itemMissing: the item already drained via auto-drain.
    if(method==='v4/command'&&params.type==='deleteQueueItem')throw Object.assign(Error('queue.itemMissing'),{code:1004});
    throw Error('unexpected '+method);
  }),find);
  assert.deepEqual(await service.steer('zcode_alias','fixture',[],[],'mobile-guide'),{delivery:'queue'});
});

test('a guide carries the composer model as per-message modelSelection',async()=>{
  const calls=[];
  const runtime=async(_cwd,operation)=>operation(async(method,params)=>{
    calls.push({method,params});
    if(method==='session/read')return {projection:{sessionId:native.sessionId,status:'running',currentTurnId:'turn_1'},
      settings:{model:{current:{providerId:'new-provider-2',modelId:'ecnu-max',options:{reasoningLevel:'max'}}}},runtime:{eventSeq:40}};
    if(method==='v4/command'&&params.type==='sendText')return {status:'accepted',result:{delivery:'guide'}};
    throw Error('unexpected '+method);
  });
  const service=new ZcodeDesktopSteer(runtime,find);
  await service.steer('zcode_alias','fixture',[],[],'mobile-guide','zcode::opencode-go-responses/deepseek-v4.1-flash','max');
  // setModel would cancel the live model request; the pick travels instead.
  assert.equal(calls.some(call=>call.method==='session/setModel'),false);
  const send=calls.find(call=>call.method==='v4/command');
  assert.deepEqual(send.params.payload.modelSelection,{providerId:'opencode-go-responses',modelId:'deepseek-v4.1-flash',options:{reasoningLevel:'max'}});
  // No pick: the payload carries no modelSelection at all.
  calls.length=0;
  await service.steer('zcode_alias','fixture',[],[],'mobile-guide-2');
  assert.equal(calls.find(call=>call.method==='v4/command').params.payload.modelSelection,undefined);
  // The second v4/command is the post-merge autoDrain restore.
  assert.deepEqual(calls.map(call=>call.method),['session/read','v4/command','v4/command']);
});

test('managed guide echoes its request id without a queued label for a real guide',async()=>{
  const events=[],calls=[];
  const context={store:{readAgentMeta:()=>({})},active:new Map([['zcode-fixture',{turnId:'turn-1',process:{steer:async(...args)=>{calls.push(args);return 'guide';}}}]]),hub:{publish:event=>events.push(event)}};
  assert.deepEqual(await AgentSessions.prototype.steer.call(context,'zcode-fixture','adjust',[],[],'mobile-guide'),{delivery:'guide'});
  assert.deepEqual(calls,[['adjust',[],'mobile-guide',undefined,undefined,undefined]]);
  assert.equal(events[0].requestId,'mobile-guide');assert.equal(events[0].steer,true);assert.equal(events[0].status,undefined);
  // The queued entry's model rides along so the guide applies it before injecting.
  const withModel={store:{readAgentMeta:()=>({})},active:new Map([['zcode-fixture',{turnId:'turn-1',process:{steer:async(...args)=>{calls.push(args);return 'guide';}}}]]),hub:{publish:()=>{}}};
  await AgentSessions.prototype.steer.call(withModel,'zcode-fixture','adjust',[],[],'mobile-guide','full','zcode::new-provider-2/ecnu-max','max');
  assert.deepEqual(calls.at(-1),['adjust',[],'mobile-guide','zcode::new-provider-2/ecnu-max','max',undefined]);
});

test('desktop stop pauses a goal and waits for the native state instead of only its acknowledgement',async()=>{
  const calls=[];let stop=false,reads=0,paused=false;
  const service=new ZcodeDesktopSteer(async(cwd,operation,sessionId)=>{
    assert.equal(cwd,'/project');assert.equal(sessionId,'sess_real');
    return operation(async(method,params)=>{
      calls.push({method,params});assert.equal(params.sessionId,'sess_real');
      if(method==='session/goal'){assert.equal(params.action,'pause');paused=true;return {};}
      if(method==='session/stop'){assert(paused);stop=true;return {};}
      assert.equal(method,'session/read');
      return {projection:{sessionId:'sess_real',status:stop&&++reads>1?'idle':'running',currentTurnId:'turn_1',target:{status:paused?'paused':'active'}}};
    });
  },find);
  await service.stop('zcode_alias','turn_1');
  assert.deepEqual(calls.map(r=>r.method),['session/read','session/goal','session/stop','session/read','session/read']);
});

test('desktop stop is idempotent and rejects the wrong turn or an unavailable runtime',async()=>{
  for(const projection of [snapshot('idle'),snapshot('running'),{projection:{sessionId:'other',status:'running'}}]){
    const service=new ZcodeDesktopSteer(async(_cwd,operation)=>operation(async method=>{assert.equal(method,'session/read');return projection;}),find);
    if(projection.projection.status==='idle')await service.stop('zcode_alias');
    else await assert.rejects(service.stop('zcode_alias','old_turn'),/未停止|不匹配/);
  }
  await assert.rejects(new ZcodeDesktopSteer(async()=>null,find).stop('zcode_alias'),/未连接/);
});

test('a desktop-owned turn reaches native stop even without a gateway run entry',async()=>{
  const old=zcodeDesktopSteer.stop,calls=[],events=[];
  zcodeDesktopSteer.stop=async(...args)=>{calls.push(args);};
  try{
    await AgentSessions.prototype.handle.call({active:new Map(),hub:{publish:event=>events.push(event)}},{type:'turn.interrupt',threadId:'zcode-test',expectedTurnId:'turn_1'});
    assert.deepEqual(calls,[['zcode-test','turn_1']]);
    assert.deepEqual(events,[{type:'turn.completed',threadId:'zcode-test',status:'interrupted'},{type:'thread.history.changed',threadId:'zcode-test'}]);
  }finally{zcodeDesktopSteer.stop=old;}
});

test('scratch controls attach to an existing owning runtime and never create another workspace runtime',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'zcode-runtime-stop-')),config=path.join(root,'config.json'),old=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;
  const server=new WebSocketServer({host:'127.0.0.1',port:0});await new Promise(resolve=>server.once('listening',resolve));
  const scratch=path.join(root,'workspace','task'),attachments=[],requests=[];let sleepingOnly=false;
  await fs.writeFile(config,JSON.stringify({enabled:true}));await fs.writeFile(path.join(root,'endpoint.json'),JSON.stringify({url:'ws://127.0.0.1:'+server.address().port,token:'a'.repeat(64)}));
  process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=config;
  server.on('connection',socket=>socket.on('message',data=>{
    const v=JSON.parse(data.toString());
    if(v.type==='status')socket.send(JSON.stringify({type:'status',runtimes:sleepingOnly?[{cwd:root,pid:null,state:'sleeping',activeSessions:[]}]:[{cwd:root,pid:123,activeSessions:['sess_real']},{cwd:path.join(root,'workspace'),pid:456,activeSessions:[]},{cwd:scratch,pid:null,state:'sleeping',activeSessions:[]}]}));
    else if(v.type==='attach'){attachments.push(v.cwd);socket.send(JSON.stringify({type:'attached',pid:v.cwd===root?123:456}));}
    else{requests.push(v);socket.send(JSON.stringify({id:v.id,result:{projection:{sessionId:'sess_real',status:'idle'}}}));}
  }));
  try{
    const result=await withZcodeRuntime(scratch,request=>request('session/read',{sessionId:'sess_real'}),'sess_real');
    assert.equal(result.projection.status,'idle');assert.deepEqual(attachments,[root]);assert.equal(requests.length,1);
    assert.equal(await withZcodeRuntime(root+'-foreign',async()=>true,'sess_real'),null);assert.equal(attachments.length,1);
    sleepingOnly=true;
    assert.equal(await withZcodeRuntime(scratch,async()=>assert.fail('Stopping must not wake a dormant host'),'sess_real'),null);assert.equal(attachments.length,1);
  }finally{
    if(old===undefined)delete process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;else process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=old;
    for(const socket of server.clients)socket.terminate();await new Promise(resolve=>server.close(resolve));await fs.rm(root,{recursive:true,force:true});
  }
});
