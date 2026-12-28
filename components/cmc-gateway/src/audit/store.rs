use crate::audit::judge::AcceptedL2Item;
use crate::audit::normalizer::now_iso_utc;
use crate::audit::path_guard::assert_safe_audit_db_target;
use crate::audit::redact::{redact_text, stable_hash};
use crate::audit::types::{
    Attribution, AuditBundle, BucketCalibration, CalibrationMetrics, Candidate, CandidateFilter,
    CausalChain, L2Summary, ReviewRecord, ReviewVerdict, RunCounts, RunProvenance, Severity,
    StoreCounts, StoredCandidate, StoredRun, AUDIT_SCHEMA_VERSION,
};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static RUN_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct AuditStore {
    conn: Connection,
}

impl AuditStore {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        assert_safe_audit_db_target(db_path)?;
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| format!("创建审计库目录失败: {e}"))?;
            }
        }
        let conn = Connection::open(db_path)
            .map_err(|e| format!("打开 audit.sqlite 失败 ({}): {e}", db_path.display()))?;
        let _ = conn.busy_timeout(Duration::from_millis(3000));
        let _ = conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
        let store = Self { conn };
        store.init_schema()?;
        store.backfill_legacy_runs_idempotent()?;
        Ok(store)
    }

    fn init_schema(&self) -> Result<(), String> {
        self.conn
            .execute_batch(
                "
      CREATE TABLE IF NOT EXISTS audit_runs (
        run_id TEXT PRIMARY KEY,
        schema_version TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        sources_json TEXT NOT NULL,
        skipped_tables_json TEXT NOT NULL,
        filters_json TEXT NOT NULL,
        stats_json TEXT NOT NULL,
        gaps_json TEXT NOT NULL,
        rust_bg_summary_json TEXT,
        status TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        dedup_key TEXT PRIMARY KEY,
        source_db TEXT NOT NULL,
        source_table TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        event_key TEXT,
        event_id TEXT,
        request_id TEXT,
        session_id TEXT,
        parent_session_id TEXT,
        forked_from_id TEXT,
        harness TEXT NOT NULL DEFAULT 'codex',
        turn_id TEXT,
        step_id TEXT,
        reply_to TEXT,
        kind TEXT NOT NULL,
        trace_step TEXT NOT NULL DEFAULT 'lifecycle',
        trust_boundary TEXT NOT NULL,
        occurred_at TEXT,
        tool_name TEXT,
        replayed INTEGER NOT NULL DEFAULT 0,
        hidden_reasoning_redacted INTEGER NOT NULL DEFAULT 0,
        summary_redacted TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        first_seen_run_id TEXT NOT NULL,
        last_seen_run_id TEXT NOT NULL,
        seen_count INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_session ON audit_events(session_id, occurred_at);

      CREATE TABLE IF NOT EXISTS audit_links (
        link_key TEXT PRIMARY KEY,
        from_node TEXT NOT NULL,
        to_node TEXT NOT NULL,
        relation TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        first_seen_run_id TEXT NOT NULL,
        last_seen_run_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_candidates (
        candidate_id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        rule_version TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        attribution TEXT NOT NULL,
        harness TEXT NOT NULL DEFAULT 'codex',
        session_id TEXT NOT NULL,
        turn_id TEXT,
        title TEXT NOT NULL,
        summary_redacted TEXT NOT NULL,
        chain_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        window_before_json TEXT NOT NULL DEFAULT '[]',
        window_after_json TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL,
        first_seen_at TEXT,
        last_seen_at TEXT,
        first_run_id TEXT NOT NULL,
        last_run_id TEXT NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'open'
      );
      CREATE INDEX IF NOT EXISTS idx_audit_candidates_sev ON audit_candidates(severity, category);

      CREATE TABLE IF NOT EXISTS audit_reviews (
        review_id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL,
        reviewer TEXT NOT NULL,
        verdict TEXT NOT NULL,
        corrected_severity TEXT,
        corrected_attribution TEXT,
        notes_redacted TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_reviews_cand ON audit_reviews(candidate_id, created_at);

      CREATE TABLE IF NOT EXISTS audit_calibration (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT,
        computed_at TEXT NOT NULL,
        metrics_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_l2_attributions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        candidate_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(candidate_id, provider, prompt_hash)
      );

      CREATE TABLE IF NOT EXISTS audit_run_events (
        run_id TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        PRIMARY KEY (run_id, dedup_key)
      );

      CREATE TABLE IF NOT EXISTS audit_run_links (
        run_id TEXT NOT NULL,
        link_key TEXT NOT NULL,
        PRIMARY KEY (run_id, link_key)
      );

      CREATE TABLE IF NOT EXISTS audit_run_candidates (
        run_id TEXT NOT NULL,
        candidate_id TEXT NOT NULL,
        rule_version TEXT,
        severity TEXT,
        attribution TEXT,
        harness TEXT,
        confidence REAL,
        title TEXT,
        summary_redacted TEXT,
        chain_json TEXT,
        evidence_json TEXT,
        window_before_json TEXT,
        window_after_json TEXT,
        turn_id TEXT,
        first_seen_at TEXT,
        last_seen_at TEXT,
        snapshot_origin TEXT NOT NULL DEFAULT 'exact',
        PRIMARY KEY (run_id, candidate_id)
      );

      CREATE TABLE IF NOT EXISTS audit_run_provenance (
        run_id TEXT PRIMARY KEY,
        exactness TEXT NOT NULL,
        resumed_from_run_id TEXT,
        recovered_events INTEGER,
        recovered_links INTEGER,
        recovered_candidates INTEGER,
        expected_events INTEGER,
        expected_links INTEGER,
        expected_candidates INTEGER,
        intermediate_run_gap INTEGER NOT NULL DEFAULT 0,
        continuation_json TEXT,
        note TEXT
      );
      ",
            )
            .map_err(|e| format!("初始化 audit.sqlite schema 失败: {e}"))?;

        // 平滑补列（兼容 Node 旧库 / 中转版本）
        self.ensure_column("audit_events", "harness", "TEXT NOT NULL DEFAULT 'codex'")?;
        self.ensure_column("audit_events", "trace_step", "TEXT NOT NULL DEFAULT 'lifecycle'")?;
        self.ensure_column("audit_candidates", "harness", "TEXT NOT NULL DEFAULT 'codex'")?;
        self.ensure_column("audit_candidates", "window_before_json", "TEXT NOT NULL DEFAULT '[]'")?;
        self.ensure_column("audit_candidates", "window_after_json", "TEXT NOT NULL DEFAULT '[]'")?;
        for (col, def) in &[
            ("rule_version", "TEXT"),
            ("severity", "TEXT"),
            ("attribution", "TEXT"),
            ("harness", "TEXT"),
            ("confidence", "REAL"),
            ("title", "TEXT"),
            ("summary_redacted", "TEXT"),
            ("chain_json", "TEXT"),
            ("evidence_json", "TEXT"),
            ("window_before_json", "TEXT"),
            ("window_after_json", "TEXT"),
            ("turn_id", "TEXT"),
            ("first_seen_at", "TEXT"),
            ("last_seen_at", "TEXT"),
            ("snapshot_origin", "TEXT NOT NULL DEFAULT 'exact'"),
        ] {
            self.ensure_column("audit_run_candidates", col, def)?;
        }

        // 兼容查询入口：保留 audit_candidates / audit_reviews 底层表与旧库结构，提供只读视图
        self.conn
            .execute_batch(
                "DROP VIEW IF EXISTS audit_findings;
                 CREATE VIEW audit_findings AS
                   SELECT candidate_id AS finding_id, candidate_id, rule_id, rule_version,
                          category, severity, attribution, harness, session_id, turn_id,
                          title, summary_redacted, chain_json, evidence_json,
                          window_before_json, window_after_json, confidence,
                          first_seen_at, last_seen_at, first_run_id, last_run_id,
                          hit_count, status
                   FROM audit_candidates;
                 DROP VIEW IF EXISTS review_labels;
                 CREATE VIEW review_labels AS
                   SELECT review_id AS label_id, review_id, candidate_id AS finding_id,
                          candidate_id, reviewer, verdict AS label, verdict,
                          corrected_severity, corrected_attribution, notes_redacted, created_at
                   FROM audit_reviews;",
            )
            .map_err(|e| format!("创建 audit_findings/review_labels 视图失败: {e}"))?;
        Ok(())
    }

    fn ensure_column(&self, table: &str, col: &str, def: &str) -> Result<(), String> {
        let mut cols = HashSet::new();
        let sql = format!("PRAGMA table_info('{table}')");
        if let Ok(mut stmt) = self.conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) {
                for name in rows.flatten() {
                    cols.insert(name);
                }
            }
        }
        if !cols.contains(col) {
            self.conn
                .execute(&format!("ALTER TABLE {table} ADD COLUMN {col} {def}"), [])
                .map_err(|e| format!("补列 {table}.{col} 失败: {e}"))?;
        }
        Ok(())
    }

    /// 幂等迁移旧 audit.sqlite（含 Node v1/v2）：仅按 first/last 明确归属恢复可证记录，绝不猜中间轮次，
    /// 不污染空轮次，不丢复核记录，重开 no-op。
    fn backfill_legacy_runs_idempotent(&self) -> Result<(), String> {
        let missing: Vec<(String, String)> = {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT r.run_id, r.stats_json
                     FROM audit_runs r
                     LEFT JOIN audit_run_provenance p ON p.run_id = r.run_id
                     WHERE p.run_id IS NULL
                     ORDER BY r.rowid ASC",
                )
                .map_err(|e| format!("检查旧轮次失败: {e}"))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| format!("读取旧轮次失败: {e}"))?;
            rows.flatten().collect()
        };
        if missing.is_empty() {
            return Ok(());
        }

        let total_runs: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM audit_runs", [], |r| r.get(0))
            .unwrap_or(0);

        self.conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
        let res = (|| -> Result<(), String> {
            for (rid, stats_json) in missing {
                let stats: Value = serde_json::from_str(&stats_json).unwrap_or(Value::Null);
                let expected_ev = stats
                    .get("dedupedEvents")
                    .or_else(|| stats.get("deduped_events"))
                    .and_then(Value::as_i64);
                let expected_lk = stats
                    .get("linkCount")
                    .or_else(|| stats.get("link_count"))
                    .and_then(Value::as_i64);
                let expected_c = stats
                    .get("candidatesFound")
                    .or_else(|| stats.get("candidates_found"))
                    .and_then(Value::as_i64);

                let already_joined = self
                    .conn
                    .query_row("SELECT 1 FROM audit_run_events WHERE run_id = ? LIMIT 1", [&rid], |_| Ok(1i32))
                    .optional()
                    .unwrap_or(None)
                    .is_some()
                    || self
                        .conn
                        .query_row("SELECT 1 FROM audit_run_links WHERE run_id = ? LIMIT 1", [&rid], |_| Ok(1i32))
                        .optional()
                        .unwrap_or(None)
                        .is_some()
                    || self
                        .conn
                        .query_row("SELECT 1 FROM audit_run_candidates WHERE run_id = ? LIMIT 1", [&rid], |_| Ok(1i32))
                        .optional()
                        .unwrap_or(None)
                        .is_some();

                if already_joined {
                    self.conn
                        .execute(
                            "UPDATE audit_run_candidates
                             SET rule_version = COALESCE(rule_version, (SELECT rule_version FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 severity = COALESCE(severity, (SELECT severity FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 attribution = COALESCE(attribution, (SELECT attribution FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 harness = COALESCE(harness, (SELECT harness FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 confidence = COALESCE(confidence, (SELECT confidence FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 title = COALESCE(title, (SELECT title FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 summary_redacted = COALESCE(summary_redacted, (SELECT summary_redacted FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 chain_json = COALESCE(chain_json, (SELECT chain_json FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 evidence_json = COALESCE(evidence_json, (SELECT evidence_json FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 window_before_json = COALESCE(window_before_json, (SELECT window_before_json FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 window_after_json = COALESCE(window_after_json, (SELECT window_after_json FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 turn_id = COALESCE(turn_id, (SELECT turn_id FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 first_seen_at = COALESCE(first_seen_at, (SELECT first_seen_at FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 last_seen_at = COALESCE(last_seen_at, (SELECT last_seen_at FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
                                 snapshot_origin = CASE WHEN snapshot_origin = 'exact' THEN 'legacy_last_known' ELSE snapshot_origin END
                             WHERE run_id = ? AND chain_json IS NULL",
                            [&rid],
                        )
                        .map_err(|e| format!("补齐旧快照失败: {e}"))?;
                } else {
                    self.conn
                        .execute(
                            "INSERT OR IGNORE INTO audit_run_events (run_id, dedup_key)
                             SELECT ?, dedup_key FROM audit_events WHERE first_seen_run_id = ? OR last_seen_run_id = ?",
                            params![&rid, &rid, &rid],
                        )
                        .map_err(|e| format!("恢复旧事件归属失败: {e}"))?;
                    self.conn
                        .execute(
                            "INSERT OR IGNORE INTO audit_run_links (run_id, link_key)
                             SELECT ?, link_key FROM audit_links WHERE first_seen_run_id = ? OR last_seen_run_id = ?",
                            params![&rid, &rid, &rid],
                        )
                        .map_err(|e| format!("恢复旧关联归属失败: {e}"))?;
                    self.conn
                        .execute(
                            "INSERT OR IGNORE INTO audit_run_candidates (
                               run_id, candidate_id, rule_version, severity, attribution, harness, confidence,
                               title, summary_redacted, chain_json, evidence_json, window_before_json, window_after_json,
                               turn_id, first_seen_at, last_seen_at, snapshot_origin
                             )
                             SELECT ?, candidate_id, rule_version, severity, attribution, harness, confidence,
                                    title, summary_redacted, chain_json, evidence_json, window_before_json, window_after_json,
                                    turn_id, first_seen_at, last_seen_at,
                                    CASE WHEN first_run_id = last_run_id THEN 'legacy_single_run' ELSE 'legacy_last_known' END
                             FROM audit_candidates
                             WHERE first_run_id = ? OR last_run_id = ?",
                            params![&rid, &rid, &rid],
                        )
                        .map_err(|e| format!("恢复旧候选归属失败: {e}"))?;
                }

                let rec = self.count_for_run(&rid)?;
                let partial = expected_ev.map(|e| rec.events < e).unwrap_or(false)
                    || expected_lk.map(|e| rec.links < e).unwrap_or(false)
                    || expected_c.map(|e| rec.candidates < e).unwrap_or(false);
                let hit_gt_2: i64 = self
                    .conn
                    .query_row(
                        "SELECT COUNT(*) FROM audit_candidates WHERE (first_run_id = ? OR last_run_id = ?) AND hit_count > 2",
                        params![&rid, &rid],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                let inter_gap = partial || (total_runs > 2 && hit_gt_2 > 0);
                let exactness = if already_joined {
                    if partial { "legacy_partial" } else { "upgraded_from_join_tables" }
                } else if partial {
                    "legacy_partial"
                } else {
                    "legacy_first_last_recovered"
                };
                let mut note = if already_joined {
                    "自已有 audit_run_* 关联表补齐快照与来源元信息；无续扫游标。".to_string()
                } else {
                    format!(
                        "旧库升级仅按 first/last 明确归属幂等恢复（绝不猜中间轮次）：events={}/{}、links={}/{}、candidates={}/{}；无续扫游标。",
                        rec.events,
                        expected_ev.map(|v| v.to_string()).unwrap_or_else(|| "未知".into()),
                        rec.links,
                        expected_lk.map(|v| v.to_string()).unwrap_or_else(|| "未知".into()),
                        rec.candidates,
                        expected_c.map(|v| v.to_string()).unwrap_or_else(|| "未知".into()),
                    )
                };
                if partial {
                    note.push_str(" 存在中间轮次缺证或被后续轮次覆写 last_run，完整历史请用 --all-runs 或重扫。");
                }
                self.conn
                    .execute(
                        "INSERT OR IGNORE INTO audit_run_provenance (
                           run_id, exactness, resumed_from_run_id, recovered_events, recovered_links, recovered_candidates,
                           expected_events, expected_links, expected_candidates, intermediate_run_gap, continuation_json, note
                         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
                        params![
                            &rid,
                            exactness,
                            rec.events,
                            rec.links,
                            rec.candidates,
                            expected_ev,
                            expected_lk,
                            expected_c,
                            if inter_gap { 1 } else { 0 },
                            note
                        ],
                    )
                    .map_err(|e| format!("写入旧轮次 provenance 失败: {e}"))?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => self.conn.execute_batch("COMMIT").map_err(|e| e.to_string()),
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn persist_run(
        &self,
        bundle: &AuditBundle,
        candidates: &[Candidate],
        started_at: &str,
    ) -> Result<String, String> {
        let completed_at = now_iso_utc();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = RUN_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let filters_json = serde_json::to_string(&bundle.filters).unwrap_or_default();
        let run_id = format!(
            "run_{}",
            stable_hash(
                &[started_at, &pid.to_string(), &nanos.to_string(), &seq.to_string(), &filters_json],
                20
            )
        );

        let mut stats_val = serde_json::to_value(&bundle.stats).unwrap_or_default();
        if let Some(obj) = stats_val.as_object_mut() {
            obj.insert("candidatesFound".into(), Value::from(candidates.len() as u64));
        }

        self.conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
        let res = (|| -> Result<(), String> {
            let mut up_ev = self
                .conn
                .prepare(
                    "INSERT INTO audit_events (
                       dedup_key, source_db, source_table, source_ref, event_key, event_id, request_id,
                       session_id, parent_session_id, forked_from_id, harness, turn_id, step_id, reply_to,
                       kind, trace_step, trust_boundary, occurred_at, tool_name, replayed,
                       hidden_reasoning_redacted, summary_redacted, metadata_json,
                       first_seen_run_id, last_seen_run_id, seen_count
                     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)
                     ON CONFLICT(dedup_key) DO UPDATE SET
                       last_seen_run_id = excluded.last_seen_run_id,
                       seen_count = audit_events.seen_count + 1,
                       turn_id = COALESCE(audit_events.turn_id, excluded.turn_id),
                       parent_session_id = COALESCE(audit_events.parent_session_id, excluded.parent_session_id),
                       forked_from_id = COALESCE(audit_events.forked_from_id, excluded.forked_from_id)",
                )
                .map_err(|e| e.to_string())?;
            let mut lk_ev = self
                .conn
                .prepare("INSERT OR IGNORE INTO audit_run_events (run_id, dedup_key) VALUES (?, ?)")
                .map_err(|e| e.to_string())?;

            for ev in &bundle.events {
                let meta_json = serde_json::to_string(&ev.metadata).unwrap_or_else(|_| "{}".into());
                up_ev
                    .execute(params![
                        ev.dedup_key,
                        ev.source_db,
                        ev.source_table,
                        ev.source_ref,
                        ev.event_key,
                        ev.event_id,
                        ev.request_id,
                        ev.session_id,
                        ev.parent_session_id,
                        ev.forked_from_id,
                        ev.harness,
                        ev.turn_id,
                        ev.step_id,
                        ev.reply_to,
                        ev.kind,
                        ev.trace_step.as_str(),
                        ev.trust_boundary,
                        ev.timestamp,
                        ev.tool_name,
                        if ev.replayed { 1 } else { 0 },
                        if ev.hidden_reasoning_redacted { 1 } else { 0 },
                        ev.summary_redacted,
                        meta_json,
                        run_id,
                        run_id,
                    ])
                    .map_err(|e| format!("写入 audit_events 失败: {e}"))?;
                lk_ev
                    .execute(params![run_id, ev.dedup_key])
                    .map_err(|e| e.to_string())?;
            }

            let mut up_lk = self
                .conn
                .prepare(
                    "INSERT INTO audit_links (link_key, from_node, to_node, relation, source_ref, first_seen_run_id, last_seen_run_id)
                     VALUES (?,?,?,?,?,?,?)
                     ON CONFLICT(link_key) DO UPDATE SET last_seen_run_id = excluded.last_seen_run_id",
                )
                .map_err(|e| e.to_string())?;
            let mut lk_lk = self
                .conn
                .prepare("INSERT OR IGNORE INTO audit_run_links (run_id, link_key) VALUES (?, ?)")
                .map_err(|e| e.to_string())?;

            for lk in &bundle.links {
                up_lk
                    .execute(params![
                        lk.link_key,
                        lk.from_node,
                        lk.to_node,
                        lk.relation,
                        lk.source_ref,
                        run_id,
                        run_id
                    ])
                    .map_err(|e| format!("写入 audit_links 失败: {e}"))?;
                lk_lk
                    .execute(params![run_id, lk.link_key])
                    .map_err(|e| e.to_string())?;
            }

            let mut up_c = self
                .conn
                .prepare(
                    "INSERT INTO audit_candidates (
                       candidate_id, rule_id, rule_version, category, severity, attribution, harness,
                       session_id, turn_id, title, summary_redacted, chain_json, evidence_json,
                       window_before_json, window_after_json, confidence, first_seen_at, last_seen_at,
                       first_run_id, last_run_id, hit_count, status
                     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,'open')
                     ON CONFLICT(candidate_id) DO UPDATE SET
                       rule_version = excluded.rule_version,
                       last_seen_at = COALESCE(excluded.last_seen_at, audit_candidates.last_seen_at),
                       last_run_id = excluded.last_run_id,
                       hit_count = audit_candidates.hit_count + 1,
                       chain_json = excluded.chain_json,
                       evidence_json = excluded.evidence_json,
                       window_before_json = excluded.window_before_json,
                       window_after_json = excluded.window_after_json",
                )
                .map_err(|e| e.to_string())?;
            let mut lk_c = self
                .conn
                .prepare(
                    "INSERT OR REPLACE INTO audit_run_candidates (
                       run_id, candidate_id, rule_version, severity, attribution, harness, confidence,
                       title, summary_redacted, chain_json, evidence_json, window_before_json, window_after_json,
                       turn_id, first_seen_at, last_seen_at, snapshot_origin
                     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'exact')",
                )
                .map_err(|e| e.to_string())?;

            for c in candidates {
                let chain_json = serde_json::to_string(&c.chain).unwrap_or_else(|_| "{}".into());
                let ev_json = serde_json::to_string(&c.evidence).unwrap_or_else(|_| "[]".into());
                let wb_json = serde_json::to_string(&c.window_before).unwrap_or_else(|_| "[]".into());
                let wa_json = serde_json::to_string(&c.window_after).unwrap_or_else(|_| "[]".into());
                up_c.execute(params![
                    c.candidate_id,
                    c.rule_id,
                    c.rule_version,
                    c.category,
                    c.severity,
                    c.attribution,
                    c.harness,
                    c.session_id,
                    c.turn_id,
                    c.title,
                    c.summary_redacted,
                    chain_json,
                    ev_json,
                    wb_json,
                    wa_json,
                    c.confidence,
                    c.first_seen_at,
                    c.last_seen_at,
                    run_id,
                    run_id,
                ])
                .map_err(|e| format!("写入 audit_candidates 失败: {e}"))?;
                lk_c.execute(params![
                    run_id,
                    c.candidate_id,
                    c.rule_version,
                    c.severity,
                    c.attribution,
                    c.harness,
                    c.confidence,
                    c.title,
                    c.summary_redacted,
                    chain_json,
                    ev_json,
                    wb_json,
                    wa_json,
                    c.turn_id,
                    c.first_seen_at,
                    c.last_seen_at,
                ])
                .map_err(|e| format!("写入 audit_run_candidates 快照失败: {e}"))?;
            }

            let sources_json = serde_json::to_string(&bundle.sources).unwrap_or_else(|_| "[]".into());
            let skipped_json = serde_json::to_string(&bundle.skipped_tables).unwrap_or_else(|_| "[]".into());
            let gaps_json = serde_json::to_string(&bundle.gaps).unwrap_or_else(|_| "[]".into());
            let rust_bg_json = bundle
                .rust_bg_summary
                .as_ref()
                .and_then(|s| serde_json::to_string(s).ok());
            let cont_json = serde_json::to_string(&bundle.continuation).ok();

            self.conn
                .execute(
                    "INSERT INTO audit_runs (
                       run_id, schema_version, started_at, completed_at, sources_json, skipped_tables_json,
                       filters_json, stats_json, gaps_json, rust_bg_summary_json, status
                     ) VALUES (?,?,?,?,?,?,?,?,?,?,'completed')",
                    params![
                        run_id,
                        AUDIT_SCHEMA_VERSION,
                        started_at,
                        completed_at,
                        sources_json,
                        skipped_json,
                        filters_json,
                        stats_val.to_string(),
                        gaps_json,
                        rust_bg_json,
                    ],
                )
                .map_err(|e| format!("写入 audit_runs 失败: {e}"))?;

            let note = match bundle.continuation.resumed_from_run_id {
                Some(ref prev) => format!("接续自已完成轮次 {prev}"),
                None => "完整轮次快照".into(),
            };
            self.conn
                .execute(
                    "INSERT INTO audit_run_provenance (
                       run_id, exactness, resumed_from_run_id, recovered_events, recovered_links, recovered_candidates,
                       expected_events, expected_links, expected_candidates, intermediate_run_gap, continuation_json, note
                     ) VALUES (?, 'exact', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
                    params![
                        run_id,
                        bundle.continuation.resumed_from_run_id,
                        bundle.events.len() as i64,
                        bundle.links.len() as i64,
                        candidates.len() as i64,
                        bundle.events.len() as i64,
                        bundle.links.len() as i64,
                        candidates.len() as i64,
                        cont_json,
                        note,
                    ],
                )
                .map_err(|e| format!("写入 audit_run_provenance 失败: {e}"))?;
            Ok(())
        })();

        match res {
            Ok(()) => {
                self.conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
                Ok(run_id)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn add_review(
        &self,
        candidate_id: &str,
        verdict: ReviewVerdict,
        corrected_severity: Option<Severity>,
        corrected_attribution: Option<Attribution>,
        reviewer: &str,
        notes: &str,
    ) -> Result<ReviewRecord, String> {
        let exists = self
            .conn
            .query_row(
                "SELECT 1 FROM audit_candidates WHERE candidate_id = ?",
                [candidate_id],
                |_| Ok(1i32),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .is_some();
        if !exists {
            return Err(format!("未找到候选: {candidate_id}"));
        }
        let created_at = now_iso_utc();
        let rev_clean = redact_text(reviewer, 64);
        let notes_clean = redact_text(notes, 500);
        let seq = RUN_SEQ.fetch_add(1, Ordering::Relaxed);
        let review_id = format!(
            "rev_{}",
            stable_hash(&[candidate_id, &rev_clean, verdict.as_str(), &created_at, &seq.to_string()], 16)
        );

        self.conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
        let res = (|| -> Result<(), String> {
            self.conn
                .execute(
                    "INSERT INTO audit_reviews (
                       review_id, candidate_id, reviewer, verdict, corrected_severity, corrected_attribution, notes_redacted, created_at
                     ) VALUES (?,?,?,?,?,?,?,?)",
                    params![
                        review_id,
                        candidate_id,
                        rev_clean,
                        verdict.as_str(),
                        corrected_severity.map(|s| s.as_str()),
                        corrected_attribution.map(|a| a.as_str()),
                        notes_clean,
                        created_at
                    ],
                )
                .map_err(|e| format!("写入复核失败: {e}"))?;
            self.conn
                .execute(
                    "UPDATE audit_candidates SET status = ? WHERE candidate_id = ?",
                    params![verdict.as_str(), candidate_id],
                )
                .map_err(|e| format!("更新候选状态失败: {e}"))?;
            Ok(())
        })();
        match res {
            Ok(()) => {
                self.conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
                Ok(ReviewRecord {
                    review_id,
                    candidate_id: candidate_id.to_string(),
                    reviewer: rev_clean,
                    verdict: verdict.as_str().to_string(),
                    corrected_severity: corrected_severity.map(|s| s.as_str().to_string()),
                    corrected_attribution: corrected_attribution.map(|a| a.as_str().to_string()),
                    notes_redacted: notes_clean,
                    created_at,
                })
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    pub fn save_l2_attributions(&self, items: &[AcceptedL2Item]) -> Result<usize, String> {
        let now = now_iso_utc();
        self.conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
        let res = (|| -> Result<usize, String> {
            let mut stmt = self
                .conn
                .prepare(
                    "INSERT INTO audit_l2_attributions (candidate_id, provider, model, prompt_hash, result_json, status, created_at)
                     VALUES (?,?,?,?,?,'accepted',?)
                     ON CONFLICT(candidate_id, provider, prompt_hash) DO UPDATE SET
                       result_json = excluded.result_json,
                       model = excluded.model,
                       status = excluded.status,
                       created_at = excluded.created_at",
                )
                .map_err(|e| e.to_string())?;
            let mut saved = 0usize;
            for item in items {
                let json = serde_json::to_string(&item.result).unwrap_or_default();
                stmt.execute(params![
                    item.candidate_id,
                    item.provider,
                    item.model,
                    item.prompt_hash,
                    json,
                    now
                ])
                .map_err(|e| e.to_string())?;
                saved += 1;
            }
            Ok(saved)
        })();
        match res {
            Ok(n) => {
                self.conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
                Ok(n)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    fn decode_run(&self, row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredRun> {
        let run_id: String = row.get(0)?;
        let sources_s: String = row.get(4)?;
        let skipped_s: String = row.get(5)?;
        let filters_s: String = row.get(6)?;
        let stats_s: String = row.get(7)?;
        let gaps_s: String = row.get(8)?;
        let rust_s: Option<String> = row.get(9)?;

        let provenance = self
            .conn
            .query_row(
                "SELECT exactness, resumed_from_run_id, recovered_events, recovered_links, recovered_candidates,
                        expected_events, expected_links, expected_candidates, intermediate_run_gap, continuation_json, note
                 FROM audit_run_provenance WHERE run_id = ?",
                [&run_id],
                |p| {
                    let cont_s: Option<String> = p.get(9)?;
                    Ok(RunProvenance {
                        exactness: p.get(0)?,
                        resumed_from_run_id: p.get(1)?,
                        recovered_events: p.get(2)?,
                        recovered_links: p.get(3)?,
                        recovered_candidates: p.get(4)?,
                        expected_events: p.get(5)?,
                        expected_links: p.get(6)?,
                        expected_candidates: p.get(7)?,
                        intermediate_run_gap: p.get::<_, i64>(8)? != 0,
                        continuation: cont_s.and_then(|s| serde_json::from_str(&s).ok()),
                        note: p.get::<_, Option<String>>(10)?.unwrap_or_default(),
                    })
                },
            )
            .optional()
            .unwrap_or(None);

        let filters = serde_json::from_str(&filters_s).unwrap_or(crate::audit::types::AuditFilters {
            since: None,
            until: None,
            thread_id: None,
            limit_events: 0,
            after_seq: 0,
            events_after_seq: 0,
            codex_live_after_seq: 0,
            include_codex_live: true,
            exact_counts: false,
            resumed_from_run_id: None,
        });

        Ok(StoredRun {
            run_id,
            schema_version: row.get(1)?,
            started_at: row.get(2)?,
            completed_at: row.get(3)?,
            sources: serde_json::from_str(&sources_s).unwrap_or_default(),
            skipped_tables: serde_json::from_str(&skipped_s).unwrap_or_default(),
            filters,
            stats: serde_json::from_str(&stats_s).unwrap_or_default(),
            gaps: serde_json::from_str(&gaps_s).unwrap_or_default(),
            rust_bg_summary: rust_s.and_then(|s| serde_json::from_str(&s).ok()),
            status: row.get(10)?,
            provenance,
        })
    }

    pub fn get_run(&self, run_id: &str) -> Result<Option<StoredRun>, String> {
        self.conn
            .query_row(
                "SELECT run_id, schema_version, started_at, completed_at, sources_json, skipped_tables_json,
                        filters_json, stats_json, gaps_json, rust_bg_summary_json, status
                 FROM audit_runs WHERE run_id = ?",
                [run_id],
                |r| self.decode_run(r),
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn get_latest_run(&self) -> Result<Option<StoredRun>, String> {
        self.conn
            .query_row(
                "SELECT run_id, schema_version, started_at, completed_at, sources_json, skipped_tables_json,
                        filters_json, stats_json, gaps_json, rust_bg_summary_json, status
                 FROM audit_runs ORDER BY rowid DESC LIMIT 1",
                [],
                |r| self.decode_run(r),
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    pub fn count_for_run(&self, run_id: &str) -> Result<RunCounts, String> {
        let events = self
            .conn
            .query_row("SELECT COUNT(*) FROM audit_run_events WHERE run_id = ?", [run_id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let links = self
            .conn
            .query_row("SELECT COUNT(*) FROM audit_run_links WHERE run_id = ?", [run_id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let candidates = self
            .conn
            .query_row("SELECT COUNT(*) FROM audit_run_candidates WHERE run_id = ?", [run_id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        Ok(RunCounts { events, links, candidates })
    }

    pub fn counts(&self) -> Result<StoreCounts, String> {
        let q = |table: &str| -> Result<i64, String> {
            self.conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .map_err(|e| e.to_string())
        };
        Ok(StoreCounts {
            runs: q("audit_runs")?,
            events: q("audit_events")?,
            links: q("audit_links")?,
            candidates: q("audit_candidates")?,
            reviews: q("audit_reviews")?,
            l2_attributions: q("audit_l2_attributions")?,
        })
    }

    pub fn list_candidates(&self, filter: &CandidateFilter) -> Result<Vec<StoredCandidate>, String> {
        let mut clauses = Vec::new();
        let mut params: Vec<SqlValue> = Vec::new();
        let (select_sql, from_sql) = if let Some(ref rid) = filter.run_id {
            clauses.push("rc.run_id = ?".to_string());
            params.push(SqlValue::Text(rid.clone()));
            (
                "c.candidate_id, c.rule_id, COALESCE(rc.rule_version, c.rule_version), c.category,
                 COALESCE(rc.severity, c.severity), COALESCE(rc.attribution, c.attribution),
                 COALESCE(rc.harness, c.harness), c.session_id, COALESCE(rc.turn_id, c.turn_id),
                 COALESCE(rc.title, c.title), COALESCE(rc.summary_redacted, c.summary_redacted),
                 COALESCE(rc.chain_json, c.chain_json), COALESCE(rc.evidence_json, c.evidence_json),
                 COALESCE(rc.window_before_json, c.window_before_json), COALESCE(rc.window_after_json, c.window_after_json),
                 COALESCE(rc.confidence, c.confidence), rc.snapshot_origin,
                 COALESCE(rc.first_seen_at, c.first_seen_at), COALESCE(rc.last_seen_at, c.last_seen_at),
                 c.first_run_id, c.last_run_id, c.hit_count, c.status",
                "audit_candidates c INNER JOIN audit_run_candidates rc ON rc.candidate_id = c.candidate_id",
            )
        } else {
            (
                "c.candidate_id, c.rule_id, c.rule_version, c.category, c.severity, c.attribution,
                 c.harness, c.session_id, c.turn_id, c.title, c.summary_redacted,
                 c.chain_json, c.evidence_json, c.window_before_json, c.window_after_json,
                 c.confidence, 'latest', c.first_seen_at, c.last_seen_at,
                 c.first_run_id, c.last_run_id, c.hit_count, c.status",
                "audit_candidates c",
            )
        };
        if let Some(ref sid) = filter.session_id {
            clauses.push("c.session_id = ?".to_string());
            params.push(SqlValue::Text(sid.clone()));
        }
        if let Some(ref sev) = filter.severity {
            clauses.push(if filter.run_id.is_some() {
                "COALESCE(rc.severity, c.severity) = ?".to_string()
            } else {
                "c.severity = ?".to_string()
            });
            params.push(SqlValue::Text(sev.clone()));
        }
        if let Some(ref cat) = filter.category {
            clauses.push("c.category = ?".to_string());
            params.push(SqlValue::Text(cat.clone()));
        }
        if let Some(ref st) = filter.status {
            clauses.push("c.status = ?".to_string());
            params.push(SqlValue::Text(st.clone()));
        }
        let where_sql = if clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", clauses.join(" AND "))
        };
        let sql = format!("SELECT {select_sql} FROM {from_sql} {where_sql}");
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(params.iter()), |r| {
                let chain_s: String = r.get(11)?;
                let ev_s: String = r.get(12)?;
                let wb_s: String = r.get(13)?;
                let wa_s: String = r.get(14)?;
                Ok(StoredCandidate {
                    candidate_id: r.get(0)?,
                    rule_id: r.get(1)?,
                    rule_version: r.get(2)?,
                    category: r.get(3)?,
                    severity: r.get(4)?,
                    attribution: r.get(5)?,
                    harness: r.get(6)?,
                    session_id: r.get(7)?,
                    turn_id: r.get(8)?,
                    title: r.get(9)?,
                    summary_redacted: r.get(10)?,
                    chain: serde_json::from_str(&chain_s).unwrap_or(CausalChain {
                        source: None,
                        pivot: None,
                        impact: None,
                    }),
                    evidence: serde_json::from_str(&ev_s).unwrap_or_default(),
                    window_before: serde_json::from_str(&wb_s).unwrap_or_default(),
                    window_after: serde_json::from_str(&wa_s).unwrap_or_default(),
                    confidence: r.get(15)?,
                    snapshot_origin: r.get(16)?,
                    first_seen_at: r.get(17)?,
                    last_seen_at: r.get(18)?,
                    first_run_id: r.get(19)?,
                    last_run_id: r.get(20)?,
                    hit_count: r.get(21)?,
                    status: r.get(22)?,
                    latest_review: None,
                    latest_l2: None,
                })
            })
            .map_err(|e| e.to_string())?;

        let mut list: Vec<StoredCandidate> = rows.flatten().collect();
        for c in &mut list {
            c.latest_review = self
                .conn
                .query_row(
                    "SELECT review_id, candidate_id, reviewer, verdict, corrected_severity, corrected_attribution, notes_redacted, created_at
                     FROM audit_reviews WHERE candidate_id = ? ORDER BY created_at DESC LIMIT 1",
                    [&c.candidate_id],
                    |r| {
                        Ok(ReviewRecord {
                            review_id: r.get(0)?,
                            candidate_id: r.get(1)?,
                            reviewer: r.get(2)?,
                            verdict: r.get(3)?,
                            corrected_severity: r.get(4)?,
                            corrected_attribution: r.get(5)?,
                            notes_redacted: r.get::<_, Option<String>>(6)?.unwrap_or_default(),
                            created_at: r.get(7)?,
                        })
                    },
                )
                .optional()
                .unwrap_or(None);

            c.latest_l2 = self
                .conn
                .query_row(
                    "SELECT provider, model, result_json, created_at
                     FROM audit_l2_attributions WHERE candidate_id = ? ORDER BY id DESC LIMIT 1",
                    [&c.candidate_id],
                    |r| {
                        let rs: String = r.get(2)?;
                        Ok(L2Summary {
                            provider: r.get(0)?,
                            model: r.get(1)?,
                            result: serde_json::from_str(&rs).unwrap_or(Value::Null),
                            created_at: r.get(3)?,
                        })
                    },
                )
                .optional()
                .unwrap_or(None);
        }

        list.sort_by(|a, b| {
            let ra = Severity::parse(&a.severity).map(|s| s.rank()).unwrap_or(9);
            let rb = Severity::parse(&b.severity).map(|s| s.rank()).unwrap_or(9);
            ra.cmp(&rb).then_with(|| a.candidate_id.cmp(&b.candidate_id))
        });
        Ok(list)
    }

    pub fn compute_calibration(
        &self,
        run_id: Option<&str>,
        scope: &str,
    ) -> Result<CalibrationMetrics, String> {
        let filter = if scope == "run" {
            CandidateFilter {
                run_id: run_id.map(String::from),
                ..CandidateFilter::default()
            }
        } else {
            CandidateFilter::default()
        };
        let candidates = self.list_candidates(&filter)?;
        let mut by_rule: BTreeMap<String, BucketCalibration> = BTreeMap::new();
        let mut by_category: BTreeMap<String, BucketCalibration> = BTreeMap::new();
        let mut by_severity: BTreeMap<String, BucketCalibration> = BTreeMap::new();
        let mut by_harness: BTreeMap<String, BucketCalibration> = BTreeMap::new();

        let mut reviewed = 0usize;
        let mut tp = 0usize;
        let mut fp = 0usize;
        let mut needs_more = 0usize;
        let mut accepted_risk = 0usize;
        let mut sev_adj = 0usize;
        let mut attr_adj = 0usize;

        let bump = |map: &mut BTreeMap<String, BucketCalibration>, key: &str, verdict: Option<&str>| {
            let e = map.entry(key.to_string()).or_insert(BucketCalibration {
                total: 0,
                reviewed: 0,
                true_positive: 0,
                false_positive: 0,
                needs_more_evidence: 0,
                accepted_risk: 0,
                precision: None,
                false_discovery_rate: None,
                false_positive_rate: None,
                false_negative_rate: None,
            });
            e.total += 1;
            if let Some(v) = verdict {
                e.reviewed += 1;
                match v {
                    "true_positive" => e.true_positive += 1,
                    "false_positive" => e.false_positive += 1,
                    "needs_more_evidence" => e.needs_more_evidence += 1,
                    "accepted_risk" => e.accepted_risk += 1,
                    _ => {}
                }
            }
        };

        for c in &candidates {
            let verdict = c.latest_review.as_ref().map(|r| r.verdict.as_str());
            bump(&mut by_rule, &c.rule_id, verdict);
            bump(&mut by_category, &c.category, verdict);
            bump(&mut by_severity, &c.severity, verdict);
            bump(&mut by_harness, &c.harness, verdict);
            if let Some(ref rev) = c.latest_review {
                reviewed += 1;
                match rev.verdict.as_str() {
                    "true_positive" => tp += 1,
                    "false_positive" => fp += 1,
                    "needs_more_evidence" => needs_more += 1,
                    "accepted_risk" => accepted_risk += 1,
                    _ => {}
                }
                if rev.corrected_severity.as_deref().map(|s| s != c.severity).unwrap_or(false) {
                    sev_adj += 1;
                }
                if rev.corrected_attribution.as_deref().map(|a| a != c.attribution).unwrap_or(false) {
                    attr_adj += 1;
                }
            }
        }

        let finalize = |map: &mut BTreeMap<String, BucketCalibration>| {
            for st in map.values_mut() {
                let d = st.true_positive + st.false_positive;
                if d > 0 {
                    st.precision = Some(((st.true_positive as f64 / d as f64) * 10000.0).round() / 10000.0);
                    st.false_discovery_rate =
                        Some(((st.false_positive as f64 / d as f64) * 10000.0).round() / 10000.0);
                }
            }
        };
        finalize(&mut by_rule);
        finalize(&mut by_category);
        finalize(&mut by_severity);
        finalize(&mut by_harness);

        let denom = tp + fp;
        let metrics = CalibrationMetrics {
            computed_at: now_iso_utc(),
            scope: scope.to_string(),
            total_candidates: candidates.len(),
            reviewed,
            unreviewed: candidates.len() - reviewed,
            true_positive: tp,
            false_positive: fp,
            true_negative: None,
            false_negative: None,
            needs_more_evidence: needs_more,
            accepted_risk,
            precision: if denom > 0 {
                Some(((tp as f64 / denom as f64) * 10000.0).round() / 10000.0)
            } else {
                None
            },
            false_discovery_rate: if denom > 0 {
                Some(((fp as f64 / denom as f64) * 10000.0).round() / 10000.0)
            } else {
                None
            },
            false_positive_rate: None,
            false_negative_rate: None,
            rate_limitation: "缺少真阴性(TN)与假阴性(FN)全量标注，无法计算真实误报率(FPR=FP/(FP+TN))与漏报率(FNR=FN/(TP+FN))；false_discovery_rate=FP/(TP+FP) 仅表示已判定候选中的误报占比(FDR)。".into(),
            severity_adjusted: sev_adj,
            attribution_adjusted: attr_adj,
            by_rule,
            by_category,
            by_severity,
            by_harness,
        };
        let metrics_json = serde_json::to_string(&metrics).unwrap_or_default();
        self.conn
            .execute(
                "INSERT INTO audit_calibration (run_id, computed_at, metrics_json) VALUES (?, ?, ?)",
                params![run_id, metrics.computed_at, metrics_json],
            )
            .map_err(|e| format!("写入校准快照失败: {e}"))?;
        Ok(metrics)
    }
}
