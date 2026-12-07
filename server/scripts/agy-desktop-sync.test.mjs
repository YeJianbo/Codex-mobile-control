import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('desktop task count uses active commands in the latest native turn',async()=>{
 const {agyDesktopRunningTaskCount}=await import('../dist/services/agyDesktopSessions.js');
 const events=[
  {type:'turn.started'},
  {type:'tool.started',itemId:'old',toolName:'run_command',status:'running'},
  {type:'turn.completed'},
  {type:'turn.started'},
  {type:'tool.started',itemId:'done',toolName:'run_command',status:'running'},
  {type:'tool.completed',itemId:'done',status:'ok'},
  {type:'tool.started',itemId:'pending-read',toolName:'read_file',status:'running'},
  {type:'tool.started',itemId:'active',toolName:'run_command',status:'running'},
  {type:'message.delta',phase:'final_answer'},
 ];
 assert.equal(agyDesktopRunningTaskCount({thread:{status:'running'},events}),1);
 assert.equal(agyDesktopRunningTaskCount({thread:{status:'idle'},events}),0);
 assert.equal(agyDesktopRunningTaskCount({thread:{status:'running'},events},'idle'),0);
 assert.equal(agyDesktopRunningTaskCount({thread:{status:'running'},events:[...events,{type:'tool.completed',itemId:'active',status:'ok'}]}),0);
 // A repeated row for the same item must not double count, and a terminal turn
 // marker ahead of the cached "running" status must win.
 const repeated=[{type:'turn.started'},
  {type:'tool.started',itemId:'dup',toolName:'run_command',status:'running'},
  {type:'tool.started',itemId:'dup',toolName:'run_command',status:'running'}];
 assert.equal(agyDesktopRunningTaskCount({thread:{status:'running'},events:repeated}),1);
 assert.equal(agyDesktopRunningTaskCount({thread:{status:'running'},events:[...repeated,{type:'turn.completed',status:'completed'}]}),0);
});

test('desktop import preserves original recency, phone chats reload ahead, deleted mirrors unarchive',async()=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'agy-desktop-recency-'));
 process.env.CODEX_MOBILE_CONTROL_HOME=home;
 const {StateStore}=await import('../dist/services/stateStore.js');
 const store=new StateStore();let reloaded;
 try{
  await store.load();
  const phone=await store.upsertThread({id:'antigravity-phone',title:'phone'});
  await store.upsertThread({id:'antigravity-desktop',title:'desktop'});
  const times={createdAt:'2026-10-01T00:00:00.000Z',updatedAt:'2026-10-02T00:00:00.000Z'};
  await store.upsertThread({id:'antigravity-desktop',title:'desktop'},times);
  assert.equal(store.threads[0].id,phone.id);
  assert.equal(store.threads.find(t=>t.id==='antigravity-desktop').updatedAt,times.updatedAt);
  // 原生删除的桌面镜像：直接移除行且不进 hidden_threads，网关侧 meta 保留，
  // 同名原生会话重新出现时 watcher 仍可再导入（deleteThread 会永久归档）。
  await store.upsertThread({id:'antigravity-mirror',title:'mirror',status:'running'});
  store.writeAgentMeta('antigravity-mirror',{session:'keep'});
  await store.forgetNativeMirror('antigravity-mirror');
  assert.equal(store.threads.find(t=>t.id==='antigravity-mirror'),undefined);
  assert.equal(store.isThreadHidden('antigravity-mirror'),false);
  assert.ok(store.readAgentMeta('antigravity-mirror'));
  reloaded=new StateStore();await reloaded.load();
  assert.equal(reloaded.threads[0].id,phone.id);
  assert.equal(reloaded.threads.find(t=>t.id==='antigravity-mirror'),undefined);
  assert.equal(reloaded.isThreadHidden('antigravity-mirror'),false);
 }finally{reloaded?.close();store.close();await fs.rm(home,{recursive:true,force:true});}
});
