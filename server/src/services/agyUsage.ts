import type {execa} from 'execa';
import {agyProcess} from './agyProcess.js';
import {agentChildEnvironment} from './agentChildEnv.js';
import {agyCliIsolation} from './agyCliProfile.js';

type Window={name:string;durationMins:number|null;remainingPercent:number;resetsAt:number|null;family:'gemini'|'third-party'|undefined};
type Snapshot={windows:Window[];updatedAt:string|null;source:string;stale:boolean};
type AccountCache={cached:Snapshot;readAt:number;pending?:Promise<void>};
export function agyQuotaWindows(record:any):Window[]{
  if(record?.status!=='SUCCESS'||record?.command?.name!=='usage'||!Array.isArray(record.command.data?.groups))throw Error('AGY 未返回有效额度');
  return record.command.data.groups.flatMap((group:any)=>{
    const description=String(group.name||'')+' '+String(group.description||'');
    const family=/gemini/i.test(description)?'gemini':/claude|gpt/i.test(description)?'third-party':undefined;
    return (Array.isArray(group.buckets)?group.buckets:[]).flatMap((bucket:any)=>{
      const fraction=bucket.remaining_fraction;
      if(typeof fraction!=='number'||!Number.isFinite(fraction)||fraction<0||fraction>1)return [];
      const interval=/^(\d+)(m|h|d|w)$/.exec(bucket.window||'');
      const durationMins=bucket.window==='weekly'?10080:interval?Number(interval[1])*({m:1,h:60,d:1440,w:10080}[interval[2]]!):null;
      const reset=typeof bucket.reset_time==='string'?Date.parse(bucket.reset_time):NaN;
      return [{name:group.name||'Antigravity',durationMins,remainingPercent:fraction*100,resetsAt:Number.isFinite(reset)?Math.floor(reset/1000):null,family}];
    });
  });
}

export class AgyUsageReader {
  private accounts=new Map<string,AccountCache>();
  constructor(private command:()=>Promise<string>,private discover:typeof execa){}
  private account(model?:string){
    const isolation=agyCliIsolation(model),key=JSON.stringify([isolation.environment,isolation.revision]);
    let state=this.accounts.get(key);
    if(!state){state={cached:{windows:[],updatedAt:null,source:'antigravity',stale:true},readAt:0};this.accounts.set(key,state);}
    return state;
  }
  private refresh(state:AccountCache,model?:string){
    if(state.pending)return state.pending;
    state.pending=(async()=>{
      try{
        // A read-only slash command: no agent turn, conversation, or quota consumption.
        const target=agyProcess(await this.command(),['-p','/usage','--output-format','json']);
        // The quota belongs to whichever account the CLI actually authenticates
        // with, so the same CLI isolation environment as real turns applies here.
        const result=await this.discover(target.command,target.args,{timeout:30000,windowsHide:true,reject:false,env:agentChildEnvironment('antigravity',{},model)});
        if(result.exitCode!==0)throw Error('AGY 额度读取失败');
        const windows=agyQuotaWindows(JSON.parse(result.stdout));
        state.cached={windows,updatedAt:new Date().toISOString(),source:'antigravity',stale:false};
      }catch{state.cached={...state.cached,stale:true};}
      finally{state.readAt=Date.now();state.pending=undefined;}
    })();return state.pending;
  }
  warm(){void this.refresh(this.account());}
  async read(model?:string){
    const state=this.account(model);
    const expired=Date.now()-state.readAt>(state.cached.stale?30000:60000);
    if(expired){
      const pending=this.refresh(state,model);
      // Never hold the phone's usage request behind slow CLI startup.
      if(!state.cached.updatedAt){let timer:ReturnType<typeof setTimeout>|undefined;await Promise.race([pending,new Promise<void>(resolve=>{timer=setTimeout(resolve,1500);})]).finally(()=>clearTimeout(timer));}
    }
    const base=model?.replace(/^antigravity::(?:desktop\/|acp\/)?/,'')||'';
    const family=/^gemini[.-]/i.test(base)?'gemini':/^(?:claude[.-]|gpt[.-])/i.test(base)?'third-party':undefined;
    const matching=family?state.cached.windows.filter(w=>w.family===family):[];
    const windows=(matching.length?matching:state.cached.windows).map(({family,...window})=>window);
    return {...state.cached,windows,stale:state.cached.stale||Date.now()-state.readAt>60000};
  }
}
