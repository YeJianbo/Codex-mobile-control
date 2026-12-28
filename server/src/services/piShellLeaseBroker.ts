// Pace process starts across local Pi agents. Long-lived VM tests should
// never hold up unrelated commands for their entire duration.
import {createServer,type Server,type Socket} from 'node:net';
import {randomBytes} from 'node:crypto';
import {gatewayPolicy} from './gatewayPolicy.js';
import {freemem,tmpdir,totalmem} from 'node:os';
import path from 'node:path';
import {unlink} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

export interface PiShellLeaseEndpoint{path:string;token:string;}
export interface PiShellLeaseService extends PiShellLeaseEndpoint{close():Promise<void>;}

interface Connection{socket:Socket;phase:'hello'|'waiting'|'closed';}

let pending:Promise<PiShellLeaseService>|undefined;

export function ensurePiShellLeaseBroker():Promise<PiShellLeaseService>{
  if(!pending){
    const starting=startBroker();
    pending=starting;
    starting.catch(()=>{if(pending===starting)pending=undefined;});
  }
  return pending;
}

export async function closePiShellLeaseBroker():Promise<void>{
  const current=pending;
  pending=undefined;
  if(!current)return;
  try{await (await current).close();}catch{}
}

export async function piShellLeaseChildEnv(piRoot:string):Promise<string>{
  const service=await ensurePiShellLeaseBroker();
  const tools=pathToFileURL(path.join(piRoot,'dist','core','tools','index.js')).href;
  return JSON.stringify({path:service.path,token:service.token,tools});
}

async function startBroker():Promise<PiShellLeaseService>{
  const token=randomBytes(24).toString('hex');
  const pipePath=process.platform==='win32'
    ?`\\\\.\\pipe\\cmc-pi-shell-${process.pid}-${randomBytes(6).toString('hex')}`
    :path.join(tmpdir(),`cmc-pi-shell-${process.pid}-${randomBytes(6).toString('hex')}.sock`);
  const reserve=Math.min(2*1024**3,totalmem()*0.1);
  let lowSince:number|undefined;
  // Short bursts of up to three commands pass immediately.
  const startSpacingMs=250;
  let nextStart=0;
  let closed=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const waiters:Connection[]=[];
  const connections=new Set<Connection>();

  function pump(){
    if(timer){clearTimeout(timer);timer=undefined;}
    if(closed)return;
    while(waiters.length&&(waiters[0].phase!=='waiting'||waiters[0].socket.destroyed))waiters.shift();
    if(!waiters.length){lowSince=undefined;return;}
    const now=performance.now();
    const low=freemem()<reserve;
    if (low) lowSince ??= now;
    else lowSince = undefined;
    const lowElapsed = low ? now - lowSince! : 0;
    const action = gatewayPolicy.pi_shell_action(low ? 1 : 0, lowElapsed, nextStart, now, startSpacingMs);
    if (action === 2) {
      for (const connection of waiters.splice(0)) {
        connection.phase = 'closed';
        connection.socket.end(JSON.stringify({op: 'error', error: '本机可用内存持续不足，未启动命令'}) + '\n');
      }
      lowSince = undefined;
      return;
    }
    if (action === 1) {
      const wait = gatewayPolicy.pi_shell_wait_ms(low ? 1 : 0, nextStart, now, startSpacingMs);
      timer = setTimeout(() => { timer = undefined; pump(); }, Math.max(1, wait));
      timer.unref?.();
      return;
    }
    const connection=waiters.shift()!;
    connection.phase='closed';
    nextStart=Math.max(nextStart,now)+startSpacingMs;
    connection.socket.end(JSON.stringify({op:'granted'})+'\n');
    if(waiters.length)pump();
  }

  function attach(socket:Socket){
    const connection:Connection={socket,phase:'hello'};
    connections.add(connection);
    let buffer='';
    socket.setEncoding('utf8');
    socket.on('data',(chunk:any)=>{
      if(connection.phase==='closed')return;
      buffer+=typeof chunk==='string'?chunk:String(chunk);
      let newline:number;
      while((newline=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
        let message:any;
        try{message=JSON.parse(line);}catch{socket.destroy();return;}
        if(connection.phase==='hello'){
          if(message?.op!=='acquire'||typeof message.token!=='string'||message.token!==token){
            socket.end(JSON.stringify({op:'error',error:'本地子代理 shell 租约未授权'})+'\n');
            socket.destroy();
            return;
          }
          connection.phase='waiting';
          waiters.push(connection);
          socket.write(JSON.stringify({op:'queued'})+'\n');
          pump();
          return;
        }
      }
      if(buffer.length>64*1024)socket.destroy();
    });
    socket.on('error',()=>{/* close removes the waiter */});
    socket.on('close',()=>{
      connections.delete(connection);
      if(connection.phase==='waiting'){
        const index=waiters.indexOf(connection);
        if(index>=0)waiters.splice(index,1);
        connection.phase='closed';
        pump();
      }else{
        connection.phase='closed';
      }
    });
  }

  const server:Server=createServer(attach);
  await new Promise<void>((resolve,reject)=>{
    const onError=(error:Error)=>{
      server.removeListener('listening',onListening);
      reject(error);
    };
    const onListening=()=>{
      server.removeListener('error',onError);
      server.on('error',()=>{});
      server.unref?.();
      resolve();
    };
    server.once('error',onError);
    server.once('listening',onListening);
    server.listen(pipePath);
  });

  const close=async()=>{
    if(closed)return;
    closed=true;
    if(timer){clearTimeout(timer);timer=undefined;}
    for(const connection of connections){
      connection.phase='closed';
      connection.socket.destroy();
    }
    connections.clear();
    waiters.length=0;
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    if(process.platform!=='win32'){try{await unlink(pipePath);}catch{}}
  };

  return {path:pipePath,token,close};
}
