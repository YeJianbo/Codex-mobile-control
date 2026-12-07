import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const worker=fileURLToPath(new URL('./claude-relay-worker.mjs',import.meta.url));
let starting;
async function status(){try{const response=await fetch('http://127.0.0.1:25820/health',{signal:AbortSignal.timeout(1000)});return response.ok&&(await response.json()).service==='claude-desktop-relay';}catch{return false;}}
export async function ensureDesktopRelay(home){
  if(starting)return starting;
  starting=(async()=>{
    if(await status())return;
    const child=spawn(process.execPath,[worker],{cwd:path.dirname(worker),env:{...process.env,CODEX_HOME:home},windowsHide:true,detached:true,stdio:'ignore'});child.on('error',()=>{});child.unref();
    for(let i=0;i<30;i++){await new Promise(resolve=>setTimeout(resolve,100));if(await status())return;}
    throw Error('Claude Desktop 中转无法启动，请检查本地端口 25820');
  })();
  try{return await starting;}finally{starting=null;}
}
