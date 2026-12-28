import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {StringDecoder} from 'node:string_decoder';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {HarnessProfiles} from './harness-profiles.mjs';
import {desktopStatus,DESKTOP_PROFILE_ID,applyOpencodeSessionHeader} from './claude-desktop.mjs';
import {upstreamResponseHeaders} from './passthrough.mjs';
import {MIXED_ID,MIXED_PORT,MIXED_ROLES,MIXED_MODELS,readDesktopMixedRoute} from './claude-desktop-mixed-route.mjs';
import {isHotBridgeActive} from './claude-mixed-hot-bridge.mjs';

const json=file=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
const write=(file,value)=>{fs.mkdirSync(path.dirname(file),{recursive:true});const temp=file+'.'+crypto.randomUUID()+'.tmp';try{fs.writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});fs.renameSync(temp,file);}finally{try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}};
function paths(localAppData=process.env.LOCALAPPDATA||path.join(os.homedir(),'AppData','Local')){const library=path.join(localAppData,'Claude-3p','configLibrary');return {regular:path.join(localAppData,'Claude','claude_desktop_config.json'),threep:path.join(localAppData,'Claude-3p','claude_desktop_config.json'),profile:path.join(library,DESKTOP_PROFILE_ID+'.json'),meta:path.join(library,'_meta.json')};}
function token(dir){const file=path.join(dir,'claude-desktop-token');if(fs.existsSync(file))return fs.readFileSync(file,'utf8').trim();const value='lcd-'+crypto.randomBytes(32).toString('hex');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(file,value,{flag:'wx',mode:0o600});return value;}
function owns(p){const profile=json(p.profile),meta=json(p.meta);return meta.appliedId===DESKTOP_PROFILE_ID&&Array.isArray(meta.entries)&&meta.entries.some(e=>e.id===DESKTOP_PROFILE_ID&&String(e.name||'').startsWith('Local Console - '))&&profile.inferenceProvider==='gateway';}
function backup(p,dir){const root=path.join(dir,'claude-desktop-backup');if(fs.existsSync(path.join(root,'manifest.json')))return;fs.mkdirSync(root,{recursive:true});const manifest={createdAt:new Date().toISOString(),files:{}};for(const [name,file] of Object.entries(p)){if(fs.existsSync(file)){fs.copyFileSync(file,path.join(root,name+'.bin'));manifest.files[name]=true;}else manifest.files[name]=false;}write(path.join(root,'manifest.json'),manifest);}
export function desktopRelayPort({localAppData}={}){const p=paths(localAppData),profile=json(p.profile);let u;try{u=new URL(profile.inferenceGatewayBaseUrl);}catch{return null;}return json(p.regular).deploymentMode==='3p'&&owns(p)&&u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)&&u.pathname.replace(/\/$/,'')==='/claude-desktop'?Number(u.port):null;}
export function desktopMixedActive({localAppData,dir}={}){const port=desktopRelayPort({localAppData});return port===MIXED_PORT||(port===25820&&!!dir&&isHotBridgeActive(dir));}
export function mixedDesktopStatus(options={}){const status=desktopStatus(options);if(!desktopMixedActive(options))return status;const p=paths(options.localAppData),profile=json(p.profile);return {...status,providerId:MIXED_ID,routes:(profile.inferenceModels||[]).map(({name,labelOverride})=>({name,label:labelOverride||name}))};}
export function applyDesktopMixed({localAppData,dir}={}){
  const mixed=readDesktopMixedRoute(dir);if(!mixed.configured)throw Error('请先保存混合供应商配置');
  const p=paths(localAppData),auth=token(dir);backup(p,dir);
  const snapshots=Object.fromEntries(Object.entries(p).map(([key,file])=>[key,fs.existsSync(file)?fs.readFileSync(file):null]));
  try{
    for(const file of [p.regular,p.threep])write(file,{...json(file),deploymentMode:'3p'});
    write(p.profile,{inferenceProvider:'gateway',inferenceGatewayAutoModeServerChecks:false,inferenceGatewayBaseUrl:`http://127.0.0.1:${MIXED_PORT}/claude-desktop`,inferenceGatewayAuthScheme:'bearer',inferenceGatewayApiKey:auth,inferenceModels:MIXED_ROLES.map(role=>({name:MIXED_MODELS[role],labelOverride:mixed.routes[role].label}))});
    const meta=json(p.meta),entries=Array.isArray(meta.entries)?meta.entries.filter(e=>e.id!==DESKTOP_PROFILE_ID):[];entries.push({id:DESKTOP_PROFILE_ID,name:'Local Console - 混合供应商'});write(p.meta,{...meta,entries,appliedId:DESKTOP_PROFILE_ID});
    return mixedDesktopStatus({localAppData,dir});
  }catch(error){for(const [key,file] of Object.entries(p)){try{if(snapshots[key]===null)fs.rmSync(file,{force:true});else fs.writeFileSync(file,snapshots[key]);}catch{}}throw error;}
}
export function updateDesktopMixedLabels({localAppData,dir}={}){if(!desktopMixedActive({localAppData,dir}))return false;const p=paths(localAppData),profile=json(p.profile),mixed=readDesktopMixedRoute(dir);profile.inferenceModels=(profile.inferenceModels||[]).map(model=>{const role=/^(?:anthropic\/)?claude-(opus|sonnet|haiku)-/i.exec(model.name||'')?.[1]?.toLowerCase();return role&&mixed.routes[role]?{...model,labelOverride:mixed.routes[role].label}:model;});write(p.profile,profile);const meta=json(p.meta);if(Array.isArray(meta.entries)){meta.entries=meta.entries.map(entry=>entry.id===DESKTOP_PROFILE_ID?{...entry,name:'Local Console - 混合供应商'}:entry);write(p.meta,meta);}return true;}

// Buffer only until the first real output so a failed stream can be retried without replaying delivered text.
async function streamResponse(upstream,res){
  const reader=upstream.body.getReader(),decoder=new StringDecoder('utf8'),chunks=[];let pending='',size=0,committed=false,done=false;
  try{
    while(!committed){const part=await reader.read();if(part.done){done=true;break;}const bytes=Buffer.from(part.value);chunks.push(bytes);size+=bytes.length;pending+=decoder.write(bytes);let boundary;
      while((boundary=/\r?\n\r?\n/.exec(pending))){const frame=pending.slice(0,boundary.index);pending=pending.slice(boundary.index+boundary[0].length);const explicit=/^event:\s*([^\r\n]+)/m.exec(frame)?.[1]?.trim(),data=frame.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');let event;try{event=data?JSON.parse(data):undefined;}catch{}const type=explicit||event?.type;if(type==='error'&&['overloaded_error','rate_limit_error'].includes(event?.error?.type))throw Error('Upstream is temporarily unavailable');const block=event?.content_block,empty=type==='content_block_start'&&block&&((block.type==='text'&&!block.text)||(block.type==='thinking'&&!block.thinking)||(block.type==='tool_use'&&(!block.input||Object.keys(block.input).length===0)));if(type&&!['message_start','ping'].includes(type)&&!empty){committed=true;break;}}
      if(size>256*1024)committed=true;
    }
    if(!committed)throw Error('Upstream ended before producing content');res.writeHead(upstream.status,upstreamResponseHeaders(upstream.headers));for(const chunk of chunks)res.write(chunk);if(done){res.end();return;}await pipeline(Readable.from((async function*(){while(true){const part=await reader.read();if(part.done)return;yield part.value;}})()),res);
  }finally{if(!done)await reader.cancel().catch(()=>{});reader.releaseLock();}
}
export async function relayMixed(req,res,{dir,userHome,localAppData,dbPath,fetchImpl=fetch,ecnuCredential,retryDelay=(ms,signal)=>delay(ms,undefined,{signal})}={}){
  if(String(req.headers.authorization||'')!==`Bearer ${token(dir)}`){res.writeHead(401,{'content-type':'application/json'});res.end(JSON.stringify({error:{type:'authentication_error',message:'Local gateway authentication failed'}}));return;}
  if(json(paths(localAppData).regular).deploymentMode!=='3p'||!owns(paths(localAppData))){res.writeHead(503);res.end();return;}
  const resource=new URL(req.url,'http://localhost').pathname.slice('/claude-desktop'.length);
  if(req.method==='GET'&&resource==='/v1/models'){res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({data:MIXED_ROLES.map(role=>({type:'model',id:MIXED_MODELS[role],created_at:'2024-01-01T00:00:00Z'})),has_more:false}));return;}
  if(req.method!=='POST'||!['/v1/messages','/v1/messages/count_tokens'].includes(resource)){res.writeHead(404);res.end();return;}
  // A UTF-8 character can straddle two chunks. Preserve it before parsing
  // so TCP framing cannot alter the model's prompt or its cached prefix.
  const decoder=new StringDecoder('utf8');let bytes=0,body='';
  for await(const chunk of req){
    bytes+=chunk.length;if(bytes>16*1024*1024)throw Error('Claude Desktop 请求过大');
    body+=decoder.write(chunk);
  }
  body+=decoder.end();
  const payload=JSON.parse(body),match=/^(?:anthropic\/)?claude-(opus|sonnet|haiku)-[a-z0-9][a-z0-9-]*$/i.exec(String(payload.model||''));if(!match)throw Error('不支持的 Claude Desktop 模型');
  const route=readDesktopMixedRoute(dir).routes[match[1].toLowerCase()];if(!route)throw Error('混合供应商模型未配置');payload.model=route.model;
  let base,credential,authScheme='bearer';
  if(route.app==='ecnu'){
    base='https://chat.ecnu.edu.cn/open/api/anthropic';
    if(!ecnuCredential){const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');const module=await import(pathToFileURL(path.join(home,'tools','local-console','gateway','dist','services','piEcnu.js')).href);ecnuCredential=(await module.piEcnuEnvironment()).ECNU_API_KEY;}
    credential=ecnuCredential;
  }else{
    const profile=await new HarnessProfiles({home:userHome,dbPath,storeDir:dir}).resolvedProfile(route.app,route.id),env=profile.settings.env||{};
    if(profile.category==='official')throw Error('混合供应商需要 Anthropic API 配置');base=String(env.ANTHROPIC_BASE_URL||'').trim();credential=String(env.ANTHROPIC_API_KEY||env.ANTHROPIC_AUTH_TOKEN||'').trim();authScheme=env.ANTHROPIC_API_KEY?'x-api-key':'bearer';
    let u;try{u=new URL(base);}catch{}if(!u||u.username||u.password||u.search||u.hash||!(u.protocol==='https:'||(profile.source==='Local Console'&&u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)))||(Number(u.port)===MIXED_PORT&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)))throw Error('供应商地址无效');
  }
  if(!credential)throw Error('供应商认证不可用');const headers=new Headers({'content-type':'application/json'});headers.set(authScheme==='x-api-key'?'x-api-key':'authorization',authScheme==='x-api-key'?credential:'Bearer '+credential);
  for(const key of ['anthropic-version','anthropic-beta','accept','x-claude-code-session-id','x-claude-code-agent-id','x-opencode-session'])if(req.headers[key])headers.set(key,Array.isArray(req.headers[key])?req.headers[key].join(','):req.headers[key]);if(route.app==='ecnu'&&!headers.has('anthropic-version'))headers.set('anthropic-version','2023-06-01');
  const controller=new AbortController();res.on('close',()=>{if(!res.writableEnded)controller.abort();});const target=base.replace(/\/$/,'')+resource,bodyJson=JSON.stringify(payload);
  applyOpencodeSessionHeader(headers,req.headers,target,payload);
  for(let attempt=1;attempt<=5;attempt++){let timer;try{const headerController=new AbortController();timer=setTimeout(()=>headerController.abort(),120000);const upstream=await fetchImpl(target,{method:'POST',headers,body:bodyJson,signal:AbortSignal.any([controller.signal,headerController.signal]),redirect:'error'});clearTimeout(timer);timer=undefined;
      if([429,500,502,503,504,529].includes(upstream.status)&&attempt<5){const retryAfter=Number(upstream.headers.get('retry-after'));await upstream.body?.cancel();await retryDelay(Number.isFinite(retryAfter)&&retryAfter>0?Math.min(retryAfter*1000,30000):Math.min(500*2**(attempt-1),8000),controller.signal);continue;}
      if(upstream.ok&&payload.stream===true&&upstream.body&&upstream.headers.get('content-type')?.includes('text/event-stream'))await streamResponse(upstream,res);else{res.writeHead(upstream.status,upstreamResponseHeaders(upstream.headers));if(upstream.body)await pipeline(Readable.fromWeb(upstream.body),res);else res.end();}return;
    }catch(error){if(controller.signal.aborted||res.headersSent||attempt===5)throw error;await retryDelay(Math.min(500*2**(attempt-1),8000),controller.signal);}finally{clearTimeout(timer);}}
}
