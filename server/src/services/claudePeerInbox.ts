import {execFileSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readdirSync,readFileSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {SubmissionFailure} from './submissionErrors.js';

// Claude Code's local cross-session inbox. A desktop session that is still
// running owns its transcript; the only supported way for another local
// process to add a user message is this socket protocol. We register the
// gateway as a local peer once, then send `<cross-session-message>` frames to
// the desktop peer's inbox, so the desktop process stays the single writer of
// the JSONL transcript and processes the message in the same conversation.
export const CLAUDE_PEER_SENDER_NAME='Codex Mobile Control';
const MOBILE_BANNER='[此消息来自用户本人在手机端（Codex Mobile Control）发送，请直接在本会话正常回复；不要调用 SendMessage 回发给发送方。]';

const claudeHome=()=>process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),'.claude');
const sessionsDir=()=>path.join(claudeHome(),'sessions');
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};

type Registration={
  pid:number;pipePath:string;from:string;sessionId:string;
  procStart:string;pidDomain:string;startedAt:number;token:string;version:string;
  peerFile:string;keyFile:string;server:net.Server;
};
let registration:Registration|undefined;
let pending:Promise<Registration>|undefined;

function windowsProcessStart(pid:number){
  const root=process.env.SystemRoot||'C:\\Windows';
  const powershell=path.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const output=execFileSync(powershell,['-NoProfile','-NonInteractive','-Command',`(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`],{encoding:'utf8',timeout:5000,windowsHide:true}).trim();
  if(!/^\d{17,20}$/.test(output))throw Error('无法读取进程启动时间');
  return output;
}

function writeRegistrationFiles(reg:Registration){
  const now=Date.now();
  writeFileSync(reg.keyFile,JSON.stringify({peerToken:reg.token,procStartFt:reg.procStart,pidDomain:reg.pidDomain}),{mode:0o600});
  writeFileSync(reg.peerFile,JSON.stringify({
    pid:reg.pid,
    sessionId:reg.sessionId,
    cwd:process.cwd(),
    startedAt:reg.startedAt,
    procStart:reg.procStart,
    version:reg.version,
    peerProtocol:1,
    peerFeatures:['notify_idle','artifact_yield'],
    kind:'interactive',
    entrypoint:'sdk-ts',
    hostSessionId:`local_${randomUUID()}`,
    pidDomain:reg.pidDomain,
    asksForConvertedSkills:null,
    messagingSocketPath:reg.pipePath,
    name:CLAUDE_PEER_SENDER_NAME,
    nameSince:reg.startedAt,
    updatedAt:now,
    status:'idle',
    statusUpdatedAt:now,
  }));
}

async function createRegistration(version:string):Promise<Registration>{
  if(process.platform!=='win32')throw new SubmissionFailure('not_started','当前系统不支持向运行中的 Claude Desktop 会话发送消息');
  const pid=process.pid;
  const procStart=windowsProcessStart(pid);
  const pidDomain=`win32:${os.hostname().toLowerCase()}`;
  const pipePath=`\\\\.\\pipe\\LOCAL\\cc-msg-${randomBytes(16).toString('hex')}`;
  const dir=sessionsDir();
  mkdirSync(dir,{recursive:true});
  // Remove our own stale registrations left behind by a previous gateway
  // process that was killed before it could clean up.
  for(const name of readdirSync(dir)){
    if(!name.endsWith('.json'))continue;
    const stalePid=Number(name.slice(0,-5));
    if(!Number.isInteger(stalePid)||stalePid===pid||alive(stalePid))continue;
    try{
      const row=JSON.parse(readFileSync(path.join(dir,name),'utf8'));
      if(row?.name!==CLAUDE_PEER_SENDER_NAME)continue;
      unlinkSync(path.join(dir,name));
      for(const key of readdirSync(dir))if(key.startsWith(`${stalePid}.`)&&key.endsWith('.key'))try{unlinkSync(path.join(dir,key));}catch{}
    }catch{}
  }
  const server=net.createServer(socket=>{
    // The receiving side may send delivery notices or a peer reply back to the
    // sender address. Phones read replies from the desktop transcript, so
    // inbound frames are drained and ignored.
    socket.on('data',()=>{});
    socket.on('error',()=>{});
  });
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(pipePath,()=>{server.off('error',reject);resolve();});
  });
  (server as unknown as {unref?:()=>void}).unref?.();
  const reg:Registration={
    pid,pipePath,from:`uds:${pipePath}`,sessionId:randomUUID(),procStart,pidDomain,startedAt:Date.now(),
    token:randomBytes(16).toString('hex'),version,
    peerFile:path.join(dir,`${pid}.json`),
    keyFile:path.join(dir,`${pid}.${randomBytes(32).toString('hex')}.key`),
    server,
  };
  try{writeRegistrationFiles(reg);}
  catch(error){try{server.close();}catch{}throw error;}
  process.once('exit',()=>{
    try{unlinkSync(reg.peerFile);}catch{}
    try{unlinkSync(reg.keyFile);}catch{}
    try{reg.server.close();}catch{}
  });
  return reg;
}

async function ensureRegistration(version:string){
  if(registration&&existsSync(registration.peerFile)&&existsSync(registration.keyFile)){
    if(registration.version!==version){registration.version=version;try{writeRegistrationFiles(registration);}catch{}}
    return registration;
  }
  pending??=createRegistration(version).then(reg=>{registration=reg;return reg;}).finally(()=>{pending=undefined;});
  return pending;
}

export type ClaudePeerInboxInput={pid:number;sessionId:string;text:string;fromMode:'bypass'|'prompting'};

export function claudePeerInboxFrame(input:{from:string;fromMode:'bypass'|'prompting';text:string;msgId?:string}){
  const msgId=input.msgId||randomUUID();
  const content=`<cross-session-message from="${input.from}" from-name="${CLAUDE_PEER_SENDER_NAME}" from-mode="${input.fromMode}">\n${MOBILE_BANNER}\n\n${input.text}\n</cross-session-message>`;
  return {
    msgV:1,
    msg_id:msgId,
    type:'user',
    message:{role:'user',content},
    priority:'next',
    from:input.from,
  };
}

async function sendToDesktop(input:ClaudePeerInboxInput):Promise<void>{
  if(process.platform!=='win32')throw new SubmissionFailure('not_started','当前系统不支持向运行中的 Claude Desktop 会话发送消息');
  if(!input.text.trim())throw Error('请输入消息或添加附件');
  const dir=sessionsDir();
  let receiver:{sessionId?:string;messagingSocketPath?:string;version?:string};
  try{receiver=JSON.parse(readFileSync(path.join(dir,`${input.pid}.json`),'utf8'));}
  catch{throw new SubmissionFailure('failed','Claude Desktop 会话的消息通道不可用，请稍后重试');}
  const socketPath=receiver.messagingSocketPath;
  if(receiver.sessionId!==input.sessionId||typeof socketPath!=='string'||!socketPath)
    throw new SubmissionFailure('failed','Claude Desktop 会话的消息通道不可用，请稍后重试');
  let token:string|undefined,newest=0;
  for(const name of readdirSync(dir)){
    if(!name.startsWith(`${input.pid}.`)||!name.endsWith('.key'))continue;
    const file=path.join(dir,name);
    try{
      const stat=statSync(file);
      if(stat.mtimeMs<newest)continue;
      const parsed=JSON.parse(readFileSync(file,'utf8'));
      if(typeof parsed?.peerToken==='string'&&parsed.peerToken){token=parsed.peerToken;newest=stat.mtimeMs;}
    }catch{}
  }
  if(!token)throw new SubmissionFailure('failed','Claude Desktop 会话的消息通道不可用，请稍后重试');
  const reg=await ensureRegistration(typeof receiver.version==='string'&&receiver.version?receiver.version:'2.1.358');
  const frame=claudePeerInboxFrame({from:reg.from,fromMode:input.fromMode,text:input.text});
  await new Promise<void>((resolve,reject)=>{
    const socket=net.connect(socketPath);
    let settled=false;
    const finish=(error?:Error)=>{
      if(settled)return;settled=true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on('error',()=>{});
      socket.destroy();
      if(error)reject(error);else resolve();
    };
    const timer=setTimeout(()=>finish(new SubmissionFailure('uncertain','发送到 Claude Desktop 会话超时，请检查桌面端是否已收到消息')),4000);
    socket.once('error',error=>finish(new SubmissionFailure('failed',`无法连接 Claude Desktop 会话的消息通道：${error.message}`)));
    socket.on('connect',()=>{
      const payload=JSON.stringify({type:'auth',token})+'\n'+JSON.stringify(frame)+'\n';
      // The receiver admits the message into its inbox once both lines reach
      // the pipe; the desktop process picks it up on its own queue.
      socket.write(payload,error=>{
        if(error)finish(new SubmissionFailure('failed',`发送到 Claude Desktop 会话失败：${error.message}`));
        else setTimeout(()=>finish(),80);
      });
    });
  });
}

export const claudePeerInbox={
  send:sendToDesktop,
  frame:claudePeerInboxFrame,
};
