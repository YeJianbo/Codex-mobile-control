import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {permittedPublicRequest,isPublicAndroidDownload} from './public-routes.mjs';
import {publicAccessRequestTarget} from '../dist/services/publicAccessUrl.js';
import {startTunnelRelays} from './tunnel-relay.mjs';

const home=process.env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control');
const settings=JSON.parse(fs.readFileSync(path.join(home,'public-access.json'),'utf8'));
const gateway=JSON.parse(fs.readFileSync(path.join(home,'server.json'),'utf8'));
if(!gateway.https?.enabled)throw new Error('Gateway HTTPS must be enabled before public access');
const ca=fs.readFileSync(gateway.https.certPath);
const passwordHash=Buffer.from(settings.passwordSha256,'hex');
if(passwordHash.length!==32)throw new Error('Invalid public password hash');
if(typeof settings.proxySecret!=='string'||settings.proxySecret.length<40)throw new Error('Invalid public proxy secret');
const port=Number(settings.port);
if(!Number.isInteger(port)||port<1024||port>65535||port===gateway.port)throw new Error('Invalid public entry port');

function connectionLog(req,status,target=req.url) {
  // Record connection failures without addresses, query strings or credentials.
  const pathname=new URL(target||'/', 'http://localhost').pathname;
  if(status<400&&pathname!=='/health'&&pathname!=='/ws')return;
  const route=['/health','/ws'].includes(pathname)?pathname:'/api/*';
  const client=(req.headers['user-agent']||'').startsWith('okhttp/')?'android':'other';
  // Logs batch through the microtask queue: a synchronous append per failed
  // request gave a scanner direct write pressure on the entry's event loop.
  logQueue.push(JSON.stringify({time:new Date().toISOString(),route,status,client})+'\n');
  if(logQueue.length>=64)flushLog();
  else logTimer??=setTimeout(flushLog,250).unref();
}
let logQueue=[],logTimer,logWrite=Promise.resolve();
function flushLog(){
  clearTimeout(logTimer);logTimer=undefined;
  const lines=logQueue;logQueue=[];
  if(!lines.length)return;
  const payload=lines.join('');
  // Serialized writes: appends and the >256KB rewrite must never reorder, or
  // the rewrite would silently swallow appends queued before it.
  logWrite=logWrite.then(()=>{
    try{
      const file=path.join(home,'public-connection.log');
      let over=false;
      try{over=fs.statSync(file).size>262144;}catch{}
      over?fs.writeFile(file,payload,()=>{}):fs.appendFile(file,payload,()=>{});
    }catch{}
  }).catch(()=>{});
}

// The access config is cached by file identity: one stat per request replaces a
// synchronous read + JSON.parse, and rotation (password change, revocation)
// is picked up the moment the file changes. A transient read failure keeps
// serving the last known-good config; a deleted file fails closed.
let accessCache;
function currentAccess(){
  const file=path.join(home,'public-access.json');
  let stat;
  try{stat=fs.statSync(file,{bigint:true});}
  catch(error){
    // A deleted file is a confirmed removal and fails closed; any other stat
    // failure is transient and keeps the last known-good config available.
    if(error?.code==='ENOENT'){accessCache=undefined;return null;}
    return accessCache?.value??null;
  }
  const stamp=JSON.stringify([String(stat.ino),String(stat.mtimeNs),String(stat.size)]);
  if(accessCache?.stamp===stamp)return accessCache.value;
  let value;
  try{
    value=JSON.parse(fs.readFileSync(file,'utf8'));
    if(Buffer.from(value.passwordSha256,'hex').length!==32)throw new Error('Invalid public password hash');
    if(typeof value.proxySecret!=='string'||value.proxySecret.length<40)throw new Error('Invalid public proxy secret');
  }catch{
    // A malformed or half-written replacement must not take the entry down:
    // keep serving the previous config until a readable one lands.
    return accessCache?.value??null;
  }
  accessCache={stamp,value};
  return value;
}

// Bounded failure limiter: sustained 401/404 storms (wrong passwords, scanners)
// stop claiming upstream sockets. Normal clients never reach the threshold.
let failureWindow={start:0,count:0},limitedUntil=0;
function noteFailure(){
  // Only repeated 401s (wrong passwords) feed the limiter; transient 404s from
  // config rotation must not lock out legitimate clients. Once latched, the
  // cooldown runs its course instead of being extended by further failures.
  if(Date.now()<limitedUntil)return;
  const now=Date.now();
  if(now-failureWindow.start>=60000)failureWindow={start:now,count:1};
  else if(++failureWindow.count>=120)limitedUntil=now+60000;
}
function limited(){return Date.now()<limitedUntil;}

function authorized(req,current){
  const supplied=req.headers['x-remote-password'];
  const digest=crypto.createHash('sha256').update(typeof supplied==='string'?supplied:'').digest();
  try{
    const expected=Buffer.from(current.passwordSha256,'hex');
    return expected.length===32&&crypto.timingSafeEqual(expected,digest);
  }catch{return false;}
}
function publicRequest(req){
  try{
    const current=currentAccess();
    if(!current)return null;
    // Keep the already-public signed APK URL stable for existing update links.
    const target=isPublicAndroidDownload(req.method,req.url)?req.url:publicAccessRequestTarget(req.url||'/',current.publicUrl);
    return target&&permittedPublicRequest(req.method,target)?{target,current}:null;
  }catch{return null;}
}
function reject(socket,status,message){
  const body=JSON.stringify({error:message});
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n${body}`);
}
function upstreamHeaders(req){
  const headers={...req.headers,host:`localhost:${gateway.port}`};
  delete headers['x-remote-password'];
  delete headers['cf-access-jwt-assertion'];
  delete headers['cf-connecting-ip'];
  delete headers['x-forwarded-for'];
  headers['x-public-request-target']=req.url;
  headers['x-public-proxy-secret']=settings.proxySecret;
  return headers;
}
const server=http.createServer((req,res)=>{
  // /health stays outside the limiter so monitoring survives an attack storm.
  if(limited()&&!req.url?.startsWith('/health')){
    // Log the rejected attempt: an attack window invisible in the log defeats
    // the point of keeping one.
    res.once('finish',()=>connectionLog(req,429));
    res.writeHead(429,{'Cache-Control':'no-store','Retry-After':'30'}).end();return;
  }
  const route=publicRequest(req);
  res.once('finish',()=>connectionLog(req,res.statusCode,route?.target));
  if(!route){res.writeHead(404,{'Cache-Control':'no-store'}).end();return;}
  if(!isPublicAndroidDownload(req.method,route.target)&&!authorized(req,route.current)){noteFailure();res.writeHead(401,{'Cache-Control':'no-store'}).end();return;}
  const upstream=https.request({hostname:'localhost',port:gateway.port,path:route.target,method:req.method,headers:upstreamHeaders(req),ca,servername:'localhost'},response=>{
    res.writeHead(response.statusCode||502,response.headers);
    response.pipe(res);
  });
  upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502).end();else res.destroy();});
  req.pipe(upstream);
});
server.on('upgrade',(req,socket,head)=>{
  socket.on('error',()=>socket.destroy());
  if(limited()&&!req.url?.startsWith('/health')){reject(socket,'429 Too Many Requests','overloaded');return;}
  const route=publicRequest(req);
  if(!route){connectionLog(req,404);reject(socket,'404 Not Found','not_found');return;}
  if(!authorized(req,route.current)){noteFailure();connectionLog(req,401,route.target);reject(socket,'401 Unauthorized','unauthorized');return;}
  const upstream=https.request({hostname:'localhost',port:gateway.port,path:route.target,method:'GET',headers:upstreamHeaders(req),ca,servername:'localhost'});
  const abortUpgrade=()=>upstream.destroy();
  socket.once('close',abortUpgrade);
  upstream.on('upgrade',(response,remote,remoteHead)=>{
    socket.off('close',abortUpgrade);
    remote.on('error',()=>remote.destroy());
    if(socket.destroyed){remote.destroy();return;}
    // A TCP reset closes only one side of this pipe. Tear down its peer without
    // truncating the frames that pipe() is still flushing after a graceful EOF.
    socket.once('close',hadError=>{if(hadError||!socket.readableEnded)remote.destroy();});
    remote.once('close',hadError=>{if(hadError||!remote.readableEnded)socket.destroy();});
    connectionLog(req,response.statusCode||101,route.target);
    socket.write(`HTTP/1.1 ${response.statusCode||101} Switching Protocols\r\n`);
    for(const [name,value] of Object.entries(response.headers))if(value)socket.write(`${name}: ${value}\r\n`);
    socket.write('\r\n');
    if(remoteHead.length)socket.write(remoteHead);
    if(head.length)remote.write(head);
    socket.pipe(remote).pipe(socket);
  });
  upstream.on('response',response=>{response.resume();connectionLog(req,response.statusCode||502,route.target);reject(socket,`${response.statusCode||502} Rejected`,'upstream_rejected');});
  upstream.on('error',()=>{if(!socket.destroyed){connectionLog(req,502,route.target);socket.destroy();}});
  upstream.end();
});
await startTunnelRelays(settings.tunnelRelay);
server.listen(port,'127.0.0.1',()=>console.log(`Public API entry listening on 127.0.0.1:${port}`));
