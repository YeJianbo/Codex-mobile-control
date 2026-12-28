// 只读核对工作区构建产物与本机正式安装目录的一致性，并分析 AGY MCP 工具缓存。
// 本脚本只读取文件（stat/readFile/readdir），不写入、不启动服务、不删除任何缓存；
// 输出结构化 JSON 供父会话/集成负责人确认后执行安全发布。
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// 与 Update-InstalledGateway.ps1 实际部署的网关脚本清单保持一致（该脚本不部署 plugins/）。
export const DEPLOYED_GATEWAY_SCRIPTS=[
  'public-entry.mjs','public-routes.mjs','public-services.mjs','tunnel-relay.mjs',
  'background-service.vbs','start-shared-desktop.ps1','deepseek-mobile-policy.mjs',
  'opencode-mobile-policy.mjs','opencode-mobile-policy-shared.mjs',
  'zcode-shared-backend.mjs','zcode-shared-proxy.mjs','zcode-shared-install.mjs','zcode-desktop-entry.cjs',
  'cross-harness-mcp.mjs','cross-harness-gateway.mjs','cross-harness-peer-mcp.mjs',
  'cross-harness-panel.mjs','cross-harness-panel-launcher.mjs','cross-harness-panel-host.mjs',
  'dsh-bridge-client.mjs','dsh-mobile-bridge.mjs',
  'claude-peer-hook.mjs','claude-desktop-peer-mcp.mjs',
];
export const DEPLOYED_GATEWAY_SCRIPT_DIRS=['opencode-mobile-policy-v2','hermes-mobile-acp'];
const PLUGIN_FILES=['server.mjs','panel.mjs'];
const BATCH_SYMBOL='cross_harness_batch_start';
// 备份/临时文件不参与一致性判定（正式目录的 .bak、.tok、.publish-next 等发布残留）。
const IGNORED_FILE=/\.(bak|tmp|tok|publish-next|before|pyc)([.-]|$)|[.-]bak[.-]/i;

export function sha256File(file){
  if(!fs.existsSync(file))return {exists:false,sha256:null,size:null};
  const bytes=fs.readFileSync(file);
  return {exists:true,sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length};
}

function compareOne(workspaceFile,installedFile){
  const workspace=sha256File(workspaceFile),installed=sha256File(installedFile);
  let status;
  if(!workspace.exists&&!installed.exists)status='missing-both';
  else if(!workspace.exists)status='missing-workspace';
  else if(!installed.exists)status='missing-installed';
  else status=workspace.sha256===installed.sha256?'same':'different';
  return {workspaceFile,installedFile,workspace,installed,status};
}

function collectTree(root){
  const files=new Map();let ignored=0;
  if(!fs.existsSync(root))return {files,ignored};
  const walk=(dir,prefix)=>{
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      if(entry.name==='node_modules'||entry.name==='__pycache__')continue;
      const rel=prefix?`${prefix}/${entry.name}`:entry.name;
      if(entry.isDirectory())walk(path.join(dir,entry.name),rel);
      else if(entry.isFile()){
        if(IGNORED_FILE.test(entry.name)){ignored++;continue;}
        files.set(rel,path.join(dir,entry.name));
      }
    }
  };
  walk(root,'');
  return {files,ignored};
}

export function compareTrees(workspaceRoot,installedRoot){
  const workspace=collectTree(workspaceRoot),installed=collectTree(installedRoot);
  const relPaths=[...new Set([...workspace.files.keys(),...installed.files.keys()])].sort();
  const files=relPaths.map(rel=>{
    const wsFile=workspace.files.get(rel)||path.join(workspaceRoot,...rel.split('/'));
    const instFile=installed.files.get(rel)||path.join(installedRoot,...rel.split('/'));
    return {path:rel,...compareOne(wsFile,instFile),
      workspaceFile:workspace.files.get(rel)||null,installedFile:installed.files.get(rel)||null};
  });
  const summary={same:0,different:0,'missing-installed':0,'missing-workspace':0,'missing-both':0,ignoredBackups:workspace.ignored+installed.ignored};
  for(const file of files)summary[file.status]=(summary[file.status]||0)+1;
  return {workspaceRoot,installedRoot,files,summary};
}

function containsSymbol(file,symbol){
  if(!file||!fs.existsSync(file))return false;
  return fs.readFileSync(file,'utf8').includes(symbol);
}

// checks: {name, symbol, workspaceFile, installedFile}
function checkSymbols(checks){
  return checks.map(({name,symbol,workspaceFile,installedFile})=>{
    const inWorkspace=containsSymbol(workspaceFile,symbol);
    const inInstalled=containsSymbol(installedFile,symbol);
    return {name,symbol,workspaceFile,installedFile,presentInWorkspace:inWorkspace,presentInInstalled:inInstalled,drift:inWorkspace!==inInstalled};
  });
}

export function analyzeAgyCacheRoot(root){
  const result={root,exists:fs.existsSync(root),servers:[],duplicates:[]};
  if(!result.exists)return result;
  const toolOwners=new Map();
  for(const entry of fs.readdirSync(root,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    if(!entry.isDirectory())continue;
    const dir=path.join(root,entry.name);
    const split=entry.name.indexOf('_');
    const server={directory:dir,pluginName:split>0?entry.name.slice(0,split):entry.name,
      serverName:split>0?entry.name.slice(split+1):entry.name,toolCount:0,nullParameters:[],tools:{}};
    for(const file of fs.readdirSync(dir).filter(name=>name.endsWith('.json')).sort()){
      let parsed;
      try{parsed=JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));}catch{continue;}
      const toolName=typeof parsed.name==='string'?parsed.name:path.parse(file).name;
      server.toolCount++;
      const parameters=parsed.parameters??null;
      const fieldCount=parameters&&typeof parameters==='object'&&parameters.properties&&typeof parameters.properties==='object'
        ?Object.keys(parameters.properties).length:null;
      if(parameters===null)server.nullParameters.push(toolName);
      server.tools[toolName]={file:path.join(dir,file),parameterFields:fieldCount,
        required:Array.isArray(parameters?.required)?parameters.required:null};
      if(!toolOwners.has(toolName))toolOwners.set(toolName,[]);
      toolOwners.get(toolName).push(server.serverName);
    }
    result.servers.push(server);
  }
  result.duplicates=[...toolOwners.entries()]
    .filter(([,owners])=>owners.length>1)
    .map(([tool,servers])=>({tool,servers}))
    .sort((a,b)=>a.tool.localeCompare(b.tool));
  return result;
}

function readJson(file){
  try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
}

function codexCachePluginDir(cacheBase){
  if(!cacheBase||!fs.existsSync(cacheBase))return null;
  if(fs.existsSync(path.join(cacheBase,'server.mjs')))return cacheBase;
  const versions=fs.readdirSync(cacheBase,{withFileTypes:true})
    .filter(entry=>entry.isDirectory())
    .map(entry=>path.join(cacheBase,entry.name))
    .filter(dir=>fs.existsSync(path.join(dir,'server.mjs')))
    .sort((a,b)=>fs.statSync(a).mtimeMs-fs.statSync(b).mtimeMs);
  return versions.at(-1)||null;
}

export function defaultRoots(scriptDir=path.dirname(fileURLToPath(import.meta.url))){
  const home=os.homedir();
  const workspace=path.resolve(scriptDir,'..');
  return {
    workspace,
    installedGateway:path.join(home,'.codex','tools','local-console','gateway'),
    codexPluginCache:path.join(home,'.codex','plugins','cache','codex-mobile-control','cross-harness-subagents'),
    localConsoleWorkspace:path.resolve(workspace,'..','components','local-console'),
    localConsoleInstalled:path.join(home,'.codex','tools','local-console'),
    agyMcpRoots:[
      path.join(home,'.gemini','antigravity','mcp'),
      path.join(home,'.gemini','antigravity-cli','mcp'),
    ],
  };
}

export function buildReport(options={}){
  const roots={...defaultRoots(),...options};
  const {workspace,installedGateway,codexPluginCache,localConsoleWorkspace,localConsoleInstalled}=roots;
  const agyMcpRoots=roots.agyMcpRoots??defaultRoots().agyMcpRoots;
  const drift=[];
  const pushDrift=(area,file)=>{if(file.status==='different'||file.status==='missing-installed')drift.push({area,path:file.path,status:file.status,workspaceFile:file.workspaceFile,installedFile:file.installedFile});};

  const gatewayDist=compareTrees(path.join(workspace,'dist'),path.join(installedGateway,'dist'));
  const gatewayScripts={files:[],summary:{same:0,different:0,'missing-installed':0,'missing-workspace':0}};
  for(const name of DEPLOYED_GATEWAY_SCRIPTS){
    const file=compareOne(path.join(workspace,'scripts',name),path.join(installedGateway,'scripts',name));
    gatewayScripts.files.push({path:`scripts/${name}`,workspaceFile:file.workspaceFile,installedFile:file.installedFile,...file});
    gatewayScripts.summary[file.status]=(gatewayScripts.summary[file.status]||0)+1;
  }
  for(const dir of DEPLOYED_GATEWAY_SCRIPT_DIRS){
    const tree=compareTrees(path.join(workspace,'scripts',dir),path.join(installedGateway,'scripts',dir));
    for(const file of tree.files){
      gatewayScripts.files.push({path:`scripts/${dir}/${file.path}`,status:file.status,workspaceFile:file.workspaceFile,installedFile:file.installedFile,workspace:file.workspace,installed:file.installed});
      gatewayScripts.summary[file.status]=(gatewayScripts.summary[file.status]||0)+1;
    }
  }
  gatewayScripts.files.sort((a,b)=>a.path.localeCompare(b.path));
  const packageFile=compareOne(path.join(workspace,'package.json'),path.join(installedGateway,'package.json'));
  for(const file of gatewayDist.files)pushDrift('gateway',file);
  for(const file of gatewayScripts.files)pushDrift('gateway',file);
  if(packageFile.status==='different'||packageFile.status==='missing-installed')drift.push({area:'gateway',path:'package.json',status:packageFile.status,workspaceFile:packageFile.workspaceFile,installedFile:packageFile.installedFile});

  const pluginManifest=readJson(path.join(workspace,'plugins','cross-harness-subagents','.codex-plugin','plugin.json'));
  const pluginFiles=PLUGIN_FILES.map(name=>{
    const wsBundle=path.join(workspace,'plugins','cross-harness-subagents',name);
    const instBundle=path.join(installedGateway,'plugins','cross-harness-subagents',name);
    const comparison=compareOne(wsBundle,instBundle);
    if(comparison.status==='different'||comparison.status==='missing-installed')drift.push({area:'plugin',path:`plugins/cross-harness-subagents/${name}`,status:comparison.status,workspaceFile:wsBundle,installedFile:instBundle});
    return {file:name,workspace:wsBundle,installedGateway:instBundle,...comparison};
  });
  const cacheDir=codexCachePluginDir(codexPluginCache);
  const codexCacheFiles=PLUGIN_FILES.map(name=>{
    const wsBundle=path.join(workspace,'plugins','cross-harness-subagents',name);
    const cacheBundle=cacheDir?path.join(cacheDir,name):path.join(codexPluginCache,name);
    const comparison=compareOne(wsBundle,cacheBundle);
    if(comparison.status==='different'||comparison.status==='missing-installed')drift.push({area:'codex-cache',path:`plugins/cross-harness-subagents/${name}`,status:comparison.status,workspaceFile:wsBundle,installedFile:cacheBundle});
    return {file:name,workspace:wsBundle,codexCache:cacheBundle,...comparison};
  });
  const sourcePath=path.join(workspace,'scripts','cross-harness-mcp.mjs');
  // Codex reuses live stdio connections until their launch configuration
  // changes, even if the bundle was copied over the running version.
  if(cacheDir){
    const manifest=path.join(cacheDir,'.mcp.json');
    const revision=readJson(manifest)?.mcpServers?.codex_mobile_control_subagents?.env?.CMC_MCP_BUNDLE_REVISION;
    const bundle=codexCacheFiles.find(file=>file.file==='server.mjs');
    if(revision!==bundle.installed.sha256)drift.push({area:'codex-cache',path:'plugins/cross-harness-subagents/.mcp.json',status:revision?'stale-revision':'missing-revision',installedFile:manifest});
  }
  const bundlePath=path.join(workspace,'plugins','cross-harness-subagents','server.mjs');
  const sourceHasBatch=containsSymbol(sourcePath,BATCH_SYMBOL);
  const bundleHasBatch=containsSymbol(bundlePath,BATCH_SYMBOL);
  // A diagnostic such as huddle_me_required can mention a missing tool.
  // Compare registrations, not just occurrences in error text or descriptions.
  const registrations=file=>new Set(fs.existsSync(file)?
    [...fs.readFileSync(file,'utf8').matchAll(/^\s*tool\(\s*['"]([\w-]+)['"]\s*,/gm)].map(match=>match[1]):[]);
  const bundled=registrations(bundlePath);
  const missingTools=[...registrations(sourcePath)].filter(name=>!bundled.has(name));
  if(sourceHasBatch&&!bundleHasBatch&&!missingTools.includes(BATCH_SYMBOL))missingTools.push(BATCH_SYMBOL);
  const bundleStaleVsSource=missingTools.length>0;

  const localConsoleDist=compareTrees(path.join(localConsoleWorkspace,'dist'),path.join(localConsoleInstalled,'dist'));
  for(const file of localConsoleDist.files)pushDrift('local-console',file);

  const symbols=checkSymbols([
    {name:'AGY CLI call_mcp_tool 解析（unpackCallMcpTool）',symbol:'unpackCallMcpTool',
      workspaceFile:path.join(workspace,'dist','services','agentProtocol.js'),
      installedFile:path.join(installedGateway,'dist','services','agentProtocol.js')},
    {name:'AGY Desktop 原生子会话元数据（nativeSubagentMeta）',symbol:'nativeSubagentMeta',
      workspaceFile:path.join(workspace,'dist','services','agyDesktopSessions.js'),
      installedFile:path.join(installedGateway,'dist','services','agyDesktopSessions.js')},
    {name:'AGY Desktop nesting_depth 旧过滤（安装目录残留）',symbol:'coalesce(nesting_depth,0)=0',
      workspaceFile:path.join(workspace,'dist','services','agyDesktopSessions.js'),
      installedFile:path.join(installedGateway,'dist','services','agyDesktopSessions.js')},
    {name:'批量派发工具（正式网关脚本）',symbol:BATCH_SYMBOL,
      workspaceFile:path.join(workspace,'scripts','cross-harness-mcp.mjs'),
      installedFile:path.join(installedGateway,'scripts','cross-harness-mcp.mjs')},
    {name:'批量等待 taskIds（正式网关脚本）',symbol:'taskIds',
      workspaceFile:path.join(workspace,'scripts','cross-harness-mcp.mjs'),
      installedFile:path.join(installedGateway,'scripts','cross-harness-mcp.mjs')},
    {name:'批量派发工具（插件 bundle：工作区与正式网关副本）',symbol:BATCH_SYMBOL,
      workspaceFile:path.join(workspace,'plugins','cross-harness-subagents','server.mjs'),
      installedFile:path.join(installedGateway,'plugins','cross-harness-subagents','server.mjs')},
  ]);
  const symbolDrift=symbols.filter(check=>check.drift);

  const agyCache=(agyMcpRoots||[]).map(analyzeAgyCacheRoot);
  const agyUnknowns=[];
  for(const rootResult of agyCache){
    for(const server of rootResult.servers){
      if(server.nullParameters.length)agyUnknowns.push({root:rootResult.root,serverName:server.serverName,directory:server.directory,nullParameters:server.nullParameters});
    }
  }
  const agyDuplicates=agyCache.flatMap(rootResult=>rootResult.duplicates.map(dup=>({root:rootResult.root,...dup})));

  const prePublishChecks=[];
  if(bundleStaleVsSource)prePublishChecks.push(`运行 node scripts/build-cross-harness-plugin.mjs 重新生成插件 bundle（server.mjs/panel.mjs），当前缺少 ${missingTools.join('、')}。`);
  if(drift.some(item=>item.area==='gateway'))prePublishChecks.push('在父会话授权下运行 Update-InstalledGateway.ps1 发布网关（部署 dist、package.json 与脚本清单）；注意该脚本当前不部署 plugins/ 目录。');
  if(pluginFiles.some(file=>file.status==='different'||file.status==='missing-installed'))prePublishChecks.push('单独确认并同步 server/plugins/cross-harness-subagents/ 到 gateway/plugins/cross-harness-subagents/（Update-InstalledGateway.ps1 未覆盖此目录）。');
  if(drift.some(item=>item.area==='codex-cache'))prePublishChecks.push('运行 node scripts/install-cross-harness-plugin.mjs 重新安装 Codex 插件缓存，并确认缓存 server.mjs 与工作区 bundle 哈希一致。');
  if(drift.some(item=>item.area==='local-console'))prePublishChecks.push('同步 components/local-console/dist 到正式 local-console/dist（静态资源可用 publish-console-static.mjs 按文件发布并回读核对）。');
  for(const check of symbolDrift)prePublishChecks.push(`符号漂移：${check.name}（${check.symbol}）工作区=${check.presentInWorkspace}，正式安装=${check.presentInInstalled}。`);
  for(const unknown of agyUnknowns)prePublishChecks.push(`AGY 缓存存在 parameters 为 null 的旧声明：${unknown.directory}（工具：${unknown.nullParameters.join('、')}）。当前插件配置仅保留 cmc server；确认活跃绑定后由人工删除旧缓存目录，本脚本不删除任何文件。`);
  for(const dup of agyDuplicates)prePublishChecks.push(`同一 AGY 根目录下工具 ${dup.tool} 在多个 server 目录重复声明（${dup.servers.join('、')}，目录 ${dup.root}）；发布后确认仅活跃 server 被绑定。`);
  prePublishChecks.push('发布后重新运行本脚本确认 verdict 为一致，并真实调用 cross_harness_start、cross_harness_wait、cross_harness_peer_send 核对 tools/list 与参数字段。');

  const verdict=drift.length||symbolDrift.length||bundleStaleVsSource?'drift':'in-sync';
  return {
    generatedAt:new Date().toISOString(),
    readOnly:true,
    roots:{workspace,installedGateway,codexPluginCache,codexCachePluginDir:cacheDir,localConsoleWorkspace,localConsoleInstalled,agyMcpRoots},
    gateway:{dist:gatewayDist,scripts:gatewayScripts,packageJson:{path:'package.json',...packageFile}},
    plugins:{manifest:pluginManifest,files:pluginFiles,codexCacheFiles,bundleStaleVsSource,missingTools,sourceHasBatchSymbol:sourceHasBatch,bundleHasBatchSymbol:bundleHasBatch},
    localConsole:{dist:localConsoleDist},
    symbols,
    agyCache:agyCache.map(({root,exists,servers,duplicates})=>({root,exists,servers:servers.map(({directory,pluginName,serverName,toolCount,nullParameters,tools})=>({directory,pluginName,serverName,toolCount,nullParameters,tools})),duplicates})),
    agyFindings:{nullParameterServers:agyUnknowns,duplicateTools:agyDuplicates,pluginConfigNote:'AGY 插件配置位于 ~/.gemini/config/plugins/cmc-gateway-subagents/，server 名以该目录 mcp_config.json 为准；缓存目录名为 <插件名>_<server 名>，server 改名后旧缓存不会被 AGY 自动清理。'},
    syncList:drift,
    prePublishChecks,
    verdict,
  };
}

export function parseArgs(argv){
  const options={strict:false};
  const list=[];
  for(let i=0;i<argv.length;i++){
    const arg=argv[i];
    const take=()=>{const value=argv[++i];if(value===undefined)throw Error(`${arg} 后需要路径`);return value;};
    if(arg==='--workspace')options.workspace=path.resolve(take());
    else if(arg==='--installed-gateway')options.installedGateway=path.resolve(take());
    else if(arg==='--codex-plugin-cache')options.codexPluginCache=path.resolve(take());
    else if(arg==='--local-console-workspace')options.localConsoleWorkspace=path.resolve(take());
    else if(arg==='--local-console-installed')options.localConsoleInstalled=path.resolve(take());
    else if(arg==='--agy-mcp-root')list.push(path.resolve(take()));
    else if(arg==='--strict'||arg==='--check')options.strict=true;
    else throw Error(`未知参数：${arg}`);
  }
  if(list.length)options.agyMcpRoots=list;
  return options;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const options=parseArgs(process.argv.slice(2));
  const report=buildReport(options);
  console.log(JSON.stringify(report,null,2));
  if(options.strict&&report.verdict!=='in-sync')process.exitCode=1;
}
