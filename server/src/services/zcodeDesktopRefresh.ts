import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {execa} from 'execa';
import {createServer} from 'node:net';
import os from 'node:os';
import {findAgentExecutable} from './agentExecutable.js';
import {readZcodeAccount,resetZcodeAccountCache,zcodeEnvironment,zcodeSourceHeaders,zcodeHome} from './zcodeAccount.js';
import {withZcodeRuntime,zcodeRuntimeWorkspaces} from './zcodeRuntime.js';
import {appHome} from './paths.js';

/** Load the refresh worker anew on each attempt, including in a running supervisor. */
export async function refreshZcodeDesktop(options:{force?:boolean}={}){
  // Serialize manual and scheduled refreshes across processes.
  const lease=createServer(socket=>socket.destroy());
  await new Promise<void>((resolve,reject)=>{
    lease.once('error',()=>reject(Error('另一个进程正在刷新 ZCode 账号，请稍后重试')));
    if(process.platform==='win32')lease.listen('\\\\.\\pipe\\codexmate-zcode-refresh-'+encodeURIComponent(os.userInfo().username),resolve);
    else lease.listen(33861,'127.0.0.1',resolve);
  });
  try{return await requestRefresh(options);}finally{await new Promise<void>(resolve=>lease.close(()=>resolve()));}
}

async function requestRefresh(options:{force?:boolean}){
  const child=await execa(process.execPath,[fileURLToPath(new URL('./zcodeDesktopRefreshWorker.js',import.meta.url))],{
    input:JSON.stringify(options),
    env:{ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,reject:false,timeout:120000,maxBuffer:1024*1024,
  });
  let value:any;try{value=JSON.parse(child.stdout);}catch{throw Error('ZCode 账号刷新未返回有效结果');}
  if(!value.ok)throw Object.assign(Error(value.error||'ZCode 账号刷新失败'),{code:value.code});
  return value.result;
}

/** Read official entitlements and verify the actual catalog on existing local runtimes. */
export async function refreshZcodeLocalAccount(){
  const configPath=process.env.CODEX_MOBILE_CONTROL_ZCODE_BRIDGE_CONFIG||path.join(appHome(),'zcode-bridge','config.json');
  let config:any;
  try{config=JSON.parse(await fs.readFile(configPath,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  let file=config?.env?.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  if(!file){
    const executable=await findAgentExecutable('zcode');
    let cli=executable.args?.[0]||executable.command;
    if(/\.(cmd|bat)$/i.test(cli)){
      const body=await fs.readFile(cli,'utf8');
      cli=[...body.matchAll(/"([^"\r\n]+\.(?:cjs|js))"/gi)].map(match=>match[1]).find(value=>/zcode/i.test(value))||cli;
    }
    file=(await zcodeEnvironment(cli)).ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  }
  resetZcodeAccountCache();
  const providerId='account:bigmodel-start-plan',modelId='GLM-5.3-Flash';
  const workspaces=await zcodeRuntimeWorkspaces();
  if(!workspaces.length)throw Error('ZCode 账号权益已刷新，等待本地运行时连接后确认模型目录');
  // Already-running older bridges do not advertise their path. Resolve the
  // desktop's official endpoint/version cache, never the bundled template.
  let desktopFile:string|undefined;
  if(workspaces.some(row=>!row.providerConfigFile)){
    const headers=await zcodeSourceHeaders(file),version=headers['X-ZCode-App-Version'];
    if(!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version))throw Error('无法确认 ZCode 实际版本，未刷新活动模型配置');
    const env={...process.env,...config?.env};
    const origin=new URL(env.ZCODE_BASE_URL||env.ZCODE_ENDPOINT_ORIGIN||(env.ZCODE_ENV==='test'?env.ZCODE_TEST_BASE_URL:env.ZCODE_PRODUCTION_BASE_URL)||'https://zcode.z.ai').origin;
    const platform=({win32:'windows',darwin:'macos',linux:'linux'} as Record<string,string>)[process.platform]||process.platform;
    const arch=process.arch==='x64'?'x86_64':process.arch;
    desktopFile=path.join(zcodeHome(),'v2','runtime','provider',platform+'-'+arch,version,'endpoint-'+createHash('sha256').update(origin).digest('hex').slice(0,32),'zcode-builtin.json');
    await fs.access(desktopFile);
  }
  const accounts=new Map<string,Awaited<ReturnType<typeof readZcodeAccount>>>();
  const runtimes=[];
  const failures:string[]=[];
  for(const {cwd,providerConfigFile} of workspaces){
    try{
    const runtimeFile=providerConfigFile||desktopFile!;
    let account=accounts.get(runtimeFile);
    if(!account){account=await readZcodeAccount(runtimeFile);accounts.set(runtimeFile,account);}
    if(account.snapshot.states[providerId]?.entitled!==true||!account.snapshot.providers[providerId]?.builtinModelIds?.includes(modelId))throw Error(account.reason||'官方账号接口尚未确认 Start Plan GLM-5.3-Flash 可用');
    const result=await withZcodeRuntime(cwd,async request=>{
      const updated=await request('provider/updateAccountConfig',account.snapshot);
      if(updated?.receivedRevision!==account.snapshot.revision||!['received','unchanged'].includes(updated?.status))throw Error('ZCode 本地运行时未确认账号配置版本');
      // Deferred sessions have no saved conversation and never send a model request.
      const sessionId='sess_gateway_refresh_'+randomUUID();let created=false;
      try{
        const snapshot=await request('session/create',{sessionId,workspace:{workspacePath:cwd,workspaceKey:cwd},persistence:'deferred',titleGenerationEnabled:false});
        created=true;
        const model=snapshot.settings?.model?.available?.find((row:any)=>row.ref?.providerId===providerId&&row.ref?.modelId===modelId&&!row.disabledReason);
        if(!model)throw Error('ZCode 本地运行时目录尚未确认 Start Plan GLM-5.3-Flash 可选');
        return {cwd,providerConfigFile:runtimeFile,builtinRevision:account.snapshot.basedOnZCodeBuiltinRevision,revision:updated.receivedRevision,startPlanSelectable:true};
      }finally{
        const closed=await request('session/close',{sessionId,expectedPersistence:'deferred'}).catch(error=>{if(created)throw error;});
        if(created&&closed?.closed!==true)throw Error('ZCode 尚未确认释放目录检查会话');
      }
    },undefined,async(method,params)=>{
      if(method==='session/requestRuntimePreferences')return {nativeSearchEnhancementsEnabled:true,askUserQuestionAutoResolutionEnabled:false};
      if(method==='subagents/readRuntimeConfig')return {kind:'built-in-fallback'};
      if(method==='interaction/requestProviderRuntimeHeaders')return account.auth(params);
      throw Error('账号刷新不支持此交互：'+method);
    });
    if(!result)throw Error('ZCode 本地运行时已断开，账号刷新等待重试');
    runtimes.push(result);
    }catch(error){failures.push(cwd+': '+(error as Error).message);}
  }
  if(failures.length)throw Error(failures.join('\n'));
  return {refreshedAt:new Date().toISOString(),source:'official-account-api',target:'local-runtime',runtimeConfigVerified:true,nativeSchedulerVerified:false,revision:runtimes[0].revision,startPlanSelectable:true,providerId,modelId,runtimes};
}
