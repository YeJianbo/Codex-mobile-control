// One-shot bridge to the gateway's ZCode native work.
//
// The console server and the supervisor used to import zcodeAccount.js in their
// own long-lived processes. That module decrypts ZCode credentials with a key
// held in the OS credential store and reads ZCode's own data directory, so the
// console/supervisor lifetime pinned the credential helper and its file handles.
// Running the work in a short child gives it a process boundary: when the child
// exits, nothing it opened survives — which is what lets ZCode upgrades and
// uninstalls clean their install directory.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';

const here=path.dirname(fileURLToPath(import.meta.url));
let servicesDirPromise=null;

/** Compiled gateway services directory: nested install first, source checkout second. */
export function zcodeServicesDir(){
  servicesDirPromise??=(async()=>{
    const root=path.resolve(here,'..');
    for(const candidate of [path.join(root,'gateway','dist','services'),path.resolve(root,'..','..','server','dist','services')]){
      if(await fs.stat(path.join(candidate,'zcodeNativeWorker.js')).then(()=>true,()=>false))return candidate;
    }
    throw Error('未找到网关编译产物，请先构建网关');
  })();
  return servicesDirPromise;
}

/**
 * Run one gateway worker script and return its parsed `result`.
 * @param {string} script file name inside the services directory
 * @param {unknown} payload JSON-serializable request
 * @param {{servicesDir?:string,timeoutMs?:number,env?:Record<string,string>}} [options]
 */
export async function runGatewayWorker(script,payload,{servicesDir,timeoutMs=60000,env}={}){
  const dir=servicesDir||await zcodeServicesDir();
  const child=spawn(process.execPath,[path.join(dir,script)],{windowsHide:true,stdio:['pipe','pipe','pipe'],
    env:{...process.env,...env,ELECTRON_RUN_AS_NODE:'1'}});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8');child.stdout.on('data',data=>{stdout+=data;if(stdout.length>4*1024*1024)child.kill();});
  child.stderr.setEncoding('utf8');child.stderr.on('data',data=>{stderr+=data;if(stderr.length>65536)child.kill();});
  const timer=setTimeout(()=>child.kill(),timeoutMs);
  child.stdin.on('error',()=>{});
  child.stdin.end(JSON.stringify(payload));
  await new Promise(resolve=>{child.on('error',()=>resolve());child.on('close',()=>resolve());});
  clearTimeout(timer);
  let value;
  try{value=JSON.parse(stdout);}catch{throw Error(stderr.trim()||'ZCode 本机任务未返回有效结果');}
  if(!value.ok)throw Object.assign(Error(value.error||'ZCode 本机任务失败'),{code:value.code});
  return value.result;
}

/** ZCode native task (quotas, claim identity, account summary, source headers). */
export function runZcodeNativeTask(request,servicesDir){
  return runGatewayWorker('zcodeNativeWorker.js',request,{servicesDir});
}
