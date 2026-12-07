import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {MIXED_MODELS,MIXED_PORT,readDesktopMixedRoute} from './claude-desktop-mixed-route.mjs';

const file=(dir,name)=>path.join(dir,name);
const read=(name,fallback={})=>{try{return JSON.parse(fs.readFileSync(name,'utf8'));}catch(error){if(error.code==='ENOENT')return fallback;throw error;}};
function write(name,value){const tmp=name+'.'+randomUUID()+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(tmp,name);}finally{try{fs.unlinkSync(tmp);}catch(error){if(error.code!=='ENOENT')throw error;}}}
export function hotBridgeInfo(dir){return read(file(dir,'claude-desktop-hot-bridge.json'));}
export function isHotBridgeActive(dir){const marker=hotBridgeInfo(dir),selected=read(file(dir,'claude-desktop-provider.json')),legacy=read(file(dir,'claude-desktop-ecnu.json'));return !!marker.bridgeId&&selected.providerId===marker.bridgeId&&legacy.haiku!==true;}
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
export function switchHotProvider(dir,providerId){
  const providerFile=file(dir,'claude-desktop-provider.json'),legacyFile=file(dir,'claude-desktop-ecnu.json'),beforeProvider=read(providerFile),beforeLegacy=read(legacyFile);
  try{write(providerFile,{...beforeProvider,providerId});write(legacyFile,{...beforeLegacy,haiku:false});}
  catch(error){try{write(providerFile,beforeProvider);write(legacyFile,beforeLegacy);}catch{}throw error;}
}
