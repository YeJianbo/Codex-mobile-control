// ZCode's native sessions do not record which wire API an upstream call used.
// Its provider configuration does: every model is bound to a provider whose
// `config.api.type` names the protocol. Reading that mapping lets request
// records label ZCode calls (ECNU is anthropic-messages, for example) instead
// of showing them as unknown.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cache={stamp:'',map:new Map()};

function configFile(){
  return process.env.ZCODE_PROVIDER_CONFIG_FILE||path.join(process.env.ZCODE_DATA_BASE_DIR||os.homedir(),'.zcode','v2','provider_config.json');
}
// Providers added from a builtin template only carry `templateId`; the wire API
// lives in the runtime's template table, so both files feed the lookup.
function builtinFile(){
  if(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE)return process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  // The console is not always launched with ZCode's environment, so fall back
  // to the newest bundled template file on disk.
  const root=path.join(process.env.ZCODE_DATA_BASE_DIR||os.homedir(),'.zcode','v2','runtime','provider');
  let best='',bestTime=0;
  let platforms;
  try{platforms=fs.readdirSync(root,{withFileTypes:true});}catch{return '';}
  for(const platform of platforms){
    if(!platform.isDirectory())continue;
    let versions;
    try{versions=fs.readdirSync(path.join(root,platform.name),{withFileTypes:true});}catch{continue;}
    for(const version of versions){
      if(!version.isDirectory())continue;
      let endpoints;
      try{endpoints=fs.readdirSync(path.join(root,platform.name,version.name),{withFileTypes:true});}catch{continue;}
      for(const endpoint of endpoints){
        if(!endpoint.isDirectory())continue;
        const file=path.join(root,platform.name,version.name,endpoint.name,'zcode-builtin.json');
        try{const stat=fs.statSync(file);if(stat.mtimeMs>bestTime){bestTime=stat.mtimeMs;best=file;}}catch{}
      }
    }
  }
  return best;
}
function readJson(file){
  try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
}
function apiOf(rule){
  const api=typeof rule?.config?.api?.type==='string'?rule.config.api.type:'';
  const base=typeof rule?.config?.api?.baseUrl==='string'?rule.config.api.baseUrl:'';
  return api||base;
}
function build(file){
  const raw=readJson(file);
  if(!raw)return new Map();
  const builtin=readJson(builtinFile())||{};
  const templates=new Map();
  for(const rule of builtin?.config?.providerConfigRules?.templateRules||[]){
    const id=typeof rule?.templateId==='string'?rule.templateId:'';
    const api=apiOf(rule);
    if(id&&api)templates.set(id,api);
  }
  const apiByProvider=new Map();
  for(const rule of [...(builtin?.config?.providerConfigRules?.providerRules||[]),...(raw?.config?.providerConfigRules?.providerRules||[])]){
    const id=typeof rule?.providerId==='string'?rule.providerId:'';
    const template=typeof rule?.templateId==='string'?rule.templateId:'';
    const api=apiOf(rule)||(template?templates.get(template)||'':'');
    if(id&&api)apiByProvider.set(id,api);
  }
  const map=new Map();
  for(const rule of raw?.config?.modelConfigRules?.providerModelRules||[]){
    const model=typeof rule?.modelId==='string'?rule.modelId:'';
    const provider=typeof rule?.providerId==='string'?rule.providerId:'';
    if(!model||!provider)continue;
    const api=apiByProvider.get(provider);
    if(api)map.set(model,api);
  }
  return map;
}
export function zcodeApiType(model){
  if(typeof model!=='string'||!model)return null;
  const file=configFile();
  let stat;
  try{stat=fs.statSync(file);}catch{return null;}
  // The builtin template file can be replaced by a runtime update; include its
  // timestamp so the cache does not pin a stale protocol for a new version.
  let builtinStamp='';
  try{const builtin=fs.statSync(builtinFile());builtinStamp=`${builtin.mtimeMs}:${builtin.size}`;}catch{}
  const stamp=`${file}:${stat.mtimeMs}:${stat.size}:${builtinStamp}`;
  if(cache.stamp!==stamp){cache={stamp,map:build(file)};}
  // Request rows keep the relay's `<providerId>::<model>` prefix; the provider
  // config only knows the bare model id.
  return cache.map.get(model)||cache.map.get(model.split('::').at(-1))||null;
}
