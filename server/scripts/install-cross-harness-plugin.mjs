import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {on,once} from 'node:events';
import WebSocket from 'ws';
import {stdioCatalog} from './mcp-stdio-catalog.mjs';

// The desktop opens one stdio connection per session. Capture only static
// SDK responses at install time; no tool invocation or gateway access here.
async function installStdioHost(root){
  const filename=process.platform==='win32'?'cmc-mcp-stdio.exe':'cmc-mcp-stdio';
  const binary=fileURLToPath(new URL('../dist/services/'+filename,import.meta.url));
  const files=[binary,path.join(root,'server.mjs'),path.join(root,'panel.mjs')];
  // The bundled PeerProofStore resolves its helpers beside server.mjs.
  for(const name of ['cmc-read','cmc-write-v2']){
    files.push(path.join(path.dirname(binary),name+(process.platform==='win32'?'.exe':'')));
  }
  const hash=createHash('sha256');
  for(const file of files)hash.update(await fs.readFile(file));
  // A running EXE is locked on Windows. Keep the exact SDK bundle that
  // advertised this connection's tools beside it, including after updates.
  const home=process.env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control');
  const dir=path.join(home,'mcp-stdio',hash.digest('hex').slice(0,24));
  const catalog=stdioCatalog(files[1]);
  await fs.mkdir(dir,{recursive:true});
  for(const file of files){
    const dest=path.join(dir,path.basename(file));
    try{await fs.copyFile(file,dest,fs.constants.COPYFILE_EXCL);}
    catch(error){
      if(error.code!=='EEXIST'||!(await fs.readFile(dest)).equals(await fs.readFile(file)))throw error;
    }
  }
  const stage=path.join(dir,'catalog.'+process.pid+'.tmp');
  await fs.writeFile(stage,JSON.stringify(catalog));
  await fs.rename(stage,path.join(dir,'catalog.json'));
  return {command:path.join(dir,filename),args:[process.execPath],cwd:dir};
}

// Keep the published manifest portable; pin only this machine's installed copy.
const index=process.argv.indexOf('--codex');
const executable=index>=0?process.argv[index+1]:'codex';
if(!executable)throw Error('--codex 后需要 Codex CLI 路径');
const installed=spawnSync(executable,['plugin','add','cross-harness-subagents@codex-mobile-control','--json'],{encoding:'utf8',windowsHide:true,timeout:45000});
if(installed.error)throw installed.error;
let receipt;
if(installed.status===0)receipt=JSON.parse(installed.stdout);
else if(process.platform==='win32'&&/failed to back up plugin cache entry:.*os error (5|32)\b/.test(installed.stderr)){
  // A running stdio server may hold the cache directory as its cwd.
  // Repair that installed version in place, without stopping other chats.
  const source=fileURLToPath(new URL('../plugins/cross-harness-subagents/',import.meta.url));
  const {version}=JSON.parse(await fs.readFile(path.join(source,'.codex-plugin/plugin.json'),'utf8'));
  if(!/^\d+\.\d+\.\d+$/.test(version))throw Error('插件版本无效');
  const target=path.join(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),'plugins/cache/codex-mobile-control/cross-harness-subagents',version);
  if(!(await fs.lstat(target)).isDirectory())throw Error('插件缓存目录无效');
  for(const file of ['panel.mjs','server.mjs','launch.cmd','README.md','skills/cross-harness-subagents/SKILL.md','.codex-plugin/plugin.json','.mcp.json']){
    const dest=path.join(target,file);
    await fs.mkdir(path.dirname(dest),{recursive:true});
    const stage=dest+'.'+process.pid+'.tmp';
    await fs.copyFile(path.join(source,file),stage);
    await fs.rename(stage,dest);
  }
  receipt={pluginId:'cross-harness-subagents@codex-mobile-control',installedPath:target,repairedInPlace:true};
}else throw Error(`插件安装失败（退出码 ${installed.status}）：${installed.stderr.trim()}`);
const root=receipt.installedPath;
if(receipt.pluginId!=='cross-harness-subagents@codex-mobile-control'||!path.isAbsolute(root))throw Error('插件安装回执无效');
const filename=path.join(root,'.mcp.json'),manifest=JSON.parse(await fs.readFile(filename,'utf8'));
const server=manifest.mcpServers?.codex_mobile_control_subagents;
if(!server||server.args?.at(-1)!=='./launch.cmd'||server.cwd!=='.')throw Error('插件 MCP 启动配置与预期不一致');
Object.assign(server,await installStdioHost(root));
// Codex reuses a running stdio connection when its launch configuration
// is unchanged. A same-version repair must invalidate that connection too.
const revision=createHash('sha256').update(await fs.readFile(path.join(root,'server.mjs'))).digest('hex');
server.env={...server.env,CMC_MCP_BUNDLE_REVISION:revision};
const stagedManifest=filename+'.'+process.pid+'.tmp';
await fs.writeFile(stagedManifest,JSON.stringify(manifest,null,2)+'\n');
await fs.rename(stagedManifest,filename);

// The Desktop daemon caches the plugin manifest independently of its MCP
// connections. Refresh the plugin catalog first, then reconcile live threads.
async function refreshDesktop(){
  const home=process.env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control');
  let endpoint;
  try{endpoint=JSON.parse(await fs.readFile(path.join(home,'desktop-bridge','endpoint.json'),'utf8'));}
  catch(error){if(error.code==='ENOENT')return 'offline';throw error;}
  const {url,token}=endpoint;
  if(!/^ws:\/\/127\.0\.0\.1:\d+\/?$/.test(url)||typeof token!=='string'||token.length<32)
    throw Error('本机共享后端连接配置无效');
  const socket=new WebSocket(url,{headers:{Authorization:'Bearer '+token},handshakeTimeout:5000});
  const signal=AbortSignal.timeout(30000);
  try{
    await once(socket,'open',{signal});
    const replies=on(socket,'message',{signal,close:['close']});
    let id=0;
    const request=async(method,params)=>{
      socket.send(JSON.stringify({id:++id,method,params}));
      for(;;){
        const {done,value}=await replies.next();
        if(done)throw Error('共享后端在刷新期间断开');
        const reply=JSON.parse(value[0].toString());
        if(reply.method||reply.id!==id)continue;
        if(reply.error)throw Error(method+' 刷新失败：'+reply.error.code);
        return reply.result;
      }
    };
    await request('initialize',{clientInfo:{name:'cmc_plugin_refresh',version:'1'},capabilities:{experimentalApi:true}});
    socket.send(JSON.stringify({method:'initialized'}));
    await request('skills/list',{cwds:[process.cwd()],forceReload:true});
    await request('config/mcpServer/reload',null);
    return 'reloaded';
  }finally{socket.close();}
}
const desktop=await refreshDesktop();
console.log(JSON.stringify({...receipt,nodeExecutable:process.execPath,desktop}));
