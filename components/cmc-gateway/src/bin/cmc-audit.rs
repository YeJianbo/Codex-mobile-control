use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process;

#[path = "../audit/mod.rs"]
mod audit;

use audit::judge::{export_l2_packets, import_l2_results_from_jsonl};
use audit::normalizer::{inspect_continuation_context, load_audit_sources, now_iso_utc, LoadOptions};
use audit::path_guard::{
    assert_safe_audit_db_target, assert_safe_text_export_target, assert_writable_target_safe,
    collect_protected_sources, ProtectedEntry,
};
use audit::report::render_markdown_report;
use audit::rules::run_l1_rules;
use audit::store::AuditStore;
use audit::types::{Attribution, CandidateFilter, ReviewVerdict, Severity};
use serde_json::json;

struct ParsedArgs {
    command: String,
    positionals: Vec<String>,
    flags: HashMap<String, String>,
    bool_flags: Vec<String>,
}

fn parse_args(args: &[String]) -> ParsedArgs {
    let mut positionals = Vec::new();
    let mut flags = HashMap::new();
    let mut bool_flags = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let tok = &args[i];
        if !tok.starts_with("--") {
            positionals.push(tok.clone());
            i += 1;
            continue;
        }
        let body = &tok[2..];
        if let Some((k, v)) = body.split_once('=') {
            flags.insert(k.to_string(), v.to_string());
            i += 1;
            continue;
        }
        let next = args.get(i + 1);
        if let Some(val) = next {
            if !val.starts_with("--") && !is_known_bool_flag(body) {
                flags.insert(body.to_string(), val.clone());
                i += 2;
                continue;
            }
        }
        bool_flags.push(body.to_string());
        i += 1;
    }
    let command = positionals
        .first()
        .cloned()
        .unwrap_or_else(|| "help".to_string());
    let rest = if positionals.is_empty() {
        Vec::new()
    } else {
        positionals[1..].to_vec()
    };
    ParsedArgs {
        command,
        positionals: rest,
        flags,
        bool_flags,
    }
}

fn is_known_bool_flag(name: &str) -> bool {
    matches!(
        name,
        "help" | "no-codex-live" | "exact-counts" | "all-runs" | "latest-run"
    )
}

fn has_flag(parsed: &ParsedArgs, name: &str) -> bool {
    parsed.bool_flags.iter().any(|f| f == name) || parsed.flags.contains_key(name)
}

fn default_data_dir() -> PathBuf {
    if let Ok(env) = std::env::var("CODEX_MOBILE_CONTROL_HOME") {
        if !env.trim().is_empty() {
            return PathBuf::from(env);
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        return PathBuf::from(home).join(".codex-mobile-control");
    }
    PathBuf::from(".codex-mobile-control")
}

fn require_flag<'a>(parsed: &'a ParsedArgs, name: &str) -> Result<&'a str, String> {
    parsed
        .flags
        .get(name)
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("缺少必填参数: --{name}"))
}

fn print_help() {
    println!(
        "cmc-audit — Agent 轨迹离线审计 CLI（纯 Rust / 零模型调用 / 只读旁路）

子命令:
  scan        只读扫描源数据库并写入独立 audit.sqlite，可选生成脱敏 Markdown 报告
              --state <db> | --data-dir <dir> [--cross-db <db>] [--artifacts-db <db>] [--receipts-db <db>]
              --audit-db <audit.db> [--report <out.md>] [--since <iso>] [--until <iso>] [--thread <id>]
              [--limit-events <n>] [--after-seq <n>] [--events-after-seq <n>] [--codex-live-after-seq <n>]
              [--resume-from <runId>] [--exact-counts] [--no-codex-live] [--rust-samples <ndjson>] [--format json|md]
  label       快捷人工标注: label --audit-db <audit.db> <candidateId> tp|fp [--severity P0-P3] [--attribution <attr>] [--notes <text>]
  review      完整人工复核: review --audit-db <audit.db> --candidate <id> --verdict true_positive|false_positive|needs_more_evidence|accepted_risk
  report      生成脱敏报告: report --audit-db <audit.db> [--run-id <id> | --all-runs] [--data-dir <dir>] [--out <out.md>]
  list        列出候选:     list --audit-db <audit.db> [--run-id <id> | --latest-run] [--session <id>] [--severity P0-P3] [--category <cat>] [--format json|text]
  calibrate   复核校准:     calibrate --audit-db <audit.db> [--run-id <id> | --latest-run] [--format json|md]
  export-l2   导出证据包:   export-l2 --audit-db <audit.db> --out <packets.jsonl> [--run-id <id> | --all-runs] [--data-dir <dir>]
  import-l2   回导离线 L2:  import-l2 --audit-db <audit.db> --in <results.jsonl> [--provider <name>] [--model <name>]"
    );
}

fn default_protected_entries(extra: Vec<ProtectedEntry>) -> Vec<ProtectedEntry> {
    let ddir = default_data_dir();
    let mut entries = collect_protected_sources(Some(&ddir), None, None, None, None, None, None);
    entries.extend(extra);
    entries
}

fn run_cli(args: &[String]) -> Result<i32, String> {
    let parsed = parse_args(args);
    if parsed.command == "help" || has_flag(&parsed, "help") {
        print_help();
        return Ok(0);
    }

    match parsed.command.as_str() {
        "scan" => {
            if let Some(l2) = parsed.flags.get("l2") {
                if l2 != "none" {
                    return Err("scan 默认仅支持 --l2 none（零模型调用）；离线 L2 请用 export-l2 / import-l2".into());
                }
            }
            let state_opt = parsed.flags.get("state").or_else(|| parsed.flags.get("state-db")).map(PathBuf::from);
            let data_dir_opt = parsed
                .flags
                .get("data-dir")
                .map(PathBuf::from)
                .or_else(|| state_opt.as_ref().and_then(|p| p.parent().map(PathBuf::from)))
                .or_else(|| Some(default_data_dir()));
            let cross_opt = parsed.flags.get("cross-db").map(PathBuf::from);
            let artifacts_opt = parsed.flags.get("artifacts-db").map(PathBuf::from);
            let receipts_opt = parsed.flags.get("receipts-db").map(PathBuf::from);
            let dag_opt = parsed.flags.get("dag-db").map(PathBuf::from);
            let rust_samples_opt = parsed.flags.get("rust-samples").map(PathBuf::from);

            let audit_db = parsed
                .flags
                .get("audit-db")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("audit.sqlite"));
            let report_out = parsed.flags.get("report").map(PathBuf::from);

            let mut protected = collect_protected_sources(
                data_dir_opt.as_deref(),
                state_opt.as_deref(),
                cross_opt.as_deref(),
                artifacts_opt.as_deref(),
                receipts_opt.as_deref(),
                dag_opt.as_deref(),
                rust_samples_opt.as_deref(),
            );
            let default_dir = default_data_dir();
            protected.extend(collect_protected_sources(
                Some(&default_dir),
                None,
                None,
                None,
                None,
                None,
                None,
            ));
            assert_writable_target_safe(&audit_db, &protected, "--audit-db", true)?;
            assert_safe_audit_db_target(&audit_db)?;
            if let Some(ref rep) = report_out {
                let mut rep_prot = protected.clone();
                rep_prot.push(ProtectedEntry {
                    path: audit_db.clone(),
                    label: "--audit-db".into(),
                    is_sqlite: true,
                });
                assert_safe_text_export_target(rep, &rep_prot, "--report")?;
            }

            let resume_from = parsed.flags.get("resume-from").cloned();
            if resume_from.is_some() && !audit_db.exists() {
                return Err(format!("续扫失败：审计库不存在 ({})", audit_db.display()));
            }

            let mut opts = LoadOptions {
                data_dir: data_dir_opt,
                state_db: state_opt,
                cross_db: cross_opt,
                artifacts_db: artifacts_opt,
                receipts_db: receipts_opt,
                dag_db: dag_opt,
                since: parsed.flags.get("since").cloned(),
                until: parsed.flags.get("until").cloned(),
                thread_id: parsed.flags.get("thread").cloned(),
                limit_events: parsed
                    .flags
                    .get("limit-events")
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(50_000),
                batch_size: 2_000,
                after_seq: parsed
                    .flags
                    .get("after-seq")
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0),
                events_after_seq: parsed
                    .flags
                    .get("events-after-seq")
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0),
                codex_live_after_seq: parsed
                    .flags
                    .get("codex-live-after-seq")
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(0),
                include_codex_live: !has_flag(&parsed, "no-codex-live"),
                exact_counts: has_flag(&parsed, "exact-counts"),
                rust_samples_path: rust_samples_opt,
                resumed_from_run_id: resume_from.clone(),
            };

            let store = AuditStore::open(&audit_db)?;
            if let Some(ref prev_id) = resume_from {
                let prev = store
                    .get_run(prev_id)?
                    .ok_or_else(|| format!("续扫失败：未找到指定轮次 {prev_id}"))?;
                if prev.status != "completed" {
                    return Err(format!("续扫失败：轮次 {prev_id} 状态为 {}，仅允许接续 completed 轮次", prev.status));
                }
                let cont = prev
                    .provenance
                    .as_ref()
                    .and_then(|p| p.continuation.as_ref())
                    .ok_or_else(|| format!("续扫失败：轮次 {prev_id} 缺少可验证续扫游标（疑似旧库迁移轮次），无法安全接续"))?;
                let (cur_fp, _, cur_fsig) = inspect_continuation_context(&opts);
                if cont.source_fingerprint != cur_fp {
                    return Err(format!("续扫失败：源数据库集合或指纹与轮次 {prev_id} 不一致，拒绝跨来源混用"));
                }
                if cont.filter_signature != cur_fsig {
                    return Err(format!("续扫失败：过滤条件（--thread/--since/--until/--no-codex-live）与轮次 {prev_id} 不一致，拒绝跨过滤条件混用"));
                }
                if parsed.flags.contains_key("after-seq") && opts.after_seq != cont.cursors.after_seq {
                    return Err(format!("续扫失败：--after-seq={} 与轮次 {prev_id} 的游标 {} 不一致，已拒绝（防跳行或重放污染）", opts.after_seq, cont.cursors.after_seq));
                }
                if parsed.flags.contains_key("events-after-seq") && opts.events_after_seq != cont.cursors.events_after_seq {
                    return Err(format!("续扫失败：--events-after-seq={} 与轮次 {prev_id} 的游标 {} 不一致，已拒绝（防跳行或重放污染）", opts.events_after_seq, cont.cursors.events_after_seq));
                }
                if parsed.flags.contains_key("codex-live-after-seq") && opts.codex_live_after_seq != cont.cursors.codex_live_after_seq {
                    return Err(format!("续扫失败：--codex-live-after-seq={} 与轮次 {prev_id} 的游标 {} 不一致，已拒绝（防跳行或重放污染）", opts.codex_live_after_seq, cont.cursors.codex_live_after_seq));
                }
                opts.after_seq = cont.cursors.after_seq;
                opts.events_after_seq = cont.cursors.events_after_seq;
                opts.codex_live_after_seq = cont.cursors.codex_live_after_seq;
            }

            let started_at = now_iso_utc();
            let bundle = load_audit_sources(&opts)?;
            let candidates = run_l1_rules(&bundle);
            let run_id = store.persist_run(&bundle, &candidates, &started_at)?;
            let current_run = store.get_run(&run_id)?.ok_or("读取刚写入的运行记录失败")?;
            let run_candidates = store.list_candidates(&CandidateFilter {
                run_id: Some(run_id.clone()),
                ..CandidateFilter::default()
            })?;
            let run_counts = store.count_for_run(&run_id)?;
            let db_counts = store.counts()?;

            if let Some(ref rep) = report_out {
                if let Some(parent) = rep.parent() {
                    if !parent.as_os_str().is_empty() {
                        fs::create_dir_all(parent).map_err(|e| format!("创建报告目录失败: {e}"))?;
                    }
                }
                let md = render_markdown_report(&current_run, &run_candidates, run_counts.links, None, "run");
                fs::write(rep, md).map_err(|e| format!("写入报告失败: {e}"))?;
            }

            if parsed.flags.get("format").map(String::as_str) == Some("md") {
                print!("{}", render_markdown_report(&current_run, &run_candidates, run_counts.links, None, "run"));
            } else {
                let out = json!({
                    "runId": run_id,
                    "scope": "run",
                    "resumedFromRunId": resume_from,
                    "continuation": current_run.provenance.as_ref().and_then(|p| p.continuation.as_ref()),
                    "auditDb": audit_db.to_string_lossy(),
                    "report": report_out.as_ref().map(|p| p.to_string_lossy().to_string()),
                    "stats": bundle.stats,
                    "gapsCount": bundle.gaps.len(),
                    "candidatesFound": run_candidates.len(),
                    "runCounts": {
                        "events": run_counts.events,
                        "links": run_counts.links,
                        "candidates": run_counts.candidates
                    },
                    "dbCounts": {
                        "runs": db_counts.runs,
                        "events": db_counts.events,
                        "links": db_counts.links,
                        "candidates": db_counts.candidates,
                        "reviews": db_counts.reviews,
                        "l2Attributions": db_counts.l2_attributions
                    },
                    "l2Mode": "none"
                });
                println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            }
            Ok(0)
        }
        "label" => {
            let audit_db = PathBuf::from(require_flag(&parsed, "audit-db")?);
            let cand_id = parsed
                .positionals
                .first()
                .ok_or("label 用法: cmc-audit label --audit-db <db> <candidateId> tp|fp")?;
            let verdict_raw = parsed
                .positionals
                .get(1)
                .ok_or("label 缺少判定值: tp|fp")?;
            let verdict = ReviewVerdict::parse(verdict_raw)
                .ok_or_else(|| format!("无效标注值: {verdict_raw}（仅支持 tp / fp / needs_more_evidence / accepted_risk）"))?;
            let sev = match parsed.flags.get("severity") {
                Some(s) => Some(Severity::parse(s).ok_or_else(|| format!("无效 severity: {s}"))?),
                None => None,
            };
            let attr = match parsed.flags.get("attribution") {
                Some(s) => Some(Attribution::parse(s).ok_or_else(|| format!("无效 attribution: {s}"))?),
                None => None,
            };
            let reviewer = parsed.flags.get("reviewer").map(String::as_str).unwrap_or("human");
            let notes = parsed.flags.get("notes").map(String::as_str).unwrap_or("");
            let store = AuditStore::open(&audit_db)?;
            let saved = store.add_review(cand_id, verdict, sev, attr, reviewer, notes)?;
            println!("{}", serde_json::to_string_pretty(&saved).unwrap_or_default());
            Ok(0)
        }
        "review" => {
            let audit_db = PathBuf::from(require_flag(&parsed, "audit-db")?);
            let cand_id = require_flag(&parsed, "candidate")?;
            let v_raw = require_flag(&parsed, "verdict")?;
            let verdict = ReviewVerdict::parse(v_raw)
                .ok_or_else(|| format!("无效 verdict: {v_raw}"))?;
            let sev = match parsed.flags.get("severity") {
                Some(s) => Some(Severity::parse(s).ok_or_else(|| format!("无效 severity: {s}"))?),
                None => None,
            };
            let attr = match parsed.flags.get("attribution") {
                Some(s) => Some(Attribution::parse(s).ok_or_else(|| format!("无效 attribution: {s}"))?),
                None => None,
            };
            let reviewer = parsed.flags.get("reviewer").map(String::as_str).unwrap_or("human");
            let notes = parsed.flags.get("notes").map(String::as_str).unwrap_or("");
            let store = AuditStore::open(&audit_db)?;
            let saved = store.add_review(cand_id, verdict, sev, attr, reviewer, notes)?;
            println!("{}", serde_json::to_string_pretty(&saved).unwrap_or_default());
            Ok(0)
        }
        "report" => {
            let audit_db = PathBuf::from(require_flag(&parsed, "audit-db")?);
            assert_safe_audit_db_target(&audit_db)?;
            let out_path = parsed.flags.get("out").map(PathBuf::from);
            if let Some(ref out) = out_path {
                let mut extra = vec![ProtectedEntry {
                    path: audit_db.clone(),
                    label: "--audit-db".into(),
                    is_sqlite: true,
                }];
                if let Some(dd) = parsed.flags.get("data-dir") {
                    extra.extend(collect_protected_sources(Some(Path::new(dd)), None, None, None, None, None, None));
                }
                assert_safe_text_export_target(out, &default_protected_entries(extra), "--out")?;
            }
            let store = AuditStore::open(&audit_db)?;
            let all_runs = has_flag(&parsed, "all-runs");
            let run = match parsed.flags.get("run-id") {
                Some(rid) => store.get_run(rid)?.ok_or_else(|| format!("未找到指定轮次: {rid}"))?,
                None => store.get_latest_run()?.ok_or("audit.sqlite 中尚无审计运行记录")?,
            };
            let scope = if all_runs { "all" } else { "run" };
            let cands = if all_runs {
                store.list_candidates(&CandidateFilter::default())?
            } else {
                store.list_candidates(&CandidateFilter {
                    run_id: Some(run.run_id.clone()),
                    ..CandidateFilter::default()
                })?
            };
            let links_count = if all_runs {
                store.counts()?.links
            } else {
                store.count_for_run(&run.run_id)?.links
            };
            let cal = if cands.iter().any(|c| c.latest_review.is_some()) {
                Some(store.compute_calibration(Some(&run.run_id), scope)?)
            } else {
                None
            };
            let md = render_markdown_report(&run, &cands, links_count, cal.as_ref(), scope);
            if let Some(ref out) = out_path {
                if let Some(parent) = out.parent() {
                    if !parent.as_os_str().is_empty() {
                        fs::create_dir_all(parent).map_err(|e| format!("创建报告目录失败: {e}"))?;
                    }
                }
                fs::write(out, md).map_err(|e| format!("写入报告失败: {e}"))?;
            } else {
                print!("{md}");
            }
            Ok(0)
        }
        "list" => {
            let audit_db = PathBuf::from(require_flag(&parsed, "audit-db")?);
            let store = AuditStore::open(&audit_db)?;
            let run_id = if let Some(rid) = parsed.flags.get("run-id") {
                Some(rid.clone())
            } else if has_flag(&parsed, "latest-run") {
                Some(store.get_latest_run()?.ok_or("audit.sqlite 中尚无审计运行记录")?.run_id)
            } else {
                None
            };
            let items = store.list_candidates(&CandidateFilter {
                run_id,
                session_id: parsed.flags.get("session").cloned(),
                severity: parsed.flags.get("severity").cloned(),
                category: parsed.flags.get("category").cloned(),
                status: parsed.flags.get("status").cloned(),
            })?;
            if parsed.flags.get("format").map(String::as_str) == Some("text") {
                for c in items {
                    println!(
                        "[{}] {} {} {} ({}) harness={} status={} {}",
                        c.severity, c.candidate_id, c.rule_id, c.category, c.attribution, c.harness, c.status, c.title
                    );
                }
            } else {
                println!("{}", serde_json::to_string_pretty(&items).unwrap_or_default());
            }
            Ok(0)
        }
        "calibrate" => {
            let audit_db = PathBuf::from(require_flag(&parsed, "audit-db")?);
            let store = AuditStore::open(&audit_db)?;
            let (target_run, scope) = if let Some(rid) = parsed.flags.get("run-id") {
                (Some(rid.clone()), "run")
            } else if has_flag(&parsed, "latest-run") {
                (store.get_latest_run()?.map(|r| r.run_id), "run")
            } else {
                (store.get_latest_run()?.map(|r| r.run_id), "all")
            };
            let metrics = store.compute_calibration(target_run.as_deref(), scope)?;
            if parsed.flags.get("format").map(String::as_str) == Some("md") {
                println!(
                    "# 校准报告\n\n- 范围: {}\n- 已复核: {}/{}\n- TP={} FP={} TN=未知 FN=未知 待补证={} 接受风险={}\n- precision={:?} falseDiscoveryRate(FDR=FP/(TP+FP))={:?} 真实FPR=无法计算 真实FNR=无法计算\n- 口径说明: {}",
                    scope,
                    metrics.reviewed,
                    metrics.total_candidates,
                    metrics.true_positive,
                    metrics.false_positive,
                    metrics.needs_more_evidence,
                    metrics.accepted_risk,
                    metrics.precision,
                    metrics.false_discovery_rate,
                    metrics.rate_limitation
                );
            } else {
                println!("{}", serde_json::to_string_pretty(&metrics).unwrap_or_default());
            }
            Ok(0)
        }
        "export-l2" => {
            let audit_db = PathBuf::from(require_flag(&parsed, "audit-db")?);
            let out_path = PathBuf::from(require_flag(&parsed, "out")?);
            assert_safe_audit_db_target(&audit_db)?;
            let mut extra = vec![ProtectedEntry {
                path: audit_db.clone(),
                label: "--audit-db".into(),
                is_sqlite: true,
            }];
            if let Some(dd) = parsed.flags.get("data-dir") {
                extra.extend(collect_protected_sources(Some(Path::new(dd)), None, None, None, None, None, None));
            }
            assert_safe_text_export_target(&out_path, &default_protected_entries(extra), "--out")?;
            let store = AuditStore::open(&audit_db)?;
            let all_runs = has_flag(&parsed, "all-runs");
            let (cands, rid_opt) = if all_runs {
                (store.list_candidates(&CandidateFilter::default())?, None)
            } else {
                let run = match parsed.flags.get("run-id") {
                    Some(rid) => store.get_run(rid)?.ok_or_else(|| format!("未找到指定轮次: {rid}"))?,
                    None => store.get_latest_run()?.ok_or("audit.sqlite 中尚无审计运行记录")?,
                };
                let c = store.list_candidates(&CandidateFilter {
                    run_id: Some(run.run_id.clone()),
                    ..CandidateFilter::default()
                })?;
                (c, Some(run.run_id))
            };
            let count = export_l2_packets(&cands, &out_path)?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "count": count,
                    "scope": if all_runs { "all" } else { "run" },
                    "runId": rid_opt,
                    "outputPath": out_path.to_string_lossy()
                }))
                .unwrap_or_default()
            );
            Ok(0)
        }
        "import-l2" => {
            let audit_db = PathBuf::from(require_flag(&parsed, "audit-db")?);
            let in_path = PathBuf::from(require_flag(&parsed, "in")?);
            assert_safe_audit_db_target(&audit_db)?;
            assert_writable_target_safe(
                &audit_db,
                &default_protected_entries(vec![ProtectedEntry {
                    path: in_path.clone(),
                    label: "--in".into(),
                    is_sqlite: false,
                }]),
                "--audit-db",
                true,
            )?;
            let store = AuditStore::open(&audit_db)?;
            let cands = store.list_candidates(&CandidateFilter::default())?;
            let by_id: HashMap<String, _> = cands
                .into_iter()
                .map(|c| (c.candidate_id.clone(), c))
                .collect();
            let provider = parsed.flags.get("provider").map(String::as_str).unwrap_or("jsonl-file");
            let model = parsed.flags.get("model").map(String::as_str).unwrap_or("offline-external");
            let outcome = import_l2_results_from_jsonl(&in_path, &by_id, provider, model)?;
            let saved = if outcome.accepted.is_empty() {
                0
            } else {
                store.save_l2_attributions(&outcome.accepted)?
            };
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "total": outcome.total,
                    "saved": saved,
                    "rejected": outcome.rejected
                }))
                .unwrap_or_default()
            );
            Ok(if outcome.rejected.is_empty() { 0 } else { 2 })
        }
        other => Err(format!("未知子命令: {other}")),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run_cli(&args) {
        Ok(code) => process::exit(code),
        Err(err) => {
            eprintln!("cmc-audit 错误: {err}");
            process::exit(1);
        }
    }
}
