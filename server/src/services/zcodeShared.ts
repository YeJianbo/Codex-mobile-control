import fs from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {StringDecoder} from 'node:string_decoder';
import {pathToFileURL} from 'node:url';
import {appHome} from './paths.js';
import type {AgentExecutable} from './agentExecutable.js';

export function sharedZcodeProxy(executable:AgentExecutable){
  const configPath=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG||path.join(appHome(),'zcode-bridge','config.json');
  let config:any;
  try{config=JSON.parse(fs.readFileSync(configPath,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  if(config.enabled!==true)return;
  const key=(value:string)=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
  const cli=executable.args?.[0]||executable.command;
  if(typeof config.cli!=='string'||key(config.cli)!==key(cli))throw Error('ZCode 安装路径已变化，请重新绑定共享后端');
  if(typeof config.proxyPath!=='string'||!path.isAbsolute(config.proxyPath)||!fs.existsSync(config.proxyPath))throw Error('ZCode 共享后端入口不存在');
  return {command:process.execPath,args:[config.proxyPath,'--role','gateway','--config',configPath]};
}

/** Let native startup overlap a cold catalog host's imports and account read.
 * Never fall back to launching a separate CLI for speculative work. */
export async function warmSharedZcodeCatalog(){
  const [{findAgentExecutable},{resolveZcodeWorkspaceCwd},{zcodeEnvironment,readZcodeAccount}]=await Promise.all([
    import('./agentExecutable.js'),import('./zcodeRuntime.js'),import('./zcodeAccount.js'),
  ]);
  const executable=await findAgentExecutable('zcode'),proxy=sharedZcodeProxy(executable);
  const cli=executable.args?.[0]||executable.command;
  const [cwd,env]=await Promise.all([
    proxy?resolveZcodeWorkspaceCwd(process.cwd()):Promise.resolve(process.cwd()),zcodeEnvironment(cli),
  ]);
  // Warm the entitlement read alongside host startup and the shared bridge wake.
  // The real catalog request joins the same cached promise in readZcodeAccount.
  void readZcodeAccount(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).catch(()=>{});
  if(!proxy)return;
  await sharedZcodeTransport(proxy,cwd,env,true);
}

/** Keep the native bridge protocol, without an extra Node process for stdio forwarding. */
export function sharedZcodeTransport(proxy:NonNullable<ReturnType<typeof sharedZcodeProxy>>,cwd:string,env:Record<string,string>,prepareOnly=false){
  const configPath=proxy.args[proxy.args.indexOf('--config')+1];
  const config=JSON.parse(fs.readFileSync(configPath,'utf8'));
  const fd=fs.openSync(config.cli,'r');let wrapped=false;
  try{const prefix=Buffer.alloc(80);fs.readSync(fd,prefix,0,prefix.length,0);wrapped=prefix.toString().startsWith('// Codex Mobile Control: shared ZCode entry.');}
  finally{fs.closeSync(fd);}
  // The existing proxy repairs wrappers removed by a native update.
  if(!wrapped)return;
  const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
  let socket:any,closed=false,resolveDone!:(value:{exitCode:number})=>void;
  const done=new Promise<{exitCode:number}>(resolve=>resolveDone=resolve);
  // The shared backend parses exactly one JSON document per message, so the raw
  // byte stream is re-framed on complete NDJSON lines: half lines and split
  // UTF-8 sequences stay buffered until a newline arrives. A long line is never
  // a fragmentation condition — only the backend payload cap bounds a frame.
  const maxFrame=32*1024*1024,maxQueue=32*1024*1024;
  const decoder=new StringDecoder('utf8');
  let frame='',attached=false,stdinEnded=false,timer:any;
  const queue:string[]=[];let queuedBytes=0;
  const close=(exitCode=0)=>{
    if(closed)return;closed=true;
    clearTimeout(timer);socket?.removeAllListeners();socket?.terminate();
    stdin.destroy();stdout.end();stderr.end();
    resolveDone({exitCode});
  };
  stdin.on('error',()=>{}); // Destroying during an in-flight write must not crash the gateway.
  const flush=()=>{
    while(queue.length&&attached&&!closed){const line=queue.shift()!;queuedBytes-=Buffer.byteLength(line);socket.send(line);}
  };
  const finishIfDrained=()=>{
    if(stdinEnded&&attached&&!closed&&!frame&&!queue.length)close(0);
  };
  stdin.on('data',(chunk:Buffer)=>{
    if(closed||stdinEnded)return;
    const text=frame+decoder.write(chunk);
    let start=0;
    for(;;){
      const index=text.indexOf('\n',start);
      if(index<0)break;
      const line=text.slice(start,index);start=index+1;
      if(Buffer.byteLength(line)>maxFrame)return close(1);
      queue.push(line);queuedBytes+=Buffer.byteLength(line);
    }
    frame=text.slice(start);
    if(Buffer.byteLength(frame)>maxFrame)return close(1);
    // A definite failure beats buffering without bound when the backend stalls.
    if(queuedBytes>maxQueue)return close(1);
    flush();finishIfDrained();
  });
  stdin.on('finish',()=>{
    if(closed)return;
    stdinEnded=true;decoder.end();
    // EOF inside a line is an unfinished frame, never a final message.
    if(frame)return close(1);
    finishIfDrained();
  });
  void (async()=>{
    const {connectSharedZcode}=await import(new URL('zcode-shared-backend.mjs',pathToFileURL(proxy.args[0])).href);
    socket=await connectSharedZcode(configPath);
    if(closed){socket.terminate();return;}
    socket.on('error',()=>close(1));socket.on('close',()=>close(1));
    timer=setTimeout(()=>close(1),prepareOnly?3000:10000);timer.unref();
    socket.on('message',(data:Buffer)=>{
      if(closed)return;
      if(!attached||prepareOnly){
        let message:any;try{message=JSON.parse(data.toString());}catch{close(1);return;}
        if(prepareOnly){
          if(attached){if(message.id==='catalog-warm')close(message.error?1:0);return;}
          if(message.type!=='attached')return;
          if(message.pid!==null)return close();
          // A bridge-local observer RPC wakes a sleeping workspace without
          // subscribing, claiming a session or forwarding a command to the CLI.
          attached=true;
          socket.send(JSON.stringify({id:'catalog-warm',method:'bridge/lease',params:{action:'observe'}}));
          return;
        }
        if(message.type==='attached'){
          attached=true;clearTimeout(timer);
          // Frames written before attach are drained here, in write order.
          flush();finishIfDrained();return;
        }
      }
      if(!stdout.write(data.toString()+'\n'))socket.pause();
    });
    stdout.on('drain',()=>socket?.resume());
    socket.send(JSON.stringify({type:'attach',role:'gateway',cwd,env:Object.fromEntries(Object.entries(env).filter(([name])=>name.startsWith('ZCODE_')))}));
  })().catch(()=>close(1));
  return {stdin,stdout,stderr,then:done.then.bind(done),kill(){close();return true;}};
}
