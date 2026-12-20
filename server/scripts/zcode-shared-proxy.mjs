import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import {connectSharedZcode} from './zcode-shared-backend.mjs';

const args=process.argv.slice(2),value=name=>args[args.indexOf(name)+1];
const role=value('--role'),configPath=value('--config');
if(!['desktop','gateway'].includes(role)||!configPath)throw Error('ZCode shared proxy configuration missing');

/**
 * The shared hub is a multiplexer, never a prerequisite. ZCode must still open
 * a workspace when the hub is down or the install is half-repaired, so every
 * failure before the first relayed frame falls back to a private app-server.
 */
async function direct(config){
  const command=typeof config?.command==='string'&&config.command?config.command:process.execPath;
  const base=Array.isArray(config?.args)?config.args:[];
  if(!base.length)throw Error('ZCode 原生 app-server 入口未配置');
  const env={...process.env};delete env.ZCODE_AGENT_SERVER_COMMAND;delete env.ZCODE_AGENT_SERVER_ARGS_JSON;
  const child=spawn(command,[...base,'app-server','--stdio','--surface','desktop'],{cwd:process.cwd(),env,stdio:['pipe','pipe','pipe'],windowsHide:true});
  child.stderr.pipe(process.stderr);
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  process.stdin.once('end',()=>child.stdin.end());
  child.once('error',error=>{process.stderr.write(String(error.message)+'\n');process.exit(1);});
  child.once('exit',code=>process.exit(code??0));
  process.once('SIGTERM',()=>child.kill());
  process.once('SIGINT',()=>child.kill());
}

let socket;
try{
  let config={};
  try{config=JSON.parse(await fs.readFile(configPath,'utf8'));}catch{}
  if(role==='gateway'){
    if(config.enabled){
      const entry=await fs.open(config.cli,'r');
      let wrapped;
      try{const buffer=Buffer.alloc(80);await entry.read(buffer,0,buffer.length,0);wrapped=buffer.toString().startsWith('// Codex Mobile Control: shared ZCode entry.');}finally{await entry.close();}
      if(!wrapped){
        const lockPath=configPath+'.install-lock';let lock;
        for(let retry=0;!lock;retry++){
          try{lock=await fs.open(lockPath,'wx',0o600);await lock.writeFile(String(process.pid));}
          catch(error){
            if(error.code!=='EEXIST')throw error;
            const pid=Number(await fs.readFile(lockPath,'utf8').catch(()=>''));
            let alive=true;if(pid)try{process.kill(pid,0);}catch(error){if(error.code==='ESRCH')alive=false;}
            if(pid&&!alive){await fs.unlink(lockPath).catch(error=>{if(error.code!=='ENOENT')throw error;});continue;}
            if(retry>=100)throw Error('ZCode 共享入口正在修复，请稍后重试');
            await new Promise(resolve=>setTimeout(resolve,100));
          }
        }
        try{
          const {installSharedZcode}=await import('./zcode-shared-install.mjs');
          await installSharedZcode({cli:config.cli,gatewayRoot:config.gatewayRoot,configPath});
        }finally{await lock.close();await fs.unlink(lockPath);}
      }
    }
  }
  if(role==='desktop'&&config.enabled!==true){await direct(config);}
  else try{
    socket=await connectSharedZcode(configPath);
    const attached=new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('ZCode 共享后端附着超时')),10000);
      socket.on('message',data=>{
        let reply;try{reply=JSON.parse(data.toString());}catch{return reject(Error('ZCode 共享后端响应无效'));}
        if(reply.type==='attached'){clearTimeout(timeout);resolve(reply);return;}
        if(!process.stdout.write(data.toString()+'\n'))socket.pause();
      });
      socket.once('close',()=>{clearTimeout(timeout);reject(Error('ZCode 共享后端已关闭'));});
    });
    socket.send(JSON.stringify({type:'attach',role,cwd:process.cwd(),env:Object.fromEntries(Object.entries(process.env).filter(([name])=>name.startsWith('ZCODE_')))}));
    await attached;
    process.stdout.on('drain',()=>socket.resume());
    const input=createInterface({input:process.stdin});
    input.on('line',line=>{if(socket.readyState===1)socket.send(line);});
    const close=()=>{input.close();socket.close();};
    input.on('close',()=>socket.close());process.once('SIGTERM',close);process.once('SIGINT',close);
    socket.once('close',()=>{input.close();process.exit(process.exitCode||0);});
    socket.on('error',()=>{process.exitCode=1;close();});
  }catch(error){
    socket?.terminate?.();
    process.stderr.write('ZCode 共享后端不可用，回退到原生 app-server：'+String(error?.message||error)+'\n');
    await direct(config);
  }
}catch(error){socket?.terminate();process.stderr.write(String(error.message)+'\n');process.exitCode=1;}
