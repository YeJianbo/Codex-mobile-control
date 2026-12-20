// Read the daily Start Plan entitlement refresh result.
//
// The supervisor refreshes ZCode account entitlements and local catalogs at 23:00
// Beijing time and records the outcome in zcode-desktop-refresh.json. This
// script only reads that record; the supervisor owns the official account API
// and local runtime refresh.
//
//   node scripts/startplan-status.mjs [--json]
//
// Exit code 0 when today's 23:00 boundary is confirmed and Start Plan is
// selectable; exit 1 otherwise, with the reason on stdout.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const jsonOnly=process.argv.includes('--json');

const stateFile=path.join(
  process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),
  'codexmate','local-console','zcode-desktop-refresh.json',
);

/** Same boundary rule as the supervisor: the refresh window opens at 23:00 +08. */
function boundaryFor(now){
  const offset=8*3600000;
  const shifted=new Date(now+offset);
  const hours=shifted.getUTCHours();
  if(hours>=7&&hours<23)return null; // between 07:00 and 23:00 no refresh is due
  const midnight=Date.UTC(shifted.getUTCFullYear(),shifted.getUTCMonth(),shifted.getUTCDate());
  return midnight-offset+(hours<7?-3600000:23*3600000);
}

function readState(){
  try{
    return JSON.parse(fs.readFileSync(stateFile,'utf8'));
  }catch(error){
    if(error.code==='ENOENT')return null;
    throw error;
  }
}

const now=Date.now();
const state=readState();
const boundary=boundaryFor(now);
const ready=Boolean(
  state
  && boundary!==null
  && state.boundary===boundary
  && state.completedAt
  && state.result?.startPlanSelectable===true,
);

const report={
  ready,
  checkedAt:new Date(now).toISOString(),
  boundary:boundary===null?null:new Date(boundary).toISOString(),
  stateBoundary:state?.boundary?new Date(state.boundary).toISOString():null,
  completedAt:state?.completedAt?new Date(state.completedAt).toISOString():null,
  startPlanSelectable:state?.result?.startPlanSelectable??null,
  source:state?.result?.source??null,
  target:state?.result?.target??null,
  providerId:state?.result?.providerId??null,
  modelId:state?.result?.modelId??null,
  attempts:state?.attempts??null,
  lastError:state?.error??null,
  reason:ready
    ? null
    : boundary===null
      ? '当前不在 23:00–07:00 刷新窗口内'
      : !state
        ? '尚未产生刷新记录'
        : state.boundary!==boundary
          ? '今天的刷新尚未执行'
          : !state.completedAt
            ? `刷新未完成${state.error?`：${state.error}`:''}`
            : '本地运行时未确认 Start Plan 可用',
};

if(jsonOnly){
  process.stdout.write(JSON.stringify(report)+'\n');
}else{
  process.stdout.write(`ready: ${report.ready}\n`);
  for(const [key,value] of Object.entries(report)){
    if(key==='ready')continue;
    if(value!==null&&value!==undefined)process.stdout.write(`  ${key}: ${value}\n`);
  }
}

process.exitCode=ready?0:1;
