// One-shot worker for ZCode native reads. The console server and the supervisor
// must never load zcodeAccount themselves: that module decrypts credentials
// with a key held in the OS credential store and reads ZCode's own data
// directory, and every handle it opens must be gone when the task ends. This
// worker resolves the active provider config, performs one read and exits.
import fs from 'node:fs/promises';
import path from 'node:path';
import {findAgentExecutable} from './agentExecutable.js';
import {readZcodeClaimIdentity,readZcodeQuotas,readZcodeAccountSummary,zcodeSourceHeaders,zcodeEnvironment} from './zcodeAccount.js';

/** Resolve the desktop's active provider config the same way the gateway does. */
async function resolveConfigFile(){
  const executable=await findAgentExecutable('zcode');
  let cli=executable.args?.[0]||executable.command;
  if(/\.(cmd|bat)$/i.test(cli)){
    const body=await fs.readFile(cli,'utf8');
    cli=[...body.matchAll(/"([^"\r\n]+\.(?:cjs|js))"/gi)].map(match=>match[1]).find(file=>/zcode/i.test(file))||cli;
  }
  return (await zcodeEnvironment(cli)).ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
}

let input='';for await(const chunk of process.stdin)input+=chunk;
try{
  const request=JSON.parse(input||'{}') as {task?:string;configFile?:string;force?:boolean};
  let result:unknown;
  if(request.task==='quotas'){
    // The caller may supply the config it already resolved; otherwise resolve
    // it here so the console never imports this module's siblings itself.
    result=await readZcodeQuotas(request.configFile||await resolveConfigFile());
  }else if(request.task==='claim-identity'){
    result=await readZcodeClaimIdentity();
  }else if(request.task==='account'){
    result=await readZcodeAccountSummary(request.configFile||await resolveConfigFile());
  }else if(request.task==='source-headers'){
    result=await zcodeSourceHeaders(request.configFile||await resolveConfigFile());
  }else throw Error('未知的 ZCode 任务');
  process.stdout.write(JSON.stringify({ok:true,result}));
}catch(error){
  const value=error as Error&{code?:string};
  process.stdout.write(JSON.stringify({ok:false,error:value.message,code:value.code}));
  process.exitCode=1;
}
