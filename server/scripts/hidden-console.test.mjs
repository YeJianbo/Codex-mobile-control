import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

test('Pi bare node spawn stays hidden outside AgentHost and preserves arguments and process cleanup', {skip:process.platform!=='win32',timeout:15000},async()=>{
 const launcher=fileURLToPath(new URL('../dist/services/pi-node/node.exe',import.meta.url));
 const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
 const probe=`Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class PiWindowProbe{[DllImport("kernel32.dll")]public static extern IntPtr GetConsoleWindow();[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr window);}';$window=[PiWindowProbe]::GetConsoleWindow();@{window=$window.ToInt64();visible=[PiWindowProbe]::IsWindowVisible($window)}|ConvertTo-Json -Compress`;
 const program=`const {spawnSync}=require('node:child_process');const r=spawnSync(${JSON.stringify(powershell)},['-NoProfile','-NonInteractive','-Command',${JSON.stringify(probe)}],{encoding:'utf8'});if(r.status!==0)throw Error(r.stderr);console.log(JSON.stringify({pid:process.pid,args:process.argv.slice(1),...JSON.parse(r.stdout)}));setInterval(()=>{},1000);`;
 const args=['with spaces','中文"引号','tail\\'];
 const child=spawn('node',['-e',program,...args],{detached:true,env:{...process.env,PATH:path.dirname(launcher)+path.delimiter+process.env.PATH,CODEX_MOBILE_CONTROL_PI_NODE:process.execPath},stdio:['pipe','pipe','pipe']});
 const lines=createInterface({input:child.stdout});let pid;
 try{
  const [line]=await once(lines,'line'),result=JSON.parse(line);pid=result.pid;
  assert.deepEqual(result.args,args);assert.notEqual(result.window,0);assert.equal(result.visible,false);
  child.kill();await once(child,'close');
  const deadline=Date.now()+5000;let alive=true;
  while(Date.now()<deadline){try{process.kill(pid,0);}catch{alive=false;break;}await new Promise(resolve=>setTimeout(resolve,50));}
  assert.equal(alive,false,'Pi must not outlive its native RPC wrapper');
 }finally{lines.close();child.kill();if(pid){try{process.kill(pid);}catch{}}}
});

test('AGY ACP uses the same inherited hidden console as AGY CLI', {skip:process.platform!=='win32'},async()=>{
 const {officialAcpExecutable}=await import('../dist/services/claudeAcp.js');
 const previous=process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN;
 try{
  process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN=process.execPath;
  const target=officialAcpExecutable('antigravity');
  assert.equal(path.basename(target.command),'hidden-console-launcher.exe');
  assert.deepEqual(target.args,[process.execPath]);
 }finally{
  if(previous===undefined)delete process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN;
  else process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN=previous;
 }
});

test('AGY ACP defaults to official agy acp --process-per-session via hidden-console-launcher', {skip:process.platform!=='win32'},async()=>{
 const {officialAcpExecutable}=await import('../dist/services/claudeAcp.js');
 const prevAcp=process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN;
 const prevCli=process.env.CODEX_MOBILE_CONTROL_AGY_BIN;
 try{
  delete process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN;
  process.env.CODEX_MOBILE_CONTROL_AGY_BIN=process.execPath;
  const target=officialAcpExecutable('antigravity');
  assert.equal(path.basename(target.command),'hidden-console-launcher.exe');
  assert.deepEqual(target.args,[process.execPath,'acp','--process-per-session']);
  assert(!target.args.includes('--dangerously-skip-permissions'));
 }finally{
  if(prevAcp===undefined)delete process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN;
  else process.env.CODEX_MOBILE_CONTROL_AGY_ACP_BIN=prevAcp;
  if(prevCli===undefined)delete process.env.CODEX_MOBILE_CONTROL_AGY_BIN;
  else process.env.CODEX_MOBILE_CONTROL_AGY_BIN=prevCli;
 }
});

test('desktop bridge has no console window and preserves streaming stdio, arguments and exit status', {skip:process.platform!=='win32',timeout:20000},async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-shim-window-'));
 const shim=path.join(directory,'bridge.exe'),bridge=path.join(directory,'bridge.mjs');
 try{
  execFileSync(path.join(process.env.SystemRoot,'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),['/nologo','/target:winexe','/r:System.Web.Extensions.dll',`/out:${shim}`,fileURLToPath(new URL('DesktopCliShim.cs',import.meta.url))],{windowsHide:true});
  const binary=await fs.readFile(shim),pe=binary.readUInt32LE(0x3c);
  assert.equal(binary.readUInt16LE(pe+24+68),2,'the shim itself must use the Windows GUI subsystem');
  for(const file of ['../../installer/Install.ps1','../../Install-DesktopBridge.ps1','desktop-bridge-check.mjs'])assert.match(await fs.readFile(new URL(file,import.meta.url),'utf8'),/\/target:winexe/,'every production build must suppress the shim console');
  await fs.writeFile(bridge,`import {createInterface} from 'node:readline';console.log(JSON.stringify(process.argv.slice(3)));createInterface({input:process.stdin}).once('line',line=>{console.log(line);console.error('bridge stderr');process.exitCode=37;process.stdin.destroy();});`);
  await fs.writeFile(path.join(directory,'config.json'),JSON.stringify({node:process.execPath,bridgeScript:bridge}));
  const args=['with spaces','中文"quote','ending\\'];
  // No windowsHide from the caller: the bridge must be safe in external hosts too.
  const child=spawn(shim,args,{detached:true,stdio:['pipe','pipe','pipe']});
  const lines=createInterface({input:child.stdout}),closed=once(child,'close');let stderr='';
  child.stderr.on('data',chunk=>stderr+=chunk);
  try{
   const [first]=await once(lines,'line');assert.deepEqual(JSON.parse(first),args);
   const echoed=once(lines,'line');child.stdin.end('streamed input\n');
   assert.equal((await echoed)[0],'streamed input');assert.equal((await closed)[0],37);assert.match(stderr,/bridge stderr/);
  }finally{lines.close();child.kill();}
 }finally{await fs.rm(directory,{recursive:true,force:true});}
});

test('hidden launcher preserves arguments and terminates its process tree', {skip:process.platform!=='win32'},async()=>{
 const launcher=fileURLToPath(new URL('../dist/services/hidden-console-launcher.exe',import.meta.url));
 const program='console.log(JSON.stringify({pid:process.pid,args:process.argv.slice(1)}));setInterval(()=>{},1000)';
 const args=['space value','引号"和\\斜线','trailing\\'];
 const child=spawn(launcher,[process.execPath,'-e',program,...args],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 const lines=createInterface({input:child.stdout});let pid,timer;
 try{
  const [line]=await Promise.race([once(lines,'line'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('launcher timeout')),10000);})]);clearTimeout(timer);
  const result=JSON.parse(line);pid=result.pid;assert.deepEqual(result.args,args);
  child.kill();await once(child,'close');
  const deadline=Date.now()+5000;let alive=true;
  while(Date.now()<deadline){try{process.kill(pid,0);}catch{alive=false;break;}await new Promise(resolve=>setTimeout(resolve,50));}
  assert.equal(alive,false,'launched child must not outlive the wrapper');
 }finally{clearTimeout(timer);lines.close();child.kill();}
});

test('background services share an invisible console with unmodified CLI grandchildren and outlive the launcher', {skip:process.platform!=='win32',timeout:20000},async()=>{
 const launcher=fileURLToPath(new URL('../dist/services/hidden-console-launcher.exe',import.meta.url));
 const powershell=(process.env.SystemRoot||'C:/Windows')+'/System32/WindowsPowerShell/v1.0/powershell.exe';
 const probe=`Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class ConsoleProbe{[DllImport("kernel32.dll")]public static extern IntPtr GetConsoleWindow();[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr window);[DllImport("kernel32.dll")]public static extern uint GetConsoleProcessList(uint[] ids,uint count);}';$window=[ConsoleProbe]::GetConsoleWindow();$ids=New-Object uint32[] 32;@{window=$window.ToInt64();visible=[ConsoleProbe]::IsWindowVisible($window);count=[ConsoleProbe]::GetConsoleProcessList($ids,32)}|ConvertTo-Json -Compress`;
 // This is Pi's launch pattern: a child starts another console program with
 // ordinary spawn defaults, without windowsHide or a patched third-party SDK.
 const program=`const {spawnSync}=require('node:child_process');const result=spawnSync(${JSON.stringify(powershell)},['-NoProfile','-NonInteractive','-Command',${JSON.stringify(probe)}],{encoding:'utf8'});if(result.status!==0)throw Error(result.stderr);console.log(JSON.stringify({pid:process.pid,...JSON.parse(result.stdout)}));setInterval(()=>{},1000);`;
 const child=spawn(launcher,['--background',process.execPath,'-e',program],{detached:true,windowsHide:true,stdio:['pipe','pipe','pipe']});
 const lines=createInterface({input:child.stdout});let pid;
 try{
  const [line]=await once(lines,'line');const result=JSON.parse(line);pid=result.pid;
  assert.notEqual(result.window,0,'the service must own a console its children can inherit');
  assert.equal(result.visible,false,'the inherited console must remain hidden');
  assert.ok(result.count>=2,'both Node and its unmodified child must share the console');
  const exited=once(child,'exit');child.kill();await exited;
  assert.doesNotThrow(()=>process.kill(pid,0),'a service must survive its launching process exiting');
 }finally{lines.close();if(pid){try{process.kill(pid);}catch{}}child.kill();}
});
