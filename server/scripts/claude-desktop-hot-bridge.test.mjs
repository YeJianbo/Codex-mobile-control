import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath,pathToFileURL} from 'node:url';

const source=process.env.CONSOLE_TEST_SRC||fileURLToPath(new URL('../../components/local-console/src',import.meta.url));
const load=name=>import(pathToFileURL(path.join(source,name)));
const {HarnessProfiles}=await load('harness-profiles.mjs');
const {applyDesktop,DESKTOP_PROFILE_ID}=await load('claude-desktop.mjs');
const {relayDesktop}=await import(pathToFileURL(process.env.CLAUDE_LEGACY_RELAY||path.join(source,'claude-desktop.mjs')));
const {saveDesktopMixedRoute}=await load('claude-desktop-mixed-route.mjs');
const {activateHotBridge,switchHotProvider}=await load('claude-mixed-hot-bridge.mjs');
const {relayMixed,desktopMixedActive,updateDesktopMixedLabels}=await load('claude-mixed-runtime.mjs');
const {AccountSwitchControl}=await load('account-switch-control.mjs');

test('only a verified hot switch bypasses the running-task block',async()=>{
  const control=new AccountSwitchControl({inspectActivity:async()=>[{id:'running'}]});
  const hot=async()=>({view:{canSwitch:true,hotSwitch:true},revision:'same'});
  const normal=async()=>({view:{canSwitch:true},revision:'same'});
  const preview=await control.preview('hot','claude',hot);
  assert.equal(preview.canSwitch,true);
  assert.equal(await control.apply('hot','claude',preview.planId,hot,async()=>42),42);
  assert.equal((await control.preview('normal','claude',normal)).canSwitch,false);
});

test('switches new requests without interrupting an existing request',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'claude-hot-'));
  const dir=path.join(root,'store'),home=path.join(root,'home'),localAppData=path.join(root,'app'),dbPath=path.join(root,'providers.db');
  fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(home,{recursive:true});
  const db=new DatabaseSync(dbPath);db.exec('CREATE TABLE providers (id TEXT, name TEXT, category TEXT, settings_config TEXT, is_current INTEGER, app_type TEXT, sort_index INTEGER)');
  const insert=db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?)');for(const app of ['claude','claude-desktop'])insert.run('upstream','Fixture','aggregator',JSON.stringify({env:{ANTHROPIC_BASE_URL:'https://fixture.example',ANTHROPIC_AUTH_TOKEN:'secret'}}),0,app,0);db.close();
  const profiles=new HarnessProfiles({home,storeDir:dir,dbPath});
  applyDesktop({dir,userHome:home,localAppData,dbPath,providerId:'upstream',port:25820,useLocalRelay:true});
  const modelFile=path.join(localAppData,'Claude-3p','configLibrary',DESKTOP_PROFILE_ID+'.json');
  const oldModels=JSON.parse(fs.readFileSync(modelFile,'utf8')).inferenceModels.map(x=>x.name);
  const routes=Object.fromEntries(['opus','sonnet','haiku'].map(role=>[role,{app:'claude',id:'upstream',model:'mixed-'+role,label:'自定义 '+role}]));
  saveDesktopMixedRoute(dir,{routes},profiles);
  let release,started;const waiting=new Promise(resolve=>{started=resolve;});
  const mixed=http.createServer((req,res)=>relayMixed(req,res,{dir,userHome:home,localAppData,dbPath,fetchImpl:async(url,opts)=>Response.json({model:JSON.parse(opts.body).model})}).catch(e=>{res.writeHead(500);res.end(e.message);}));
  await new Promise(resolve=>mixed.listen(0,'127.0.0.1',resolve));
  const old=http.createServer((req,res)=>relayDesktop(req,res,{dir,userHome:home,localAppData,dbPath,fetchImpl:async(url,opts)=>{if(String(url).startsWith('https://fixture.example')){started();return await new Promise(resolve=>{release=()=>resolve(Response.json({model:JSON.parse(opts.body).model}));});}return fetch(url,opts);}}).catch(e=>{res.writeHead(500);res.end(e.message);}));
  await new Promise(resolve=>old.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await Promise.all([new Promise(resolve=>old.close(resolve)),new Promise(resolve=>mixed.close(resolve))]);fs.rmSync(root,{recursive:true,force:true});});
  const token=fs.readFileSync(path.join(dir,'claude-desktop-token'),'utf8').trim();
  const request=()=>fetch(`http://127.0.0.1:${old.address().port}/claude-desktop/v1/messages`,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({model:'claude-opus-5-5',messages:[]})}).then(async r=>{assert.equal(r.status,200);return r.json();});
  const pending=request();await waiting;
  await activateHotBridge({dir,profiles,port:mixed.address().port,ensureRelay:async()=>{}});
  assert.equal(desktopMixedActive({localAppData,dir}),true);updateDesktopMixedLabels({localAppData,dir});
  assert.deepEqual(JSON.parse(fs.readFileSync(modelFile,'utf8')).inferenceModels.map(x=>x.name),oldModels);
  assert.equal((await request()).model,'mixed-opus');
  release();assert.equal((await pending).model,'claude-opus-5');
  switchHotProvider(dir,'upstream');assert.equal(desktopMixedActive({localAppData,dir}),false);
});
