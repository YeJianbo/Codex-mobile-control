import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  GatewayGoalsService,
  buildGoalContinuePrompt,
  detectGoalMarker,
  nextGoalAction,
  toPublicGoal,
  usesGatewayGoal,
} from '../dist/services/gatewayGoals.js';

test('usesGatewayGoal enables managed goals for non-native CLI harnesses only', () => {
  for (const h of ['antigravity', 'claude', 'pi', 'opencode', 'grok']) {
    assert.equal(usesGatewayGoal(h), true, `${h} should use gateway goals`);
  }
  for (const h of ['codex', 'zcode', 'deepseek']) {
    assert.equal(usesGatewayGoal(h), false, `${h} keeps native goal path`);
  }
});

test('goal markers ignore commentary, superseded text and aborted turns',()=>{
  const msg={type:'message.delta',threadId:'x',turnId:'r',text:'[GOAL_DONE]\n'};
  const end={type:'turn.completed',threadId:'x',turnId:'r',status:'completed'};
  const more={...msg,text:'still running'};
  assert.equal(detectGoalMarker([{...msg,phase:'commentary'},more,end]),undefined);
  assert.equal(detectGoalMarker([msg,{...more,textSnapshot:true},end]),undefined);
  assert.equal(detectGoalMarker([msg,{...end,status:'interrupted'}]),undefined);
  assert.equal(detectGoalMarker([{...msg,itemId:'first'},{...more,itemId:'last'},end]),undefined);
  assert.equal(detectGoalMarker([{...msg,text:'[GOAL_'},{...msg,text:'DONE]'},end]),'done');
});

test('goal completion and blocking take priority at the round and expiry boundaries',()=>{
  for(const roundsUsed of [1,2,3])for(const now of [9,10,11])for(const marker of ['done','blocked',undefined]){
    const events=[{type:'message.delta',threadId:'x',text:marker?'[GOAL_'+marker.toUpperCase()+']':'more'},
      {type:'turn.completed',threadId:'x',status:'completed'}];
    assert.equal(nextGoalAction({roundsUsed,maxRounds:2,expiresAtMs:10},events,now),
      marker??(roundsUsed>=2||now>=10?'pause':'continue'));
  }
});

test('detectGoalMarker inspects only the latest completed turn', () => {
  const prevDone = [
    { type: 'user.message', threadId: 't1', turnId: 'r1', text: 'do work', createdAt: '2026-12-24T10:00:00Z' },
    { type: 'message.delta', threadId: 't1', turnId: 'r1', text: 'All finished\n[GOAL_DONE]', createdAt: '2026-12-24T10:00:05Z' },
    { type: 'turn.completed', threadId: 't1', turnId: 'r1', status: 'completed', createdAt: '2026-12-24T10:00:06Z' },
  ];
  assert.equal(detectGoalMarker(prevDone), 'done');

  const continued = [
    ...prevDone,
    { type: 'user.message', threadId: 't1', turnId: 'r2', text: 'next', createdAt: '2026-12-24T10:01:00Z' },
    { type: 'message.delta', threadId: 't1', turnId: 'r2', text: 'Still working on step 2', createdAt: '2026-12-24T10:01:05Z' },
    { type: 'turn.completed', threadId: 't1', turnId: 'r2', status: 'completed', createdAt: '2026-12-24T10:01:06Z' },
  ];
  assert.equal(detectGoalMarker(continued), undefined);

  const blocked = [
    ...continued,
    { type: 'user.message', threadId: 't1', turnId: 'r3', text: 'continue', createdAt: '2026-12-24T10:02:00Z' },
    { type: 'message.delta', threadId: 't1', turnId: 'r3', text: 'Missing API key\n[GOAL_BLOCKED]', createdAt: '2026-12-24T10:02:05Z' },
    { type: 'turn.completed', threadId: 't1', turnId: 'r3', status: 'completed', createdAt: '2026-12-24T10:02:06Z' },
  ];
  assert.equal(detectGoalMarker(blocked), 'blocked');
});

test('GatewayGoalsService persists in Rust gateway_goals table with idempotent round claiming', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gw-goals-'));
  const file = path.join(dir, 'state.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY)');
  db.close();
  const now = Date.now();
  try {
    const svc = new GatewayGoalsService(() => file);
    await svc.load();
    const saved = await svc.save('antigravity-test-1', { objective: '完成迁移并部署', maxRounds: 2, durationMs: 60_000 }, now);
    assert.equal(saved.status, 'active');
    assert.equal(saved.roundsUsed, 0);
    assert.ok(buildGoalContinuePrompt(saved).includes('第 1/2 轮'));
    assert.ok(buildGoalContinuePrompt(saved).includes('完成迁移并部署'));

    const pub = toPublicGoal(saved, now + 5000);
    assert.equal(pub.objective, '完成迁移并部署');
    assert.equal(pub.status, 'active');
    assert.equal(pub.timeUsedSeconds, 5);
    assert.equal(pub.tokenBudget, null);

    // 抢占第 1 轮成功，同一 requestId 重试幂等返回 false 不双扣
    assert.equal(await svc.claimRound('antigravity-test-1', saved.goalId, 'req-1', now + 1000), true);
    assert.equal(await svc.claimRound('antigravity-test-1', saved.goalId, 'req-1', now + 1001), false);
    assert.equal(svc.get('antigravity-test-1')?.roundsUsed, 1);

    // 抢占第 2 轮成功，第 3 轮超出 maxRounds 被拦截
    assert.equal(await svc.claimRound('antigravity-test-1', saved.goalId, 'req-2', now + 2000), true);
    assert.equal(await svc.claimRound('antigravity-test-1', saved.goalId, 'req-3', now + 3000), false);
    assert.equal(svc.get('antigravity-test-1')?.roundsUsed, 2);

    // 重启重新 load 保持持久化状态
    const restarted = new GatewayGoalsService(() => file);
    await restarted.load();
    const reloaded = restarted.get('antigravity-test-1');
    assert.equal(reloaded?.goalId, saved.goalId);
    assert.equal(reloaded?.roundsUsed, 2);
    assert.equal(reloaded?.status, 'active');

    await restarted.setStatus('antigravity-test-1', saved.goalId, 'complete', now + 4000);
    assert.equal(restarted.activeThreadIds().length, 0);
    assert.equal(restarted.activePublicGoals().size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
