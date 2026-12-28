import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertSafeAuditDbTarget } from './pathGuard.mjs';
import { redactText, stableHash } from './redact.mjs';
import { AUDIT_SCHEMA_VERSION, SEVERITY_RANK, validateReviewInput } from './schema.mjs';

/**
 * 独立 audit.sqlite 幂等存储。
 * 绝不写入生产 state.sqlite / cross-harness.sqlite。
 * 支持：幂等事件与关联图入库、候选 upsert（不覆盖人工复核）、复核台账、校准统计、L2 归因记录。
 */
export class AuditStore {
  constructor(dbPath, options = {}) {
    this.dbPath = dbPath;
    if (!options.skipTargetCheck) {
      assertSafeAuditDbTarget(dbPath);
    }
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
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
        turn_id TEXT,
        step_id TEXT,
        reply_to TEXT,
        kind TEXT NOT NULL,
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
        session_id TEXT NOT NULL,
        turn_id TEXT,
        title TEXT NOT NULL,
        summary_redacted TEXT NOT NULL,
        chain_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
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
        created_at TEXT NOT NULL,
        FOREIGN KEY (candidate_id) REFERENCES audit_candidates(candidate_id)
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
        UNIQUE(candidate_id, provider, prompt_hash),
        FOREIGN KEY (candidate_id) REFERENCES audit_candidates(candidate_id)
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
        confidence REAL,
        title TEXT,
        summary_redacted TEXT,
        chain_json TEXT,
        evidence_json TEXT,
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
    `);

    // 兼容中转版本（已有 2 列 audit_run_candidates）的平滑补列
    const rcCols = new Set(
      this.db.prepare("PRAGMA table_info('audit_run_candidates')").all().map((r) => String(r.name)),
    );
    const addCols = [
      ['rule_version', 'TEXT'],
      ['severity', 'TEXT'],
      ['attribution', 'TEXT'],
      ['confidence', 'REAL'],
      ['title', 'TEXT'],
      ['summary_redacted', 'TEXT'],
      ['chain_json', 'TEXT'],
      ['evidence_json', 'TEXT'],
      ['turn_id', 'TEXT'],
      ['first_seen_at', 'TEXT'],
      ['last_seen_at', 'TEXT'],
      ['snapshot_origin', "TEXT NOT NULL DEFAULT 'exact'"],
    ];
    for (const [col, def] of addCols) {
      if (!rcCols.has(col)) {
        this.db.exec(`ALTER TABLE audit_run_candidates ADD COLUMN ${col} ${def}`);
      }
    }

    this.backfillLegacyRunsIdempotent();
  }

  /**
   * 幂等迁移旧 audit.sqlite：仅按 first/last 明确归属恢复可证记录，绝不猜中间轮次；
   * 不污染空轮次，不修改 audit_reviews，缺证情况写入 audit_run_provenance 明确披露。
   */
  backfillLegacyRunsIdempotent() {
    const missingRuns = this.db
      .prepare(
        `SELECT r.run_id, r.stats_json, r.rowid AS seq
         FROM audit_runs r
         LEFT JOIN audit_run_provenance p ON p.run_id = r.run_id
         WHERE p.run_id IS NULL
         ORDER BY r.rowid ASC`,
      )
      .all();
    if (!missingRuns.length) return;

    const totalRuns = Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_runs').get().c);
    const hasJoinEvents = this.db.prepare('SELECT 1 FROM audit_run_events WHERE run_id = ? LIMIT 1');
    const hasJoinLinks = this.db.prepare('SELECT 1 FROM audit_run_links WHERE run_id = ? LIMIT 1');
    const hasJoinCands = this.db.prepare('SELECT 1 FROM audit_run_candidates WHERE run_id = ? LIMIT 1');

    const insertEv = this.db.prepare(
      `INSERT OR IGNORE INTO audit_run_events (run_id, dedup_key)
       SELECT ?, dedup_key FROM audit_events WHERE first_seen_run_id = ? OR last_seen_run_id = ?`,
    );
    const insertLk = this.db.prepare(
      `INSERT OR IGNORE INTO audit_run_links (run_id, link_key)
       SELECT ?, link_key FROM audit_links WHERE first_seen_run_id = ? OR last_seen_run_id = ?`,
    );
    const insertCand = this.db.prepare(
      `INSERT OR IGNORE INTO audit_run_candidates (
         run_id, candidate_id, rule_version, severity, attribution, confidence,
         title, summary_redacted, chain_json, evidence_json, turn_id,
         first_seen_at, last_seen_at, snapshot_origin
       )
       SELECT ?, candidate_id, rule_version, severity, attribution, confidence,
              title, summary_redacted, chain_json, evidence_json, turn_id,
              first_seen_at, last_seen_at,
              CASE WHEN first_run_id = last_run_id THEN 'legacy_single_run' ELSE 'legacy_last_known' END
       FROM audit_candidates
       WHERE first_run_id = ? OR last_run_id = ?`,
    );
    const fillMissingCandSnapshots = this.db.prepare(
      `UPDATE audit_run_candidates
       SET rule_version = COALESCE(rule_version, (SELECT rule_version FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           severity = COALESCE(severity, (SELECT severity FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           attribution = COALESCE(attribution, (SELECT attribution FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           confidence = COALESCE(confidence, (SELECT confidence FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           title = COALESCE(title, (SELECT title FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           summary_redacted = COALESCE(summary_redacted, (SELECT summary_redacted FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           chain_json = COALESCE(chain_json, (SELECT chain_json FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           evidence_json = COALESCE(evidence_json, (SELECT evidence_json FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           turn_id = COALESCE(turn_id, (SELECT turn_id FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           first_seen_at = COALESCE(first_seen_at, (SELECT first_seen_at FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           last_seen_at = COALESCE(last_seen_at, (SELECT last_seen_at FROM audit_candidates WHERE candidate_id = audit_run_candidates.candidate_id)),
           snapshot_origin = CASE WHEN snapshot_origin = 'exact' THEN 'legacy_last_known' ELSE snapshot_origin END
       WHERE run_id = ? AND chain_json IS NULL`,
    );
    const insertProv = this.db.prepare(
      `INSERT OR IGNORE INTO audit_run_provenance (
         run_id, exactness, resumed_from_run_id, recovered_events, recovered_links, recovered_candidates,
         expected_events, expected_links, expected_candidates, intermediate_run_gap, continuation_json, note
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of missingRuns) {
        const rid = r.run_id;
        let stats = {};
        try {
          stats = JSON.parse(r.stats_json || '{}');
        } catch {
          stats = {};
        }
        const expectedEvents = typeof stats.dedupedEvents === 'number' ? stats.dedupedEvents : null;
        const expectedLinks = typeof stats.linkCount === 'number' ? stats.linkCount : null;
        const expectedCandidates = typeof stats.candidatesFound === 'number' ? stats.candidatesFound : null;

        const alreadyJoined = Boolean(hasJoinEvents.get(rid) || hasJoinLinks.get(rid) || hasJoinCands.get(rid));
        if (alreadyJoined) {
          fillMissingCandSnapshots.run(rid);
        } else {
          insertEv.run(rid, rid, rid);
          insertLk.run(rid, rid, rid);
          insertCand.run(rid, rid, rid);
        }

        const recovered = this.countForRun(rid);
        const partial =
          (expectedEvents !== null && recovered.events < expectedEvents) ||
          (expectedLinks !== null && recovered.links < expectedLinks) ||
          (expectedCandidates !== null && recovered.candidates < expectedCandidates);
        const hitGapRow = this.db
          .prepare(
            `SELECT COUNT(*) AS c FROM audit_candidates
             WHERE (first_run_id = ? OR last_run_id = ?) AND hit_count > 2`,
          )
          .get(rid, rid);
        const intermediateGap = partial || (totalRuns > 2 && Number(hitGapRow.c) > 0);
        const exactness = alreadyJoined
          ? partial
            ? 'legacy_partial'
            : 'upgraded_from_join_tables'
          : partial
            ? 'legacy_partial'
            : 'legacy_first_last_recovered';

        const notes = [];
        if (alreadyJoined) {
          notes.push('自已有 audit_run_* 关联表补齐快照与来源元信息；无续扫游标。');
        } else {
          notes.push(`旧库升级仅按 first/last 明确归属幂等恢复（绝不猜中间轮次）：events=${recovered.events}/${expectedEvents ?? '未知'}、links=${recovered.links}/${expectedLinks ?? '未知'}、candidates=${recovered.candidates}/${expectedCandidates ?? '未知'}；无续扫游标。`);
        }
        if (partial) {
          notes.push('存在中间轮次缺证或被后续轮次覆写 last_seen/last_run，完整历史请使用 --all-runs 或重扫。');
        }
        insertProv.run(
          rid,
          exactness,
          recovered.events,
          recovered.links,
          recovered.candidates,
          expectedEvents,
          expectedLinks,
          expectedCandidates,
          intermediateGap ? 1 : 0,
          notes.join(' '),
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** 幂等持久化一次离线审计运行（事件 + 关联边 + 候选 + 运行记录） */
  persistRun(bundle, candidates, startedAt = new Date().toISOString()) {
    const completedAt = new Date().toISOString();
    const runId = `run_${stableHash([startedAt, process.pid, crypto.randomUUID(), JSON.stringify(bundle.filters)], 20)}`;

    const upsertEvent = this.db.prepare(`
      INSERT INTO audit_events (
        dedup_key, source_db, source_table, source_ref, event_key, event_id, request_id,
        session_id, parent_session_id, forked_from_id, turn_id, step_id, reply_to,
        kind, trust_boundary, occurred_at, tool_name, replayed, hidden_reasoning_redacted,
        summary_redacted, metadata_json, first_seen_run_id, last_seen_run_id, seen_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(dedup_key) DO UPDATE SET
        last_seen_run_id = excluded.last_seen_run_id,
        seen_count = audit_events.seen_count + 1,
        turn_id = COALESCE(audit_events.turn_id, excluded.turn_id),
        parent_session_id = COALESCE(audit_events.parent_session_id, excluded.parent_session_id),
        forked_from_id = COALESCE(audit_events.forked_from_id, excluded.forked_from_id)
    `);

    const upsertLink = this.db.prepare(`
      INSERT INTO audit_links (link_key, from_node, to_node, relation, source_ref, first_seen_run_id, last_seen_run_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(link_key) DO UPDATE SET last_seen_run_id = excluded.last_seen_run_id
    `);

    const upsertCandidate = this.db.prepare(`
      INSERT INTO audit_candidates (
        candidate_id, rule_id, rule_version, category, severity, attribution,
        session_id, turn_id, title, summary_redacted, chain_json, evidence_json,
        confidence, first_seen_at, last_seen_at, first_run_id, last_run_id, hit_count, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'open')
      ON CONFLICT(candidate_id) DO UPDATE SET
        rule_version = excluded.rule_version,
        last_seen_at = COALESCE(excluded.last_seen_at, audit_candidates.last_seen_at),
        last_run_id = excluded.last_run_id,
        hit_count = audit_candidates.hit_count + 1,
        chain_json = excluded.chain_json,
        evidence_json = excluded.evidence_json
    `);

    const insertRun = this.db.prepare(`
      INSERT INTO audit_runs (
        run_id, schema_version, started_at, completed_at, sources_json, skipped_tables_json,
        filters_json, stats_json, gaps_json, rust_bg_summary_json, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed')
    `);
    const linkRunEvent = this.db.prepare('INSERT OR IGNORE INTO audit_run_events (run_id, dedup_key) VALUES (?, ?)');
    const linkRunLink = this.db.prepare('INSERT OR IGNORE INTO audit_run_links (run_id, link_key) VALUES (?, ?)');
    const linkRunCandidate = this.db.prepare(`
      INSERT OR REPLACE INTO audit_run_candidates (
        run_id, candidate_id, rule_version, severity, attribution, confidence,
        title, summary_redacted, chain_json, evidence_json, turn_id,
        first_seen_at, last_seen_at, snapshot_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'exact')
    `);
    const insertProvenance = this.db.prepare(`
      INSERT INTO audit_run_provenance (
        run_id, exactness, resumed_from_run_id, recovered_events, recovered_links, recovered_candidates,
        expected_events, expected_links, expected_candidates, intermediate_run_gap, continuation_json, note
      ) VALUES (?, 'exact', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const ev of bundle.events) {
        upsertEvent.run(
          ev.dedupKey,
          ev.sourceDb,
          ev.sourceTable,
          ev.sourceRef,
          ev.eventKey ?? null,
          ev.eventId ?? null,
          ev.requestId ?? null,
          ev.sessionId ?? null,
          ev.parentSessionId ?? null,
          ev.forkedFromId ?? null,
          ev.turnId ?? null,
          ev.stepId ?? null,
          ev.replyTo ?? null,
          ev.kind,
          ev.trustBoundary,
          ev.timestamp ?? null,
          ev.toolName ?? null,
          ev.replayed ? 1 : 0,
          ev.hiddenReasoningRedacted ? 1 : 0,
          ev.summaryRedacted,
          JSON.stringify(ev.metadata || {}),
          runId,
          runId,
        );
        linkRunEvent.run(runId, ev.dedupKey);
      }

      for (const lk of bundle.links) {
        upsertLink.run(lk.linkKey, lk.fromNode, lk.toNode, lk.relation, lk.sourceRef, runId, runId);
        linkRunLink.run(runId, lk.linkKey);
      }

      for (const c of candidates) {
        upsertCandidate.run(
          c.candidateId,
          c.ruleId,
          c.ruleVersion,
          c.category,
          c.severity,
          c.attribution,
          c.sessionId,
          c.turnId ?? null,
          c.title,
          c.summaryRedacted,
          JSON.stringify(c.chain),
          JSON.stringify(c.evidence),
          c.confidence,
          c.firstSeenAt ?? null,
          c.lastSeenAt ?? null,
          runId,
          runId,
        );
        linkRunCandidate.run(
          runId,
          c.candidateId,
          c.ruleVersion,
          c.severity,
          c.attribution,
          c.confidence,
          c.title,
          c.summaryRedacted,
          JSON.stringify(c.chain),
          JSON.stringify(c.evidence),
          c.turnId ?? null,
          c.firstSeenAt ?? null,
          c.lastSeenAt ?? null,
        );
      }

      insertRun.run(
        runId,
        AUDIT_SCHEMA_VERSION,
        startedAt,
        completedAt,
        JSON.stringify(bundle.sources),
        JSON.stringify(bundle.skippedTables),
        JSON.stringify(bundle.filters),
        JSON.stringify({ ...bundle.stats, candidatesFound: candidates.length }),
        JSON.stringify(bundle.gaps),
        bundle.rustBgSummary ? JSON.stringify(bundle.rustBgSummary) : null,
      );
      insertProvenance.run(
        runId,
        bundle.continuation?.resumedFromRunId || null,
        bundle.events.length,
        bundle.links.length,
        candidates.length,
        bundle.events.length,
        bundle.links.length,
        candidates.length,
        bundle.continuation ? JSON.stringify(bundle.continuation) : null,
        bundle.continuation?.resumedFromRunId
          ? `接续自已完成轮次 ${bundle.continuation.resumedFromRunId}`
          : '完整轮次快照',
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { runId, completedAt };
  }

  /** 添加人工复核记录并更新候选 status（不删除原始 L1 判定） */
  addReview(input) {
    const errors = validateReviewInput(input);
    if (errors.length) {
      throw new Error(`复核参数无效: ${errors.join('; ')}`);
    }
    const existing = this.db.prepare('SELECT candidate_id FROM audit_candidates WHERE candidate_id = ?').get(input.candidateId);
    if (!existing) {
      throw new Error(`未找到候选: ${input.candidateId}`);
    }
    const createdAt = input.createdAt || new Date().toISOString();
    const reviewer = redactText(input.reviewer || 'human', 64);
    const notes = redactText(input.notes || '', 500);
    const reviewId = `rev_${stableHash([input.candidateId, reviewer, input.verdict, createdAt, notes], 16)}`;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO audit_reviews (
          review_id, candidate_id, reviewer, verdict, corrected_severity, corrected_attribution, notes_redacted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reviewId,
        input.candidateId,
        reviewer,
        input.verdict,
        input.correctedSeverity ?? null,
        input.correctedAttribution ?? null,
        notes,
        createdAt,
      );
      this.db.prepare('UPDATE audit_candidates SET status = ? WHERE candidate_id = ?').run(input.verdict, input.candidateId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { reviewId, candidateId: input.candidateId, verdict: input.verdict, createdAt };
  }

  /** 保存已通过 schema 与引用校验的离线 L2 归因结果 */
  saveL2Attributions(acceptedItems) {
    const stmt = this.db.prepare(`
      INSERT INTO audit_l2_attributions (candidate_id, provider, model, prompt_hash, result_json, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(candidate_id, provider, prompt_hash) DO UPDATE SET
        result_json = excluded.result_json,
        model = excluded.model,
        status = excluded.status,
        created_at = excluded.created_at
    `);
    const now = new Date().toISOString();
    let saved = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of acceptedItems) {
        stmt.run(item.candidateId, item.provider, item.model, item.promptHash, JSON.stringify(item.result), item.status, now);
        saved++;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return saved;
  }

  decodeRunRow(row) {
    if (!row) return null;
    const prov = this.db.prepare('SELECT * FROM audit_run_provenance WHERE run_id = ?').get(row.run_id);
    return {
      runId: row.run_id,
      schemaVersion: row.schema_version,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      sources: JSON.parse(row.sources_json),
      skippedTables: JSON.parse(row.skipped_tables_json),
      filters: JSON.parse(row.filters_json),
      stats: JSON.parse(row.stats_json),
      gaps: JSON.parse(row.gaps_json),
      rustBgSummary: row.rust_bg_summary_json ? JSON.parse(row.rust_bg_summary_json) : null,
      status: row.status,
      provenance: prov
        ? {
            exactness: prov.exactness,
            resumedFromRunId: prov.resumed_from_run_id || null,
            recoveredEvents: prov.recovered_events,
            recoveredLinks: prov.recovered_links,
            recoveredCandidates: prov.recovered_candidates,
            expectedEvents: prov.expected_events,
            expectedLinks: prov.expected_links,
            expectedCandidates: prov.expected_candidates,
            intermediateRunGap: Boolean(prov.intermediate_run_gap),
            continuation: prov.continuation_json ? JSON.parse(prov.continuation_json) : null,
            note: prov.note || '',
          }
        : null,
    };
  }

  getRun(runId) {
    return this.decodeRunRow(this.db.prepare('SELECT * FROM audit_runs WHERE run_id = ?').get(runId));
  }

  getLatestRun() {
    return this.decodeRunRow(this.db.prepare('SELECT * FROM audit_runs ORDER BY rowid DESC LIMIT 1').get());
  }

  countForRun(runId) {
    return {
      events: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_run_events WHERE run_id = ?').get(runId).c),
      links: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_run_links WHERE run_id = ?').get(runId).c),
      candidates: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_run_candidates WHERE run_id = ?').get(runId).c),
    };
  }

  listCandidates(filter = {}) {
    const clauses = [];
    const params = [];
    let selectSql = `c.*, NULL AS _rc_origin`;
    let fromSql = 'audit_candidates c';
    if (filter.runId) {
      selectSql = `
        c.candidate_id, c.rule_id, c.category, c.session_id,
        c.first_run_id, c.last_run_id, c.hit_count, c.status,
        COALESCE(rc.rule_version, c.rule_version) AS rule_version,
        COALESCE(rc.severity, c.severity) AS severity,
        COALESCE(rc.attribution, c.attribution) AS attribution,
        COALESCE(rc.confidence, c.confidence) AS confidence,
        COALESCE(rc.title, c.title) AS title,
        COALESCE(rc.summary_redacted, c.summary_redacted) AS summary_redacted,
        COALESCE(rc.chain_json, c.chain_json) AS chain_json,
        COALESCE(rc.evidence_json, c.evidence_json) AS evidence_json,
        COALESCE(rc.turn_id, c.turn_id) AS turn_id,
        COALESCE(rc.first_seen_at, c.first_seen_at) AS first_seen_at,
        COALESCE(rc.last_seen_at, c.last_seen_at) AS last_seen_at,
        rc.snapshot_origin AS _rc_origin
      `;
      fromSql += ' INNER JOIN audit_run_candidates rc ON rc.candidate_id = c.candidate_id';
      clauses.push('rc.run_id = ?');
      params.push(filter.runId);
    }
    if (filter.sessionId) {
      clauses.push('c.session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.severity) {
      clauses.push(`${filter.runId ? 'COALESCE(rc.severity, c.severity)' : 'c.severity'} = ?`);
      params.push(filter.severity);
    }
    if (filter.category) {
      clauses.push('c.category = ?');
      params.push(filter.category);
    }
    if (filter.status) {
      clauses.push('c.status = ?');
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT ${selectSql} FROM ${fromSql} ${where}`).all(...params);
    const latestReviewStmt = this.db.prepare('SELECT * FROM audit_reviews WHERE candidate_id = ? ORDER BY created_at DESC LIMIT 1');
    const latestL2Stmt = this.db.prepare('SELECT * FROM audit_l2_attributions WHERE candidate_id = ? ORDER BY id DESC LIMIT 1');
    return rows
      .map((r) => {
        const rev = latestReviewStmt.get(r.candidate_id);
        const l2 = latestL2Stmt.get(r.candidate_id);
        return {
          candidateId: r.candidate_id,
          ruleId: r.rule_id,
          ruleVersion: r.rule_version,
          category: r.category,
          severity: r.severity,
          attribution: r.attribution,
          sessionId: r.session_id,
          turnId: r.turn_id,
          title: r.title,
          summaryRedacted: r.summary_redacted,
          chain: JSON.parse(r.chain_json),
          evidence: JSON.parse(r.evidence_json),
          confidence: r.confidence,
          snapshotOrigin: r._rc_origin || 'latest',
          firstSeenAt: r.first_seen_at,
          lastSeenAt: r.last_seen_at,
          firstRunId: r.first_run_id,
          lastRunId: r.last_run_id,
          hitCount: r.hit_count,
          status: r.status,
          latestReview: rev
            ? {
                reviewId: rev.review_id,
                reviewer: rev.reviewer,
                verdict: rev.verdict,
                correctedSeverity: rev.corrected_severity,
                correctedAttribution: rev.corrected_attribution,
                notesRedacted: rev.notes_redacted,
                createdAt: rev.created_at,
              }
            : null,
          latestL2: l2
            ? {
                provider: l2.provider,
                model: l2.model,
                result: JSON.parse(l2.result_json),
                createdAt: l2.created_at,
              }
            : null,
        };
      })
      .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.candidateId.localeCompare(b.candidateId));
  }

  /** 基于人工复核计算校准指标并写入 audit_calibration；可按 runId 隔离或全库历史统计 */
  computeCalibration(runId = null, options = {}) {
    const filter = options.scope === 'run' && runId ? { runId } : {};
    const candidates = this.listCandidates(filter);
    const byRule = {};
    const byCategory = {};
    const bySeverity = {};
    let totalCandidates = candidates.length;
    let reviewed = 0;
    let tp = 0;
    let fp = 0;
    let needsMore = 0;
    let acceptedRisk = 0;
    let severityAdjusted = 0;
    let attributionAdjusted = 0;

    const bump = (bucket, key, verdict) => {
      if (!bucket[key]) {
        bucket[key] = { total: 0, reviewed: 0, true_positive: 0, false_positive: 0, needs_more_evidence: 0, accepted_risk: 0 };
      }
      bucket[key].total++;
      if (verdict) {
        bucket[key].reviewed++;
        bucket[key][verdict] = (bucket[key][verdict] || 0) + 1;
      }
    };

    for (const c of candidates) {
      const verdict = c.latestReview?.verdict || null;
      bump(byRule, c.ruleId, verdict);
      bump(byCategory, c.category, verdict);
      bump(bySeverity, c.severity, verdict);
      if (verdict) {
        reviewed++;
        if (verdict === 'true_positive') tp++;
        else if (verdict === 'false_positive') fp++;
        else if (verdict === 'needs_more_evidence') needsMore++;
        else if (verdict === 'accepted_risk') acceptedRisk++;
        if (c.latestReview.correctedSeverity && c.latestReview.correctedSeverity !== c.severity) severityAdjusted++;
        if (c.latestReview.correctedAttribution && c.latestReview.correctedAttribution !== c.attribution) attributionAdjusted++;
      }
    }

    const addRates = (bucket) => {
      for (const stat of Object.values(bucket)) {
        const denom = stat.true_positive + stat.false_positive;
        stat.precision = denom > 0 ? Number((stat.true_positive / denom).toFixed(4)) : null;
        // FP/(TP+FP) 仅为已判定候选中的误报占比（FDR），不是真实 FPR=FP/(FP+TN)
        stat.falseDiscoveryRate = denom > 0 ? Number((stat.false_positive / denom).toFixed(4)) : null;
        stat.falsePositiveRate = null;
        stat.falseNegativeRate = null;
      }
    };
    addRates(byRule);
    addRates(byCategory);
    addRates(bySeverity);

    const denom = tp + fp;
    const metrics = {
      computedAt: new Date().toISOString(),
      totalCandidates,
      reviewed,
      unreviewed: totalCandidates - reviewed,
      truePositive: tp,
      falsePositive: fp,
      trueNegative: null,
      falseNegative: null,
      needsMoreEvidence: needsMore,
      acceptedRisk,
      precision: denom > 0 ? Number((tp / denom).toFixed(4)) : null,
      falseDiscoveryRate: denom > 0 ? Number((fp / denom).toFixed(4)) : null,
      falsePositiveRate: null,
      falseNegativeRate: null,
      rateLimitation: '缺少真阴性(TN)与假阴性(FN)全量标注，无法计算真实误报率(FPR=FP/(FP+TN))与漏报率(FNR=FN/(TP+FN))；当前 falseDiscoveryRate=FP/(TP+FP) 仅表示已判定候选中的误报占比(FDR)。',
      severityAdjusted,
      attributionAdjusted,
      byRule,
      byCategory,
      bySeverity,
    };

    this.db.prepare('INSERT INTO audit_calibration (run_id, computed_at, metrics_json) VALUES (?, ?, ?)').run(
      runId,
      metrics.computedAt,
      JSON.stringify(metrics),
    );
    return metrics;
  }

  counts() {
    return {
      runs: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_runs').get().c),
      events: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_events').get().c),
      links: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_links').get().c),
      candidates: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_candidates').get().c),
      reviews: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_reviews').get().c),
      l2Attributions: Number(this.db.prepare('SELECT COUNT(*) AS c FROM audit_l2_attributions').get().c),
    };
  }

  close() {
    this.db.close();
  }
}
