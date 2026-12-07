// Real-browser check of the lazy subagent sidebar against an isolated gateway.
// Verifies the sidebar only shows live children, the finished archive loads
// page by page, and the conversation header/detail paths still work.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';

const root=path.resolve(import.meta.dirname,'..');
const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-lazy-web-'));
const port=await freePort();
const base=`http://127.0.0.1:${port}`;
const token='lazy-web-token';
await fs.writeFile(path.join(home,'server.json'),JSON.stringify({host:'127.0.0.1',port,token,projectRoots:[],https:{enabled:false}},null,2));

const now=Date.parse('2026-12-01T12:00:00.000Z');
const rows=[];
const add=(id,title,status,updated,sub)=>rows.push({id,title,status,updated,sub});
for(let i=0;i<4;i++)add(`main-${i}`,`协作研究 ${i}`,'idle',now-i*60_000);
add('main-0-run','运行中的子代理','running',now-1000,{parentThreadId:'main-0',nickname:'Sol',role:'sol',task:'implementation'});
add('main-0-nested','嵌套运行','running',now-2000,{parentThreadId:'main-0-run',nickname:'Luna',role:'luna'});
let seeded=0;
for(let i=0;i<68;i++){
  add(`done-${String(i).padStart(2,'0')}`,`已完成检查 ${i}`,'completed',now-10_000-i*1000,{parentThreadId:i%2?'main-0':'main-1',nickname:`Done${i}`,role:'reviewer'});
  seeded++;
}
const codexHome=path.join(home,'codex');
await fs.mkdir(codexHome,{recursive:true});
const db=new DatabaseSync(path.join(codexHome,'state_5.sqlite'));
db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,name TEXT,title TEXT,recency_at_ms INTEGER,updated_at_ms INTEGER,created_at_ms INTEGER,is_pinned INTEGER,section_position INTEGER,archived INTEGER,source TEXT,agent_nickname TEXT,agent_role TEXT,agent_path TEXT,thread_source TEXT,has_user_event INTEGER,first_user_message TEXT,tokens_used INTEGER);`);
const insert=db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
for(const row of rows){
  const sub=row.sub;
  insert.run(row.id,'F:/Workspace/Alpha',row.title,row.title,row.updated,row.updated,row.updated-1,0,0,0,
    sub?JSON.stringify({subagent:{thread_spawn:{parent_thread_id:sub.parentThreadId,agent_nickname:sub.nickname,agent_role:sub.role,agent_path:`/root/${sub.nickname}`}}}):'vscode',
    sub?.nickname??null,sub?.role??null,sub?`/root/${sub.nickname}`:null,sub?'subagent':'user',1,sub?'':row.title,0);
}
db.close();
const goals=new DatabaseSync(path.join(codexHome,'goals_1.sqlite'));
goals.exec('CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY,objective TEXT,status TEXT,token_budget INTEGER,tokens_used INTEGER)');
const addGoal=goals.prepare('INSERT INTO thread_goals VALUES(?,?,?,?,?)');
for(const id of ['main-0-run','main-0-nested'])addGoal.run(id,'live','active',null,0);
goals.close();

const tsx=path.join(root,'node_modules','tsx','dist','cli.mjs');
const child=spawn(process.execPath,[tsx,'src/index.ts'],{
  cwd:root,
  env:{...process.env,CODEX_MOBILE_CONTROL_HOME:home,CODEX_HOME:codexHome,PATH:process.env.PATH??''},
  stdio:['ignore','pipe','pipe'],
});
let stderr='';
child.stderr.on('data',chunk=>{stderr+=chunk;});
const headers={Authorization:`Bearer ${token}`};
const get=async route=>JSON.parse(await (await fetch(base+route,{headers})).text());

let browser;
try{
  const deadline=Date.now()+40_000;
  let healthy=false;
  while(Date.now()<deadline){
    try{healthy=(await fetch(base+'/health')).ok;}catch{}
    if(healthy)break;
    await new Promise(done=>setTimeout(done,300));
  }
  assert.ok(healthy,'isolated gateway did not become healthy');
  const warmDeadline=Date.now()+20_000;
  let warmed=false;
  while(Date.now()<warmDeadline){
    const body=await get('/api/threads?limit=1&agent=codex&subagents=running');
    if(body.sourceStates?.codex?.status==='fresh'&&body.threads?.some(row=>row.id==='main-0-run'&&row.goal?.status==='active')){warmed=true;break;}
    await new Promise(done=>setTimeout(done,400));
  }
  assert.ok(warmed,'Codex desktop index or active goal snapshot never became ready');

  const {chromium}=await import('playwright');
  browser=await chromium.launch({channel:'chrome',headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:960}});
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  // Count the sidebar requests so the assertion is about actual wire traffic,
  // not only what the DOM chooses to render.
  const sidebarReads=[];
  page.on('request',request=>{if(request.url().includes('/api/threads?'))sidebarReads.push(request.url());});
  await page.goto(base+'/console');
  await page.evaluate(value=>localStorage.setItem('cmc.token',value),token);
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('#status')?.textContent==='已连接',{timeout:20000});
  // This desktop viewport opens automatically after the first sidebar data arrives.
  await page.locator('#sidebar.open').waitFor({state:'visible',timeout:15000});

  // 1. The main list only has conversations; the running child appears via its
  //    parent's in-progress row, and no finished child is rendered yet.
  await page.locator('#threads').getByText('协作研究 0',{exact:true}).waitFor();
  assert.equal(await page.locator('#threads').getByText('已完成检查 0',{exact:true}).count(),0,'finished agents stay out of the first screen');
  assert.equal(await page.locator('#inactiveAgents .thread-row').count(),0,'history is not fetched on load');
  const lazyRequest=sidebarReads.find(url=>url.includes('subagents=running'));
  assert.ok(lazyRequest,'sidebar refresh uses the running-only contract');

  // 2. The family summary advertises the archive; opening the section loads a
  //    bounded first page, and "load more" continues without repeats.
  const heading=page.locator('#inactiveAgentsHeading');
  await heading.waitFor({state:'visible'});
  assert.match(await heading.textContent(),/已结束子代理/);
  await page.locator('[data-collapse="inactiveAgents"]').click();
  await page.locator('#inactiveAgentsMore').getByRole('button',{name:/加载子代理历史/}).click();
  await page.waitForFunction(()=>document.querySelectorAll('#inactiveAgents .thread-row').length===20);
  const historyRequest=sidebarReads.find(url=>url.includes('subagents=history'));
  assert.ok(historyRequest,'history is fetched through its own cursor request');
  const firstPage=await page.locator('#inactiveAgents .thread-row').evaluateAll(nodes=>nodes.map(node=>node.dataset.threadId));
  await page.locator('#inactiveAgentsMore').getByRole('button',{name:'加载更多子代理'}).click();
  await page.waitForFunction(()=>document.querySelectorAll('#inactiveAgents .thread-row').length>20);
  const allIds=await page.locator('#inactiveAgents .thread-row').evaluateAll(nodes=>nodes.map(node=>node.dataset.threadId));
  assert.equal(allIds.length,new Set(allIds).size,'pages never repeat a row');
  assert.ok(allIds.length>firstPage.length,'the second page extended the list');

  // 3. Opening a conversation shows live agents and the finished count from the
  //    summary; the detail dialog pages its own subtree.
  await page.locator('#threads').getByText('协作研究 0',{exact:true}).click();
  await page.locator('#chatHeader #conversationAgents').click();
  await page.locator('#actionMenu').getByRole('menuitem',{name:/^子代理 · Sol/}).first().waitFor({state:'visible'});
  const historyEntry=page.locator('#actionMenu').getByRole('menuitem',{name:/已结束子代理/});
  assert.equal(await historyEntry.count(),1,'finished count is reachable from the conversation menu');
  await page.keyboard.press('Escape');

  // 4. Direct link to a child that is not in the live page still opens and keeps
  //    its parent chain available.
  await page.evaluate(()=>{location.hash='#thread=done-03';});
  await page.waitForFunction(()=>document.querySelector('#status')?.textContent==='已连接'&&location.hash.includes('done-03'),{timeout:15000});
  await page.waitForFunction(()=>{const button=document.querySelector('#conversationParentBack');return button&&!button.hidden;},{timeout:15000});
  const parentText=await page.locator('#threadTitle').textContent();
  assert.ok(parentText&&parentText.includes('已完成检查'),'deep-linked child opened');

  // Reconnect from a persisted selection without synchronizing the archive.
  const previousReads=sidebarReads.length;
  await page.reload();
  await page.waitForFunction(()=>document.querySelector('#status')?.textContent==='已连接');
  await page.waitForFunction(()=>document.querySelector('#threadTitle')?.textContent.includes('已完成检查'));
  assert.ok(sidebarReads.slice(previousReads).some(url=>url.includes('subagents=running')));
  assert.ok(sidebarReads.slice(previousReads).every(url=>!url.includes('subagents=history')));
  assert.equal(errors.length,0,'no uncaught page errors');

  console.log(JSON.stringify({
    sidebarRequests:sidebarReads.length,
    runningRequests:sidebarReads.filter(url=>url.includes('subagents=running')).length,
    historyRequests:sidebarReads.filter(url=>url.includes('subagents=history')).length,
    firstPageRows:firstPage.length,
    loadedHistoryRows:allIds.length,
  }));
  console.log('Web lazy subagent sidebar: first screen, paged history, conversation menu and deep link passed');
}catch(error){
  console.error('FAILED',error.message);
  console.error('stderr:',stderr.slice(-2000));
  process.exitCode=1;
}finally{
  await browser?.close().catch(()=>{});
  child.kill();
  await new Promise(done=>setTimeout(done,1500));
  await fs.rm(home,{recursive:true,force:true}).catch(()=>{});
}

async function freePort(){
  return new Promise((resolve,reject)=>{
    const server=net.createServer();
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{const {port}=server.address();server.close(()=>resolve(port));});
  });
}
