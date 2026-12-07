import {agyPrice} from './agy-usage.mjs';

// AGY's local usage records do not contain account IDs. These are estimates
// from local activity between quota observations, not account billing data.
// Pools map to model families per the provider's own group membership: the
// native sample reads e.g. "Gemini Models — Models within this group:
// Gemini 4 Hydrogen, Gemini 3.8 Flash", so Hydrogen and the Flash/Pro models
// share the base pool while "Gemini 4 Argon" reports its own — base-pool
// consumption must not price an Argon window and the other way around.
const poolClass=value=>{
  const s=String(value||'');
  if(/argon/i.test(s))return 'argon';
  if(/gemini/i.test(s))return 'gemini';
  if(/claude|gpt/i.test(s))return 'other';
  return null;
};
const rowClass=row=>{
  const name=`${row.model||''} ${row.displayModel||''}`;
  // The orchestrator is AGY's internal router, not a billed model call.
  if(/\borchestrator\b/i.test(name))return 'ignored';
  return poolClass(name);
};
export function agyQuotaEstimates(points, accountId, readUsage) {
  const totals = new Map();
  const samples = points.filter(p => p.source === 'cli-live' && Number.isFinite(Date.parse(p.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const pairs=[];
  for (let i = 1; i < samples.length; i++) {
    const a=samples[i-1], b=samples[i], start=Date.parse(a.at), end=Date.parse(b.at);
    if (accountId && a.accountId===accountId && b.accountId===accountId && end>start && end-start<=2*3600000) pairs.push({a,b,start,end});
  }
  if (!pairs.length) return totals;
  // Read the local index once, not once per sample interval.
  const allRows=readUsage(pairs[0].start,pairs.at(-1).end).sort((a,b)=>a.time-b.time);
  let cursor=0;const seen=new Set();
  for (const {a,b,start,end} of pairs) {
    const usage = new Map(), rows=[];
    while(cursor<allRows.length && allRows[cursor].time<=start)cursor++;
    while(cursor<allRows.length && allRows[cursor].time<=end)rows.push(allRows[cursor++]);
    // Rows whose model cannot be pinned to a pool are kept out of every pool
    // sample, and the samples they may have fed are marked partial instead.
    // Usage rows carrying another account's ID never feed this account either.
    let unattributed=false,foreignAccount=false;
    for (const r of rows) {
      const id = r.messageId && JSON.stringify([r.model, r.messageId]);
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      if (accountId != null && r.accountId != null && r.accountId !== accountId) { foreignAccount = true; continue; }
      const klass = rowClass(r);
      if (klass === 'ignored') continue;
      if (!klass) { unattributed = true; continue; }
      if (!usage.has(klass)) usage.set(klass, []);
      usage.get(klass).push(r);
    }
    for (const before of a.windows || []) {
      const after = (b.windows || []).find(w => w.poolId && w.poolId === before.poolId && w.window === before.window && w.resetsAt === before.resetsAt);
      if (!after || !before.resetsAt) continue;
      const delta = before.remainingPercent - after.remainingPercent;
      if (!(delta > 0 && delta <= 100)) continue;
      const klass = poolClass(`${before.poolId} ${before.group||''} ${before.description||''}`);
      const usageRows = klass ? usage.get(klass) : null;
      if (!klass || !usageRows?.length) continue;
      const key = JSON.stringify([before.poolId, before.window, before.resetsAt]);
      const total = totals.get(key) || {percent: 0, tokens: 0, usd: 0, priced: 0, pricedTokens: 0, requests: 0, partial: false, intervals: 0};
      total.percent += delta; total.intervals++; total.requests += usageRows.length;
      total.partial ||= unattributed || foreignAccount;
      for (const row of usageRows) {
        const tokens = ['input', 'cached', 'cacheWrite', 'output'].reduce((n, k) => n + Math.max(0, Number(row[k]) || 0), 0);
        total.tokens += tokens;
        const price = agyPrice(row);
        if (price) { total.usd += price.usd; total.priced++; total.pricedTokens += tokens; total.partial ||= price.partial; }
        else total.partial = true;
      }
      totals.set(key, total);
    }
  }
  return totals;
}
