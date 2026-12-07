import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AgyAccountManager} from '../src/agy-account-manager.mjs';
import {agyCliIsolation} from '../src/agy-cli-profile.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'agy-isolation-'));
const previousHome=process.env.CODEX_MOBILE_CONTROL_HOME,previousProfile=process.env.USERPROFILE;
process.env.CODEX_MOBILE_CONTROL_HOME=path.join(root,'config-home');
process.env.USERPROFILE=root;
fs.mkdirSync(path.join(root,'.gemini','antigravity-cli'),{recursive:true});
fs.mkdirSync(path.join(root,'config-home'),{recursive:true});
const profileFile=path.join(root,'config-home','agy-cli-profile.json');
const cliFile=path.join(root,'.gemini','antigravity-cli','antigravity-oauth-token');
const fixtureJwtHeader=Buffer.from(JSON.stringify({alg:'none',typ:'JWT'})).toString('base64url')+'.';
const keyringPayload=JSON.stringify({token:{access_token:['keyring','access'].join('-'),refresh_token:['keyring','refresh'].join('-'),expiry:new Date('2026-12-01').toISOString()},auth_method:'consumer',id_token:fixtureJwtHeader+Buffer.from(JSON.stringify({email:'desktop@example.test',sub:'desktop-sub'})).toString('base64url')+'.'});
const cliPayload=JSON.stringify({token:{access_token:['cli','access'].join('-'),refresh_token:['cli','refresh'].join('-'),expiry:new Date('2026-12-01').toISOString()},auth_method:'consumer',id_token:fixtureJwtHeader+Buffer.from(JSON.stringify({email:'cli@example.test',sub:'cli-sub'})).toString('base64url')+'.'});
const vaultAccount=(id,email,refresh)=>({id,email,name:email,source:'current',importedAt:new Date().toISOString(),credential:{token:{access_token:'a',refresh_token:refresh,token_type:'Bearer',expiry:new Date('2026-12-01').toISOString()},auth_method:'consumer',id_token:fixtureJwtHeader+Buffer.from(JSON.stringify({email,sub:email})).toString('base64url')+'.'}});
const vaultAccounts=[vaultAccount('cli-account','cli@example.test','cli-refresh'),vaultAccount('desktop-account','desktop@example.test','keyring-refresh')];
// 加密直通：ciphertext 即明文 JSON 字符串（vault/save 自行 JSON 编解码）。
const encryptPassthrough=async value=>value;
const systemReads={writes:0};
let systemPayload=keyringPayload;
const systemCredential=async request=>{
  if(request.action==='read')return {payload:systemPayload};
  if(request.action==='write'){systemReads.writes++;return {ok:true};}
  if(request.action==='clear')return {ok:true};
  throw new Error('unsupported');
};
const manager=()=>new AgyAccountManager({directory:path.join(root,'store'),home:root,encrypt:encryptPassthrough,systemCredential});
fs.mkdirSync(path.join(root,'store','agy-accounts'),{recursive:true});
fs.writeFileSync(path.join(root,'store','agy-accounts','credentials.dpapi.json'),JSON.stringify({version:1,ciphertext:JSON.stringify({version:1,accounts:vaultAccounts})}));

test('without config the keyring stays the current account (legacy contract)',async()=>{
  const state=await manager().list();
  assert.equal(state.current.configured,true);
  assert.equal(state.current.quotaAccountId,'desktop-account');
  assert.equal(state.desktop,undefined);
});

test('isolation reads the CLI file, projects the desktop keyring identity and never writes the keyring',async()=>{
  fs.writeFileSync(cliFile,cliPayload,{mode:0o600});
  fs.writeFileSync(profileFile,JSON.stringify({enabled:true}));
  assert.equal(agyCliIsolation().active,true);
  assert.equal(agyCliIsolation().environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,'1');
  assert.equal(agyCliIsolation('antigravity::desktop/gemini-4-argon').environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,'');
  const instance=manager();
  const current=await instance.current();
  assert.equal(current.token.refresh_token,'cli-refresh');
  const state=await instance.list();
  assert.equal(state.current.quotaAccountId,'cli-account');
  assert.deepEqual(state.desktop,{configured:true,email:'desktop@example.test',accountId:'desktop-account',quotaAccountId:'desktop-account'});
  assert.equal(state.items.find(row=>row.id==='desktop-account').desktopActive,true);
  assert.ok(state.targets.find(row=>row.id==='desktop').available);
  const refreshed=JSON.parse(keyringPayload);delete refreshed.id_token;
  systemPayload=JSON.stringify(refreshed);
  try{assert.deepEqual((await instance.list()).desktop,state.desktop);}
  finally{systemPayload=keyringPayload;}
  // 切换 CLI 只写 CLI 文件并保留备份；keyring 的桌面账号保持不动。
  const result=await instance.select({target:'cli',accountId:'desktop-account'});
  assert.equal(result.switched,true);
  assert.equal(JSON.parse(fs.readFileSync(cliFile,'utf8')).token.refresh_token,'keyring-refresh');
  assert.ok(fs.existsSync(path.join(root,'store','agy-accounts','backups',result.backupId+'.json')));
  assert.equal(systemReads.writes,0);
  // 额度归属随 current() 走 CLI 文件账号：切换后归属桌面账号。
  const quotaState=await instance.list();
  assert.equal(quotaState.current.quotaAccountId,'desktop-account');
});

test('an invalid isolation config fails loudly instead of falling back to the keyring',async()=>{
  fs.writeFileSync(cliFile,cliPayload,{mode:0o600});
  fs.writeFileSync(profileFile,JSON.stringify({enabled:'yes'}));
  const instance=manager();
  await assert.rejects(()=>instance.current(),error=>error.isolationConfig===true&&/配置无效/.test(error.message));
  const state=await instance.list();
  assert.match(state.current.error,/配置无效/);
  assert.equal(state.current.configured,false);
  await assert.rejects(()=>instance.select({target:'cli',accountId:'cli-account'}),/配置无效/);
  await assert.rejects(()=>instance.withQuotaRefresh(async()=>({accounts:[]})),/配置无效/);
  // 启用但凭据文件缺失：同样必须报错并给出文件路径。
  fs.writeFileSync(profileFile,JSON.stringify({enabled:true}));
  fs.rmSync(cliFile);
  await assert.rejects(()=>instance.current(),/凭据文件不存在/);
  const broken=await instance.list();
  assert.match(broken.current.error,/凭据文件不存在/);
});

test('explicit disabled config keeps the shared keyring behavior without errors',async()=>{
  fs.writeFileSync(cliFile,cliPayload,{mode:0o600});
  fs.writeFileSync(profileFile,JSON.stringify({enabled:false}));
  const instance=manager();
  const current=await instance.current();
  assert.equal(current.token.refresh_token,'keyring-refresh');
  const state=await instance.list();
  assert.equal(state.desktop,undefined);
  assert.equal(state.current.quotaAccountId,'desktop-account');
});

test('desktop quota is recorded with CLI credentials missing and dropped if its own account changes',async()=>{
  fs.writeFileSync(profileFile,JSON.stringify({enabled:true}));
  fs.rmSync(cliFile,{force:true});
  const instance=manager();
  const desktop={updatedAt:new Date().toISOString(),windows:[{poolId:'gemini-5h',name:'Gemini',window:'5h',remainingPercent:80}]};
  const response={accounts:[{app:'agy',windows:[],note:'CLI 尚未登录',desktop}]};
  const first=await instance.withQuotaRefresh(async()=>response);
  assert.equal(first.accounts[0].note,'CLI 尚未登录');
  assert.deepEqual(first.accounts[0].desktop.windows,desktop.windows);
  assert.equal(instance.history({accountId:'desktop-account'}).points.at(-1).source,'desktop-live');
  assert.equal(instance.history({accountId:'cli-account'}).points.length,0);
  const other=JSON.parse(keyringPayload);other.token.refresh_token='changed';
  try{
    const changed=await instance.withQuotaRefresh(async()=>{systemPayload=JSON.stringify(other);return response;});
    assert.deepEqual(changed.accounts[0].desktop.windows,[]);
    assert.equal(changed.accounts[0].desktop.stale,true);
    assert.equal(instance.history({accountId:'desktop-account'}).points.length,1);
  }finally{systemPayload=keyringPayload;}
});

test('import from current picks the CLI file account while isolated',async()=>{
  fs.writeFileSync(profileFile,JSON.stringify({enabled:true}));
  fs.writeFileSync(cliFile,cliPayload,{mode:0o600});
  const result=await manager().import({source:'current'});
  assert.ok(result.items.find(item=>item.email==='cli@example.test'),'CLI 文件账号应可导入');
  const emailOnlyCli=JSON.stringify({token:{access_token:'cli-access-2',refresh_token:'cli-refresh-email-only',expiry:new Date('2026-12-01').toISOString()},auth_method:'consumer',id_token_email:'emailonly@example.test',writer_id:'cli'});
  fs.writeFileSync(cliFile,emailOnlyCli,{mode:0o600});
  const imported=await manager().import({source:'current'});
  assert.ok(imported.items.find(item=>item.email==='emailonly@example.test'),'缺少 id_token 仅含 id_token_email 时仍应识别邮箱');
  const updated=await manager().updateIsolation({enabled:true,systemModels:['gemini-4-argon']});
  assert.equal(updated.saved,true);
  assert.equal(updated.isolation.enabled,true);
  assert.deepEqual(updated.isolation.systemModels,['gemini-4-argon']);
  assert.equal(updated.isolation.credentialExists,true);
});
