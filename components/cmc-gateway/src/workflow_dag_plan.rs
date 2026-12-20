//! Studio sends only graph edges and lifecycle state. The gateway still owns
//! cancellation, persistence, command execution and agent dispatch.
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};

#[path = "policy/dag.rs"]
mod policy;

pub const ACCEPTANCE_SUMMARY: &str =
    "自动验收包：汇总 diff 与 npm build/test 的退出码、耗时和变更文件（见证据）";
const ACCEPTANCE_MAX_NODES: usize = 64;
const COMMAND_TIMEOUT_MS: u64 = 600_000;
const BUILD_LEASE_TTL_MS: u64 = COMMAND_TIMEOUT_MS + 60_000;
const COMMAND_TYPES: [&str; 3] = ["build", "test", "verify"];

fn command_text<'a>(value: Option<&'a Value>) -> Option<&'a str> {
    value.and_then(Value::as_str).filter(|text| !text.is_empty())
}

fn command_script_present(scripts: Option<&Value>, kind: &str) -> bool {
    scripts
        .and_then(Value::as_object)
        .and_then(|map| map.get(kind))
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty())
}

fn command_preset_obj(
    node_id: &str,
    kind: &str,
    node_exe: &str,
    npm_cli: &str,
) -> Map<String, Value> {
    let mut object = Map::new();
    object.insert("id".into(), Value::String(node_id.to_owned()));
    object.insert("type".into(), Value::String(kind.to_owned()));
    object.insert("command".into(), Value::String(node_exe.to_owned()));
    object.insert("args".into(), json!([npm_cli, "run", kind]));
    object.insert("timeoutMs".into(), json!(COMMAND_TIMEOUT_MS));
    object
}

/// Decide available command preset types and, when requested, construct the
/// fixed npm preset. Inputs are host observations only (resolved access
/// result, canonical project path, trusted runtime and package scripts);
/// client-supplied commands, args, cwd and env are never read here.
pub fn command_plan(input: &Value) -> Value {
    if !input.is_object() {
        return json!({
            "types": [],
            "preset": Value::Null,
            "error": "命令预设不可用：无效规划输入",
        });
    }
    let runtime = input.get("runtime").and_then(Value::as_object);
    let node_exe = runtime.and_then(|obj| command_text(obj.get("nodeExe")));
    let npm_cli = runtime.and_then(|obj| command_text(obj.get("npmCli")));
    let access = input.get("access").and_then(Value::as_object);
    let project_path = command_text(input.get("projectPath"));
    let access_path = access.and_then(|obj| command_text(obj.get("projectPath")));
    let setup_failure = if input.get("accessResolver").and_then(Value::as_bool) != Some(true) {
        Some("命令预设不可用：未配置命令权限复核")
    } else if access
        .and_then(|obj| obj.get("allowed"))
        .and_then(Value::as_bool)
        != Some(true)
    {
        Some("命令预设不可用：父会话未保存完全访问权限或策略受限")
    } else if project_path.is_none() || access_path.is_none() || project_path != access_path {
        Some("命令预设不可用：项目路径复核不一致")
    } else if node_exe.is_none() || npm_cli.is_none() {
        Some("命令预设不可用：未找到受信任的 node/npm CLI")
    } else {
        None
    };
    let types: Vec<String> = if setup_failure.is_some() {
        Vec::new()
    } else {
        COMMAND_TYPES
            .iter()
            .filter(|kind| command_script_present(input.get("scripts"), kind))
            .map(|kind| (*kind).to_owned())
            .collect()
    };
    let mut error = Value::Null;
    let mut preset = Value::Null;
    if let Some(kind) = input.get("requestedType").and_then(Value::as_str) {
        if !COMMAND_TYPES.contains(&kind) {
            error = Value::String(format!("命令预设不可用：不支持的节点类型 {kind}"));
        } else if let Some(reason) = setup_failure {
            error = Value::String(reason.to_owned());
        } else if !command_script_present(input.get("scripts"), kind) {
            error = Value::String(format!(
                "项目 package.json 缺少同名 script：npm run {kind}"
            ));
        } else {
            match (
                command_text(input.get("nodeId")),
                node_exe,
                npm_cli,
            ) {
                (Some(node_id), Some(node_exe), Some(npm_cli)) => {
                    if kind == "build" {
                        match (
                            command_text(input.get("runId")),
                            command_text(input.get("leaseScopeKey")),
                        ) {
                            (Some(run_id), Some(scope_key)) => {
                                let mut object =
                                    command_preset_obj(node_id, kind, node_exe, npm_cli);
                                object.insert(
                                    "leaseScopeKey".into(),
                                    Value::String(scope_key.to_owned()),
                                );
                                object.insert(
                                    "holderTaskId".into(),
                                    Value::String(format!("{run_id}:{node_id}")),
                                );
                                object.insert("leaseTtlMs".into(), json!(BUILD_LEASE_TTL_MS));
                                preset = Value::Object(object);
                            }
                            _ => {
                                error = Value::String(
                                    "命令预设不可用：缺少构建租约上下文".into(),
                                );
                            }
                        }
                    } else {
                        preset = Value::Object(command_preset_obj(
                            node_id, kind, node_exe, npm_cli,
                        ));
                    }
                }
                _ => {
                    error = Value::String("命令预设不可用：缺少节点标识".into());
                }
            }
        }
    }
    json!({
        "types": types,
        "preset": preset,
        "error": error,
    })
}

/// `policy::dag_barrier`: 0 ready, 1 empty, 2 missing, 3 settled-no-success,
/// 4 failed-upstream, 5 not-settled.
pub fn barrier_outcome(mode: i32, total: i32, missing: i32, successes: i32, unsettled: i32) -> i32 {
    policy::dag_barrier(mode, total, missing, successes, unsettled)
}

/// `policy::dag_command`: 0 succeeded, 1 failed, 2 timed out. Pass `f64::NAN`
/// when the host observation carries no exit code.
pub fn command_outcome(timed_out: bool, exit_code: f64) -> i32 {
    policy::dag_command(i32::from(timed_out), exit_code)
}

/// `policy::dag_diff_passes`: 1 when the ownership counts satisfy the flags.
pub fn diff_passes(verify: i32, fail_outside: i32, outside: i32, shared: i32) -> i32 {
    policy::dag_diff_passes(verify, fail_outside, outside, shared)
}

fn graph_node_id(node: &Value) -> Option<&str> {
    let object = node.as_object()?;
    let candidate = ["id", "nodeId", "taskId", "label"]
        .iter()
        .find_map(|key| object.get(*key).filter(|value| !value.is_null()))?;
    let text = candidate.as_str()?;
    if text.trim().is_empty() {
        None
    } else {
        Some(text)
    }
}

fn graph_depends_on(node: &Value, node_id: &str, errors: &mut Vec<Value>) -> Vec<String> {
    let Some(value) = node.get("dependsOn") else {
        return Vec::new();
    };
    let valid = match value {
        Value::Array(items) => items
            .iter()
            .all(|item| item.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false)),
        _ => false,
    };
    if !valid {
        errors.push(json!({
            "kind": "invalid_depends_on",
            "nodeId": node_id,
            "message": format!("{node_id}: dependsOn must be an array of non-empty strings"),
        }));
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if let Value::Array(items) = value {
        for item in items {
            if let Some(text) = item.as_str() {
                if seen.insert(text.to_owned()) {
                    out.push(text.to_owned());
                }
            }
        }
    }
    out
}

fn visit_graph_cycle(
    index: usize,
    normalized: &[(String, Vec<String>)],
    id_to_index: &HashMap<String, usize>,
    colors: &mut [u8],
    stack: &mut Vec<usize>,
    cycles: &mut Vec<Vec<String>>,
    seen_cycles: &mut HashSet<String>,
) {
    colors[index] = 1;
    stack.push(index);
    let deps = &normalized[index].1;
    for dep in deps {
        let Some(&dep_index) = id_to_index.get(dep.as_str()) else {
            continue;
        };
        let dep_color = colors[dep_index];
        if dep_color == 1 {
            let start = stack
                .iter()
                .position(|&item| item == dep_index)
                .unwrap_or(0);
            let mut cycle: Vec<String> = stack[start..]
                .iter()
                .map(|&item| normalized[item].0.clone())
                .collect();
            cycle.push(normalized[dep_index].0.clone());
            let key = cycle.join("\u{0}");
            if seen_cycles.insert(key) {
                cycles.push(cycle);
            }
        } else if dep_color == 0 {
            visit_graph_cycle(
                dep_index,
                normalized,
                id_to_index,
                colors,
                stack,
                cycles,
                seen_cycles,
            );
        }
    }
    stack.pop();
    colors[index] = 2;
}

fn graph_validation(nodes: &[Value]) -> Value {
    let mut errors: Vec<Value> = Vec::new();
    let mut normalized: Vec<(String, Vec<String>)> = Vec::new();
    let mut id_to_index: HashMap<String, usize> = HashMap::new();
    for raw in nodes {
        let Some(node_id) = graph_node_id(raw) else {
            errors.push(json!({
                "kind": "missing_node_id",
                "message": "node requires nodeId, taskId or label",
            }));
            continue;
        };
        if id_to_index.contains_key(node_id) {
            errors.push(json!({
                "kind": "duplicate_node",
                "nodeId": node_id,
                "message": format!("{node_id}: duplicate node id"),
            }));
            continue;
        }
        let depends_on = graph_depends_on(raw, node_id, &mut errors);
        id_to_index.insert(node_id.to_owned(), normalized.len());
        normalized.push((node_id.to_owned(), depends_on));
    }

    for (node_id, depends_on) in &normalized {
        for dep in depends_on {
            if dep == node_id {
                errors.push(json!({
                    "kind": "self_dependency",
                    "nodeId": node_id,
                    "dependency": dep,
                    "cycle": [node_id, node_id],
                    "message": format!(
                        "{node_id}: node depends on itself ({node_id} -> {dep})"
                    ),
                }));
            } else if !id_to_index.contains_key(dep) {
                errors.push(json!({
                    "kind": "unknown_dependency",
                    "nodeId": node_id,
                    "dependency": dep,
                    "message": format!("{node_id}: unknown dependency '{dep}'"),
                }));
            }
        }
    }

    let mut colors = vec![0u8; normalized.len()];
    let mut stack = Vec::new();
    let mut cycles: Vec<Vec<String>> = Vec::new();
    let mut seen_cycles = HashSet::new();
    for index in 0..normalized.len() {
        if colors[index] == 0 {
            visit_graph_cycle(
                index,
                &normalized,
                &id_to_index,
                &mut colors,
                &mut stack,
                &mut cycles,
                &mut seen_cycles,
            );
        }
    }
    for cycle in &cycles {
        let is_self = cycle.len() == 2 && cycle[0] == cycle[1];
        if !is_self {
            errors.push(json!({
                "kind": "cycle",
                "nodeId": cycle[0],
                "cycle": cycle,
                "message": format!("dependency cycle: {}", cycle.join(" -> ")),
            }));
        }
    }
    let cycles_value: Vec<Value> = cycles.iter().map(|cycle| json!(cycle)).collect();
    json!({
        "valid": errors.is_empty(),
        "errors": errors,
        "cycles": cycles_value,
    })
}

pub fn validate_graph(nodes: &Value) -> Value {
    match nodes.as_array() {
        Some(items) => graph_validation(items),
        None => json!({
            "valid": false,
            "errors": [{
                "kind": "missing_node_id",
                "message": "nodes must be an array",
            }],
            "cycles": [],
        }),
    }
}

fn existing_node_id(nodes: &[Value], node_type: &str) -> Option<String> {
    nodes
        .iter()
        .find(|node| node.get("type").and_then(Value::as_str) == Some(node_type))
        .and_then(|node| node.get("id").and_then(Value::as_str))
        .map(str::to_owned)
}

fn with_leaves(chain_deps: &[String], leaf_ids: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in chain_deps.iter().chain(leaf_ids.iter()) {
        if seen.insert(id.clone()) {
            out.push(id.clone());
        }
    }
    out
}

fn prepend_unique(first: String, rest: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if seen.insert(first.clone()) {
        out.push(first);
    }
    for id in rest {
        if seen.insert(id.clone()) {
            out.push(id.clone());
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn append_acceptance_node(
    result: &mut Vec<Value>,
    used_ids: &mut HashSet<String>,
    node_type: &str,
    base_id: &str,
    label: &str,
    depends_on: &[String],
    summary: Option<&str>,
) -> Option<String> {
    if result.len() >= ACCEPTANCE_MAX_NODES {
        return None;
    }
    let mut candidate = base_id.to_owned();
    let mut seq = 2;
    while used_ids.contains(&candidate) {
        candidate = format!("{base_id}-{seq}");
        seq += 1;
    }
    used_ids.insert(candidate.clone());
    let mut object = Map::new();
    object.insert("id".into(), Value::String(candidate.clone()));
    object.insert("type".into(), Value::String(node_type.to_owned()));
    object.insert(
        "dependsOn".into(),
        Value::Array(depends_on.iter().cloned().map(Value::String).collect()),
    );
    object.insert("label".into(), Value::String(label.to_owned()));
    object.insert("contextMode".into(), Value::String("none".to_owned()));
    object.insert("autoAcceptance".into(), Value::Bool(true));
    if let Some(summary) = summary {
        object.insert("summary".into(), Value::String(summary.to_owned()));
    }
    result.push(Value::Object(object));
    Some(candidate)
}

pub fn acceptance_chain(nodes: &Value, available_command_types: &Value) -> Value {
    let Some(input_nodes) = nodes.as_array() else {
        return json!({"nodes": []});
    };
    let agents = input_nodes
        .iter()
        .filter(|node| node.get("type").and_then(Value::as_str) == Some("agent"))
        .count();
    if agents < 2 {
        return json!({"nodes": input_nodes.to_vec()});
    }
    let mut depended: HashSet<String> = HashSet::new();
    for node in input_nodes {
        if let Some(deps) = node.get("dependsOn").and_then(Value::as_array) {
            for dep in deps {
                if let Some(dep) = dep.as_str() {
                    depended.insert(dep.to_owned());
                }
            }
        }
    }
    let leaves: Vec<&Value> = input_nodes
        .iter()
        .filter(|node| {
            node.get("id")
                .and_then(Value::as_str)
                .map(|id| !depended.contains(id))
                .unwrap_or(true)
        })
        .collect();
    if leaves.is_empty() {
        return json!({"nodes": input_nodes.to_vec()});
    }
    let leaf_ids: Vec<String> = leaves
        .iter()
        .filter_map(|node| node.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    let mut result: Vec<Value> = input_nodes.to_vec();
    let mut used_ids: HashSet<String> = input_nodes
        .iter()
        .filter_map(|node| node.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    let available: HashSet<String> = available_command_types
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let mut prev: Vec<String> = leaf_ids.clone();
    if let Some(existing) = existing_node_id(input_nodes, "diff") {
        prev = vec![existing];
    } else {
        let deps = with_leaves(&prev, &leaf_ids);
        if let Some(id) = append_acceptance_node(
            &mut result,
            &mut used_ids,
            "diff",
            "acceptance-diff",
            "验收差异",
            &deps,
            None,
        ) {
            prev = vec![id];
        }
    }
    if let Some(existing) = existing_node_id(input_nodes, "build") {
        prev = prepend_unique(existing, &prev);
    } else if available.contains("build") {
        let deps = with_leaves(&prev, &leaf_ids);
        if let Some(id) = append_acceptance_node(
            &mut result,
            &mut used_ids,
            "build",
            "acceptance-build",
            "验收构建",
            &deps,
            None,
        ) {
            prev = vec![id];
        }
    }
    if let Some(existing) = existing_node_id(input_nodes, "test") {
        prev = prepend_unique(existing, &prev);
    } else if available.contains("test") {
        let deps = with_leaves(&prev, &leaf_ids);
        if let Some(id) = append_acceptance_node(
            &mut result,
            &mut used_ids,
            "test",
            "acceptance-test",
            "验收测试",
            &deps,
            None,
        ) {
            prev = vec![id];
        }
    }
    if existing_node_id(input_nodes, "handoff").is_none() && !prev.is_empty() {
        let deps = with_leaves(&prev, &leaf_ids);
        append_acceptance_node(
            &mut result,
            &mut used_ids,
            "handoff",
            "acceptance-handoff",
            "验收交接",
            &deps,
            Some(ACCEPTANCE_SUMMARY),
        );
    }
    if result.len() == input_nodes.len() {
        return json!({"nodes": input_nodes.to_vec()});
    }
    let candidate = Value::Array(result);
    let valid = graph_validation(candidate.as_array().map(Vec::as_slice).unwrap_or(&[]))
        .get("valid")
        == Some(&Value::Bool(true));
    if valid {
        json!({"nodes": candidate})
    } else {
        json!({"nodes": input_nodes.to_vec()})
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Node<'a> {
    id: &'a str,
    status: &'a str,
    #[serde(borrow)]
    depends_on: Vec<&'a str>,
    mode: &'a str,
    agent: bool,
}

pub fn plan(input: &Value) -> Result<Value, String> {
    if let Some(command_plan_input) = input.get("commandPlan") {
        return Ok(command_plan(command_plan_input));
    }
    let nodes = Vec::<Node>::deserialize(&input["nodes"]).map_err(|e| e.to_string())?;
    let ids: HashMap<_, _> = nodes.iter().enumerate().map(|(i, n)| (n.id, i)).collect();
    if ids.len() != nodes.len() {
        return Err("duplicate DAG node".into());
    }
    let mut successors = vec![Vec::new(); nodes.len()];
    let mut counts = Vec::with_capacity(nodes.len());
    let mut queue = VecDeque::new();
    for (i, node) in nodes.iter().enumerate() {
        counts.push(node.depends_on.len());
        if node.depends_on.is_empty() {
            queue.push_back(i);
        }
        for dep in &node.depends_on {
            successors[*ids.get(dep).ok_or("missing dependency")?].push(i);
        }
    }

    let mut states = vec![-1; nodes.len()];
    let mut reasons = vec![None; nodes.len()];
    while let Some(i) = queue.pop_front() {
        let node = &nodes[i];
        let mode = match node.mode {
            "all_success" => 0,
            "all_settled" => 1,
            "any_success" => 2,
            _ => return Err("unsupported Studio mode".into()),
        };
        // Match Studio.dagStates: recompute propagated blocks from the graph.
        let own = match node.status {
            "running" => 1,
            "succeeded" | "failed" | "cancelled" => 2,
            "queued" | "blocked" | "skipped" => 0,
            _ => return Err("invalid Studio status".into()),
        };
        let mut completed = 0;
        let (mut failed, mut blocked, mut pending) = (Vec::new(), Vec::new(), Vec::new());
        for &dep in &node.depends_on {
            let j = ids[dep];
            match (states[j], nodes[j].status) {
                (3 | 4, _) => blocked.push(dep),
                (_, "succeeded") => completed += 1,
                (_, "failed" | "cancelled") => failed.push(dep),
                _ => pending.push(dep),
            }
        }
        let status = policy::dag_readiness(
            own, mode, completed, failed.len() as i32, blocked.len() as i32,
            pending.len() as i32, 0, 0, 0,
        );
        states[i] = status;
        if node.status == "queued" {
            reasons[i] = match (mode, status) {
                (_, 0) => None,
                (2, 3) => Some(format!("All predecessors settled without success (mode=any_success): {}", failed.join(", "))),
                (2, 4) => Some(format!("All predecessors are unreachable (mode=any_success): {}", node.depends_on.join(", "))),
                (2, _) => Some(format!("Waiting for any predecessor to succeed: {}", node.depends_on.join(", "))),
                (_, 3) => Some(format!("Predecessor(s) {} finished without success (mode={})", failed.join(", "), node.mode)),
                (_, 4) => Some(format!("Predecessor(s) {} can never succeed (mode={})", blocked.join(", "), node.mode)),
                (1, _) => Some(format!("Waiting for predecessor(s) to settle: {}", pending.join(", "))),
                _ => Some(format!("Waiting for predecessor(s): {}", pending.join(", "))),
            };
        }
        for &j in &successors[i] {
            counts[j] -= 1;
            if counts[j] == 0 {
                queue.push_back(j);
            }
        }
    }
    if states.contains(&-1) {
        return Err("cyclic DAG".into());
    }

    // Dispatch follows declaration order, even when inputs are not topologically sorted.
    let mut deterministic = None;
    let mut agents = Vec::new();
    let mut updates = Vec::new();
    let (mut queued, mut running) = (0, 0);
    for (i, node) in nodes.iter().enumerate() {
        if node.status == "running" {
            running += 1;
        }
        if node.status != "queued" {
            continue;
        }
        let status = match states[i] {
            0 => {
                if node.agent {
                    agents.push(i);
                } else if deterministic.is_none() {
                    deterministic = Some(i);
                }
                continue;
            }
            3 => "blocked",
            4 => "skipped",
            _ => {
                queued += 1;
                "queued"
            }
        };
        updates.push(json!({"i":i,"status":status,"reason":reasons[i]}));
    }
    let next = policy::dag_next(i32::from(deterministic.is_some()), agents.len() as i32, queued, running);
    Ok(json!({"next":next,"deterministic":deterministic,"agents":agents,"updates":updates}))
}
