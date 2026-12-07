import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {MIXED_PORT} from './claude-desktop-mixed-route.mjs';

const worker=fileURLToPath(new URL('./claude-mixed-relay-worker.mjs',import.meta.url));
let starting;
async function status(){try{const response=await fetch(`http://127.0.0.1:${MIXED_PORT}/health`,{signal:AbortSignal.timeout(1000)});return response.ok&&(await response.json()).service==='claude-desktop-mixed-relay';}catch{return false;}}
export async function ensureMixedRelay(home){
  if(starting)return starting;
  starting=(async()=>{
    if(await status())return;
    const child=spawn(process.execPath,[worker],{cwd:path.dirname(worker),env:{...process.env,CODEX_HOME:home},windowsHide:true,detached:true,stdio:'ignore'});child.on('error',()=>{});child.unref();
    for(let i=0;i<30;i++){await new Promise(resolve=>setTimeout(resolve,100));if(await status())return;}
    throw Error('混合供应商中转无法启动，请检查本地端口 25821');
  })();
  try{return await starting;}finally{starting=null;}
}
