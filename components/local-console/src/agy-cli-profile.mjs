import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// AGY CLI account isolation, same schema and contract as
// server/src/services/agyCliProfile.ts. The desktop app keeps its system
// keyring login; CLI-side processes (account reads, quota probes) switch to
// the CLI native file-based token store by presenting AGY's file-storage and
// SSH markers — AGY CLI (`NewCLITokenStorage`) then loads
// ~/.gemini/antigravity-cli/antigravity-oauth-token instead of the keyring. No
// real SSH connection is made and HOME/USERPROFILE stay on the real profile,
// so conversation and history paths never drift.
//
// Enabled through a non-secret config file at
// ~/.codex-mobile-control/agy-cli-profile.json: {"enabled":true}
// A missing file keeps the previous shared-keyring default. A present but
// invalid file, or isolation enabled without the native CLI credential file,
// must fail loudly instead of silently falling back to the keyring.
const homeRoot=()=>process.env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control');
export function agyCliProfileFile(){return path.join(homeRoot(),'agy-cli-profile.json');}
export function agyCliCredentialFile(){return path.join(process.env.USERPROFILE||os.homedir(),'.gemini','antigravity-cli','antigravity-oauth-token');}

const failure=message=>{const error=new Error(message);error.isolationConfig=true;return error;};
export function agyCliProfile(model){
  const configFile=agyCliProfileFile(),credentialFile=agyCliCredentialFile();
  let raw;
  try{raw=fs.readFileSync(configFile,'utf8');}
  catch(error){if(error.code==='ENOENT')return {active:false,environment:{},credentialFile,configFile};throw failure(`AGY CLI 账号隔离配置无法读取：${error.message}`);}
  let value;
  try{value=JSON.parse(raw);}catch{throw failure(`AGY CLI 账号隔离配置不是有效 JSON：${configFile}`);}
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.enabled!=='boolean')throw failure(`AGY CLI 账号隔离配置无效，需要 {"enabled":true|false}：${configFile}`);
  if(value.systemModels!==undefined&&(!Array.isArray(value.systemModels)||value.systemModels.some(id=>typeof id!=='string'||!id||!/^[\w.-]+$/.test(id))))throw failure(`AGY CLI systemModels 必须是模型 ID 列表：${configFile}`);
  if(value.revision!==undefined&&typeof value.revision!=='string')throw failure(`AGY CLI 账号版本无效：${configFile}`);
  if(!value.enabled)return {active:false,environment:{},credentialFile,configFile};
  const base=model?.replace(/^antigravity::(?:desktop\/|acp\/)?/,'').replace(/-(low|medium|high|xhigh|max)$/,'');
  if(model?.startsWith('antigravity::desktop/')||base&&value.systemModels?.includes(base))return {active:true,environment:{AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'',SSH_CONNECTION:'',SSH_CLIENT:'',SSH_TTY:''},credentialFile,configFile,systemModels:value.systemModels,revision:value.revision};
  return {active:true,environment:{AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1',SSH_CONNECTION:'127.0.0.1 49152 127.0.0.1 22',SSH_CLIENT:'127.0.0.1 49152 22',SSH_TTY:'codex-mobile-control-cli'},credentialFile,configFile,...(value.systemModels?{systemModels:value.systemModels}:{}),...(value.revision?{revision:value.revision}:{})};
}
export function agyCliIsolation(model){
  const profile=agyCliProfile(model);
  if(profile.active&&profile.environment.SSH_CONNECTION&&!fs.existsSync(profile.credentialFile))throw failure(`AGY CLI 账号隔离已启用，但 CLI 凭据文件不存在：${profile.credentialFile}。请先在 AGY CLI 完成登录，或关闭 ${profile.configFile} 中的隔离`);
  return profile;
}
export function readAgyIsolationConfig(){
  const configFile=agyCliProfileFile(),credentialFile=agyCliCredentialFile(),credentialExists=fs.existsSync(credentialFile);
  try{
    const profile=agyCliProfile();
    return {enabled:profile.active,systemModels:profile.systemModels||[],credentialExists,...(profile.revision?{revision:profile.revision}:{})};
  }catch(error){
    return {enabled:false,systemModels:[],credentialExists,error:error.message};
  }
}
export function saveAgyIsolationConfig({enabled,systemModels=[]}={}){
  if(typeof enabled!=='boolean')throw failure('请指定是否启用 AGY 双账号隔离');
  if(!Array.isArray(systemModels))throw failure('桌面模型列表格式无效');
  const normalized=[...new Set(systemModels.map(id=>String(id||'').trim()).filter(Boolean))];
  if(normalized.some(id=>!/^[\w.-]+$/.test(id)))throw failure('模型 ID 只能包含字母、数字、点、下划线和短横线');
  const configFile=agyCliProfileFile();
  fs.mkdirSync(path.dirname(configFile),{recursive:true});
  const payload={enabled,...(normalized.length?{systemModels:normalized}:{}),revision:randomUUID()};
  const temp=`${configFile}.${randomUUID()}.tmp`;
  try{fs.writeFileSync(temp,JSON.stringify(payload,null,2)+'\n',{mode:0o600});fs.renameSync(temp,configFile);}
  finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
  return readAgyIsolationConfig();
}
