import {refreshZcodeLocalAccount} from './zcodeDesktopRefresh.js';
import {readZcodeDesktopRefreshState,saveZcodeDesktopRefreshState,zcodeEntitlementBoundary} from './zcodeDesktopRefreshState.js';

let input='';for await(const chunk of process.stdin)input+=chunk;
try{
  const request=JSON.parse(input),boundary=zcodeEntitlementBoundary();
  const previous=await readZcodeDesktopRefreshState();
  // The caller's OS lease covers this read, local RPC and durable completion.
  // Older gateway processes may still have their former timer in memory.
  if(!request.force&&previous.boundary===boundary&&previous.completedAt&&previous.result?.startPlanSelectable===true&&previous.result?.target==='local-runtime'&&previous.result?.runtimeConfigVerified===true){
    process.stdout.write(JSON.stringify({ok:true,result:{...previous.result,cached:true}}));
  }else{
    const result:any=await refreshZcodeLocalAccount();
    await saveZcodeDesktopRefreshState({...previous,boundary:zcodeEntitlementBoundary(Date.parse(result.refreshedAt)),completedAt:Date.now(),retryAt:null,error:null,result});
    process.stdout.write(JSON.stringify({ok:true,result}));
  }
}
catch(error){const e=error as Error&{code?:string};process.stdout.write(JSON.stringify({ok:false,error:e.message,code:e.code}));process.exitCode=1;}
