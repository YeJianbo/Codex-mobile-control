//! Read-only SQLite projections for `ArtifactRegistry` (`collaboration_artifacts`).
//! Supports batched `latest_scopes`, single `get` (latest or historical revision),
//! `list_since` (ordered by `scope_revision` with optional limit), bounded `recent`,
//! and `match_locations`: the `task_locations` relevance filter and scoring used by
//! `SubagentContextBoard.match`, applied here so unrelated artifact bodies stay in Rust.
//! Never writes or creates tables; missing file or table yields empty results.

use rusqlite::{
    params, params_from_iter, types::Value as SqlValue, Connection, OpenFlags, OptionalExtension,
};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

fn table_exists(db: &Connection, name: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get::<_, bool>(0),
    )
    .map_err(|_| "schema check failed".into())
}

fn parse_string_array(raw: &str, field: &str) -> Result<Value, String> {
    let parsed: Value =
        serde_json::from_str(raw).map_err(|_| format!("invalid json in {field}"))?;
    let Some(items) = parsed.as_array() else {
        return Err(format!(
            "stored artifact field {field} is not a string array"
        ));
    };
    if items.iter().any(|item| !item.is_string()) {
        return Err(format!(
            "stored artifact field {field} is not a string array"
        ));
    }
    Ok(parsed)
}

fn map_artifact(r: &rusqlite::Row<'_>) -> Result<Value, String> {
    let scope_key: String = r.get(0).map_err(|_| "bad column")?;
    let artifact_id: String = r.get(1).map_err(|_| "bad column")?;
    let revision: i64 = r.get(2).map_err(|_| "bad column")?;
    let scope_revision: i64 = r.get(3).map_err(|_| "bad column")?;
    let producer_task_id: String = r.get(4).map_err(|_| "bad column")?;
    let summary: String = r.get(5).map_err(|_| "bad column")?;
    let files_raw: String = r.get(6).map_err(|_| "bad column")?;
    let contracts_raw: String = r.get(7).map_err(|_| "bad column")?;
    let verification_raw: Option<String> = r.get(8).map_err(|_| "bad column")?;
    let remaining_raw: Option<String> = r.get(9).map_err(|_| "bad column")?;
    let breaking: i64 = r.get(10).map_err(|_| "bad column")?;
    let created_at: String = r.get(11).map_err(|_| "bad column")?;
    let updated_at: String = r.get(12).map_err(|_| "bad column")?;

    let mut obj = Map::new();
    obj.insert("scopeKey".into(), Value::String(scope_key));
    obj.insert("artifactId".into(), Value::String(artifact_id));
    obj.insert("revision".into(), Value::from(revision));
    obj.insert("scopeRevision".into(), Value::from(scope_revision));
    obj.insert("producerTaskId".into(), Value::String(producer_task_id));
    obj.insert("summary".into(), Value::String(summary));
    obj.insert("files".into(), parse_string_array(&files_raw, "files")?);
    obj.insert(
        "contracts".into(),
        parse_string_array(&contracts_raw, "contracts")?,
    );
    obj.insert("breaking".into(), Value::Bool(breaking != 0));
    obj.insert("createdAt".into(), Value::String(created_at));
    obj.insert("updatedAt".into(), Value::String(updated_at));
    if let Some(raw) = verification_raw {
        let parsed: Value = serde_json::from_str(&raw).map_err(|_| "invalid verification json")?;
        obj.insert("verification".into(), parsed);
    }
    if let Some(raw) = remaining_raw {
        obj.insert("remaining".into(), parse_string_array(&raw, "remaining")?);
    }
    Ok(Value::Object(obj))
}

fn run_latest_scopes(db: &Connection, input: &Value) -> Result<Value, String> {
    let scope_keys: Vec<String> = input["scopeKeys"]
        .as_array()
        .ok_or("missing scopeKeys")?
        .iter()
        .filter_map(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .collect();
    if scope_keys.is_empty() || !table_exists(db, "collaboration_artifacts")? {
        return Ok(json!({ "byScope": {} }));
    }
    let encoded = serde_json::to_string(&scope_keys).map_err(|_| "encode failed")?;
    // Rank only the current revision keys. Keep timestamp ties so the bus
    // can apply its locale-aware artifactId ordering across several scopes.
    let limit = input["summaryLimit"].as_i64().filter(|n| *n > 0);
    let detail = if limit.is_some() {
        "NULL, NULL"
    } else {
        "a.verification_json, a.remaining_json"
    };
    let sql = format!(
        "WITH latest AS (
            SELECT scope_key, artifact_id, MAX(revision) AS revision
            FROM collaboration_artifacts
            WHERE scope_key IN (SELECT value FROM json_each(?1))
            GROUP BY scope_key, artifact_id
         ), ranked AS (
            SELECT a.rowid AS rid, RANK() OVER (
                PARTITION BY a.scope_key ORDER BY a.updated_at DESC
            ) AS pos
            FROM latest JOIN collaboration_artifacts a USING(scope_key, artifact_id, revision)
         )
         SELECT a.scope_key, a.artifact_id, a.revision, a.scope_revision, a.producer_task_id,
                a.summary, a.files_json, a.contracts_json, {detail},
                a.breaking, a.created_at, a.updated_at
         FROM ranked JOIN collaboration_artifacts a ON a.rowid=ranked.rid
         WHERE ?2 IS NULL OR ranked.pos<=?2
         ORDER BY a.scope_key, a.artifact_id"
    );
    let mut stmt = db.prepare(&sql).map_err(|_| "query failed")?;
    let mut by_scope: Map<String, Value> = Map::new();
    let mut cursor = stmt
        .query(params![encoded, limit])
        .map_err(|_| "query failed")?;
    while let Some(row) = cursor.next().map_err(|_| "read failed")? {
        let artifact = map_artifact(row)?;
        let key = artifact["scopeKey"].as_str().unwrap_or_default().to_owned();
        let entry = by_scope
            .entry(key)
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Some(arr) = entry.as_array_mut() {
            arr.push(artifact);
        }
    }
    Ok(json!({ "byScope": Value::Object(by_scope) }))
}

fn run_get(db: &Connection, input: &Value) -> Result<Value, String> {
    let scope_key = input["scopeKey"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("missing scopeKey")?;
    let artifact_id = input["artifactId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("missing artifactId")?;
    let revision = input.get("revision").and_then(Value::as_i64);
    if !table_exists(db, "collaboration_artifacts")? {
        return Ok(json!({ "artifact": Value::Null }));
    }
    let artifact = match revision {
        Some(rev) if rev >= 1 => {
            let mut stmt = db
                .prepare(
                    "SELECT scope_key, artifact_id, revision, scope_revision, producer_task_id,
                            summary, files_json, contracts_json, verification_json, remaining_json,
                            breaking, created_at, updated_at
                     FROM collaboration_artifacts
                     WHERE scope_key=?1 AND artifact_id=?2 AND revision=?3",
                )
                .map_err(|_| "query failed")?;
            let mut cursor = stmt
                .query(params![scope_key, artifact_id, rev])
                .map_err(|_| "query failed")?;
            match cursor.next().map_err(|_| "read failed")? {
                Some(row) => Some(map_artifact(row)?),
                None => None,
            }
        }
        Some(_) => return Err("invalid revision".into()),
        None => {
            let mut stmt = db
                .prepare(
                    "SELECT scope_key, artifact_id, revision, scope_revision, producer_task_id,
                            summary, files_json, contracts_json, verification_json, remaining_json,
                            breaking, created_at, updated_at
                     FROM collaboration_artifacts
                     WHERE scope_key=?1 AND artifact_id=?2
                     ORDER BY revision DESC LIMIT 1",
                )
                .map_err(|_| "query failed")?;
            let mut cursor = stmt
                .query(params![scope_key, artifact_id])
                .map_err(|_| "query failed")?;
            match cursor.next().map_err(|_| "read failed")? {
                Some(row) => Some(map_artifact(row)?),
                None => None,
            }
        }
    };
    Ok(json!({ "artifact": artifact }))
}

fn run_list_since(db: &Connection, input: &Value) -> Result<Value, String> {
    let scope_key = input["scopeKey"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("missing scopeKey")?;
    let since = input
        .get("sinceRevision")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    let limit = input
        .get("limit")
        .and_then(Value::as_i64)
        .filter(|n| *n > 0)
        .map(|n| n.min(500));
    if !table_exists(db, "collaboration_artifacts")? {
        return Ok(json!({
            "artifacts": [],
            "latestRevision": 0,
            "sinceRevision": since,
        }));
    }
    let (sql, params): (&str, Vec<SqlValue>) = match limit {
        Some(lim) => (
            "SELECT scope_key, artifact_id, revision, scope_revision, producer_task_id,
                    summary, files_json, contracts_json, verification_json, remaining_json,
                    breaking, created_at, updated_at
             FROM collaboration_artifacts
             WHERE scope_key=?1 AND scope_revision>?2
             ORDER BY scope_revision ASC LIMIT ?3",
            vec![
                SqlValue::Text(scope_key.to_owned()),
                SqlValue::Integer(since),
                SqlValue::Integer(lim),
            ],
        ),
        None => (
            "SELECT scope_key, artifact_id, revision, scope_revision, producer_task_id,
                    summary, files_json, contracts_json, verification_json, remaining_json,
                    breaking, created_at, updated_at
             FROM collaboration_artifacts
             WHERE scope_key=?1 AND scope_revision>?2
             ORDER BY scope_revision ASC",
            vec![
                SqlValue::Text(scope_key.to_owned()),
                SqlValue::Integer(since),
            ],
        ),
    };
    let mut artifacts = Vec::new();
    {
        let mut stmt = db.prepare(sql).map_err(|_| "query failed")?;
        let mut cursor = stmt
            .query(params_from_iter(params.iter()))
            .map_err(|_| "query failed")?;
        while let Some(row) = cursor.next().map_err(|_| "read failed")? {
            artifacts.push(map_artifact(row)?);
        }
    }
    let latest_revision: i64 = db
        .query_row(
            "SELECT COALESCE(MAX(scope_revision), 0) FROM collaboration_artifacts WHERE scope_key=?1",
            [scope_key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "query failed")?
        .unwrap_or(0);
    Ok(json!({
        "artifacts": artifacts,
        "latestRevision": latest_revision,
        "sinceRevision": since,
    }))
}

fn run_recent(db: &Connection, input: &Value) -> Result<Value, String> {
    let scope_key = input["scopeKey"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("missing scopeKey")?;
    let limit = input["limit"]
        .as_i64()
        .ok_or("missing limit")?
        .clamp(1, 100);
    if !table_exists(db, "collaboration_artifacts")? {
        return Ok(json!({ "artifacts": [] }));
    }
    let mut stmt = db
        .prepare(
            "SELECT scope_key, artifact_id, revision, scope_revision, producer_task_id,
                    summary, files_json, contracts_json, verification_json, remaining_json,
                    breaking, created_at, updated_at
             FROM collaboration_artifacts a
             WHERE scope_key=?1 AND NOT EXISTS (
                SELECT 1 FROM collaboration_artifacts newer
                WHERE newer.scope_key=a.scope_key
                  AND newer.artifact_id=a.artifact_id
                  AND newer.revision>a.revision
             )
             ORDER BY scope_revision DESC LIMIT ?2",
        )
        .map_err(|_| "query failed")?;
    let mut artifacts = Vec::new();
    let mut cursor = stmt
        .query(params![scope_key, limit])
        .map_err(|_| "query failed")?;
    while let Some(row) = cursor.next().map_err(|_| "read failed")? {
        artifacts.push(map_artifact(row)?);
    }
    Ok(json!({ "artifacts": artifacts }))
}

// Mirrors `terms()` in subagentContextBoard.ts: ASCII words of 3..64 chars
// (whole word plus >=4-char camelCase parts) and Han bigrams, minus the same
// ignored set, capped at 80 tokens. The goal side still tokenizes in TS and
// arrives as `queryTokens`; only the short file/symbol text is scanned here.
const IGNORED_TERMS: &[&str] = &[
    "src", "server", "test", "tests", "index", "main", "readme", "任务", "检查", "修改", "实现",
    "优化", "代码", "验证", "修复", "文件", "定位", "分析", "处理", "测试", "确认", "问题", "完成",
];

fn is_han(c: char) -> bool {
    let cp = c as u32;
    (0x3400..=0x4dbf).contains(&cp)
        || (0x4e00..=0x9fff).contains(&cp)
        || (0xf900..=0xfaff).contains(&cp)
        || (0x20000..=0x2a6df).contains(&cp)
        || (0x2a700..=0x2b81f).contains(&cp)
        || (0x2b820..=0x2ceaf).contains(&cp)
        || (0x2ceb0..=0x2ebef).contains(&cp)
        || (0x30000..=0x3134f).contains(&cp)
}

#[derive(Clone, Copy)]
enum WordKind {
    Ascii,
    Han,
}

fn scan_words(text: &str) -> Vec<(String, WordKind)> {
    let chars: Vec<char> = text.chars().collect();
    let mut words = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_ascii_alphabetic() {
            let mut end = i + 1;
            while end < chars.len() && chars[end].is_ascii_alphanumeric() {
                end += 1;
            }
            if end - i >= 3 {
                let take = (end - i).min(64);
                words.push((chars[i..i + take].iter().collect(), WordKind::Ascii));
                i += take;
            } else {
                i += 1;
            }
        } else if is_han(c) {
            let mut end = i + 1;
            while end < chars.len() && is_han(chars[end]) {
                end += 1;
            }
            if end - i >= 2 {
                words.push((chars[i..end].iter().collect(), WordKind::Han));
                i = end;
            } else {
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    words
}

fn term_tokens(text: &str) -> HashSet<String> {
    fn add(part: &str, tokens: &mut HashSet<String>) {
        let lower = part.to_lowercase();
        if !IGNORED_TERMS.contains(&lower.as_str()) {
            tokens.insert(lower);
        }
    }
    let mut tokens: HashSet<String> = HashSet::new();
    for (word, kind) in scan_words(text) {
        match kind {
            WordKind::Ascii => {
                add(&word, &mut tokens);
                let chars: Vec<char> = word.chars().collect();
                let mut start = 0;
                for idx in 1..chars.len() {
                    if chars[idx - 1].is_ascii_lowercase() && chars[idx].is_ascii_uppercase() {
                        if idx - start >= 4 {
                            add(&chars[start..idx].iter().collect::<String>(), &mut tokens);
                        }
                        start = idx;
                    }
                }
                if chars.len() - start >= 4 {
                    add(&chars[start..].iter().collect::<String>(), &mut tokens);
                }
            }
            WordKind::Han => {
                let chars: Vec<char> = word.chars().collect();
                for pair in chars.windows(2) {
                    add(&pair.iter().collect::<String>(), &mut tokens);
                }
            }
        }
        if tokens.len() >= 80 {
            break;
        }
    }
    tokens
}

fn file_stem(file: &str) -> &str {
    let base = file
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(file);
    match base.rfind('.') {
        Some(pos) if pos > 0 => &base[..pos],
        _ => base,
    }
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(_) => "[object Object]".into(),
    }
}

struct ScoredCandidate {
    score: i64,
    source: usize,
    value: Value,
}

// Same candidate set and scoring as the TS loop this replaces: latest
// revision per artifact within the recent window, other producers only,
// `task_locations` anchors in the caller's repo, kept when the file/symbol
// matches exactly, shares an identifier token, or the artifact keywords
// share >=2 tokens with the goal. Score: exact 20 + 4/hit + min(shared, 4)
// + line present. Only verified source rounds participate in the ranking.
fn run_match_locations(db: &Connection, input: &Value) -> Result<Value, String> {
    let scope_key = input["scopeKey"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("missing scopeKey")?;
    let limit = input
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(32)
        .clamp(1, 100);
    if !table_exists(db, "collaboration_artifacts")? {
        return Ok(json!({ "verified": true, "candidates": [] }));
    }
    let query: HashSet<String> = input["queryTokens"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let goal_lower = input["goalLower"].as_str().unwrap_or_default();
    let exclude_producer = input["excludeProducerTaskId"].as_str().unwrap_or_default();
    let repo = input["repo"].as_str();
    let mut stmt = db
        .prepare(
            "SELECT producer_task_id, verification_json
             FROM collaboration_artifacts a
             WHERE scope_key=?1 AND NOT EXISTS (
                SELECT 1 FROM collaboration_artifacts newer
                WHERE newer.scope_key=a.scope_key
                  AND newer.artifact_id=a.artifact_id
                  AND newer.revision>a.revision
             )
             ORDER BY scope_revision DESC LIMIT ?2",
        )
        .map_err(|_| "query failed")?;
    let mut rows: Vec<(String, Option<String>)> = Vec::new();
    {
        let mut cursor = stmt
            .query(params![scope_key, limit])
            .map_err(|_| "query failed")?;
        while let Some(row) = cursor.next().map_err(|_| "read failed")? {
            rows.push((
                row.get(0).map_err(|_| "bad column")?,
                row.get(1).map_err(|_| "bad column")?,
            ));
        }
    }
    let mut candidates: Vec<ScoredCandidate> = Vec::new();
    let mut keys = Vec::new();
    for (producer, verification_raw) in &rows {
        let Some(raw) = verification_raw else {
            continue;
        };
        let verification: Value =
            serde_json::from_str(raw).map_err(|_| "invalid verification json")?;
        if producer == exclude_producer {
            continue;
        }
        if verification["source"].as_str() != Some("task_locations") {
            continue;
        }
        let Some(keywords) = verification["keywords"].as_array() else {
            continue;
        };
        let Some(anchors) = verification["anchors"].as_array() else {
            continue;
        };
        let shared = keywords
            .iter()
            .filter(|k| k.as_str().map(|s| query.contains(s)).unwrap_or(false))
            .count();
        let round_id = js_string(verification.get("roundId"));
        let version = js_string(verification.get("version"));
        let check = verification["check"].as_str();
        let source = keys.len();
        for anchor in anchors {
            let Some(file) = anchor["file"].as_str() else {
                continue;
            };
            match anchor.get("worktree") {
                None | Some(Value::Null) => {}
                Some(Value::String(w)) if w.is_empty() => {}
                Some(Value::String(w)) => {
                    if repo != Some(w.as_str()) {
                        continue;
                    }
                }
                Some(_) => continue,
            }
            let symbol = anchor["symbol"].as_str().filter(|s| !s.is_empty());
            let identifiers = term_tokens(&format!(
                "{} {}",
                file_stem(file),
                symbol.unwrap_or_default()
            ));
            let hits = identifiers
                .iter()
                .filter(|t| query.contains(t.as_str()))
                .count();
            let exact = goal_lower.contains(&file.to_lowercase())
                || symbol
                    .map(|s| goal_lower.contains(&s.to_lowercase()))
                    .unwrap_or(false);
            if !exact && hits == 0 && shared < 2 {
                continue;
            }
            let has_line = anchor
                .get("line")
                .and_then(Value::as_f64)
                .map(|n| n != 0.0)
                .unwrap_or(false);
            let score = (if exact { 20 } else { 0 })
                + (hits as i64) * 4
                + (shared.min(4) as i64)
                + if has_line { 1 } else { 0 };
            let mut obj = Map::new();
            obj.insert("file".into(), Value::String(file.to_owned()));
            if let Some(line) = anchor.get("line") {
                if line.is_number() {
                    obj.insert("line".into(), line.clone());
                }
            }
            if let Some(s) = symbol {
                obj.insert("symbol".into(), Value::String(s.to_owned()));
            }
            if let Some(s) = anchor["stamp"].as_str() {
                obj.insert("stamp".into(), Value::String(s.to_owned()));
            }
            if let Some(w) = anchor["worktree"].as_str().filter(|s| !s.is_empty()) {
                obj.insert("worktree".into(), Value::String(w.to_owned()));
            }
            obj.insert("score".into(), Value::from(score));
            if keys.len() == source {
                keys.push(json!([producer, round_id, version]));
            }
            if let Some(c) = check {
                obj.insert("check".into(), Value::String(c.to_owned()));
            }
            candidates.push(ScoredCandidate {
                score,
                source,
                value: Value::Object(obj),
            });
        }
    }
    // The task DB is distinct from the artifact registry. Resolve every
    // source against one read-only snapshot before choosing a winner per file.
    if !candidates.is_empty() {
        let source = &input["source"];
        let task_db = Connection::open_with_flags(
            source["file"].as_str().ok_or("missing task file")?,
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .map_err(|_| "task open failed")?;
        task_db
            .busy_timeout(Duration::from_millis(100))
            .map_err(|_| "busy")?;
        let mut check = task_db
            .prepare(
                "SELECT j.key FROM json_each(?1) j
             JOIN rounds r ON r.id=json_extract(j.value,'$[1]')
             JOIN tasks t ON t.id=r.taskId
             WHERE t.id=json_extract(j.value,'$[0]') AND t.parentId=?2 AND t.projectPath=?3
               AND t.hidden=0 AND r.localError IS NULL AND r.localState IS NULL
               AND (r.resultVersion IS NULL OR r.resultVersion=json_extract(j.value,'$[2]'))",
            )
            .map_err(|_| "source query failed")?;
        let valid = check
            .query_map(
                params![
                    serde_json::to_string(&keys).map_err(|_| "source encoding failed")?,
                    source["parentId"].as_str().ok_or("missing parent")?,
                    source["projectPath"].as_str().ok_or("missing project")?,
                ],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|_| "source query failed")?
            .collect::<Result<HashSet<_>, _>>()
            .map_err(|_| "source row failed")?;
        let mut positions = std::collections::HashMap::<String, usize>::new();
        let mut best: Vec<ScoredCandidate> = Vec::new();
        for candidate in candidates {
            if !valid.contains(&(candidate.source as i64)) {
                continue;
            }
            let file = candidate.value["file"].as_str().ok_or("missing file")?;
            // Replacing a score keeps its original insertion position, just
            // like the JS Map used by the in-memory registry.
            if let Some(&slot) = positions.get(file) {
                if candidate.score > best[slot].score {
                    best[slot] = candidate;
                }
            } else {
                positions.insert(file.to_owned(), best.len());
                best.push(candidate);
            }
        }
        best.sort_by_key(|c| std::cmp::Reverse(c.score));
        best.truncate(input["maxFiles"].as_u64().ok_or("missing maxFiles")? as usize);
        candidates = best;
    }
    Ok(json!({
        "verified":true,
        "candidates": candidates.into_iter().map(|c| c.value).collect::<Vec<_>>(),
    }))
}

// Batch exact-key read: latest revision for each requested
// (scopeKey, artifactId), returned aligned with the input keys (null when
// missing, duplicates repeated). Only rows for the exact keys are read.
// `projection` keeps unrelated columns out of the reply: "full" (default)
// returns complete artifacts, "exists" only identity + revision, and
// "locations" only files/contracts for `SubagentContextBoard` handoffs.
fn run_get_many(db: &Connection, input: &Value) -> Result<Value, String> {
    let raw_keys = input["keys"].as_array().ok_or("missing keys")?;
    let mut keys: Vec<(String, String)> = Vec::with_capacity(raw_keys.len());
    for key in raw_keys {
        let scope_key = key["scopeKey"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("missing scopeKey")?;
        let artifact_id = key["artifactId"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("missing artifactId")?;
        keys.push((scope_key.to_owned(), artifact_id.to_owned()));
    }
    let projection = input["projection"].as_str().unwrap_or("full");
    if !matches!(projection, "full" | "exists" | "locations") {
        return Err("unknown projection".into());
    }
    if keys.is_empty() || !table_exists(db, "collaboration_artifacts")? {
        return Ok(json!({
            "artifacts": vec![Value::Null; keys.len()],
        }));
    }
    let encoded = serde_json::to_string(&keys).map_err(|_| "encode failed")?;
    let columns = match projection {
        "exists" => "a.scope_key, a.artifact_id, a.revision",
        "locations" => "a.scope_key, a.artifact_id, a.files_json, a.contracts_json",
        _ => {
            "a.scope_key, a.artifact_id, a.revision, a.scope_revision, a.producer_task_id,
             a.summary, a.files_json, a.contracts_json, a.verification_json, a.remaining_json,
             a.breaking, a.created_at, a.updated_at"
        }
    };
    // Drive from the deduplicated keys: each key seeks the composite
    // primary index for its latest revision, then seeks that exact row.
    // Missing keys yield no row and are null-filled by the caller below.
    let sql = format!(
        "WITH wanted AS (
            SELECT w.value->>0 AS scope_key, w.value->>1 AS artifact_id
            FROM json_each(?1) w
            GROUP BY 1, 2
         ), latest AS (
            SELECT w.scope_key, w.artifact_id,
                   (SELECT MAX(a2.revision) FROM collaboration_artifacts a2
                    WHERE a2.scope_key=w.scope_key AND a2.artifact_id=w.artifact_id) AS revision
            FROM wanted w
         )
         SELECT {columns}
         FROM latest l
         JOIN collaboration_artifacts a
           ON a.scope_key=l.scope_key AND a.artifact_id=l.artifact_id AND a.revision=l.revision"
    );
    let mut stmt = db.prepare(&sql).map_err(|_| "query failed")?;
    let mut by_key: HashMap<(String, String), Value> = HashMap::new();
    let mut cursor = stmt.query(params![encoded]).map_err(|_| "query failed")?;
    while let Some(row) = cursor.next().map_err(|_| "read failed")? {
        let artifact = match projection {
            "exists" => {
                let scope_key: String = row.get(0).map_err(|_| "bad column")?;
                let artifact_id: String = row.get(1).map_err(|_| "bad column")?;
                let revision: i64 = row.get(2).map_err(|_| "bad column")?;
                json!({
                    "scopeKey": scope_key,
                    "artifactId": artifact_id,
                    "revision": revision,
                })
            }
            "locations" => {
                let scope_key: String = row.get(0).map_err(|_| "bad column")?;
                let artifact_id: String = row.get(1).map_err(|_| "bad column")?;
                let files_raw: String = row.get(2).map_err(|_| "bad column")?;
                let contracts_raw: String = row.get(3).map_err(|_| "bad column")?;
                json!({
                    "scopeKey": scope_key,
                    "artifactId": artifact_id,
                    "files": parse_string_array(&files_raw, "files")?,
                    "contracts": parse_string_array(&contracts_raw, "contracts")?,
                })
            }
            _ => map_artifact(row)?,
        };
        let map_key = (
            artifact["scopeKey"].as_str().unwrap_or_default().to_owned(),
            artifact["artifactId"].as_str().unwrap_or_default().to_owned(),
        );
        by_key.insert(map_key, artifact);
    }
    let artifacts = keys
        .iter()
        .map(|key| by_key.get(key).cloned().unwrap_or(Value::Null))
        .collect::<Vec<_>>();
    Ok(json!({ "artifacts": artifacts }))
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing database")?;
    let conn = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "open failed")?;
    conn.busy_timeout(Duration::from_millis(100))
        .map_err(|_| "busy")?;
    run_with_conn(&conn, input)
}

pub fn run_with_conn(conn: &Connection, input: &Value) -> Result<Value, String> {
    let mode = input["mode"].as_str().ok_or("missing mode")?;
    let db = conn.unchecked_transaction().map_err(|_| "snapshot failed")?;
    match mode {
        "latest_scopes" => run_latest_scopes(&db, input),
        "get" => run_get(&db, input),
        "list_since" => run_list_since(&db, input),
        "recent" => run_recent(&db, input),
        "match_locations" => run_match_locations(&db, input),
        "get_many" => run_get_many(&db, input),
        _ => Err("unknown mode".into()),
    }
}
