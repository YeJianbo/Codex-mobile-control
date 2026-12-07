import path from 'node:path';
import {statSync} from 'node:fs';
import os from 'node:os';
import {runZcodeNativeTask} from './zcode-native-worker.mjs';

const nativeStamp=()=>['setting.json','credentials.json'].map(name=>{
  try{const stat=statSync(path.join(process.env.ZCODE_DATA_BASE_DIR||os.homedir(),'.zcode','v2',name));return stat.mtimeMs+':'+stat.size;}catch{return 'missing';}
}).join('|');

export class ZcodeQuota {
  constructor({read,now=()=>Date.now(),stamp=nativeStamp}={}){this.read=read||readNative;this.now=now;this.stamp=stamp;this.cached=[];this.until=0;this.pending=null;this.revision='';}
  async accounts(){if(this.pending)return this.pending;if(this.until>this.now()&&this.revision===this.stamp())return this.cached;return this.refresh();}
  refresh(){
    if(this.pending)return this.pending;
    const revision=this.stamp();
    this.pending=Promise.resolve().then(()=>this.read()).then(rows=>{
      // Keep a failed lane's last successful sample, without hiding the failure.
      const now=this.now();
      this.cached=rows.map(row=>{const old=this.cached.find(value=>value.id===row.id);
        const windows=(old?.windows||[]).filter(window=>row.plan!=='Start Plan'||!window.resetsAt||Date.parse(window.resetsAt)>now);
        return row.reason&&!row.pending&&windows.length?{...row,windows,updatedAt:old.updatedAt,stale:true}:row;});
      const nextGrant=Math.min(...rows.map(row=>Date.parse(row.availableAt)).filter(at=>at>now));
      this.revision=revision;
      this.until=Math.min(now+(rows.some(row=>row.reason&&!row.pending)?30000:300000),(Math.floor(now/300000)+1)*300000,nextGrant+1000);return this.cached;
    }).finally(()=>{this.pending=null;});
    return this.pending;
  }
}
// The console server must not import zcodeAccount: it decrypts credentials and
// reads ZCode's own data directory, and those handles used to survive for the
// life of the process. The whole read — config resolution included — happens in
// a one-shot worker that exits as soon as it answers.
async function readNative(){
  return runZcodeNativeTask({task:'quotas'});
}
