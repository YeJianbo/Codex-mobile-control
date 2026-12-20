import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

test('AGY CLI isolation config: missing stays shared, valid enables SSH markers, invalid must fail loudly',async()=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'agy-cli-profile-'));
 const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME,previousProfile=process.env.USERPROFILE;
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {agyCliIsolation,agyCliProfileFile,agyCliCredentialFile}=await import('../src/services/agyCliProfile.ts');
 const {agentChildEnvironment}=await import('../src/services/agentChildEnv.ts');
 const credential=path.join(home,'gemini-cli-token');
 process.env.USERPROFILE=home;
 // Create the native CLI credential layout the isolation validates.
 await fs.mkdir(path.dirname(agyCliCredentialFile()),{recursive:true});
 await fs.writeFile(agyCliCredentialFile(),'{}');
 try{
  // 未配置：保持共享 keyring 默认，不注入任何 SSH 变量。
  let state=agyCliIsolation();
  assert.equal(state.active,false);
  assert.equal('SSH_CONNECTION' in agentChildEnvironment('antigravity',{}),false);
  // 显式关闭：合法，仍不注入。
  await fs.writeFile(agyCliProfileFile(),JSON.stringify({enabled:false}));
  assert.equal(agyCliIsolation().active,false);
  assert.equal('SSH_CONNECTION' in agentChildEnvironment('antigravity',{}),false);
  // 启用：注入文件凭据存储与 SSH 标记，且显式 extra 变量不被覆盖。
  await fs.writeFile(agyCliProfileFile(),JSON.stringify({enabled:true}));
  state=agyCliIsolation();
  assert.equal(state.active,true);
  assert.equal(state.credentialFile,agyCliCredentialFile());
  const environment=agentChildEnvironment('antigravity',{CUSTOM_X:'1'});
  assert.equal(environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,'1');
  assert.equal(environment.SSH_CONNECTION,'127.0.0.1 49152 127.0.0.1 22');
  assert.equal(environment.SSH_CLIENT,'127.0.0.1 49152 22');
  assert.equal(environment.SSH_TTY,'codex-mobile-control-cli');
  assert.equal(environment.CUSTOM_X,'1');
  await fs.writeFile(agyCliProfileFile(),JSON.stringify({enabled:true,systemModels:['gemini-4-argon','gemini-4-hydrogen']}));
  assert.equal(agentChildEnvironment('antigravity',{},'antigravity::gemini-4-argon-high').AGY_CLI_FORCE_FILE_TOKEN_STORAGE,'');
  assert.equal(agentChildEnvironment('antigravity',{},'antigravity::gemini-4-argon-high').SSH_CONNECTION,'');
  assert.equal(agentChildEnvironment('antigravity',{},'antigravity::desktop/gemini-4-hydrogen').SSH_TTY,'');
  assert.equal(agentChildEnvironment('antigravity',{},'antigravity::desktop/gemini-3.8-flash').SSH_TTY,'');
  assert.equal(agentChildEnvironment('antigravity',{},'antigravity::gemini-3.8-flash').SSH_TTY,'codex-mobile-control-cli');
  // 其他助手的子进程不受 AGY 隔离影响。
  assert.equal('SSH_CONNECTION' in agentChildEnvironment('claude',{}),false);
  await fs.writeFile(agyCliProfileFile(),JSON.stringify({enabled:true,systemModels:'gemini-4-argon'}));
  assert.throws(()=>agyCliIsolation(),/systemModels/);
  // 非法 schema：必须报错，不可默默回 keyring。
  await fs.writeFile(agyCliProfileFile(),JSON.stringify({enabled:'yes'}));
  assert.throws(()=>agyCliIsolation(),/配置无效/);
  assert.throws(()=>agentChildEnvironment('antigravity',{}),/配置无效/);
  await fs.writeFile(agyCliProfileFile(),'{broken');
  assert.throws(()=>agyCliIsolation(),/不是有效 JSON/);
  // 启用但 CLI 凭据缺失：隔离只是"尚不可用"，降级回共享 keyring 而不是让
  // 整个助手不可用（隔离登录只能从桌面完成，手机上无法补救）。
  await fs.writeFile(agyCliProfileFile(),JSON.stringify({enabled:true}));
  await fs.rm(agyCliCredentialFile());
  const degraded=agyCliIsolation();
  assert.equal(degraded.active,false,'凭据缺失时回退共享 keyring');
  assert.equal(degraded.credentialFile,agyCliCredentialFile(),'保留凭据路径，便于诊断');
  assert.equal('SSH_CONNECTION' in agentChildEnvironment('antigravity',{}),false);
  // 凭据恢复后隔离自动重新生效，无需重启。
  await fs.writeFile(agyCliCredentialFile(),'{}');
  assert.equal(agyCliIsolation().active,true);
 }finally{
  if(previousHome===undefined)delete process.env.CODEX_MOBILE_CONTROL_HOME;else process.env.CODEX_MOBILE_CONTROL_HOME=previousHome;
  if(previousProfile===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=previousProfile;
  await fs.rm(home,{recursive:true,force:true});
 }
});

test('AGY can launch PowerShell by name with a minimal Windows host PATH',{skip:process.platform!=='win32'},async()=>{
 const {agentChildEnvironment}=await import('../src/services/agentChildEnv.ts');
 const pathKey=Object.keys(process.env).find(key=>key.toLowerCase()==='path')??'Path';
 const minimal=path.join(process.env.SystemRoot,'System32');
 const extra={[pathKey]:minimal};
 const invoke=env=>spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',"Write-Output 'agy-shell-ok'"],
  {env,cwd:os.tmpdir(),windowsHide:true,encoding:'utf8',timeout:5000});
 const baseline=invoke(agentChildEnvironment('claude',extra));
 assert.equal(baseline.error?.code,'ENOENT');
 const environment=agentChildEnvironment('antigravity',extra);
 assert.equal(environment[pathKey].split(path.delimiter)[0],minimal);
 const result=invoke(environment);
 assert.equal(result.status,0,result.error?.message||result.stderr);
 assert.equal(result.stdout.trim(),'agy-shell-ok');
 assert.equal(agentChildEnvironment('antigravity',{[pathKey]:environment[pathKey]})[pathKey],environment[pathKey]);
});
