//! Atomic queue-state writes for the promotion drain: admission fencing
//! (timeout withdraw / undo restore), queued-reason updates, and the
//! dependency-failure cascade cancel, and restart recovery. The host keeps
//! process-local leases and notifications. Recovery runs inside one
//! IMMEDIATE transaction, with the same CAS predicates the JS writes used.
//! Tokens are minted by the host and passed in, like the other terminal
//! writers; this module never invents ids.

use rusqlite::{params, Connection, Error, Result, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

fn required<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or(Error::InvalidQuery)
}

fn optional<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input.get(key).and_then(Value::as_str)
}

#[path = "huddle_conversation_view.rs"]
#[allow(dead_code)]
mod text_view;

// Hold the same snapshot for legacy adoption, stops, and the ordered lease
// holders. A later admission still checks pending_stops in its own transaction.
fn recover_queue(db: &Connection, input: &Value) -> Result<Value> {
    if input["notifyParent"] == true {
        db.execute(
            "UPDATE rounds SET notifyParent=1 WHERE notifyParent=0 AND rowid IN
             (SELECT MAX(r.rowid) FROM directory_claims c JOIN rounds r ON r.taskId=c.taskId
              GROUP BY r.taskId)",
            [],
        )?;
    }
    let queued = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM rounds WHERE queueState='queued')",
        [],
        |r| r.get::<_, bool>(0),
    )?;
    let mut stops = db.prepare("SELECT roundId,taskId FROM pending_stops ORDER BY rowid")?;
    let pending = stops.query_map([], |r| Ok(json!({
        "roundId": r.get::<_, String>(0)?,
        "taskId": r.get::<_, String>(1)?,
    })))?.collect::<Result<Vec<_>>>()?;
    let mut leases = Vec::new();
    if input["writeLeases"] == true {
        let mut stmt = db.prepare(
            "SELECT t.id,t.projectPath,t.writablePaths,t.name FROM rounds r JOIN tasks t ON t.id=r.taskId
              WHERE r.batchId IS NOT NULL AND r.queueState IS NULL AND r.completion IS NULL
                AND coalesce(r.localState,'') NOT IN ('failed','interrupted','cancelled','completed')
                AND coalesce(t.hidden,0)=0 AND t.accessMode<>'read'
                AND t.writablePaths IS NOT NULL AND t.writablePaths NOT IN ('','[]')
              ORDER BY r.rowid",
        )?;
        let mut first = db.prepare(
            "SELECT CASE WHEN json_valid(dispatchCommand) THEN json_extract(dispatchCommand,'$.text')
                    ELSE dispatchCommand END FROM rounds WHERE taskId=? ORDER BY rowid LIMIT 1",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let name: Option<String> = row.get(3)?;
            let label = match text_view::clean_task_display_name(name.as_deref()) {
                Some(label) => label,
                None => {
                    let text = first.query_row([&id], |r| r.get::<_, Option<String>>(0))?;
                    text_view::derive_task_name(text.as_deref().unwrap_or_default(), 80)
                }
            };
            leases.push(json!({
                "id": id,
                "projectPath": row.get::<_, String>(1)?,
                "writablePaths": row.get::<_, String>(2)?,
                "name": label,
            }));
        }
    }
    Ok(json!({"status":"ok","queued":queued,"pending":pending,"leases":leases}))
}

fn write_inner(db: &Connection, input: &Value) -> Result<Value> {
    match input["action"].as_str() {
        Some("queueWriteRecover") => recover_queue(db, input),
        Some("queueWriteFence") => {
            let round_id = required(input, "roundId")?;
            let new_token = required(input, "newToken")?;
            let expected = optional(input, "expectedToken");
            let fenced = db.execute(
                "UPDATE rounds SET promotionToken=? WHERE id=? AND queueState='queued' AND promotionToken IS ?",
                params![new_token, round_id, expected],
            )?;
            let mut restored = 0;
            if input["undo"] == true {
                let token = required(input, "token")?;
                let restore_token = required(input, "restoreToken")?;
                restored = db.execute(
                    "UPDATE rounds SET queueState='queued',queueReason=?,queuePosition=?,queuedAt=?,admittedAt=NULL,promotionToken=? \
                     WHERE id=? AND promotionToken=? AND queueState IS NULL AND localState IS NULL AND completion IS NULL",
                    params![
                        optional(input, "queueReason"),
                        input.get("queuePosition").and_then(Value::as_i64),
                        optional(input, "queuedAt"),
                        restore_token,
                        round_id,
                        token,
                    ],
                )?;
                if restored > 0 {
                    db.execute(
                        "DELETE FROM directory_claims WHERE taskId=?",
                        params![required(input, "taskId")?],
                    )?;
                }
            }
            Ok(json!({"status": "ok", "fenced": fenced, "restored": restored}))
        }
        Some("queueWriteReason") => {
            let round_id = required(input, "roundId")?;
            let reason = input["reason"].as_str().ok_or(Error::InvalidQuery)?;
            let changes = db.execute(
                "UPDATE rounds SET queueReason=? WHERE id=? AND queueState='queued'",
                params![reason, round_id],
            )?;
            Ok(json!({"status": "ok", "changes": changes}))
        }
        Some("queueWriteCancelDependent") => {
            let round_id = required(input, "roundId")?;
            let queue_reason = input["queueReason"].as_str().ok_or(Error::InvalidQuery)?;
            let local_error = input["localError"].as_str().ok_or(Error::InvalidQuery)?;
            let stopped_at = input["stoppedAt"].as_str();
            let changes = db.execute(
                "UPDATE rounds SET queueState='cancelled',queueReason=?,localError=?,localState='cancelled',\
                 parentStopAt=?,progressSeen=CASE WHEN ? IS NOT NULL THEN 'cancelled' ELSE progressSeen END \
                 WHERE id=? AND queueState='queued'",
                params![queue_reason, local_error, stopped_at, stopped_at, round_id],
            )?;
            Ok(json!({"status": "ok", "changes": changes}))
        }
        Some("queueWriteConcurrencyPolicy") => {
            let policy = input
                .get("policy")
                .filter(|value| value.is_object())
                .ok_or(Error::InvalidQuery)?;
            let updated_at = required(input, "updatedAt")?;
            let payload = serde_json::to_string(policy).map_err(|_| Error::InvalidQuery)?;
            db.execute(
                "INSERT INTO concurrency_policy(id,payload,updatedAt) VALUES(1,?,?) \
                 ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updatedAt=excluded.updatedAt",
                params![payload, updated_at],
            )?;
            Ok(json!({"status": "ok"}))
        }
        _ => Err(Error::InvalidQuery),
    }
}

// ---- queueWriteBatchCascade -------------------------------------------------
// One snapshot read (members + pinned rounds), in-memory readiness passes
// mirroring the old JS loop (pass bound = maxBatchMembers), then a single
// IMMEDIATE write transaction only when something actually cancels: an
// idle call never takes the write lock. Round statuses mirror
// promotion_deps::read; node classification mirrors policy/dag.rs
// dag_readiness for the all_success mode every batch node uses.

const CASCADE_MAX_PASSES: usize = 16;

struct MemberRow {
    task_id: String,
    round_id: String,
    node_id: String,
    depends_text: Option<String>,
}

struct Dep {
    task_id: String,
    round_id: String,
}

struct GraphNode {
    node_id: String,
    task_id: String,
    depends_on: Vec<String>,
    member: Option<usize>,
}

#[derive(Clone)]
struct RoundSnap {
    queue_state: Option<String>,
    local_state: Option<String>,
    completion_state: Option<String>,
    batch_id: Option<String>,
    parent_stop_at: Option<String>,
}

#[derive(Clone)]
struct Readiness {
    status: String,
    node_status: String,
    waiting_reason: Option<String>,
    missing: Vec<String>,
}

struct PendingCancel {
    round_id: String,
    task_id: String,
    queue_reason: String,
    local_error: String,
    stopped_at: Option<String>,
}

struct CascadePlan {
    valid: bool,
    candidate: Option<Value>,
    pending: Vec<PendingCancel>,
}

fn terminal_state(state: &str) -> bool {
    matches!(
        state,
        "completed" | "failed" | "interrupted" | "cancelled" | "skipped"
    )
}

fn dag_status(snap: &RoundSnap) -> String {
    if snap.queue_state.as_deref() == Some("cancelled")
        || snap.local_state.as_deref() == Some("cancelled")
    {
        "cancelled".to_string()
    } else if snap.queue_state.as_deref() == Some("queued") {
        "pending".to_string()
    } else if let Some(state) = snap
        .completion_state
        .as_deref()
        .filter(|s| terminal_state(s))
    {
        state.to_string()
    } else if let Some(state) = snap.local_state.as_deref().filter(|s| terminal_state(s)) {
        state.to_string()
    } else {
        "running".to_string()
    }
}

fn slice_utf16(value: &str, max: usize) -> String {
    let mut out = String::new();
    let mut units = 0usize;
    for ch in value.chars() {
        let len = ch.len_utf16();
        if units + len > max {
            break;
        }
        units += len;
        out.push(ch);
    }
    out
}

fn parse_deps(text: &Option<String>) -> Vec<Dep> {
    let Some(text) = text.as_deref().filter(|t| !t.is_empty()) else {
        return Vec::new();
    };
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            Some(Dep {
                task_id: obj.get("taskId")?.as_str()?.to_owned(),
                round_id: obj.get("roundId")?.as_str()?.to_owned(),
            })
        })
        .collect()
}

fn dedup_preserve(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    items
        .into_iter()
        .filter(|item| seen.insert(item.clone()))
        .collect()
}

fn status_of(snaps: &HashMap<String, RoundSnap>, round_id: &str) -> String {
    snaps
        .get(round_id)
        .map(dag_status)
        .unwrap_or_else(|| "pending".to_string())
}

fn build_states(
    sources: &[(String, String)],
    snaps: &HashMap<String, RoundSnap>,
) -> HashMap<String, String> {
    let mut states = HashMap::new();
    for (key, round_id) in sources {
        states.insert(key.clone(), status_of(snaps, round_id));
    }
    states
}

fn topo_order(nodes: &[GraphNode]) -> Option<Vec<usize>> {
    let mut seen = HashSet::new();
    for node in nodes {
        if node.node_id.trim().is_empty() || !seen.insert(node.node_id.as_str()) {
            return None;
        }
    }
    let index_of: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(i, node)| (node.node_id.as_str(), i))
        .collect();
    let mut indegree = vec![0usize; nodes.len()];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
    for (i, node) in nodes.iter().enumerate() {
        indegree[i] = node.depends_on.len();
        for dep in &node.depends_on {
            let &pred = index_of.get(dep.as_str())?;
            dependents[pred].push(i);
        }
    }
    let mut ready: VecDeque<usize> = (0..nodes.len()).filter(|&i| indegree[i] == 0).collect();
    let mut order = Vec::with_capacity(nodes.len());
    while let Some(i) = ready.pop_front() {
        order.push(i);
        for &dependent in &dependents[i] {
            indegree[dependent] -= 1;
            if indegree[dependent] == 0 {
                ready.push_back(dependent);
            }
        }
    }
    (order.len() == nodes.len()).then_some(order)
}

fn evaluate(
    nodes: &[GraphNode],
    states: &HashMap<String, String>,
    order: &[usize],
) -> Vec<Readiness> {
    let index_of: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(i, node)| (node.node_id.as_str(), i))
        .collect();
    let mut out: Vec<Option<Readiness>> = vec![None; nodes.len()];
    for &idx in order {
        let node = &nodes[idx];
        let own_status = states
            .get(&node.node_id)
            .or_else(|| states.get(&node.task_id))
            .cloned()
            .unwrap_or_else(|| "pending".to_string());
        let own = if own_status == "running" {
            1
        } else if terminal_state(&own_status) {
            2
        } else {
            0
        };
        let mut completed = 0usize;
        let mut failed: Vec<String> = Vec::new();
        let mut blocked: Vec<String> = Vec::new();
        let mut incomplete: Vec<String> = Vec::new();
        for dep in &node.depends_on {
            let pred = out[index_of[dep.as_str()]].as_ref().expect("topo order");
            if pred.status == "blocked_failed" || pred.status == "unreachable" {
                blocked.push(dep.clone());
            } else if pred.node_status == "completed" {
                completed += 1;
            } else if terminal_state(&pred.node_status) {
                failed.push(dep.clone());
            } else {
                incomplete.push(dep.clone());
            }
        }
        let _ = completed;
        let (status, waiting_reason, missing) = if own == 1 {
            (
                "running",
                Some(format!("{} is already running", node.node_id)),
                Vec::new(),
            )
        } else if own == 2 {
            (
                "already_finished",
                Some(format!(
                    "{} already finished ({})",
                    node.node_id, own_status
                )),
                Vec::new(),
            )
        } else if !failed.is_empty() {
            let mut missing = failed.clone();
            missing.extend(incomplete.iter().cloned());
            (
                "blocked_failed",
                Some(format!(
                    "Predecessor(s) {} finished without success (mode=all_success)",
                    failed.join(", ")
                )),
                missing,
            )
        } else if !blocked.is_empty() {
            let mut missing = blocked.clone();
            missing.extend(incomplete.iter().cloned());
            (
                "unreachable",
                Some(format!(
                    "Predecessor(s) {} can never succeed (mode=all_success)",
                    blocked.join(", ")
                )),
                missing,
            )
        } else if !incomplete.is_empty() {
            (
                "waiting",
                Some(format!(
                    "Waiting for predecessor(s): {}",
                    incomplete.join(", ")
                )),
                incomplete.clone(),
            )
        } else {
            ("ready", None, Vec::new())
        };
        out[idx] = Some(Readiness {
            status: status.to_string(),
            node_status: own_status,
            waiting_reason,
            missing,
        });
    }
    out.into_iter().map(Option::unwrap).collect()
}

fn compute_cascade_plan(db: &Connection, input: &Value) -> Result<CascadePlan> {
    let invalid = || CascadePlan {
        valid: false,
        candidate: None,
        pending: Vec::new(),
    };
    let batch_id = required(input, "batchId")?.to_owned();
    let candidate_round = optional(input, "candidateRoundId")
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let now = optional(input, "now")
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut members: Vec<MemberRow> = Vec::new();
    {
        let mut stmt = db.prepare(
            "SELECT taskId,roundId,key,dependsOn FROM batch_members WHERE batchId=? ORDER BY ordinal",
        )?;
        let mut rows = stmt.query(params![batch_id])?;
        while let Some(row) = rows.next()? {
            let task_id: String = row.get(0)?;
            let key: Option<String> = row.get(2)?;
            let node_id = match &key {
                Some(k) if !k.is_empty() => k.clone(),
                _ => task_id.clone(),
            };
            members.push(MemberRow {
                task_id,
                round_id: row.get(1)?,
                node_id,
                depends_text: row.get(3)?,
            });
        }
    }
    if members.is_empty() {
        return Ok(invalid());
    }
    let mut by_task: HashMap<String, usize> = HashMap::new();
    for (i, member) in members.iter().enumerate() {
        by_task.insert(member.task_id.clone(), i);
    }
    let deps_by_row: Vec<Vec<Dep>> = members
        .iter()
        .map(|m| parse_deps(&m.depends_text))
        .collect();
    let mut round_ids: HashSet<String> = HashSet::new();
    for member in &members {
        round_ids.insert(member.round_id.clone());
    }
    for deps in &deps_by_row {
        for dep in deps {
            if !by_task.contains_key(&dep.task_id) {
                round_ids.insert(dep.round_id.clone());
            }
        }
    }
    let mut snaps: HashMap<String, RoundSnap> = HashMap::new();
    if !round_ids.is_empty() {
        let ids: Vec<&str> = round_ids.iter().map(String::as_str).collect();
        let keys = serde_json::to_string(&ids).map_err(|_| Error::InvalidQuery)?;
        let mut stmt = db.prepare(
            "SELECT id,queueState,localState,batchId,parentStopAt,\
             CASE WHEN json_valid(completion) THEN \
               CASE WHEN json_type(completion,'$.state')='text' \
                 THEN CAST(json_extract(completion,'$.state') AS TEXT) END \
             END FROM rounds WHERE id IN (SELECT value FROM json_each(?1))",
        )?;
        let mut rows = stmt.query(params![keys])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            snaps.insert(
                id,
                RoundSnap {
                    queue_state: row.get(1)?,
                    local_state: row.get(2)?,
                    batch_id: row.get(3)?,
                    parent_stop_at: row.get(4)?,
                    completion_state: row.get(5)?,
                },
            );
        }
    }
    let mut nodes: Vec<GraphNode> = Vec::new();
    let mut state_sources: Vec<(String, String)> = Vec::new();
    let mut member_node: Vec<usize> = Vec::with_capacity(members.len());
    let mut seen_stubs: HashSet<String> = HashSet::new();
    for (mi, member) in members.iter().enumerate() {
        let mut depends_on: Vec<String> = Vec::new();
        for dep in &deps_by_row[mi] {
            if let Some(&pi) = by_task.get(&dep.task_id) {
                depends_on.push(members[pi].node_id.clone());
            } else {
                let stub = format!("external:{}", dep.task_id);
                depends_on.push(stub.clone());
                if seen_stubs.insert(stub.clone()) {
                    nodes.push(GraphNode {
                        node_id: stub.clone(),
                        task_id: dep.task_id.clone(),
                        depends_on: Vec::new(),
                        member: None,
                    });
                    state_sources.push((stub, dep.round_id.clone()));
                    state_sources.push((dep.task_id.clone(), dep.round_id.clone()));
                }
            }
        }
        member_node.push(nodes.len());
        nodes.push(GraphNode {
            node_id: member.node_id.clone(),
            task_id: member.task_id.clone(),
            depends_on: dedup_preserve(depends_on),
            member: Some(mi),
        });
        state_sources.push((member.node_id.clone(), member.round_id.clone()));
        state_sources.push((member.task_id.clone(), member.round_id.clone()));
    }
    let Some(order) = topo_order(&nodes) else {
        return Ok(invalid());
    };
    let states = build_states(&state_sources, &snaps);
    let mut readiness = evaluate(&nodes, &states, &order);
    let mut candidate: Option<Value> = None;
    if let Some(candidate_round) = &candidate_round {
        if let Some(mi) = members.iter().position(|m| &m.round_id == candidate_round) {
            let node_readiness = &readiness[member_node[mi]];
            candidate = Some(json!({
                "status": node_readiness.status.clone(),
                "waitingReason": node_readiness.waiting_reason.clone(),
                "missingDependencies": node_readiness.missing.clone(),
            }));
            if node_readiness.status == "ready" {
                return Ok(CascadePlan {
                    valid: true,
                    candidate,
                    pending: Vec::new(),
                });
            }
        }
    }
    let mut pending: Vec<PendingCancel> = Vec::new();
    for pass in 0..=CASCADE_MAX_PASSES {
        let mut cancelled_this_pass = false;
        for (idx, node) in nodes.iter().enumerate() {
            let node_readiness = &readiness[idx];
            if node_readiness.status != "blocked_failed" && node_readiness.status != "unreachable" {
                continue;
            }
            let Some(mi) = node.member else { continue };
            let member = &members[mi];
            let queued = snaps
                .get(&member.round_id)
                .is_some_and(|snap| snap.queue_state.as_deref() == Some("queued"));
            if !queued {
                continue;
            }
            let reason_full = format!(
                "前置任务未成功完成，已取消下游：{}",
                node_readiness
                    .waiting_reason
                    .clone()
                    .unwrap_or_else(|| node_readiness.missing.join(", "))
            );
            let stopped_by_parent = deps_by_row[mi].iter().any(|dep| {
                snaps.get(&dep.round_id).is_some_and(|prior| {
                    prior.batch_id.as_deref() == Some(batch_id.as_str())
                        && prior.parent_stop_at.as_ref().is_some_and(|s| !s.is_empty())
                        && matches!(dag_status(prior).as_str(), "interrupted" | "cancelled")
                })
            });
            let stopped_at = if stopped_by_parent { now.clone() } else { None };
            pending.push(PendingCancel {
                round_id: member.round_id.clone(),
                task_id: member.task_id.clone(),
                queue_reason: slice_utf16(&reason_full, 200),
                local_error: slice_utf16(&reason_full, 500),
                stopped_at: stopped_at.clone(),
            });
            if let Some(snap) = snaps.get_mut(&member.round_id) {
                snap.queue_state = Some("cancelled".to_string());
                snap.local_state = Some("cancelled".to_string());
                snap.parent_stop_at = stopped_at;
            }
            cancelled_this_pass = true;
        }
        if !cancelled_this_pass || pass == CASCADE_MAX_PASSES {
            break;
        }
        let states = build_states(&state_sources, &snaps);
        readiness = evaluate(&nodes, &states, &order);
    }
    Ok(CascadePlan {
        valid: true,
        candidate,
        pending,
    })
}

fn apply_cancels(db: &Connection, pending: &[PendingCancel]) -> Result<Vec<Value>> {
    let mut cancelled = Vec::new();
    for pending_cancel in pending {
        let changes = db.execute(
            "UPDATE rounds SET queueState='cancelled',queueReason=?,localError=?,localState='cancelled',\
             parentStopAt=?,progressSeen=CASE WHEN ? IS NOT NULL THEN 'cancelled' ELSE progressSeen END \
             WHERE id=? AND queueState='queued'",
            params![
                pending_cancel.queue_reason,
                pending_cancel.local_error,
                pending_cancel.stopped_at,
                pending_cancel.stopped_at,
                pending_cancel.round_id,
            ],
        )?;
        if changes > 0 {
            cancelled.push(json!({
                "roundId": pending_cancel.round_id,
                "taskId": pending_cancel.task_id,
                "stoppedAt": pending_cancel.stopped_at,
            }));
        }
    }
    Ok(cancelled)
}

fn batch_cascade(db: &mut Connection, input: &Value) -> Result<Value> {
    // A quiet batch takes no writer lock. If the snapshot predicts any
    // cancellation, rebuild it under IMMEDIATE before applying the cascade:
    // an earlier failed attempt may have recovered while we acquired it.
    let mut tx = None;
    let plan = if db.is_autocommit() {
        let read = db.transaction()?;
        let preview = compute_cascade_plan(&read, input)?;
        read.commit()?;
        if preview.pending.is_empty() {
            preview
        } else {
            let write = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current = compute_cascade_plan(&write, input)?;
            tx = Some(write);
            current
        }
    } else {
        let current = compute_cascade_plan(db, input)?;
        let cancelled = apply_cancels(db, &current.pending)?;
        return Ok(
            json!({"status":"ok","valid":current.valid,"candidate":current.candidate,"cancelled":cancelled}),
        );
    };
    let cancelled = if let Some(write) = tx {
        let rows = apply_cancels(&write, &plan.pending)?;
        write.commit()?;
        rows
    } else {
        Vec::new()
    };
    Ok(json!({
        "status": "ok",
        "valid": plan.valid,
        "candidate": plan.candidate,
        "cancelled": cancelled,
    }))
}

pub fn write(db: &mut Connection, input: &Value) -> Result<Value> {
    if input["action"].as_str() == Some("queueWriteBatchCascade") {
        return batch_cascade(db, input);
    }
    if db.is_autocommit() {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = write_inner(&tx, input)?;
        tx.commit()?;
        Ok(out)
    } else {
        write_inner(db, input)
    }
}
