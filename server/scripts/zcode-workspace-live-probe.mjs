// Live read-only probe: resolve real thread paths against the real shared
// ZCode backend status. Never spawns a session or a model request.
import assert from 'node:assert/strict';
import {resolveZcodeWorkspaceCwd} from '../src/services/zcodeRuntime.ts';

const cases=[
  'F:/Code/Codex-mobile-control/codex',      // failed task 007dcf26 projectPath (forward slashes)
  'F:\\Code\\Codex-mobile-control\\codex',   // same path, backslash form (thread record)
  'F:/Code/Codex-mobile-control',            // repo root (this thread zcode-fd20aca0)
  'D:/codex/project/2026-10-19/nx300m-mod',  // unrelated registered workspace (must stay)
  'E:/not-a-workspace',                      // unowned path (must stay)
];
const expected=[
  'F:\\Code\\Codex-mobile-control',
  'F:\\Code\\Codex-mobile-control',
  'F:\\Code\\Codex-mobile-control',
  'D:\\codex\\project\\2026-10-19\\nx300m-mod',
  'E:/not-a-workspace',
];
const results=[];
for(let index=0;index<cases.length;index++){
  const out=await resolveZcodeWorkspaceCwd(cases[index]);
  results.push({in:cases[index],out});
  assert.equal(out,expected[index],`case ${index}: ${cases[index]} -> ${out}`);
}
console.log(JSON.stringify({at:new Date().toISOString(),ok:true,results},null,1));
