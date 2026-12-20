// Subagent lifecycle adjudication extracted from
// crossHarnessTasks.ts::inspect. Pure decision only: every fact is gathered
// by the TS host (receipt, round timestamps, dispatching set, session
// running/activity/connected, pending approvals) and every side effect
// (DB persistence, directory-claim release, blocked notices, follow-up
// event reads) stays with TS. No I/O happens here.
use serde_json::{json, Value};

const STALE_NO_CHILD_MISSING: &str = "网关未生成提交回执，子任务没有启动";
const STALE_NO_CHILD_PENDING: &str = "提交回执长期未确认，且没有关联子会话；已释放目录占用";
const MISSING_TERMINAL: &str = "轮次已结束但未记录终态（原生事件缺失）；Host 在线确认后恢复";
const STALE_WITH_CHILD: &str =
    "提交回执长期未确认，且关联 Harness 当前没有运行任务；已释放目录占用";
const ORPHAN_TERMINAL: &str = "父任务已删除或退役，子任务未确认终态已回收";

fn ms(req: &Value, key: &str) -> Option<i64> {
    req[key]
        .as_i64()
        .or_else(|| req[key].as_f64().map(|value| value as i64))
}

fn flag(req: &Value, key: &str) -> bool {
    req[key] == true
}

/// stalePending: receipt stuck in starting/uncertain past the timeout.
/// staleMissing: no receipt at all past the timeout from round creation.
/// Both require the submission to no longer be in-flight in TS
/// (`dispatching`) and a finite reference timestamp (null = unparseable).
fn stale_flags(req: &Value) -> Option<(bool, bool)> {
    let now = ms(req, "nowMs")?;
    let timeout = ms(req, "timeoutMs")?;
    let dispatching = flag(req, "dispatching");
    let receipt_state = req["receiptState"].as_str();
    let stale_pending = matches!(receipt_state, Some("starting") | Some("uncertain"))
        && !dispatching
        && ms(req, "receiptUpdatedAtMs").is_some_and(|t| now - t >= timeout);
    let has_receipt = req["hasReceipt"]
        .as_bool()
        .unwrap_or(receipt_state.is_some());
    let stale_missing =
        !has_receipt && !dispatching && ms(req, "createdAtMs").is_some_and(|t| now - t >= timeout);
    Some((stale_pending, stale_missing))
}

fn stale_no_child(req: &Value) -> Value {
    let Some((stale_pending, stale_missing)) = stale_flags(req) else {
        return json!({"error": "missing lifecycle timestamps"});
    };
    let has_child = flag(req, "hasChild");
    let fail = !flag(req, "hasLocalError")
        && !flag(req, "hasBindingError")
        && !has_child
        && (stale_missing || stale_pending);
    json!({
        "stalePending": stale_pending,
        "staleMissing": stale_missing,
        "failNoChild": fail,
        "localError": if fail {
            if stale_missing { STALE_NO_CHILD_MISSING } else { STALE_NO_CHILD_PENDING }
        } else { "" },
        "localState": if fail { "failed" } else { "" },
    })
}

fn initial(req: &Value) -> Value {
    let receipt_state = req["receiptState"].as_str();
    let has_receipt = req["hasReceipt"]
        .as_bool()
        .unwrap_or(receipt_state.is_some());
    let has_child = flag(req, "hasChild");
    if flag(req, "hasNative") {
        let state = req["nativeState"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown");
        return json!({"route": "native", "state": state});
    }
    if flag(req, "hasLocalError") || receipt_state == Some("failed") {
        let state = req["localState"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("failed");
        return json!({"route": "local", "state": state});
    }
    if flag(req, "hasBindingError") {
        return json!({"route": "binding", "state": "unknown"});
    }
    if receipt_state == Some("starting") && !has_child {
        let stale_pending = stale_flags(req)
            .map(|(pending, _)| pending)
            .unwrap_or_else(|| flag(req, "stalePending"));
        return json!({"route": "starting", "state": if stale_pending { "unknown" } else { "starting" }});
    }
    if !has_receipt && !has_child && flag(req, "dispatching") {
        let within = match (
            ms(req, "nowMs"),
            ms(req, "createdAtMs"),
            ms(req, "timeoutMs"),
        ) {
            (Some(now), Some(created), Some(timeout)) => now - created < timeout,
            _ => flag(req, "createdWithinTimeout"),
        };
        if within {
            return json!({"route": "starting", "state": "starting"});
        }
    }
    if has_child
        && (!has_receipt
            || matches!(
                receipt_state,
                Some("accepted") | Some("starting") | Some("uncertain")
            ))
    {
        return json!({"route": "observe", "state": "unknown"});
    }
    json!({"route": "unknown", "state": "unknown"})
}

/// Post-observe recovery, in the exact order TS applied it:
/// 1. An open turn (native start, no terminal) whose session left the
///    running set: host activity/connection confirms whether the round is
///    really over. Connected + not running recovers as interrupted with
///    the missing-terminal verdict; disconnected stays unknown; a running
///    host session stays running; an uncheckable host keeps the verdict.
/// 2. A stale receipt (long-unconfirmed submission) with a bound child
///    whose session is not running: only a still-running host session
///    keeps it running, unknown/disconnected keeps it unknown, anything
///    else recovers as interrupted with the stale verdict.
fn post_observe(req: &Value) -> Value {
    let mut state = req["observedState"]
        .as_str()
        .unwrap_or("unknown")
        .to_string();
    let activity = req["activity"].as_str();
    let connected = req["connected"].as_bool();
    let session_running = flag(req, "sessionRunning");
    let dispatching = flag(req, "dispatching");
    let mut local_error: Option<&str> = None;

    if flag(req, "hasTurnId")
        && flag(req, "open")
        && matches!(state.as_str(), "running" | "unknown")
        && !session_running
        && !dispatching
    {
        let derived_connected = match activity {
            None => connected,
            Some(kind) => Some(kind != "unknown"),
        };
        if activity == Some("running") {
            state = "running".into();
        } else if derived_connected == Some(false) {
            state = "unknown".into();
        } else if derived_connected == Some(true) {
            local_error = Some(MISSING_TERMINAL);
            state = "interrupted".into();
        }
    }

    if (flag(req, "stalePending") || flag(req, "staleMissing"))
        && flag(req, "hasChild")
        && matches!(state.as_str(), "unknown" | "running")
        && !session_running
    {
        if activity == Some("running") {
            state = "running".into();
        } else if activity == Some("unknown") || (activity.is_none() && connected == Some(false)) {
            state = "unknown".into();
        } else {
            local_error = Some(STALE_WITH_CHILD);
            state = "interrupted".into();
        }
    }

    json!({
        "state": state,
        "localError": local_error.unwrap_or(""),
        "localState": if local_error.is_some() { "interrupted" } else { "" },
    })
}

fn approval(req: &Value) -> Value {
    let state = req["state"].as_str().unwrap_or("unknown");
    let blocked = state == "running"
        && flag(req, "hasChild")
        && req["pendingApprovals"]
            .as_i64()
            .is_some_and(|count| count > 0);
    if blocked {
        json!({"state": "waiting_approval", "blocked": true, "clearApproval": false})
    } else if flag(req, "hasApprovalNotice") {
        json!({"state": state, "blocked": false, "clearApproval": true})
    } else {
        json!({"state": state, "blocked": false, "clearApproval": false})
    }
}

/// Mirror of agentBus `bound(value, limit)`: strip NULs, trim, then cap by
/// UTF-16 code units (JS `String.slice` units) without splitting a pair.
fn bound(value: &str, limit: usize) -> String {
    let cleaned: String = value.chars().filter(|c| *c != '\0').collect();
    let mut units = 0usize;
    let mut out = String::new();
    for ch in cleaned.trim().chars() {
        let width = ch.len_utf16();
        if units + width > limit {
            break;
        }
        units += width;
        out.push(ch);
    }
    out
}

fn identity_limit(req: &Value, key: &str) -> Option<usize> {
    let value = &req[key];
    value
        .as_u64()
        .or_else(|| value.as_i64().filter(|v| *v >= 0).map(|v| v as u64))
        .or_else(|| value.as_f64().filter(|v| *v >= 0.0).map(|v| v as u64))
        .map(|v| v as usize)
}

fn identity_field(current: &Value, patch: &Value, field: &str, limit: usize) -> Value {
    let explicit = patch
        .as_object()
        .is_some_and(|object| object.contains_key(field));
    if explicit {
        let normalized = bound(patch[field].as_str().unwrap_or_default(), limit);
        if normalized.is_empty() {
            Value::Null
        } else {
            json!(normalized)
        }
    } else {
        match current.as_str() {
            Some(existing) => json!(existing),
            None => Value::Null,
        }
    }
}

/// huddleMe name/charter migration: an absent patch field keeps the current
/// value untouched; a present field (including empty/whitespace) is bound
/// and an empty result clears to null. Same split for name and charter.
pub fn identity(req: &Value) -> Value {
    let (Some(name_limit), Some(charter_limit)) = (
        identity_limit(req, "nameLimit"),
        identity_limit(req, "charterLimit"),
    ) else {
        return json!({"error": "missing identity limits"});
    };
    let patch = &req["patch"];
    json!({
        "name": identity_field(&req["name"], patch, "name", name_limit),
        "charter": identity_field(&req["charter"], patch, "charter", charter_limit),
    })
}

fn valid_thread_id(value: Option<&str>) -> Option<&str> {
    value.filter(|id| !id.is_empty() && *id != "unknown")
}

/// One batched pre-observe inspection decision: failed-dispatch retry,
/// stale receipt flags, stale-no-child failure, initial route, and the
/// confirmed orphan verdict (parent retired, no running child, no live
/// dispatch). Binding conflict is derived from the same three thread ids
/// the TS host uses for bind/conflict detection.
fn inspect_plan(req: &Value) -> Value {
    let now = ms(req, "nowMs");
    let timeout = ms(req, "timeoutMs");
    let dispatching = flag(req, "dispatching");
    let receipt_state = req["receiptState"].as_str();
    let has_receipt = req["hasReceipt"]
        .as_bool()
        .unwrap_or(receipt_state.is_some());
    let stale_pending = matches!(receipt_state, Some("starting") | Some("uncertain"))
        && !dispatching
        && match (now, timeout, ms(req, "receiptUpdatedAtMs")) {
            (Some(now), Some(timeout), Some(updated)) => now - updated >= timeout,
            _ => flag(req, "stalePending"),
        };
    let stale_missing = !has_receipt
        && !dispatching
        && match (now, timeout, ms(req, "createdAtMs")) {
            (Some(now), Some(timeout), Some(created)) => now - created >= timeout,
            _ => flag(req, "staleMissing"),
        };

    let child_before = valid_thread_id(req["childId"].as_str());
    let raw_receipt_thread = req["receiptThreadId"].as_str();
    let raw_observed = req["observedThread"].as_str();
    let mut ids: Vec<&str> = Vec::new();
    for id in [
        child_before,
        valid_thread_id(raw_receipt_thread),
        valid_thread_id(raw_observed),
    ]
    .into_iter()
    .flatten()
    {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let binding_conflict = ids.len() > 1;
    let binding_error = binding_conflict || flag(req, "hasBindingError");
    let bind_target = match raw_receipt_thread {
        Some(value) if !value.is_empty() => Some(value),
        _ => raw_observed.filter(|value| !value.is_empty()),
    };
    let target_valid = bind_target.is_some_and(|id| id != "unknown");
    let has_child = if binding_error {
        child_before.is_some()
    } else {
        child_before.is_some() || target_valid
    };

    let has_local_error = flag(req, "hasLocalError");
    let local_state = req["localState"].as_str().filter(|value| !value.is_empty());
    let fail_no_child = !has_local_error
        && !binding_error
        && !has_child
        && (stale_missing || stale_pending);
    let no_child_error = if fail_no_child {
        if stale_missing {
            STALE_NO_CHILD_MISSING
        } else {
            STALE_NO_CHILD_PENDING
        }
    } else {
        ""
    };
    let dispatch_starting = dispatching && receipt_state == Some("failed") && !has_local_error;
    let effective_local_error = has_local_error || fail_no_child;
    let effective_local_state = if fail_no_child {
        Some("failed")
    } else {
        local_state
    };
    let (route, state) = if flag(req, "hasNative") {
        (
            "native",
            req["nativeState"]
                .as_str()
                .filter(|value| !value.is_empty())
                .unwrap_or("unknown"),
        )
    } else if effective_local_error || receipt_state == Some("failed") {
        ("local", effective_local_state.unwrap_or("failed"))
    } else if binding_error {
        ("binding", "unknown")
    } else if receipt_state == Some("starting") && !has_child {
        (
            "starting",
            if stale_pending { "unknown" } else { "starting" },
        )
    } else {
        let within = match (now, timeout, ms(req, "createdAtMs")) {
            (Some(now), Some(timeout), Some(created)) => now - created < timeout,
            _ => flag(req, "createdWithinTimeout"),
        };
        if !has_receipt && !has_child && dispatching && within {
            ("starting", "starting")
        } else if has_child
            && (!has_receipt
                || matches!(
                    receipt_state,
                    Some("accepted") | Some("starting") | Some("uncertain")
                ))
        {
            ("observe", "unknown")
        } else {
            ("unknown", "unknown")
        }
    };

    let workflow = flag(req, "workflow");
    let parent_retired = flag(req, "parentRetired");
    let session_running = flag(req, "sessionRunning");
    let orphan_eligible = parent_retired
        && !workflow
        && has_child
        && !binding_error
        && !session_running
        && !dispatching
        && !flag(req, "hasCompletion");

    json!({
        "dispatchStarting": dispatch_starting,
        "stalePending": stale_pending,
        "staleMissing": stale_missing,
        "failNoChild": fail_no_child,
        "localError": no_child_error,
        "localState": if fail_no_child { "failed" } else { "" },
        "bindingConflict": binding_conflict,
        "route": route,
        "state": state,
        "observe": route == "observe",
        "orphanEligible": orphan_eligible,
        "orphanState": "interrupted",
        "orphanLocalState": "interrupted",
        "orphanError": ORPHAN_TERMINAL,
    })
}

fn action(name: &str, fallback: bool) -> Value {
    json!({"action": name, "fallbackRecover": fallback})
}

/// Batched monitor adjudication for one recovery page: per-row recovery
/// branch, per-claim branch, and barrier readiness. Host facts (running,
/// parentActive, parentRetired, workflow ownership, dispatch set) arrive as
/// booleans; all ordering and branch selection stays here.
fn recovery_plan(req: &Value) -> Value {
    let now = ms(req, "nowMs");
    let wake_timeout = ms(req, "wakeTimeoutMs");
    let rows = req["rows"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|row| {
                    let parent_retired =
                        flag(row, "parentRetired") && !flag(row, "workflow");
                    let running = flag(row, "running");
                    let dispatched = flag(row, "dispatched");
                    let has_completion = flag(row, "hasCompletion");
                    let has_version = flag(row, "hasVersion");
                    if parent_retired {
                        if running {
                            action("stop", false)
                        } else if dispatched {
                            action("skip", false)
                        } else if has_completion && has_version {
                            action("settle", false)
                        } else {
                            action("inspectOrphan", false)
                        }
                    } else {
                        let first = has_completion
                            && has_version
                            && (running || (!flag(row, "needsInspection") && !dispatched));
                        if first {
                            let skip = !flag(row, "urgent")
                                && !flag(row, "notificationError")
                                && match (now, wake_timeout, ms(row, "wakePendingAtMs")) {
                                    (Some(now), Some(timeout), Some(pending)) => {
                                        now - pending < timeout && flag(row, "parentActive")
                                    }
                                    _ => false,
                                };
                            action(if skip { "skip" } else { "recover" }, false)
                        } else if running && flag(row, "hasChild") {
                            action("question", false)
                        } else {
                            action("inspect", has_completion && has_version)
                        }
                    }
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let claimed = req["claimed"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|row| {
                    let parent_retired =
                        flag(row, "parentRetired") && !flag(row, "workflow");
                    let dispatched = flag(row, "dispatched");
                    let running = flag(row, "running");
                    if dispatched {
                        action("skip", false)
                    } else if parent_retired {
                        if running {
                            action("stop", false)
                        } else {
                            action("inspectOrphan", false)
                        }
                    } else if running && flag(row, "hasChild") {
                        action("question", false)
                    } else {
                        action("inspect", false)
                    }
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let batches = req["batches"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .map(|row| {
                    let parent_retired =
                        flag(row, "parentRetired") && !flag(row, "workflow");
                    json!(
                        !flag(row, "running")
                            || !flag(row, "parentActive")
                            || parent_retired
                    )
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    json!({"rows": rows, "claimed": claimed, "batches": batches})
}

pub fn decide(req: &Value) -> Value {
    match req["kind"].as_str() {
        Some("staleNoChild") => stale_no_child(req),
        Some("initial") => initial(req),
        Some("postObserve") => post_observe(req),
        Some("approval") => approval(req),
        Some("inspectPlan") => inspect_plan(req),
        Some("recoveryPlan") => recovery_plan(req),
        _ => json!({"error": "unknown lifecycle kind"}),
    }
}
