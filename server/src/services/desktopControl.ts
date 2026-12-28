import {hasPublicProxyMarker} from '../routes/auth.js';
import {spawn,type ChildProcess} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {BlockList,createConnection,createServer,isIP} from 'node:net';
import {fileURLToPath} from 'node:url';
import type {IncomingMessage} from 'node:http';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type WebSocket from 'ws';

const networks=new BlockList();
for(const [address,prefix] of [['10.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16],['169.254.0.0',16],['127.0.0.0',8]] as const)networks.addSubnet(address,prefix,'ipv4');
for(const [address,prefix] of [['fc00::',7],['fe80::',10],['::1',128]] as const)networks.addSubnet(address,prefix,'ipv6');
function normalizeDesktopPeer(raw:string){
  let address=(raw||'').split('%')[0]!.trim();
  if(address.toLowerCase().startsWith('::ffff:')&&isIP(address.slice(7))===4)address=address.slice(7);
  return address.toLowerCase();
}
function isPrivatePeer(raw:string){
  const address=normalizeDesktopPeer(raw);
  const version=isIP(address);
  return version!==0&&networks.check(address,version===4?'ipv4':'ipv6');
}
export function isLocalDesktopSocket(request:IncomingMessage){
  if(hasPublicProxyMarker(request.headers)||request.headers['x-forwarded-for']||request.headers.forwarded)return false;
  const address=normalizeDesktopPeer(request.socket.remoteAddress||'');
  const version=isIP(address);
  if(version===0||!networks.check(address,version===4?'ipv4':'ipv6'))return false;
  const loopback=address==='::1'||(version===4&&address.startsWith('127.'));
  return loopback||('encrypted' in request.socket&&request.socket.encrypted===true);
}
type AdministratorState='unavailable'|'active';
export type DesktopDeviceProof={certificate:string;target:string;time:string;nonce:string;signature:string};
type Session={id:string;password:string;port:number;owner:string;peer:string;child:ChildProcess;timer:NodeJS.Timeout;used:boolean;createdAt:number;inputBlocked:boolean;administrator:AdministratorState;disconnect?:()=>void};
const INPUT_BLOCKED_STATUS='[status] input-blocked';
const INPUT_OK_STATUS='[status] input-ok';
// Two water marks for the Windows -> phone direction. Above HIGH the TCP source is
// paused and the WebSocket is allowed to drain; below LOW it is resumed. FUSE is the
// extreme case that ends the session rather than letting memory grow without bound.
// 256KB/64KB rather than 1MB/256KB: at a ~37KB compressed full frame (75% scale)
// 1MB of queued frames is ~27 frames of stale picture - seconds of lag that has to
// drain before anything current is shown, which reads as a frozen screen while the
// desktop keeps changing underneath it. The hysteresis ratio is unchanged.
const HIGH_WATER=256*1024;
const LOW_WATER=64*1024;
const FUSE=8*1024*1024;
export class DesktopControl {
  private sessions=new Map<string,Session>();
  private creating=0;
  private closing=false;
  constructor(private readonly heartbeatMs=10000){}
  private remove(session:Session){
    if(this.sessions.get(session.id)!==session)return;
    this.sessions.delete(session.id);clearTimeout(session.timer);session.disconnect?.();session.child.kill();
  }
  /** Drops sessions that can no longer belong to a live client. */
  private reclaim(owner:string,peer:string){
    // A failed tunnel open or dead client can strand an unattached session; reclaim
    // it once it outlives the client's own 15s attach window instead of blocking
    // new creates until its full expiry timer fires.
    for(const session of this.sessions.values())if(!session.used&&Date.now()-session.createdAt>16000)this.remove(session);
    // The phone stops its tunnel when the page leaves the foreground, but a
    // dropped radio or a killed process can leave the server believing the
    // session is still attached. A new create from the same device is proof
    // that the old one is gone, so take the slot back instead of answering
    // "in use" and making the user retry.
    if(this.sessions.size+this.creating<2)return;
    const normalizedPeer=normalizeDesktopPeer(peer);
    for(const session of this.sessions.values())if(session.owner===owner&&session.peer===normalizedPeer){this.remove(session);return;}
    // 双栈局域网下同一设备可能交替使用 IPv4/IPv6；已校验同一 owner 时优先回收其旧会话。
    for(const session of this.sessions.values())if(session.owner===owner){this.remove(session);return;}
  }
  async create(owner:string,peer:string,scale:50|75|100=100){
    if(process.platform!=='win32')throw Error('远程桌面目前支持 Windows');
    const normalizedPeer=normalizeDesktopPeer(peer);
    this.reclaim(owner,normalizedPeer);
    // An unattached session (client died before attaching) frees its slot within
    // seconds: wait for that instead of failing an attempt the phone would retry
    // blindly. A session another device is actively using keeps its slot and is
    // reported as busy immediately.
    for(let waited=0;this.closing===false&&this.sessions.size+this.creating>=2&&waited<8000;waited+=250){
      if([...this.sessions.values()].every(session=>session.used)&&this.creating===0)break;
      await new Promise(resolve=>setTimeout(resolve,250));
      this.reclaim(owner,normalizedPeer);
    }
    if(this.closing||this.sessions.size+this.creating>=2)throw Error('远程桌面正在使用');
    this.creating++;
    try{
    const reserve=createServer();
    const port=await new Promise<number>((resolve,reject)=>{reserve.once('error',reject);reserve.listen(0,'127.0.0.1',()=>resolve((reserve.address() as {port:number}).port));});
    await new Promise<void>(resolve=>reserve.close(()=>resolve()));
    if(this.closing)throw Error('远程桌面服务已关闭');
    const password=randomBytes(6).toString('base64url');
    const env={...process.env};for(const key of Object.keys(env))if(key.toUpperCase().startsWith('VNC_'))delete env[key];
    Object.assign(env,{VNC_BIND:`127.0.0.1:${port}`,VNC_PASSWORD:password,VNC_TLS:'off',VNC_STATE:'off',VNC_SCALE:String(scale),VNC_CMC_CONTROL:'1'});
    const child=spawn(fileURLToPath(new URL('./vncfree-server.exe',import.meta.url)),[],{windowsHide:true,env,stdio:['pipe','ignore','pipe']});
    const session:Session={id:randomUUID(),password,port,owner,peer:normalizedPeer,child,used:false,createdAt:Date.now(),inputBlocked:false,administrator:'unavailable',timer:setTimeout(()=>{},1)};
    // The VNC server reports UIPI/higher-integrity input blocking on stderr; drain
    // it continuously so the pipe never fills and the phone can show the hint.
    let statusBuffer='';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data',(chunk:string)=>{
      statusBuffer=(statusBuffer+chunk).slice(-8192);
      let newline=statusBuffer.indexOf('\n');
      while(newline>=0){
        const line=statusBuffer.slice(0,newline).trim();statusBuffer=statusBuffer.slice(newline+1);
        if(line===INPUT_BLOCKED_STATUS)session.inputBlocked=true;
        else if(line===INPUT_OK_STATUS)session.inputBlocked=false;
        else if(line==='[status] admin-active'){
          session.administrator='active';
          session.inputBlocked=false;
        }else if(line==='[status] admin-unavailable')session.administrator='unavailable';
        newline=statusBuffer.indexOf('\n');
      }
    });
    child.stderr?.resume();
    child.stdin?.on('error',()=>{session.administrator='unavailable';});
    clearTimeout(session.timer);session.timer=setTimeout(()=>this.remove(session),30000);session.timer.unref();this.sessions.set(session.id,session);
    let failed:Error|undefined;child.once('error',error=>{failed=error;this.remove(session)});child.once('exit',()=>this.remove(session));
    try{
      const deadline=Date.now()+6000;
      while(Date.now()<deadline){
        if(failed||!this.sessions.has(session.id))throw Error('远程桌面服务无法启动');
        const ready=await new Promise<boolean>(resolve=>{const probe=createConnection({host:'127.0.0.1',port});probe.once('connect',()=>{probe.destroy();resolve(true)});probe.once('error',()=>resolve(false));});
        if(ready)return {id:session.id,password};
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      throw Error('远程桌面服务启动超时');
    }catch(error){this.remove(session);throw error;}
    }finally{this.creating--;}
  }
  attach(id:string,owner:string,peer:string,ws:WebSocket,authorized:()=>boolean,deviceProof?:DesktopDeviceProof){
    const session=this.sessions.get(id);
    // The upgrade already authenticated the same device token/certificate; a
    // dual-stack phone may legitimately switch IPv4/IPv6 between create/attach,
    // so require only the same owners and a local private peer.
    if(!session||session.used||session.owner!==owner||!isPrivatePeer(peer)){ws.close(1008,'invalid_session');return;}
    session.used=true;clearTimeout(session.timer);
    session.child.stdin?.end(deviceProof?JSON.stringify({proofId:0,method:'GET',...deviceProof}):undefined);
    // Pointer packets are 6 bytes; Nagle would hold them up behind previous
    // writes and add up to ~40ms of drag latency.
    const tcp=createConnection({host:'127.0.0.1',port:session.port,noDelay:true});
    let stopped=false,awaitingPong=false;
    const close=()=>{if(stopped)return;stopped=true;clearInterval(audit);clearInterval(heartbeat);tcp.destroy();ws.terminate();this.remove(session)};
    const audit=setInterval(()=>{if(!authorized())close()},3000);audit.unref();
    const heartbeat=setInterval(()=>{
      if(awaitingPong||ws.readyState!==1)return close();
      awaitingPong=true;
      try{ws.ping();}catch{close();}
    },this.heartbeatMs);heartbeat.unref();
    ws.on('pong',()=>{awaitingPong=false;});
    session.disconnect=close;
    let paused=false;
    const resumeIfDrained=()=>{
      if(!paused||stopped)return;
      if(ws.bufferedAmount>LOW_WATER)return;
      paused=false;tcp.resume();
    };
    tcp.on('data',data=>{
      if(ws.readyState!==1)return close();
      // The fuse stays as the last resort; the water marks below handle ordinary
      // slow links by stopping the source instead of dropping the session.
      if(ws.bufferedAmount>FUSE)return close();
      if(!paused&&ws.bufferedAmount>=HIGH_WATER){paused=true;tcp.pause();}
      ws.send(data,{binary:true},error=>{if(error)return close();resumeIfDrained();});
    });
    tcp.on('error',close);tcp.on('close',close);
    ws.on('message',(data,binary)=>{if(!binary||!authorized()||!this.sessions.has(session.id))return close();const bytes=Array.isArray(data)?Buffer.concat(data):Buffer.isBuffer(data)?data:Buffer.from(data);if(!tcp.write(bytes))ws.pause();});
    tcp.on('drain',()=>{if(!stopped)ws.resume();});ws.on('error',close);ws.on('close',close);
  }

  sessionStatus(id:string,owner:string){
    const session=this.sessions.get(id);
    if(!session||!session.used||session.owner!==owner)return null;
    return {inputBlocked:session.inputBlocked,administrator:session.administrator};
  }
  close(){this.closing=true;for(const session of [...this.sessions.values()])this.remove(session);}
}
export function registerDesktopControl(app:FastifyInstance,desktop:DesktopControl,token:(request:FastifyRequest)=>string){
  app.post('/api/desktop/session',async(request,reply)=>{
    if(!isLocalDesktopSocket(request.raw))return reply.code(403).send({error:'远程桌面仅支持内网连接'});
    const raw=(request.query as {scale?:string}).scale;
    if(raw!==undefined&&!['50','75','100'].includes(raw))return reply.code(400).send({error:'无效的传输分辨率'});
    const scale=raw===undefined?100:Number(raw) as 50|75|100;
    return reply.header('Cache-Control','no-store').send(await desktop.create(token(request),request.raw.socket.remoteAddress||'',scale));
  });

  app.get('/api/desktop/session/status',async(request,reply)=>{
    if(!isLocalDesktopSocket(request.raw))return reply.code(403).send({error:'远程桌面仅支持内网连接'});
    const id=(request.query as {id?:string}).id||'';
    const status=desktop.sessionStatus(id,token(request));
    if(!status)return reply.code(404).send({error:'会话不存在'});
    return reply.header('Cache-Control','no-store').send(status);
  });
  app.addHook('onClose',async()=>desktop.close());
}
