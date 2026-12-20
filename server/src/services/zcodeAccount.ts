import fs from 'node:fs/promises';
import {readFileSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {createHash,createDecipheriv,randomUUID} from 'node:crypto';
import {appHome} from './paths.js';

export const zcodeHome=()=>path.join(process.env.ZCODE_DATA_BASE_DIR||os.homedir(),'.zcode');
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const credentialFile=()=>path.join(zcodeHome(),'v2','credentials.json');

// ZCode 3.18 seals credentials with a random key kept in the OS credential store
// (service "ZCode Credential Encryption", account sha256 of credentials.json) and
// tags each record `enc:v2:os:<key fingerprint>:`. Sends failed outright after
// that update because v1 was the only envelope this gateway understood: the
// account read threw and every ZCode dispatch stopped at catalog validation.
//
// Loading ZCode's bundled @napi-rs/keyring .node directly pinned a DLL inside
// the ZCode install directory for the life of the gateway, supervisor and agent
// host, so ZCode upgrades and uninstalls could not delete their own files
// (Windows error 2). Read the same entry through the documented Windows
// credential API in a one-shot helper process instead: the child exits
// immediately and the gateway never maps a native module from another app.
const keyringService='ZCode Credential Encryption';
// Inlined rather than shipped as a sibling file: only src/**/*.ts is compiled,
// so a .ps1 next to this module would be missing from an installed gateway.
const credentialReaderScript=`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ZcodeCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Credential {
    public uint Flags, Type;
    public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  [DllImport("advapi32", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool ReadNative(string target, uint type, uint flags, out IntPtr value);
  [DllImport("advapi32")] static extern void CredFree(IntPtr value);
  public static string Read(string service, string account) {
    // @napi-rs/keyring stores Windows generic credentials as '<user>.<service>';
    // older ZCode builds wrote '<service>/<user>'. Try both before giving up.
    foreach(string target in new[]{ account + "." + service, service + "/" + account }) {
      IntPtr value;
      if(!ReadNative(target, 1, 0, out value)) {
        // 1168 = ERROR_NOT_FOUND: ZCode never stored a v2 key for this profile.
        if(Marshal.GetLastWin32Error() == 1168) continue;
        throw new InvalidOperationException("credential read failed");
      }
      try {
        Credential cred = (Credential)Marshal.PtrToStructure(value, typeof(Credential));
        if(cred.CredentialBlobSize > 65536) throw new InvalidOperationException();
        byte[] bytes = new byte[cred.CredentialBlobSize];
        Marshal.Copy(cred.CredentialBlob, bytes, 0, bytes.Length);
        // @napi-rs/keyring writes UTF-16LE; a blob without NULs is a plain
        // UTF-8 value written by another tool and is decoded as-is.
        return bytes.Length >= 2 && bytes[1] == 0 ? Encoding.Unicode.GetString(bytes) : Encoding.UTF8.GetString(bytes);
      } finally { CredFree(value); }
    }
    return null;
  }
}
'@
  $request = [pscustomobject]@{ service = $env:ZCODE_KEYRING_SERVICE; account = $env:ZCODE_KEYRING_ACCOUNT }
  $secret = [ZcodeCredential]::Read([string]$request.service, [string]$request.account)
  @{secret=$secret} | ConvertTo-Json -Compress
} catch { [Console]::Error.Write('ZCode credential read failed'); exit 1 }
`;
const keyringCacheMs=()=>{const raw=Number(process.env.CODEX_MOBILE_CONTROL_ZCODE_KEYRING_MS);return Number.isFinite(raw)&&raw>0?raw:300000;};
// The secret is fetched once per process and then reused; callers decrypt
// synchronously, so the async read is warmed before the first credential read
// and every later read costs nothing. A failed read (no ZCode login, missing
// entry, non-Windows) leaves the lazy fallbacks below in charge.
let keyringSecret:{account:string;value:string|null}|null=null;
let keyringPending:Promise<void>|null=null;
let keyringSecretAt=0;
function osKeyringSecret():string|null{return keyringSecret?.value??null;}
export function warmZcodeKeyring():Promise<void>{
  if(process.platform!=='win32')return Promise.resolve();
  const account=sha(path.resolve(credentialFile()));
  if(keyringSecret?.account===account&&Date.now()-keyringSecretAt<keyringCacheMs())return Promise.resolve();
  if(keyringPending)return keyringPending;
  keyringPending=readCredentialSecret(account).then(value=>{keyringSecret={account,value};keyringSecretAt=Date.now();}).finally(()=>{keyringPending=null;});
  return keyringPending;
}
function readCredentialSecret(account:string):Promise<string|null>{
  return new Promise(resolve=>{
    let output='',finished=false;
    const scriptDir=path.join(appHome(),'local-console','zcode-metadata');
    const scriptFile=path.join(scriptDir,`credential-read.${process.pid}.ps1`);
    const finish=(value:string|null)=>{if(finished)return;finished=true;clearTimeout(timer);rmSync(scriptFile,{force:true});resolve(value);};
    const timer=setTimeout(()=>{child?.kill();finish(null);},15000);
    let child:ReturnType<typeof spawn>|undefined;
    try{
      mkdirSync(scriptDir,{recursive:true});
      writeFileSync(scriptFile,credentialReaderScript,{encoding:'utf8'});
      child=spawn(path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
        ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',scriptFile],{
          windowsHide:true,stdio:['ignore','pipe','pipe'],
          env:{...process.env,ZCODE_KEYRING_SERVICE:keyringService,ZCODE_KEYRING_ACCOUNT:account},
        });
    }catch{return finish(null);}
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data',data=>{output+=data;if(output.length>65536){child!.kill();finish(null);}});
    child.stderr!.resume();
    child.on('error',()=>finish(null));
    child.on('close',code=>{
      if(code!==0)return finish(null);
      try{finish(JSON.parse(output).secret||null);}catch{finish(null);}
    });
  });
}
/** Candidate v2 keys: the OS-store secret as stored, then hashed env/file secrets. */
function v2Secrets(environment:NodeJS.ProcessEnv):Buffer[]{
  const secrets:Buffer[]=[];
  const osKey=osKeyringSecret();
  const key=typeof osKey==='string'?Buffer.from(osKey,'base64url'):undefined;
  if(key?.length===32)secrets.push(key);
  const file=environment.ZCODE_CREDENTIAL_SECRET_FILE||path.join(path.dirname(credentialFile()),'credential-secret');
  if(typeof environment.ZCODE_CREDENTIAL_SECRET==='string'&&environment.ZCODE_CREDENTIAL_SECRET)secrets.push(createHash('sha256').update(environment.ZCODE_CREDENTIAL_SECRET).digest());
  try{
    const stored=readFileSync(file,'utf8').trim();
    if(stored.length>=32&&stored.length<=4096)secrets.push(createHash('sha256').update(stored).digest());
  }catch{}
  return secrets;
}
const openGcm=(key:Buffer,iv:Buffer,tag:Buffer,encrypted:Buffer)=>{
  const decipher=createDecipheriv('aes-256-gcm',key,iv);decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted),decipher.final()]).toString('utf8');
};
const splitEnvelope=(value:string)=>{
  const parts=value.split('.');
  if(parts.length!==3)throw Error('ZCode 凭据格式无效，请在桌面端重新登录');
  return parts.map(part=>Buffer.from(part,'base64url'));
};
export function decryptZcodeCredential(value:string,environment=process.env):string{
  const v2=value.startsWith('enc:v2:');
  if(!v2&&!value.startsWith('enc:v1:'))return value;
  const envelope=value.slice(7);
  // `enc:v2:<source>:<key fingerprint>:<iv>.<tag>.<ciphertext>`; v1 has no header.
  const payload=v2?envelope.split(':').slice(2).join(':'):envelope;
  const [iv,tag,encrypted]=splitEnvelope(payload);
  if(v2){
    for(const secret of v2Secrets(environment)){
      // An `os` key is used as stored; env and fallback-file secrets are hashed.
      for(const key of [secret,createHash('sha256').update(secret).digest()]){
        try{return openGcm(key,iv,tag,encrypted);}catch{}
      }
    }
    throw Error('无法读取 ZCode 本机凭据，请在运行网关的系统账号中登录 ZCode');
  }
  const secret=environment.ZCODE_CREDENTIAL_SECRET||`zcode-credential-fallback:${process.platform}:${os.homedir()}:${os.userInfo().username}`;
  try{return openGcm(createHash('sha256').update(secret).digest(),iv,tag,encrypted);}
  catch{throw Error('无法读取 ZCode 本机凭据，请在运行网关的系统账号中登录 ZCode');}
}

export async function zcodeEnvironment(cli:string){
  const candidates=[process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,path.resolve(path.dirname(cli),'../config/provider/zcode-builtin.json'),path.join(path.dirname(cli),'provider/zcode-builtin.json')].filter((v):v is string=>!!v);
  let file:string|undefined;
  for(const candidate of candidates)if(await fs.stat(candidate).then(s=>s.isFile()).catch(()=>false)){file=path.resolve(candidate);break;}
  if(!file)throw Error('未找到 ZCode 自带模型配置，请设置 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE');
  // Supplying both paths bypasses the CLI's broken bundled-resource lookup and
  // leaves the desktop's active configuration and selected model untouched.
  return {ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:file,ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE:file,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE:process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE||path.join(zcodeHome(),'v2','provider_config.json')};
}

type AccountMaterial={providerId:string;apiKey:string;credentialKey:string;accountScope:string;family:string;mode:string};
export type ZcodeAccount={snapshot:any;auth:(params:any)=>Promise<any>;reason:string};
async function readJson(file:string){try{return JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {};throw error;}}
/**
 * ZCode's desktop version lives inside the app.asar archive in its install
 * directory. Opening it here used to keep a handle open for as long as this
 * process lived. Read it through a bounded one-shot handle, cache the version
 * in the gateway's own home, and re-read only when the archive stamp changes,
 * so the install directory is never held open.
 */
const metadataCacheDir=()=>path.join(appHome(),'local-console','zcode-metadata');
async function archiveStamp(archive:string){
  try{const stat=await fs.stat(archive);return `${stat.size}:${stat.mtimeMs}`;}catch{return null;}
}
async function readAsarVersion(archive:string):Promise<string|null>{
  let handle;
  try{
    handle=await fs.open(archive,'r');
    const prefix=Buffer.alloc(16);await handle.read(prefix,0,16,0);
    const size=prefix.readUInt32LE(12);if(size>8*1024*1024)throw Error('ASAR header too large');
    const bytes=Buffer.alloc(size);await handle.read(bytes,0,size,16);
    const entry=JSON.parse(bytes.toString()).files['package.json'];if(!entry||Number(entry.size)>1024*1024)throw Error('Missing package');
    const data=Buffer.alloc(Number(entry.size));await handle.read(data,0,data.length,8+prefix.readUInt32LE(4)+Number(entry.offset));
    return String(JSON.parse(data.toString()).version);
  }catch{return null;}finally{await handle?.close();}
}
async function desktopVersion(configFile:string){
  let archive=path.resolve(path.dirname(configFile),'../../app.asar');
  if(!await fs.stat(archive).then(stat=>stat.isFile()).catch(()=>false)){
    const config=await readJson(process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG||path.join(appHome(),'zcode-bridge','config.json'));
    if(typeof config.cli==='string')archive=path.resolve(path.dirname(config.cli),'../app.asar');
  }
  const stamp=await archiveStamp(archive);
  const cacheFile=path.join(metadataCacheDir(),'desktop-version.json');
  if(stamp){
    const cached=await readJson(cacheFile).catch(()=>({}));
    if(cached.archive===archive&&cached.stamp===stamp&&typeof cached.version==='string')return cached.version;
    const version=await readAsarVersion(archive);
    if(version){
      await fs.mkdir(metadataCacheDir(),{recursive:true});
      const temporary=cacheFile+'.'+process.pid+'.tmp';
      await fs.writeFile(temporary,JSON.stringify({archive,stamp,version,readAt:new Date().toISOString()})).finally(()=>fs.rm(temporary,{force:true})).catch(()=>{});
      await fs.rename(temporary,cacheFile).catch(()=>{});
      return version;
    }
  }
  const cached=await readJson(cacheFile).catch(()=>({}));
  return typeof cached.version==='string'?cached.version:process.env.ZCODE_APP_VERSION||'unknown';
}
export async function zcodeSourceHeaders(configFile:string){
  const [version,telemetry]=await Promise.all([desktopVersion(configFile),readJson(path.join(zcodeHome(),'v2','telemetry-state.json'))]);
  return {'HTTP-Referer':'https://zcode.z.ai','User-Agent':'ZCode/'+version,'X-Title':'Z Code@mobile-control',
    'X-ZCode-App-Version':version,'X-Platform':process.platform+'-'+process.arch,'X-Client-Language':'zh-CN',
    'X-Client-Timezone':Intl.DateTimeFormat().resolvedOptions().timeZone,'X-Os-Category':process.platform==='win32'?'windows':process.platform==='darwin'?'macos':'linux','X-Os-Version':os.release(),
    ...(typeof telemetry.deviceMid==='string'?{'X-Device-Mid':telemetry.deviceMid}:{})};
}
let claimConfigFile:string|undefined;
/** Native identity only: never mint a device ID or substitute a client version. */
export async function readZcodeClaimIdentity(){
  if(!claimConfigFile){
    const config=await readJson(process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG||path.join(appHome(),'zcode-bridge','config.json'));
    claimConfigFile=process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE||config.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
    if(!claimConfigFile){
      const {findAgentExecutable}=await import('./agentExecutable.js');
      const executable=await findAgentExecutable('zcode');
      let cli=executable.args?.[0]||executable.command;
      if(/\.(cmd|bat)$/i.test(cli)){
        const body=await fs.readFile(cli,'utf8');
        cli=[...body.matchAll(/"([^"\r\n]+\.(?:cjs|js))"/gi)].map(match=>match[1]).find(file=>/zcode/i.test(file))||cli;
      }
      claimConfigFile=(await zcodeEnvironment(cli)).ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
    }
  }
  const [encrypted,headers]=await Promise.all([readJson(path.join(zcodeHome(),'v2','credentials.json')),zcodeSourceHeaders(claimConfigFile),warmZcodeKeyring()]);
  if(typeof encrypted.zcodejwttoken!=='string'||!encrypted.zcodejwttoken)throw Error('ZCode 尚未登录，未尝试领取');
  const token=decryptZcodeCredential(encrypted.zcodejwttoken).trim();
  let payload:any;try{payload=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString());}catch{throw Error('无法识别 ZCode 登录账号，未尝试领取');}
  const user=payload.user_id??payload.sub;
  if(!['string','number'].includes(typeof user)||!String(user))throw Error('ZCode 登录凭据缺少账号标识，未尝试领取');
  const version=headers['X-ZCode-App-Version'];
  if(!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version))throw Error('无法读取 ZCode 实际客户端版本，未尝试领取');
  if(!headers['X-Device-Mid'])throw Error('ZCode 原生 Device Mid 缺失，未尝试领取');
  return {accountId:sha('zcode:'+String(user)),version,credentialRevision:sha(token).slice(0,16),headers:{...headers,Authorization:'Bearer '+token}};
}
async function officialJson(url:string,authorization:string,headers:Record<string,string>){
  const response=await fetch(url,{headers:{...headers,'x-request-id':randomUUID(),Authorization:authorization},redirect:'error',signal:AbortSignal.timeout(12000)});
  if(!response.ok)throw Error(`ZCode 账号服务返回 HTTP ${response.status}`);
  const value=await response.json() as any;
  if(value.success===false||value.code!==undefined&&![0,200].includes(value.code))throw Error('ZCode 账号服务未确认权益，请在桌面端刷新登录');
  return value;
}

const quotaNumber=(value:unknown)=>value!==null&&value!==''&&(typeof value==='number'||typeof value==='string')&&Number.isFinite(Number(value))&&Number(value)>=0?Number(value):null;
const quotaTime=(value:unknown)=>{const n=quotaNumber(value);return n&&n<8.64e15?new Date(n<1e12?n*1000:n).toISOString():null;};
export function zcodeQuotaWindows(data:any,startPlan=false){
  const rows=startPlan?data?.balances:data?.limits;
  if(!Array.isArray(rows))return [];
  return rows.flatMap((row:any)=>{
    // Coding Plan's number/unit describe the window (5 hours, 1 week).
    // Its usage field is the credit ceiling, not consumed credits.
    const total=quotaNumber(startPlan?row.total_units:row.usage),used=quotaNumber(startPlan?row.used_units:row.currentValue);
    const remaining=quotaNumber(startPlan?row.remaining_units:row.remaining)??(total!==null&&used!==null?Math.max(0,total-used):null);
    const usedPercent=quotaNumber(row.percentage);
    const percentage=total!==null&&total>0&&remaining!==null?100*remaining/total:!startPlan&&usedPercent!==null?100-usedPercent:null;
    if(percentage===null)return [];
    const models=Array.isArray(row.capabilities)?row.capabilities.filter((v:any)=>typeof v==='string'&&v.startsWith('model:')).map((v:string)=>v.slice(6)):[];
    const names:Record<string,string>={TOKENS_LIMIT:'Token 额度',TIME_LIMIT:'调用额度',CREDIT_LIMIT:'积分额度',WEEKLY_LIMIT:'每周额度',MCP_LIMIT:'MCP 额度'};
    const window=row.unit===3&&quotaNumber(row.number)?`${row.number} 小时`:row.unit===6&&row.number===1?'每周':null;
    const name=startPlan?row.show_name||models.join(' / ')||'Start Plan':window?window+'额度':names[row.type]||'Coding Plan 额度';
    return [{name:String(name).slice(0,300),remainingPercent:Math.max(0,Math.min(100,percentage)),
      resetsAt:quotaTime(startPlan?row.expires_at??row.period_end:row.nextResetTime),remaining,total,unit:startPlan?String(row.unit_type||''):''}];
  });
}

/** Read both native subscription lanes without switching the desktop login or model. */
export async function readZcodeQuotas(file:string){
  const [settings,encrypted,headers]=await Promise.all([readJson(path.join(zcodeHome(),'v2','setting.json')),readJson(path.join(zcodeHome(),'v2','credentials.json')),zcodeSourceHeaders(file),warmZcodeKeyring()]);
  const load=(key:string)=>typeof encrypted[key]==='string'?decryptZcodeCredential(encrypted[key]).trim():'';
  const items:any[]=[];
  await Promise.all(['bigmodel','zai'].map(async family=>{
    let user:any;try{user=JSON.parse(load(`oauth:${family}:user_info`)||'null');}catch{return;}
    if(!user?.id)return;
    const identity=String(user.id),selection=settings.providerFamilyConnectionSelections?.[family];
    const modes=['individual-coding-plan',...(selection?.kind==='team-coding-plan'?['team-coding-plan']:[]),'start-plan'];
    await Promise.all(modes.map(async mode=>{
      const start=mode==='start-plan',providerId=`account:${family}-${mode}`;
      // The Start Plan JWT belongs to exactly one family, unlike saved Coding Plan keys.
      if(start&&load('oauth:active_provider')!==family)return;
      const keys=start?['zcodejwttoken']:[`account-provider:coding-plan:${providerId}:account:${identity}:api-key`,`account-provider:coding-plan:${encodeURIComponent(providerId)}:account:${encodeURIComponent(identity)}:api-key`];
      const key=keys.map(load).find(Boolean);if(!key)return;
      const label=(family==='bigmodel'?'智谱 BigModel':'Z.ai')+' · '+(start?'Start Plan':mode==='team-coding-plan'?'团队 Coding Plan':'Coding Plan');
      const row:any={id:'zcode:'+sha(JSON.stringify([identity,providerId])),label,plan:start?'Start Plan':'Coding Plan',
        active:settings.providerFamilyDomain===family&&(start||selection?.kind===mode),configured:true,updatedAt:null,windows:[],reason:null};
      items.push(row);
      try{
        const host=family==='bigmodel'?'https://bigmodel.cn':'https://api.z.ai';
        const team=mode==='team-coding-plan';
        if(team&&(!selection.organizationId||!selection.projectId))throw Error('请在 ZCode 中选择团队和项目');
        const response=await officialJson(start?'https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version='+encodeURIComponent(headers['X-ZCode-App-Version']):host+'/api/monitor/usage/quota/limit'+(team?'?type=2':''),start?'Bearer '+key:key,
          {...headers,...(team?{'bigmodel-organization':selection.organizationId,'bigmodel-project':selection.projectId}:{})});
        row.windows=zcodeQuotaWindows(response.data,start);row.updatedAt=new Date().toISOString();
        if(!row.windows.length){
          const now=quotaNumber(response.data?.server_time)??Date.now()/1000;
          const grants=start?(response.data?.plans||[]).filter((plan:any)=>String(plan.status).toLowerCase()==='active').flatMap((plan:any)=>plan.entitlements||[]).filter((grant:any)=>(quotaNumber(grant.effective_at)??0)>now):[];
          if(grants.length){
            row.pending=true;
            row.availableAt=quotaTime(Math.min(...grants.map((grant:any)=>Number(grant.effective_at))));
            row.reason=grants.map((grant:any)=>{
              const time=new Date(Number(grant.effective_at)*1000).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
              const units=quotaNumber(grant.grant_units),amount=units===null?'':` · ${new Intl.NumberFormat('zh-CN',{notation:'compact',maximumFractionDigits:2}).format(units)} ${/token/i.test(grant.unit_type||'')?'Token':String(grant.unit_type||'')}`;
              return `${grant.show_name||'额度'}${amount} · ${time} 生效`;
            }).join('；');
          }else row.reason='官方未返回可读取的额度';
        }
      }catch(error){row.reason=error instanceof Error?error.message:'ZCode 额度读取失败';}
    }));
  }));
  return items.sort((a,b)=>a.label.localeCompare(b.label));
}

/** Credentials stay in this process; only entitlement and model IDs cross stdio. */
async function readZcodeAccountUncached(file:string):Promise<ZcodeAccount>{
  const [builtin,settings,credentialRead]=await Promise.all([readJson(file),readJson(path.join(zcodeHome(),'v2','setting.json')),
    readJson(path.join(zcodeHome(),'v2','credentials.json')).then(data=>({data,reason:''}),()=>({data:{},reason:'无法读取 ZCode 账号凭据'})),
    warmZcodeKeyring()]);
  const load=(key:string)=>typeof credentialRead.data[key]==='string'?decryptZcodeCredential(credentialRead.data[key]).trim():'';
  const family=settings.providerFamilyDomain,selection=settings.providerFamilyConnectionSelections?.[family];
  let identity='',reason=credentialRead.reason;
  if(family==='bigmodel'||family==='zai'){
    try{
      const stored=load(`oauth:${family}:user_info`);
      if(stored){
        try{identity=String(JSON.parse(stored).id||'');}
        catch{reason='ZCode 账号资料无效，请重新登录';}
      }
    }catch(error){reason=(error as Error).message;}
  }
  const headers:Record<string,string>=identity?await zcodeSourceHeaders(file):{};
  const providers:Record<string,any>={},states:Record<string,any>={},materials=new Map<string,AccountMaterial>();
  const rules=builtin.config?.providerConfigRules?.providerRules||[];
  await Promise.all(rules.filter((rule:any)=>rule.config?.access?.type==='zhipu-account').map(async(rule:any)=>{
    const {providerId,config}=rule,access=config.access,current=access.accountType===family&&!!identity&&(access.mode==='start-plan'||selection?.kind===access.mode);
    providers[providerId]={access:{type:'zhipu-account',entitled:false}};
    states[providerId]={availability:'unavailable',entitled:false,current};
    if(!current||!['start-plan','individual-coding-plan'].includes(access.mode))return;
    try{
      let apiKey='',credentialKey='',models:string[]|undefined,entitled=false;
      if(access.mode==='start-plan'){
        if(load('oauth:active_provider')!==family)return;
        credentialKey='zcodejwttoken';apiKey=load(credentialKey);if(!apiKey)return;
        const response=await officialJson('https://zcode.z.ai/api/v1/zcode-plan/billing/balance?app_version='+encodeURIComponent(headers['X-ZCode-App-Version']),`Bearer ${apiKey}`,headers),now=(response.data?.server_time||Date.now()/1000);
        const plans=(response.data?.plans||[]).filter((plan:any)=>String(plan.status).toLowerCase()==='active'&&(!plan.ends_at||Number(plan.ends_at)>now));
        entitled=plans.some((plan:any)=>[plan.plan_id,plan.name].some(v=>typeof v==='string'&&/start[- ]plan/i.test(v))||!plan.plan_id&&!plan.name);
        const balances=(response.data?.balances||[]).filter((balance:any)=>plans.some((plan:any)=>balance.user_plan_id&&plan.user_plan_id?balance.user_plan_id===plan.user_plan_id:balance.plan_id===plan.plan_id));
        const labels=balances.flatMap((balance:any)=>{const caps=(balance.capabilities||[]).filter((cap:any)=>typeof cap==='string'&&/^model:/i.test(cap)).map((cap:string)=>cap.slice(6).trim());return caps.length?caps:[balance.show_name||''];});
        const builtinIds=[...new Set<string>(rules.flatMap((entry:any)=>entry.config?.builtinModelIds||[]))];
        models=[...new Set<string>(labels.flatMap((id:string)=>builtinIds.filter((known:string)=>known.toLowerCase()===id.toLowerCase())))];
      }else{
        // ZCode stores provider IDs verbatim; older gateway versions encoded them.
        const keys=[`account-provider:coding-plan:${providerId}:account:${identity}:api-key`,`account-provider:coding-plan:${encodeURIComponent(providerId)}:account:${encodeURIComponent(identity)}:api-key`];
        credentialKey=keys.find(key=>load(key))||keys[0];
        apiKey=load(credentialKey);if(!apiKey)return;
        const host=family==='bigmodel'?'https://bigmodel.cn':'https://api.z.ai';
        const response=await officialJson(host+'/api/biz/subscription/list',apiKey,headers);
        entitled=Array.isArray(response.data)&&response.data.some((item:any)=>item.status==='VALID'&&item.inCurrentPeriod===true&&[item.productId,item.productName].some(v=>typeof v==='string'&&/coding/i.test(v)));
      }
      providers[providerId]={access:{type:'zhipu-account',entitled},...(models?{builtinModelIds:models}:{})};
      states[providerId]={availability:entitled?'available':'unavailable',entitled,current};
      if(entitled)materials.set(providerId,{providerId,apiKey,credentialKey,accountScope:sha(JSON.stringify([identity,family,access.mode==='start-plan'?{kind:'start-plan'}:selection??null])),family,mode:access.mode});
    }catch(error){states[providerId]={availability:'unknown',entitled:false,current};reason=(error as Error).message;}
  }));
  // Derived lanes inherit the selected Coding Plan, matching ZCode's account
  // connection resolver. They do not have independent stored credentials.
  for(const {providerId,config} of rules){
    const access=config?.access;
    if(access?.type!=='zhipu-account'||!['off-peak','highspeed'].includes(access.mode))continue;
    const current=access.accountType===family&&!!identity&&['individual-coding-plan','team-coding-plan'].includes(selection?.kind);
    const source=current?rules.find((rule:any)=>rule.config?.access?.type==='zhipu-account'&&rule.config.access.accountType===family&&rule.config.access.mode===selection.kind):undefined;
    const state=source?states[source.providerId]:undefined;
    const entitled=state?.entitled===true;
    providers[providerId]={access:{type:'zhipu-account',entitled}};
    states[providerId]={availability:state?.availability||'unavailable',entitled,current};
    const material=source?materials.get(source.providerId):undefined;
    if(material)materials.set(providerId,{...material,providerId,mode:access.mode});
  }
  const revision=`zcode-builtin:${builtin.revision}:${sha(path.resolve(file))}`;
  const accountRevision=sha(JSON.stringify([revision,Object.keys(providers).sort().map(id=>{
    const material=materials.get(id);return [id,providers[id],states[id],material?.accountScope,material?sha(material.apiKey):null];
  })]));
  return {snapshot:{revision:'gateway-account:'+accountRevision,basedOnZCodeBuiltinRevision:revision,providers,states},reason,
    auth:async params=>{
      const material=materials.get(params.providerId),access=params.accountAccess;
      if(!material||params.modelSelection?.providerId!==material.providerId||access?.accountType&&access.accountType!==material.family||params.expectedAccountScope&&params.expectedAccountScope!==material.accountScope)return {headersApplied:false,errorMessage:reason||'ZCode 当前账号未授权此模型，请刷新账号'};
      if(params.rejectedProjectTokenFingerprint===sha(material.apiKey))return {headersApplied:false,errorMessage:'ZCode 已拒绝当前凭据，请在桌面端刷新登录'};
      // Never send a stale account key after a desktop login/account switch.
      const [latest,latestSettings]=await Promise.all([readJson(path.join(zcodeHome(),'v2','credentials.json')),readJson(path.join(zcodeHome(),'v2','setting.json'))]);
      const currentInfo=typeof latest[`oauth:${material.family}:user_info`]==='string'?JSON.parse(decryptZcodeCredential(latest[`oauth:${material.family}:user_info`])):null;
      const currentKey=typeof latest[material.credentialKey]==='string'?decryptZcodeCredential(latest[material.credentialKey]).trim():'';
      if(String(currentInfo?.id||'')!==identity||latestSettings.providerFamilyDomain!==family||currentKey!==material.apiKey)return {headersApplied:false,errorMessage:'ZCode 账号已变化，请重新发送'};
      return {headersApplied:true,requestAuth:{apiKey:material.apiKey,accountScope:material.accountScope,headers:{...headers,'x-request-id':randomUUID()}}};
    }};
}

// Building the snapshot queries the plan billing endpoint even when the turn
// itself runs on a local model, and every connect() used to run it before each
// message. Keep the snapshot until the desktop's account files change, and never
// longer than a fixed window. The returned auth callback still re-reads the
// stored credentials on each use, so a re-login or account switch can never be
// served from a stale snapshot.
type AccountCacheEntry={stamp:string;at:number;value:Promise<ZcodeAccount>};
const accountCache=new Map<string,AccountCacheEntry>();
const accountCacheMs=()=>{const raw=Number(process.env.CODEX_MOBILE_CONTROL_ZCODE_ACCOUNT_MS);return Number.isFinite(raw)&&raw>0?raw:300000;};
async function accountStamp(file:string){
  const files=[file,path.join(zcodeHome(),'v2','setting.json'),path.join(zcodeHome(),'v2','credentials.json'),path.join(zcodeHome(),'v2','telemetry-state.json')];
  return (await Promise.all(files.map(item=>fs.stat(item).then(stat=>`${item}:${stat.mtimeMs}:${stat.size}`,()=>item+':-')))).join('|');
}
export async function readZcodeAccount(file:string):Promise<ZcodeAccount>{
  await warmZcodeKeyring();
  const stamp=await accountStamp(file),now=Date.now(),cached=accountCache.get(file);
  if(cached&&cached.stamp===stamp&&now-cached.at<accountCacheMs())return cached.value;
  const value=readZcodeAccountUncached(file);
  accountCache.set(file,{stamp,at:now,value});
  value.catch(()=>{if(accountCache.get(file)?.value===value)accountCache.delete(file);});
  return value;
}
export function resetZcodeAccountCache(){accountCache.clear();}

/**
 * Serializable account projection for callers that cannot hold the credential
 * closure: the console server and supervisor read entitlements through a
 * one-shot worker, which must exit and release every handle it opened. The
 * snapshot, revision and state map are the same values the in-process account
 * object exposes, so the two paths cannot drift.
 */
export async function readZcodeAccountSummary(file:string){
  const account=await readZcodeAccount(file);
  return {snapshot:account.snapshot,reason:account.reason};
}
