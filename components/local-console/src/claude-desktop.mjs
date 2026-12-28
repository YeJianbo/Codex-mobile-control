import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {StringDecoder} from 'node:string_decoder';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {upstreamResponseHeaders} from './passthrough.mjs';
import {HarnessProfiles} from './harness-profiles.mjs';

export const DESKTOP_PROFILE_ID='69b046e6-16ce-44f0-b6a8-929637258190';
const PROFILE_ID=DESKTOP_PROFILE_ID;
const ROLES=[['sonnet','claude-sonnet-5','ANTHROPIC_DEFAULT_SONNET_MODEL'],['opus','claude-opus-5','ANTHROPIC_DEFAULT_OPUS_MODEL'],['haiku','claude-haiku-4-5','ANTHROPIC_DEFAULT_HAIKU_MODEL']];
const safeModel=/^(?:anthropic\/)?claude-(sonnet|opus|haiku)-[a-z0-9][a-z0-9-]*$/i;
function isOpencodeHost(targetUrl){try{const h=new URL(targetUrl).hostname.toLowerCase();return h==='opencode.ai'||h.endsWith('.opencode.ai');}catch{return false;}}
function firstUserMessageText(messages){
  const msg=Array.isArray(messages)?messages.find(item=>item?.role==='user'):null;
  if(!msg)return '';
  if(typeof msg.content==='string')return msg.content;
  if(Array.isArray(msg.content))return msg.content.map(part=>typeof part==='string'?part:(typeof part?.text==='string'?part.text:'')).join('\n');
  return '';
}
export function applyOpencodeSessionHeader(headers,reqHeaders,targetUrl,payload){
  if(!isOpencodeHost(targetUrl)||headers.has('x-opencode-session'))return;
  const pick=key=>{const raw=reqHeaders?.[key];const value=Array.isArray(raw)?raw[0]:raw;return String(value||'').trim();};
  const explicit=pick('x-opencode-session')||pick('x-claude-code-session-id');
  if(explicit){headers.set('x-opencode-session',explicit);return;}
  const userId=typeof payload?.metadata?.user_id==='string'?payload.metadata.user_id.trim():'';
  const sessionMatch=/(?:session[_-]?id[=:]|session[_-])([a-z0-9-]{8,})/i.exec(userId);
  if(sessionMatch){headers.set('x-opencode-session','ses_'+sessionMatch[1]);return;}
  const seed=userId||firstUserMessageText(payload?.messages)||pick('x-claude-code-agent-id')||new URL(targetUrl).pathname;
  const digest=crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0,24);
  headers.set('x-opencode-session','ses_lc_'+digest);
}
const json=file=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
const write=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.tmp-'+process.pid;fs.writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600});fs.renameSync(temp,file);};
const tokenFile=dir=>path.join(dir,'claude-desktop-token');
function localToken(dir){const file=tokenFile(dir);if(fs.existsSync(file))return fs.readFileSync(file,'utf8').trim();const token='lcd-'+crypto.randomBytes(32).toString('hex');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(file,token,{flag:'wx',mode:0o600});return token;}
function settings(userHome=os.homedir()){const file=path.join(userHome,'.claude','settings.json'),data=json(file),env=data.env||{};const base=String(env.ANTHROPIC_BASE_URL||'').trim(),credential=String(env.ANTHROPIC_AUTH_TOKEN||'').trim();if(!base.startsWith('https://')||!credential)throw new Error('Claude Code 中转地址或认证缺失');return {base,credential,env};}
function providerFile(dir){return path.join(dir,'claude-desktop-provider.json');}
function desktopSettings({dir,userHome=os.homedir(),dbPath,providerId,resolvedProfile}={}){let selected=providerId;if(!selected&&dir){try{selected=json(providerFile(dir)).providerId;}catch{}}
  if(!selected)return settings(userHome);
  const profile=resolvedProfile||new HarnessProfiles({home:userHome,dbPath,storeDir:dir}).profile('claude-desktop',selected),env=profile.settings.env||{};
  if(profile.category==='official')throw new Error('官方 Claude Desktop 应恢复原生登录模式');
  const base=String(env.ANTHROPIC_BASE_URL||'').trim(),credential=String(env.ANTHROPIC_API_KEY||env.ANTHROPIC_AUTH_TOKEN||'').trim(),direct=profile.source==='Local Console';let url;try{url=new URL(base);}catch{}if(!credential||!url||url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||(direct&&url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname))))throw new Error('Claude Desktop 供应商地址或认证缺失');return {base,credential,env,authScheme:env.ANTHROPIC_API_KEY?'x-api-key':'bearer',model:profile.settings.model,providerId:selected,providerName:profile.name,direct};
}
export function desktopRoutes(env,model){return ROLES.map(([role,name,key])=>{const upstream=String(env[key]||model||name).trim(),supports1m=/\s*\[1m\]$/i.test(upstream);return {role,name,upstream,supports1m,label:upstream.replace(/\s*\[1m\]$/i,'')};});}
export function mapDesktopModel(requested,routes){const raw=String(requested||'').trim().replace(/\s*\[1m\]$/i,'');const exact=routes.find(r=>r.name===raw);if(exact)return exact.label;if(!safeModel.test(raw))throw new Error('不支持的 Claude Desktop 模型');const role=safeModel.exec(raw)[1].toLowerCase();const found=routes.find(r=>r.role===role);if(!found)throw new Error('模型路由未配置');return found.label;}
function labelDesktopEcnuHaiku(models,dir,direct){
  if(direct||!dir||json(path.join(dir,'claude-desktop-ecnu.json')).haiku!==true)return models;
  return models.map(model=>/^(?:anthropic\/)?claude-haiku-/i.test(model.name)?{...model,labelOverride:'ECNU Plus（Haiku）'}:model);
}
function paths(localAppData=process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local')){const regular=path.join(localAppData,'Claude','claude_desktop_config.json'),threep=path.join(localAppData,'Claude-3p','claude_desktop_config.json'),library=path.join(localAppData,'Claude-3p','configLibrary');return {regular,threep,profile:path.join(library,PROFILE_ID+'.json'),meta:path.join(library,'_meta.json')};}
function ownsDesktopProfile(p){const profile=json(p.profile),meta=json(p.meta);return meta.appliedId===PROFILE_ID&&Array.isArray(meta.entries)&&meta.entries.some(e=>e.id===PROFILE_ID&&String(e.name||'').startsWith('Local Console - '))&&profile.inferenceProvider==='gateway';}
function backup(paths,dir){const root=path.join(dir,'claude-desktop-backup');if(fs.existsSync(path.join(root,'manifest.json')))return root;fs.mkdirSync(root,{recursive:true});const manifest={createdAt:new Date().toISOString(),files:{}};for(const [name,file] of Object.entries(paths)){if(fs.existsSync(file)){const bytes=fs.readFileSync(file);fs.writeFileSync(path.join(root,name+'.bin'),bytes);manifest.files[name]=true;}else manifest.files[name]=false;}write(path.join(root,'manifest.json'),manifest);return root;}
export function desktopStatus({localAppData,dir,userHome,dbPath}={}){const p=paths(localAppData),profile=json(p.profile),selected=dir?json(providerFile(dir)).providerId:null,applied=ownsDesktopProfile(p);let routes=[],error=null;if(applied&&selected?.startsWith('local:'))routes=(profile.inferenceModels||[]).map(({name,labelOverride,supports1m})=>({name,label:labelOverride||name,supports1m:!!supports1m}));else try{routes=desktopRoutes(desktopSettings({dir,userHome,dbPath}).env).map(({role,name,label,supports1m})=>({role,name,label,supports1m}));}catch(e){error=e.message;}return {mode:json(p.regular).deploymentMode||'1p',profileApplied:applied,baseUrl:profile.inferenceGatewayBaseUrl||null,providerId:selected||null,routes,backup:dir?fs.existsSync(path.join(dir,'claude-desktop-backup','manifest.json')):false,error};}
export function applyDesktop({localAppData,dir,userHome,dbPath,providerId,resolvedProfile,port=25819,useLocalRelay=false}={}){if(!dir)throw new Error('缺少工作台数据目录');const config=desktopSettings({dir,userHome,dbPath,providerId,resolvedProfile}),routes=desktopRoutes(config.env,config.direct?(config.model||config.env.ANTHROPIC_MODEL):undefined),direct=config.direct&&!useLocalRelay,p=paths(localAppData),token=direct?config.credential:localToken(dir);backup(p,dir);const watched={...p,selection:providerFile(dir)},snapshots=Object.fromEntries(Object.entries(watched).map(([k,file])=>[k,fs.existsSync(file)?fs.readFileSync(file):null]));try{for(const file of [p.regular,p.threep])write(file,{...json(file),deploymentMode:'3p'});const models=config.direct?[...new Map(routes.map(r=>[r.label,{name:r.label,labelOverride:r.label,...(r.supports1m?{supports1m:true}:{})}])).values()]:routes.map(r=>({name:r.name,labelOverride:r.label,...(r.supports1m?{supports1m:true}:{})}));write(p.profile,{inferenceProvider:'gateway',inferenceGatewayAutoModeServerChecks:false,inferenceGatewayBaseUrl:direct?config.base:`http://127.0.0.1:${port}/claude-desktop`,inferenceGatewayAuthScheme:direct?config.authScheme:'bearer',inferenceGatewayApiKey:token,inferenceModels:labelDesktopEcnuHaiku(models,dir,direct)});const meta=json(p.meta),entries=Array.isArray(meta.entries)?meta.entries.filter(e=>e.id!==PROFILE_ID):[];entries.push({id:PROFILE_ID,name:'Local Console - '+(config.providerName||'Claude')});write(p.meta,{...meta,entries,appliedId:PROFILE_ID});if(config.providerId)write(providerFile(dir),{providerId:config.providerId});else fs.rmSync(providerFile(dir),{force:true});return desktopStatus({localAppData,dir,userHome,dbPath});}catch(error){for(const [key,file] of Object.entries(watched)){const old=snapshots[key];try{if(old===null)fs.rmSync(file,{force:true});else fs.writeFileSync(file,old);}catch{}}throw error;}}
export function setDesktopOfficial({localAppData,dir,userHome,dbPath}={}){if(!dir)throw new Error('缺少工作台数据目录');const p=paths(localAppData),files=[p.regular,p.threep],snapshots=files.map(file=>fs.existsSync(file)?fs.readFileSync(file):null);try{for(const file of files)write(file,{...json(file),deploymentMode:'1p'});return desktopStatus({localAppData,dir,userHome,dbPath});}catch(error){for(let i=0;i<files.length;i++){try{if(snapshots[i]===null)fs.rmSync(files[i],{force:true});else fs.writeFileSync(files[i],snapshots[i]);}catch{}}throw error;}}
export function restoreDesktop({localAppData,dir}={}){const p=paths(localAppData),root=path.join(dir||'','claude-desktop-backup'),manifest=json(path.join(root,'manifest.json'));if(!manifest.files)throw new Error('没有可恢复的 Claude Desktop 原配置');if(!ownsDesktopProfile(p))throw new Error('Claude Desktop 当前由其他工具管理，不能用旧备份覆盖');const selected=providerFile(dir),watched={...p,selected},snapshots=Object.fromEntries(Object.entries(watched).map(([key,file])=>[key,fs.existsSync(file)?fs.readFileSync(file):null]));const original=name=>manifest.files[name]?JSON.parse(fs.readFileSync(path.join(root,name+'.bin'),'utf8')):null;
  try{for(const name of ['regular','threep']){const file=p[name],live=json(file),prior=original(name);if(prior&&Object.hasOwn(prior,'deploymentMode'))live.deploymentMode=prior.deploymentMode;else delete live.deploymentMode;if(Object.keys(live).length)write(file,live);else fs.rmSync(file,{force:true});}const meta=json(p.meta),prior=original('meta'),entries=Array.isArray(meta.entries)?meta.entries.filter(entry=>entry.id!==PROFILE_ID):[];meta.entries=entries;if(prior?.appliedId&&entries.some(entry=>entry.id===prior.appliedId))meta.appliedId=prior.appliedId;else delete meta.appliedId;if(Object.keys(meta).length)write(p.meta,meta);else fs.rmSync(p.meta,{force:true});fs.rmSync(p.profile,{force:true});fs.rmSync(selected,{force:true});return {restored:true};}catch(error){for(const [key,file] of Object.entries(watched)){const old=snapshots[key];try{if(old===null)fs.rmSync(file,{force:true});else fs.writeFileSync(file,old);}catch{}}throw error;}
}
// Do not expose message_start until there is actual output. A reset in that
// window can be retried without replaying text or executing a tool twice.
async function relayClaudeStream(upstream,res){
  const reader=upstream.body.getReader(),decoder=new StringDecoder('utf8'),chunks=[];
  let pending='',size=0,committed=false,done=false;
  try{
    while(!committed){
      const part=await reader.read();
      if(part.done){done=true;break;}
      const bytes=Buffer.from(part.value);chunks.push(bytes);size+=bytes.length;pending+=decoder.write(bytes);
      let boundary;
      while((boundary=/\r?\n\r?\n/.exec(pending))){
        const frame=pending.slice(0,boundary.index);pending=pending.slice(boundary.index+boundary[0].length);
        const explicit=/^event:\s*([^\r\n]+)/m.exec(frame)?.[1]?.trim();
        const data=frame.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
        let event;try{event=data?JSON.parse(data):undefined;}catch{}
        const type=explicit||event?.type;
        if(type==='error'&&['overloaded_error','rate_limit_error'].includes(event?.error?.type)){
          throw Object.assign(new Error('Upstream is temporarily unavailable'),{code:'UPSTREAM_RETRYABLE_STREAM_ERROR'});
        }
        const block=event?.content_block;
        const emptyStart=type==='content_block_start'&&block&&
          ((block.type==='text'&&!block.text)||(block.type==='thinking'&&!block.thinking)||
           (block.type==='tool_use'&&(!block.input||Object.keys(block.input).length===0)));
        if(type&&!['message_start','ping'].includes(type)&&!emptyStart){committed=true;break;}
      }
      if(size>256*1024)committed=true;
    }
    if(!committed)throw Object.assign(new Error('Upstream ended before producing content'),{code:'UPSTREAM_EMPTY_STREAM'});
    res.writeHead(upstream.status,upstreamResponseHeaders(upstream.headers));
    for(const chunk of chunks)res.write(chunk);
    if(done){res.end();return;}
    await pipeline(Readable.from((async function*(){while(true){const part=await reader.read();if(part.done)return;yield part.value;}})()),res);
  }finally{if(!done)await reader.cancel().catch(()=>{});reader.releaseLock();}
}

export async function relayDesktop(req,res,{dir,userHome,localAppData,dbPath,fetchImpl=fetch,retryDelay=(ms,signal)=>delay(ms,undefined,{signal}),ecnuCredential}={}){
  const expected=localToken(dir),authorization=String(req.headers.authorization||'');
  if(authorization!==`Bearer ${expected}`){res.writeHead(401,{'content-type':'application/json'});res.end(JSON.stringify({error:{type:'authentication_error',message:'Local gateway authentication failed'}}));return;}
  if(json(paths(localAppData).regular).deploymentMode!=='3p'||!ownsDesktopProfile(paths(localAppData))){res.writeHead(503,{'content-type':'application/json'});res.end(JSON.stringify({error:{type:'service_unavailable',message:'Local Console Claude Desktop route is inactive'}}));return;}
  const resource=new URL(req.url,'http://localhost').pathname.slice('/claude-desktop'.length);
  const selected=dir?json(providerFile(dir)).providerId:null;
  const resolvedProfile=selected?await new HarnessProfiles({home:userHome,dbPath,storeDir:dir}).resolvedProfile('claude-desktop',selected):undefined;
  const config=desktopSettings({dir,userHome,dbPath,providerId:selected,resolvedProfile});
  const routes=desktopRoutes(config.env,config.model||config.env.ANTHROPIC_MODEL);
  if(req.method==='GET'&&resource==='/v1/models'){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({data:routes.map(r=>({type:'model',id:r.name,created_at:'2024-01-01T00:00:00Z'})),has_more:false}));return;}
  if(req.method!=='POST'||!['/v1/messages','/v1/messages/count_tokens'].includes(resource)){res.writeHead(404);res.end();return;}
  // A UTF-8 character can straddle two chunks. Preserve it before parsing
  // so TCP framing cannot alter the model's prompt or its cached prefix.
  const decoder=new StringDecoder('utf8');let bytes=0,body='';
  for await(const chunk of req){
    bytes+=chunk.length;if(bytes>16*1024*1024)throw new Error('Claude Desktop 请求过大');
    body+=decoder.write(chunk);
  }
  body+=decoder.end();
  const payload=JSON.parse(body),requestedModel=payload.model;
  const ecnu=json(path.join(dir,'claude-desktop-ecnu.json'));
  const ecnuHaiku=ecnu.haiku===true&&/^(?:anthropic\/)?claude-haiku-/i.test(String(requestedModel));
  payload.model=ecnuHaiku?'ecnu-plus':mapDesktopModel(payload.model,routes);
  const headers=new Headers({'content-type':'application/json'});
  if(ecnuHaiku){
    if(!ecnuCredential){const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');const module=await import(pathToFileURL(path.join(home,'tools','local-console','gateway','dist','services','piEcnu.js')).href);ecnuCredential=(await module.piEcnuEnvironment()).ECNU_API_KEY;}
    if(!ecnuCredential)throw Error('ECNU 凭据不可用');
    headers.set('authorization','Bearer '+ecnuCredential);
  }else{
    headers.set(config.authScheme==='x-api-key'?'x-api-key':'authorization',config.authScheme==='x-api-key'?config.credential:'Bearer '+config.credential);
  }
  for(const key of ['anthropic-version','anthropic-beta','accept','x-claude-code-session-id','x-claude-code-agent-id','x-opencode-session'])if(req.headers[key])headers.set(key,Array.isArray(req.headers[key])?req.headers[key].join(','):req.headers[key]);
  if(ecnuHaiku&&!headers.has('anthropic-version'))headers.set('anthropic-version','2023-06-01');
  const controller=new AbortController();
  res.on('close',()=>{if(!res.writableEnded)controller.abort();});
  const target=(ecnuHaiku?'https://chat.ecnu.edu.cn/open/api/anthropic':config.base.replace(/\/$/,''))+resource,bodyJson=JSON.stringify(payload),maxAttempts=5;
  applyOpencodeSessionHeader(headers,req.headers,target,payload);
  for(let attempt=1;attempt<=maxAttempts;attempt++){
    let timer;
    try{
      const headerController=new AbortController();
      timer=setTimeout(()=>headerController.abort(Object.assign(new Error('Upstream response timeout'),{code:'UPSTREAM_TIMEOUT'})),120000);
      const upstream=await fetchImpl(target,{method:'POST',headers,body:bodyJson,signal:AbortSignal.any([controller.signal,headerController.signal]),redirect:'error'});
      clearTimeout(timer);timer=undefined;
      if([429,500,502,503,504,529].includes(upstream.status)&&attempt<maxAttempts){
        const retryAfter=Number(upstream.headers.get('retry-after'));
        await upstream.body?.cancel();
        await retryDelay(Number.isFinite(retryAfter)&&retryAfter>0?Math.min(retryAfter*1000,30000):Math.min(500*2**(attempt-1),8000),controller.signal);
        continue;
      }
      if(upstream.ok&&payload.stream===true&&upstream.body&&upstream.headers.get('content-type')?.includes('text/event-stream')){
        await relayClaudeStream(upstream,res);
      }else{
        res.writeHead(upstream.status,upstreamResponseHeaders(upstream.headers));
        if(upstream.body)await pipeline(Readable.fromWeb(upstream.body),res);else res.end();
      }
      return;
    }catch(error){
      if(controller.signal.aborted||res.headersSent||attempt===maxAttempts)throw error;
      await retryDelay(Math.min(500*2**(attempt-1),8000),controller.signal);
    }finally{clearTimeout(timer);}
  }
}
