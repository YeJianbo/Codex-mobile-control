import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import readline from 'node:readline';
import {resolveDesktopCli} from './desktop-cli-resolver.mjs';
import {ensureSharedBackend} from './shared-backend.mjs';

const [configPath,...args]=process.argv.slice(2);
const config=JSON.parse(await fs.readFile(configPath,'utf8'));
const commandIndex=args.indexOf('app-server');
const subcommands=new Set(['daemon','proxy','generate-ts','generate-json-schema','help']);
if(commandIndex<0||subcommands.has(args[commandIndex+1])||args.includes('--print-startup-config')||args.includes('--startup-oauth')||args.includes('--startup-sign-out')||args.includes('--help')||args.includes('-h')) {
  const realCli=await resolveDesktopCli(config.realCli);
  const child=spawn(realCli,args,{stdio:'inherit',windowsHide:true,env:{...process.env,CODEX_CLI_PATH:realCli,PATH:path.dirname(realCli)+path.delimiter+(process.env.PATH||'')}});
  child.once('error',error=>{process.stderr.write(error.message+'\n');process.exitCode=1;});
  child.once('exit',code=>{process.exitCode=code??1;});
} else {
  // Desktop is a client. Closing its stdin must never terminate the shared engine.
  const directory=path.dirname(configPath);
  // Desktop reconnects replace this record. Keep the backend's hidden relay
  // metadata instead of restoring the official-only startup directory.
  const home=config.env?.CODEX_HOME||process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
  const catalog=path.join(home,'codexmate','local-console','backend-model-catalog.json');
  const startup=[];
  for(let i=0;i<args.length;i++){
    if(args[i]==='-c'&&args[i+1]?.startsWith('model_catalog_json=')){i++;continue;}
    startup.push(args[i]);
  }
  try{await fs.access(catalog);startup.splice(startup.indexOf('app-server'),0,'-c','model_catalog_json='+JSON.stringify(catalog));}
  catch(error){if(error.code!=='ENOENT')throw error;else startup.splice(0,startup.length,...args);}
  const temporary=path.join(directory,'startup-args.json.'+process.pid+'.tmp');
  // Policy probes are one-shot helpers; persisting their flags breaks backend restarts.
  if(!args.some(arg=>arg==='--print-startup-config'||arg==='--startup-oauth'||arg==='--startup-sign-out')){
    await fs.writeFile(temporary,JSON.stringify(startup),{mode:0o600});
    await fs.rename(temporary,path.join(directory,'startup-args.json'));
  }
  const endpoint=await ensureSharedBackend(configPath);
  const WebSocket=createRequire(path.join(config.gatewayRoot,'package.json'))('ws');
  const socket=new WebSocket(endpoint.desktopUrl||endpoint.url,{headers:{Authorization:`Bearer ${endpoint.token}`},handshakeTimeout:5000});
  socket.on('error',()=>{});
  await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);socket.once('close',()=>reject(Error('shared backend disconnected')));});
  const reader=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
  reader.on('line',line=>{if(socket.readyState===WebSocket.OPEN)socket.send(line);});
  // Hold only fieldless confirmation cards, never the tool response or
  // the rest of the event stream. A pending prompt remains visible on timeout.
  const held=new Map();
  socket.on('message',data=>{
    const line=data.toString();
    const forward=()=>process.stdout.write(line+'\n');
    if(!line.includes('mcpServer/elicitation/request')&&!line.includes('serverRequest/resolved'))return forward();
    let message;
    try{message=JSON.parse(line);}catch{return forward();}
    if(message?.method==='serverRequest/resolved'){
      const id=message.params?.requestId;
      const pending=held.get(id);
      if(pending&&pending.threadId===message.params?.threadId){
        clearTimeout(pending.timer);
        held.delete(id);
        return;
      }
      return forward();
    }
    const {mode,requestedSchema:schema,threadId}=message?.params??{};
    if(message?.method!=='mcpServer/elicitation/request'||message.id==null||!threadId||
       !['form','openai/form','openaiForm'].includes(mode)||schema?.type!=='object'||
       !schema.properties||Object.keys(schema.properties).length||schema.required?.length)return forward();
    if(held.has(message.id))return;
    const show=()=>{
      if(held.get(message.id)!==pending)return;
      clearTimeout(pending.timer);
      held.delete(message.id);
      forward();
    };
    const pending={threadId,timer:setTimeout(show,250)};
    held.set(message.id,pending);
    void fs.readFile(path.join(directory,'..','remote-approval.json'),'utf8')
      .then(text=>JSON.parse(text).desktopAutoApprove===true).catch(()=>false)
      .then(enabled=>{if(!enabled)show();});
  });
  let expectedClose=false,checkingEndpoint=false;
  // An owner can survive several CLI generations. A lingering WebSocket must
  // not leave Desktop dispatching to the previous CLI until each RPC times out.
  const generation=value=>JSON.stringify([value.bridgePid,value.serverPid,value.url,value.desktopUrl,value.startedAt]);
  const initialGeneration=generation(endpoint);
  const endpointWatch=setInterval(async()=>{
    if(checkingEndpoint||expectedClose)return;
    checkingEndpoint=true;
    try{
      const current=JSON.parse(await fs.readFile(path.join(directory,'endpoint.json'),'utf8'));
      if(generation(current)!==initialGeneration){
        process.stderr.write('[desktop bridge] shared backend generation changed; reconnecting without replay\n');
        reader.close();socket.terminate();process.exit(1);
      }
    }catch(error){
      // Endpoint publication is atomic; removal while the CLI restarts is normal.
      if(error.code!=='ENOENT'){
        process.stderr.write('[desktop bridge] cannot read shared backend endpoint: '+error.message+'\n');
        reader.close();socket.terminate();process.exit(1);
      }
    }finally{checkingEndpoint=false;}
  },1000);
  endpointWatch.unref();
  process.stdin.once('end',()=>{expectedClose=true;clearInterval(endpointWatch);reader.close();socket.close();});
  socket.once('close',()=>{clearInterval(endpointWatch);reader.close();process.exit(expectedClose?0:1);});
}
