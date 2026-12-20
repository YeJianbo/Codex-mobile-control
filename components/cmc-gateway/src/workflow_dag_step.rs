//! Pure state transitions for Studio DAG runs. The host still owns external
//! task inspection, batch dispatch and command execution; every status change
//! derived from a plan, poll snapshot, failure, finalization step or dispatch
//! completion is decided here and persisted by `workflow_dag_write` in one
//! transaction.
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

use super::workflow_dag_read::workflow_dag_plan;

pub const ACCEPTANCE_SUMMARY: &str = workflow_dag_plan::ACCEPTANCE_SUMMARY;

pub fn validate_graph(nodes: &Value) -> Value {
    workflow_dag_plan::validate_graph(nodes)
}

pub fn acceptance_chain(nodes: &Value, available_command_types: &Value) -> Value {
    workflow_dag_plan::acceptance_chain(nodes, available_command_types)
}

pub const SUMMARY_LIMIT: usize = 4000;

pub fn is_terminal_run(status: &str) -> bool {
    matches!(status, "succeeded" | "failed" | "cancelled" | "blocked")
}

pub fn is_terminal_node(status: &str) -> bool {
    matches!(
        status,
        "succeeded" | "failed" | "cancelled" | "blocked" | "skipped"
    )
}

pub fn bounded_text(value: &str, limit: usize) -> String {
    if value.chars().count() <= limit {
        value.to_owned()
    } else {
        let mut out: String = value.chars().take(limit).collect();
        out.push_str("…（已截断）");
        out
    }
}

fn scalar_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

pub fn plan_run(run: &Value) -> Result<Value, String> {
    let mut descriptors = Vec::new();
    if let Some(nodes) = run.get("nodes").and_then(Value::as_array) {
        descriptors.reserve(nodes.len());
        for node in nodes {
            let id = node.get("id").and_then(Value::as_str).unwrap_or_default();
            let status = node
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("queued");
            let depends_on = node
                .get("dependsOn")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mode = node
                .get("mode")
                .and_then(Value::as_str)
                .filter(|mode| !mode.is_empty())
                .unwrap_or("all_success");
            let agent = node.get("type").and_then(Value::as_str) == Some("agent");
            descriptors.push(json!({
                "id": id,
                "status": status,
                "dependsOn": depends_on,
                "mode": mode,
                "agent": agent,
            }));
        }
    }
    workflow_dag_plan::plan(&json!({ "mode": "plan", "nodes": descriptors }))
}

pub fn apply_plan_updates(run: &mut Value, plan: &Value) -> bool {
    let Some(updates) = plan.get("updates").and_then(Value::as_array) else {
        return false;
    };
    let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for update in updates {
        let Some(index) = update.get("i").and_then(Value::as_u64) else {
            continue;
        };
        let Some(status) = update.get("status").and_then(Value::as_str) else {
            continue;
        };
        let reason = update.get("reason").cloned().unwrap_or(Value::Null);
        let Some(node) = nodes
            .get_mut(index as usize)
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        let status_same = node.get("status").and_then(Value::as_str) == Some(status);
        let reason_same = match &reason {
            Value::Null => matches!(node.get("waitingReason"), Some(Value::Null)),
            Value::String(text) => {
                node.get("waitingReason").and_then(Value::as_str) == Some(text.as_str())
            }
            _ => false,
        };
        if status_same && reason_same {
            continue;
        }
        node.insert("status".into(), Value::String(status.to_owned()));
        node.insert("waitingReason".into(), reason);
        changed = true;
    }
    changed
}

pub fn finalize_run(run: &mut Value) {
    let nodes = run
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let failed: Vec<String> = nodes
        .iter()
        .filter(|node| node.get("status").and_then(Value::as_str) == Some("failed"))
        .filter_map(|node| {
            node.get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .collect();
    let (status, error) = if !failed.is_empty() {
        (
            "failed",
            Some(format!("{} 个节点失败：{}", failed.len(), failed.join(", "))),
        )
    } else if nodes
        .iter()
        .all(|node| node.get("status").and_then(Value::as_str) == Some("succeeded"))
    {
        ("succeeded", None)
    } else {
        ("blocked", Some("部分节点无法运行".to_owned()))
    };
    if let Some(obj) = run.as_object_mut() {
        obj.insert("status".into(), Value::String(status.to_owned()));
        match error {
            Some(message) => {
                obj.insert("error".into(), Value::String(message));
            }
            None => {
                obj.remove("error");
            }
        }
    }
}

pub fn all_terminal(run: &Value) -> bool {
    run.get("nodes")
        .and_then(Value::as_array)
        .map(|nodes| {
            nodes.iter().all(|node| {
                node.get("status")
                    .and_then(Value::as_str)
                    .is_some_and(is_terminal_node)
            })
        })
        .unwrap_or(true)
}

pub struct StepTransition {
    pub next: i64,
    pub deterministic: Option<String>,
    pub agents: Vec<String>,
    pub changed: bool,
}

/// Apply readiness updates and the next scheduling decision to a run in place.
/// `next`: 0 wait, 1 deterministic, 2 dispatch agents, 3 stranded, 4 finalize.
pub fn apply_step(run: &mut Value, plan: &Value) -> StepTransition {
    let mut changed = apply_plan_updates(run, plan);
    let next = plan.get("next").and_then(Value::as_i64).unwrap_or(0);
    let node_ids: Vec<String> = run
        .get("nodes")
        .and_then(Value::as_array)
        .map(|nodes| {
            nodes
                .iter()
                .map(|node| {
                    node.get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned()
                })
                .collect()
        })
        .unwrap_or_default();
    let deterministic_index = plan
        .get("deterministic")
        .and_then(Value::as_u64)
        .and_then(|index| usize::try_from(index).ok());
    let deterministic = deterministic_index.and_then(|index| node_ids.get(index).cloned());
    let agents: Vec<String> = plan
        .get("agents")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_u64)
                .filter_map(|index| usize::try_from(index).ok())
                .filter_map(|index| node_ids.get(index).cloned())
                .collect()
        })
        .unwrap_or_default();

    match next {
        1 => {
            if let Some(index) = deterministic_index {
                let mutated = run
                    .get_mut("nodes")
                    .and_then(Value::as_array_mut)
                    .and_then(|nodes| nodes.get_mut(index))
                    .and_then(Value::as_object_mut)
                    .map(|node| {
                        let status_same =
                            node.get("status").and_then(Value::as_str) == Some("running");
                        let reason_same =
                            node.get("waitingReason").and_then(Value::as_str) == Some("执行中");
                        if status_same && reason_same {
                            return false;
                        }
                        node.insert("status".into(), Value::String("running".into()));
                        node.insert("waitingReason".into(), Value::String("执行中".into()));
                        true
                    })
                    .unwrap_or(false);
                if mutated {
                    changed = true;
                }
            }
            let was_queued = run.get("status").and_then(Value::as_str) == Some("queued");
            if was_queued {
                if let Some(obj) = run.as_object_mut() {
                    obj.insert("status".into(), Value::String("running".into()));
                }
                changed = true;
            }
        }
        3 => {
            if let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) {
                for value in nodes.iter_mut() {
                    let Some(node) = value.as_object_mut() else {
                        continue;
                    };
                    if node.get("status").and_then(Value::as_str) != Some("queued") {
                        continue;
                    }
                    node.insert("status".into(), Value::String("blocked".into()));
                    let needs_reason = node
                        .get("waitingReason")
                        .map_or(true, Value::is_null);
                    if needs_reason {
                        node.insert(
                            "waitingReason".into(),
                            Value::String("无可运行的前置节点，运行无法继续".into()),
                        );
                    }
                    changed = true;
                }
            }
        }
        4 => {
            finalize_run(run);
            changed = true;
        }
        0 => {
            let was_queued = run.get("status").and_then(Value::as_str) == Some("queued");
            if was_queued {
                if let Some(obj) = run.as_object_mut() {
                    obj.insert("status".into(), Value::String("running".into()));
                }
                changed = true;
            }
        }
        _ => {}
    }

    StepTransition {
        next,
        deterministic,
        agents,
        changed,
    }
}

fn set_waiting_reason(node: &mut Map<String, Value>, reason: Option<&str>) -> bool {
    match reason {
        Some(text) => {
            if node.get("waitingReason").and_then(Value::as_str) == Some(text) {
                false
            } else {
                node.insert(
                    "waitingReason".into(),
                    Value::String(text.to_owned()),
                );
                true
            }
        }
        None => node.remove("waitingReason").is_some(),
    }
}

fn parse_lease_paths(value: Option<&Value>) -> Option<Vec<String>> {
    let value = value?;
    let owned: Value;
    let parsed: &Value = if let Some(text) = value.as_str() {
        owned = serde_json::from_str::<Value>(text).ok()?;
        &owned
    } else {
        value
    };
    let items = parsed.as_array()?;
    let paths: Vec<String> = items
        .iter()
        .filter_map(|item| item.as_str())
        .filter(|item| !item.is_empty())
        .map(str::to_owned)
        .collect();
    if paths.is_empty() {
        None
    } else {
        Some(paths)
    }
}

/// Apply one authoritative task snapshot to a running agent node.
pub fn apply_poll(run: &mut Value, node_id: &str, inspected: &Value) -> bool {
    let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) else {
        return false;
    };
    let Some(index) = nodes
        .iter()
        .position(|node| node.get("id").and_then(Value::as_str) == Some(node_id))
    else {
        return false;
    };
    let Some(node) = nodes.get_mut(index).and_then(Value::as_object_mut) else {
        return false;
    };
    let mut changed = false;
    if let Some(leases) = parse_lease_paths(inspected.get("writablePaths")) {
        let current: Vec<String> = node
            .get("leasePaths")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        if current != leases {
            node.insert(
                "leasePaths".into(),
                Value::Array(leases.into_iter().map(Value::String).collect()),
            );
            changed = true;
        }
    }
    let state = match inspected.get("state") {
        Some(Value::String(text)) => text.clone(),
        None | Some(Value::Null) => "unknown".to_owned(),
        Some(other) => scalar_text(other),
    };
    match state.as_str() {
        "completed" | "failed" | "interrupted" | "cancelled" => {
            let status = match state.as_str() {
                "completed" => "succeeded",
                "cancelled" => "cancelled",
                _ => "failed",
            };
            node.insert("status".into(), Value::String(status.to_owned()));
            node.remove("waitingReason");
            let result = inspected
                .get("result")
                .and_then(Value::as_str)
                .unwrap_or("");
            if state == "completed" {
                node.insert(
                    "summary".into(),
                    Value::String(bounded_text(result, SUMMARY_LIMIT)),
                );
                node.remove("error");
            } else {
                let raw_error = inspected
                    .get("error")
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty());
                let message = raw_error.unwrap_or(if state == "interrupted" {
                    "子任务被中断"
                } else {
                    "子任务失败"
                });
                node.insert(
                    "error".into(),
                    Value::String(bounded_text(message, 1000)),
                );
                if !result.is_empty() {
                    node.insert(
                        "summary".into(),
                        Value::String(bounded_text(result, SUMMARY_LIMIT)),
                    );
                }
            }
            node.insert(
                "evidence".into(),
                json!({ "source": "gateway", "taskState": state.as_str() }),
            );
            changed = true;
        }
        _ => {
            let reason = match state.as_str() {
                "waiting_approval" => Some("等待审批".to_owned()),
                "queued" => {
                    let text = match inspected.get("queueReason") {
                        None | Some(Value::Null) => String::new(),
                        Some(Value::String(value)) => bounded_text(value, 200),
                        Some(other) => bounded_text(&scalar_text(other), 200),
                    };
                    Some(if text.is_empty() {
                        "排队中".to_owned()
                    } else {
                        text
                    })
                }
                "unknown" => Some("状态暂时无法确认，继续等待".to_owned()),
                _ => None,
            };
            if set_waiting_reason(node, reason.as_deref()) {
                changed = true;
            }
        }
    }
    changed
}

pub fn apply_poll_failure(run: &mut Value, node_id: &str, message: &str) -> bool {
    let Some(nodes) = run.get_mut("nodes").and_then(Value::as_array_mut) else {
        return false;
    };
    let Some(node) = nodes
        .iter_mut()
        .filter_map(Value::as_object_mut)
        .find(|node| node.get("id").and_then(Value::as_str) == Some(node_id))
    else {
        return false;
    };
    node.insert("status".into(), Value::String("failed".into()));
    node.remove("waitingReason");
    node.insert(
        "error".into(),
        Value::String(bounded_text(
            &format!("状态读取持续失败：{message}"),
            1000,
        )),
    );
    true
}

fn poll_target_matches(
    run: &Value,
    node_id: &str,
    task_id: &str,
    expected_round: Option<&str>,
) -> bool {
    let Some(node) = run
        .get("nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| {
            nodes
                .iter()
                .find(|node| node.get("id").and_then(Value::as_str) == Some(node_id))
        })
    else {
        return false;
    };
    if node.get("type").and_then(Value::as_str) != Some("agent") {
        return false;
    }
    if node.get("status").and_then(Value::as_str) != Some("running") {
        return false;
    }
    if node.get("taskId").and_then(Value::as_str) != Some(task_id) {
        return false;
    }
    let current_round = node
        .get("roundId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    current_round == expected_round
}

/// Apply one round of already-collected inspect outcomes in a single pass.
/// Every outcome is matched against the persisted task/round before touching
/// the node, so a stale poll can never overwrite a newer round or a stopped
/// run. Returns `(changed, finalized)`.
pub fn apply_poll_batch(run: &mut Value, outcomes: &[Value]) -> (bool, bool) {
    let mut changed = false;
    for outcome in outcomes {
        let Some(node_id) = outcome
            .get("nodeId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let Some(task_id) = outcome
            .get("taskId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let expected_round = outcome
            .get("roundId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty());
        if !poll_target_matches(run, node_id, task_id, expected_round) {
            continue;
        }
        if let Some(inspected) = outcome.get("inspected") {
            if apply_poll(run, node_id, inspected) {
                changed = true;
            }
        } else if let Some(message) = outcome.get("message").and_then(Value::as_str) {
            if apply_poll_failure(run, node_id, message) {
                changed = true;
            }
        }
    }
    let finalized = changed && all_terminal(run);
    if finalized {
        finalize_run(run);
    }
    (changed, finalized)
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn node_by_id<'a>(run: &'a Value, node_id: &str) -> Option<&'a Value> {
    run.get("nodes")
        .and_then(Value::as_array)
        .and_then(|nodes| {
            nodes
                .iter()
                .find(|node| node.get("id").and_then(Value::as_str) == Some(node_id))
        })
}

fn depends_on(node: &Value) -> Vec<String> {
    node.get("dependsOn")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn json_number_text(value: &Value) -> String {
    value.to_string()
}

fn number_sum_text(total: f64) -> String {
    if total.fract() == 0.0 && total.abs() <= 9_007_199_254_740_992.0 {
        format!("{}", total as i64)
    } else {
        total.to_string()
    }
}

fn sum_number(value: Option<&Value>) -> f64 {
    value.and_then(Value::as_f64).unwrap_or(0.0)
}

fn count_number(total: f64) -> Value {
    if total.fract() == 0.0 && total.abs() <= 9_007_199_254_740_992.0 {
        json!(total as i64)
    } else {
        serde_json::Number::from_f64(total).map_or(Value::Null, Value::Number)
    }
}

/// Project the persisted evidence of each predecessor into the upstream
/// result shape consumed by deterministic decisions. Mirrors the former
/// host-side projection exactly.
pub fn upstream_results(run: &Value, node_id: &str) -> Vec<Value> {
    let Some(node) = node_by_id(run, node_id) else {
        return Vec::new();
    };
    let mut results = Vec::new();
    for dep_id in depends_on(node) {
        let Some(dep) = node_by_id(run, &dep_id) else {
            continue;
        };
        let evidence = dep.get("evidence").cloned().unwrap_or(Value::Null);
        let own_status = dep.get("status").and_then(Value::as_str).unwrap_or_default();
        let det_status = match str_field(&evidence, "detStatus") {
            Some(text) => text.to_owned(),
            None if own_status == "succeeded" => "succeeded".to_owned(),
            None => "failed".to_owned(),
        };
        let status = if matches!(
            det_status.as_str(),
            "succeeded" | "failed" | "blocked" | "timed_out"
        ) {
            det_status
        } else {
            "failed".to_owned()
        };
        let dep_type = str_field(dep, "type").unwrap_or_default();
        let result_type = if dep_type == "agent" { "diff" } else { dep_type };
        let succeeded = own_status == "succeeded";
        let mut result = Map::new();
        result.insert("nodeId".into(), Value::String(dep_id.clone()));
        result.insert("type".into(), Value::String(result_type.to_owned()));
        result.insert("status".into(), Value::String(status));
        result.insert("success".into(), Value::Bool(succeeded));
        result.insert("ok".into(), Value::Bool(succeeded));
        result.insert("measuredBy".into(), Value::String("gateway".into()));
        let duration = evidence
            .get("durationMs")
            .filter(|value| value.is_number())
            .cloned()
            .unwrap_or_else(|| json!(0));
        result.insert("durationMs".into(), duration);
        if let Some(exit_code) = evidence.get("exitCode").filter(|value| value.is_number()) {
            result.insert("exitCode".into(), exit_code.clone());
        }
        if let Some(diff_stat) = evidence.get("diffStat") {
            if !diff_stat.is_null() {
                result.insert("diffStat".into(), diff_stat.clone());
            }
        }
        if let Some(error) = str_field(dep, "error") {
            if !error.is_empty() {
                result.insert("error".into(), Value::String(error.to_owned()));
            }
        }
        results.push(Value::Object(result));
    }
    results
}

/// Union of predecessor context paths and evidence changed files, in
/// declaration order.
pub fn upstream_files(run: &Value, node_id: &str) -> Vec<String> {
    let Some(node) = node_by_id(run, node_id) else {
        return Vec::new();
    };
    let mut files: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut add = |value: &str| {
        if seen.insert(value.to_owned()) {
            files.push(value.to_owned());
        }
    };
    for dep_id in depends_on(node) {
        let Some(dep) = node_by_id(run, &dep_id) else {
            continue;
        };
        if let Some(paths) = dep.get("paths").and_then(Value::as_array) {
            for item in paths {
                if let Some(text) = item.as_str() {
                    add(text);
                }
            }
        }
        if let Some(changed) = dep
            .get("evidence")
            .and_then(|evidence| evidence.get("changedFiles"))
            .and_then(Value::as_array)
        {
            for item in changed {
                if let Some(text) = item.get("path").and_then(Value::as_str) {
                    add(text);
                }
            }
        }
    }
    files
}

/// Real batch lease paths of a diff node's agent predecessors, deduplicated
/// in declaration order.
pub fn diff_leased_paths(run: &Value, node_id: &str) -> Vec<String> {
    let Some(node) = node_by_id(run, node_id) else {
        return Vec::new();
    };
    let mut leases: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for dep_id in depends_on(node) {
        let Some(dep) = node_by_id(run, &dep_id) else {
            continue;
        };
        if let Some(paths) = dep.get("leasePaths").and_then(Value::as_array) {
            for item in paths {
                if let Some(text) = item.as_str() {
                    if seen.insert(text.to_owned()) {
                        leases.push(text.to_owned());
                    }
                }
            }
        }
    }
    leases
}

fn number_field_text(value: &Value, key: &str) -> Option<String> {
    value.get(key).filter(|item| item.is_number()).map(json_number_text)
}

/// Structured acceptance pack over transitive ancestors' persisted
/// evidence. Returns `{summary, files, data}`.
pub fn acceptance_pack(run: &Value, node_id: &str) -> Value {
    let empty = Value::Null;
    let node = node_by_id(run, node_id).unwrap_or(&empty);
    let nodes = run.get("nodes").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut by_id: HashMap<String, Value> = HashMap::new();
    for item in &nodes {
        if let Some(id) = item.get("id").and_then(Value::as_str) {
            by_id.entry(id.to_owned()).or_insert_with(|| item.clone());
        }
    }
    let mut ancestors: HashSet<String> = HashSet::new();
    fn visit(id: &str, by_id: &HashMap<String, Value>, ancestors: &mut HashSet<String>) {
        if !ancestors.insert(id.to_owned()) {
            return;
        }
        if let Some(dep) = by_id.get(id) {
            for next in depends_on(dep) {
                visit(&next, by_id, ancestors);
            }
        }
    }
    for dep_id in depends_on(node) {
        visit(&dep_id, &by_id, &mut ancestors);
    }
    let entries: Vec<&Value> = nodes
        .iter()
        .filter(|item| {
            item.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| ancestors.contains(id))
        })
        .collect();
    let mut files: Vec<String> = Vec::new();
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut add_file = |value: Option<&str>| {
        if let Some(text) = value {
            if !text.is_empty() && files.len() < 100 && seen_files.insert(text.to_owned()) {
                files.push(text.to_owned());
            }
        }
    };
    for entry in &entries {
        if let Some(paths) = entry.get("paths").and_then(Value::as_array) {
            for item in paths {
                add_file(item.as_str());
            }
        }
        let evidence = entry.get("evidence");
        if let Some(changed) = evidence
            .and_then(|value| value.get("changedFiles"))
            .and_then(Value::as_array)
        {
            for item in changed {
                add_file(item.get("path").and_then(Value::as_str));
            }
        }
        if let Some(artifact_files) = evidence
            .and_then(|value| value.get("artifact"))
            .and_then(|value| value.get("files"))
            .and_then(Value::as_array)
        {
            for item in artifact_files {
                add_file(item.as_str());
            }
        }
    }
    let mut lines: Vec<String> = vec![ACCEPTANCE_SUMMARY.to_owned()];
    let mut diff_data: Option<Value> = None;
    let mut commands: Vec<Value> = Vec::new();
    let mut agents: Vec<Value> = Vec::new();
    for entry in &entries {
        let entry_type = str_field(entry, "type").unwrap_or_default();
        let entry_id = str_field(entry, "id").unwrap_or_default();
        let entry_status = str_field(entry, "status").unwrap_or_default();
        let evidence = entry.get("evidence").cloned().unwrap_or(Value::Null);
        match entry_type {
            "diff" => {
                let stat = evidence.get("diffStat").filter(|value| value.is_object());
                let changed_paths: Vec<String> = evidence
                    .get("changedFiles")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.get("path").and_then(Value::as_str))
                            .filter(|text| !text.is_empty())
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                let mut data = Map::new();
                data.insert("nodeId".into(), Value::String(entry_id.to_owned()));
                data.insert("status".into(), Value::String(entry_status.to_owned()));
                if let Some(stat_value) = stat {
                    for key in ["filesChanged", "insertions", "deletions"] {
                        if let Some(value) = stat_value.get(key).filter(|item| item.is_number()) {
                            data.insert(key.into(), value.clone());
                        }
                    }
                }
                data.insert(
                    "files".into(),
                    Value::Array(changed_paths.iter().cloned().map(Value::String).collect()),
                );
                diff_data = Some(Value::Object(data));
                let mut line = format!("diff {entry_id}: {entry_status}");
                if let Some(stat_value) = stat {
                    let files_changed = number_field_text(stat_value, "filesChanged").unwrap_or_else(|| "0".into());
                    let insertions = number_field_text(stat_value, "insertions").unwrap_or_else(|| "0".into());
                    let deletions = number_field_text(stat_value, "deletions").unwrap_or_else(|| "0".into());
                    line.push_str(&format!(" {files_changed} files (+{insertions}/-{deletions})"));
                }
                if !changed_paths.is_empty() {
                    line.push(' ');
                    line.push_str(&changed_paths.join(", "));
                }
                lines.push(bounded_text(&line, 1000));
            }
            "build" | "test" | "verify" => {
                let mut command = Map::new();
                command.insert("nodeId".into(), Value::String(entry_id.to_owned()));
                command.insert("type".into(), Value::String(entry_type.to_owned()));
                command.insert("status".into(), Value::String(entry_status.to_owned()));
                if let Some(value) = evidence.get("exitCode").filter(|item| item.is_number()) {
                    command.insert("exitCode".into(), value.clone());
                }
                if let Some(value) = evidence.get("durationMs").filter(|item| item.is_number()) {
                    command.insert("durationMs".into(), value.clone());
                }
                let mut line = format!("npm run {entry_type} {entry_id}: {entry_status}");
                if let Some(value) = evidence.get("exitCode").filter(|item| item.is_number()) {
                    line.push_str(&format!(" exitCode={}", json_number_text(value)));
                }
                if let Some(value) = evidence.get("durationMs").filter(|item| item.is_number()) {
                    line.push_str(&format!(" {}ms", json_number_text(value)));
                }
                commands.push(Value::Object(command));
                lines.push(line);
            }
            "agent" => {
                let mut agent = Map::new();
                agent.insert("nodeId".into(), Value::String(entry_id.to_owned()));
                agent.insert("status".into(), Value::String(entry_status.to_owned()));
                if let Some(task_id) = str_field(entry, "taskId") {
                    if !task_id.is_empty() {
                        agent.insert("taskId".into(), Value::String(task_id.to_owned()));
                    }
                }
                agents.push(Value::Object(agent));
            }
            _ => {}
        }
    }
    if !agents.is_empty() {
        let parts: Vec<String> = agents
            .iter()
            .map(|agent| {
                format!(
                    "{}={}",
                    str_field(agent, "nodeId").unwrap_or_default(),
                    str_field(agent, "status").unwrap_or_default()
                )
            })
            .collect();
        lines.push(format!("agents: {}", parts.join(", ")));
    }
    if !files.is_empty() {
        lines.push(format!("files: {}", files.join(", ")));
    }
    let mut data = Map::new();
    data.insert("version".into(), json!(1));
    if let Some(diff_value) = diff_data {
        data.insert("diff".into(), diff_value);
    }
    data.insert("commands".into(), Value::Array(commands));
    data.insert("agents".into(), Value::Array(agents));
    data.insert("files".into(), Value::Array(files.iter().cloned().map(Value::String).collect()));
    json!({
        "summary": bounded_text(&lines.join("\n"), 8000),
        "files": files,
        "data": Value::Object(data),
    })
}

/// Execution bundle for the deterministic node the step action selected:
/// upstream projections, diff leases, and (for handoff) the producer and
/// publish summary/files. The host still owns artifact existence and every
/// external effect.
pub fn deterministic_bundle(run: &Value, node_id: &str) -> Value {
    let empty = Value::Null;
    let node = node_by_id(run, node_id).unwrap_or(&empty);
    let node_type = str_field(node, "type").unwrap_or_default().to_owned();
    let mut bundle = Map::new();
    bundle.insert("nodeId".into(), Value::String(node_id.to_owned()));
    bundle.insert("type".into(), Value::String(node_type.clone()));
    bundle.insert("upstreamResults".into(), Value::Array(upstream_results(run, node_id)));
    let leased = if node_type == "diff" {
        diff_leased_paths(run, node_id)
    } else {
        Vec::new()
    };
    bundle.insert("leasedPaths".into(), Value::Array(leased.into_iter().map(Value::String).collect()));
    if node_type == "handoff" {
        let mut producer: Option<String> = None;
        for dep_id in depends_on(node) {
            if let Some(dep) = node_by_id(run, &dep_id) {
                if let Some(task_id) = str_field(dep, "taskId") {
                    if !task_id.is_empty() {
                        producer = Some(task_id.to_owned());
                        break;
                    }
                }
            }
        }
        let producer = producer.unwrap_or_else(|| str_field(run, "parentId").unwrap_or_default().to_owned());
        let pack = if node.get("autoAcceptance") == Some(&Value::Bool(true)) {
            Some(acceptance_pack(run, node_id))
        } else {
            None
        };
        let summary = match &pack {
            Some(value) => str_field(value, "summary").unwrap_or_default().to_owned(),
            None => {
                let raw = match node.get("summary") {
                    Some(Value::String(text)) => text.clone(),
                    _ => match node.get("text") {
                        Some(Value::String(text)) => text.clone(),
                        _ => String::new(),
                    },
                };
                bounded_text(&raw, 8000)
            }
        };
        let files: Vec<String> = match &pack {
            Some(value) => value
                .get("files")
                .and_then(Value::as_array)
                .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect())
                .unwrap_or_default(),
            None => match node.get("paths") {
                Some(Value::Array(items)) => {
                    items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()
                }
                _ => upstream_files(run, node_id),
            },
        };
        bundle.insert(
            "handoff".into(),
            json!({
                "producerTaskId": producer,
                "summary": summary,
                "files": files,
            }),
        );
    }
    Value::Object(bundle)
}

fn read_field<'a>(source: &'a Value, field: &str) -> Option<&'a Value> {
    let mut current = source;
    for segment in field.split('.') {
        if let Some(object) = current.as_object() {
            current = object.get(segment)?;
        } else if let Some(items) = current.as_array() {
            current = items.get(segment.parse::<usize>().ok()?)?;
        } else {
            return None;
        }
    }
    Some(current)
}

fn render_actual(value: Option<&Value>) -> String {
    match value {
        Some(item) => item.to_string(),
        None => "undefined".to_owned(),
    }
}

fn json_equals(left: &Value, right: &Value) -> bool {
    if left.is_number() && right.is_number() {
        left.as_f64() == right.as_f64()
    } else {
        left == right
    }
}

fn projection(
    det_status: &str,
    duration_ms: Value,
    raw_summary: &str,
    result_error: Option<String>,
    extra_evidence: Map<String, Value>,
    node_type: &str,
) -> Value {
    let succeeded = det_status == "succeeded";
    let mut evidence = Map::new();
    evidence.insert("source".into(), Value::String("gateway".into()));
    evidence.insert("type".into(), Value::String(node_type.to_owned()));
    evidence.insert("detStatus".into(), Value::String(det_status.to_owned()));
    evidence.insert("durationMs".into(), duration_ms);
    for (key, value) in extra_evidence {
        evidence.insert(key, value);
    }
    let mut out = Map::new();
    out.insert("status".into(), Value::String(if succeeded { "succeeded" } else { "failed" }.into()));
    out.insert("summary".into(), Value::String(bounded_text(raw_summary, SUMMARY_LIMIT)));
    if !succeeded {
        let message = result_error.unwrap_or_else(|| format!("{node_type} 节点失败"));
        out.insert("error".into(), Value::String(bounded_text(&message, 1000)));
    }
    out.insert("evidence".into(), Value::Object(evidence));
    Value::Object(out)
}

fn project_command(node_type: &str, observation: &Value) -> Value {
    let duration = observation.get("durationMs").cloned().unwrap_or_else(|| json!(0));
    let mut extra = Map::new();
    if let Some(conflict) = observation.get("leaseConflict").filter(|value| value.is_object()) {
        let output = str_field(observation, "outputPath").unwrap_or_default();
        let holder = str_field(conflict, "holderTaskId").unwrap_or_default();
        let kind = str_field(conflict, "kind").unwrap_or_default();
        let expires = str_field(conflict, "expiresAt").unwrap_or_default();
        let message = format!("build output {output} is leased by {holder} ({kind}, until {expires}); command not run");
        extra.insert("exitCode".into(), Value::Null);
        let mut projected_conflict = Map::new();
        for key in ["holderTaskId", "path", "expiresAt"] {
            if let Some(value) = conflict.get(key) {
                projected_conflict.insert(key.into(), value.clone());
            }
        }
        extra.insert("leaseConflict".into(), Value::Object(projected_conflict));
        return projection("blocked", duration, &message, Some(message.clone()), extra, node_type);
    }
    if observation.get("raceTimedOut") == Some(&Value::Bool(true)) {
        let timeout_text = observation.get("timeoutMs").map(json_number_text).unwrap_or_default();
        let command = str_field(observation, "command").unwrap_or_default();
        let args: Vec<String> = observation
            .get("args")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect())
            .unwrap_or_default();
        let message = format!("command timed out after {timeout_text}ms: {command} {}", args.join(" "))
            .trim()
            .to_owned();
        extra.insert("exitCode".into(), Value::Null);
        if let Some(lease) = observation.get("lease").filter(|value| value.is_object()) {
            let mut projected_lease = Map::new();
            for key in ["path", "kind", "expiresAt"] {
                if let Some(value) = lease.get(key) {
                    projected_lease.insert(key.into(), value.clone());
                }
            }
            extra.insert("lease".into(), Value::Object(projected_lease));
        }
        return projection("timed_out", duration, &message, Some(message.clone()), extra, node_type);
    }
    let timed_out = observation.get("timedOut") == Some(&Value::Bool(true));
    let exit_code = observation.get("exitCode").and_then(Value::as_f64);
    let code = workflow_dag_plan::command_outcome(timed_out, exit_code.unwrap_or(f64::NAN));
    let det_status = ["succeeded", "failed", "timed_out"][code as usize];
    if let Some(value) = observation.get("exitCode") {
        extra.insert("exitCode".into(), value.clone());
    }
    if let Some(lease) = observation.get("lease").filter(|value| value.is_object()) {
        let mut projected_lease = Map::new();
        for key in ["path", "kind", "expiresAt"] {
            if let Some(value) = lease.get(key) {
                projected_lease.insert(key.into(), value.clone());
            }
        }
        extra.insert("lease".into(), Value::Object(projected_lease));
    }
    for output_key in ["stdoutTail", "stderrTail"] {
        if let Some(text) = str_field(observation, output_key) {
            if !text.is_empty() {
                extra.insert(output_key.into(), Value::String(bounded_text(text, 1000)));
            }
        }
    }
    // Only the host-side race timeout carries a formatted error; an executor
    // signalling timedOut falls through to the generic failure text.
    let result_error: Option<String> = None;
    let summary = result_error.clone().unwrap_or_default();
    projection(det_status, duration, &summary, result_error, extra, node_type)
}

fn project_diff(node_type: &str, observation: &Value) -> Value {
    let duration = observation.get("durationMs").cloned().unwrap_or_else(|| json!(0));
    let mut extra = Map::new();
    if let Some(message) = str_field(observation, "inspectionError") {
        let result_error = format!("diff inspection failed: {message}");
        return projection("failed", duration, &result_error, Some(result_error.clone()), extra, node_type);
    }
    let files = observation.get("changedFiles").and_then(Value::as_array).cloned().unwrap_or_default();
    let insertions = files.iter().map(|file| sum_number(file.get("insertions"))).sum::<f64>();
    let deletions = files.iter().map(|file| sum_number(file.get("deletions"))).sum::<f64>();
    let binary_files = files.iter().filter(|file| file.get("binary") == Some(&Value::Bool(true))).count() as i64;
    let mut diff_stat = Map::new();
    diff_stat.insert("filesChanged".into(), json!(files.len()));
    diff_stat.insert("insertions".into(), count_number(insertions));
    diff_stat.insert("deletions".into(), count_number(deletions));
    diff_stat.insert("binaryFiles".into(), json!(binary_files));
    extra.insert("diffStat".into(), Value::Object(diff_stat));
    let projected_files: Vec<Value> = files
        .iter()
        .take(100)
        .map(|file| {
            let mut projected = Map::new();
            projected.insert("path".into(), file.get("path").cloned().unwrap_or(Value::Null));
            projected.insert("insertions".into(), file.get("insertions").cloned().unwrap_or_else(|| json!(0)));
            projected.insert("deletions".into(), file.get("deletions").cloned().unwrap_or_else(|| json!(0)));
            projected.insert("binary".into(), file.get("binary").cloned().unwrap_or(Value::Bool(false)));
            if let Some(classification) = file.get("classification") {
                if !classification.is_null() {
                    projected.insert("classification".into(), classification.clone());
                }
            }
            Value::Object(projected)
        })
        .collect();
    extra.insert("changedFiles".into(), Value::Array(projected_files));
    let outside = observation.get("outsideLease").and_then(Value::as_i64).unwrap_or(0) as i32;
    let shared = observation.get("sharedDirty").and_then(Value::as_i64).unwrap_or(0) as i32;
    let passed = workflow_dag_plan::diff_passes(0, 0, outside, shared) == 1;
    let det_status = if passed { "succeeded" } else { "failed" };
    let result_error = if passed {
        None
    } else {
        Some(format!(
            "{} changed file(s) are not verified-owned (outside_lease={outside}, shared_dirty={shared})",
            outside + shared
        ))
    };
    let summary = format!(
        "diff: {} files (+{}/{})",
        files.len(),
        number_sum_text(insertions),
        number_sum_text(deletions)
    );
    projection(det_status, duration, &summary, result_error, extra, node_type)
}

fn project_barrier(run: &Value, node: &Value, node_type: &str) -> Value {
    let node_id = str_field(node, "id").unwrap_or_default();
    let mode = match str_field(node, "mode") {
        Some("all_settled") => "all_settled",
        Some("any_success") => "any_success",
        _ => "all_success",
    };
    let mode_code = match mode { "all_settled" => 1, "any_success" => 2, _ => 0 };
    let ids = depends_on(node);
    let upstream = upstream_results(run, node_id);
    let by_id: HashMap<String, Value> = upstream
        .iter()
        .filter_map(|item| item.get("nodeId").and_then(Value::as_str).map(|id| (id.to_owned(), item.clone())))
        .collect();
    let missing: Vec<String> = ids.iter().filter(|id| !by_id.contains_key(id.as_str())).cloned().collect();
    let present: Vec<&Value> = ids.iter().filter_map(|id| by_id.get(id)).collect();
    let successes = present.iter().filter(|item| item.get("success") == Some(&Value::Bool(true))).count() as i32;
    let unsettled: Vec<&Value> = present
        .iter()
        .filter(|item| !matches!(str_field(item, "status"), Some("succeeded" | "failed" | "timed_out")))
        .copied()
        .collect();
    let outcome = workflow_dag_plan::barrier_outcome(mode_code, ids.len() as i32, missing.len() as i32, successes, unsettled.len() as i32);
    let mut extra = Map::new();
    extra.insert("barrierMode".into(), Value::String(mode.to_owned()));
    extra.insert("upstreamNodeIds".into(), Value::Array(ids.iter().cloned().map(Value::String).collect()));
    if outcome == 1 {
        let reason = "barrier has no upstream results to evaluate";
        return projection("blocked", json!(0), reason, Some(reason.to_owned()), extra, node_type);
    }
    if !missing.is_empty() {
        extra.insert("missingUpstreamIds".into(), Value::Array(missing.iter().cloned().map(Value::String).collect()));
    }
    let det_status = match outcome { 0 => "succeeded", 2 | 5 => "blocked", _ => "failed" };
    let reason = match outcome {
        2 => {
            if mode == "any_success" {
                format!("no upstream success yet and {} upstream result(s) missing: {}", missing.len(), missing.join(","))
            } else {
                format!("{} upstream result(s) missing: {}", missing.len(), missing.join(","))
            }
        }
        3 => "no upstream succeeded".to_owned(),
        4 => {
            let failed_ids: Vec<String> = present
                .iter()
                .filter(|item| item.get("success") != Some(&Value::Bool(true)))
                .filter_map(|item| item.get("nodeId").and_then(Value::as_str).map(str::to_owned))
                .collect();
            format!("upstream failed: {}", failed_ids.join(","))
        }
        5 => {
            let parts: Vec<String> = unsettled
                .iter()
                .map(|item| format!("{}:{}", str_field(item, "nodeId").unwrap_or_default(), str_field(item, "status").unwrap_or_default()))
                .collect();
            format!("upstream not settled: {}", parts.join(","))
        }
        _ => {
            if mode == "any_success" {
                format!("at least one upstream succeeded ({successes}/{})", ids.len())
            } else if mode == "all_success" {
                format!("all {} upstream node(s) succeeded", ids.len())
            } else {
                format!("all {} upstream node(s) settled", ids.len())
            }
        }
    };
    projection(det_status, json!(0), &reason, Some(reason.clone()), extra, node_type)
}

fn project_condition(run: &Value, node: &Value, node_type: &str) -> Value {
    let node_id = str_field(node, "id").unwrap_or_default();
    let deps = depends_on(node);
    let upstream_id = deps.first().cloned();
    let upstream = upstream_id.as_deref().and_then(|id| upstream_results(run, node_id).into_iter().find(|item| item.get("nodeId").and_then(Value::as_str) == Some(id)));
    let mut extra = Map::new();
    let Some(upstream_value) = upstream else {
        let field = "";
        let rendered = render_actual(None);
        let result_error = match &upstream_id {
            Some(id) => format!("condition upstream result missing: {id}"),
            None => "condition node needs upstreamId or exactly one upstream result".to_owned(),
        };
        let summary = format!("condition {field}={rendered} matched=false");
        extra.insert("conditionMatched".into(), Value::Bool(false));
        extra.insert("conditionActual".into(), Value::String("null".into()));
        return projection("blocked", json!(0), &summary, Some(result_error), extra, node_type);
    };
    let condition = node.get("condition").cloned().unwrap_or(Value::Null);
    let field = str_field(&condition, "field").unwrap_or_default().to_owned();
    let actual = read_field(&upstream_value, &field);
    let matched = if let Some(expected) = condition.get("gt") {
        match (actual.and_then(Value::as_f64), expected.as_f64()) {
            (Some(value), Some(limit)) => value > limit,
            _ => false,
        }
    } else if let Some(expected) = condition.get("equals") {
        actual.is_some_and(|value| json_equals(value, expected))
    } else {
        false
    };
    let rendered = render_actual(actual);
    let summary = format!("condition {field}={rendered} matched={matched}");
    let result_error = if matched {
        None
    } else {
        Some(format!("condition {field}={rendered} did not match {}", upstream_id.as_deref().unwrap_or_default()))
    };
    extra.insert("conditionMatched".into(), Value::Bool(matched));
    extra.insert("conditionField".into(), Value::String(field));
    let actual_evidence = match actual {
        Some(value) if value.is_string() || value.is_number() || value.is_boolean() => value.clone(),
        Some(value) => Value::String(bounded_text(&value.to_string(), 500)),
        None => Value::String("null".into()),
    };
    extra.insert("conditionActual".into(), actual_evidence);
    projection(if matched { "succeeded" } else { "failed" }, json!(0), &summary, result_error, extra, node_type)
}

fn project_handoff(run: &Value, node: &Value, node_type: &str, observation: &Value) -> Value {
    let mut extra = Map::new();
    if let Some(message) = str_field(observation, "error") {
        let summary = str_field(node, "summary").unwrap_or_default().to_owned();
        return projection("failed", json!(0), &summary, Some(message.to_owned()), extra, node_type);
    }
    let Some(artifact) = observation.get("artifact").filter(|value| value.is_object()) else {
        let summary = str_field(node, "summary").unwrap_or_default().to_owned();
        return projection("failed", json!(0), &summary, Some(format!("{node_type} 节点失败")), extra, node_type);
    };
    let mut projected_artifact = Map::new();
    for key in ["scopeKey", "artifactId"] {
        if let Some(value) = artifact.get(key) {
            projected_artifact.insert(key.into(), value.clone());
        }
    }
    if let Some(value) = artifact.get("revision") {
        projected_artifact.insert("revision".into(), value.clone());
    }
    if let Some(value) = artifact.get("producerTaskId") {
        projected_artifact.insert("producerTaskId".into(), value.clone());
    }
    projected_artifact.insert(
        "summary".into(),
        Value::String(bounded_text(str_field(artifact, "summary").unwrap_or_default(), SUMMARY_LIMIT)),
    );
    if let Some(value) = artifact.get("files") {
        projected_artifact.insert("files".into(), value.clone());
    }
    extra.insert("artifact".into(), Value::Object(projected_artifact));
    if node.get("autoAcceptance") == Some(&Value::Bool(true)) {
        let node_id = str_field(node, "id").unwrap_or_default();
        let pack = acceptance_pack(run, node_id);
        if let Some(data) = pack.get("data").cloned() {
            extra.insert("acceptance".into(), data);
        }
    }
    let summary = str_field(artifact, "summary").unwrap_or_default().to_owned();
    projection("succeeded", json!(0), &summary, None, extra, node_type)
}

/// Decide the studio outcome and evidence projection for one raw host
/// observation. Pure: callers persist the returned projection atomically.
pub fn deterministic_projection(run: &Value, node_id: &str, observation: &Value) -> Option<Value> {
    let node = node_by_id(run, node_id)?;
    let node_type = str_field(node, "type")?.to_owned();
    match observation.get("kind").and_then(Value::as_str).unwrap_or("error") {
        "command" => Some(project_command(&node_type, observation)),
        "diff" => Some(project_diff(&node_type, observation)),
        "barrier" => Some(project_barrier(run, node, &node_type)),
        "condition" => Some(project_condition(run, node, &node_type)),
        "handoff" => Some(project_handoff(run, node, &node_type, observation)),
        _ => {
            let message = str_field(observation, "message").unwrap_or_default().to_owned();
            Some(projection("failed", json!(0), &message, Some(message.clone()), Map::new(), &node_type))
        }
    }
}
