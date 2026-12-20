import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const isolatedMobileHome = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-switches-home-'));
process.env.CODEX_MOBILE_CONTROL_HOME = isolatedMobileHome;
const {enumerateHarnesses,harnessEnabled,harnessEnabledMap,protectedHarnesses,setHarnessEnabled,writeHarnessSwitchMirror}=await import('../src/harnesses/switches.ts');
const {createHarnessSwitchReader,disabledQuotaSources}=await import('../../components/local-console/src/harness-switches.mjs');

const config=()=>({host:'0.0.0.0',port:38457,token:'t',projectRoots:[]});

test('every harness defaults to enabled and codex cannot be switched off',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-switches-'));
  const previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  t.after(async()=>{if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await fs.rm(home,{recursive:true,force:true});});
  const value=config();
  const rows=enumerateHarnesses(value);
  assert.equal(rows.length,11);
  assert(rows.every(row=>row.enabled));
  assert.equal(rows.find(row=>row.agent==='codex').protected,true);
  assert.equal(protectedHarnesses.has('codex'),true);
  assert.equal(harnessEnabled(value,'zcode'),true);
  assert.deepEqual(harnessEnabledMap(value),Object.fromEntries(rows.map(row=>[row.agent,true])));
  await assert.rejects(()=>setHarnessEnabled(value,'codex',false),/不能关闭/);
  assert.equal(harnessEnabled(value,'codex'),true);
});

test('a stored switch persists, mirrors to the shared directory, and reaches the console reader',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-switches-'));
  const previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  t.after(async()=>{if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await fs.rm(home,{recursive:true,force:true});});
  const value=config();
  const rows=await setHarnessEnabled(value,'zcode',false);
  assert.equal(rows.find(row=>row.agent==='zcode').enabled,false);
  assert.equal(harnessEnabled(value,'zcode'),false);
  assert.equal(harnessEnabled(value,'claude'),true);
  const mirror=JSON.parse(await fs.readFile(path.join(home,'codexmate','local-console','harness-switches.json'),'utf8'));
  assert.equal(mirror.harnesses.zcode,false);
  assert.equal(mirror.harnesses.codex,true);
  // The console reads the mirror, not the gateway's private config.
  const reader=createHarnessSwitchReader({file:path.join(home,'codexmate','local-console','harness-switches.json'),ttlMs:0});
  assert.deepEqual([...reader.disabled()],['zcode']);
  assert.deepEqual([...disabledQuotaSources(reader.disabled())],['zcode']);
  await setHarnessEnabled(value,'zcode',true);
  reader.invalidate();
  assert.equal(reader.disabled().size,0);
});

test('a missing or malformed mirror never disables a harness',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-switches-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const missing=createHarnessSwitchReader({file:path.join(home,'absent.json'),ttlMs:0});
  assert.equal(missing.disabled().size,0);
  const file=path.join(home,'broken.json');
  await fs.writeFile(file,'{"harnesses":["zcode"]}');
  assert.equal(createHarnessSwitchReader({file,ttlMs:0}).disabled().size,0);
  await fs.writeFile(file,'not json');
  assert.equal(createHarnessSwitchReader({file,ttlMs:0}).disabled().size,0);
  // `ecnu` is a billing account, so it never maps to a switch.
  assert.equal(disabledQuotaSources(new Set(['ecnu'])).has('ecnu'),false);
});

test('the mirror is rewritten atomically and contains every switch',async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'harness-switches-'));
  const previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=home;
  t.after(async()=>{if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await fs.rm(home,{recursive:true,force:true});});
  const value=config();
  value.harnesses={claude:false,opencode:false};
  await writeHarnessSwitchMirror(value);
  const file=path.join(home,'codexmate','local-console','harness-switches.json');
  const parsed=JSON.parse(await fs.readFile(file,'utf8'));
  assert.equal(parsed.harnesses.claude,false);
  assert.equal(parsed.harnesses.opencode,false);
  assert.equal(parsed.harnesses.zcode,true);
  assert(Number.isFinite(Date.parse(parsed.updatedAt)));
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter(name=>name.endsWith('.tmp')),[]);
});
