import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {agyDesktopCancel,agyDesktopRunning,agyDesktopSend,agyDesktopSteer} from '../src/services/agyDesktopSend.ts';

const sessionId = '4c2dc5e2-03f5-4557-bf59-d6263aa623da';

async function rpcServer(handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    calls.push({url: req.url, headers: req.headers, body});
    const result = await handler(calls.length, body);
    res.writeHead(result.status, {'content-type': 'application/json'});
    res.end(JSON.stringify(result.body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const host = {address: `127.0.0.1:${server.address().port}`, csrfToken: 'csrf-test', executable: 'unused'};
  return {calls, host, close: () => new Promise(resolve => server.close(resolve))};
}

test('desktop stop calls the same cancel-invocation RPC as the desktop stop button', async () => {
  const rpc = await rpcServer(() => ({status: 200, body: {}}));
  try {
    await agyDesktopCancel(sessionId, rpc.host);
    assert.equal(rpc.calls.length, 1);
    assert.equal(rpc.calls[0].url, '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation');
    assert.equal(rpc.calls[0].headers['x-codeium-csrf-token'], 'csrf-test');
    assert.deepEqual(rpc.calls[0].body, {cascadeId: sessionId, killBackgroundTasks: true, notifyParent: false});
  } finally {
    await rpc.close();
  }
});

test('an older desktop host falls back to the tree-level force stop', async () => {
  const rpc = await rpcServer((count) => count === 1
    ? {status: 500, body: {message: 'unknown method'}}
    : {status: 200, body: {stoppedConversationIds: [sessionId]}});
  try {
    await agyDesktopCancel(sessionId, rpc.host);
    assert.equal(rpc.calls.length, 2);
    assert.equal(rpc.calls[1].url, '/exa.language_server_pb.LanguageServerService/ForceStopCascadeTree');
    assert.deepEqual(rpc.calls[1].body, {conversationId: sessionId});
  } finally {
    await rpc.close();
  }
});

test('a force stop that names another conversation is not reported as success', async () => {
  const rpc = await rpcServer((count) => count === 1
    ? {status: 500, body: {message: 'unknown method'}}
    : {status: 200, body: {stoppedConversationIds: ['11111111-2222-3333-4444-555555555555']}});
  try {
    await assert.rejects(agyDesktopCancel(sessionId, rpc.host), /停止了其他会话/);
  } finally {
    await rpc.close();
  }
});

test('desktop guidance sends with the desktop composer\'s send-immediately strategy',async()=>{
  const rpc=await rpcServer(()=>({status:200,body:{}}));
  try{
    await agyDesktopSteer(sessionId,'换个方向，先看构建脚本',rpc.host,'req-1');
    assert.equal(rpc.calls.length,1);
    assert.equal(rpc.calls[0].url,'/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage');
    // 1 = MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION. Without it the same RPC
    // only parks the text until the turn ends, which is not guidance.
    assert.deepEqual(rpc.calls[0].body,{cascadeId:sessionId,items:[{text:'换个方向，先看构建脚本'}],deliveryStrategy:1,clientMessageId:'req-1'});
  }finally{
    await rpc.close();
  }
});

test('desktop guidance refuses an empty message instead of sending a blank step',async()=>{
  const rpc=await rpcServer(()=>({status:200,body:{}}));
  try{
    await assert.rejects(agyDesktopSteer(sessionId,'   ',rpc.host),/引导消息不能为空/);
    assert.equal(rpc.calls.length,0);
  }finally{
    await rpc.close();
  }
});

test('desktop run state comes from the executing host, not the lagging summary index',async()=>{
  const rpc=await rpcServer((count)=>({status:200,body:{trajectorySummaries:{
    [sessionId]:count<0?{}:{status:'CASCADE_RUN_STATUS_RUNNING',isNotFullyIdle:true},
  }}}));
  try{
    assert.equal(await agyDesktopRunning(sessionId,rpc.host),true);
  }finally{
    await rpc.close();
  }
  const idle=await rpcServer(()=>({status:200,body:{trajectorySummaries:{[sessionId]:{status:'CASCADE_RUN_STATUS_IDLE',isNotFullyIdle:false}}}}));
  try{
    assert.equal(await agyDesktopRunning(sessionId,idle.host),false);
  }finally{
    await idle.close();
  }
  // A not-fully-idle row keeps meaning busy even when the status text lags.
  const draining=await rpcServer(()=>({status:200,body:{trajectorySummaries:{[sessionId]:{status:'CASCADE_RUN_STATUS_IDLE',isNotFullyIdle:true}}}}));
  try{
    assert.equal(await agyDesktopRunning(sessionId,draining.host),true);
  }finally{
    await draining.close();
  }
});

test('an unreachable host reports unknown run state instead of idle',async()=>{
  const rpc=await rpcServer(()=>({status:500,body:{message:'host gone'}}));
  try{
    // null, not false: a failed probe must never be read as "the turn ended".
    assert.equal(await agyDesktopRunning(sessionId,rpc.host),null);
  }finally{
    await rpc.close();
  }
});

test('desktop steer carries native media payloads without text fallback even for image-only guidance',async()=>{
  const media=[{mimeType:'image/png',inlineData:'iVBORw0KGgo=',uri:'C:/uploads/test.png',displayName:'test.png'}];
  const rpc=await rpcServer((_count,body)=>{
    return {status:200,body:{}};
  });
  try{
    await agyDesktopSteer(sessionId,'',rpc.host,'req-img-steer',media);
    assert.equal(rpc.calls.length,1);
    assert.deepEqual(rpc.calls[0].body,{
      cascadeId:sessionId,
      items:[],
      media,
      deliveryStrategy:1,
      clientMessageId:'req-img-steer',
    });
    await agyDesktopSteer(sessionId,'看这里',rpc.host,'req-txt-img-steer',media);
    assert.equal(rpc.calls.length,2);
    assert.deepEqual(rpc.calls[1].body,{
      cascadeId:sessionId,
      items:[{text:'看这里'}],
      media,
      deliveryStrategy:1,
      clientMessageId:'req-txt-img-steer',
    });
  }finally{
    await rpc.close();
  }
});
