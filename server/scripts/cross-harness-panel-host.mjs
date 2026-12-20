import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createCrossHarnessMcpServer} from './cross-harness-mcp.mjs';
import {subagentPanelHtml} from './cross-harness-panel.mjs';
import {panelVersion} from './cross-harness-panel-launcher.mjs';

const secret=()=>randomBytes(24).toString('hex');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const allowed=new Set(['cross_harness_list','cross_harness_status','cross_harness_wait','cross_harness_followup','cross_harness_stop','cross_harness_archive','cross_harness_approval']);
async function connectMcp(parentId){
  const server=createCrossHarnessMcpServer({env:{...process.env,CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:parentId,CODEX_MOBILE_CONTROL_PARENT_REQUEST_ID:''},panel:false,enableUiApproval:true});
  const client=new Client({name:'codex-subagent-panel',version:panelVersion});
  const [ct,st]=InMemoryTransport.createLinkedPair();await Promise.all([server.connect(st),client.connect(ct)]);
  return {call:(name,args)=>client.callTool({name,arguments:args},undefined,{timeout:100000}),close:()=>Promise.all([client.close(),server.close()])};
}
async function readJson(req){let body='';for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>256*1024)throw Error('请求内容过大');}return JSON.parse(body||'{}');}
export async function createPanelHost({connect=connectMcp,idleMs=15*60*1000}={}){
  const token=secret(),views=new Map();let touched=Date.now(),base,closing;
  const dispose=view=>view.client?.then(v=>v.close()).catch(()=>{});
  const sweep=()=>{for(const [id,view] of views)if((view.ticket&&Date.now()>view.expires)||Date.now()-view.touched>60*60*1000){void dispose(view);views.delete(id);}};
  const send=(res,status,value,headers={})=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',...headers});res.end(typeof value==='string'?value:JSON.stringify(value));};
  function createView(parentId,taskId){
    if(typeof parentId!=='string'||!parentId||parentId.length>256||/[\u0000-\u001f]/.test(parentId))throw Error('父会话绑定无效');
    if(taskId!==undefined&&!/^[\da-f-]{36}$/i.test(taskId))throw Error('子任务 ID 无效');
    sweep();
    if(views.size>=64)throw Error('打开的子代理面板过多，请关闭闲置面板');
    const id=secret(),ticket=secret();views.set(id,{parentId,taskId,ticket,expires:Date.now()+120000,touched:Date.now(),cookie:secret()});
    touched=Date.now();return {viewUrl:base+'/view/'+id+'/#'+ticket,placement:'right'};
  }
  const server=http.createServer(async(req,res)=>{
    try{
      if(req.headers.host!==new URL(base).host)return send(res,403,{error:'只接受本机面板请求'});
      const url=new URL(req.url,base);
      if(url.pathname==='/health'||url.pathname==='/views'){
        if(!equal(req.headers.authorization,'Bearer '+token))return send(res,401,{error:'unauthorized'});
        if(url.pathname==='/health'&&req.method==='GET')return send(res,200,{ok:true,version:panelVersion});
        if(url.pathname==='/views'&&req.method==='POST'){if(req.headers.origin)return send(res,403,{error:'不接受浏览器创建绑定'});const input=await readJson(req);return send(res,200,createView(input.parentId,input.taskId));}
        return send(res,405,{error:'method not allowed'});
      }
      const match=/^\/view\/([a-f0-9]{48})\/(connect|call)?$/.exec(url.pathname),view=match&&views.get(match[1]);
      if(!view)return send(res,404,{error:'面板已过期，请重新查看子代理'});
      const cookiePath='/view/'+match[1]+'/',cookie=req.headers.cookie?.split(';').map(v=>v.trim()).find(v=>v.startsWith('cmc_subagents='))?.slice('cmc_subagents='.length);
      if(!match[2]&&req.method==='GET'){
        const nonce=secret(),bootstrap=JSON.stringify({taskId:view.taskId}).replace(/</g,'\\u003c');
        const html=subagentPanelHtml.replace('<script>','<script nonce="'+nonce+'">window.__CMC_PANEL__='+bootstrap+';\n');
        return send(res,200,html,{'content-type':'text/html; charset=utf-8','content-security-policy':`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'`});
      }
      if(req.method!=='POST')return send(res,405,{error:'method not allowed'});
      if(req.headers.origin!==base||!req.headers['content-type']?.startsWith('application/json'))return send(res,403,{error:'面板请求来源无效'});
      const input=await readJson(req);
      if(match[2]==='connect'){
        if(!view.ticket||Date.now()>view.expires||!equal(input.ticket,view.ticket))return send(res,401,{error:'面板凭据已过期，请重新打开'});
        view.ticket=undefined;view.touched=touched=Date.now();
        return send(res,200,{ok:true},{'set-cookie':`cmc_subagents=${view.cookie}; HttpOnly; SameSite=Strict; Path=${cookiePath}; Max-Age=3600`});
      }
      if(!equal(cookie,view.cookie))return send(res,401,{error:'请重新打开此聊天的子代理面板'});
      if(!allowed.has(input.name))return send(res,403,{error:'此面板不提供该操作'});
      if(input.arguments&&['parentId','parentThreadId','threadId','_meta'].some(key=>key in input.arguments))return send(res,403,{error:'不能更改面板绑定的聊天'});
      view.touched=touched=Date.now();
      view.client??=connect(view.parentId);
      const result=await (await view.client).call(input.name,input.arguments||{});
      return send(res,200,result,{'content-type':'application/json'});
    }catch(error){send(res,400,{error:String(error.message||error).slice(0,500)});}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  base='http://127.0.0.1:'+server.address().port;
  const close=()=>closing??=(async()=>{clearInterval(timer);for(const view of views.values())await dispose(view);server.closeAllConnections();await new Promise(resolve=>server.close(resolve));})();
  const timer=setInterval(()=>{
    sweep();
    if(Date.now()-touched>idleMs)void close();
  },30000);timer.unref();
  return {base,port:server.address().port,token,createView,close,server};
}
if(process.argv.includes('--serve')&&process.argv[1]&&path.resolve(fileURLToPath(import.meta.url))===path.resolve(process.argv[1])){
  const host=await createPanelHost(),home=process.env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control');
  const file=path.join(home,'subagent-panel-host.json');await fs.mkdir(home,{recursive:true});
  await fs.writeFile(file,JSON.stringify({port:host.port,token:host.token,pid:process.pid,version:panelVersion}),{mode:0o600});
  process.on('SIGTERM',()=>void host.close());process.on('SIGINT',()=>void host.close());
}
