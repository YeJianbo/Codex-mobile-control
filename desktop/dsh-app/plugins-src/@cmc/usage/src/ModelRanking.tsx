// @cmc/usage — 模型排行（ModelRanking）。
//
// 只消费父组件传入的当前 /tokens 响应，不发网络请求：排名基底是
// data.models（跨来源聚合后的唯一行），不把 data.modelDetails 逐来源
// 重复排行；展开行再按 modelKey 匹配 data.modelDetails 分来源明细。
// records 字段一律标「记录数」；本组件不渲染费用字段。
// 格式化辅助从 ./Statistics 导入（父会话导出），样式复用 cmc-stat-* 类。
import * as React from 'react';
import {
  cacheHitRate,
  fmtCount,
  fmtInt,
  fmtPercent1,
  modelKey,
  providerDisplay,
  shortModelName,
  sourceLabel,
} from './Statistics';

export type ModelRankingProps = {
  /** 当前 /tokens 响应（any 透传网关投影，只读 models/modelDetails/coverage）。 */
  data: any;
  /** 当前来源筛选（all 表示全部来源）。 */
  source: string;
  /** 查看调用明细：传原始模型 ID 与来源（全部来源传 'all'）。 */
  onCalls: (modelId: string, source: string) => void;
  /** 速度汇总索引：modelKey(小写短名) -> Token/s，仅 Codex 明细行展示。 */
  tpsIndex: Map<string, number>;
};

type Row = Record<string, any>;
const asRow = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
const asRows = (v: unknown): Row[] => (Array.isArray(v) ? v.map(asRow) : []);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const strOrEmpty = (v: unknown): string => (typeof v === 'string' && v !== 'null' ? v : '');

const SORTS: Array<[string, string]> = [
  ['total', '总 Token'],
  ['records', '记录数'],
  ['output', '输出'],
  ['reasoning', '推理'],
];

function displayModelName(rawId: string): { name: string; harnessHint: string } {
  const full = shortModelName(rawId || '未记录模型');
  const at = full.indexOf(' · ');
  return at >= 0
    ? { name: full.slice(at + 3), harnessHint: full.slice(0, at) }
    : { name: full, harnessHint: '' };
}

function providersOf(row: Row, sourceForAccount: string, harnesses: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of strOrEmpty(row.provider).split('、')) {
    const label = providerDisplay(part, sourceForAccount);
    if (!label || seen.has(label.toLowerCase())) continue;
    if (harnesses.some((h) => h.toLowerCase() === label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    out.push(label);
  }
  return out;
}

function sourcesOf(row: Row): string[] {
  return (Array.isArray(row.sources) ? row.sources : []).map(String).filter(Boolean);
}

function DetailMetric({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div className="cmc-stat-metric-label">{label}</div>
      <div style={{ fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }}>{value}</div>
    </div>
  );
}

export function ModelRanking({ data, source, onCalls, tpsIndex }: ModelRankingProps) {
  const [sortBy, setSortBy] = React.useState('total');
  const [query, setQuery] = React.useState('');
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>({});

  const root = asRow(data);
  const models = asRows(root.models);
  const details = asRows(root.modelDetails);
  const coverage = asRow(root.coverage);

  const grandTotal = models.reduce((sum, r) => sum + (numOrNull(r[sortBy]) ?? 0), 0);

  const detailsByKey = React.useMemo(() => {
    const map = new Map<string, Row[]>();
    for (const row of details) {
      const key = modelKey(strOrEmpty(row.id));
      if (!key) continue;
      const list = map.get(key) || [];
      list.push(row);
      map.set(key, list);
    }
    for (const list of map.values()) list.sort((a, b) => (numOrNull(b.total) ?? 0) - (numOrNull(a.total) ?? 0));
    return map;
  }, [details]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = models.filter((row) => {
      if (!q) return true;
      const { name, harnessHint } = displayModelName(strOrEmpty(row.id));
      const haystack = [
        strOrEmpty(row.id),
        name,
        harnessHint,
        strOrEmpty(row.provider),
        ...sourcesOf(row).map((s) => sourceLabel(s)),
        ...(source && source !== 'all' ? [sourceLabel(source)] : []),
      ].join(' ').toLowerCase();
      return haystack.includes(q);
    });
    const metric = (r: Row): number => numOrNull(r[sortBy]) ?? 0;
    return rows.sort((a, b) => metric(b) - metric(a));
  }, [models, query, sortBy, source]);

  const maxMetric = React.useMemo(
    () => Math.max(1, ...filtered.map((r) => numOrNull(r[sortBy]) ?? 0)),
    [filtered, sortBy],
  );

  const toggle = (key: string): void => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));

  const openCalls = (modelId: string, callSource: string): void => {
    if (typeof onCalls === 'function' && modelId) onCalls(modelId, callSource);
  };

  if (coverage.available === false) {
    return (
      <div className="cmc-stat-card">
        <div className="cmc-stat-muted">本机尚未发现此来源的用量数据库</div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', minWidth: 0 }}>
        <label className="cmc-stat-field" style={{ flex: '1 1 160px' }}>
          搜索模型
          <input
            value={query}
            type="search"
            placeholder="模型名、来源或提供商"
            aria-label="搜索模型"
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <div style={{ flex: '0 1 auto', minWidth: 0 }} role="group" aria-label="排序方式">
          <div className="cmc-stat-seg">
            {SORTS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={sortBy === value ? 'true' : 'false'}
                onClick={() => { if (value !== sortBy) setSortBy(value); }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {!models.length ? (
        <div className="cmc-stat-card">
          <div className="cmc-stat-muted">当前范围暂无模型记录</div>
        </div>
      ) : !filtered.length ? (
        <div className="cmc-stat-card">
          <div className="cmc-stat-muted">没有匹配「{query.trim()}」的模型</div>
        </div>
      ) : (
        filtered.map((model, index) => {
          const rawId = strOrEmpty(model.id);
          const { name, harnessHint } = displayModelName(rawId);
          const key = modelKey(rawId) || rawId || String(index);
          const isOpen = expanded[key] === true;

          const modelSources = sourcesOf(model);
          const harnesses = [...new Set([
            ...modelSources.filter((s) => s !== 'all').map((s) => sourceLabel(s)),
            ...(harnessHint && !modelSources.length ? [harnessHint] : []),
            ...(source && source !== 'all' && !modelSources.length ? [sourceLabel(source)] : []),
          ])];
          const providers = providersOf(model, '', harnesses);
          const barValue = numOrNull(model[sortBy]) ?? 0;
          const share = grandTotal > 0 ? fmtPercent1((barValue / grandTotal) * 100) : '—';
          const canQuery = Boolean(rawId && rawId !== '未记录模型' && rawId !== 'unknown');
          const barPct = Math.min(100, (barValue / maxMetric) * 100);

          const aggTps = modelSources.length === 1 && modelSources[0] === 'codex'
            ? tpsIndex?.get(key)
            : source === 'codex' && !modelSources.length
              ? tpsIndex?.get(key)
              : undefined;

          const meta = [
            sortBy === 'records' ? fmtCount(model.total) + ' Token' : fmtInt(model.records) + ' 条记录',
            `命中 ${cacheHitRate(model.input, model.cached)}`,
            aggTps != null ? `TPS ${aggTps.toFixed(1)}` : '',
          ].filter(Boolean).join(' · ');

          // 分来源明细：优先 modelDetails 同模型行；无则用聚合行自身作单来源明细。
          const matched = detailsByKey.get(key);
          const detailRows: Array<{ row: Row; detailSource: string }> = matched?.length
            ? matched.map((row) => ({ row, detailSource: sourcesOf(row)[0] || source || 'all' }))
            : [{
              row: model,
              detailSource: modelSources.length === 1 ? modelSources[0] : source && source !== 'all' ? source : modelSources[0] || 'all',
            }];

          return (
            <section key={`${rawId || name}-${index}`} className="cmc-stat-card">
              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => toggle(key)}
                style={{ display: 'block', width: '100%', textAlign: 'left', border: 0, background: 'transparent', color: 'inherit', padding: 0, cursor: 'pointer' }}
              >
                <div className="cmc-stat-rowline" style={{ alignItems: 'flex-start' }}>
                  <span style={{ flex: 'none', width: 24, textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-tertiary,inherit)' }}>{index + 1}</span>
                  <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                    <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{name}</div>
                    {harnesses.length || providers.length ? (
                      <div className="cmc-stat-muted">
                        {[harnesses.join(' · '), providers.join(' · ')].filter(Boolean).join(' · ')}
                      </div>
                    ) : null}
                  </div>
                  <div style={{ flex: 'none', textAlign: 'right' }}>
                    <div style={{ fontSize: 18, fontWeight: 600, fontVariantNumeric: 'tabular-nums', lineHeight: 1.25 }}>{sortBy === 'records' ? fmtInt(barValue) : fmtCount(barValue)}</div>
                    <div className="cmc-stat-muted" style={{ fontSize: 11 }}>{SORTS.find(([id]) => id === sortBy)?.[1]} · {share}</div>
                  </div>
                  <span aria-hidden="true" style={{ flex: 'none', color: 'var(--dsw-alias-label-tertiary,inherit)' }}>{isOpen ? '▴' : '▾'}</span>
                </div>
              </button>

              <div className="cmc-stat-bar" style={{ marginTop: 6 }} aria-hidden="true">
                <i style={{ width: `${barPct.toFixed(1)}%` }} />
              </div>
              <div className="cmc-stat-muted" style={{ marginTop: 6 }}>{meta}</div>

              {isOpen ? (
                <div style={{ marginTop: 10 }}>
                  <div className="cmc-stat-rowline" style={{ flexWrap: 'wrap' }}>
                    <span style={{ flex: '1 1 auto', fontWeight: 600 }}>分来源用量</span>
                    {detailRows.length > 1 && canQuery && <button type="button" className="cmc-stat-btn" onClick={() => openCalls(rawId, 'all')}>
                      全部来源调用
                    </button>}
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                    {detailRows.map(({ row, detailSource }, di) => {
                      const label = sourceLabel(detailSource);
                      const detailProviders = providersOf(row, label, [label]);
                      const dTotal = numOrNull(row.total);
                      const dTps = detailSource === 'codex' ? tpsIndex?.get(modelKey(strOrEmpty(row.id))) : undefined;
                      const detailId = strOrEmpty(row.id) || rawId;
                      return (
                        <div
                          key={`${detailSource}-${detailId}-${di}`}
                          style={{
                            padding: '8px 10px',
                            border: '1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))',
                            borderRadius: 8,
                            background: 'color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 8%,transparent)',
                            minWidth: 0,
                          }}
                        >
                          <div className="cmc-stat-rowline">
                            <span style={{ flex: '1 1 auto', minWidth: 0, fontWeight: 600, overflowWrap: 'anywhere' }}>{label}</span>
                            <b style={{ flex: 'none', fontVariantNumeric: 'tabular-nums' }}>{fmtCount(dTotal)} Token</b>
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0,1fr))', gap: '6px 14px', marginTop: 8 }}>
                            <DetailMetric label="记录数" value={fmtInt(row.records)} />
                            <DetailMetric label="命中" value={cacheHitRate(row.input, row.cached)} />
                            <DetailMetric label="输入" value={fmtCount(row.input)} />
                            <DetailMetric label="输出" value={fmtCount(row.output)} />
                            <DetailMetric label="推理" value={fmtCount(row.reasoning)} />
                            <DetailMetric label="缓存读取" value={fmtCount(row.cached)} />
                            <DetailMetric label="缓存写入" value={fmtCount(row.cacheWrite)} />
                            <DetailMetric label="提供商" value={detailProviders.length ? detailProviders.join(' · ') : '—'} />
                            {dTps != null ? <DetailMetric label="TPS" value={dTps.toFixed(1)} /> : null}
                          </div>
                          <div style={{ marginTop: 8 }}>
                            <button type="button" className="cmc-stat-btn" disabled={!canQuery} onClick={() => openCalls(detailId, detailSource)}>
                              {detailRows.length > 1 ? '只看' + label + '调用' : '查看调用明细'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </section>
          );
        })
      )}
    </div>
  );
}

export default ModelRanking;
