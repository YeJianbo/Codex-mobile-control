import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {codexGoalSnapshot} from '../src/services/codexGoalSnapshot.ts';

test('goal snapshots come from the background lane and filter completed goals',async t=>{
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'cmc-goal-snapshot-'));
 const previous=process.env.CODEX_HOME;
 process.env.CODEX_HOME=home;
 t.after(async()=>{
   if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;
   await fs.rm(home,{recursive:true,force:true});
 });
 const db=new DatabaseSync(path.join(home,'goals_1.sqlite'));
 db.exec('CREATE TABLE thread_goals(thread_id TEXT,objective TEXT,status TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,goal_id TEXT,created_at_ms INTEGER,updated_at_ms INTEGER)');
 const put=db.prepare('INSERT INTO thread_goals VALUES(?,?,?,?,?,?,?,?,?)');
 put.run('thread-a','修复统计','active',1000,120,60,'g1',1,2);
 put.run('thread-b','已结束目标','complete',null,900,null,'g2',1,3);
 db.close();
 // Cold: nothing cached yet, the answer stays valid while the read runs off-thread.
 assert.deepEqual([...codexGoalSnapshot.goals()],[]);
 const snapshot=await codexGoalSnapshot.refresh();
 assert.equal(snapshot?.get('thread-a')?.objective,'修复统计');
 assert.equal(snapshot?.get('thread-a')?.tokensUsed,120);
 assert.equal(snapshot?.get('thread-a')?.timeUsedSeconds,60);
 assert.equal(snapshot?.has('thread-b'),true,'the snapshot itself holds every row');
 const goals=codexGoalSnapshot.goals();
 assert.ok(goals.has('thread-a'));
 assert.equal(goals.has('thread-b'),false,'completed goals must be filtered out of live goal answers');
 // A TTL refresh that reads identical goals keeps the same Map identity, so
 // the sidebar delta fast path is not invalidated by the refresh alone; a
 // real content change publishes a new identity.
 const firstSnapshot=codexGoalSnapshot.snapshot();
 await codexGoalSnapshot.refresh();
 assert.equal(codexGoalSnapshot.snapshot(),firstSnapshot,'unchanged goals keep snapshot identity across TTL refreshes');
 const db2=new DatabaseSync(path.join(home,'goals_1.sqlite'));
 db2.prepare("UPDATE thread_goals SET tokens_used=121 WHERE thread_id='thread-a'").run();
 db2.close();
 await codexGoalSnapshot.refresh();
 assert.notEqual(codexGoalSnapshot.snapshot(),firstSnapshot,'changed goals publish a new snapshot identity');
 assert.equal(codexGoalSnapshot.snapshot()?.get('thread-a')?.tokensUsed,121);
 // Replacing the whole database file is picked up by the next single-thread read.
 // Single-thread reads go through Rust per call (a persistent handle would block
 // Codex replacing its own database file on Windows); the hot paths use the
 // background snapshot service above instead.
 await fs.rm(path.join(home,'goals_1.sqlite'));
 const replaced=new DatabaseSync(path.join(home,'goals_1.sqlite'));
 replaced.exec('CREATE TABLE thread_goals(thread_id TEXT,objective TEXT,status TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,goal_id TEXT,created_at_ms INTEGER,updated_at_ms INTEGER)');
 replaced.prepare('INSERT INTO thread_goals VALUES(?,?,?,?,?,?,?,?,?)').run('thread-z','replaced','active',null,7,null,'g9',1,2);
 replaced.close();
 assert.equal((await codexGoalSnapshot.forEdit('thread-z'))?.tokensUsed,7);
 assert.equal(await codexGoalSnapshot.forEdit('thread-a'),undefined,'the replaced file fully replaces the cached rows');
 // A database that Codex deletes must not keep serving stale goals.
 await fs.rm(path.join(home,'goals_1.sqlite'));
 const degraded=await codexGoalSnapshot.refresh();
 assert.ok(degraded===null||degraded.size===0,'deleting the database clears or fails the snapshot');
 assert.equal(codexGoalSnapshot.goals().has('thread-a'),false,'a missing database clears the snapshot');
});
