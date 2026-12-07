// Workspace routing tests for shared ZCode runtimes.
//
// Pins the 007dcf26 failure: a task whose projectPath is a launch
// subdirectory (<repo>\codex) used to create sessions with that child path as
// the workspace. The CLI host routes model requests by exact workspace match,
// so every request failed with -32602 "Request workspace is not owned by this
// CLI" before the task started. The fix resolves session initialization to the
// workspace a runtime actually registered; ownership validation is untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {WebSocketServer} from 'ws';
import {pickOwnedZcodeWorkspace,resolveZcodeWorkspaceCwd} from '../src/services/zcodeRuntime.ts';

const repoRoot='C:\\TestWorkspaces\\Codex-mobile-control';

test('exact registration wins and returns the registered string form',()=>{
  const runtimes=[{cwd:'C:/testworkspaces/CODEX-MOBILE-CONTROL'},{cwd:'D:\\other'}];
  // Same directory with different slashes/case still routes, but the runtime's
  // registered string is what the CLI host compares, so it must come back.
  assert.equal(pickOwnedZcodeWorkspace('C:\\TestWorkspaces\\Codex-mobile-control',runtimes),'C:/testworkspaces/CODEX-MOBILE-CONTROL');
});

test('a nested launch subdirectory resolves to its owning runtime',()=>{
  const runtimes=[{cwd:'C:\\TestWorkspaces\\Codex-mobile-control'},{cwd:'D:\\TestWorkspaces\\OtherProject'}];
  assert.equal(pickOwnedZcodeWorkspace('C:\\TestWorkspaces\\Codex-mobile-control\\codex',runtimes),'C:\\TestWorkspaces\\Codex-mobile-control');
  // Unrelated workspaces never claim a path they do not contain.
  assert.equal(pickOwnedZcodeWorkspace('E:\\elsewhere\\project',runtimes),undefined);
});

test('the longest containing runtime wins for nested registrations',()=>{
  const runtimes=[{cwd:'F:\\Code'},{cwd:'C:\\TestWorkspaces\\Codex-mobile-control'}];
  assert.equal(pickOwnedZcodeWorkspace('C:\\TestWorkspaces\\Codex-mobile-control\\codex',runtimes),'C:\\TestWorkspaces\\Codex-mobile-control');
  assert.equal(pickOwnedZcodeWorkspace('F:\\Code',runtimes),'F:\\Code');
});

test('empty runtime lists resolve nothing',()=>{
  assert.equal(pickOwnedZcodeWorkspace(repoRoot,[]),undefined);
});

test('no shared backend endpoint keeps the caller cwd unchanged',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-routing-'));
  const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME,previousConfig=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  delete process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;
  try{
    assert.equal(await resolveZcodeWorkspaceCwd(repoRoot),repoRoot);
  }finally{
    if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
    if(previousConfig===undefined)delete process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;else process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=previousConfig;
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('a shared backend answers status and the owned workspace comes back',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-routing-'));
  const bridge=path.join(home,'zcode-bridge');
  fs.mkdirSync(bridge,{recursive:true});
  const server=http.createServer((request,response)=>response.writeHead(404).end());
  const wss=new WebSocketServer({server});
  let statusCount=0;
  wss.on('connection',socket=>{
    socket.on('message',data=>{
      let message;try{message=JSON.parse(data.toString());}catch{return;}
      if(message.type!=='status'&&message.type!=='attach')return;
      if(message.type==='status')statusCount++;
      socket.send(JSON.stringify({type:'status',pid:4242,runtimes:[
        {cwd:repoRoot,pid:4242,state:'running',clients:1,activeSessions:[],pendingInteractions:[]},
      ]}));
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  fs.writeFileSync(path.join(bridge,'config.json'),JSON.stringify({enabled:true}));
  // The gateway validates the token shape, so provide a long opaque value.
  fs.writeFileSync(path.join(bridge,'endpoint.json'),JSON.stringify({url:`ws://127.0.0.1:${port}`,token:'t'.repeat(40)}));
  const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME,previousConfig=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=path.join(bridge,'config.json');
  try{
    assert.equal(await resolveZcodeWorkspaceCwd(path.join(repoRoot,'codex')),repoRoot);
    assert.equal(await resolveZcodeWorkspaceCwd(repoRoot),repoRoot);
    // A repeated cwd must reuse the cached resolution instead of re-probing.
    assert.equal(await resolveZcodeWorkspaceCwd(path.join(repoRoot,'codex')),repoRoot);
    assert.equal(await resolveZcodeWorkspaceCwd('E:\\unrelated'),'E:\\unrelated');
    // Two distinct keys probed once each plus one unmatched probe; the repeat
    // above must not have added a fourth.
    assert.equal(statusCount,3);
  }finally{
    if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
    if(previousConfig===undefined)delete process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;else process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=previousConfig;
    wss.close();server.close();
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('a broken status probe degrades to the caller cwd instead of blocking sends',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'zcode-routing-'));
  const bridge=path.join(home,'zcode-bridge');
  fs.mkdirSync(bridge,{recursive:true});
  fs.writeFileSync(path.join(bridge,'config.json'),JSON.stringify({enabled:true}));
  fs.writeFileSync(path.join(bridge,'endpoint.json'),JSON.stringify({url:'ws://127.0.0.1:9',token:'t'.repeat(40)}));
  const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME,previousConfig=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;
  process.env.CODEX_MOBILE_CONTROL_HOME=home;
  process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=path.join(bridge,'config.json');
  // A unique path: other cases must not have cached a resolution for it, so
  // this really exercises the failed-probe fallback rather than the cache.
  const isolated=path.join(home,'isolated-repo');
  try{
    assert.equal(await resolveZcodeWorkspaceCwd(isolated),isolated);
  }finally{
    if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
    if(previousConfig===undefined)delete process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG;else process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG=previousConfig;
    fs.rmSync(home,{recursive:true,force:true});
  }
});
