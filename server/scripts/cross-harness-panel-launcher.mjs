import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const panelVersion='0.3.2';
const home=()=>process.env.CODEX_MOBILE_CONTROL_HOME||path.join(os.homedir(),'.codex-mobile-control');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const alive=pid=>{if(!Number.isInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch{return false;}};
export async function panelRequest(info,route,body){
  if(!Number.isInteger(info.port)||info.port<1||info.port>65535||typeof info.token!=='string')throw Error('子代理面板地址无效');
  return new Promise((resolve,reject)=>{
    const payload=body===undefined?undefined:JSON.stringify(body);
    const req=http.request({hostname:'127.0.0.1',port:info.port,path:route,method:payload?'POST':'GET',headers:{authorization:'Bearer '+info.token,...(payload?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{})}},res=>{
      let text='';res.on('data',chunk=>{text+=chunk;if(text.length>16384)req.destroy(Error('面板响应过大'));});
      res.on('end',()=>{try{const value=JSON.parse(text);if(res.statusCode!==200)throw Error(value.error||'无法打开子代理面板');resolve(value);}catch(error){reject(error);}});
    });req.setTimeout(5000,()=>req.destroy(Error('子代理面板连接超时')));req.on('error',reject);if(payload)req.write(payload);req.end();
  });
}
async function existing(file){
  try{const info=JSON.parse(await fs.readFile(file,'utf8'));if(info.version!==panelVersion||!alive(info.pid))return null;await panelRequest(info,'/health');return info;}catch{return null;}
}
let starting;
async function start(){
  const directory=home(),file=path.join(directory,'subagent-panel-host.json'),lock=file+'.lock';
  await fs.mkdir(directory,{recursive:true});
  const current=await existing(file);if(current)return current;
  let claim;
  try{claim=await fs.open(lock,'wx',0o600);await claim.writeFile(String(process.pid));}
  catch(error){
    if(error.code!=='EEXIST')throw error;
    for(let count=0;count<40;count++){await sleep(200);const info=await existing(file);if(info)return info;}
    const owner=Number(await fs.readFile(lock,'utf8').catch(()=>''));
    if(!alive(owner)){await fs.unlink(lock).catch(()=>{});return start();}
    throw Error('子代理面板仍在启动，请重试');
  }
  try{
    let childError;
    const entry=fileURLToPath(new URL('./panel.mjs',import.meta.url));
    // Source execution and the installed self-contained bundle use distinct names.
    const source=fileURLToPath(new URL('./cross-harness-panel-host.mjs',import.meta.url));
    const script=await fs.access(entry).then(()=>entry,()=>source);
    const child=spawn(process.execPath,[script,'--serve'],{detached:true,windowsHide:true,stdio:'ignore',env:process.env});
    child.on('error',error=>{childError=error;});child.unref();
    for(let count=0;count<50;count++){if(childError)throw childError;await sleep(200);const info=await existing(file);if(info)return info;}
    throw Error('子代理面板启动超时，请检查插件安装');
  }finally{await claim.close();await fs.unlink(lock).catch(()=>{});}
}
export async function openSubagentPanel(parentId,taskId){
  starting??=start().finally(()=>{starting=undefined;});
  return panelRequest(await starting,'/views',{parentId,taskId});
}
