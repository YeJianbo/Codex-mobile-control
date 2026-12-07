import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function settingsFile(home){return path.join(home,'.claude','settings.json');}
function readSettings(home){
  try {const value=JSON.parse(fs.readFileSync(settingsFile(home),'utf8'));if(!object(value))throw Error('Claude 设置格式无效');return value;}
  catch(error){if(error.code==='ENOENT')return {};throw error;}
}
export function readClaudeContext({home=os.homedir()}={}){
  const settings=readSettings(home);
  const models=object(settings.modelSettings)?Object.fromEntries(Object.entries(settings.modelSettings).filter(([,v])=>object(v)&&Object.hasOwn(v,'autoCompactWindow')).map(([id,v])=>[id,v.autoCompactWindow])):{};
  return {models,global:settings.autoCompactWindow??null,envOverride:settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW??null};
}
export function saveClaudeContext({model,window}, {home=os.homedir()}={}){
  if(typeof model!=='string'||!model.trim()||model.length>256||/[\u0000-\u001f]/.test(model)||['__proto__','constructor','prototype'].includes(model))throw Error('模型名称无效');
  if(window!==null&&(!Number.isInteger(window)||window<100000||window>1000000))throw Error('压缩阈值需在 100000 至 1000000 之间');
  const settings=readSettings(home);
  if(settings.modelSettings!==undefined&&!object(settings.modelSettings))throw Error('Claude 模型设置格式无效');
  const models=settings.modelSettings??{};
  if(models[model]!==undefined&&!object(models[model]))throw Error('该模型设置格式无效');
  const entry={...(models[model]||{})};
  if(window===null)delete entry.autoCompactWindow;else entry.autoCompactWindow=window;
  if(Object.keys(entry).length)models[model]=entry;else delete models[model];
  if(Object.keys(models).length)settings.modelSettings=models;else delete settings.modelSettings;
  const file=settingsFile(home);fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=file+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(temp,JSON.stringify(settings,null,2)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(temp,file);}
  finally{try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
  return readClaudeContext({home});
}
