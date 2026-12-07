import assert from 'node:assert/strict';
import {createPanelHost} from './cross-harness-panel-host.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createCrossHarnessMcpServer} from './cross-harness-mcp.mjs';

const calls=[];let closed=0;
const host=await createPanelHost({connect:async parent=>({call:async(name,args)=>{calls.push({parent,name,args});return {structuredContent:{tasks:[]},content:[]};},close:async()=>{closed++;}})});
try{
  const admin=body=>fetch(host.base+'/views',{method:'POST',headers:{authorization:'Bearer '+host.token,'content-type':'application/json'},body:JSON.stringify(body)});
  const a=await (await admin({parentId:'parent-a'})).json(),b=await (await admin({parentId:'parent-b'})).json();
  const url=new URL(a.viewUrl),ticket=url.hash.slice(1);url.hash='';
  const post=(route,body,cookie,origin=host.base)=>fetch(new URL(route,url),{method:'POST',headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(body)});
  assert.equal((await fetch(host.base+'/health')).status,401);
  const html=await (await fetch(url)).text();
  assert(html.includes('window.__CMC_PANEL__='));assert(!html.includes(host.token));assert(!html.includes(ticket));
  assert.equal((await post('connect',{ticket:'wrong'})).status,401);
  const exchange=await post('connect',{ticket});assert.equal(exchange.status,200);
  const cookie=exchange.headers.get('set-cookie').split(';',1)[0];
  assert.equal((await post('connect',{ticket})).status,401,'ticket can be exchanged only once');
  assert.equal((await post('call',{name:'cross_harness_list'})).status,401);
  assert.equal((await post('call',{name:'cross_harness_list'},cookie,'http://evil.test')).status,403);
  assert.equal((await post('call',{name:'cross_harness_start'},cookie)).status,403);
  assert.equal((await post('call',{name:'cross_harness_list',arguments:{parentId:'parent-b'}},cookie)).status,403);
  assert.equal((await post('call',{name:'cross_harness_list',arguments:{}},cookie)).status,200);
  const other=new URL('call',b.viewUrl.split('#')[0]);
  assert.equal((await fetch(other,{method:'POST',headers:{origin:host.base,'content-type':'application/json',cookie},body:JSON.stringify({name:'cross_harness_list'})})).status,401);
  assert.deepEqual(calls,[{parent:'parent-a',name:'cross_harness_list',args:{}}]);
}finally{await host.close();await host.close();}
assert.equal(closed,1);

const panelCalls=[];
const server=createCrossHarnessMcpServer({env:{CODEX_MOBILE_CONTROL_PARENT_THREAD_ID:'trusted-parent'},api:async()=>({tasks:[]}),panel:async(...args)=>{panelCalls.push(args);return {viewUrl:'http://127.0.0.1:123/view/scoped/',placement:'right'};}});
const client=new Client({name:'panel-test',version:'1'}),[ct,st]=InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(st),client.connect(ct)]);
try{
  assert.equal(panelCalls.length,0,'startup does not launch a panel');
  const result=await client.callTool({name:'cross_harness_view',arguments:{}});
  assert.deepEqual(result.structuredContent.tasks,[]);assert.equal(result.structuredContent.viewUrl,undefined);assert.equal(panelCalls.length,0,'embedded view must not launch a browser helper');
  const fallback=await client.callTool({name:'cross_harness_view',arguments:{mode:'browser'}});
  assert.equal(fallback.structuredContent.placement,'right');assert.deepEqual(panelCalls,[['trusted-parent',undefined]]);
}finally{await Promise.all([client.close(),server.close()]);}
console.log('scoped browser panel, single-use ticket, origin/cookie binding, lazy launch: ok');
