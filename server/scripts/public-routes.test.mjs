import test from 'node:test';
import assert from 'node:assert/strict';
import {permittedPublicRequest as allowed,isPublicAndroidDownload} from './public-routes.mjs';

test('the signed Android package is downloadable while API access still needs authentication',()=>{
  for(const method of ['GET','HEAD']){
    assert.equal(allowed(method,'/downloads/android.apk'),true);
    assert.equal(isPublicAndroidDownload(method,'/downloads/android.apk?v=0.6.382'),true);
  }
  for(const [method,url] of [['POST','/downloads/android.apk'],['DELETE','/downloads/android.apk'],['GET','/downloads/other.apk'],['GET','/api/threads'],['GET','/health'],['GET','/console']]){
    assert.equal(isPublicAndroidDownload(method,url),false,`${method} ${url}`);
  }
});

test('public API admits mobile chat, approvals, uploads and workspace files',()=>{
  for(const [method,url] of [
    ['GET','/ws?token=example'],['GET','/api/threads/t/events?count=60'],
    ['GET','/api/diagnostics/performance'],
    ['GET','/api/threads/t/huddle/conversations'],['GET','/api/threads/t/huddle/conversations?peerId=p&limit=10'],
    ['GET','/api/threads/t/events?turns=10'],['GET','/api/threads/t/activity?groupId=example'],['GET','/api/threads/t/submission?requestId=example'],
    ['GET','/api/threads/search?q=example'],['GET','/api/sidebar/pins'],
    ['POST','/api/codex/start'],
    ['GET','/api/agents/health?refresh=1'],['POST','/api/local-console/backend/restart-preview'],['POST','/api/local-console/backend/restart'],
    ['GET','/api/network/openai'],['PUT','/api/network/openai/node'],['POST','/api/network/openai/test'],
    ['POST','/api/threads/t/queue'],['POST','/api/threads/t/queue/q/move'],['POST','/api/threads/t/queue/q/restore'],['POST','/api/threads/t/queue/q/restore/complete'],['POST','/api/threads/t/queue/q/send-now'],['POST','/api/threads/t/compact'],['PATCH','/api/threads/t/goal'],['POST','/api/threads/t/goal/continue'],
    ['POST','/api/approvals/a/resolve'],['POST','/api/uploads/images'],
    ['POST','/api/projects'],['GET','/api/config/project-roots'],
    ['GET','/api/mobile-management/statistics/request-retention'],['POST','/api/mobile-management/statistics/request-retention'],
    ['PUT','/api/projects/p/file?path=src%2Fmain.kt'],
    ['GET','/raw/projects/p/file?path=README.md'],
  ])assert.equal(allowed(method,url),true,`${method} ${url}`);
});

test('public API excludes the console, terminal, sensitive settings and root changes',()=>{
  for(const [method,url] of [
    ['POST','/api/threads/t/huddle/conversations'],['DELETE','/api/threads/t/huddle/conversations'],['GET','/api/threads/t/huddle/settings'],['GET','/api/huddle/conversations'],
    ['GET','/console'],['GET','/console/assets/console.js'],['GET','/api/threads/t/goal/continue'],['PATCH','/api/threads/t/goal/continue'],
    ['POST','/api/network/openai'],['GET','/api/network/openai/node'],['PUT','/api/network/openai/test'],['PUT','/api/network/other/node'],
    ['POST','/api/threads/search'],['PATCH','/api/threads/search'],['POST','/api/sidebar/pins'],['GET','/api/threads/t/queue/q/restore'],['DELETE','/api/threads/t/queue/q/restore/complete'],['POST','/api/threads/t/queue/q/restore/delete'],
    ['POST','/api/projects/p/terminal/run'],['GET','/api/terminal/history'],
    ['DELETE','/api/projects'],['POST','/api/config/project-roots'],['DELETE','/api/config/project-roots'],['PUT','/api/config/https'],
    ['POST','/api/diagnostics/performance'],
    ['PUT','/api/settings/user/raw'],['POST','/api/codex/restart'],
    ['POST','/api/agents/health'],['GET','/api/local-console/backend/restart'],['PUT','/api/local-console/backend/restart-preview'],
    ['GET','/preview/site/p/index.html'],['GET','/downloads/other.apk'],
    ['POST','/api/projects/p/file'],['DELETE','/api/projects/p/diff/files'],
  ])assert.equal(allowed(method,url),false,`${method} ${url}`);
});

test('public API admits only the typed mobile console endpoints',()=>{
  for(const url of ['/api/local-console/state','/api/local-console/statistics?source=codex&range=week']){
    assert.equal(allowed('GET',url),true);assert.equal(allowed('POST',url),false);
  }
  assert.equal(allowed('POST','/api/local-console/actions'),true);
  assert.equal(allowed('GET','/api/local-console/actions'),false);
  for(const url of ['/api/state','/api/catalog/refresh','/api/providers/save','/api/local-console/proxy','/api/local-console/accounts'])assert.equal(allowed('POST',url),false);
});

test('paired mobile account, quota, Pi, attachment and session routes are available on the public entry',()=>{
  for(const service of ['codex','agy','claude','deepseek','hermes','codex-relay','claude-profile'])assert.equal(allowed('GET','/api/local-console/accounts/'+service),true,service);
  for(const [method,route]of [
    ['POST','/api/local-console/accounts/agy/refresh'],['POST','/api/local-console/accounts/codex/switch-preview'],
    ['POST','/api/local-console/accounts/claude-profile/read'],['POST','/api/local-console/accounts/codex-relay/model-settings'],
    ['GET','/api/mobile-management/statistics/quotas?catalog=1'],['GET','/api/mobile-management/statistics/quotas/history?source=zcode&days=7'],['POST','/api/mobile-management/statistics/quotas/refresh'],
    ['GET','/api/mobile-management/statistics/quota/warmup'],['POST','/api/mobile-management/statistics/quota/warmup'],
    ['GET','/api/mobile-management/pi/providers'],['GET','/api/mobile-management/pi/providers/builtin-free'],
    ['POST','/api/mobile-management/pi/providers/save'],['POST','/api/mobile-management/pi/providers/remove'],
    ['GET','/api/models/capabilities?model=pi%3A%3Amodel'],['GET','/api/mobile-management/health'],
    ['GET','/api/threads/thread/branch-entries'],['POST','/api/threads/thread/side'],
    ['GET','/api/uploads/storage'],['PUT','/api/uploads/drafts'],['POST','/api/uploads/cleanup'],
    ['GET','/api/workflows?limit=40'],['GET','/api/workflows/run-123'],
  ])assert.equal(allowed(method,route),true,method+' '+route);
  for(const [method,route]of [
    ['POST','/api/local-console/accounts/unknown/refresh'],['POST','/api/local-console/accounts/agy/shell'],
    ['GET','/api/local-console/accounts/agy/refresh'],['DELETE','/api/local-console/accounts/claude'],
    ['POST','/api/workflows/run-123'],['DELETE','/api/mobile-management/pi/providers'],
    ['POST','/api/uploads/drafts'],['GET','/api/uploads/cleanup'],['POST','/api/models/capabilities'],
    ['GET','/api/threads/thread/side'],['POST','/api/threads/thread/branch-entries'],
    ['POST','/api/mobile-management/statistics/quotas/history'],
  ])assert.equal(allowed(method,route),false,method+' '+route);
});

test('mobile management permits explicit operation routes with their declared methods',()=>{
  for(const path of ['maintenance','maintenance/report','extensions','harnesses','opencode','sessions','channels','statistics/tokens','statistics/activity','statistics/speed','statistics/quota','statistics/accounts','statistics/requests','assistant/catalog','assistant/projects','assistant/tasks','assistant/tasks/task-0001'])assert.equal(allowed('GET','/api/mobile-management/'+path),true,path);
  for(const path of ['maintenance/diagnose','maintenance/repair-preview','maintenance/repair','maintenance/backup','maintenance/restore-preview','maintenance/restore','maintenance/cleanup-preview','maintenance/cleanup','maintenance/process-preview','maintenance/process-apply','maintenance/send-preview','maintenance/send','maintenance/gateway/start','maintenance/gateway/autostart','maintenance/backend/restart-preview','maintenance/backend/restart','extensions/mcp','harnesses/switch-preview','harnesses/switch','sessions/delete-preview','sessions/change','channels/accounts','channels/accounts/saved/settings','channels/accounts/saved/credentials','channels/accounts/saved/login','channels/accounts/saved/connect','channels/accounts/saved/disconnect','channels/accounts/saved/remove','statistics/index','statistics/quota/auto','statistics/quota/refresh','assistant/tasks','assistant/tasks/task-0001/continue','assistant/tasks/task-0001/stop','assistant/tasks/task-0001/approve'])assert.equal(allowed('POST','/api/mobile-management/'+path),true,path);
  for(const path of ['opencode/provider-preview','opencode/provider-apply','opencode/model-preview','opencode/model-apply'])assert.equal(allowed('POST','/api/mobile-management/'+path),true,path);
  for(const [method,path] of [['GET','maintenance/repair'],['GET','opencode/provider-apply'],['PUT','opencode/model-apply'],['POST','opencode/proxy'],['GET','channels/accounts/saved/credentials'],['DELETE','channels/accounts/saved/remove'],['GET','assistant/tasks/task-1/stop'],['POST','statistics/tokens'],['POST','statistics/requests'],['POST','proxy'],['POST','maintenance/shell'],['POST','channels/accounts/saved/shell'],['POST','assistant/tasks/task-1/delete']])assert.equal(allowed(method,'/api/mobile-management/'+path),false,path);
});
