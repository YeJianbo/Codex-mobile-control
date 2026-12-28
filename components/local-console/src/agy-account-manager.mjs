import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {protect} from './store.mjs';
import {agyCliIsolation,agyCliProfile,agyCliProfileFile,readAgyIsolationConfig,saveAgyIsolationConfig} from './agy-cli-profile.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const LIST_CACHE_TTL_MS=3000;
const AGY_UNIFIED_TARGET='gemini:antigravity-unified';
const safeText=value=>typeof value==='string'?value.slice(0,200):'';
function read(file,fallback=null){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){if(error.code==='ENOENT')return fallback;throw new Error('无法读取 AGY 本机账号文件');}}
function write(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.'+randomUUID()+'.tmp';try{fs.writeFileSync(temp,JSON.stringify(value,null,2),{mode:0o600});fs.renameSync(temp,file);}finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}}
function claims(token){try{return JSON.parse(Buffer.from(token.split('.')[1],'base64url'));}catch{return {};}}
function credentialEmail(value,fallback=''){return credentialClaimEmail(value)||safeText(fallback);}
function credentialClaimEmail(value){return safeText(claims(value?.id_token||'').email)||safeText(value?.id_token_email);}
// AGY 1.6 的统一凭据不再携带 id_token subject，只能用提供方签发邮箱的精确唯一匹配补齐已保存账号；显示名和模糊资料不参与归属。
function matchAccount(active,accounts){
  if(!active)return null;
  const token=active.token?.refresh_token,byToken=token&&accounts.find(account=>account.credential?.token?.refresh_token===token);
  if(byToken)return byToken;
  const subject=safeText(claims(active.id_token||'').sub);
  if(subject){
    const matches=accounts.filter(account=>safeText(claims(account.credential?.id_token||'').sub)===subject);
    if(matches.length===1)return matches[0];
  }
  const email=credentialClaimEmail(active);
  if(email){
    const matches=accounts.filter(account=>credentialClaimEmail(account.credential)===email);
    if(matches.length===1)return matches[0];
  }
  return null;
}
function quotaIdentity(active,accounts){return matchAccount(active,accounts)?.id||
  (safeText(claims(active?.id_token||'').sub)?'google:'+safeText(claims(active.id_token).sub):null);}
function credential(value){
  const token=value?.token;
  if(!token||typeof token.refresh_token!=='string'||!token.refresh_token||typeof token.access_token!=='string'||!token.access_token||!Number.isFinite(Date.parse(token.expiry)))throw new Error('账号凭据格式不受支持，请在 AGY 中重新登录');
  const email=credentialEmail(value);
  return {token:{access_token:token.access_token,refresh_token:token.refresh_token,token_type:'Bearer',expiry:new Date(token.expiry).toISOString()},auth_method:value.auth_method||'consumer',...(typeof value.id_token==='string'?{id_token:value.id_token}:{}),...(email?{id_token_email:email}:{})};
}
function toolsCredential(account){
  const token=account?.token;
  const stamp=token?.expiry_timestamp;
  if(!Number.isFinite(stamp))throw new Error('账号凭据过期时间缺失');
  return credential({token:{...token,expiry:new Date(stamp*(stamp>1e11?1:1000)).toISOString()},auth_method:'consumer',id_token:token.id_token});
}
function systemCredentialPayload(accountCredential,target,previous=null){
  const next=credential(accountCredential);
  if(target!==AGY_UNIFIED_TARGET)return JSON.stringify(next);
  let writerId=null;
  if(typeof previous==='string'){
    try{const prior=JSON.parse(previous);if(typeof prior?.writer_id==='string'&&prior.writer_id)writerId=prior.writer_id;}catch{}
  }
  // 只承接 AGY 1.6 的写入器元数据；身份字段和旧的登出状态不能带入新账号。
  return JSON.stringify({...next,...(writerId?{writer_id:writerId}:{}),unified:true});
}
function credentialStore(request){
  if(process.platform!=='win32')throw new Error('AGY 系统账号切换需要 Windows 凭据管理器');
  return new Promise((resolve,reject)=>{
    const child=spawn(path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(here,'agy-credentials.ps1')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output='',finished=false;
    const finish=(error,value)=>{if(finished)return;finished=true;clearTimeout(timer);error?reject(error):resolve(value);};
    const timer=setTimeout(()=>{child.kill();finish(new Error('AGY 系统凭据操作超时'));},15000);
    child.stdout.on('data',data=>{output+=data;if(output.length>131072){child.kill();finish(new Error('AGY 系统凭据响应异常'));}});child.stderr.on('data',()=>{});
    child.on('error',()=>finish(new Error('无法启动 AGY 系统凭据工具')));
    child.on('close',code=>{try{if(code!==0)throw new Error();finish(null,JSON.parse(output));}catch{finish(new Error('无法访问 AGY 系统凭据'));}});
    child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(request));
  });
}
export class AgyAccountManager {
  #quotaOwner;
  #listCache=null;
  #listPending=null;
  #listVersion=0;
  constructor({directory,home=os.homedir(),encrypt=protect,systemCredential=credentialStore,now=()=>Date.now(),acpCredentialFile=null,desktopRuntime=path.resolve(here,'../gateway/dist/services')}={}){
    if(!directory)throw new Error('缺少 AGY 账号存储目录');
    this.directory=path.join(directory,'agy-accounts');this.home=home;this.encrypt=encrypt;this.systemCredential=systemCredential;this.now=now;this.acpCredentialFile=acpCredentialFile;this.desktopRuntime=desktopRuntime;
    this.vaultFile=path.join(this.directory,'credentials.dpapi.json');this.historyFile=path.join(this.directory,'quota-history.json');this.cliFile=path.join(home,'.gemini','antigravity-cli','antigravity-oauth-token');this.toolsDir=path.join(home,'.antigravity_tools');this.pending=Promise.resolve();
  }
  #invalidateList(){this.#listVersion++;this.#listCache=null;}
  #listStamp(){
    const stat=file=>{try{const value=fs.statSync(file,{bigint:true});return `${value.size}:${value.mtimeNs}:${value.ino}`;}catch(error){return error.code==='ENOENT'?'missing':'unreadable';}};
    return [this.vaultFile,this.historyFile,this.cliFile,this.acpCredentialFile,path.join(this.toolsDir,'accounts.json'),agyCliProfileFile()].map(file=>file?stat(file):'-').join('|');
  }
  #loadList(stamp=this.#listStamp()){
    const version=this.#listVersion;
    if(this.#listPending&&this.#listPending.version===version&&this.#listPending.stamp===stamp)return this.#listPending.promise;
    const promise=this.#computeList().then(value=>{
      if(this.#listVersion===version&&!value.current.error&&this.#listStamp()===stamp)this.#listCache={at:Date.now(),stamp,value};
      return value;
    });
    const entry={version,stamp,promise};this.#listPending=entry;
    const settle=()=>{if(this.#listPending===entry)this.#listPending=null;};
    promise.then(settle,settle);
    return promise;
  }
  async list(){
    const stamp=this.#listStamp(),cached=this.#listCache;
    if(cached&&cached.stamp===stamp){
      if(Date.now()-cached.at<LIST_CACHE_TTL_MS)return structuredClone(cached.value);
      // Stale-while-revalidate: keep the response instant and refresh in background.
      void this.#loadList(stamp).catch(()=>{});
      return structuredClone(cached.value);
    }
    return this.#loadList(stamp);
  }
  async #computeList(){
    const sources=this.tools();let isolated=false;
    try{isolated=this.#isolation().active;}catch{}
    const currentRead=this.current().then(value=>({value}),error=>({error}));
    const systemRead=isolated?this.systemCredential({action:'read'}).then(system=>({system}),()=>({failed:true})):Promise.resolve({failed:true});
    const [vault,currentResult,systemResult]=await Promise.all([this.vault(),currentRead,systemRead]);
    let active=null,currentError=null,desktop=null,missingCli=false;
    if('error' in currentResult){currentError=currentResult.error.message;missingCli=isolated&&!fs.existsSync(this.cliFile)&&/CLI 凭据文件不存在/.test(currentError);}
    else active=currentResult.value;
    // 桌面身份投影：隔离启用时 keyring 属于桌面账号，这里只读展示，不参与切换；
    // 读取失败不阻塞列表（旧契约字段不变，desktop 仅在隔离时出现）。
    if(isolated){
      try{
        const system=systemResult.system;
        if(!system)throw new Error();
        const native=system.payload?credential(JSON.parse(system.payload)):null;
        const saved=matchAccount(native,vault.accounts);
        desktop={configured:!!native,email:credentialEmail(native,saved?.email)||null,accountId:saved?.id||null,quotaAccountId:quotaIdentity(native,vault.accounts)};
      }catch{desktop={configured:false,email:null};}
    }
    const match=active?matchAccount(active,vault.accounts):null;
    const acp=this.acpCredentialFile?read(this.acpCredentialFile):null;
    const acpMatch=acp?vault.accounts.find(account=>account.credential.token.refresh_token===acp.token?.refresh_token):null;
    const systemModels=isolated?(this.#isolation().systemModels||[]):[];
    const latestQuota=new Map();
    for(const point of read(this.historyFile,{points:[]}).points||[]){
      if(point?.accountId&&Array.isArray(point.windows)&&point.windows.length&&point.at){
        latestQuota.set(point.accountId,{at:point.at,windows:point.windows});
      }
    }
    const sourceById=new Map(sources.map(source=>[source.sourceId,source]));
    const items=vault.accounts.map(account=>{
      let quota=latestQuota.get(account.id)||null;
      const toolQuota=account.sourceId?sourceById.get(account.sourceId)?.quota:null;
      if(toolQuota&&Number.isFinite(toolQuota.last_updated)&&Array.isArray(toolQuota.models)&&toolQuota.models.length){
        const toolAt=new Date(toolQuota.last_updated*1000).toISOString();
        if(!quota||Date.parse(toolAt)>Date.parse(quota.at||0)){
          quota={at:toolAt,windows:toolQuota.models.map(model=>({name:safeText(model.display_name||model.name),window:'模型额度',remainingPercent:model.percentage,resetsAt:model.reset_time}))};
        }
      }
      return {id:account.id,email:account.email,name:account.name,source:account.source,importedAt:account.importedAt,expiresAt:account.credential.token.expiry,active:match?.id===account.id,desktopActive:desktop?.accountId===account.id,acpActive:acpMatch?.id===account.id,disabled:!!account.disabled,...(quota?{quotaUpdatedAt:quota.at,windows:quota.windows}:{})};
    });
    const email=credentialEmail(active);
    const quotaAccountId=quotaIdentity(active,vault.accounts);
    const isolation=readAgyIsolationConfig();
    return {items,current:{accountId:match?.id||null,quotaAccountId,email:match?.email||email||null,configured:!!active,error:currentError},isolation,targets:[{id:'cli',name:'Antigravity Cli',available:!currentError||missingCli},...(isolated?[{id:'desktop',name:'Antigravity',available:!!desktop?.configured}]:[]),{id:'acp',name:'Antigravity ACP',available:!!this.acpCredentialFile}],sources:sources.map(source=>({id:source.sourceId,email:source.email,name:source.name,disabled:source.disabled,imported:vault.accounts.some(account=>account.sourceId===source.sourceId),quotaUpdatedAt:Number.isFinite(source.quota?.last_updated)&&Number.isFinite(new Date(source.quota.last_updated*1000).valueOf())?new Date(source.quota.last_updated*1000).toISOString():null})),reference:'https://github.com/lbjlaq/Antigravity-Manager',...(desktop?{desktop,systemModels}:{})};
  }
  async vault(){const saved=read(this.vaultFile);if(!saved)return {version:1,accounts:[]};try{const value=JSON.parse(await this.encrypt(saved.ciphertext,true));if(!Array.isArray(value.accounts))throw new Error();return value;}catch{throw new Error('无法解密 AGY 账号，请使用保存账号的 Windows 用户');}}
  async save(vault){write(this.vaultFile,{version:1,ciphertext:await this.encrypt(JSON.stringify(vault))});this.#invalidateList();}
  serialize(operation){const current=this.pending.then(operation);this.pending=current.catch(()=>{});return current;}
  tools(){
    const index=read(path.join(this.toolsDir,'accounts.json'),{accounts:[]});
    return (Array.isArray(index.accounts)?index.accounts:[]).flatMap(entry=>{
      if(!/^[a-zA-Z0-9-]{1,100}$/.test(entry.id||''))return [];
      try{const account=read(path.join(this.toolsDir,'accounts',entry.id+'.json'));if(!account)return [];const native=toolsCredential(account);return [{sourceId:entry.id,email:safeText(account.email),name:safeText(account.name),disabled:!!account.disabled,credential:native,quota:account.quota}];}catch{return [];}
    });
  }
  // CLI account isolation: when enabled, the CLI file is the single source of
  // the CLI account and the system keyring belongs to the desktop only. The
  // config is validated on every call, so an invalid file or a missing native
  // credential throws instead of silently falling back to the keyring.
  #isolation(){return agyCliProfile();}
  async current(target='cli'){
    if(target==='acp')return this.acpCredentialFile?credential(read(this.acpCredentialFile)):null;
    if(target==='desktop'){
      const system=await this.systemCredential({action:'read'});return system.payload?credential(JSON.parse(system.payload)):null;
    }
    if(this.#isolation().active){
      agyCliIsolation();
      // 隔离启用：CLI 账号只来自本机 CLI 文件；keyring 属于桌面账号，不再参与。
      // 文件缺失或格式错误直接抛出，不回落 keyring。
      const value=read(this.cliFile);return value?credential(value):null;
    }
    const system=await this.systemCredential({action:'read'});
    try{const value=system.payload?JSON.parse(system.payload):read(this.cliFile);return value?credential(value):null;}catch{throw new Error('当前 AGY 凭据格式不支持，请重新登录');}
  }
  import(input={}){return this.serialize(async()=>{
    const vault=await this.vault();let incoming=[];
    if(input.source==='tools'){
      const ids=input.accountIds;if(ids!==undefined&&(!Array.isArray(ids)||ids.some(id=>typeof id!=='string')))throw new Error('请选择要导入的账号');
      incoming=this.tools().filter(source=>ids===undefined||ids.includes(source.sourceId)).map(source=>({...source,source:'tools'}));
    }else if(input.source==='current'){
      const current=await this.current();if(!current)throw new Error('尚未发现当前 AGY 登录');const identity=claims(current.id_token||'');
      incoming=[{credential:current,email:credentialEmail(current),name:safeText(input.name)||safeText(identity.name)||credentialEmail(current)||'当前 AGY 账号',source:'current'}];
    }else throw new Error('请选择 AGY 账号来源');
    if(!incoming.length)throw new Error('所选来源没有可导入的有效账号');
    const records=[];
    for(const source of incoming){let account=vault.accounts.find(item=>item.credential.token.refresh_token===source.credential.token.refresh_token||source.sourceId&&item.sourceId===source.sourceId);if(!account){account={id:randomUUID(),importedAt:new Date(this.now()).toISOString()};vault.accounts.push(account);}Object.assign(account,{email:source.email,name:source.name,source:source.source,sourceId:source.sourceId,disabled:source.disabled,credential:source.credential});records.push({account,quota:source.quota});}
    await this.save(vault);
    for(const {account,quota} of records)if(quota&&Number.isFinite(quota.last_updated))this.recordQuota({updatedAt:new Date(quota.last_updated*1000).toISOString(),windows:(quota.models||[]).map(model=>({name:safeText(model.display_name||model.name),window:'模型额度',remainingPercent:model.percentage,resetsAt:model.reset_time}))},{accountId:account.id,source:'tools-cache'});
    this.#invalidateList();
    return {imported:incoming.length,message:`已导入 ${incoming.length} 个 AGY 账号`,...await this.list()};
  });}
  updateIsolation(input={}){return this.serialize(async()=>{
    const next=saveAgyIsolationConfig({enabled:input.enabled,systemModels:input.systemModels});
    this.#invalidateList();
    return {saved:true,message:next.enabled?'已启用 AGY 双账号隔离':'已关闭 AGY 双账号隔离',...await this.list()};
  });}
  select(input={}){return this.serialize(async()=>{
    if(!['cli','desktop','acp'].includes(input.target))throw new Error('请选择 AGY 登录目标');
    if(input.target==='acp'&&!this.acpCredentialFile)throw new Error('AGY ACP 账号目录尚未配置');
    // 隔离启用时切换 CLI 只写本机 CLI 文件；系统 keyring 保存的桌面账号不动。
    const isolated=this.#isolation().active;
    if(input.target==='desktop'&&!isolated)throw new Error('请先启用 AGY 双账号');
    let desktopApi,desktopHost;
    if(input.target==='desktop'){
      desktopApi=await import(pathToFileURL(path.join(this.desktopRuntime,'agyDesktopSend.js')));
      const {agyDesktopSessions}=await import(pathToFileURL(path.join(this.desktopRuntime,'agyDesktopSessions.js')));
      desktopHost=desktopApi.agyDesktopHost();if(!desktopHost)throw new Error('请先打开 AGY 桌面端');
      if(agyDesktopSessions.list().some(row=>row.thread.status==='running'))throw new Error('桌面会话仍在运行，请结束后切换账号');
    }
    const vault=await this.vault(),account=vault.accounts.find(item=>item.id===input.accountId);if(!account)throw new Error('AGY 账号不存在，请先导入');if(account.disabled)throw new Error('此账号在来源中已停用，请先完成重新登录');
    const file=input.target==='desktop'?null:input.target==='cli'?this.cliFile:this.acpCredentialFile;
    const priorFile=file&&fs.existsSync(file)?fs.readFileSync(file,'utf8'):null;
    const writesSystem=input.target==='desktop'||input.target==='cli'&&!isolated;
    const priorSystemRead=writesSystem?await this.systemCredential({action:'read'}):null;
    const priorSystem=priorSystemRead?.payload??null;
    const priorSystemTarget=typeof priorSystemRead?.target==='string'?priorSystemRead.target:null;
    const backupId=randomUUID();write(path.join(this.directory,'backups',backupId+'.json'),{at:new Date(this.now()).toISOString(),target:input.target,isolated,ciphertext:await this.encrypt(JSON.stringify({file:priorFile,system:priorSystem,...(priorSystemTarget?{systemTarget:priorSystemTarget}:{})}))});
    try{
      if(file)write(file,credential(account.credential));
      if(writesSystem)await this.systemCredential({action:'write',payload:systemCredentialPayload(account.credential,priorSystemTarget,priorSystem),...(priorSystemTarget?{target:priorSystemTarget}:{})});
      const stored=input.target==='acp'?credential(read(file)):await this.current(input.target);
      if(stored?.token.refresh_token!==account.credential.token.refresh_token)throw new Error('AGY 账号切换未通过读取确认');
      if(desktopApi){
        await desktopApi.agyDesktopRpc(desktopHost,'GetAuthStatus',{});
        const result=await desktopApi.agyDesktopRpc(desktopHost,'GetUserStatus',{});
        const expected=credentialEmail(account.credential,account.email);
        if(!expected||result.userStatus?.email!==expected)throw new Error('AGY 桌面账号未生效');
      }
      if(isolated&&input.target!=='acp'){
        const {configFile}=this.#isolation();write(configFile,{...read(configFile),revision:randomUUID()});
      }
    }catch(error){
      let recovered=true;try{if(file){if(priorFile===null){if(fs.existsSync(file))fs.unlinkSync(file);}else fs.writeFileSync(file,priorFile,{mode:0o600});}if(writesSystem)await this.systemCredential(priorSystem?{action:'write',payload:priorSystem,...(priorSystemTarget?{target:priorSystemTarget}:{})}:{action:'clear',...(priorSystemTarget?{target:priorSystemTarget}:{})});if(desktopApi)await desktopApi.agyDesktopRpc(desktopHost,'GetAuthStatus',{});}catch{recovered=false;}
      this.#invalidateList();
      throw new Error(recovered?'AGY 账号切换失败，已恢复原凭据':`AGY 账号切换失败；自动恢复未完成，请使用本机备份 ${backupId}`);
    }
    this.#invalidateList();
    return {switched:true,target:input.target,backupId,message:`已切换 ${input.target==='desktop'?'Antigravity':input.target==='cli'?'Antigravity Cli':'Antigravity ACP'} 账号`,...await this.list()};
  });}
  recordQuota(row,{accountId=null,source='cli-live'}={}){
    if(row?.stale||!Array.isArray(row?.windows)||!row.windows.length)return null;
    const time=Date.parse(row.updatedAt);if(!Number.isFinite(time))return null;
    const windows=row.windows.flatMap(window=>typeof window.remainingPercent==='number'&&Number.isFinite(window.remainingPercent)&&window.remainingPercent>=0&&window.remainingPercent<=100?[{name:safeText(window.name)||'AGY',poolId:safeText(window.poolId),group:safeText(window.group),description:safeText(window.description),window:safeText(window.window),remainingPercent:window.remainingPercent,resetsAt:Number.isFinite(Date.parse(window.resetsAt))?new Date(window.resetsAt).toISOString():null}]:[]);if(!windows.length)return null;
    const history=read(this.historyFile,{points:[]}),point={at:new Date(time).toISOString(),accountId,source,windows};
    if(history.points.some(prior=>prior.at===point.at&&prior.accountId===accountId&&prior.source===source))return point;
    const previous=history.points.findLast(prior=>prior.accountId===accountId&&prior.source===source);
    if(previous&&time>=Date.parse(previous.at)&&time-Date.parse(previous.at)<60000&&JSON.stringify(previous.windows)===JSON.stringify(windows))return previous;
    history.points.push(point);history.points.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));history.points=history.points.slice(-12000);write(this.historyFile,history);this.#invalidateList();return point;
  }
  async captureQuota(row){let accountId=null;try{accountId=(await this.list()).current.accountId;}catch{}return this.recordQuota(row,{accountId});}
  withQuotaRefresh(loadAccounts,{invalidateCache=()=>{}}={}){return this.serialize(async()=>{
    this.#invalidateList();
    // 系统凭据也可由 Tools 修改；前后比较仅留在内存中，不把凭据放进历史。
    const readOwners=async()=>{
      const profile=this.#isolation();
      const entries=await Promise.allSettled([this.current(),profile.active?this.current('desktop'):null]);
      return {profile,entries};
    };
    const identity=entry=>entry.status==='fulfilled'?entry.value?.token.refresh_token||null:null;
    const before=await readOwners();
    const owner=JSON.stringify([before.profile.active,...before.entries.map(identity)]);
    if(this.#quotaOwner!==owner)await invalidateCache();
    const vault=await this.vault();
    const result=await loadAccounts();
    const after=await readOwners().catch(async error=>{await invalidateCache();this.#quotaOwner=undefined;throw error;});
    const sameProfile=before.profile.active===after.profile.active&&before.profile.revision===after.profile.revision;
    const matches=before.entries.map((entry,i)=>sameProfile&&entry.status==='fulfilled'&&after.entries[i].status==='fulfilled'&&identity(entry)===identity(after.entries[i]));
    if(!sameProfile||before.entries.some((entry,i)=>identity(entry)!==identity(after.entries[i])||entry.status!==after.entries[i].status)){
      await invalidateCache();this.#quotaOwner=undefined;
    }else this.#quotaOwner=owner;
    const accept=(row,index,source)=>{
      if(!row?.windows?.length)return row;
      const entry=before.entries[index];
      if(!matches[index]||!identity(entry))return {...row,windows:[],stale:true,status:'账号无法确认 · 请刷新额度',note:'额度查询前后未能确认同一 AGY 账号，已丢弃本次额度响应。'};
      this.recordQuota(row,{accountId:quotaIdentity(entry.value,vault.accounts),source});
      return row;
    };
    this.#invalidateList();
    return {...result,accounts:result.accounts.map(row=>row.app==='agy'?{...accept(row,0,'cli-live'),...(row.desktop?{desktop:accept(row.desktop,1,'desktop-live')}:{})}:row)};
  });}
  history({accountId,days=7}={}){const count=Math.max(1,Math.min(90,Number(days)||7)),since=this.now()-count*86400000;return {days:count,points:read(this.historyFile,{points:[]}).points.filter(point=>Date.parse(point.at)>=since&&(!accountId||point.accountId===accountId)),note:'历史从成功读取额度或导入本机缓存开始记录；缓存保留原始采集时间。'};}
}
