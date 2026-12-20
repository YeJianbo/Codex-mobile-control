// 按「模型 + 供应商」汇总速度，替代原来按
// [model, provider, tier, effort, phase] 五元组分组的做法。
//
// 原分组把同一个模型按档位 / 思考强度 / 回复类型拆成多行，界面上看到的
// 是「gpt-6.2-sol」出现两次、速度还不一样，读起来像两个不同的东西。
// 按模型聚合后一行一个模型，档位与强度作为行内的细分标签保留，
// 展开仍能看到每个会话的明细。
//
// 聚合是加权：平均速度 = 总输出 Token ÷ 总耗时，不是各行速度的算术平均
// （短回复的快速度不会把长回复拖平）。
const speed = (row) => (row.durationMs > 0 ? (row.outputTokens / row.durationMs) * 1000 : null);

function percentile(values, p) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(ordered.length * p) - 1)];
}

// groups 是 tokenSpeedStats 已经算好的五元组分组，这里只做再上一层聚合。
export function groupSpeedByModel(groups) {
  const byModel = new Map();
  for (const group of groups || []) {
    const key = JSON.stringify([group.model ?? null, group.provider ?? null]);
    let row = byModel.get(key);
    if (!row) {
      row = {
        model: group.model ?? null,
        provider: group.provider ?? null,
        samples: 0,
        outputTokens: 0,
        durationMs: 0,
        sessionCount: 0,
        sessions: [],
        variants: [],
      };
      byModel.set(key, row);
    }
    row.samples += group.samples || 0;
    row.outputTokens += group.outputTokens || 0;
    row.durationMs += group.durationMs || 0;
    row.sessions.push(...(group.sessions || []));
    row.variants.push({
      tier: group.tier ?? null,
      effort: group.effort ?? null,
      phase: group.phase ?? null,
      samples: group.samples || 0,
      averageTPS: group.averageTPS ?? null,
      p50TPS: group.p50TPS ?? null,
    });
  }
  for (const row of byModel.values()) {
    // 同一个会话可能同时出现在多个档位下，按 id 去重并保留最近一次。
    const seen = new Set();
    row.sessions = row.sessions
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
      .filter((session) => {
        if (seen.has(session.id)) return false;
        seen.add(session.id);
        return true;
      });
    row.sessionCount = row.sessions.length;
    row.averageTPS = speed(row);
    const perSession = row.sessions.map((s) => s.averageTPS).filter((v) => typeof v === 'number' && Number.isFinite(v));
    row.p50TPS = percentile(perSession, 0.5);
  }
  return [...byModel.values()].sort((a, b) => b.outputTokens - a.outputTokens);
}
