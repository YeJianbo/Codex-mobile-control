import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash,createSign,randomUUID} from 'node:crypto';
import selfsigned from 'selfsigned';
import WebSocket,{WebSocketServer} from 'ws';
import {deviceProofTarget,verifyDeviceProof} from '../dist/services/deviceProof.js';
import {createRustGateway,rustGatewayBinaryPath} from '../dist/transport/rustGateway.js';
import {PublicServices} from './public-services.mjs';

test('public entry gates prefixes, forwards signed HTTP/WS and reloads a changed prefix',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'public-prefix-'));
  const issued=await selfsigned.generate([{name:'commonName',value:'localhost'}],{keySize:2048,extensions:[{name:'subjectAltName',altNames:[{type:2,value:'localhost'}]}]});
  const certificate=Buffer.from(issued.cert).toString('base64'),proxy='test-proxy-'.repeat(5),prefix='a'.repeat(64);
  const sockets=new Set();let child;
  const websocket=new WebSocketServer({noServer:true});
  // Real Rust gateway fronts the stub: it terminates the HTTPS public-entry
  // hop, consumes the proxy secret, and forwards with core headers to the
  // serverFactory upstream below, which is where the trusted marker is set.
  const gateway=createRustGateway({binaryPath:rustGatewayBinaryPath()});
  const forwarded=[];
  const upstream=gateway.serverFactory(async(req,res)=>{
    forwarded.push(req.url);
    const signed=req.url.startsWith('/api/threads/')||req.url==='/api/pair/claim'||req.url==='/api/projects?scope=a%2Fb';
    if(signed&&!(await verifyDeviceProof(gateway,certificate,req.method,deviceProofTarget(req.url,req.headers),req.headers))){res.writeHead(401).end();return;}
    if(req.url==='/health'){res.end(JSON.stringify({ok:true}));return;}
    if(req.url==='/api/pair/claim'){
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      res.end(Buffer.concat(chunks));
      return;
    }
    if(req.url==='/api/projects?reset'){req.socket.destroy();return;}
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({route:req.url,original:req.headers['x-public-request-target']}));
  },{});
  upstream.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
  upstream.on('upgrade',async(req,socket,head)=>{
    if(req.url!=='/ws?token=test'||!(await verifyDeviceProof(gateway,certificate,'GET',deviceProofTarget(req.url,req.headers),req.headers))){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return;}
    websocket.handleUpgrade(req,socket,head,ws=>{ws.send('connected');});
  });
  t.after(async()=>{
    if(child&&child.exitCode===null){child.kill();await once(child,'exit');}
    await gateway.close();
    for(const client of websocket.clients)client.terminate();
    websocket.close();for(const socket of sockets)socket.destroy();
    await new Promise(resolve=>upstream.close(resolve));
    await fs.rm(home,{recursive:true,force:true});
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  async function reservePort(){const reservation=http.createServer();await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));const reserved=reservation.address().port;await new Promise(resolve=>reservation.close(resolve));return reserved;}
  const gatewayPort=await reservePort();
  const port=await reservePort();
  const config={port,proxySecret:proxy,passwordSha256:createHash('sha256').update('test-password').digest('hex'),publicUrl:'https://phone.example.com/'+prefix};
  await fs.writeFile(path.join(home,'cert.pem'),issued.cert);
  await fs.writeFile(path.join(home,'key.pem'),issued.private);
  const downloadsDir=path.join(home,'downloads');await fs.mkdir(downloadsDir);
  await fs.writeFile(path.join(downloadsDir,'android.apk'),'test-apk');
  await fs.writeFile(path.join(home,'server.json'),JSON.stringify({port:gatewayPort,https:{enabled:true,certPath:path.join(home,'cert.pem')}}));
  const save=()=>fs.writeFile(path.join(home,'public-access.json'),JSON.stringify(config));await save();
  child=spawn(process.execPath,['scripts/public-entry.mjs'],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,CODEX_MOBILE_CONTROL_HOME:home},stdio:['ignore','pipe','pipe'],windowsHide:true});
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Entry did not listen')),10000);
    child.stdout.on('data',chunk=>{if(String(chunk).includes('listening')){clearTimeout(timer);resolve();}});
    child.once('exit',code=>{clearTimeout(timer);reject(Error('Entry exited '+code));});
    child.stderr.on('data',chunk=>{clearTimeout(timer);reject(Error(String(chunk)));});
  });
  function proof(target,method='GET'){
    const time=String(Date.now()),nonce=randomUUID(),signer=createSign('sha256');
    signer.update(`${method}\n${target}\n${time}\n${nonce}`);signer.end();
    return {'x-device-time':time,'x-device-nonce':nonce,'x-device-signature':signer.sign(issued.private).toString('base64')};
  }
  function request(target,headers={},method='GET',body){
    return new Promise((resolve,reject)=>{
      const req=http.request({host:'127.0.0.1',port,path:target,method,headers},res=>{let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode,body}));});
      req.on('error',reject);req.end(body);
    });
  }
  const auth={'x-remote-password':'test-password'};
  const services=new PublicServices({mobileHome:home});
  assert.equal(await services.entryHealthy(),true,'supervisor probes the prefixed health path without a password');
  for(const target of ['/health','/api/projects','/wrong/health','/'+prefix+'x/health','/'+prefix+'/../health','/'+prefix+'/%2e%2e/health'])assert.equal((await request(target,auth)).status,404,target);
  assert.equal((await request('/'+prefix+'/health')).status,401);
  const unavailable=await request('/'+prefix+'/api/projects',auth);
  assert.equal(unavailable.status,502,'a persistent outage still has a deadline');
  const oldPassword=request('/'+prefix+'/api/projects?old',auth);
  await new Promise(resolve=>setTimeout(resolve,100));
  const digest=config.passwordSha256;
  config.passwordSha256=createHash('sha256').update('rotated').digest('hex');await save();
  assert.equal((await oldPassword).status,401,'recheck the password before reconnecting');
  config.passwordSha256=digest;await save();
  const postTarget='/'+prefix+'/api/pair/claim';
  const payload='post-once-'.repeat(12000);
  const restoringPost=request(postTarget,{...auth,...proof(postTarget,'POST'),'transfer-encoding':'chunked'},'POST',payload);
  const restoringGet=request('/'+prefix+'/api/projects?during',auth);
  const restoringChunked=request('/'+prefix+'/health',{...auth,'transfer-encoding':'chunked'});
  // A tunnel may send headers first and finish the empty chunk later.
  const delayedHealth=new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path:'/'+prefix+'/health',
      headers:{...auth,'transfer-encoding':'chunked'}},res=>{res.resume();resolve(res.statusCode);});
    req.on('error',reject);
    req.flushHeaders();
    setTimeout(()=>req.end(),500);
  });
  const delayedTarget='/'+prefix+'/ws?token=test';
  const delayedWs=new WebSocket(`ws://127.0.0.1:${port}${delayedTarget}`,{headers:{...auth,...proof(delayedTarget)},handshakeTimeout:10000});
  const connected=once(delayedWs,'message');
  const cancelled=http.request({host:'127.0.0.1',port,path:'/'+prefix+'/api/projects?cancel',headers:auth});
  cancelled.on('error',()=>{});cancelled.end();
  setTimeout(()=>cancelled.destroy(),300);
  const restoring=request('/'+prefix+'/health',auth);
  await new Promise(resolve=>setTimeout(resolve,4100));
  await gateway.start({host:'127.0.0.1',port:gatewayPort,downloadsDir,upstreamPort:upstream.address().port,publicProxySecret:proxy,tls:{certPath:path.join(home,'cert.pem'),keyPath:path.join(home,'key.pem')}});
  assert.equal((await restoring).status,200,'a health probe survives a brief gateway restart');
  assert.equal((await restoringChunked).status,200);
  assert.equal(await delayedHealth,200,'the empty terminal chunk may arrive after the first refused connection');
  assert.equal((await restoringGet).status,200);
  assert.deepEqual(await restoringPost,{status:200,body:payload});
  assert.equal((await connected)[0].toString(),'connected');
  delayedWs.close();
  assert.equal(forwarded.filter(url=>url==='/api/pair/claim').length,1);
  assert(!forwarded.some(url=>url==='/api/projects?cancel'||url==='/api/projects?old'));
  assert.equal((await request('/'+prefix+'/api/projects?reset',auth)).status,502);
  assert.equal(forwarded.filter(url=>url==='/api/projects?reset').length,1,'no replay after the origin accepted the request');
  assert.equal((await request('/'+prefix+'/health',auth)).status,200);
  const target='/'+prefix+'/api/projects?scope=a%2Fb';
  for(let i=0;i<121;i++)assert.equal(await services.entryHealthy(),true,'routine probes must not exhaust the password failure budget');
  const history='/'+prefix+'/api/threads/private-thread/huddle/conversations?peerId=private-peer';
  assert.equal((await request(history)).status,401);
  assert.equal((await request(history,auth)).status,401);
  assert.equal((await request(history,{...auth,...proof(history)})).status,200);
  assert.equal((await request(history,auth,'POST')).status,404);
  const good=await request(target,{...auth,...proof(target),'x-public-request-target':'/forged','x-public-proxy-secret':'forged'});
  assert.equal(good.status,200);assert.deepEqual(JSON.parse(good.body),{route:'/api/projects?scope=a%2Fb',original:target});
  assert.equal((await request(target,{...auth,...proof('/api/projects?scope=a%2Fb')})).status,401,'prefix is signed too');
  // Pair claims use the same trusted external target before a device token exists.
  assert.equal((await request('/'+prefix+'/api/pair/claim',auth,'POST')).status,401);
  const claim='/'+prefix+'/api/pair/claim';
  assert.equal((await request(claim,{...auth,...proof(claim,'POST')},'POST')).status,200);
  assert.equal((await request('/downloads/android.apk')).body,'test-apk');
  await new Promise((resolve,reject)=>{
    const target='/'+prefix+'/ws?token=test',ws=new WebSocket(`ws://127.0.0.1:${port}${target}`,{headers:{...auth,...proof(target)},handshakeTimeout:5000});
    ws.once('message',message=>{assert.equal(message.toString(),'connected');ws.close();resolve();});ws.once('error',reject);
  });
  const previousClients=new Set(websocket.clients);
  const wsTarget='/'+prefix+'/ws?token=test';
  const abruptlyClosed=new WebSocket(`ws://127.0.0.1:${port}${wsTarget}`,{headers:{...auth,...proof(wsTarget)},handshakeTimeout:5000});
  await once(abruptlyClosed,'message');
  const origin=[...websocket.clients].find(client=>!previousClients.has(client));
  assert(origin,'the origin accepted the second WebSocket');
  const originClosed=once(origin,'close',{signal:AbortSignal.timeout(2500)});
  abruptlyClosed._socket.resetAndDestroy();
  await originClosed;
  assert.equal(await services.entryHealthy(),true,'the public entry survives a reset from the client');
  // Connection logs batch through a 250ms async flush instead of a synchronous
  // append per failure; give the queue a moment before asserting on it.
  await new Promise(resolve=>setTimeout(resolve,400));
  const log=await fs.readFile(path.join(home,'public-connection.log'),'utf8');
  assert.equal(log.includes(prefix),false,'logs never contain the secret prefix');
  const entries=log.trim().split('\n').map(line=>JSON.parse(line));
  assert(!log.includes('private-thread')&&!log.includes('private-peer'));
  assert(entries.some(entry=>entry.category==='thread_huddle'&&entry.status===404&&entry.source==='entry'));
  assert(entries.some(entry=>entry.route==='/health'&&entry.status===200));
  assert(!entries.some(entry=>entry.route==='/health'&&entry.status===502));
  assert(entries.some(entry=>entry.route==='/api/*'&&entry.source==='entry_to_gateway'&&entry.status===502));
  assert(entries.some(entry=>entry.source==='entry'&&entry.status===404));
  assert(entries.some(entry=>entry.source==='gateway'&&entry.status===401));
  assert(!entries.some(entry=>entry.route==='/health'&&entry.status===401),'routine probes do not crowd real failures out of the log');
  assert(entries.some(entry=>entry.route==='/ws'&&entry.status===101));
  config.publicUrl='https://phone.example.com/'+'b'.repeat(64);await save();
  assert.equal(await services.entryHealthy(),true);
  assert.equal((await request('/'+prefix+'/health',auth)).status,404);
  assert.equal((await request('/'+'b'.repeat(64)+'/health',auth)).status,200);
  config.publicUrl='https://phone.example.com';await save();
  assert.equal((await request('/health',auth)).status,200,'removing a prefix restores legacy clients');
});
