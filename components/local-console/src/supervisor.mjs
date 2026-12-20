import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnBackgroundNode} from './background-node.mjs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {GatewayService,portListening} from './gateway.mjs';
import {appendLogSync,openLogForAppend} from './log-rotation.mjs';
import {ZcodeDesktopDailyRefresh} from './zcode-desktop-refresh.mjs';
import {ZcodeDailyClaim} from './zcode-daily-claim.mjs';
import {createHarnessSwitchReader} from './harness-switches.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const home=path.resolve(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'));
// Installed layouts nest the gateway under the component root; a source
// checkout keeps it in the repo-level server directory instead.
const gatewayRoot=fs.existsSync(path.join(root,'gateway','scripts','public-services.mjs'))?path.join(root,'gateway'):path.resolve(root,'..','..','server');
const {PublicServices}=await import(pathToFileURL(path.join(gatewayRoot,'scripts','public-services.mjs')).href);
const consolePort=Number(process.env.LOCAL_CONSOLE_UI_PORT||25818);
const relayPort=Number(process.env.LOCAL_RELAY_PORT||process.env.LOCAL_CONSOLE_PORT||25819);
const consoleOrigin=`http://127.0.0.1:${consolePort}`;
const relayOrigin=`http://127.0.0.1:${relayPort}`;
const stateDir=path.join(home,'codexmate','local-console');
const lockFile=path.join(stateDir,'supervisor.lock');
const logFile=path.join(stateDir,'logs','supervisor.log');
const intervalMs=Math.max(5000,Number(process.env.LOCAL_CONSOLE_GUARD_INTERVAL_MS||10000));
const retryDelays=[5000,15000,30000,60000,120000,300000];
let stopping=false,timer=null;
const pending={console:null,relay:null};
const retry={console:{failures:0,nextAt:0},relay:{failures:0,nextAt:0},gateway:{failures:0,nextAt:0},publicEntry:{failures:0,nextAt:0},tunnel:{failures:0,nextAt:0}};

function writeLog(event,details={}){
  // Logging must never crash the supervisor loop: appendLogSync already
  // degrades past locked-file rotation/append failures, and any remaining
  // failure (e.g. disk full) is swallowed here.
  try{appendLogSync(logFile,JSON.stringify({at:new Date().toISOString(),event,...details})+'\n',1048576);}catch{}
}
function pidAlive(pid){try{process.kill(pid,0);return true;}catch{return false;}}
function acquireLock(){
  fs.mkdirSync(stateDir,{recursive:true});
  try{
    const old=JSON.parse(fs.readFileSync(lockFile,'utf8'));
    if(Number.isInteger(old.pid)&&pidAlive(old.pid))return false;
  }catch{}
  fs.writeFileSync(lockFile,JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}),{flag:'w'});
  return true;
}
function releaseLock(){try{const lock=JSON.parse(fs.readFileSync(lockFile,'utf8'));if(lock.pid===process.pid)fs.rmSync(lockFile,{force:true});}catch{}}
async function healthy(origin,application){
  try{const r=await fetch(origin+'/health',{signal:AbortSignal.timeout(1500)});const h=await r.json();return r.ok&&h.application===application;}catch{return false;}
}
const consoleHealthy=()=>healthy(consoleOrigin,'local-console');
const relayHealthy=()=>healthy(relayOrigin,'local-console-relay');
async function waitFor(check,attempts=20){for(let i=0;i<attempts;i++){if(await check())return true;await new Promise(r=>setTimeout(r,500));}return false;}
function failed(name,error){
  const state=retry[name];state.failures++;
  state.nextAt=Date.now()+retryDelays[Math.min(state.failures-1,retryDelays.length-1)];
  writeLog(name+'-restart-failed',{failures:state.failures,retryAt:new Date(state.nextAt).toISOString(),error:error?.message||String(error)});
}
function recovered(name){
  const state=retry[name];
  if(state.failures)writeLog(name+'-recovered',{failures:state.failures});
  state.failures=0;state.nextAt=0;
}
async function ensureService(name){
  if(pending[name])return pending[name];
  pending[name]=restoreService(name);
  try{return await pending[name];}finally{pending[name]=null;}
}
async function restoreService(name){
  const config=name==='console'?{port:consolePort,check:consoleHealthy,script:'server.mjs',label:'网页服务'}:{port:relayPort,check:relayHealthy,script:'relay-server.mjs',label:'模型中转'};
  if(await config.check()){recovered(name);return true;}
  if(Date.now()<retry[name].nextAt)return false;
  try{
    if(await portListening(config.port))throw new Error(`${config.label}端口仍有服务监听，但健康检查未通过，暂不启动新实例`);
    writeLog(name+'-restart-requested',{port:config.port});
    // Log-open failure (every archive locked) must not hold the service
    // restart hostage: fall back to discarded stdio and still start it.
    let fd=null;
    try{({fd}=openLogForAppend(path.join(stateDir,'logs',name+'.log'),5*1048576));}catch{fd=null;}
    try{
      const child=spawnBackgroundNode([path.join(root,'src',config.script),'--home',home],{cwd:root,windowsHide:true,detached:true,stdio:['ignore',fd??'ignore',fd??'ignore']});
      child.unref();
    }finally{if(fd!==null)fs.closeSync(fd);}
    if(!await waitFor(config.check))throw new Error(`${config.label}健康检查超时`);
    recovered(name);writeLog(name+'-restarted',{port:config.port});return true;
  }catch(error){failed(name,error);return false;}
}
const gateway=new GatewayService({root:gatewayRoot,codexHome:home});
const publicServices=new PublicServices({root:gatewayRoot,mobileHome:path.dirname(gateway.configFile)});
const zcodeRefresh=new ZcodeDesktopDailyRefresh({file:path.join(stateDir,'zcode-desktop-refresh.json'),log:writeLog});
const zcodeClaim=new ZcodeDailyClaim({file:path.join(stateDir,'zcode-daily-claim.json'),log:writeLog});
// ZCode's entitlement lanes are its own background jobs. A user who switched
// ZCode off to upgrade or uninstall it must not have the supervisor reopen its
// credentials on the next tick.
const harnessSwitches=createHarnessSwitchReader({file:path.join(stateDir,'harness-switches.json')});
async function ensurePublicService(name,check,start){
  if(!publicServices.configured())return true;
  if(await check()){recovered(name);return true;}
  if(Date.now()<retry[name].nextAt)return false;
  // Tunnel recovery waits for its two relays, independently of Gateway startup.
  if(name==='tunnel'&&!await publicServices.entryHealthy())return false;
  writeLog(name+'-restart-requested');
  try{const result=await start();recovered(name);writeLog(name+'-restarted',{pid:result.pid});return true;}
  catch(e){failed(name,e);return false;}
}
async function ensureGateway(){
  if((await gateway.status()).running){recovered('gateway');return true;}
  if(Date.now()<retry.gateway.nextAt)return false;
  writeLog('gateway-restart-requested');
  try{const result=await gateway.ensure();recovered('gateway');writeLog(result.reused?'gateway-recovered':'gateway-restarted',{pid:result.pid});return true;}
  catch(e){failed('gateway',e);return false;}
}
async function check(){
  // Entitlement I/O has its own single-flight guard; it must not delay health checks.
  if(harnessSwitches.disabled().has('zcode')){
    // Nothing to do for a parked harness; still leave a trace once per tick so
    // the log shows why no ZCode work happened.
    writeLog('zcode-lane-skipped',{reason:'harness-disabled'});
  }else{
    void zcodeRefresh.tick().catch(error=>writeLog('zcode-desktop-refresh-check-failed',{error:error?.message||String(error)}));
    void zcodeClaim.tick().catch(error=>writeLog('zcode-daily-claim-check-failed',{error:error?.message||String(error)}));
  }
  // Neither listener should wait for the other service's startup or retry backoff.
  const results=await Promise.allSettled([
    ensureService('console'),ensureService('relay'),ensureGateway(),
    ensurePublicService('publicEntry',()=>publicServices.entryHealthy(),()=>publicServices.ensureEntry()),
    ensurePublicService('tunnel',()=>publicServices.tunnelHealthy(),()=>publicServices.ensureTunnel()),
  ]);
  for(const result of results)if(result.status==='rejected')writeLog('check-failed',{error:result.reason?.message||String(result.reason)});
}
async function loop(){
  if(stopping)return;
  try{await check();}catch(e){writeLog('check-failed',{error:e?.message||String(e)});}
  if(!stopping)timer=setTimeout(loop,intervalMs);
}
function close(code=0){if(stopping)return;stopping=true;clearTimeout(timer);releaseLock();
 // An immediate process.exit() while detached children or fetch handles are
 // still tearing down trips a libuv assertion on Windows (exit code 127).
 setTimeout(()=>process.exit(code),100);}

if(!acquireLock())process.exit(0);
writeLog('supervisor-started',{pid:process.pid,intervalMs,consolePort,relayPort,services:['console','relay','gateway','publicEntry','tunnel']});
process.on('SIGINT',()=>close(0));process.on('SIGTERM',()=>close(0));
process.on('uncaughtException',e=>{writeLog('supervisor-crashed',{error:e.message});close(1);});
process.on('unhandledRejection',e=>{writeLog('supervisor-crashed',{error:e?.message||String(e)});close(1);});
await check();
if(process.argv.includes('--once'))close(0);else timer=setTimeout(loop,intervalMs);
