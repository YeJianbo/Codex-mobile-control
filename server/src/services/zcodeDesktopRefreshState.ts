import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const zcodeDesktopRefreshStateFile=()=>path.join(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),'codexmate','local-console','zcode-desktop-refresh.json');
export function zcodeEntitlementBoundary(now=Date.now()){
  const shifted=new Date(now+8*3600000);
  return Date.UTC(shifted.getUTCFullYear(),shifted.getUTCMonth(),shifted.getUTCDate(),23)-8*3600000-(shifted.getUTCHours()<23?86400000:0);
}
export async function readZcodeDesktopRefreshState(file=zcodeDesktopRefreshStateFile()):Promise<any>{
  try{return JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {};throw error;}
}
export async function saveZcodeDesktopRefreshState(state:unknown,file=zcodeDesktopRefreshStateFile()){
  await fs.mkdir(path.dirname(file),{recursive:true});
  const temporary=file+'.'+process.pid+'.tmp';
  await fs.writeFile(temporary,JSON.stringify(state));await fs.rename(temporary,file);
}
