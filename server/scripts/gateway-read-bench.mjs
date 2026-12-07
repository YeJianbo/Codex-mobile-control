// Read-only benchmark for the live gateway's core read endpoints.
// Stages: cold single probe, hot loop at concurrency 1, then bounded 5/10.
// Heavy statistics endpoints never exceed concurrency 5 and run serialized.
// Aborts when /health fails or degrades badly; never writes to user indexes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';

const config=JSON.parse(fs.readFileSync(path.join(os.homedir(),'.codex-mobile-control','server.json'),'utf8'));
const ca=fs.readFileSync(config.https.certPath);
const get=p=>new Promise((resolve,reject)=>{
  const request=https.request({hostname:'127.0.0.1',port:config.port,path:p,headers:{Authorization:'Bearer '+config.token},ca,servername:'localhost',timeout:15000},response=>{
    const body=[];response.on('data',chunk=>body.push(chunk));
    response.on('end',()=>resolve({code:response.statusCode,bytes:Buffer.concat(body).length}));
  });
  request.on('timeout',()=>{request.destroy();reject(Error('timeout'));});
  request.on('error',reject);request.end();
});

const percentiles=(samples)=>{const sorted=[...samples].sort((a,b)=>a-b);const at=q=>sorted[Math.min(sorted.length-1,Math.floor(q*sorted.length))];return {n:sorted.length,p50:at(.5),p95:at(.95),max:sorted[sorted.length-1]};};

const endpoints=[
  {name:'health',path:'/health',light:true},
  {name:'threads',path:'/api/threads',light:true},
  {name:'models-catalog',path:'/api/models?agents=all&partial=1',light:true},
  {name:'model-capabilities',path:'/api/models/capabilities?model='+encodeURIComponent('pi::opencode/longcat-2.5-free'),light:true},
  {name:'stats-tokens',path:'/api/mobile-management/statistics/tokens?range=week',heavy:true},
  {name:'stats-activity',path:'/api/mobile-management/statistics/activity?range=week',heavy:true},
  {name:'stats-speed',path:'/api/mobile-management/statistics/speed?range=week',heavy:true},
  {name:'usage-requests',path:'/api/mobile-management/statistics/requests?range=week&limit=50',heavy:true},
];

async function stage(concurrency,endpoints,iterations){
  const results={};
  for(const endpoint of endpoints){
    const samples=[],failures=[];const deadline=Date.now()+30000;
    let done=0;
    while(done<iterations&&Date.now()<deadline){
      const batch=Math.min(concurrency,iterations-done);
      const outcomes=await Promise.all(Array.from({length:batch},async()=>{
        const at=Date.now();
        try{const result=await get(endpoint.path);return {ms:Date.now()-at,code:result.code};}
        catch(error){return {ms:Date.now()-at,error:error.message};}
      }));
      for(const outcome of outcomes){
        if(outcome.error||outcome.code!==200)failures.push(outcome.error||('HTTP '+outcome.code));
        else samples.push(outcome.ms);
      }
      done+=batch;
    }
    results[endpoint.name]={...(samples.length?percentiles(samples):{n:0}),failures:failures.length};
    if(failures.length>iterations/2)throw Error('端点失败过半，停止压测：'+endpoint.name+' '+JSON.stringify(failures.slice(0,3)));
  }
  return results;
}

const healthBefore=await get('/health');
if(healthBefore.code!==200)throw Error('压测前 /health 已不正常：HTTP '+healthBefore.code);
const report={at:new Date().toISOString(),cold:{},hot1:{},concurrent5:{},concurrent10:{}};
for(const endpoint of endpoints){
  const at=Date.now();
  try{const result=await get(endpoint.path);report.cold[endpoint.name]={firstMs:Date.now()-at,code:result.code,bytes:result.bytes};}
  catch(error){report.cold[endpoint.name]={error:error.message};}
}
report.hot1=await stage(1,endpoints,20);
report.concurrent5=await stage(5,endpoints.filter(row=>row.light),12);
report.concurrent5=await stage(5,endpoints.filter(row=>row.heavy),4);
report.concurrent10=await stage(10,endpoints.filter(row=>row.light),10);
const healthAfter=await get('/health');
report.healthAfter={code:healthAfter.code};
console.log(JSON.stringify(report,null,1));
