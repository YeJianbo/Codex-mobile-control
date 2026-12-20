//! AgentHost ownership decisions for `RemoteAgentSessions::track`,
//! `releaseOldHost` and the running-snapshot reconcile (pure scalars).
//!
//! The TS side keeps every handle and side effect: the `owners` /
//! `turnOwners` / `interactions` / `settledApprovals` Maps and Sets,
//! the desktop-session probe, timers and client calls. It encodes the
//! facts it already computed (which client owns the turn, whether ids
//! match) as small integers, makes at most one call for the event types
//! that carry a decision, and applies the returned action. Delta and
//! other event types never cross into WASM.
//!
//! Owner state (shared): 0 = no recorded owner, 1 = this client,
//! 2 = a different client/host.

/// Approval-resolution decision. The caller guarantees an approval id is
/// present; the interactions cleanup happens on the TS side either way.
/// `settled_size` is the settled-set size before this resolution.
/// Returns 0 = duplicate/stale (mark stale, do not record),
/// 1 = accept and record, 2 = accept, record, and evict the oldest
/// entry (the set is capped at 512, evicting after the add passes 512).
#[no_mangle]
pub extern "C" fn host_approval_resolved(
    already_settled: i32,
    stale: i32,
    settled_size: i32,
) -> i32 {
    if already_settled != 0 || stale != 0 {
        0
    } else if settled_size >= 512 {
        2
    } else {
        1
    }
}

/// Turn-completion settlement. `host_cmp`: 0 = ids not both present,
/// 1 = equal, 2 = differ. `turn_state`: 0 = recorded owner has no turn
/// id, 1 = owner has one but the completion carries none,
/// 2 = both present and equal, 3 = both present and different.
/// Returns 1 = settle under this client (clear ownership), 0 = stale
/// completion from another generation, keep ownership untouched.
/// Priority mirrors the original checks: foreign owner, then host
/// generation, then turn identity (a legacy un-tagged completion can
/// only settle a legacy un-tagged turn).
#[no_mangle]
pub extern "C" fn host_turn_completed(owner_state: i32, host_cmp: i32, turn_state: i32) -> i32 {
    match owner_state {
        1 => {
            if host_cmp == 2 || turn_state == 1 || turn_state == 3 {
                0
            } else {
                1
            }
        }
        2 => 0,
        _ => 1,
    }
}

/// `thread.started` ownership drop. `running` is whether the reported
/// thread status is "running" (any other/missing status counts as not
/// running). Returns 1 = remove the thread from this client's owned
/// set, 0 = keep it. A running report, or a turn owned by another
/// client, never drops local ownership here.
#[no_mangle]
pub extern "C" fn host_thread_started_delete(running: i32, owner_state: i32) -> i32 {
    if running != 0 || owner_state == 2 {
        0
    } else {
        1
    }
}

/// Old-host release timer. Returns the delay in ms to arm, or -1 to
/// not arm: only a connected, outdated host of a live gateway retires,
/// and only after its grace delay.
#[no_mangle]
pub extern "C" fn host_release_delay(closed: i32, connected: i32, outdated: i32) -> i32 {
    if closed == 0 && connected != 0 && outdated != 0 {
        2000
    } else {
        -1
    }
}

/// One dropped id from a host running snapshot (cold reconnect /
/// snapshot repopulation). Returns a bitmask: 1 = delete the recorded
/// turn owner (it belongs to this client), 2 = report the id as
/// reconcilable. A turn owned by another client is neither deleted
/// nor reported — it is still draining there.
#[no_mangle]
pub extern "C" fn host_running_drop(owner_state: i32) -> i32 {
    match owner_state {
        1 => 3,
        2 => 0,
        _ => 2,
    }
}
