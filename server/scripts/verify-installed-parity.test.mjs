import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {buildReport} from './verify-installed-parity.mjs';

const scriptDir=path.dirname(fileURLToPath(import.meta.url));
const scriptPath=path.join(scriptDir,'verify-installed-parity.mjs');

function write(root,rel,content){
  const file=path.join(root,...rel.split('/'));
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,content);
  return file;
}

function snapshot(root){
  const result={};
  const walk=(dir,prefix)=>{
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      const rel=prefix?`${prefix}/${entry.name}`:entry.name;
      if(entry.isDirectory())walk(path.join(dir,entry.name),rel);
      else result[rel]=createHash('sha256').update(fs.readFileSync(path.join(dir,entry.name))).digest('hex');
    }
  };
  walk(root,'');
  return result;
}

// synced=false 时制造与正式安装的典型漂移：网关脚本与 dist 符号滞后、插件 bundle 未重生成、
// Codex 缓存 bundle 不同、AGY 残留一版 parameters 为 null 的旧 server 声明。
function makeFixture(synced){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cmc-parity-'));
  const fx={
    root,
    workspace:path.join(root,'ws'),
    installedGateway:path.join(root,'inst-gateway'),
    codexPluginCache:path.join(root,'codex-cache','cross-harness-subagents'),
    localConsoleWorkspace:path.join(root,'lc-ws'),
    localConsoleInstalled:path.join(root,'lc-inst'),
    agyMcpRoots:[path.join(root,'agy-mcp')],
  };
  const agyRoot=fx.agyMcpRoots[0];
  write(fx.workspace,'dist/services/agentProtocol.js','unpackCallMcpTool');
  write(fx.installedGateway,'dist/services/agentProtocol.js',synced?'unpackCallMcpTool':'old protocol');
  write(fx.workspace,'dist/services/agyDesktopSessions.js','nativeSubagentMeta');
  write(fx.installedGateway,'dist/services/agyDesktopSessions.js',synced?'nativeSubagentMeta':'coalesce(nesting_depth,0)=0');
  write(fx.workspace,'scripts/cross-harness-mcp.mjs','cross_harness_batch_start taskIds');
  write(fx.installedGateway,'scripts/cross-harness-mcp.mjs',synced?'cross_harness_batch_start taskIds':'old script');
  write(fx.workspace,'plugins/cross-harness-subagents/server.mjs',synced?'bundle cross_harness_batch_start':'old bundle');
  write(fx.installedGateway,'plugins/cross-harness-subagents/server.mjs',synced?'bundle cross_harness_batch_start':'old bundle');
  write(fx.workspace,'plugins/cross-harness-subagents/panel.mjs','panel');
  write(fx.installedGateway,'plugins/cross-harness-subagents/panel.mjs','panel');
  write(fx.workspace,'plugins/cross-harness-subagents/.codex-plugin/plugin.json',JSON.stringify({name:'cross-harness-subagents',version:'0.3.2'}));
  write(fx.workspace,'package.json',JSON.stringify({version:'1.0.0'}));
  write(fx.installedGateway,'package.json',JSON.stringify({version:synced?'1.0.0':'0.9.0'}));
  write(fx.codexPluginCache,'0.3.2/server.mjs',synced?'bundle cross_harness_batch_start':'stale cache bundle');
  write(fx.codexPluginCache,'0.3.2/panel.mjs','panel');
  const revision=createHash('sha256').update(fs.readFileSync(path.join(fx.codexPluginCache,'0.3.2/server.mjs'))).digest('hex');
  write(fx.codexPluginCache,'0.3.2/.mcp.json',JSON.stringify({mcpServers:{codex_mobile_control_subagents:{env:{CMC_MCP_BUNDLE_REVISION:revision}}}}));
  write(fx.localConsoleWorkspace,'dist/app.js','new static');
  write(fx.localConsoleInstalled,'dist/app.js',synced?'new static':'old static');
  const properWait=JSON.stringify({name:'cross_harness_wait',description:'wait',parameters:{type:'object',required:['taskId'],properties:{taskId:{type:'string'},timeoutMs:{type:'integer'}}}});
  const properStart=JSON.stringify({name:'cross_harness_start',description:'start',parameters:{type:'object',properties:{text:{type:'string'},model:{type:'string'}}}});
  write(agyRoot,'cmc-gateway-subagents_cmc/cross_harness_wait.json',properWait);
  write(agyRoot,'cmc-gateway-subagents_cmc/cross_harness_start.json',properStart);
  if(!synced){
    write(agyRoot,'cmc-gateway-subagents_codex-mobile-control-subagents/cross_harness_wait.json',JSON.stringify({name:'cross_harness_wait',description:'wait',parameters:null}));
    write(agyRoot,'cmc-gateway-subagents_codex-mobile-control-subagents/cross_harness_start.json',JSON.stringify({name:'cross_harness_start',description:'start',parameters:null}));
  }
  return fx;
}

function reportFor(fx){
  return buildReport({
    workspace:fx.workspace,
    installedGateway:fx.installedGateway,
    codexPluginCache:fx.codexPluginCache,
    localConsoleWorkspace:fx.localConsoleWorkspace,
    localConsoleInstalled:fx.localConsoleInstalled,
    agyMcpRoots:fx.agyMcpRoots,
  });
}

test('drift fixture: reports gateway/plugin/local-console drift, symbol gaps and stale AGY null cache, read-only',()=>{
  const fx=makeFixture(false);
  try{
    const before=snapshot(fx.root);
    const report=reportFor(fx);
    assert.deepEqual(snapshot(fx.root),before,'核对过程不修改任何被核对文件');
    assert.equal(report.readOnly,true);
    assert.equal(report.verdict,'drift');
    assert.equal(report.roots.workspace,fx.workspace);

    const distFile=report.gateway.dist.files.find(file=>file.path==='services/agentProtocol.js');
    assert.equal(distFile.status,'different');
    const scriptFile=report.gateway.scripts.files.find(file=>file.path==='scripts/cross-harness-mcp.mjs');
    assert.equal(scriptFile.status,'different');
    assert.equal(report.gateway.packageJson.status,'different');
    assert.equal(report.plugins.files.find(file=>file.file==='server.mjs').status,'same','正式网关 plugins 副本与工作区 bundle 一致');
    assert.equal(report.plugins.codexCacheFiles.find(file=>file.file==='server.mjs').status,'different','Codex 插件缓存 bundle 与工作区不一致');
    assert.equal(report.plugins.bundleStaleVsSource,true,'bundle 落后源码（缺 cross_harness_batch_start）');
    assert.equal(report.localConsole.dist.files.find(file=>file.path==='app.js').status,'different');

    const bySymbol=name=>report.symbols.find(check=>check.name===name);
    const unpack=bySymbol('AGY CLI call_mcp_tool 解析（unpackCallMcpTool）');
    assert.equal(unpack.presentInWorkspace,true);
    assert.equal(unpack.presentInInstalled,false);
    assert.equal(unpack.drift,true);
    const coalesce=bySymbol('AGY Desktop nesting_depth 旧过滤（安装目录残留）');
    assert.equal(coalesce.presentInWorkspace,false);
    assert.equal(coalesce.presentInInstalled,true);
    assert.equal(unpack.drift&&coalesce.drift,true);

    assert.equal(report.agyCache[0].servers.length,2);
    const legacy=report.agyCache[0].servers.find(server=>server.serverName==='codex-mobile-control-subagents');
    assert.deepEqual(legacy.nullParameters,['cross_harness_start','cross_harness_wait']);
    const current=report.agyCache[0].servers.find(server=>server.serverName==='cmc');
    assert.deepEqual(current.nullParameters,[]);
    assert.equal(current.tools.cross_harness_wait.parameterFields,2);
    assert.deepEqual(current.tools.cross_harness_wait.required,['taskId']);
    assert.equal(current.tools.cross_harness_start.parameterFields,2);
    assert.deepEqual(report.agyFindings.duplicateTools.length,2);
    assert.ok(report.agyFindings.duplicateTools.every(dup=>dup.servers.includes('cmc')&&dup.servers.includes('codex-mobile-control-subagents')));

    const syncPaths=report.syncList.map(item=>item.path);
    assert.ok(syncPaths.includes('scripts/cross-harness-mcp.mjs'));
    assert.ok(syncPaths.includes('services/agentProtocol.js'));
    assert.ok(syncPaths.includes('package.json'));
    assert.ok(report.syncList.some(item=>item.area==='codex-cache'));
    assert.ok(report.syncList.some(item=>item.area==='local-console'&&item.path==='app.js'));
    const checks=report.prePublishChecks.join('\n');
    assert.match(checks,/build-cross-harness-plugin/);
    assert.match(checks,/Update-InstalledGateway\.ps1/);
    assert.match(checks,/install-cross-harness-plugin/);
    assert.match(checks,/parameters 为 null/);
  }finally{fs.rmSync(fx.root,{recursive:true,force:true});}
});

test('synced fixture: verdict in-sync with an empty sync list',()=>{
  const fx=makeFixture(true);
  try{
    const report=reportFor(fx);
    assert.equal(report.verdict,'in-sync');
    assert.deepEqual(report.syncList,[]);
    assert.equal(report.plugins.bundleStaleVsSource,false);
    assert.ok(report.symbols.every(check=>!check.drift));
    assert.deepEqual(report.agyFindings.nullParameterServers,[]);
    assert.deepEqual(report.agyFindings.duplicateTools,[]);
    write(fx.codexPluginCache,'0.3.2/.mcp.json',JSON.stringify({mcpServers:{codex_mobile_control_subagents:{env:{CMC_MCP_BUNDLE_REVISION:'previous'}}}}));
    const stale=reportFor(fx);
    assert.equal(stale.verdict,'drift');
    assert.deepEqual(stale.syncList.map(item=>item.status),['stale-revision']);
  }finally{fs.rmSync(fx.root,{recursive:true,force:true});}
});

test('CLI prints JSON report; --strict exits 1 on drift and 0 when in sync',()=>{
  const driftFx=makeFixture(false);
  const syncFx=makeFixture(true);
  try{
    const argsFor=fx=>['--workspace',fx.workspace,'--installed-gateway',fx.installedGateway,'--codex-plugin-cache',fx.codexPluginCache,'--local-console-workspace',fx.localConsoleWorkspace,'--local-console-installed',fx.localConsoleInstalled,'--agy-mcp-root',fx.agyMcpRoots[0]];
    const relaxed=spawnSync(process.execPath,[scriptPath,...argsFor(driftFx)],{encoding:'utf8',timeout:30000});
    assert.equal(relaxed.status,0,relaxed.stderr);
    assert.equal(JSON.parse(relaxed.stdout).verdict,'drift');
    const strictDrift=spawnSync(process.execPath,[scriptPath,...argsFor(driftFx),'--strict'],{encoding:'utf8',timeout:30000});
    assert.equal(strictDrift.status,1);
    assert.equal(JSON.parse(strictDrift.stdout).verdict,'drift');
    const strictSync=spawnSync(process.execPath,[scriptPath,...argsFor(syncFx),'--strict'],{encoding:'utf8',timeout:30000});
    assert.equal(strictSync.status,0,strictSync.stderr);
    assert.equal(JSON.parse(strictSync.stdout).verdict,'in-sync');
  }finally{
    fs.rmSync(driftFx.root,{recursive:true,force:true});
    fs.rmSync(syncFx.root,{recursive:true,force:true});
  }
});
