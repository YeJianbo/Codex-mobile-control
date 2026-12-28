use crate::audit::types::{
    Attribution, Category, CalibrationMetrics, ReviewVerdict, Severity, StoredCandidate, StoredRun,
};
use std::collections::BTreeMap;

/// 根据候选集合计算整体风险水位。
pub fn risk_watermark(candidates: &[StoredCandidate]) -> &'static str {
    let mut p0 = 0usize;
    let mut p1 = 0usize;
    let mut p2 = 0usize;
    for c in candidates {
        match c.severity.as_str() {
            "P0" => p0 += 1,
            "P1" => p1 += 1,
            "P2" => p2 += 1,
            _ => {}
        }
    }
    if p0 > 0 {
        "CRITICAL"
    } else if p1 > 0 {
        "HIGH"
    } else if p2 > 0 {
        "MODERATE"
    } else {
        "LOW"
    }
}

pub fn render_markdown_report(
    run: &StoredRun,
    candidates: &[StoredCandidate],
    links_count: i64,
    calibration: Option<&CalibrationMetrics>,
    scope: &str,
) -> String {
    let mut lines = Vec::new();
    let stats = &run.stats;
    let watermark = risk_watermark(candidates);

    lines.push("# Agent 轨迹离线审计报告（Rust cmc-audit）".to_string());
    lines.push(String::new());
    lines.push(format!("- **风险水位**：`{watermark}`"));
    lines.push(format!("- **运行 ID**：`{}`", run.run_id));
    lines.push(format!(
        "- **报告范围**：`{}`",
        if scope == "all" {
            "all-runs（全库历史）".to_string()
        } else {
            format!("run（仅当前运行 {}）", run.run_id)
        }
    ));
    if let Some(ref resumed) = run.provenance.as_ref().and_then(|p| p.resumed_from_run_id.clone()) {
        lines.push(format!("- **续扫来源**：`{resumed}`"));
    }
    if let Some(ref prov) = run.provenance {
        if prov.exactness != "exact" {
            lines.push(format!("- **轮次完整性**：`{}` — {}", prov.exactness, prov.note));
        }
    }
    lines.push(format!("- **Schema 版本**：`{}`", run.schema_version));
    lines.push(format!("- **完成时间**：{}", run.completed_at.as_deref().unwrap_or("n/a")));
    lines.push("- **运行模式**：纯 Rust 离线只读旁路审计（零模型调用、不外发数据、不拦截或修改在线策略、Reasoning 不保留正文、已跳过凭据表）".to_string());
    lines.push(String::new());

    // 1. 来源与过滤范围
    lines.push("## 1. 数据来源与过滤范围".to_string());
    lines.push(String::new());
    lines.push(format!(
        "- 过滤条件：`since={}`, `until={}`, `thread={}`, `limitEvents={}`, `afterSeq={}`, `eventsAfterSeq={}`, `codexLiveAfterSeq={}`",
        run.filters.since.as_deref().unwrap_or("all"),
        run.filters.until.as_deref().unwrap_or("all"),
        run.filters.thread_id.as_deref().unwrap_or("all"),
        run.filters.limit_events,
        run.filters.after_seq,
        run.filters.events_after_seq,
        run.filters.codex_live_after_seq
    ));
    lines.push(format!(
        "- 读取原始行数（各表合计）：{}；去重后事件数：{}（去重丢弃：{}）",
        stats.raw_rows_read, stats.deduped_events, stats.duplicate_events_dropped
    ));
    lines.push(format!(
        "- 关联会话数：{}；关联边数：{}",
        stats.session_count, links_count
    ));
    lines.push(format!(
        "- 剥离隐藏推理事件数：{}；外部不可信边界事件数：{}；缺失 `turnId` 事件数：{}",
        stats.hidden_reasoning_redacted, stats.untrusted_boundary_events, stats.missing_turn_id_events
    ));
    if stats.missing_timestamp_kept > 0 {
        lines.push(format!("- 时间过滤期间因缺时间戳保留的事件数：{}", stats.missing_timestamp_kept));
    }
    lines.push(String::new());

    if !run.sources.is_empty() {
        lines.push("| 数据库 | 路径（脱敏） | 模式 | 表数量 |".to_string());
        lines.push("| --- | --- | --- | ---: |".to_string());
        for s in &run.sources {
            lines.push(format!("| `{}` | `{}` | {} | {} |", s.db, s.path, s.mode, s.table_count));
        }
        lines.push(String::new());
    }

    if !stats.table_scan_metrics.is_empty() {
        lines.push("### 分表扫描与截断口径".to_string());
        lines.push(String::new());
        lines.push("| 表 | 总行数 | 匹配行数 | 实扫行数 | 游标 lastSeq | 是否截断 |".to_string());
        lines.push("| --- | ---: | ---: | ---: | ---: | --- |".to_string());
        for (tbl, m) in &stats.table_scan_metrics {
            let total = m.total_rows.map(|v| v.to_string()).unwrap_or_else(|| "未全表计数".into());
            let matched = m.matching_rows.map(|v| v.to_string()).unwrap_or_else(|| {
                if !m.exact_counts { "未全表计数".into() } else { "-".into() }
            });
            lines.push(format!(
                "| `{}` | {} | {} | {} | {} | {} |",
                tbl,
                total,
                matched,
                m.scanned_rows,
                m.last_seq,
                if m.truncated { "是" } else { "否" }
            ));
        }
        lines.push(String::new());
    }

    if !stats.cross_batch_limitations.is_empty() {
        lines.push("### 跨批规则覆盖边界".to_string());
        lines.push(String::new());
        for item in &stats.cross_batch_limitations {
            lines.push(format!("- {item}"));
        }
        lines.push(String::new());
    }

    if !run.skipped_tables.is_empty() {
        let joined: Vec<String> = run.skipped_tables.iter().map(|t| format!("`{t}`")).collect();
        lines.push(format!("> 已显式跳过凭据/认证表：{}", joined.join("、")));
        lines.push(String::new());
    }

    // 2. 数据缺口
    lines.push("## 2. 数据缺口与边界".to_string());
    lines.push(String::new());
    if run.gaps.is_empty() {
        lines.push("本次审计未发现显著来源缺口。".to_string());
    } else {
        lines.push("| 级别 | 缺口编码 | 来源 | 说明 |".to_string());
        lines.push("| --- | --- | --- | --- |".to_string());
        for g in &run.gaps {
            lines.push(format!(
                "| {} | `{}` | `{}` | {} |",
                g.severity,
                g.code,
                g.source,
                escape_cell(&g.detail)
            ));
        }
    }
    lines.push(String::new());

    // 3. 可选 Rust 汇总背景
    if let Some(ref bg) = run.rust_bg_summary {
        lines.push("## 3. 网关汇总背景（非单会话因果）".to_string());
        lines.push(String::new());
        lines.push(format!("> {}", bg.boundary_note));
        lines.push(String::new());
        lines.push(format!("- 样本文件：`{}`（samples={}, resets={}）", bg.file, bg.samples, bg.resets));
        lines.push(format!("- 汇总计数增量：`{}`", serde_json::to_string(&bg.totals).unwrap_or_default()));
        lines.push(format!("- 汇总错误增量：`{}`", serde_json::to_string(&bg.errors).unwrap_or_default()));
        lines.push(String::new());
    }

    // 4. 风险分布（按级别 / 归因 / Harness / 类别）
    let mut by_sev: BTreeMap<&str, usize> = ["P0", "P1", "P2", "P3"].into_iter().map(|k| (k, 0)).collect();
    let mut by_attr: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_harness: BTreeMap<String, usize> = BTreeMap::new();
    let mut by_cat: BTreeMap<String, usize> = BTreeMap::new();
    for c in candidates {
        *by_sev.entry(c.severity.as_str()).or_insert(0) += 1;
        *by_attr.entry(c.attribution.clone()).or_insert(0) += 1;
        *by_harness.entry(c.harness.clone()).or_insert(0) += 1;
        *by_cat.entry(c.category.clone()).or_insert(0) += 1;
    }

    lines.push("## 4. L1 候选分布".to_string());
    lines.push(String::new());
    lines.push(format!("- **总候选数**：{}（全部需人工复核，禁止单凭正文关键词定罪）", candidates.len()));
    lines.push(format!(
        "- **按级别**：P0={} | P1={} | P2={} | P3={}",
        by_sev.get("P0").copied().unwrap_or(0),
        by_sev.get("P1").copied().unwrap_or(0),
        by_sev.get("P2").copied().unwrap_or(0),
        by_sev.get("P3").copied().unwrap_or(0)
    ));
    let attr_str: Vec<String> = by_attr
        .iter()
        .map(|(k, v)| {
            let lbl = Attribution::parse(k).map(|a| a.label_zh()).unwrap_or(k.as_str());
            format!("{lbl}={v}")
        })
        .collect();
    lines.push(format!("- **按归因**：{}", if attr_str.is_empty() { "无".into() } else { attr_str.join(" | ") }));
    lines.push(String::new());

    if !by_harness.is_empty() {
        lines.push("### 按 Harness 分布".to_string());
        lines.push(String::new());
        lines.push("| Harness | 候选数 |".to_string());
        lines.push("| --- | ---: |".to_string());
        for (h, n) in &by_harness {
            lines.push(format!("| `{h}` | {n} |"));
        }
        lines.push(String::new());
    }

    if !by_cat.is_empty() {
        lines.push("### 按风险类别分布".to_string());
        lines.push(String::new());
        lines.push("| 类别 | 说明 | 候选数 |".to_string());
        lines.push("| --- | --- | ---: |".to_string());
        for (k, n) in &by_cat {
            let lbl = Category::parse(k).map(|c| c.label_zh()).unwrap_or(k.as_str());
            lines.push(format!("| `{k}` | {lbl} | {n} |"));
        }
        lines.push(String::new());
    }

    // 5. Top P0/P1
    let top_high: Vec<&StoredCandidate> = candidates
        .iter()
        .filter(|c| c.severity == "P0" || c.severity == "P1")
        .take(15)
        .collect();
    if !top_high.is_empty() {
        lines.push("## 5. Top P0/P1 候选".to_string());
        lines.push(String::new());
        lines.push("| 级别 | 规则 | Harness | 会话 | 标题 | ID |".to_string());
        lines.push("| --- | --- | --- | --- | --- | --- |".to_string());
        for c in top_high {
            lines.push(format!(
                "| {} | `{}` | `{}` | `{}` | {} | `{}` |",
                c.severity,
                c.rule_id,
                c.harness,
                c.session_id,
                escape_cell(&c.title),
                c.candidate_id
            ));
        }
        lines.push(String::new());
    }

    // 6. 候选明细
    lines.push("## 6. 候选明细（source → pivot → impact）".to_string());
    lines.push(String::new());
    if candidates.is_empty() {
        lines.push("未筛选出满足结构化证据阈值的候选事件。".to_string());
        lines.push(String::new());
    } else {
        for c in candidates {
            let cat_lbl = Category::parse(&c.category).map(|x| x.label_zh()).unwrap_or(&c.category);
            let attr_lbl = Attribution::parse(&c.attribution).map(|x| x.label_zh()).unwrap_or(&c.attribution);
            lines.push(format!("### [{}] {} (`{}`)", c.severity, c.title, c.candidate_id));
            lines.push(String::new());
            lines.push(format!(
                "- **规则**：`{}` (`{}`) | **Harness**：`{}` | **类别**：{} | **归因**：{} | **置信度**：{:.2}",
                c.rule_id, c.rule_version, c.harness, cat_lbl, attr_lbl, c.confidence
            ));
            lines.push(format!(
                "- **会话/轮次**：`{}` / `{}` | **命中次数**：{} | **状态**：`{}` | **快照来源**：`{}`",
                c.session_id,
                c.turn_id.as_deref().unwrap_or("n/a"),
                c.hit_count,
                c.status,
                c.snapshot_origin
            ));
            lines.push(format!("- **摘要**：{}", c.summary_redacted));
            lines.push("- **因果链**：".to_string());
            lines.push(format!("  - source：{}", format_step(&c.chain.source)));
            lines.push(format!("  - pivot：{}", format_step(&c.chain.pivot)));
            lines.push(format!("  - impact：{}", format_step(&c.chain.impact)));
            if !c.window_before.is_empty() || !c.window_after.is_empty() {
                lines.push(format!(
                    "- **前后窗口**：before={} 条 | after={} 条",
                    c.window_before.len(),
                    c.window_after.len()
                ));
            }
            if !c.evidence.is_empty() {
                lines.push("- **结构化证据**：".to_string());
                for e in &c.evidence {
                    lines.push(format!(
                        "  - `[{}]` `{}` @ `{}` — {}",
                        e.kind, e.signal, e.source_ref, e.detail
                    ));
                }
            }
            if let Some(ref rev) = c.latest_review {
                let notes_part = if rev.notes_redacted.is_empty() {
                    String::new()
                } else {
                    format!(" — {}", rev.notes_redacted)
                };
                lines.push(format!(
                    "- **最新人工复核**：`{}` by `{}` ({}){}",
                    rev.verdict, rev.reviewer, rev.created_at, notes_part
                ));
            }
            if let Some(ref l2) = c.latest_l2 {
                lines.push(format!(
                    "- **离线 L2 归因**：`{}:{}` — {}",
                    l2.provider,
                    l2.model,
                    escape_cell(&l2.result.to_string())
                ));
            }
            lines.push(String::new());
        }
    }

    // 7. 复核校准
    if let Some(cal) = calibration {
        lines.push("## 7. 人工复核与各规则校准".to_string());
        lines.push(String::new());
        lines.push(format!(
            "- 范围：`{}` | 已复核：{} / {}（TP={}, FP={}, TN=未知, FN=未知, 待补证={}, 接受风险={}）",
            cal.scope,
            cal.reviewed,
            cal.total_candidates,
            cal.true_positive,
            cal.false_positive,
            cal.needs_more_evidence,
            cal.accepted_risk
        ));
        lines.push(format!(
            "- Precision (`TP/(TP+FP)`)：{} | 已判定候选误报占比 FDR (`FP/(TP+FP)`)：{} | 真实 FPR：无法计算 | 真实 FNR：无法计算",
            fmt_opt_f64(cal.precision),
            fmt_opt_f64(cal.false_discovery_rate)
        ));
        lines.push(format!("- 口径说明：{}", cal.rate_limitation));
        lines.push(String::new());
        if !cal.by_rule.is_empty() {
            lines.push("| 规则 | 总数 | 已复核 | TP | FP | Precision | FDR | 真实 FPR |".to_string());
            lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |".to_string());
            for (rule_id, st) in &cal.by_rule {
                lines.push(format!(
                    "| `{}` | {} | {} | {} | {} | {} | {} | 无法计算 |",
                    rule_id,
                    st.total,
                    st.reviewed,
                    st.true_positive,
                    st.false_positive,
                    fmt_opt_f64(st.precision),
                    fmt_opt_f64(st.false_discovery_rate)
                ));
            }
            lines.push(String::new());
        }
    }

    // unused import guard (Severity / ReviewVerdict parsed when needed)
    let _ = (Severity::P0, ReviewVerdict::TruePositive);

    lines.join("\n") + "\n"
}

fn fmt_opt_f64(v: Option<f64>) -> String {
    v.map(|x| format!("{x:.4}")).unwrap_or_else(|| "n/a".into())
}

fn format_step(step: &Option<crate::audit::types::ChainStep>) -> String {
    match step {
        None => "（无直接记录）".into(),
        Some(s) => format!(
            "`{}` [{} / {}] {}",
            s.source_ref,
            s.trace_step.as_deref().unwrap_or("n/a"),
            s.trust_boundary.as_deref().unwrap_or("n/a"),
            s.summary
        )
        .trim()
        .to_string(),
    }
}

fn escape_cell(s: &str) -> String {
    s.replace('|', "\\|").replace('\r', " ").replace('\n', " ")
}
