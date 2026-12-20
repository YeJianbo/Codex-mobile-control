import {hasPublicProxyMarker} from '../routes/auth.js';
import type {FastifyInstance} from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {LocalConsoleClient} from './localConsole.js';
import {readPublicAccessSettings} from './publicAccessSettings.js';
import {requireAdmin} from '../routes/roleAuth.js';
import {BoundedSourceCache} from './sourceSnapshotCache.js';

const assets:Record<string,string>={
  'app.js':'text/javascript',
  'app.css':'text/css',
  'management.css':'text/css',
  'quota-warmup.js':'text/javascript',
  'request-records.js':'text/javascript',
  'request-records.css':'text/css',
  'console-panels.js':'text/javascript',
  'console-panels.css':'text/css',
  'channel-auth.js':'text/javascript',
  'relay-management.js':'text/javascript',
  'console-management-client.js':'text/javascript',
  'credit-history.js':'text/javascript',
  'console-management-ui.css':'text/css',
  'subagent-management.js':'text/javascript',
  'subagent-management.css':'text/css',
  'harness-statistics.js':'text/javascript',
  'harness-rail.js':'text/javascript',
  'harness-config.js':'text/javascript',
  'endpoint-presets.js':'text/javascript',
  'account-consolidate.js':'text/javascript',
  'console-recovery.js':'text/javascript',
  'accounts-tiles.js':'text/javascript',
  'accounts-tiles.css':'text/css',
  'harness-tiles.js':'text/javascript',
  'harness-tiles.css':'text/css',
  'harness-switches.js':'text/javascript',
  'shell-banner.js':'text/javascript',
  'workflow-studio.js':'text/javascript',
  'workflow-studio.css':'text/css',
  'remote-mcp.js':'text/javascript',
  'remote-mcp.css':'text/css',
};
/**
 * The console build emits dist/manage-manifest.json (content type + sha256 per
 * asset). When present it is the single data source for what /manage serves;
 * the static map above stays as the fallback for older layouts. A served file
 * whose hash no longer matches the manifest is reported, never guessed around.
 */
type ManageManifest={assets?:Record<string,{contentType?:string;sha256?:string;bytes?:number}>};
let effectiveAssets:Record<string,string>={...assets};
let defaultAssetRoot:string|undefined;
type StaticAsset={content:Buffer;etag:string};
const startupAssets=new Map<string,StaticAsset>();
async function loadAsset(root:string,file:string):Promise<StaticAsset>{
  const content=await fs.readFile(path.join(root,file));
  return {content,etag:'"'+crypto.createHash('sha256').update(content).digest('hex')+'"'};
}
{
  // The frontend lives one level above the compiled gateway in the legacy
  // layout (…/local-console/dist) and inside gateway/dist in fresh layouts;
  // probe both so the manifest works wherever the install put it.
  const moduleDir=path.dirname(fileURLToPath(import.meta.url));
  const roots=[path.resolve(moduleDir,'../../../dist'),path.resolve(moduleDir,'../../dist')];
  let webDirectory:string|undefined;
  for(const root of roots)if(await fs.readFile(path.join(root,'index.html'),'utf8').then(()=>true).catch(()=>false)){webDirectory=root;break;}
  if(webDirectory){
    defaultAssetRoot=webDirectory;
    try{
      const manifest=JSON.parse(await fs.readFile(path.join(webDirectory,'manage-manifest.json'),'utf8')) as ManageManifest;
      const entries=Object.entries(manifest.assets??{}).filter(([file])=>file!=='manage-manifest.json');
      if(entries.length)effectiveAssets=Object.fromEntries(entries.map(([file,item])=>[file,item.contentType??assets[file]??'application/octet-stream']));
      const drifted:string[]=[];
      for(const [file,item] of Object.entries(manifest.assets??{})){
        try{
          const asset=await loadAsset(webDirectory,file);
          startupAssets.set(file,asset);
          if(item.sha256&&asset.etag.slice(1,-1)!==item.sha256)drifted.push(file);
        }catch{drifted.push(file+'(missing)');}
      }
      if(drifted.length)console.warn('[manage] 资产与清单不一致：'+drifted.join('、'));
    }catch{/* a missing or corrupt manifest keeps the static map */}
  }
}
export const consoleManagementPublicPaths=new Set(['/manage','/manage/',...Object.keys(effectiveAssets).map(file=>'/manage/'+file)]);

const reads=new Set(['state','access','access/channels','agy/usage','external/usage','analytics','usage/speed','usage/history','sessions','routing/progress','maintenance/report','maintenance/process-status','extensions','harnesses','harnesses/health','harnesses/updates','opencode','agy/accounts','agy/history','claude-accounts','model-accounts','model-accounts/oauth','personal-assistant/catalog','personal-assistant/projects','personal-assistant/tasks']);
const writes=new Set(['access/pair','access/remote','access/devices/revoke','access/channel','agy/accounts/import','agy/accounts/refresh','agy/accounts/select-preview','agy/accounts/select','agy/accounts/isolation','claude-accounts/preview-switch','claude-accounts/switch','claude-accounts/select','claude-accounts/refresh','claude-accounts/import','claude-accounts/import-current','claude-accounts/import-cc-switch','model-accounts/save','model-accounts/test','model-accounts/models','model-accounts/oauth/start','model-accounts/oauth/cancel','analytics/refresh','analytics/pause','maintenance/diagnose','maintenance/repair-preview','maintenance/repair','maintenance/cleanup-preview','maintenance/cleanup','maintenance/process-preview','maintenance/process-apply','backend/restart-preview','backend/restart','maintenance/send','compatibility','usage/auto','sessions/delete-preview','sessions/change','opencode/provider-preview','opencode/model-preview','opencode/provider-apply','opencode/model-apply','harnesses/read','harnesses/save','harnesses/delete','harnesses/switch-preview','harnesses/switch','gateway/start','gateway/autostart','providers/import','providers/discover','providers/save','providers/delete','model/settings','model/toggle','model/order','model','routing/preview','takeover','routing/direct','routing/http','routing/profile','backup','restore','account/switch-preview','account/switch','catalog/rebuild','catalog/refresh','mcp','subagents','usage','test','personal-assistant/tasks']);
reads.add('usage/warmup');writes.add('usage/warmup');reads.add('usage/warmup-sources');writes.add('usage/warmup-sources');reads.add('usage/requests');reads.add('request-retention');writes.add('request-retention');
reads.add('quota-overview');reads.add('harnesses/catalog');writes.add('quota-overview/refresh');
// The console's own unified quota routes: the gateway forwards them so the Web
// UI under /manage reads exactly what the phone and `/api/quotas` read.
reads.add('quotas');reads.add('quotas/history');
// Harness lifecycle switches live on the gateway; the console forwards them so
// the web UI and the phone read and change one setting.
reads.add('settings/harnesses');writes.add('settings/harnesses');
reads.add('app/update');
reads.add('gemini-mcp/workspaces');
writes.add('gemini-mcp/workspaces/add');
for(const route of ['models','roles','overview'])reads.add('subagent-management/'+route);
writes.add('subagent-management/roles');
reads.add('harnesses/update-jobs');writes.add('harnesses/update');
// 全局活动页：运行中条目的摘要、选中后的详情和跨项目消息，全是只读投影。
reads.add('activity');reads.add('activity/detail');reads.add('activity/peer-grant');
export function consoleManagementAllowed(method:string,raw:string){
  const pathname=raw.split('?')[0]!;
  if(!/^[a-zA-Z0-9/_-]+$/.test(pathname)||pathname.includes('//'))return false;
  if(pathname==='peer-grants'||pathname.startsWith('peer-grants/')){
    return method==='GET'&&(pathname==='peer-grants'||/^peer-grants\/[a-zA-Z0-9_-]+\/messages$/.test(pathname))
      ||method==='POST'&&(pathname==='peer-grants'||/^peer-grants\/[a-zA-Z0-9_-]+\/revoke$/.test(pathname));
  }
  if(/^workflow-studio\//.test(pathname)){
    if(method==='GET')return /^workflow-studio\/(bootstrap|catalog|workflows|chat|runs|runs\/detail|project-activity|orchestration|thread-activity|view|actor-session)$/.test(pathname);
    if(method==='POST')return /^workflow-studio\/(workflows\/(new|bind-source|save|delete|chat|generate|apply|reset-chat|approve)|runs\/(start|stop|retry|continue|approve)|dot\/(open|apply))$/.test(pathname);
    return false;
  }
  if(method==='GET')return reads.has(pathname)||/^personal-assistant\/tasks\/[a-zA-Z0-9_-]{8,100}$/.test(pathname);
  if(method==='POST')return writes.has(pathname)||/^personal-assistant\/tasks\/[a-zA-Z0-9_-]{8,100}\/(continue|stop|approve)$/.test(pathname)||/^subagent-management\/tasks\/[a-zA-Z0-9_-]{8,160}\/(stop|archive)$/.test(pathname);
  return false;
}
export function registerConsoleManagement(app:FastifyInstance,{client=new LocalConsoleClient(),webDirectory=defaultAssetRoot??path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../dist')}={}){
  const cachedReads=new Set(['activity','quotas','quota-overview']);
  const projectionCache=new BoundedSourceCache<{ok:true;value:unknown}|{ok:false;error:unknown}>();
  const projectionKeys=new Set<string>();
  function invalidateProjections(){
    projectionCache.clear();
    projectionKeys.clear();
  }
  const cache=new Map(webDirectory===defaultAssetRoot?startupAssets:undefined);
  app.addHook('onReady',async()=>{
    await Promise.all(Object.keys(effectiveAssets).map(async file=>{
      if(cache.has(file))return;
      try{cache.set(file,await loadAsset(webDirectory,file));}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }));
  });
  // Static UI contains no gateway or console credentials. APIs retain the normal paired-device authentication.
  // The transformed page is loaded once like the /manage assets above;
  // a failed load is not cached, so a later request retries the read.
  let manageHtml:Promise<string>|undefined;
  const loadManageHtml=()=>manageHtml??=fs.readFile(path.join(webDirectory,'index.html'),'utf8').then(raw=>{
    let html=raw
      .replace('__LOCAL_TOKEN__','')
      .replace('</head>','<meta name="local-api-base" content="/api/console-management/"><meta name="console-gateway" content="true"></head>');
    for(const file of Object.keys(effectiveAssets))html=html.replaceAll(`="/${file}`,`="/manage/${file}`);
    return html;
  }).catch(error=>{manageHtml=undefined;throw error;});
  for(const url of ['/manage','/manage/'])app.get(url,async(_request,reply)=>{
    const html=await loadManageHtml();
    return reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff').header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'").type('text/html; charset=utf-8').send(html);
  });
  for(const [file,type]of Object.entries(effectiveAssets))app.get('/manage/'+file,(request,reply)=>{
    const asset=cache.get(file);
    if(!asset)return reply.code(404).send();
    reply.header('Cache-Control','public, no-cache').header('ETag',asset.etag).header('X-Content-Type-Options','nosniff').type(type);
    const tags=request.headers['if-none-match']?.split(',').map(tag=>tag.trim().replace(/^W\//,''));
    return tags?.some(tag=>tag==='*'||tag===asset.etag)?reply.code(304).send():reply.send(asset.content);
  });
  app.route({method:['GET','POST'],url:'/api/console-management/*',handler:async(request,reply)=>{
    const tail=(request.params as {'*':string})['*'];
    if(!consoleManagementAllowed(request.method,tail))return reply.code(404).send({error:'未提供此管理操作'});
    if(request.headers.origin){
      let origin:URL;try{origin=new URL(request.headers.origin);}catch{return reply.code(403).send({error:'来源不允许'});}let publicHost='';
      if(hasPublicProxyMarker(request.headers)){const settings=await readPublicAccessSettings();if(settings.publicUrl)publicHost=new URL(settings.publicUrl).host;}
      if(origin.host!==request.headers.host&&origin.host!==publicHost)return reply.code(403).send({error:'来源不允许'});
    }
    if(request.method==='POST'&&(!request.body||typeof request.body!=='object'||Array.isArray(request.body)))return reply.code(400).send({error:'请求参数无效'});
    const bindsWorkflowSource=request.method==='POST'&&(tail==='workflow-studio/workflows/bind-source'
      ||tail==='workflow-studio/workflows/new'&&Object.hasOwn(request.body as object,'sourceThreadId'));
    if(bindsWorkflowSource&&(hasPublicProxyMarker(request.headers)||request.headers['x-forwarded-for']||request.headers.forwarded
      ||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.ip))){
      return reply.code(403).send({error:'请从本机聊天创建或关联工作流'});
    }
    // Harness lifecycle switches stop background work and release agent hosts,
    // so they stay a local-only action. The forwarder reaches the gateway from
    // loopback with the admin token, which would otherwise satisfy the gateway's
    // own local check even for a paired phone or a public entry request — the
    // remote origin has to be rejected here, before forwarding.
    if(tail==='settings/harnesses'&&request.method==='POST'){
      const viaPublic=hasPublicProxyMarker(request.headers);
      const loopback=request.ip==='127.0.0.1'||request.ip==='::1'||request.ip==='::ffff:127.0.0.1';
      if(viaPublic||!loopback)return reply.code(403).send({error:'请在电脑本机管理 Harness 开关'});
    }
    // The activity page projects cross-project messages, and the console reads
    // them through its own loopback peer-grant client. A remote caller reaching
    // these three proxy routes would inherit that loopback privilege, so they
    // keep the same local-only rule as peer-grants itself.
    const coordinate=request.method==='POST'&&tail==='personal-assistant/tasks'&&(request.body as Record<string,unknown>).coordinate===true;
    const localOnly=tail.startsWith('gemini-mcp/')||tail==='peer-grants'||tail.startsWith('peer-grants/')
      ||tail==='activity'||tail.startsWith('activity/')||coordinate;
    if(localOnly){
      const loopback=request.ip==='127.0.0.1'||request.ip==='::1'||request.ip==='::ffff:127.0.0.1';
      if(!loopback||hasPublicProxyMarker(request.headers)||request.headers['x-forwarded-for']||request.headers.forwarded)
        return reply.code(403).send({error:coordinate?'请在电脑本机启动全局统筹':tail.startsWith('gemini-mcp/')?'请在电脑本机管理远程 MCP 工作区'
          :tail==='activity'||tail.startsWith('activity/')?'请在电脑本机查看全局活动':'请在电脑本机管理跨项目通信'});
    }
    if((tail==='activity'||tail.startsWith('activity/')||tail==='peer-grants'||tail.startsWith('peer-grants/'))
      &&!await requireAdmin(request,reply))return;
    const query=request.url.includes('?')?request.url.slice(request.url.indexOf('?')):'';
    if(query.length>16384)return reply.code(400).send({error:'查询参数过长'});
    reply.header('Cache-Control','no-store');
    const forward=()=>client.managementRequest('/api/'+tail+query,request.method==='POST'?request.body as Record<string,unknown>:undefined,tail==='backend/restart'?135000:70000);
    try{
      const refresh=new URLSearchParams(query).get('refresh');
      if(request.method==='POST'||(refresh!==null&&refresh!=='0'&&refresh!=='false')){
        invalidateProjections();
        try{return await forward();}finally{invalidateProjections();}
      }
      if(!cachedReads.has(tail))return await forward();
      const key=tail+query;
      if(!projectionKeys.has(key)){
        if(projectionKeys.size>=64){
          const oldest=projectionKeys.values().next().value!;
          projectionKeys.delete(oldest);
          projectionCache.clear(oldest);
        }
        projectionKeys.add(key);
      }
      const {value}=await projectionCache.read(key,async()=>{
        try{return {ok:true as const,value:await forward()};}
        catch(error){return {ok:false as const,error};}
      },{ttlMs:1500,budgetMs:70000,waitForFresh:true,fallbackEmpty:{ok:false,error:new Error('管理服务请求超时')}});
      if(!value.ok){
        if(projectionCache.peek(key)?.value===value)projectionCache.clear(key);
        throw value.error;
      }
      return value.value;
    }
    catch(error){const value=error as {status?:number;message?:string};return reply.code(value.status&&value.status>=400&&value.status<=599?value.status:502).send({error:value.message||'管理服务暂不可用'});}
  }});
}
