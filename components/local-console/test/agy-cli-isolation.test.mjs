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
const keyringPayload=JSON.stringify({token:{access_token:'keyring-access',refresh_token:'keyring-refresh',expiry:new Date('2026-12-01').toISOString()},auth_method:'consumer',id_token:'eyJhbGciOiJub25lIn0.'+Buffer.from(JSON.stringify({email:'desktop@gmail.com',sub:'desktop-sub'})).toString('base64url')+'.'});
const cliPayload=JSON.stringify({token:{access_token:'cli-access',refresh_token:'cli-refresh',expiry:new Date('2026-12-01').toISOString()},auth_method:'consumer',id_token:'eyJhbGciOiJub25lIn0.'+Buffer.from(JSON.stringify({email:'cli@gmail.com',sub:'cli-sub'})).toString('base64url')+'.'});
const vaultAccount=(id,email,refresh)=>({id,email,name:email,source:'current',importedAt:new Date().toISOString(),credential:{token:{access_token:'a',refresh_token:refresh,token_type:'Bearer',expiry:new Date('2026-12-01').toISOString()},auth_method:'consumer',id_token:'eyJhbGciOiJub25lIn0.'+Buffer.from(JSON.stringify({email,sub:email})).toString('base64url')+'.'}});
const vaultAccounts=[vaultAccount('cli-account','cli@gmail.com','cli-refresh'),vaultAccount('desktop-account','desktop@gmail.com','keyring-refresh')];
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
  assert.deepEqual(state.desktop,{configured:true,email:'desktop@gmail.com',accountId:'desktop-account',quotaAccountId:'desktop-account'});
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
  assert.ok(result.items.find(item=>item.email==='cli@gmail.com'),'CLI 文件账号应可导入');
  const emailOnlyCli=JSON.stringify({token:{access_token:'cli-access-2',refresh_token:'cli-refresh-email-only',expiry:new Date('2026-12-01').toISOString()},auth_method:'consumer',id_token_email:'emailonly@gmail.com',writer_id:'cli'});
  fs.writeFileSync(cliFile,emailOnlyCli,{mode:0o600});
  const imported=await manager().import({source:'current'});
  assert.ok(imported.items.find(item=>item.email==='emailonly@gmail.com'),'缺少 id_token 仅含 id_token_email 时仍应识别邮箱');
  const updated=await manager().updateIsolation({enabled:true,systemModels:['gemini-4-argon']});
  assert.equal(updated.saved,true);
  assert.equal(updated.isolation.enabled,true);
  assert.deepEqual(updated.isolation.systemModels,['gemini-4-argon']);
  assert.equal(updated.isolation.credentialExists,true);
});

const UNIFIED_TARGET='gemini:antigravity-unified',LEGACY_TARGET='gemini:antigravity';
const credentialToken=id=>({access_token:'access-'+id,refresh_token:'refresh-'+id,expiry:'2026-12-01T00:00:00.000Z'});
const testJwt=claims=>'eyJhbGciOiJub25lIn0.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.sig';
const savedAccount=(id,email)=>({id,email,name:'显示名 '+id,source:'current',importedAt:new Date().toISOString(),credential:{token:credentialToken('vault-'+id),auth_method:'consumer',id_token:testJwt({email,sub:'sub-'+id}),id_token_email:email}});
const unifiedPayload=(id,email,extra={})=>JSON.stringify({token:credentialToken(id),auth_method:'consumer',id_token_email:email,unified:true,writer_id:'writer-'+id,...extra});

function unifiedFixture({accounts,legacy=JSON.stringify({token:null,aicode_scope_sign_out_attempted_at:1797594938}),unified=unifiedPayload('unified-a','a@example.test')}={}){
  const localRoot=fs.mkdtempSync(path.join(root,'unified-'));
  const storeDir=path.join(localRoot,'store');
  fs.mkdirSync(path.join(storeDir,'agy-accounts'),{recursive:true});
  fs.writeFileSync(path.join(storeDir,'agy-accounts','credentials.dpapi.json'),JSON.stringify({version:1,ciphertext:JSON.stringify({version:1,accounts})}));
  fs.writeFileSync(profileFile,JSON.stringify({enabled:false}));
  const targets=new Map();
  if(legacy!==undefined)targets.set(LEGACY_TARGET,legacy);
  if(unified!==undefined)targets.set(UNIFIED_TARGET,unified);
  const systemCredential=async request=>{
    const target=request.target||(targets.has(UNIFIED_TARGET)?UNIFIED_TARGET:targets.has(LEGACY_TARGET)?LEGACY_TARGET:UNIFIED_TARGET);
    if(request.action==='read')return {payload:targets.get(target)??null,target};
    if(request.action==='write'){targets.set(target,request.payload);return {ok:true,target};}
    if(request.action==='clear'){targets.delete(target);return {ok:true,target};}
    throw new Error('unsupported');
  };
  return {targets,storeDir,systemCredential,manager:new AgyAccountManager({directory:storeDir,home:localRoot,encrypt:encryptPassthrough,systemCredential})};
}

test('AGY 1.6 unified credential keeps the same saved account visible after refresh',async()=>{
  const account=savedAccount('account-a','a@example.test');
  const fx=unifiedFixture({accounts:[account],unified:unifiedPayload('unified-a','a@example.test')});
  const before=fx.targets.get(LEGACY_TARGET);
  const state=await fx.manager.list();
  assert.equal(state.current.configured,true);
  assert.equal(state.current.accountId,account.id);
  assert.equal(state.current.quotaAccountId,account.id);
  assert.equal(state.items.find(item=>item.id===account.id).active,true);
  assert.equal(fx.targets.get(LEGACY_TARGET),before,'reading unified must not migrate or write the legacy target');
  const response={updatedAt:new Date().toISOString(),windows:[{name:'Gemini · 5h',poolId:'gemini-5h',window:'5h',remainingPercent:73}]};
  const result=await fx.manager.withQuotaRefresh(async()=>({accounts:[{app:'agy',...response}]}));
  assert.equal(result.accounts[0].windows[0].remainingPercent,73);
  assert.notEqual(result.accounts[0].stale,true);
  const points=fx.manager.history({accountId:account.id}).points;
  assert.equal(points.length,1);
  assert.equal(points[0].source,'cli-live');
  assert.equal(fx.manager.history({days:90}).points.length,1);
  const {QuotaOverview}=await import('../src/quota-overview.mjs');
  const overview=new QuotaOverview({store:{accounts:()=>({items:[],hasLogin:false,email:null,liveUsage:null})},usage:{refresh:async()=>{}},agy:fx.manager,claude:{list:async()=>({items:[],current:{}}),history:()=>[]},historyFile:null,readTimeoutMs:0});
  const source=(await overview.read('agy')).sources[0];
  assert.equal(source.error,null);
  const active=source.accounts.find(row=>row.active);
  assert.deepEqual(active.windows.map(window=>window.poolId),['gemini-5h']);
  assert.equal(source.accounts.some(row=>row.id==='unassigned'),false);
});

test('unified credential drops responses when its account switches or identity is ambiguous',async()=>{
  const accountA=savedAccount('account-a','a@example.test'),accountB=savedAccount('account-b','b@example.test');
  const switched=unifiedFixture({accounts:[accountA,accountB],unified:unifiedPayload('token-a','a@example.test')});
  let invalidations=0;
  const result=await switched.manager.withQuotaRefresh(async()=>{
    switched.targets.set(UNIFIED_TARGET,unifiedPayload('token-b','b@example.test'));
    return {accounts:[{app:'agy',windows:[{name:'Gemini · 5h',remainingPercent:51}]}]};
  },{invalidateCache:async()=>{invalidations++;}});
  assert.deepEqual(result.accounts[0].windows,[]);
  assert.equal(result.accounts[0].stale,true);
  assert.match(result.accounts[0].note,/未能确认同一 AGY 账号/);
  assert.ok(invalidations>=1);
  assert.equal(switched.manager.history({days:90}).points.length,0);
  // 两个保存账号拥有相同凭据邮箱时，当前统一凭据不能按邮箱任选其一。
  const duplicate=unifiedFixture({accounts:[savedAccount('dup-1','same@example.test'),savedAccount('dup-2','same@example.test')],unified:unifiedPayload('unified-dup','same@example.test')});
  const ambiguous=await duplicate.manager.list();
  assert.equal(ambiguous.current.configured,true);
  assert.equal(ambiguous.current.accountId,null);
  assert.equal(ambiguous.current.quotaAccountId,null);
  const accepted=await duplicate.manager.withQuotaRefresh(async()=>({accounts:[{app:'agy',updatedAt:new Date().toISOString(),windows:[{name:'Gemini · 5h',remainingPercent:64}]}]}));
  assert.equal(accepted.accounts[0].windows[0].remainingPercent,64);
  const literal=duplicate.manager.history({days:90}).points;
  assert.equal(literal.length,1);
  assert.equal(literal[0].accountId,null);
  assert.equal(duplicate.manager.history({accountId:'dup-1'}).points.length,0);
  assert.equal(duplicate.manager.history({accountId:'dup-2'}).points.length,0);
});

test('a tokenless unified tombstone never falls back to old legacy credentials; a missing unified target can',async()=>{
  const oldLegacy=savedAccount('legacy-b','b@example.test');
  const tombstone=unifiedFixture({accounts:[oldLegacy],unified:unifiedPayload('empty','old@example.test',{token:null})});
  const state=await tombstone.manager.list();
  assert.equal(state.current.configured,false);
  assert.match(state.current.error,/凭据格式不支持/);
  const result=await tombstone.manager.withQuotaRefresh(async()=>({accounts:[{app:'agy',windows:[{name:'Gemini · 5h',remainingPercent:42}]}]}));
  assert.deepEqual(result.accounts[0].windows,[]);
  assert.equal(result.accounts[0].stale,true);
  assert.match(result.accounts[0].note,/未能确认同一 AGY 账号/);
  assert.equal(tombstone.manager.history({days:90}).points.length,0);
  tombstone.targets.delete(UNIFIED_TARGET);
  tombstone.targets.set(LEGACY_TARGET,JSON.stringify({token:credentialToken('vault-legacy-b'),auth_method:'consumer',id_token_email:'b@example.test'}));
  const legacy=await tombstone.manager.list();
  assert.equal(legacy.current.configured,true);
  assert.equal(legacy.current.accountId,oldLegacy.id);
});

test('desktop switch writes unified credentials with new identity and restores the same target',async()=>{
  const accountA=savedAccount('account-a','a@example.test'),accountB=savedAccount('account-b','b@example.test');
  const prior=unifiedPayload('unified-a','a@example.test',{writer_id:'writer-a'});
  const fx=unifiedFixture({accounts:[accountA,accountB],unified:prior,legacy:JSON.stringify({token:null,aicode_scope_sign_out_attempted_at:1797594938})});
  fs.mkdirSync(path.join(root,'.gemini','antigravity-cli'),{recursive:true});
  const result=await fx.manager.select({target:'cli',accountId:accountB.id});
  assert.equal(result.switched,true);
  const written=JSON.parse(fx.targets.get(UNIFIED_TARGET));
  assert.equal(written.token.refresh_token,'refresh-vault-account-b');
  assert.equal(written.id_token_email,'b@example.test');
  assert.equal(written.unified,true);
  assert.equal(written.writer_id,'writer-a');
  assert.match(fx.targets.get(LEGACY_TARGET),/aicode_scope_sign_out_attempted_at/);
  const backup=JSON.parse(fs.readFileSync(path.join(fx.storeDir,'agy-accounts','backups',result.backupId+'.json'),'utf8'));
  const saved=JSON.parse(backup.ciphertext);
  assert.equal(saved.systemTarget,UNIFIED_TARGET);
  assert.equal(saved.system,prior);
});
