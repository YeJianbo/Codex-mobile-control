import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {relayDesktop} from './claude-desktop.mjs';
import {relayMixed} from './claude-mixed-runtime.mjs';
import {isHotBridgeActive} from './claude-mixed-hot-bridge.mjs';

const port=Number(process.env.CLAUDE_DESKTOP_RELAY_PORT||25820);
const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
const dir=path.join(home,'codexmate','local-console');
const server=http.createServer((req,res)=>{
  if(req.method==='GET'&&req.url==='/health'){
    res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
    res.end(JSON.stringify({service:'claude-desktop-relay'}));
    return;
  }
  Promise.resolve().then(()=>(isHotBridgeActive(dir)?relayMixed:relayDesktop)(req,res,{dir})).catch(()=>{
    if(res.headersSent){res.destroy();return;}
    res.writeHead(502,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{type:'api_error',message:'Claude upstream request failed'}}));
  });
});
server.listen(port,'127.0.0.1');
