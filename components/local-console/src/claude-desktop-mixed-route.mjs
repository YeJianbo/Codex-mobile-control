import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export const MIXED_ID='local:claude-desktop-mixed';
export const MIXED_PORT=25821;
export const MIXED_ROLES=['opus','sonnet','haiku'];
export const MIXED_MODELS={opus:'claude-opus-5',sonnet:'claude-sonnet-5',haiku:'claude-haiku-4-5'};
const file=dir=>path.join(dir,'claude-desktop-mixed.json');
function read(filePath,fallback){try{return JSON.parse(fs.readFileSync(filePath,'utf8'));}catch(error){if(error.code==='ENOENT')return fallback;throw error;}}
const text=(value,name)=>{if(typeof value!=='string'||!value.trim()||value.length>256||/[\r\n\0]/.test(value))throw Error(name+'不能为空');return value.trim();};
export function legacyEcnuHaiku(dir){return read(path.join(dir,'claude-desktop-ecnu.json'),{}).haiku===true;}
export function readDesktopMixedRoute(dir){
  const config=read(file(dir),null);
  if(config===null)return {configured:false,routes:{}};
  if(!config||typeof config!=='object'||!config.routes||typeof config.routes!=='object')throw Error('混合供应商配置格式无效');
  return {configured:true,routes:config.routes};
}
export function saveDesktopMixedRoute(dir,input,profiles){
  const routes={};
  for(const role of MIXED_ROLES){
    const row=input?.routes?.[role];
    if(!row||!['claude','claude-desktop','ecnu'].includes(row.app))throw Error(role+' 请选择供应商');
    const id=text(row.id,'供应商'),model=text(row.model,'实际模型 ID'),label=text(row.label,'显示名称');
    if(row.app==='ecnu'){if(id!=='ecnu')throw Error('ECNU 供应商无效');}
    else {const profile=profiles.profile(row.app,id);if(profile.category==='official')throw Error('混合供应商需要支持 Anthropic API 的配置');}
    routes[role]={app:row.app,id,model,label};
  }
  const temporary=file(dir)+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(temporary,JSON.stringify({version:1,routes},null,2)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(temporary,file(dir));}
  finally{try{fs.unlinkSync(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}}
  return {configured:true,routes};
}
