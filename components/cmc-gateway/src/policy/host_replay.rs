//! AgentHost reconnect / replay / generation decisions (pure scalars).
//!
//! The TS client keeps the socket, the `activeTurns` / `terminatedTurns`
//! / `resolvedApprovals` state, ack coalescing, timers and every async
//! operation. Per event it encodes the facts it already looked up
//! (presence/equality of host and turn ids, seq positions, set sizes)
//! as scalars, makes one call for the message class that carries a
//! decision, and applies the returned action. No allocation crosses
//! the boundary; seq values travel as f64 so comparisons stay exact
//! past i32 range.
//!
//! Approval-resolution dedup is not re-decided here: it is the same
//! capped-set decision as `host_approval_resolved` in `host_ownership`,
//! and the client reuses that export.

//! Event replay gate for one host message, in original priority order:
//! a foreign host's events drop first, then duplicates at or below the
//! applied seq (acked ones confirm the watermark, unacked ones drop
//! silently), then live events apply, flagging a seq gap when the
//! stream jumps. `host_equal` is 1 only when both host ids are present
//! and equal. Returns 0 = apply, 1 = apply with sequence gap,
//! 2 = drop foreign host, 3 = drop duplicate, 4 = drop duplicate and
//! note the ack.
#[no_mangle]
pub extern "C" fn host_replay_event(
    msg_host_present: i32,
    cur_host_present: i32,
    host_equal: i32,
    seq: f64,
    applied_seq: f64,
    last_ack: f64,
) -> i32 {
    if msg_host_present != 0 && cur_host_present != 0 && host_equal == 0 {
        return 2;
    }
    if seq <= applied_seq {
        return if seq <= last_ack { 4 } else { 3 };
    }
    if applied_seq > 0.0 && seq > applied_seq + 1.0 {
        1
    } else {
        0
    }
}

/// Ready-message generation check. A different host id is a new
/// generation; an untagged host whose seq moved backwards is one too.
/// `ids_equal` is 1 only when both ids are present and equal.
/// Returns 1 = new host (reset replay state), 0 = same generation.
#[no_mangle]
pub extern "C" fn host_replay_ready_generation(
    msg_host_present: i32,
    ids_equal: i32,
    msg_seq: f64,
    applied_seq: f64,
) -> i32 {
    if msg_host_present != 0 {
        if ids_equal == 0 {
            1
        } else {
            0
        }
    } else if msg_seq < applied_seq {
        1
    } else {
        0
    }
}

/// `turn.completed` lifecycle. `already_terminated` is whether this
/// turn id is already in the terminated set. `turn_cmp`: 0 = active
/// and event turn ids not both present, 1 = equal, 2 = differ.
/// `terminated_size` is the per-thread terminated set size before
/// recording this turn. Returns a bitmask: 1 = stale lifecycle,
/// 2 = record the turn as terminated (happens even for stale
/// completions), 4 = clear live ownership (only when not stale),
/// 8 = evict the oldest terminated entry after recording (cap 32).
#[no_mangle]
pub extern "C" fn host_replay_turn_completed(
    prior_stale: i32,
    already_terminated: i32,
    active_has_turn: i32,
    turn_cmp: i32,
    event_turn_present: i32,
    terminated_size: i32,
) -> i32 {
    let stale = prior_stale != 0
        || already_terminated != 0
        || (active_has_turn != 0 && event_turn_present != 0 && turn_cmp == 2)
        || (active_has_turn != 0 && event_turn_present == 0);
    let record = event_turn_present != 0;
    let effective_size = terminated_size + if already_terminated != 0 { 0 } else { 1 };
    let evict = record && effective_size > 32;
    (if stale { 1 } else { 0 })
        | (if record { 2 } else { 0 })
        | (if stale { 0 } else { 4 })
        | (if evict { 8 } else { 0 })
}

/// `turn.started` lifecycle. `inactive_replay` is the caller-computed
/// fact that the start sits at/below the ready seq for a thread the
/// ready snapshot did not report running. Returns a bitmask:
/// 1 = stale lifecycle, 2 = history-only (the turn ran entirely during
/// the outage; transcript yes, live ownership no), 4 = activate live
/// ownership. Activation follows the original rule exactly: it is
/// suppressed only by termination or inactive replay, not by a prior
/// stale flag.
#[no_mangle]
pub extern "C" fn host_replay_turn_started(
    prior_stale: i32,
    terminated: i32,
    inactive_replay: i32,
    has_resume: i32,
) -> i32 {
    let history_only = inactive_replay != 0 && terminated == 0 && has_resume != 0;
    let activate = terminated == 0 && inactive_replay == 0;
    let stale = prior_stale != 0 || terminated != 0 || inactive_replay != 0;
    (if stale { 1 } else { 0 })
        | (if history_only { 2 } else { 0 })
        | (if activate { 4 } else { 0 })
}

/// Fresh-turn gate for an outdated scoped host. Returns 0 = proceed
/// (not ready, unscoped, codex scope, current generation, or the turn
/// is already running on this host), 1 = block and keep the connection
/// (requests in flight or turns running), 2 = detach and block so the
/// next attempt starts the current generation. Detach/block effects
/// and the failure itself stay on the TS side.
#[no_mangle]
pub extern "C" fn host_replay_fresh_turn(
    ready: i32,
    has_scope: i32,
    is_codex: i32,
    outdated: i32,
    thread_running: i32,
    waiting_any: i32,
    running_any: i32,
) -> i32 {
    if ready == 0 || has_scope == 0 || is_codex != 0 || outdated == 0 {
        return 0;
    }
    if thread_running != 0 {
        return 0;
    }
    if waiting_any != 0 || running_any != 0 {
        return 1;
    }
    2
}

/// Idle retirement of an outdated non-codex host. Returns 1 = detach
/// now (ready, not connecting, nothing waiting or running, outdated),
/// 0 = stay. The codex host keeps its own generation rules.
#[no_mangle]
pub extern "C" fn host_replay_restart_idle(
    is_codex: i32,
    ready: i32,
    connecting: i32,
    outdated: i32,
    waiting_any: i32,
    running_any: i32,
) -> i32 {
    if is_codex == 0
        && ready != 0
        && connecting == 0
        && outdated != 0
        && waiting_any == 0
        && running_any == 0
    {
        1
    } else {
        0
    }
}
