import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
const childEnvironment=()=>Object.fromEntries(['PATH','Path','SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','HOME','APPDATA','LOCALAPPDATA','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]));

// CPA runs separately so changes to Claude's provider never restart the Codex backend.
export class CodexClaudeBridge {
  constructor({dir,profiles,exe=path.join(os.homedir(),'.codex','tools','local-console','vendor','cliproxyapi-8.0.49','cli-proxy-api.exe'),port=25822}={}){
    this.dir=path.join(dir,'codex-claude-bridge');this.profiles=profiles;this.exe=exe;this.port=port;this.login=null;this.pending=null;
  }
  config(){
    fs.mkdirSync(this.dir,{recursive:true});const file=path.join(this.dir,'config.json');
    if(fs.existsSync(file))return JSON.parse(fs.readFileSync(file,'utf8'));
    const config={'config-version':8,server:{host:'127.0.0.1',port:this.port,discovery:{enabled:false}},management:{'secret-key':'','disable-control-panel':true},access:{'api-keys':[randomBytes(32).toString('hex')]},oauth:{'auth-dir':path.join(this.dir,'auth')},client:{claude:{'show-codex-commentary':true}},multimedia:{'disable-image-generation':'passthrough'}};
    fs.mkdirSync(config.oauth['auth-dir'],{recursive:true});fs.writeFileSync(file,JSON.stringify(config,null,2),{flag:'wx',mode:0o600});return config;
  }
  authFiles(){const dir=path.join(this.dir,'auth');if(!fs.existsSync(dir))return [];return fs.readdirSync(dir).filter(name=>name.endsWith('.json')).filter(name=>{try{const a=JSON.parse(fs.readFileSync(path.join(dir,name),'utf8'));return a.type==='codex'&&!!a.access_token;}catch{return false;}});}
  status(){const files=this.authFiles();let siwc=false;for(const name of files){try{const a=JSON.parse(fs.readFileSync(path.join(this.dir,'auth',name),'utf8'));if(a.siwc?.access_token)siwc=true;}catch{}}return {installed:fs.existsSync(this.exe),accounts:files.length,siwc,login:this.login?{phase:this.login.phase,state:this.login.state,url:this.login.url||null,error:this.login.error||null}:null};}
  async isOurServer(config){try{const r=await fetch(`http://127.0.0.1:${this.port}/v1/models`,{headers:{Authorization:'Bearer '+config.access['api-keys'][0]},signal:AbortSignal.timeout(1200)});return r.ok;}catch{return false;}}
  async ensure(){
    if(this.pending)return this.pending;
    this.pending=(async()=>{const c=this.config();if(await this.isOurServer(c))return;if(!fs.existsSync(this.exe))throw Error('未安装 CPA 转换组件');
      const busy=await new Promise(resolve=>{const s=net.createConnection({host:'127.0.0.1',port:this.port});s.once('connect',()=>{s.destroy();resolve(true);});s.once('error',()=>resolve(false));});if(busy)throw Error('本机转换端口已被其他程序占用');
      const child=spawn(this.exe,['-config',path.join(this.dir,'config.json'),'-local-model'],{windowsHide:true,detached:true,stdio:'ignore',env:childEnvironment()});await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});child.unref();
      for(let i=0;i<30;i++){await new Promise(resolve=>setTimeout(resolve,200));if(await this.isOurServer(c))return;}throw Error('CPA 转换服务启动失败');
    })();try{return await this.pending;}finally{this.pending=null;}
  }
  async prepare(){
    await this.ensure();const c=this.config(),marker=path.join(this.dir,'provider-id');let existingId;try{existingId=fs.readFileSync(marker,'utf8').trim();}catch(error){if(error.code!=='ENOENT')throw error;}const existing=this.profiles.local().find(x=>x.id===existingId);
    const profile=await this.profiles.save({app:'claude',id:existing?.id,name:'Codex 额度（本机）',category:'custom',authType:'authToken',apiKey:c.access['api-keys'][0],settings:{env:{ANTHROPIC_BASE_URL:`http://127.0.0.1:${this.port}`}}});
    fs.writeFileSync(marker,profile.id,{mode:0o600});
    return {...this.status(),providerId:profile.id};
  }
  async startLogin(phase){
    if(!['codex','siwc'].includes(phase))throw Error('登录步骤无效');if(this.login?.state==='waiting')throw Error('已有登录流程正在进行');
    this.config();const args=['-config',path.join(this.dir,'config.json'),'-no-browser'];
    if(phase==='codex')args.push('-codex-login');else{const files=this.authFiles();if(files.length!==1)throw Error('请先登录一个 Codex 账号');args.push('-siwc-bind',files[0]);}
    const session=this.login={phase,state:'waiting',url:null,error:null};const child=spawn(this.exe,args,{windowsHide:true,stdio:['ignore','pipe','pipe'],env:childEnvironment()});let pending='',succeeded=false;
    const read=chunk=>{pending=(pending+chunk.toString()).slice(-12000);const match=pending.match(/https:\/\/auth\.openai\.com\/[^\s]+/);if(match)session.url=match[0];if(phase==='codex'?pending.includes('Codex authentication successful!'):pending.includes('SIWC credentials bound and saved'))succeeded=true;};child.stdout.on('data',read);child.stderr.on('data',read);
    child.once('error',()=>{session.state='error';session.error='无法启动登录';});child.once('close',()=>{const status=this.status();session.state=succeeded&&(phase==='codex'?status.accounts>0:status.siwc)?'complete':'error';if(session.state==='error')session.error='登录未完成，请检查本机 1455 端口后重试';session.url=null;});
    for(let i=0;i<50&&session.state==='waiting'&&!session.url;i++)await new Promise(resolve=>setTimeout(resolve,100));return this.status();
  }
}
