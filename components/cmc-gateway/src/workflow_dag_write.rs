//! Atomic write transactions for `workflow_dag_runs` (`WorkflowDagStudio`)
//! running on `cmc-write --huddle`. Enforces idempotent request creation,
//! terminal-state protection (stopped/terminal runs can never be resurrected
//! by stale writes), atomic stop, startup recovery, and targeted node patch
//! updates inside `BEGIN IMMEDIATE` transactions.

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

#[path = "workflow_dag_step.rs"]
mod workflow_dag_step;
#[allow(dead_code)]
#[path = "workflow_dag_read.rs"]
mod workflow_dag_read;

const COMMAND_TYPES: &[&str] = &["build", "test", "verify"];

fn is_command_type(t: &str) -> bool {
    COMMAND_TYPES.contains(&t)
}

fn ensure_schema(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS workflow_dag_runs (
            id TEXT PRIMARY KEY, parentId TEXT NOT NULL, requestId TEXT NOT NULL,
            fingerprint TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
            createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
         CREATE UNIQUE INDEX IF NOT EXISTS workflow_dag_runs_request
            ON workflow_dag_runs(parentId, requestId);
         CREATE INDEX IF NOT EXISTS workflow_dag_runs_status
            ON workflow_dag_runs(status, updatedAt);",
    )
}

fn non_empty_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn require_str<'a>(input: &'a Value, key: &str) -> rusqlite::Result<&'a str> {
    input[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)
}

fn parse_run_row(payload: String) -> rusqlite::Result<Value> {
    serde_json::from_str(&payload).map_err(|_| rusqlite::Error::InvalidQuery)
}

fn table_exists(tx: &Transaction<'_>, name: &str) -> rusqlite::Result<bool> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get::<_, bool>(0),
    )
}

fn serialize_run(run: &Value) -> rusqlite::Result<String> {
    serde_json::to_string(run).map_err(|_| rusqlite::Error::InvalidQuery)
}

fn is_stop_requested(run: &Value) -> bool {
    run.get("stopRequested") == Some(&Value::Bool(true))
}

fn load_run_status_payload(
    tx: &Transaction<'_>,
    run_id: &str,
) -> rusqlite::Result<Option<(String, String)>> {
    tx.query_row(
        "SELECT status, payload FROM workflow_dag_runs WHERE id=?1",
        [run_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
}

fn load_run_payload(
    tx: &Transaction<'_>,
    run_id: &str,
) -> rusqlite::Result<Option<String>> {
    tx.query_row(
        "SELECT payload FROM workflow_dag_runs WHERE id=?1",
        [run_id],
        |r| r.get(0),
    )
    .optional()
}

fn load_active_run(tx: &Transaction<'_>, run_id: &str) -> rusqlite::Result<Option<Value>> {
    if !table_exists(tx, "workflow_dag_runs")? {
        return Ok(None);
    }
    let Some(cur_payload) = load_run_payload(tx, run_id)? else {
        return Ok(None);
    };
    let run = parse_run_row(cur_payload)?;
    if is_stop_requested(&run)
        || workflow_dag_step::is_terminal_run(
            run.get("status").and_then(Value::as_str).unwrap_or_default(),
        )
    {
        return Ok(None);
    }
    Ok(Some(run))
}

fn is_node_running(run: &Value, node_id: &str) -> bool {
    run.get("nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| {
            nodes
                .iter()
                .find(|node| node.get("id").and_then(Value::as_str) == Some(node_id))
        })
        .and_then(|node| node.get("status").and_then(Value::as_str))
        == Some("running")
}

fn finalize_if_all_terminal(run: &mut Value) -> bool {
    if workflow_dag_step::all_terminal(run) {
        workflow_dag_step::finalize_run(run);
        true
    } else {
        false
    }
}

fn touch_run(run: &mut Value, updated_at: &str) {
    if let Some(obj) = run.as_object_mut() {
        obj.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
    }
}

fn status_or_running(run: &Value) -> String {
    run.get("status")
        .and_then(Value::as_str)
        .unwrap_or("running")
        .to_owned()
}

fn update_run_with_status(
    tx: &Transaction<'_>,
    payload: &str,
    status: &str,
    updated_at: &str,
    run_id: &str,
) -> rusqlite::Result<usize> {
    tx.execute(
        "UPDATE workflow_dag_runs SET payload=?1,status=?2,updatedAt=?3
         WHERE id=?4 AND status IN ('queued','running')",
        params![payload, status, updated_at, run_id],
    )
}

fn update_run_payload_active(
    tx: &Transaction<'_>,
    payload: &str,
    updated_at: &str,
    run_id: &str,
) -> rusqlite::Result<usize> {
    tx.execute(
        "UPDATE workflow_dag_runs SET payload=?1,updatedAt=?2
         WHERE id=?3 AND status IN ('queued','running')",
        params![payload, updated_at, run_id],
    )
}

fn update_run_payload(
    tx: &Transaction<'_>,
    payload: &str,
    updated_at: &str,
    run_id: &str,
) -> rusqlite::Result<usize> {
    tx.execute(
        "UPDATE workflow_dag_runs SET payload=?1,updatedAt=?2 WHERE id=?3",
        params![payload, updated_at, run_id],
    )
}

fn action_ensure(db: &Connection) -> rusqlite::Result<Value> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    tx.commit()?;
    Ok(json!({ "ok": true }))
}

fn action_create(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_val = &input["run"];
    let Some(_run_obj) = run_val.as_object() else {
        return Err(rusqlite::Error::InvalidQuery);
    };
    let id = require_str(run_val, "id")?;
    let parent_id = require_str(run_val, "parentId")?;
    let request_id = require_str(run_val, "requestId")?;
    let fingerprint = require_str(run_val, "fingerprint")?;
    let status = require_str(run_val, "status")?;
    let created_at = require_str(run_val, "createdAt")?;
    let updated_at = require_str(run_val, "updatedAt")?;
    let payload = serialize_run(run_val)?;

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let existing: Option<(String, String)> = tx
        .query_row(
            "SELECT payload, fingerprint FROM workflow_dag_runs WHERE parentId=?1 AND requestId=?2",
            params![parent_id, request_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((existing_payload, existing_fp)) = existing {
        if existing_fp != fingerprint {
            return Ok(json!({
                "error": "requestId 已用于其他 DAG 参数",
                "code": "DAG_REQUEST_CONFLICT",
                "statusCode": 409,
            }));
        }
        let parsed = parse_run_row(existing_payload)?;
        let projected = workflow_dag_read::project_run(&parsed);
        return Ok(json!({
            "duplicate": true,
            "run": parsed,
            "projected": projected,
        }));
    }
    let graph = workflow_dag_step::validate_graph(run_val.get("nodes").unwrap_or(&Value::Null));
    if graph.get("valid") != Some(&Value::Bool(true)) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    tx.execute(
        "INSERT INTO workflow_dag_runs(id,parentId,requestId,fingerprint,payload,status,createdAt,updatedAt)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![id, parent_id, request_id, fingerprint, payload, status, created_at, updated_at],
    )?;
    tx.commit()?;
    let projected = workflow_dag_read::project_run(run_val);
    Ok(json!({
        "duplicate": false,
        "run": run_val,
        "projected": projected,
    }))
}

fn action_update_if_active(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_val = &input["run"];
    let Some(run_obj) = run_val.as_object() else {
        return Err(rusqlite::Error::InvalidQuery);
    };
    let id = run_obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let status = run_obj
        .get("status")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let updated_at = run_obj
        .get("updatedAt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let payload = serialize_run(run_val)?;

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !table_exists(&tx, "workflow_dag_runs")? {
        return Ok(json!({ "updated": false }));
    }
    // Check stored JSON stopRequested as well so a stopping run can never be
    // resurrected by an in-flight write even if its status column lagged.
    let current = load_run_status_payload(&tx, id)?;
    let Some((cur_status, cur_payload)) = current else {
        return Ok(json!({ "updated": false }));
    };
    if workflow_dag_step::is_terminal_run(&cur_status) {
        return Ok(json!({ "updated": false }));
    }
    if let Ok(cur_json) = serde_json::from_str::<Value>(&cur_payload) {
        if is_stop_requested(&cur_json) {
            return Ok(json!({ "updated": false }));
        }
    }
    let changed = update_run_with_status(&tx, &payload, status, updated_at, id)?;
    tx.commit()?;
    Ok(json!({ "updated": changed > 0 }))
}

fn action_stop(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let bindings = input
        .get("recoveredBindings")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !table_exists(&tx, "workflow_dag_runs")? {
        return Ok(json!({ "notFound": true }));
    }
    let current = load_run_status_payload(&tx, run_id)?;
    let Some((cur_status, cur_payload)) = current else {
        return Ok(json!({ "notFound": true }));
    };
    let mut run_val = parse_run_row(cur_payload)?;
    if workflow_dag_step::is_terminal_run(&cur_status) {
        return Ok(json!({
            "alreadyTerminal": true,
            "run": workflow_dag_read::project_run(&run_val),
            "stopNodes": [],
            "abortCommandNodeIds": [],
        }));
    }

    let mut stop_nodes = Vec::new();
    let mut abort_command_node_ids = Vec::new();
    if let Some(run_obj) = run_val.as_object_mut() {
        run_obj.insert("stopRequested".into(), Value::Bool(true));
        run_obj.insert("status".into(), Value::String("cancelled".into()));
        run_obj.insert("error".into(), Value::String("已停止".into()));
        run_obj.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
        if let Some(nodes) = run_obj.get_mut("nodes").and_then(Value::as_array_mut) {
            for item in nodes.iter_mut() {
                let Some(node) = item.as_object_mut() else {
                    continue;
                };
                let node_id = node
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let node_type = node
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let status = node
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let has_batch = non_empty_str(node, "batchId").is_some();
                let has_task = non_empty_str(node, "taskId").is_some();
                if status == "running" && node_type == "agent" && has_batch && !has_task {
                    if let Some(binding) = bindings.iter().find(|b| {
                        b.get("nodeId").and_then(Value::as_str) == Some(node_id.as_str())
                    }) {
                        if let Some(task_id) =
                            binding.get("taskId").and_then(Value::as_str).filter(|s| !s.is_empty())
                        {
                            node.insert("taskId".into(), Value::String(task_id.to_owned()));
                            if let Some(round_id) = binding
                                .get("roundId")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                node.insert("roundId".into(), Value::String(round_id.to_owned()));
                            }
                        }
                    }
                }
                if workflow_dag_step::is_terminal_node(&status) {
                    continue;
                }
                if status == "running" && is_command_type(&node_type) {
                    abort_command_node_ids.push(Value::String(node_id.clone()));
                }
                if status == "running" && node_type == "agent" {
                    if let Some(task_id) = non_empty_str(node, "taskId").map(str::to_owned) {
                        let mut sn = Map::new();
                        sn.insert("id".into(), Value::String(node_id));
                        sn.insert("taskId".into(), Value::String(task_id));
                        if let Some(batch_id) = non_empty_str(node, "batchId").map(str::to_owned) {
                            sn.insert("batchId".into(), Value::String(batch_id));
                        }
                        if let Some(round_id) = non_empty_str(node, "roundId").map(str::to_owned) {
                            sn.insert("roundId".into(), Value::String(round_id));
                        }
                        stop_nodes.push(Value::Object(sn));
                    }
                }
                node.insert("status".into(), Value::String("cancelled".into()));
                node.insert("waitingReason".into(), Value::String("已停止".into()));
            }
        }
    }

    let payload = serialize_run(&run_val)?;
    tx.execute(
        "UPDATE workflow_dag_runs SET payload=?1,status='cancelled',updatedAt=?2
         WHERE id=?3 AND status IN ('queued','running')",
        params![payload, updated_at, run_id],
    )?;
    tx.commit()?;
    Ok(json!({
        "alreadyTerminal": false,
        "run": workflow_dag_read::project_run(&run_val),
        "stopNodes": stop_nodes,
        "abortCommandNodeIds": abort_command_node_ids,
    }))
}

/// Patch only `node.error` on an existing run (e.g. `stopOriginalRounds`),
/// never touching run or node statuses.
fn action_record_node_error(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let node_id = require_str(input, "nodeId")?;
    let error = require_str(input, "error")?;
    let updated_at = require_str(input, "updatedAt")?;

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !table_exists(&tx, "workflow_dag_runs")? {
        return Ok(json!({ "updated": false }));
    }
    let current = load_run_payload(&tx, run_id)?;
    let Some(cur_payload) = current else {
        return Ok(json!({ "updated": false }));
    };
    let mut run_val = parse_run_row(cur_payload)?;
    let mut patched = false;
    if let Some(run_obj) = run_val.as_object_mut() {
        run_obj.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
        if let Some(nodes) = run_obj.get_mut("nodes").and_then(Value::as_array_mut) {
            for item in nodes.iter_mut() {
                let Some(node) = item.as_object_mut() else {
                    continue;
                };
                if node.get("id").and_then(Value::as_str) == Some(node_id) {
                    node.insert("error".into(), Value::String(error.to_owned()));
                    patched = true;
                    break;
                }
            }
        }
    }
    if !patched {
        return Ok(json!({ "updated": false }));
    }
    let payload = serialize_run(&run_val)?;
    update_run_payload(&tx, &payload, updated_at, run_id)?;
    tx.commit()?;
    Ok(json!({ "updated": true }))
}

/// Startup recovery: fail any interrupted deterministic node in place, and
/// return running agent nodes that have `batchId` without `taskId` so the host
/// can inspect batch bindings and apply them via `applyBatchRecovery`.
fn action_recover_startup(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let updated_at = require_str(input, "updatedAt")?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    ensure_schema(&tx)?;
    let rows: Vec<(String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT id, payload FROM workflow_dag_runs WHERE status IN ('queued','running') ORDER BY createdAt ASC",
        )?;
        let iter = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let mut collected = Vec::new();
        for row in iter {
            collected.push(row?);
        }
        collected
    };
    let active_count = rows.len();
    let mut needs_batch_recovery = Vec::new();
    for (run_id, cur_payload) in rows {
        let mut run_val = parse_run_row(cur_payload)?;
        let mut changed = false;
        let parent_id = run_val
            .get("parentId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if let Some(run_obj) = run_val.as_object_mut() {
            if let Some(nodes) = run_obj.get_mut("nodes").and_then(Value::as_array_mut) {
                for item in nodes.iter_mut() {
                    let Some(node) = item.as_object_mut() else {
                        continue;
                    };
                    let status = node
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let node_type = node
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if status == "running" && node_type != "agent" {
                        node.insert("status".into(), Value::String("failed".into()));
                        node.insert(
                            "error".into(),
                            Value::String(
                                "网关重启时该确定性节点尚未完成，已停止以避免重复执行".into(),
                            ),
                        );
                        node.remove("waitingReason");
                        changed = true;
                        continue;
                    }
                    if status == "running" && node_type == "agent" {
                        let has_batch = non_empty_str(node, "batchId");
                        let has_task = non_empty_str(node, "taskId").is_some();
                        if let (Some(batch_id), false) = (has_batch, has_task) {
                            let node_id = node
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_owned();
                            needs_batch_recovery.push(json!({
                                "runId": run_id,
                                "parentId": parent_id,
                                "nodeId": node_id,
                                "batchId": batch_id,
                            }));
                        }
                    }
                }
            }
            if changed {
                run_obj.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
            }
        }
        if changed {
            let payload =
                serialize_run(&run_val)?;
            update_run_payload_active(&tx, &payload, updated_at, &run_id)?;
        }
    }
    tx.commit()?;
    Ok(json!({
        "activeCount": active_count,
        "needsBatchRecovery": needs_batch_recovery,
    }))
}

/// Apply host-resolved batch bindings atomically. When `allowStopped` is true,
/// only fills missing `taskId`/`roundId` without touching any status (so a
/// stopped run can record which round to cancel without ever resurrecting).
fn action_apply_batch_recovery(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let allow_stopped = input["allowStopped"] == true;
    let requeue_missing = input["requeueMissing"] == true;
    let updates = input
        .get("updates")
        .and_then(Value::as_array)
        .ok_or(rusqlite::Error::InvalidQuery)?;

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !table_exists(&tx, "workflow_dag_runs")? {
        return Ok(json!({ "updated": false }));
    }
    let current = load_run_status_payload(&tx, run_id)?;
    let Some((cur_status, cur_payload)) = current else {
        return Ok(json!({ "updated": false }));
    };
    if !allow_stopped && workflow_dag_step::is_terminal_run(&cur_status) {
        return Ok(json!({ "updated": false }));
    }
    let mut run_val = parse_run_row(cur_payload)?;
    if !allow_stopped && is_stop_requested(&run_val) {
        return Ok(json!({ "updated": false }));
    }

    let mut changed = false;
    if let Some(run_obj) = run_val.as_object_mut() {
        if let Some(nodes) = run_obj.get_mut("nodes").and_then(Value::as_array_mut) {
            for upd in updates {
                let Some(node_id) = upd.get("nodeId").and_then(Value::as_str) else {
                    continue;
                };
                let expected_batch = upd.get("batchId").and_then(Value::as_str);
                let Some(node) = nodes
                    .iter_mut()
                    .filter_map(Value::as_object_mut)
                    .find(|n| n.get("id").and_then(Value::as_str) == Some(node_id))
                else {
                    continue;
                };
                let node_type = node.get("type").and_then(Value::as_str).unwrap_or_default();
                let running = node.get("status").and_then(Value::as_str) == Some("running");
                let has_task = non_empty_str(node, "taskId").is_some();
                let cur_batch = non_empty_str(node, "batchId");
                if node_type != "agent" || has_task || cur_batch != expected_batch || cur_batch.is_none() {
                    continue;
                }
                if !allow_stopped && !running {
                    continue;
                }
                if let Some(task_id) = upd
                    .get("taskId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    node.insert("taskId".into(), Value::String(task_id.to_owned()));
                    if let Some(round_id) = upd
                        .get("roundId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        node.insert("roundId".into(), Value::String(round_id.to_owned()));
                    }
                    if !allow_stopped && running {
                        node.remove("waitingReason");
                    }
                    changed = true;
                } else if requeue_missing && !allow_stopped && running {
                    node.insert("status".into(), Value::String("queued".into()));
                    node.remove("batchId");
                    node.remove("dispatchText");
                    changed = true;
                }
            }
        }
        if changed {
            run_obj.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
        }
    }
    if !changed {
        return Ok(json!({ "updated": false }));
    }
    let payload = serialize_run(&run_val)?;
    if allow_stopped {
        update_run_payload(&tx, &payload, updated_at, run_id)?;
    } else {
        update_run_payload_active(&tx, &payload, updated_at, run_id)?;
    }
    tx.commit()?;
    Ok(json!({ "updated": true }))
}

fn action_clear_tick_error(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !table_exists(&tx, "workflow_dag_runs")? {
        return Ok(json!({ "updated": false }));
    }
    let current = load_run_status_payload(&tx, run_id)?;
    let Some((cur_status, cur_payload)) = current else {
        return Ok(json!({ "updated": false }));
    };
    if workflow_dag_step::is_terminal_run(&cur_status) {
        return Ok(json!({ "updated": false }));
    }
    let mut run_val = parse_run_row(cur_payload)?;
    let matches_prefix = run_val
        .get("error")
        .and_then(Value::as_str)
        .is_some_and(|s| s.starts_with("调度异常（重试中）"));
    if !matches_prefix || is_stop_requested(&run_val) {
        return Ok(json!({ "updated": false }));
    }
    if let Some(run_obj) = run_val.as_object_mut() {
        run_obj.remove("error");
        run_obj.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
    }
    let payload = serialize_run(&run_val)?;
    let changed = update_run_payload_active(&tx, &payload, updated_at, run_id)?;
    tx.commit()?;
    Ok(json!({ "updated": changed > 0 }))
}

fn action_record_tick_failure(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let message = input["message"].as_str().unwrap_or_default();
    let failures = input
        .get("failures")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .max(1);

    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !table_exists(&tx, "workflow_dag_runs")? {
        return Ok(json!({ "terminal": true, "updated": false }));
    }
    let current = load_run_status_payload(&tx, run_id)?;
    let Some((cur_status, cur_payload)) = current else {
        return Ok(json!({ "terminal": true, "updated": false }));
    };
    if workflow_dag_step::is_terminal_run(&cur_status) {
        return Ok(json!({ "terminal": true, "updated": false }));
    }
    let mut run_val = parse_run_row(cur_payload)?;
    if is_stop_requested(&run_val) {
        return Ok(json!({ "terminal": true, "updated": false }));
    }
    let fatal = failures >= 5;
    let next_status = if fatal { "failed".to_owned() } else { cur_status };
    if let Some(run_obj) = run_val.as_object_mut() {
        run_obj.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
        if fatal {
            run_obj.insert("status".into(), Value::String("failed".into()));
            run_obj.insert(
                "error".into(),
                Value::String(format!("调度异常，运行已停止：{message}")),
            );
            if let Some(nodes) = run_obj.get_mut("nodes").and_then(Value::as_array_mut) {
                for item in nodes.iter_mut() {
                    let Some(node) = item.as_object_mut() else {
                        continue;
                    };
                    match node.get("status").and_then(Value::as_str) {
                        Some("running") => {
                            node.insert("status".into(), Value::String("failed".into()));
                            node.insert(
                                "error".into(),
                                Value::String(format!("调度异常：{message}")),
                            );
                            node.remove("waitingReason");
                        }
                        Some("queued") => {
                            node.insert("status".into(), Value::String("blocked".into()));
                            node.insert(
                                "waitingReason".into(),
                                Value::String("调度异常中止".into()),
                            );
                        }
                        _ => {}
                    }
                }
            }
        } else {
            run_obj.insert(
                "error".into(),
                Value::String(format!("调度异常（重试中 {failures}/5）：{message}")),
            );
        }
    }
    let payload = serialize_run(&run_val)?;
    let changed = update_run_with_status(&tx, &payload, &next_status, updated_at, run_id)?;
    tx.commit()?;
    Ok(json!({ "terminal": fatal, "updated": changed > 0 }))
}

fn action_step(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let Some(mut run) = load_active_run(&tx, run_id)? else {
        return Ok(json!({ "stop": true }));
    };
    let plan = workflow_dag_step::plan_run(&run).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let transition = workflow_dag_step::apply_step(&mut run, &plan);
    if transition.changed {
        touch_run(&mut run, updated_at);
        let payload = serialize_run(&run)?;
        let next_status = status_or_running(&run);
        let changed = update_run_with_status(&tx, &payload, &next_status, updated_at, run_id)?;
        if changed == 0 {
            return Ok(json!({ "stop": true }));
        }
    }
    let deterministic_bundle = if transition.next == 1 {
        transition
            .deterministic
            .as_deref()
            .map(|id| workflow_dag_step::deterministic_bundle(&run, id))
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    tx.commit()?;
    Ok(json!({
        "stop": false,
        "next": transition.next,
        "deterministic": transition.deterministic,
        "agentBatches": transition.agents.chunks(16).collect::<Vec<_>>(),
        "deterministicBundle": deterministic_bundle,
        "run": run,
    }))
}

fn action_poll_node(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let node_id = require_str(input, "nodeId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let inspected = input
        .get("inspected")
        .ok_or(rusqlite::Error::InvalidQuery)?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let Some(mut run) = load_active_run(&tx, run_id)? else {
        return Ok(json!({ "stop": true }));
    };
    let running = is_node_running(&run, node_id);
    if !running {
        return Ok(json!({ "skip": true, "updated": false }));
    }
    if !workflow_dag_step::apply_poll(&mut run, node_id, inspected) {
        return Ok(json!({ "updated": false }));
    }
    let finalized = finalize_if_all_terminal(&mut run);
    touch_run(&mut run, updated_at);
    let payload = serialize_run(&run)?;
    let next_status = status_or_running(&run);
    let changed = update_run_with_status(&tx, &payload, &next_status, updated_at, run_id)?;
    if changed == 0 {
        return Ok(json!({ "stop": true }));
    }
    tx.commit()?;
    Ok(json!({ "updated": true, "finalized": finalized }))
}

fn action_poll_failure(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let node_id = require_str(input, "nodeId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let message = input.get("message").and_then(Value::as_str).unwrap_or_default();
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let Some(mut run) = load_active_run(&tx, run_id)? else {
        return Ok(json!({ "stop": true }));
    };
    let running = is_node_running(&run, node_id);
    if !running {
        return Ok(json!({ "skip": true, "updated": false }));
    }
    if !workflow_dag_step::apply_poll_failure(&mut run, node_id, message) {
        return Ok(json!({ "updated": false }));
    }
    let finalized = finalize_if_all_terminal(&mut run);
    touch_run(&mut run, updated_at);
    let payload = serialize_run(&run)?;
    let next_status = status_or_running(&run);
    let changed = update_run_with_status(&tx, &payload, &next_status, updated_at, run_id)?;
    if changed == 0 {
        return Ok(json!({ "stop": true }));
    }
    tx.commit()?;
    Ok(json!({ "updated": true, "finalized": finalized }))
}

/// Apply one poll round for every running agent in a single transaction.
/// Validates the stored run, cancellation state and each node's task/round
/// before any status mutation; unchanged rounds write nothing.
fn action_poll_batch(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let outcomes = input
        .get("outcomes")
        .and_then(Value::as_array)
        .ok_or(rusqlite::Error::InvalidQuery)?;
    if outcomes.is_empty() {
        return Ok(json!({ "updated": false, "finalized": false }));
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let Some(mut run) = load_active_run(&tx, run_id)? else {
        return Ok(json!({ "stop": true }));
    };
    let (changed, finalized) = workflow_dag_step::apply_poll_batch(&mut run, outcomes);
    if !changed {
        return Ok(json!({ "updated": false, "finalized": false }));
    }
    touch_run(&mut run, updated_at);
    let payload = serialize_run(&run)?;
    let next_status = status_or_running(&run);
    let written = update_run_with_status(&tx, &payload, &next_status, updated_at, run_id)?;
    if written == 0 {
        return Ok(json!({ "stop": true }));
    }
    tx.commit()?;
    Ok(json!({ "updated": true, "finalized": finalized }))
}

fn action_dispatch_intent(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let node_ids: Vec<String> = match input.get("nodeIds").and_then(Value::as_array) {
        Some(items) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
        None => Vec::new(),
    };
    if node_ids.is_empty() {
        return Ok(json!({ "stop": true }));
    }
    let texts = input.get("dispatchTexts").and_then(Value::as_object);
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let Some(mut run) = load_active_run(&tx, run_id)? else {
        return Ok(json!({ "stop": true }));
    };
    let all_queued = node_ids.iter().all(|id| {
        run.get("nodes")
            .and_then(Value::as_array)
            .and_then(|nodes| {
                nodes
                    .iter()
                    .find(|node| node.get("id").and_then(Value::as_str) == Some(id.as_str()))
            })
            .and_then(|node| node.get("status").and_then(Value::as_str))
            == Some("queued")
    });
    if !all_queued {
        return Ok(json!({ "stale": true }));
    }
    let parent_id = run
        .get("parentId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let project_path = run
        .get("projectPath")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let wake_on = run
        .get("wakeOn")
        .and_then(Value::as_str)
        .filter(|value| *value == "each" || *value == "all")
        .unwrap_or("all")
        .to_owned();
    let wave_seq = run.get("waveSeq").and_then(Value::as_i64).unwrap_or(0) + 1;
    let batch_id = format!("{run_id}-w{wave_seq}");
    let mut tasks: Vec<Value> = Vec::with_capacity(node_ids.len());
    {
        let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) else {
            return Ok(json!({ "stop": true }));
        };
        for id in &node_ids {
            let Some(node) = nodes
                .iter_mut()
                .filter_map(Value::as_object_mut)
                .find(|node| node.get("id").and_then(Value::as_str) == Some(id.as_str()))
            else {
                continue;
            };
            let text = texts
                .and_then(|map| map.get(id))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            node.insert("batchId".into(), Value::String(batch_id.clone()));
            node.insert("status".into(), Value::String("running".into()));
            node.insert(
                "waitingReason".into(),
                Value::String("派发中".into()),
            );
            node.insert("dispatchText".into(), Value::String(text.clone()));
            let model = node
                .get("model")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            let effort = node
                .get("effort")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            let label = node
                .get("label")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| id.clone());
            let name: String = label.chars().take(80).collect();
            let mut task = Map::new();
            if let Some(model) = model {
                task.insert("model".into(), Value::String(model));
            }
            if let Some(effort) = effort {
                task.insert("effort".into(), Value::String(effort));
            }
            task.insert("text".into(), Value::String(text));
            task.insert("name".into(), Value::String(name));
            task.insert("key".into(), Value::String(id.clone()));
            tasks.push(Value::Object(task));
        }
    }
    if let Some(obj) = run.as_object_mut() {
        obj.insert("waveSeq".into(), json!(wave_seq));
        obj.insert("batchId".into(), Value::String(batch_id.clone()));
        obj.insert("status".into(), Value::String("running".into()));
        obj.insert("updatedAt".into(), Value::String(updated_at.to_owned()));
    }
    let payload = serialize_run(&run)?;
    let changed = tx.execute(
        "UPDATE workflow_dag_runs SET payload=?1,status='running',updatedAt=?2
         WHERE id=?3 AND status IN ('queued','running')",
        params![payload, updated_at, run_id],
    )?;
    if changed == 0 {
        return Ok(json!({ "stop": true }));
    }
    tx.commit()?;
    Ok(json!({
        "stop": false,
        "stale": false,
        "batchId": batch_id.clone(),
        "intent": {
            "id": batch_id,
            "parentId": parent_id,
            "projectPath": project_path,
            "wakeOn": wake_on,
            "delivery": "callback",
            "tasks": tasks,
        }
    }))
}

fn action_dispatch_complete(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let batch_id = require_str(input, "batchId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let node_ids: Vec<String> = match input.get("nodeIds").and_then(Value::as_array) {
        Some(items) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect(),
        None => Vec::new(),
    };
    let failure = input.get("failure").and_then(Value::as_str);
    let mut bindings: HashMap<String, (String, Option<String>)> = HashMap::new();
    if let Some(items) = input.get("bindings").and_then(Value::as_array) {
        for item in items {
            let Some(node_id) = item
                .get("nodeId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            let Some(task_id) = item
                .get("taskId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            let round_id = item
                .get("roundId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned);
            bindings.insert(node_id.to_owned(), (task_id.to_owned(), round_id));
        }
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    if !table_exists(&tx, "workflow_dag_runs")? {
        return Ok(json!({ "updated": false }));
    }
    let current = load_run_payload(&tx, run_id)?;
    let Some(cur_payload) = current else {
        return Ok(json!({ "done": true, "updated": false }));
    };
    let mut run = parse_run_row(cur_payload)?;
    let cur_status = run
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let stop_requested = is_stop_requested(&run);
    if stop_requested {
        let failure_mode = failure.is_some();
        let mut stop_nodes: Vec<Value> = Vec::new();
        let mut changed = false;
        if let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) {
            if failure_mode {
                for id in &node_ids {
                    let Some(node) = nodes
                        .iter_mut()
                        .filter_map(Value::as_object_mut)
                        .find(|node| node.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    else {
                        continue;
                    };
                    let node_batch = node
                        .get("batchId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let has_task = node
                        .get("taskId")
                        .and_then(Value::as_str)
                        .is_some_and(|value| !value.is_empty());
                    if node_batch.is_empty() || node_batch != batch_id || has_task {
                        continue;
                    }
                    if let Some((task_id, round_id)) = bindings.get(id) {
                        node.insert("taskId".into(), Value::String(task_id.clone()));
                        if let Some(round) = round_id {
                            node.insert("roundId".into(), Value::String(round.clone()));
                        }
                        changed = true;
                        let mut stop = Map::new();
                        stop.insert("id".into(), Value::String(id.clone()));
                        stop.insert("taskId".into(), Value::String(task_id.clone()));
                        stop.insert("batchId".into(), Value::String(node_batch));
                        if let Some(round) = node
                            .get("roundId")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                        {
                            stop.insert("roundId".into(), Value::String(round.to_owned()));
                        }
                        stop_nodes.push(Value::Object(stop));
                    }
                }
            } else {
                for id in &node_ids {
                    let Some(node) = nodes
                        .iter_mut()
                        .filter_map(Value::as_object_mut)
                        .find(|node| node.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    else {
                        continue;
                    };
                    let node_batch = node
                        .get("batchId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let has_task = node
                        .get("taskId")
                        .and_then(Value::as_str)
                        .is_some_and(|value| !value.is_empty());
                    if node_batch == batch_id && !has_task {
                        if let Some((task_id, round_id)) = bindings.get(id) {
                            node.insert("taskId".into(), Value::String(task_id.clone()));
                            if let Some(round) = round_id {
                                node.insert("roundId".into(), Value::String(round.clone()));
                            }
                            changed = true;
                        }
                    }
                }
                for id in &node_ids {
                    let Some(node) = nodes
                        .iter_mut()
                        .filter_map(Value::as_object_mut)
                        .find(|node| node.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    else {
                        continue;
                    };
                    let Some(task_id) = node
                        .get("taskId")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .map(str::to_owned)
                    else {
                        continue;
                    };
                    if node.get("status").and_then(Value::as_str) == Some("running") {
                        if node.remove("waitingReason").is_some() {
                            changed = true;
                        }
                    }
                    let mut stop = Map::new();
                    stop.insert("id".into(), Value::String(id.clone()));
                    stop.insert("taskId".into(), Value::String(task_id));
                    if let Some(value) = node
                        .get("batchId")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                    {
                        stop.insert("batchId".into(), Value::String(value.to_owned()));
                    }
                    if let Some(value) = node
                        .get("roundId")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                    {
                        stop.insert("roundId".into(), Value::String(value.to_owned()));
                    }
                    stop_nodes.push(Value::Object(stop));
                }
            }
        }
        if changed {
            touch_run(&mut run, updated_at);
            let payload = serialize_run(&run)?;
            update_run_payload(&tx, &payload, updated_at, run_id)?;
        }
        tx.commit()?;
        return Ok(json!({
            "stop": true,
            "stopNodes": stop_nodes,
            "updated": changed,
        }));
    }
    if workflow_dag_step::is_terminal_run(&cur_status) {
        return Ok(json!({ "terminal": true, "updated": false }));
    }
    if let Some(message) = failure {
        if let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) {
            for id in &node_ids {
                let Some(node) = nodes
                    .iter_mut()
                    .filter_map(Value::as_object_mut)
                    .find(|node| node.get("id").and_then(Value::as_str) == Some(id.as_str()))
                else {
                    continue;
                };
                if node.get("status").and_then(Value::as_str) != Some("running") {
                    continue;
                }
                let node_batch = node
                    .get("batchId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                if node_batch == batch_id {
                    if let Some((task_id, round_id)) = bindings.get(id) {
                        node.insert("taskId".into(), Value::String(task_id.clone()));
                        if let Some(round) = round_id {
                            node.insert("roundId".into(), Value::String(round.clone()));
                        }
                        continue;
                    }
                }
                node.insert("status".into(), Value::String("failed".into()));
                node.insert(
                    "error".into(),
                    Value::String(workflow_dag_step::bounded_text(
                        &format!("派发失败：{message}"),
                        1000,
                    )),
                );
                node.remove("waitingReason");
                node.remove("batchId");
                node.remove("dispatchText");
            }
        }
    } else if let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) {
        for id in &node_ids {
            let Some(node) = nodes
                .iter_mut()
                .filter_map(Value::as_object_mut)
                .find(|node| node.get("id").and_then(Value::as_str) == Some(id.as_str()))
            else {
                continue;
            };
            let node_batch = node
                .get("batchId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            if node_batch == batch_id {
                if let Some((task_id, round_id)) = bindings.get(id) {
                    node.insert("taskId".into(), Value::String(task_id.clone()));
                    if let Some(round) = round_id {
                        node.insert("roundId".into(), Value::String(round.clone()));
                    }
                }
            }
            let has_task = node
                .get("taskId")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty());
            if has_task
                && node.get("status").and_then(Value::as_str) == Some("running")
            {
                node.remove("waitingReason");
            }
        }
    }
    touch_run(&mut run, updated_at);
    let payload = serialize_run(&run)?;
    let next_status = status_or_running(&run);
    let changed = update_run_with_status(&tx, &payload, &next_status, updated_at, run_id)?;
    if changed == 0 {
        return Ok(json!({ "stop": true }));
    }
    tx.commit()?;
    Ok(json!({ "updated": true }))
}

fn action_complete_deterministic(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    let run_id = require_str(input, "runId")?;
    let node_id = require_str(input, "nodeId")?;
    let updated_at = require_str(input, "updatedAt")?;
    let observation = input
        .get("observation")
        .filter(|value| value.is_object())
        .ok_or(rusqlite::Error::InvalidQuery)?
        .clone();
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let Some(mut run) = load_active_run(&tx, run_id)? else {
        return Ok(json!({ "stop": true }));
    };
    let running = is_node_running(&run, node_id);
    if !running {
        return Ok(json!({ "skip": true, "updated": false }));
    }
    let Some(projection) = workflow_dag_step::deterministic_projection(&run, node_id, &observation) else {
        return Err(rusqlite::Error::InvalidQuery);
    };
    let projected_status = projection
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("failed")
        .to_owned();
    let projected_error = projection
        .get("error")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let projected_summary = projection
        .get("summary")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let projected_evidence = projection.get("evidence").cloned();
    if let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) {
        if let Some(node) = nodes
            .iter_mut()
            .filter_map(Value::as_object_mut)
            .find(|node| node.get("id").and_then(Value::as_str) == Some(node_id))
        {
            node.insert("status".into(), Value::String(projected_status));
            node.remove("waitingReason");
            match projected_error {
                Some(message) => {
                    node.insert("error".into(), Value::String(message));
                }
                None => {
                    node.remove("error");
                }
            }
            match projected_summary {
                Some(text) => {
                    node.insert("summary".into(), Value::String(text));
                }
                None => {
                    node.remove("summary");
                }
            }
            if let Some(value) = projected_evidence {
                if value.is_object() {
                    node.insert("evidence".into(), value);
                }
            }
        }
    }
    touch_run(&mut run, updated_at);
    let payload = serialize_run(&run)?;
    let changed = update_run_payload_active(&tx, &payload, updated_at, run_id)?;
    if changed == 0 {
        return Ok(json!({ "stop": true }));
    }
    tx.commit()?;
    Ok(json!({ "updated": true }))
}

pub fn run(db: &Connection, input: &Value) -> rusqlite::Result<Value> {
    match input["action"].as_str() {
        // Fallback reads reuse this writer connection without a transaction,
        // schema creation, or any write. Errors are returned in-band so the
        // host reports both failures explicitly.
        Some("read") => Ok(match workflow_dag_read::project(db, input) {
            Ok(value) => value,
            Err(message) => json!({ "error": format!("DAG read failed: {message}") }),
        }),
        Some("ensure") => action_ensure(db),
        Some("create") => action_create(db, input),
        Some("updateIfActive") => action_update_if_active(db, input),
        Some("stop") => action_stop(db, input),
        Some("recordNodeError") => action_record_node_error(db, input),
        Some("recoverStartup") => action_recover_startup(db, input),
        Some("applyBatchRecovery") => action_apply_batch_recovery(db, input),
        Some("clearTickError") => action_clear_tick_error(db, input),
        Some("recordTickFailure") => action_record_tick_failure(db, input),
        Some("step") => action_step(db, input),
        Some("pollNode") => action_poll_node(db, input),
        Some("pollFailure") => action_poll_failure(db, input),
        Some("pollBatch") => action_poll_batch(db, input),
        Some("dispatchIntent") => action_dispatch_intent(db, input),
        Some("dispatchComplete") => action_dispatch_complete(db, input),
        Some("completeDeterministic") => action_complete_deterministic(db, input),
        Some("validateGraph") => Ok(workflow_dag_step::validate_graph(&input["nodes"])),
        Some("acceptanceChain") => Ok(workflow_dag_step::acceptance_chain(
            &input["nodes"],
            &input["availableCommandTypes"],
        )),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}
