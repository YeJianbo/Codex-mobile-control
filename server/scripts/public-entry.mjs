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

function connectionLog(req,status,target=req.url,source='entry',upstreamError) {
  // Record connection failures without addresses, query strings or credentials.
  const pathname=(target||'/').split('?',1)[0];
  if(status<400&&pathname!=='/health'&&pathname!=='/ws')return;
  const route=['/health','/ws'].includes(pathname)?pathname:'/api/*';
  const client=(req.headers['user-agent']||'').startsWith('okhttp/')?'android':'other';
  // Logs batch through the microtask queue: a synchronous append per failed
  // request gave a scanner direct write pressure on the entry's event loop.
  const category=/^\/api\/threads\/[^/]+\/huddle\/conversations$/.test(pathname)?'thread_huddle':
    /^\/api\/threads\/[^/]+\/usage$/.test(pathname)?'thread_usage':
    /^\/api\/threads\/[^/]+\/auto-continue$/.test(pathname)?'thread_auto_continue':
    pathname.startsWith('/api/threads/')&&pathname.includes('/output-file/')?'output_file':
    pathname==='/api/threads'||pathname.startsWith('/api/threads/')?'threads':pathname.startsWith('/api/pair/')?'pair':undefined;
  const failure=status>=400?{entryPid:process.pid,source,upstreamError,category}:{};
  logQueue.push(JSON.stringify({time:new Date().toISOString(),route,status,client,...failure})+'\n');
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
    return target?{target,current,allowed:permittedPublicRequest(req.method,target)}:null;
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
// During a gateway cutover the origin may refuse a TCP connection. Keep
// the incoming stream paused until TLS is ready. No body is buffered for
// replay, and no request that reached the origin can be submitted again.
const connectDelays=[200,400,800,1200,1400,1400,1500,1500];
function forwardToGateway(req,route,client,{response,upgrade,failure}){
  const deadline=performance.now()+8800;
  const download=isPublicAndroidDownload(req.method,route.target);
  let timer,upstream,attempt=0;
  function cancel(){
    clearTimeout(timer);
    if(!client.writableFinished)upstream?.destroy();
  }
  client.once('close',cancel);
  function connect(){
    if(client.destroyed)return;
    if(attempt){
      const fresh=publicRequest(req);
      if(!fresh?.allowed||fresh.target!==route.target)return failure(404);
      if(!authorized(req,fresh.current))return failure(401);
      if(performance.now()>=deadline)return failure(502,'ECONNREFUSED');
    }
    const request=https.request({hostname:'localhost',port:gateway.port,path:route.target,
      method:req.method,headers:upstreamHeaders(req),ca,servername:'localhost'},response);
    upstream=request;
    // Only connection establishment is bounded here. Once handed off,
    // streams and long-running commands use their normal client deadlines.
    timer=setTimeout(()=>request.destroy(Object.assign(Error('gateway connect timeout'),{code:'ETIMEDOUT'})),
      Math.max(1,deadline-performance.now())).unref();
    if(upgrade)request.once('upgrade',(res,remote,head)=>{
      client.off('close',cancel);
      upgrade(res,remote,head);
    });
    let forwarded=false;
    request.once('socket',socket=>{
      function send(){
        if(client.destroyed||request.destroyed||request!==upstream)return;
        clearTimeout(timer);
        forwarded=true;
        if(upgrade)request.end();
        else req.pipe(request);
      }
      if(socket.connecting||socket.secureConnecting)socket.once('secureConnect',send);
      else send();
    });
    request.on('error',error=>{
      if(client.destroyed||request!==upstream)return;
      clearTimeout(timer);
      const delay=connectDelays[attempt];
      // A tunnel can finish the empty chunk after the first refused socket.
      // Until send() runs no request bytes have been forwarded.
      if(!forwarded&&!request.headersSent&&!download&&error.code==='ECONNREFUSED'&&
         delay&&performance.now()+delay<=deadline){
        upstream=undefined;
        attempt++;
        timer=setTimeout(connect,delay).unref();
        return;
      }
      failure(502,error.code||'connection_error');
    });
  }
  connect();
}

const server=http.createServer((req,res)=>{
  const route=publicRequest(req);
  // PublicServices probes the configured (possibly prefixed) health URL.
  // A missing credential here is the expected 401, not a failed password.
  if(route?.allowed&&route.target==='/health'&&req.headers['x-remote-password']===undefined){
    res.writeHead(401,{'Cache-Control':'no-store'}).end();return;
  }
  let source='entry',upstreamError;
  res.once('finish',()=>connectionLog(req,res.statusCode,route?.target,source,upstreamError));
  if(limited()){
    res.writeHead(429,{'Cache-Control':'no-store','Retry-After':'30'}).end();return;
  }
  if(!route?.allowed){res.writeHead(404,{'Cache-Control':'no-store'}).end();return;}
  if(!isPublicAndroidDownload(req.method,route.target)&&!authorized(req,route.current)){noteFailure();res.writeHead(401,{'Cache-Control':'no-store'}).end();return;}
  forwardToGateway(req,route,res,{
    response(response){
      source='gateway';
      res.writeHead(response.statusCode||502,response.headers);
      response.pipe(res);
    },
    failure(status,code){
      if(code){source='entry_to_gateway';upstreamError=code;}
      if(!res.headersSent)res.writeHead(status,{'Cache-Control':'no-store'}).end();
      else res.destroy();
    },
  });
});
server.on('upgrade',(req,socket,head)=>{
  socket.on('error',()=>socket.destroy());
  if(limited()){connectionLog(req,429);reject(socket,'429 Too Many Requests','overloaded');return;}
  const route=publicRequest(req);
  if(!route?.allowed){connectionLog(req,404,route?.target);reject(socket,'404 Not Found','not_found');return;}
  if(!authorized(req,route.current)){noteFailure();connectionLog(req,401,route.target);reject(socket,'401 Unauthorized','unauthorized');return;}
  forwardToGateway(req,route,socket,{
    failure(status,code){
      connectionLog(req,status,route.target,code?'entry_to_gateway':'entry',code);
      if(code)socket.destroy();
      else reject(socket,status===404?'404 Not Found':'401 Unauthorized','unauthorized');
    },
    response(response){
      response.resume();
      connectionLog(req,response.statusCode||502,route.target,'gateway');
      reject(socket,`${response.statusCode||502} Rejected`,'upstream_rejected');
    },
    upgrade(response,remote,remoteHead){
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
    },
  });
});
await startTunnelRelays(settings.tunnelRelay);
server.listen(port,'127.0.0.1',()=>console.log(`Public API entry listening on 127.0.0.1:${port}`));
