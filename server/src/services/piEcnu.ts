import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {parseEnv} from 'node:util';
import {deepseekDesktopProviderPatch} from './deepseekDesktopConfig.js';

// Resolve the existing DSH credentials in memory; never copy them to Pi's config.
// Pi's models.json references them as `$ECNU_API_KEY` / `$OPENCODE_API_KEY`.
// Providers are resolved independently: one provider's credential or config
// problem must not take the whole harness down, because Pi can still run the
// others (that coupling is what made an ECNU mismatch hide every OpenCode model).
export async function piEcnuEnvironment():Promise<Record<string,string>>{
  const piHome=process.env.PI_CODING_AGENT_DIR||path.join(os.homedir(),'.pi','agent');
  let config:any;
  try{config=JSON.parse(await fs.readFile(path.join(piHome,'models.json'),'utf8'));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {};throw Error('Pi 模型配置无法读取');}
  const providers=config?.providers||{};
  const configured=providers.ecnu;
  const wantsOpencode=providers.opencode?.apiKey==='$OPENCODE_API_KEY';
  if(!configured&&!wantsOpencode)return {};
  // A models.json that does not use our credential reference is simply not ours
  // to supply; Pi may be pointed at a literal key instead.
  const ecnuEnabled=Boolean(configured&&configured.apiKey==='$ECNU_API_KEY');
  if(!ecnuEnabled&&!wantsOpencode)return {};
  // Pi speaks openai-completions to /open/api/v1 while DSH speaks
  // anthropic-messages to /open/api/anthropic: the two endpoints differ by
  // protocol, so comparing base URLs rejected a correct configuration. What must
  // agree is the credential source.
  const ecnu=(deepseekDesktopProviderPatch() as any[]).flatMap(p=>Object.entries(p.config?.providers||{})).find(([name])=>name==='ecnu')?.[1] as any;
  const ecnuReady=ecnuEnabled&&Boolean(ecnu)&&ecnu.apiKeyEnv==='ECNU_API_KEY';
  if(ecnuEnabled&&!ecnuReady){
    const patch=(deepseekDesktopProviderPatch() as any[]).map(p=>Object.keys(p.config?.providers||{})).flat();
    throw Error(`Pi 的 ECNU 配置与 DeepSeek 供应商不一致，请重新配置（供应商：${patch.join(',')||'无'}；ecnu.apiKeyEnv：${ecnu?.apiKeyEnv??'缺失'}；DSH_HOME：${process.env.DSH_HOME||'(未设置)'}；home：${os.homedir()}）`);
  }
  const wrapper=process.env.CODEX_MOBILE_CONTROL_DEEPSEEK_BIN||path.join(os.homedir(),'.codex','tools','harnesses','dsh.cmd');
  let source='';try{source=await fs.readFile(wrapper,'utf8');}catch{throw Error('未找到 DeepSeek 凭据组件');}
  const entry=source.match(/"([^"\r\n]+[\\/]lib[\\/]bin\.js)"/i)?.[1];
  if(!entry)throw Error('无法定位 DeepSeek 凭据组件');
  const require=createRequire(path.join(path.dirname(path.dirname(entry)),'package.json'));
  const load=(name:string)=>import(pathToFileURL(require.resolve(name)).href);
  const [{Context},{LocalCredentialProvider},{createLaunchEnvironmentSnapshot}]=await Promise.all([load('@deepseek-ai/cordis'),load('@deepseek-ai/dsh-credentials-local'),load('@deepseek-ai/dsh-launch-environment')]);
  const home=process.env.DSH_HOME||path.join(os.homedir(),'.dsh');
  let userEnv:NodeJS.Dict<string>={};try{userEnv=parseEnv(await fs.readFile(path.join(home,'.env'),'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw Error('无法读取 DeepSeek 环境配置');}
  const context=new Context();
  try{
    context.provide('launchEnvironment',createLaunchEnvironmentSnapshot([{source:'process',values:process.env},{source:'user-env',values:userEnv}]));
    await context.plugin(LocalCredentialProvider,{dshHome:home,watch:false}).await();
    const env:Record<string,string>={};
    if(ecnuReady){
      const value=(await context.credentials.resolve('ECNU_API_KEY'))?.value;
      if(typeof value!=='string'||!value.trim())throw Error('ECNU 凭据不可用，请在 DeepSeek 账号设置中检查');
      env.ECNU_API_KEY=value;
    }
    // OpenCode shares the same credential store DSH uses for its opencode1
    // provider, so both harnesses talk to the endpoint with the same key.
    if(wantsOpencode){
      const value=(await context.credentials.resolve('OPENCODE1_API_KEY'))?.value;
      if(typeof value!=='string'||!value.trim())throw Error('OpenCode 凭据不可用，请在 DeepSeek 账号设置中检查');
      env.OPENCODE_API_KEY=value;
    }
    return env;
  }finally{await context.fiber.dispose();}
}
