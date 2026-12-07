import type {FastifyInstance} from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {LocalConsoleClient} from './localConsole.js';
import {readPublicAccessSettings} from './publicAccessSettings.js';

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
};
/**
 * The console build emits dist/manage-manifest.json (content type + sha256 per
 * asset). When present it is the single data source for what /manage serves;
 * the static map above stays as the fallback for older layouts. A served file
 * whose hash no longer matches the manifest is reported, never guessed around.
 */
type ManageManifest={assets?:Record<string,{contentType?:string;sha256?:string;bytes?:number}>};
let effectiveAssets:Record<string,string>={...assets};
{
  // The frontend lives one level above the compiled gateway in the legacy
  // layout (…/local-console/dist) and inside gateway/dist in fresh layouts;
  // probe both so the manifest works wherever the install put it.
  const moduleDir=path.dirname(fileURLToPath(import.meta.url));
  const roots=[path.resolve(moduleDir,'../../../dist'),path.resolve(moduleDir,'../../dist')];
  let webDirectory:|string|undefined;
  for(const root of roots)if(await fs.readFile(path.join(root,'index.html'),'utf8').then(()=>true).catch(()=>false)){webDirectory=root;break;}
  if(webDirectory){
    try{
      const manifest=JSON.parse(await fs.readFile(path.join(webDirectory,'manage-manifest.json'),'utf8')) as ManageManifest;
      const entries=Object.entries(manifest.assets??{}).filter(([file])=>file!=='manage-manifest.json');
      if(entries.length)effectiveAssets=Object.fromEntries(entries.map(([file,item])=>[file,item.contentType??assets[file]??'application/octet-stream']));
      const drifted:string[]=[];
      for(const [file,item] of Object.entries(manifest.assets??{})){
        try{
          const actual=crypto.createHash('sha256').update(await fs.readFile(path.join(webDirectory,file))).digest('hex');
          if(item.sha256&&actual!==item.sha256)drifted.push(file);
        }catch{drifted.push(file+'(missing)');}
      }
      if(drifted.length)console.warn('[manage] 资产与清单不一致：'+drifted.join('、'));
    }catch{/* a missing or corrupt manifest keeps the static map */}
  }
}
export const consoleManagementPublicPaths=new Set(['/manage','/manage/',...Object.keys(effectiveAssets).map(file=>'/manage/'+file)]);

const reads=new Set(['state','access','access/channels','agy/usage','external/usage','analytics','usage/speed','usage/history','sessions','routing/progress','maintenance/report','maintenance/process-status','extensions','harnesses','harnesses/health','harnesses/updates','opencode','agy/accounts','agy/history','claude-accounts','model-accounts','model-accounts/oauth','personal-assistant/catalog','personal-assistant/projects','personal-assistant/tasks']);
const writes=new Set(['access/pair','access/remote','access/devices/revoke','access/channel','agy/accounts/import','agy/accounts/refresh','agy/accounts/select-preview','agy/accounts/select','agy/accounts/isolation','claude-accounts/preview-switch','claude-accounts/switch','claude-accounts/select','claude-accounts/refresh','claude-accounts/import','claude-accounts/import-current','claude-accounts/import-cc-switch','model-accounts/save','model-accounts/test','model-accounts/models','model-accounts/oauth/start','model-accounts/oauth/cancel','analytics/refresh','analytics/pause','maintenance/diagnose','maintenance/repair-preview','maintenance/repair','maintenance/cleanup-preview','maintenance/cleanup','maintenance/process-preview','maintenance/process-apply','backend/restart-preview','backend/restart','maintenance/send','compatibility','usage/auto','sessions/delete-preview','sessions/change','opencode/provider-preview','opencode/model-preview','opencode/provider-apply','opencode/model-apply','harnesses/read','harnesses/save','harnesses/delete','harnesses/switch-preview','harnesses/switch','gateway/start','gateway/autostart','providers/import','providers/discover','providers/save','providers/delete','model/settings','model/toggle','model/order','model','routing/preview','takeover','routing/direct','routing/http','routing/profile','backup','restore','account/switch-preview','account/switch','catalog/rebuild','catalog/refresh','mcp','subagents','usage','test','personal-assistant/tasks']);
reads.add('usage/warmup');writes.add('usage/warmup');reads.add('usage/requests');
reads.add('quota-overview');reads.add('harnesses/catalog');writes.add('quota-overview/refresh');
// The console's own unified quota routes: the gateway forwards them so the Web
// UI under /manage reads exactly what the phone and `/api/quotas` read.
reads.add('quotas');reads.add('quotas/history');
// Harness lifecycle switches live on the gateway; the console forwards them so
// the web UI and the phone read and change one setting.
reads.add('settings/harnesses');writes.add('settings/harnesses');
reads.add('app/update');
for(const route of ['models','roles','overview'])reads.add('subagent-management/'+route);
writes.add('subagent-management/roles');
reads.add('harnesses/update-jobs');writes.add('harnesses/update');
export function consoleManagementAllowed(method:string,raw:string){
  const pathname=raw.split('?')[0]!;
  if(!/^[a-zA-Z0-9/_-]+$/.test(pathname)||pathname.includes('//'))return false;
  if(/^workflow-studio\//.test(pathname)){
    if(method==='GET')return /^workflow-studio\/(bootstrap|catalog|workflows|chat|runs|runs\/detail)$/.test(pathname);
    if(method==='POST')return /^workflow-studio\/(workflows\/(new|save|delete|chat|generate|apply|reset-chat|approve)|runs\/(start|stop|retry|approve))$/.test(pathname);
    return false;
  }
  if(method==='GET')return reads.has(pathname)||/^personal-assistant\/tasks\/[a-zA-Z0-9_-]{8,100}$/.test(pathname);
  if(method==='POST')return writes.has(pathname)||/^personal-assistant\/tasks\/[a-zA-Z0-9_-]{8,100}\/(continue|stop|approve)$/.test(pathname)||/^subagent-management\/tasks\/[a-zA-Z0-9_-]{8,160}\/(stop|archive)$/.test(pathname);
  return false;
}
export function registerConsoleManagement(app:FastifyInstance,{client=new LocalConsoleClient(),webDirectory=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../dist')}={}){
  // Static UI contains no gateway or console credentials. APIs retain the normal paired-device authentication.
  for(const url of ['/manage','/manage/'])app.get(url,async(_request,reply)=>{
    let html=(await fs.readFile(path.join(webDirectory,'index.html'),'utf8'))
      .replace('__LOCAL_TOKEN__','')
      .replace('</head>','<meta name="local-api-base" content="/api/console-management/"><meta name="console-gateway" content="true"></head>');
    for(const file of Object.keys(effectiveAssets))html=html.replaceAll(`="/${file}`,`="/manage/${file}`);
    return reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff').header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'").type('text/html; charset=utf-8').send(html);
  });
  for(const [file,type]of Object.entries(effectiveAssets))app.get('/manage/'+file,async(_request,reply)=>reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff').type(type).send(await fs.readFile(path.join(webDirectory,file))));
  app.route({method:['GET','POST'],url:'/api/console-management/*',handler:async(request,reply)=>{
    const tail=(request.params as {'*':string})['*'];
    if(!consoleManagementAllowed(request.method,tail))return reply.code(404).send({error:'未提供此管理操作'});
    if(request.headers.origin){
      let origin:URL;try{origin=new URL(request.headers.origin);}catch{return reply.code(403).send({error:'来源不允许'});}let publicHost='';
      if(request.headers['x-public-proxy-secret']){const settings=await readPublicAccessSettings();if(settings.publicUrl)publicHost=new URL(settings.publicUrl).host;}
      if(origin.host!==request.headers.host&&origin.host!==publicHost)return reply.code(403).send({error:'来源不允许'});
    }
    if(request.method==='POST'&&(!request.body||typeof request.body!=='object'||Array.isArray(request.body)))return reply.code(400).send({error:'请求参数无效'});
    // Harness lifecycle switches stop background work and release agent hosts,
    // so they stay a local-only action. The forwarder reaches the gateway from
    // loopback with the admin token, which would otherwise satisfy the gateway's
    // own local check even for a paired phone or a public entry request — the
    // remote origin has to be rejected here, before forwarding.
    if(tail==='settings/harnesses'&&request.method==='POST'){
      const viaPublic=Boolean(request.headers['x-public-proxy-secret']);
      const loopback=request.ip==='127.0.0.1'||request.ip==='::1'||request.ip==='::ffff:127.0.0.1';
      if(viaPublic||!loopback)return reply.code(403).send({error:'请在电脑本机管理 Harness 开关'});
    }
    const query=request.url.includes('?')?request.url.slice(request.url.indexOf('?')):'';
    if(query.length>16384)return reply.code(400).send({error:'查询参数过长'});
    reply.header('Cache-Control','no-store');
    try{return await client.managementRequest('/api/'+tail+query,request.method==='POST'?request.body as Record<string,unknown>:undefined,tail==='backend/restart'?135000:70000);}
    catch(error){const value=error as {status?:number;message?:string};return reply.code(value.status&&value.status>=400&&value.status<=599?value.status:502).send({error:value.message||'管理服务暂不可用'});}
  }});
}
