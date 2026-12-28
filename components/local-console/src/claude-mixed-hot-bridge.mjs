import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DESKTOP_PROFILE_ID} from './claude-desktop.mjs';
import {MIXED_MODELS,MIXED_PORT,readDesktopMixedRoute} from './claude-desktop-mixed-route.mjs';

const file=(dir,name)=>path.join(dir,name);
const read=(name,fallback={})=>{try{return JSON.parse(fs.readFileSync(name,'utf8'));}catch(error){if(error.code==='ENOENT')return fallback;throw error;}};
function write(name,value){const tmp=name+'.'+randomUUID()+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(tmp,name);}finally{try{fs.unlinkSync(tmp);}catch(error){if(error.code!=='ENOENT')throw error;}}}
function desktopLibraryPaths(localAppData=process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local')){const library=path.join(localAppData,'Claude-3p','configLibrary');return {profile:file(library,DESKTOP_PROFILE_ID+'.json'),meta:file(library,'_meta.json')};}
export function hotBridgeInfo(dir){return read(file(dir,'claude-desktop-hot-bridge.json'));}
export function isHotBridgeActive(dir){const marker=hotBridgeInfo(dir),selected=read(file(dir,'claude-desktop-provider.json')),legacy=read(file(dir,'claude-desktop-ecnu.json'));return !!marker.bridgeId&&selected.providerId===marker.bridgeId&&legacy.haiku!==true;}
/**
 * 热切换单供应商时同步更新 Claude Desktop 配置文件中的显示标签与 _meta 名称，
 * 保持模型槽位 name 与 25820 中转地址不变，既不中断现有会话，又避免桌面端继续显示旧供应商的模型名。
 */
export function syncHotProviderLabels({providerName,routes,localAppData}={}){
  const p=desktopLibraryPaths(localAppData),profile=read(p.profile,null);
  if(!profile||!Array.isArray(profile.inferenceModels))return false;
  const byRole=new Map((Array.isArray(routes)?routes:[]).map(route=>[route.role,route]));
  if(byRole.size){
    profile.inferenceModels=profile.inferenceModels.map(model=>{
      const role=/^(?:anthropic\/)?claude-(opus|sonnet|haiku)-/i.exec(model.name||'')?.[1]?.toLowerCase();
      const target=role?byRole.get(role):null;
      if(!target)return model;
      const next={...model,labelOverride:target.label};
      if(target.supports1m)next.supports1m=true;else delete next.supports1m;
      return next;
    });
    write(p.profile,profile);
  }
  if(providerName){
    const meta=read(p.meta,null);
    if(meta&&Array.isArray(meta.entries)){
      meta.entries=meta.entries.map(entry=>entry.id===DESKTOP_PROFILE_ID?{...entry,name:'Local Console - '+providerName}:entry);
      write(p.meta,meta);
    }
  }
  return true;
}
export async function activateHotBridge({dir,profiles,ensureRelay,port=MIXED_PORT}){
  if(!readDesktopMixedRoute(dir).configured)throw Error('请先保存混合供应商配置');
  await ensureRelay();
  const markerFile=file(dir,'claude-desktop-hot-bridge.json'),providerFile=file(dir,'claude-desktop-provider.json'),legacyFile=file(dir,'claude-desktop-ecnu.json');
  const beforeProvider=read(providerFile),beforeLegacy=read(legacyFile),marker=read(markerFile);
  const localToken=fs.readFileSync(file(dir,'claude-desktop-token'),'utf8').trim();if(!localToken)throw Error('Claude 本地中转认证不可用');
  const existing=marker.bridgeId&&profiles.local().some(row=>row.id===marker.bridgeId)?marker.bridgeId:undefined;
  const bridge=await profiles.save({app:'claude',id:existing,name:'Claude Desktop 内部混合中转',category:'custom',authType:'authToken',apiKey:localToken,settings:{model:MIXED_MODELS.opus,env:{ANTHROPIC_BASE_URL:`http://127.0.0.1:${port}/claude-desktop`,ANTHROPIC_DEFAULT_OPUS_MODEL:MIXED_MODELS.opus,ANTHROPIC_DEFAULT_SONNET_MODEL:MIXED_MODELS.sonnet,ANTHROPIC_DEFAULT_HAIKU_MODEL:MIXED_MODELS.haiku}}});
  const previous=beforeProvider.providerId===bridge.id?marker.previousProviderId:beforeProvider.providerId;
  write(markerFile,{bridgeId:bridge.id,previousProviderId:previous||null,previousHaiku:beforeProvider.providerId===bridge.id?marker.previousHaiku:beforeLegacy.haiku===true});
  try{write(providerFile,{...beforeProvider,providerId:bridge.id});write(legacyFile,{...beforeLegacy,haiku:false});}
  catch(error){try{write(providerFile,beforeProvider);write(legacyFile,beforeLegacy);}catch{}throw error;}
  return {bridgeId:bridge.id};
}
export function switchHotProvider(dir,providerId,{providerName,routes,localAppData}={}){
  const providerFile=file(dir,'claude-desktop-provider.json'),legacyFile=file(dir,'claude-desktop-ecnu.json'),beforeProvider=read(providerFile),beforeLegacy=read(legacyFile);
  try{
    write(providerFile,{...beforeProvider,providerId});
    write(legacyFile,{...beforeLegacy,haiku:false});
    if(providerName||routes)syncHotProviderLabels({providerName,routes,localAppData});
  }catch(error){try{write(providerFile,beforeProvider);write(legacyFile,beforeLegacy);}catch{}throw error;}
}
