import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {stopFixtureHosts} from './backend-cli-fixtures.mjs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import selfsigned from 'selfsigned';
import WebSocket from 'ws';

// Real gateway authentication and dispatch, with a mock model process that never executes tools.
const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-permissions-'));
const listener=net.createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));
const port=listener.address().port;await new Promise(r=>listener.close(r));
const base=`http://127.0.0.1:${port}`,admin=crypto.randomUUID(),secret=crypto.randomUUID();
const project=path.join(home,'project');await fs.mkdir(project);
const imageThread='88888888-8888-8888-8888-888888888888';
const image=path.join(project,'preview.png'),outside=path.join(home,'outside.png'),fake=path.join(project,'fake.png');
const imageBytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2kAAAAASUVORK5CYII=','base64');
await fs.writeFile(image,imageBytes);await fs.writeFile(outside,imageBytes);await fs.writeFile(fake,'private HTML');
await fs.mkdir(path.join(home,'sessions'));
await fs.writeFile(path.join(home,'sessions',`rollout-${imageThread}.jsonl`),[
 {type:'session_meta',payload:{id:imageThread,cwd:project}},
 {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:`![图](<${image}>)\n![外部](<${outside}>)\n![伪装](<${fake}>)`}]}}
].map(x=>JSON.stringify({...x,timestamp:new Date().toISOString()})).join('\n')+'\n');
await fs.writeFile(path.join(home,'server.json'),JSON.stringify({host:'127.0.0.1',port,token:admin,projectRoots:[project]}));
await fs.writeFile(path.join(home,'public-access.json'),JSON.stringify({proxySecret:secret}));
await fs.writeFile(path.join(home,'config.toml'),'model = "test-model"\n');
const calls=path.join(home,'calls.jsonl'),mock=path.join(home,'mock.mjs');
await fs.writeFile(mock,`
import readline from 'node:readline';import fs from 'node:fs';
let n=0;const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line),p=m.params||{};
 if(!m.id)return;
 fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(m)+'\\n');
 if(m.method==='thread/start')return send({id:m.id,result:{thread:{id:'public-test-'+(++n)}}});
 if(m.method==='thread/resume')return send({id:m.id,result:{thread:{id:p.threadId}}});
 if(m.method==='model/list')return send({id:m.id,result:{data:[{model:'test-model',supportedReasoningEfforts:[],defaultReasoningEffort:'medium'}]}});
 if(m.method==='turn/start'){
   send({id:m.id,result:{turn:{id:'turn-'+(++n)}}});
   const complete=()=>send({method:'turn/completed',params:{threadId:p.threadId,turn:{status:'completed'}}});
   const held=(p.input||[]).some(i=>i.text==='local queue');
   if(held){
     const releaseFile=${JSON.stringify(path.join(home,'release-local-queue'))};
     const timer=setInterval(()=>{if(fs.existsSync(releaseFile)){clearInterval(timer);complete();}},25);
   }else setTimeout(complete,100);
   return;
 }
 send({id:m.id,result:{}});
});`);
let gateway,socket,token;
const cert=await selfsigned.generate([{name:'commonName',value:'permission test'}],{keySize:2048});
function proof(method,target){const time=String(Date.now()),nonce=crypto.randomUUID();return {'X-Device-Time':time,'X-Device-Nonce':nonce,'X-Device-Signature':crypto.sign('sha256',Buffer.from(`${method}\n${target}\n${time}\n${nonce}`),cert.private).toString('base64')};}
async function api(method,target,body,remote=false){const response=await fetch(base+target,{method,headers:{Authorization:`Bearer ${remote?token:admin}`,...(body===undefined?{}:{'Content-Type':'application/json'}),...(remote?{'X-Public-Proxy-Secret':secret,...proof(method,target)}:{})},body:body===undefined?undefined:JSON.stringify(body)});assert.equal(response.status,200,`${method} ${target}`);return response.json();}
async function until(fn){for(let i=0;i<150;i++){const result=await fn();if(result)return result;await new Promise(r=>setTimeout(r,100));}throw Error('Timed out');}
async function recorded(){return (await fs.readFile(calls,'utf8').catch(()=>'' )).trim().split('\n').filter(Boolean).map(JSON.parse);}
try{
 gateway=spawn(process.execPath,['dist/index.js'],{cwd:path.resolve(import.meta.dirname,'..'),windowsHide:true,env:{...process.env,CODEX_HOME:home,CODEX_MOBILE_CONTROL_HOME:home,CODEX_MOBILE_CONTROL_CODEX_BIN:process.execPath,CODEX_MOBILE_CONTROL_CODEX_ARG_PREFIX:JSON.stringify([mock]),CODEX_MOBILE_CONTROL_AGENTS:'codex'},stdio:'ignore'});
 await until(()=>fetch(base+'/health').then(r=>r.ok).catch(()=>false));
 const pair=await api('POST','/api/pair/start');
 const claimResponse=await fetch(base+'/api/pair/claim',{method:'POST',headers:{'Content-Type':'application/json',...proof('POST','/api/pair/claim')},body:JSON.stringify({code:pair.code,certificate:Buffer.from(cert.cert).toString('base64'),name:'isolated permissions test'})});
 assert.equal(claimResponse.status,200);token=(await claimResponse.json()).token;
 const huddleSettings='/api/mobile-management/huddle/settings';
 const savedHuddle=await api('POST',huddleSettings,{tellWakeThreshold:3},true);
 assert.equal(savedHuddle.tellWakeThreshold,3);
 assert.equal((await api('GET',huddleSettings,undefined,true)).tellWakeThreshold,3);
 const huddleHeaders={'Content-Type':'application/json',Authorization:`Bearer ${token}`};
 const unsignedHuddle=await fetch(base+huddleSettings,{method:'POST',headers:{...huddleHeaders,'X-Public-Proxy-Secret':secret},body:JSON.stringify({tellWakeThreshold:5})});
 assert.equal(unsignedHuddle.status,401);
 const invalidHuddle=await fetch(base+huddleSettings,{method:'POST',headers:{...huddleHeaders,...proof('POST',huddleSettings)},body:JSON.stringify({tellWakeThreshold:17})});
 assert.equal(invalidHuddle.status,400);
 assert.equal((await api('GET',huddleSettings)).tellWakeThreshold,3);
 const access=await api('GET','/api/settings/harness-access',undefined,true);
 assert.equal(access.agents.length,11);assert(access.agents.every(agent=>agent.enabled));
 const deniedAccess=await fetch(base+'/api/settings/harness-access',{method:'PUT',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','X-Public-Proxy-Secret':secret,...proof('PUT','/api/settings/harness-access')},body:JSON.stringify({agents:{claude:false}})});
 assert.equal(deniedAccess.status,403);
 assert.equal(JSON.parse(await fs.readFile(path.join(home,'server.json'),'utf8')).publicAgents?.claude,undefined);
 const updated=await api('PUT','/api/settings/harness-access',{agents:{claude:false}});
 assert.equal(updated.agents.find(agent=>agent.agent==='claude').enabled,false);
 assert.equal(updated.agents.find(agent=>agent.agent==='opencode').enabled,true);
 assert.equal(JSON.parse(await fs.readFile(path.join(home,'server.json'),'utf8')).publicAgents.claude,false);
 await api('PUT','/api/settings/harness-access',{agents:{claude:true}});
 await Promise.all(['claude','grok','opencode'].map(agent=>api('PUT','/api/settings/harness-access',{agents:{[agent]:false}})));
 const concurrent=await api('GET','/api/settings/harness-access',undefined,true);
 for(const agent of ['claude','grok','opencode'])assert.equal(concurrent.agents.find(row=>row.agent===agent).enabled,false);
 const persisted=JSON.parse(await fs.readFile(path.join(home,'server.json'),'utf8')).publicAgents;
 for(const agent of ['claude','grok','opencode'])assert.equal(persisted[agent],false);
 await api('PUT','/api/settings/harness-access',{agents:{claude:true,grok:true,opencode:true}});
 const imageHistory=await api('GET',`/api/threads/${imageThread}/events?count=20`);
 const imageEvent=imageHistory.events.find(x=>x.type==='message.delta');assert(imageEvent);
 for(const [file,expected] of [[image,200],[outside,403],[fake,403],[path.join(project,'secret.txt'),403]]){
   const target=`/api/threads/${imageThread}/output-file/preview.png?eventId=${encodeURIComponent(imageEvent.eventId)}&path=${encodeURIComponent(file)}`;
   const response=await fetch(base+target,{headers:{Authorization:`Bearer ${token}`,'X-Public-Proxy-Secret':secret,...proof('GET',target)}});
   assert.equal(response.status,expected);
   if(expected===200){assert.equal(response.headers.get('content-type'),'image/png');assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.deepEqual(Buffer.from(await response.arrayBuffer()),imageBytes);}
 }
 const target='/ws?device=Android&token='+encodeURIComponent(token);
 const messages=[];socket=await until(()=>new Promise(resolve=>{const ws=new WebSocket(base.replace('http:','ws:')+target,{headers:{Authorization:`Bearer ${token}`,'X-Public-Proxy-Secret':secret,...proof('GET',target)}});let settled=false;const fail=()=>{if(!settled){settled=true;ws.terminate();resolve(null);}};ws.on('message',raw=>{const msg=JSON.parse(raw.toString());messages.push(msg);if(!settled&&msg.type==='connected'){settled=true;resolve(ws);}});ws.once('unexpected-response',(_req,res)=>{res.resume();fail();});ws.once('error',fail);ws.once('close',fail);}));
 // Connected via retry above while gateway mounts watchers.
 await until(()=>messages.some(m=>m.type==='connected'));
 for(const permission of ['ask','auto','full']){
   socket.send(JSON.stringify({type:'thread.start',projectPath:project,model:'test-model',permission,mode:'plan',fast:true,initialText:permission,requestId:permission}));
   const turn=await until(async()=> (await recorded()).find(m=>m.method==='turn/start'&&m.params.input.some(i=>i.text===permission)));
   assert.equal(turn.params.approvalPolicy,permission==='full'?'never':'on-request');
   assert.equal(turn.params.approvalsReviewer,permission==='auto'?'auto_review':'user');
   assert.equal(turn.params.sandboxPolicy.type,permission==='full'?'dangerFullAccess':'workspaceWrite');
   assert.equal(turn.params.collaborationMode.mode,'plan');
   assert.equal(turn.params.collaborationMode.settings.model,'test-model');
   assert.equal(turn.params.collaborationMode.settings.developer_instructions,null);
   assert.equal(turn.params.serviceTier,'fast');
   if(permission==='ask'){
     const state='/api/console-management/huddle/state';
     const members=await api('GET',state+'?view=members',undefined,true);
     assert(Array.isArray(members.groups)&&Array.isArray(members.soloAgents));
     assert(!('counts' in members));
     for(const target of [state,state+'?view=members&debug=1',state+'?view=members&view=all']){
       const response=await fetch(base+target,{headers:{Authorization:'Bearer '+token,'X-Public-Proxy-Secret':secret,...proof('GET',target)}});
       assert.equal(response.status,403,target);
     }
     const conversations='/api/threads/'+turn.params.threadId+'/huddle/conversations';
     assert.deepEqual((await api('GET',conversations,undefined,true)).peers,[]);
     const override=conversations+'?sessionId=other';
     assert.equal((await fetch(base+override,{headers:{Authorization:'Bearer '+token,'X-Public-Proxy-Secret':secret,...proof('GET',override)}})).status,400);
     assert.equal((await fetch(base+conversations,{headers:{Authorization:'Bearer '+token,'X-Public-Proxy-Secret':secret}})).status,401);
   }
   const queued=await api('POST',`/api/threads/${turn.params.threadId}/queue`,{id:crypto.randomUUID(),text:'queued-'+permission,permission,mode:'default',fast:false},true);
   assert.equal(queued.message.permission,permission);
   const next=await until(async()=>(await recorded()).find(m=>m.method==='turn/start'&&m.params.input.some(i=>i.text==='queued-'+permission)));
   assert.deepEqual(next.params.sandboxPolicy,turn.params.sandboxPolicy);
   assert.equal(next.params.approvalsReviewer,turn.params.approvalsReviewer);
   assert.equal(next.params.collaborationMode.mode,'default');
   assert.equal(next.params.serviceTier,'default');
 }
 const denied=await fetch(base+'/api/projects',{headers:{Authorization:`Bearer ${token}`,'X-Public-Proxy-Secret':secret}});
 assert.equal(denied.status,401);
 const turn=(await recorded()).find(m=>m.method==='turn/start');
 const queueBase=`/api/threads/${turn.params.threadId}/queue`;
 const localId=crypto.randomUUID();await api('POST',queueBase,{id:localId,text:'local queue'});
 // Deterministic lifecycle: the mock holds ONLY the 'local queue' turn
 // open (its turn/completed waits for the release file), so the entry's
 // send is confirmed explicitly instead of racing the 100ms auto-complete.
 await until(async()=>(await recorded()).find(m=>m.method==='turn/start'&&m.params.input.some(i=>i.text==='local queue')));
 await until(async()=>{const q=await api('GET',queueBase);return !q.messages.some(m=>m.id===localId);});
 // The local entry has entered sending and settled as sent: cancelling it
 // is refused by lifecycle, never by executing anything.
 const cancelTarget=`${queueBase}/${localId}`;
 const cancelDenied=await fetch(base+cancelTarget,{method:'DELETE',headers:{Authorization:`Bearer ${token}`,'X-Public-Proxy-Secret':secret,...proof('DELETE',cancelTarget)}});
 assert.notEqual(cancelDenied.status,200);
 assert.equal((await cancelDenied.json()).error,'消息已发送或取消');
 // The held local-queue turn keeps the thread occupied, so the public
 // remote entry deterministically stays queued for edit/move/cancel.
 const remoteId=crypto.randomUUID();await api('POST',queueBase,{id:remoteId,text:'remote queue'},true);
 await api('PATCH',`${queueBase}/${remoteId}`,{text:'updated remote queue'},true);
 await api('POST',`${queueBase}/${remoteId}/move`,{direction:'up'},true);
 await api('DELETE',`${queueBase}/${remoteId}`,undefined,true);
 // A LAN-queued entry cancelled over the public transport (switch after
 // enqueue) succeeds and must never produce a turn, even after release.
 const lanId=crypto.randomUUID();await api('POST',queueBase,{id:lanId,text:'lan-to-public-cancel'});
 // A sent entry is no longer in the active queue. Exercise the origin
 // guard while this LAN message is still queued, then cancel it remotely.
 for(const [method,suffix,body] of [['PATCH','',{text:'overwrite'}],['POST','/move',{direction:'up'}],['POST','/retry',{}],['POST','/steer',{}]]){
   const target=`${queueBase}/${lanId}${suffix}`;
   const denied=await fetch(base+target,{method,headers:{Authorization:`Bearer ${token}`,'X-Public-Proxy-Secret':secret,...proof(method,target),...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
   assert.notEqual(denied.status,200);assert.match((await denied.json()).error,/公网只能处理/);
 }
 const lanCancelTarget=`${queueBase}/${lanId}`;
 const lanCancel=await fetch(base+lanCancelTarget,{method:'DELETE',headers:{Authorization:`Bearer ${token}`,'X-Public-Proxy-Secret':secret,...proof('DELETE',lanCancelTarget)}});
 assert.equal(lanCancel.status,200);assert.deepEqual(await lanCancel.json(),{ok:true});
 assert.equal((await recorded()).filter(m=>m.method==='turn/start'&&m.params.input.some(i=>i.text==='lan-to-public-cancel')).length,0);
 await fs.writeFile(path.join(home,'release-local-queue'),'release');
 await until(async()=>{const q=await api('GET',queueBase);return q.messages.every(m=>![localId,remoteId,lanId].includes(m.id));});
 await new Promise(r=>setTimeout(r,300));
 assert.equal((await recorded()).filter(m=>m.method==='turn/start'&&m.params.input.some(i=>i.text==='lan-to-public-cancel')).length,0,'cancelled LAN entry must never start a turn after release');
 console.log('PASS: signed public device ask/auto/full forwarded to direct and queued turns; unsigned requests and public edits/moves/retries/steers of local queue entries rejected; sent local entries cannot be cancelled; LAN-queued entries cancel over public transport without starting a turn.');
}finally{
 socket?.terminate();
 if(gateway){if(process.platform==='win32'&&gateway.pid){try{execFileSync('taskkill',['/PID',String(gateway.pid),'/T','/F'],{stdio:'ignore'});}catch{gateway.kill();}}else gateway.kill();await new Promise(r=>{if(gateway.exitCode!==null)return r();gateway.once('exit',r);setTimeout(r,3000).unref();});}
 await stopFixtureHosts(home);
 await fs.rm(home,{recursive:true,force:true,maxRetries:15,retryDelay:250});
}
