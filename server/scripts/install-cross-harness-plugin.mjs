import fs from 'node:fs/promises';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

// Keep the published manifest portable; pin only this machine's installed copy.
const index=process.argv.indexOf('--codex');
const executable=index>=0?process.argv[index+1]:'codex';
if(!executable)throw Error('--codex 后需要 Codex CLI 路径');
const installed=spawnSync(executable,['plugin','add','cross-harness-subagents@codex-mobile-control','--json'],{encoding:'utf8',windowsHide:true,timeout:45000});
if(installed.error)throw installed.error;
if(installed.status!==0)throw Error(`插件安装失败（退出码 ${installed.status}）：${installed.stderr.trim()}`);
const receipt=JSON.parse(installed.stdout),root=receipt.installedPath;
if(receipt.pluginId!=='cross-harness-subagents@codex-mobile-control'||!path.isAbsolute(root))throw Error('插件安装回执无效');
const filename=path.join(root,'.mcp.json'),manifest=JSON.parse(await fs.readFile(filename,'utf8'));
const server=manifest.mcpServers?.codex_mobile_control_subagents;
if(!server||server.args?.at(-1)!=='./launch.cmd'||server.cwd!=='.')throw Error('插件 MCP 启动配置与预期不一致');
server.command=process.execPath;
server.args=[path.join(root,'server.mjs')];
server.cwd=root;
await fs.writeFile(filename,JSON.stringify(manifest,null,2)+'\n');
console.log(JSON.stringify({...receipt,nodeExecutable:process.execPath}));
