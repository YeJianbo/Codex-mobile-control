// Shared wire contract between the gateway-owned shell lease broker and the Pi
// extension running inside a delegated child process.
import {connect} from 'node:net';

export const PI_SHELL_LEASE_ENV='CODEX_MOBILE_CONTROL_PI_SHELL_LEASE';

export interface PiShellLeaseTarget{path:string;token:string;tools:string;}

export function parsePiShellLease(raw:string|undefined):PiShellLeaseTarget|undefined{
  if(typeof raw!=='string'||!raw.trim())return undefined;
  let parsed:any;
  try{parsed=JSON.parse(raw);}catch{return undefined;}
  const {path,token,tools}=parsed??{};
  if(typeof path!=='string'||!path||typeof token!=='string'||!token)return undefined;
  if(typeof tools!=='string'||!/^file:\/\//i.test(tools))return undefined;
  return {path,token,tools};
}

export function piShellLeaseAbortError():Error{
  const error=Error('Operation aborted');
  error.name='AbortError';
  return error;
}

// The permit covers process creation only. A long test owns no IPC connection.
export function acquirePiShellLease(target:PiShellLeaseTarget,signal?:AbortSignal):Promise<void>{
  return new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(piShellLeaseAbortError());
    const socket=connect(target.path);
    let settled=false;
    let buffer='';
    let timer:ReturnType<typeof setTimeout>|undefined;
    let onAbort:()=>void=()=>{};
    const cleanup=()=>{
      if(timer){clearTimeout(timer);timer=undefined;}
      signal?.removeEventListener('abort',onAbort);
    };
    const fail=(error:Error)=>{
      if(settled)return;
      settled=true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    onAbort=()=>fail(piShellLeaseAbortError());
    signal?.addEventListener('abort',onAbort,{once:true});
    // One deadline across connect, handshake and the entire queue.
    let queued=false;
    timer=setTimeout(()=>fail(Error(queued?'本地子代理命令排队超过 20 秒，未启动命令':'本地子代理命令调度服务 20 秒未响应')),20_000);
    timer.unref?.();
    socket.setEncoding('utf8');
    socket.once('connect',()=>{
      if(settled)return;
      socket.write(JSON.stringify({op:'acquire',token:target.token})+'\n');
    });
    socket.on('data',(chunk:any)=>{
      if(settled)return;
      buffer+=typeof chunk==='string'?chunk:String(chunk);
      let newline:number;
      while((newline=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
        let message:any;
        try{message=JSON.parse(line);}catch{fail(Error('本地子代理 shell 租约响应无效'));return;}
        if(message?.op==='queued'){
          queued=true;
        }else if(message?.op==='granted'){
          settled=true;
          cleanup();
          socket.end();
          resolve();
          return;
        }else if(message?.op==='error'){
          fail(Error(typeof message.error==='string'&&message.error?message.error:'本地子代理 shell 租约被拒绝'));
          return;
        }
      }
      if(buffer.length>64*1024)fail(Error('本地子代理 shell 租约响应过长'));
    });
    socket.on('error',(error:Error)=>fail(Error(`本地子代理 shell 租约连接失败：${error.message}`)));
    socket.on('close',()=>{if(!settled)fail(Error('本地子代理 shell 租约连接已关闭'));});
  });
}
