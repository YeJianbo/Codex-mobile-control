import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {relayMixed} from './claude-mixed-runtime.mjs';
import {MIXED_PORT} from './claude-desktop-mixed-route.mjs';

const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
const dir=path.join(home,'codexmate','local-console');
const server=http.createServer((req,res)=>{
  if(req.method==='GET'&&req.url==='/health'){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({service:'claude-desktop-mixed-relay'}));return;}
  relayMixed(req,res,{dir}).catch(()=>{
    if(res.headersSent){res.destroy();return;}
    res.writeHead(502,{'content-type':'application/json'});res.end(JSON.stringify({error:{type:'api_error',message:'Claude mixed provider request failed'}}));
  });
});
server.listen(MIXED_PORT,'127.0.0.1');
