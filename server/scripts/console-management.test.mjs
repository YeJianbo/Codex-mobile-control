import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {registerConsoleManagement,consoleManagementAllowed,consoleManagementPublicPaths} from '../src/services/consoleManagement.ts';
test('management UI has no embedded credentials and API requests keep device authentication',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'console-management-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  await fs.writeFile(path.join(directory,'index.html'),'<html><head><meta name="local-token" content="__LOCAL_TOKEN__"><link href="/app.css"></head><body><script src="/app.js"></script></body></html>');
  await fs.writeFile(path.join(directory,'app.css'),':root{font-family:Inter,"Segoe UI","Microsoft YaHei",sans-serif}');
  const calls=[],app=Fastify();t.after(()=>app.close());
  app.addHook('preHandler',async(request,reply)=>{if(request.url.startsWith('/api/')&&request.headers.authorization!=='Bearer paired-fixture')return reply.code(401).send({error:'unauthorized'});});
  registerConsoleManagement(app,{webDirectory:directory,client:{managementRequest:async(...args)=>{calls.push(args);return {ok:true};}}});
  const page=await app.inject('/manage/');assert.equal(page.statusCode,200);assert.match(page.body,/content=""/);assert.match(page.body,/\/api\/console-management\//);assert.match(page.body,/\/manage\/app.js/);assert(!page.body.includes('__LOCAL_TOKEN__'));
  assert.match(page.body,/href="\/manage\/app.css"/);
  const css=await app.inject('/manage/app.css');assert.equal(css.statusCode,200);assert.match(css.body,/Microsoft YaHei/);
  assert(consoleManagementPublicPaths.has('/manage/app.css'));assert(!consoleManagementPublicPaths.has('/manage/unknown-file'));assert(!consoleManagementPublicPaths.has('/api/console-management/state'));
  assert.equal((await app.inject('/api/console-management/state')).statusCode,401);assert.equal(calls.length,0);
  const result=await app.inject({url:'/api/console-management/analytics?range=day',headers:{authorization:'Bearer paired-fixture'}});assert.equal(result.statusCode,200);assert.equal(calls[0][0],'/api/analytics?range=day');
  const actorSession='/api/console-management/workflow-studio/actor-session?workflowId=w&runId=r&nodeId=n';
  assert.equal((await app.inject(actorSession)).statusCode,401);
  assert.equal((await app.inject({url:actorSession,headers:{authorization:'Bearer paired-fixture'}})).statusCode,200);
  assert.equal(calls.at(-1)[0],'/api/workflow-studio/actor-session?workflowId=w&runId=r&nodeId=n');
  assert.equal(consoleManagementAllowed('POST','workflow-studio/actor-session'),false);
  assert.equal((await app.inject({method:'POST',url:'/api/console-management/access/remote',headers:{authorization:'Bearer paired-fixture',origin:'https://other.example'},payload:{publicUrl:'https://phone.example.com'}})).statusCode,403);
  assert.equal((await app.inject({method:'POST',url:'/api/console-management/arbitrary/http',headers:{authorization:'Bearer paired-fixture'},payload:{url:'https://other.example'}})).statusCode,404);
});
test('management forwarding allows only the console operations and supported HTTP methods',()=>{
  assert.equal(consoleManagementAllowed('POST','access/pair'),true);assert.equal(consoleManagementAllowed('GET','access/channels'),true);
  for(const [method,route]of [['DELETE','state'],['POST','http://other.example'],['GET','../auth.json'],['GET','access//channels'],['GET','access/%2e%2e']])assert.equal(consoleManagementAllowed(method,route),false);
  for(const route of ['models','roles','overview'])assert.equal(consoleManagementAllowed('GET','subagent-management/'+route),true);
  assert.equal(consoleManagementAllowed('POST','subagent-management/roles'),true);
  assert.equal(consoleManagementAllowed('POST','subagent-management/tasks/12345678-1234/stop'),true);
  assert.equal(consoleManagementAllowed('POST','subagent-management/tasks/12345678-1234/archive'),true);
  assert.equal(consoleManagementAllowed('POST','subagent-management/models'),false);
  assert.equal(consoleManagementAllowed('POST','subagent-management/tasks/12345678-1234/delete'),false);
  // Project activity is one GET the project list polls; it has no write twin.
  assert.equal(consoleManagementAllowed('GET','workflow-studio/project-activity'),true);
  assert.equal(consoleManagementAllowed('POST','workflow-studio/project-activity'),false);
  assert.equal(consoleManagementAllowed('GET','workflow-studio/project-activity/../state'),false);
});
test('activity proxy routes require a local administrator',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'console-activity-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  await fs.writeFile(path.join(directory,'index.html'),'<html><head></head><body></body></html>');
  const calls=[],app=Fastify({trustProxy:true});t.after(()=>app.close());
  app.addHook('preHandler',async(request,reply)=>{
    const token=request.headers.authorization;
    if(token!=='Bearer admin-fixture'&&token!=='Bearer paired-fixture')return reply.code(401).send({error:'unauthorized'});
    request.gatewayIdentity={isAdmin:token==='Bearer admin-fixture'};
  });
  registerConsoleManagement(app,{webDirectory:directory,client:{managementRequest:async(...args)=>{calls.push(args);return {projects:[],counts:{running:0},peerGrants:[]};}}});
  for(const tail of ['activity','activity/detail?source=zcode&id=run-1','activity/peer-grant?grantId=9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f']){
    // 本机调用照常转发。
    const local=await app.inject({url:'/api/console-management/'+tail,headers:{authorization:'Bearer admin-fixture'}});
    assert.equal(local.statusCode,200,tail);
    assert.equal((await app.inject({url:'/api/console-management/'+tail,headers:{authorization:'Bearer paired-fixture'}})).statusCode,403,tail);
  }
  assert.equal(calls.length,3);
  // 远程来源（public 代理标记或 forwarded 头）一律拒绝，且不触达控制台。
  calls.length=0;
  for(const tail of ['activity','activity/detail?source=zcode&id=run-1','activity/peer-grant?grantId=9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f']){
    assert.equal((await app.inject({url:'/api/console-management/'+tail,headers:{authorization:'Bearer admin-fixture','x-public-proxy-secret':'secret'}})).statusCode,403,tail);
    assert.equal((await app.inject({url:'/api/console-management/'+tail,headers:{authorization:'Bearer admin-fixture','x-forwarded-for':'203.0.113.9'}})).statusCode,403,tail);
    assert.equal((await app.inject({url:'/api/console-management/'+tail,headers:{authorization:'Bearer admin-fixture',forwarded:'for=203.0.113.9'}})).statusCode,403,tail);
  }
  assert.equal(calls.length,0);
  // 空范围不泄漏：拒绝发生在转发之前，返回体只说本机。
  const denied=await app.inject({url:'/api/console-management/activity',headers:{authorization:'Bearer admin-fixture','x-forwarded-for':'203.0.113.9'}});
  assert.match(denied.body,/本机/);
  assert.doesNotMatch(denied.body,/peer|token|run-1/i);
});
test('a failed manage page load is retried instead of caching the rejection',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'console-management-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const app=Fastify();t.after(()=>app.close());
  registerConsoleManagement(app,{webDirectory:directory,client:{managementRequest:async()=>({ok:true})}});
  // index.html 尚不存在，首次加载失败；失败的 Promise 不能被钉在缓存里。
  assert.equal((await app.inject('/manage/')).statusCode,500);
  await fs.writeFile(path.join(directory,'index.html'),'<html><head></head><body>retry-ok</body></html>');
  const retried=await app.inject('/manage/');
  assert.equal(retried.statusCode,200);
  assert.match(retried.body,/retry-ok/);
});
