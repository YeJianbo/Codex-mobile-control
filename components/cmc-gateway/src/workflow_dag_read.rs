//! Read-only SQLite queries and `toRun` projections for `workflow_dag_runs`
//! (`WorkflowDagStudio`). Never creates tables or writes; missing database
//! file or table yields empty results / `null`.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Value};
use std::time::Duration;

// Studio leases are resolved by the host once. Resolve each changed file
// on the read worker, including the surviving parent of a deleted path.
// Canonical paths are local to this pass and never enter the run record.
fn diff_path_key(path: &std::path::Path) -> Result<String, String> {
    let mut prefix = path;
    let mut resolved = loop {
        match std::fs::canonicalize(prefix) {
            Ok(base) => break base,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                prefix = prefix.parent().ok_or("missing diff root")?;
            }
            Err(e) => return Err(format!("cannot resolve changed file: {e}")),
        }
    };
    if prefix != path {
        resolved.push(path.strip_prefix(prefix).map_err(|_| "invalid changed path")?);
    }
    let text = resolved.to_str().ok_or("invalid changed path encoding")?;
    #[cfg(windows)]
    {
        let native = text.replace('\\', "/");
        let key = match native.strip_prefix("//?/UNC/") {
            Some(unc) => format!("//{unc}"),
            None => native.strip_prefix("//?/").unwrap_or(&native).to_owned(),
        };
        Ok(key.to_lowercase())
    }
    #[cfg(not(windows))]
    Ok(text.to_owned())
}

pub fn studio_diff(input: &Value, mut snapshot: Value) -> Result<Value, String> {
    if snapshot.get("error").is_some() {
        return Ok(snapshot);
    }
    let root = std::path::Path::new(input["root"].as_str().ok_or("missing root")?);
    let leases: Vec<&str> = input["studioLeases"].as_array().ok_or("missing leases")?
        .iter().map(|item| item.as_str().filter(|s| !s.is_empty()).ok_or("invalid lease"))
        .collect::<Result<_, _>>()?;
    let files = snapshot["files"].as_array_mut().ok_or("missing changed files")?;
    let mut outside = std::collections::HashSet::new();
    for file in files {
        let relative = file["path"].as_str().ok_or("missing changed path")?;
        let key = diff_path_key(&root.join(relative))?;
        let own = leases.iter().any(|lease| {
            key.strip_prefix(*lease).is_some_and(|tail|
                tail.is_empty() || tail.starts_with('/') || lease.ends_with('/'))
        });
        file["classification"] = if own {
            json!("verified")
        } else {
            outside.insert(key);
            json!("outside_lease")
        };
    }
    snapshot["outsideLease"] = json!(outside.len());
    Ok(snapshot)
}

fn table_exists(db: &Connection, name: &str) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get::<_, bool>(0),
    )
    .map_err(|_| "schema check failed".into())
}

fn non_empty_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn copy_truthy_str(src: &Map<String, Value>, dst: &mut Map<String, Value>, key: &str) {
    if let Some(s) = non_empty_str(src, key) {
        dst.insert(key.into(), Value::String(s.to_owned()));
    }
}

/// Mirror of `WorkflowDagStudio.toRun`: strips internal fields (`fingerprint`,
/// `stopRequested`, `waveSeq`, `dispatchText`, `roundId`) and keeps `leasePaths`
/// exclusively on `agent` nodes.
pub fn project_run(raw: &Value) -> Value {
    let Some(run) = raw.as_object() else {
        return raw.clone();
    };
    let mut out = Map::new();
    for key in [
        "id",
        "title",
        "parentId",
        "projectPath",
        "wakeOn",
        "status",
        "createdAt",
        "updatedAt",
    ] {
        if let Some(v) = run.get(key) {
            out.insert(key.into(), v.clone());
        }
    }
    let mut projected_nodes = Vec::new();
    if let Some(nodes) = run.get("nodes").and_then(Value::as_array) {
        for item in nodes {
            let Some(node) = item.as_object() else {
                continue;
            };
            let mut n = Map::new();
            for key in ["id", "type", "status"] {
                if let Some(v) = node.get(key) {
                    n.insert(key.into(), v.clone());
                }
            }
            n.insert(
                "dependsOn".into(),
                node.get("dependsOn")
                    .and_then(Value::as_array)
                    .map(|arr| Value::Array(arr.clone()))
                    .unwrap_or_else(|| Value::Array(Vec::new())),
            );
            for key in [
                "label",
                "model",
                "effort",
                "contextMode",
                "mode",
                "summary",
                "taskId",
                "batchId",
                "error",
                "waitingReason",
            ] {
                copy_truthy_str(node, &mut n, key);
            }
            if let Some(text) = node.get("text") {
                if !text.is_null() {
                    n.insert("text".into(), text.clone());
                }
            }
            if let Some(paths) = node.get("paths").and_then(Value::as_array) {
                if !paths.is_empty() {
                    n.insert("paths".into(), Value::Array(paths.clone()));
                }
            }
            if let Some(cond) = node.get("condition") {
                if cond.is_object() {
                    n.insert("condition".into(), cond.clone());
                }
            }
            if let Some(ev) = node.get("evidence") {
                if ev.is_object() {
                    n.insert("evidence".into(), ev.clone());
                }
            }
            if node.get("autoAcceptance") == Some(&Value::Bool(true)) {
                n.insert("autoAcceptance".into(), Value::Bool(true));
            }
            if node.get("type").and_then(Value::as_str) == Some("agent") {
                if let Some(leases) = node.get("leasePaths").and_then(Value::as_array) {
                    if !leases.is_empty() {
                        n.insert("leasePaths".into(), Value::Array(leases.clone()));
                    }
                }
            }
            projected_nodes.push(Value::Object(n));
        }
    }
    out.insert("nodes".into(), Value::Array(projected_nodes));
    copy_truthy_str(run, &mut out, "batchId");
    copy_truthy_str(run, &mut out, "error");
    if run.get("autoAccept") == Some(&Value::Bool(false)) {
        out.insert("autoAccept".into(), Value::Bool(false));
    }
    Value::Object(out)
}

fn parse_payload(raw: String) -> Result<Value, String> {
    serde_json::from_str(&raw).map_err(|_| "invalid run payload json".into())
}

fn run_list(db: &Connection, input: &Value) -> Result<Value, String> {
    let limit = input
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(100)
        .clamp(1, 200);
    if !table_exists(db, "workflow_dag_runs")? {
        return Ok(json!({ "runs": [] }));
    }
    let mut stmt = db
        .prepare("SELECT payload FROM workflow_dag_runs ORDER BY createdAt DESC LIMIT ?1")
        .map_err(|_| "query failed")?;
    let mut runs = Vec::new();
    let mut cursor = stmt.query([limit]).map_err(|_| "query failed")?;
    while let Some(row) = cursor.next().map_err(|_| "read failed")? {
        let payload: String = row.get(0).map_err(|_| "bad column")?;
        runs.push(project_run(&parse_payload(payload)?));
    }
    Ok(json!({ "runs": runs }))
}

fn run_get_raw(db: &Connection, run_id: &str) -> Result<Option<Value>, String> {
    if !table_exists(db, "workflow_dag_runs")? {
        return Ok(None);
    }
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM workflow_dag_runs WHERE id=?1",
            [run_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "query failed")?;
    payload.map(parse_payload).transpose()
}

fn run_by_request(db: &Connection, input: &Value) -> Result<Value, String> {
    let parent_id = input["parentId"].as_str().ok_or("missing parentId")?;
    let request_id = input["requestId"].as_str().ok_or("missing requestId")?;
    if !table_exists(db, "workflow_dag_runs")? {
        return Ok(json!({ "run": Value::Null }));
    }
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM workflow_dag_runs WHERE parentId=?1 AND requestId=?2",
            params![parent_id, request_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "query failed")?;
    let run = payload.map(parse_payload).transpose()?;
    Ok(json!({ "run": run.unwrap_or(Value::Null) }))
}

fn run_active(db: &Connection) -> Result<Value, String> {
    if !table_exists(db, "workflow_dag_runs")? {
        return Ok(json!({ "runs": [] }));
    }
    let mut stmt = db
        .prepare(
            "SELECT payload FROM workflow_dag_runs WHERE status IN ('queued','running') ORDER BY createdAt ASC",
        )
        .map_err(|_| "query failed")?;
    let mut runs = Vec::new();
    let mut cursor = stmt.query([]).map_err(|_| "query failed")?;
    while let Some(row) = cursor.next().map_err(|_| "read failed")? {
        let payload: String = row.get(0).map_err(|_| "bad column")?;
        runs.push(parse_payload(payload)?);
    }
    Ok(json!({ "runs": runs }))
}

#[path = "workflow_dag_context.rs"]
mod workflow_dag_context;
#[path = "workflow_dag_plan.rs"]
pub(super) mod workflow_dag_plan;

fn empty_read_result(mode: &str) -> Result<Value, String> {
    match mode {
        "list" | "active" => Ok(json!({ "runs": [] })),
        "detail" | "get" | "by_request" => Ok(json!({ "run": Value::Null })),
        _ => Err("open failed".into()),
    }
}

/// Read-only projection on an existing connection. The writer channel reuses
/// its own connection for fallback reads after the read worker fails; it never
/// writes, opens another handle, or creates schema.
pub fn project(db: &Connection, input: &Value) -> Result<Value, String> {
    let mode = input["mode"].as_str().ok_or("missing mode")?;
    match mode {
        "list" => run_list(db, input),
        "detail" => {
            let run_id = input["runId"].as_str().ok_or("missing runId")?;
            let projected = run_get_raw(db, run_id)?.map(|raw| project_run(&raw));
            Ok(json!({ "run": projected.unwrap_or(Value::Null) }))
        }
        "get" => {
            let run_id = input["runId"].as_str().ok_or("missing runId")?;
            Ok(json!({ "run": run_get_raw(db, run_id)?.unwrap_or(Value::Null) }))
        }
        "by_request" => run_by_request(db, input),
        "active" => run_active(db),
        _ => Err("unknown mode".into()),
    }
}

pub fn run(input: &Value) -> Result<Value, String> {
    if input["mode"] == "context" {
        return workflow_dag_context::context(input);
    }
    if input["mode"] == "plan" {
        return workflow_dag_plan::plan(input);
    }
    let file = input["file"].as_str().ok_or("missing database")?;
    let mode = input["mode"].as_str().ok_or("missing mode")?;
    let mut conn = match Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => c,
        Err(err) => {
            // A missing database file is an empty fresh store; any other open
            // failure must surface so the host can retry through the writer.
            if std::path::Path::new(file).exists() {
                return Err(format!("open failed: {err}"));
            }
            return empty_read_result(mode);
        }
    };
    conn.busy_timeout(Duration::from_millis(100))
        .map_err(|_| "busy")?;
    let db = conn.transaction().map_err(|_| "snapshot failed")?;
    project(&db, input)
}
