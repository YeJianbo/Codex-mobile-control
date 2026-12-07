import fs from 'node:fs/promises';
import path from 'node:path';

const releases='https://github.com/YeJianbo/Codex-mobile-control-public/releases';
const endpoint='https://api.github.com/repos/YeJianbo/Codex-mobile-control-public/releases/latest';
const version=value=>typeof value==='string'?/^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim()):null;
const compare=(left,right)=>{for(let i=1;i<=3;i++){const difference=Number(left[i])-Number(right[i]);if(difference)return difference;}return 0;};

export class AppUpdate {
  constructor({root,fetchImpl=fetch,now=()=>Date.now()}={}){this.root=root;this.fetch=fetchImpl;this.now=now;this.cache=null;this.pending=null;}
  async check(refresh=false){
    if(!refresh&&this.cache&&this.now()-this.cache.time<3600000)return this.cache.value;
    if(this.pending)return this.pending;
    this.pending=(async()=>{
      let installed=null,bundled=null;
      try{installed=JSON.parse(await fs.readFile(path.join(this.root,'release.json'),'utf8')).version||null;}catch{}
      try{const manifest=JSON.parse(await fs.readFile(path.join(this.root,'gateway','public','downloads','android.json'),'utf8'));if(manifest.packageName==='com.localcodex.control')bundled=manifest.versionName||null;}catch{}
      const result={installedVersion:installed,bundledVersion:bundled,latestVersion:null,state:'unknown',url:releases,checkedAt:new Date(this.now()).toISOString(),error:null};
      try{
        const response=await this.fetch(endpoint,{headers:{'User-Agent':'Codex-mobile-control','Accept':'application/vnd.github+json'},signal:AbortSignal.timeout(8000),redirect:'error'});
        if(!response.ok)throw Error(`GitHub 返回 ${response.status}`);
        const release=await response.json(),latest=version(release.tag_name),local=version(installed);
        if(!latest)throw Error('发行版版本号无效');
        result.latestVersion=latest.slice(1).join('.');
        const bundleVersion=version(bundled),apkVersions=(Array.isArray(release.assets)?release.assets:[]).map(item=>typeof item?.name==='string'?/^Codex-Control-(\d+\.\d+\.\d+)\.apk$/i.exec(item.name)?.[1]:null).filter(Boolean);
        const releaseApk=apkVersions.length===1?version(apkVersions[0]):null;
        if(bundleVersion&&!releaseApk){result.error='公开版缺少可比较的手机安装包版本';}
        else if(bundleVersion&&compare(bundleVersion,releaseApk)>0){result.state='older';result.error=`公开版早于本机发布的手机安装包 ${bundled}`;}
        else if(local)result.state=compare(local,latest)<0?'available':'current';
        else result.error='未找到电脑安装包版本';
      }catch(error){result.error=error.message||'检查失败';}
      this.cache={time:this.now(),value:result};return result;
    })().finally(()=>{this.pending=null;});return this.pending;
  }
}
