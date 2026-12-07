import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appHome} from './paths.js';

// AGY CLI account isolation. The desktop app keeps its system keyring login
// while CLI-side processes switch to the CLI native file-based token store by
// presenting AGY's file-storage and SSH markers — AGY CLI (`NewCLITokenStorage`)
// then loads ~/.gemini/antigravity-cli/antigravity-oauth-token instead of the
// keyring ("Using file-based token storage because ..."). No real
// SSH connection is made, HOME/USERPROFILE stay on the real profile, so the
// conversations index and history paths never drift. The variables are
// fixed non-secret markers; the credential itself is never copied or inlined.
//
// Enabled through a non-secret config file at <appHome>/agy-cli-profile.json:
//   {"enabled":true}
// A missing file keeps the previous shared-keyring default. A present but
// invalid file, or isolation enabled without the native CLI credential file,
// must fail loudly instead of silently falling back to the keyring.
export type AgyCliIsolation={
  active:boolean;
  environment:Record<string,string>;
  credentialFile:string;
  configFile:string;
  systemModels?:string[];
  revision?:string;
};

const sshIsolationEnvironment=()=>({
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1',
  SSH_CONNECTION:'127.0.0.1 49152 127.0.0.1 22',
  SSH_CLIENT:'127.0.0.1 49152 22',
  SSH_TTY:'codex-mobile-control-cli',
});

export function agyCliProfileFile():string{return path.join(appHome(),'agy-cli-profile.json');}
export function agyCliCredentialFile():string{
  return path.join(process.env.USERPROFILE||os.homedir(),'.gemini','antigravity-cli','antigravity-oauth-token');
}

function parseProfile(raw:string,file:string):{enabled:boolean;systemModels?:string[];revision?:string}{
  let value:any;
  try{value=JSON.parse(raw);}catch{throw Error(`AGY CLI 账号隔离配置不是有效 JSON：${file}`);}
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.enabled!=='boolean'){
    throw Error(`AGY CLI 账号隔离配置无效，需要 {"enabled":true|false}：${file}`);
  }
  if(value.systemModels!==undefined&&(!Array.isArray(value.systemModels)||value.systemModels.some((id:unknown)=>typeof id!=='string'||!id||!/^[\w.-]+$/.test(id))))throw Error(`AGY CLI systemModels 必须是模型 ID 列表：${file}`);
  if(value.revision!==undefined&&typeof value.revision!=='string')throw Error(`AGY CLI 账号版本无效：${file}`);
  return value;
}

// Reads and validates the isolation config on every call: launches are rare
// and the file is tiny, so a config edit applies to the next process without a
// restart. Throws on an unreadable, unparsable, or schema-invalid file, and on
// isolation enabled without the native CLI credential file.
export function agyCliProfile(model?:string):AgyCliIsolation{
  const configFile=agyCliProfileFile(),credentialFile=agyCliCredentialFile();
  let raw:string|undefined;
  try{raw=fs.readFileSync(configFile,'utf8');}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return {active:false,environment:{},credentialFile,configFile};
    throw Error(`AGY CLI 账号隔离配置无法读取：${(error as Error).message}`);
  }
  const {enabled,systemModels,revision}=parseProfile(raw,configFile);
  if(!enabled)return {active:false,environment:{},credentialFile,configFile};
  const base=model?.replace(/^antigravity::(?:desktop\/|acp\/)?/,'').replace(/-(low|medium|high|xhigh|max)$/,'');
  if(model?.startsWith('antigravity::desktop/')||base&&systemModels?.includes(base))return {active:true,environment:{AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'',SSH_CONNECTION:'',SSH_CLIENT:'',SSH_TTY:''},credentialFile,configFile,systemModels,revision};
  return {active:true,environment:sshIsolationEnvironment(),credentialFile,configFile,...(systemModels?{systemModels}:{}),...(revision?{revision}:{})};
}

/**
 * Isolation is a capability, not a hard gate. When the native CLI credential
 * is missing, the isolated launch can only fail with an OAuth prompt that no
 * phone user can complete — previously that error aborted every AGY turn and
 * the assistant looked broken. The desktop app keeps its own system-keyring
 * login, so a missing CLI token means "isolation not usable yet": fall back to
 * the shared keyring instead of refusing the turn, exactly like an installation
 * that never enabled isolation.
 */
export function agyCliIsolation(model?:string):AgyCliIsolation{
  const profile=agyCliProfile(model);
  if(profile.active&&profile.environment.SSH_CONNECTION&&!fs.existsSync(profile.credentialFile))
    return {active:false,environment:{},credentialFile:profile.credentialFile,configFile:profile.configFile};
  return profile;
}
