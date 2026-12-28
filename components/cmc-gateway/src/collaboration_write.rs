//! Atomic write transactions for `ArtifactRegistry` (`collaboration_artifacts`)
//! running on `cmc-write --huddle`. Supports `publish` (with optimistic
//! concurrency conflict check, monotonic per-artifact & per-scope revisions,
//! `contractChanged` calculation, and optional per-artifact revision retention)
//! and `prune` (never deletes any artifact's latest revision).

#[path = "collaboration_read.rs"]
mod collaboration_read;

use rusqlite::{
    params, Connection, OptionalExtension, Transaction, TransactionBehavior,
};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

fn ensure_schema(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS collaboration_artifacts (
            scope_key TEXT NOT NULL, artifact_id TEXT NOT NULL,
            revision INTEGER NOT NULL, scope_revision INTEGER NOT NULL,
            producer_task_id TEXT NOT NULL, summary TEXT NOT NULL,
            files_json TEXT NOT NULL, contracts_json TEXT NOT NULL,
            verification_json TEXT, remaining_json TEXT,
            breaking INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            PRIMARY KEY (scope_key, artifact_id, revision));
         CREATE INDEX IF NOT EXISTS collaboration_artifacts_scope_revision
            ON collaboration_artifacts(scope_key, scope_revision);
         CREATE INDEX IF NOT EXISTS collaboration_artifacts_scope_artifact
            ON collaboration_artifacts(scope_key, artifact_id, revision DESC);",
    )
}

fn same_string_set(a: &[String], b: &[String]) -> bool {
    let left: BTreeSet<&str> = a.iter().map(String::as_str).collect();
    let right: BTreeSet<&str> = b.iter().map(String::as_str).collect();
    left == right
}

fn require_string_vec(value: &Value, field: &str) -> Result<Vec<String>, Value> {
    let Some(items) = value.as_array() else {
        return Err(json!({ "error": format!("{field} must be an array of strings"), "statusCode": 400 }));
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(s) = item.as_str() else {
            return Err(json!({ "error": format!("{field} must be an array of strings"), "statusCode": 400 }));
        };
        out.push(s.to_owned());
    }
    Ok(out)
}

fn publish(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let scope_key = input["scopeKey"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let artifact_id = input["artifactId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let producer_task_id = input["producerTaskId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let summary = input["summary"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let timestamp = input["timestamp"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let files = match input.get("files") {
        None | Some(Value::Null) => Vec::new(),
        Some(v) => match require_string_vec(v, "files") {
            Ok(vec) => vec,
            Err(err) => return Ok(err),
        },
    };
    let contracts = match input.get("contracts") {
        None | Some(Value::Null) => Vec::new(),
        Some(v) => match require_string_vec(v, "contracts") {
            Ok(vec) => vec,
            Err(err) => return Ok(err),
        },
    };
    let remaining = match input.get("remaining") {
        None | Some(Value::Null) => None,
        Some(v) => match require_string_vec(v, "remaining") {
            Ok(vec) => Some(vec),
            Err(err) => return Ok(err),
        },
    };
    let verification = match input.get("verification") {
        None | Some(Value::Null) => None,
        Some(v) if v.is_object() => Some(v.clone()),
        Some(_) => {
            return Ok(json!({ "error": "verification must be an object", "statusCode": 400 }));
        }
    };
    let breaking = input["breaking"] == true;
    let expected_revision = match input.get("expectedRevision") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 0 => Some(n),
            _ => {
                return Ok(
                    json!({ "error": "expectedRevision must be a non-negative integer", "statusCode": 400 }),
                );
            }
        },
    };
    let keep_revisions = match input.get("keepRevisions") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 1 => Some(n),
            _ => {
                return Ok(
                    json!({ "error": "keepRevisions must be a positive integer", "statusCode": 400 }),
                );
            }
        },
    };

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let previous: Option<(i64, String)> = tx
        .query_row(
            "SELECT revision, contracts_json FROM collaboration_artifacts
             WHERE scope_key=?1 AND artifact_id=?2 ORDER BY revision DESC LIMIT 1",
            params![scope_key, artifact_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let previous_revision = previous.as_ref().map_or(0, |(rev, _)| *rev);
    if let Some(expected) = expected_revision {
        if expected != previous_revision {
            return Ok(json!({
                "error": format!(
                    "Artifact revision conflict for {scope_key}/{artifact_id}: expected revision {expected}, actual revision {previous_revision}"
                ),
                "code": "ARTIFACT_REVISION_CONFLICT",
                "statusCode": 409,
                "scopeKey": scope_key,
                "artifactId": artifact_id,
                "expectedRevision": expected,
                "actualRevision": previous_revision,
            }));
        }
    }
    let contract_changed = if breaking {
        true
    } else if let Some((_, prev_contracts_raw)) = previous.as_ref() {
        let prev_contracts: Vec<String> = serde_json::from_str(prev_contracts_raw)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        !same_string_set(&prev_contracts, &contracts)
    } else {
        false
    };
    let max_scope_revision: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(scope_revision), 0) FROM collaboration_artifacts WHERE scope_key=?1",
            [scope_key],
            |r| r.get(0),
        )?;
    let scope_revision = max_scope_revision + 1;
    let revision = previous_revision + 1;

    let files_json = serde_json::to_string(&files).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let contracts_json =
        serde_json::to_string(&contracts).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let verification_json = verification
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    let remaining_json = remaining
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| rusqlite::Error::InvalidQuery)?;

    tx.execute(
        "INSERT INTO collaboration_artifacts(
            scope_key, artifact_id, revision, scope_revision, producer_task_id, summary,
            files_json, contracts_json, verification_json, remaining_json, breaking,
            created_at, updated_at
         ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        params![
            scope_key,
            artifact_id,
            revision,
            scope_revision,
            producer_task_id,
            summary,
            files_json,
            contracts_json,
            verification_json,
            remaining_json,
            i64::from(breaking),
            timestamp,
            timestamp,
        ],
    )?;

    if let Some(keep) = keep_revisions {
        let cutoff = revision - keep;
        if cutoff >= 1 {
            tx.execute(
                "DELETE FROM collaboration_artifacts
                 WHERE scope_key=?1 AND artifact_id=?2 AND revision<=?3",
                params![scope_key, artifact_id, cutoff],
            )?;
        }
    }

    tx.commit()?;

    let mut artifact = Map::new();
    artifact.insert("scopeKey".into(), Value::String(scope_key.to_owned()));
    artifact.insert("artifactId".into(), Value::String(artifact_id.to_owned()));
    artifact.insert("revision".into(), Value::from(revision));
    artifact.insert("scopeRevision".into(), Value::from(scope_revision));
    artifact.insert(
        "producerTaskId".into(),
        Value::String(producer_task_id.to_owned()),
    );
    artifact.insert("summary".into(), Value::String(summary.to_owned()));
    artifact.insert(
        "files".into(),
        Value::Array(files.into_iter().map(Value::String).collect()),
    );
    artifact.insert(
        "contracts".into(),
        Value::Array(contracts.into_iter().map(Value::String).collect()),
    );
    artifact.insert("breaking".into(), Value::Bool(breaking));
    artifact.insert("createdAt".into(), Value::String(timestamp.to_owned()));
    artifact.insert("updatedAt".into(), Value::String(timestamp.to_owned()));
    if let Some(v) = verification {
        artifact.insert("verification".into(), v);
    }
    if let Some(r) = remaining {
        artifact.insert(
            "remaining".into(),
            Value::Array(r.into_iter().map(Value::String).collect()),
        );
    }

    Ok(json!({
        "artifact": Value::Object(artifact),
        "contractChanged": contract_changed,
        "previousRevision": previous_revision,
    }))
}

/// Remove superseded historical revisions while guaranteeing every
/// `(scope_key, artifact_id)` keeps its latest revision intact.
fn prune(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let scope_key = input["scopeKey"].as_str().filter(|s| !s.trim().is_empty());
    let keep_revisions = match input.get("keepRevisions") {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64() {
            Some(n) if n >= 1 => Some(n),
            _ => {
                return Ok(
                    json!({ "error": "keepRevisions must be a positive integer", "statusCode": 400 }),
                );
            }
        },
    };
    let before = input["before"].as_str().filter(|s| !s.trim().is_empty());
    if keep_revisions.is_none() && before.is_none() {
        return Ok(json!({ "deleted": 0 }));
    }

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let mut deleted = 0usize;
    if let Some(keep) = keep_revisions {
        let count = match scope_key {
            Some(scope) => tx.execute(
                "WITH ranked AS (
                    SELECT scope_key, artifact_id, revision,
                           ROW_NUMBER() OVER (PARTITION BY scope_key, artifact_id ORDER BY revision DESC) AS rn
                    FROM collaboration_artifacts WHERE scope_key=?1
                 )
                 DELETE FROM collaboration_artifacts
                 WHERE (scope_key, artifact_id, revision) IN (
                    SELECT scope_key, artifact_id, revision FROM ranked WHERE rn>?2
                 )",
                params![scope, keep],
            )?,
            None => tx.execute(
                "WITH ranked AS (
                    SELECT scope_key, artifact_id, revision,
                           ROW_NUMBER() OVER (PARTITION BY scope_key, artifact_id ORDER BY revision DESC) AS rn
                    FROM collaboration_artifacts
                 )
                 DELETE FROM collaboration_artifacts
                 WHERE (scope_key, artifact_id, revision) IN (
                    SELECT scope_key, artifact_id, revision FROM ranked WHERE rn>?1
                 )",
                params![keep],
            )?,
        };
        deleted += count;
    }
    if let Some(cutoff) = before {
        let count = match scope_key {
            Some(scope) => tx.execute(
                "DELETE FROM collaboration_artifacts AS a
                 WHERE a.scope_key=?1 AND a.updated_at<?2
                   AND EXISTS (
                     SELECT 1 FROM collaboration_artifacts newer
                     WHERE newer.scope_key=a.scope_key
                       AND newer.artifact_id=a.artifact_id
                       AND newer.revision>a.revision
                   )",
                params![scope, cutoff],
            )?,
            None => tx.execute(
                "DELETE FROM collaboration_artifacts AS a
                 WHERE a.updated_at<?1
                   AND EXISTS (
                     SELECT 1 FROM collaboration_artifacts newer
                     WHERE newer.scope_key=a.scope_key
                       AND newer.artifact_id=a.artifact_id
                       AND newer.revision>a.revision
                   )",
                params![cutoff],
            )?,
        };
        deleted += count;
    }
    tx.commit()?;
    Ok(json!({ "deleted": deleted }))
}

pub fn run(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    if matches!(input["action"].as_str(), Some("publish" | "prune")) {
        db.pragma_update(None, "journal_mode", "WAL")?;
    }
    match input["action"].as_str() {
        Some("publish") => publish(db, input),
        Some("prune") => prune(db, input),
        Some("read") => collaboration_read::run_with_conn(db, input)
            .map_err(|_| rusqlite::Error::InvalidQuery),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}
