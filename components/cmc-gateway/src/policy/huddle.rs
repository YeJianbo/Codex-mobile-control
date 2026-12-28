//! Huddle delivery orchestration policy for `HuddleDelivery`.
//!
//! The host owns events, timers, RPC/DB I/O and every side effect. Only
//! scalar facts already fetched by the host cross the boundary: busy/available
//! (manual stop, pause, approval wait and preemption live behind the host's
//! `available` check), thread/goal status codes, and job counters. The
//! decisions encoded here are the mailbox job lifecycle (arrival reset,
//! tool/turn event gating and reminder revival, schedule re-arming after a
//! delivery snapshot, failure backoff), the pre-claim deliver gate (target
//! status, active flags, tool boundary, goal activity), the idle/resume
//! continuation gates around claim/reserve/confirm, and the Pi/contact
//! readiness gates. Transcript receipt scans and turn-list dedup need
//! strings/lists and stay in the async `huddle_delivery` reader instead.

const EVENT_RETURN: i32 = 1;
const EVENT_REVIVE: i32 = 1 << 1;
const EVENT_BUMP_REVISION: i32 = 1 << 2;
const EVENT_SET_STARTED: i32 = 1 << 3;

const ARRIVED_RESET_FAILURES: i32 = 1;
const ARRIVED_CLEAR_TIMER: i32 = 1 << 1;

/// Tool/turn event gate for one mailbox job. `remind_due` is the host's
/// `remindAt <= now` fact; revival flips `fresh` before the tool gate, so the
/// gate sees the revived value. Result bits: 1 stop (no schedule; revive/
/// revision bits still apply), 2 revive fresh, 4 bump revision (non-tool),
/// 8 latch started; delay in ms above bit 8 (50 tool, 100 started, else 1200).
#[no_mangle]
pub extern "C" fn huddle_event_gate(
    is_tool: i32,
    pi_matches: i32,
    remind_due: i32,
    fresh: i32,
    job_tool: i32,
    started_param: i32,
    job_started: i32,
) -> i32 {
    if is_tool != 0 && pi_matches != 0 {
        return EVENT_RETURN;
    }
    let mut flags = 0;
    let revive = remind_due != 0 && fresh == 0;
    if revive {
        flags |= EVENT_REVIVE;
    }
    if is_tool == 0 {
        flags |= EVENT_BUMP_REVISION;
    }
    let effective_fresh = fresh != 0 || revive;
    if is_tool != 0 && (!effective_fresh || job_tool != 0) {
        return flags | EVENT_RETURN;
    }
    if started_param != 0 {
        flags |= EVENT_SET_STARTED;
    }
    let started_after = job_started != 0 || started_param != 0;
    let delay = if is_tool != 0 {
        50
    } else if started_after {
        100
    } else {
        1200
    };
    flags | (delay << 8)
}

/// Arrival reset: a fresh arrival after three failed attempts clears the
/// failure count once the job is not running, and a pending non-tool timer
/// is merged away (a tool-boundary timer is left to fire).
#[no_mangle]
pub extern "C" fn huddle_arrived_gate(
    running: i32,
    failures: i32,
    has_timer: i32,
    tool: i32,
) -> i32 {
    let mut flags = 0;
    if running == 0 && failures >= 3 {
        flags |= ARRIVED_RESET_FAILURES;
    }
    if has_timer != 0 && tool == 0 {
        flags |= ARRIVED_CLEAR_TIMER;
    }
    flags
}

/// Re-arm guard for the one job timer: 0 = leave alone (closed or already
/// armed), 1 = mark again (a delivery is running), 2 = arm the timer.
#[no_mangle]
pub extern "C" fn huddle_schedule_guard(closed: i32, has_timer: i32, running: i32) -> i32 {
    if closed != 0 || has_timer != 0 {
        0
    } else if running != 0 {
        1
    } else {
        2
    }
}

/// Apply a post-delivery schedule snapshot: 0 = leave the job untouched
/// (closed, superseded, or the epoch moved during the lookup), 1 = delete
/// the job (nothing pending, nothing re-armed), 2 = apply fresh/remindAt
/// only, 3 = apply and re-arm with the snapshot delay.
#[no_mangle]
pub extern "C" fn huddle_schedule_snapshot(
    closed: i32,
    superseded: i32,
    epoch_changed: i32,
    has_pending: i32,
    again: i32,
    has_delay: i32,
) -> i32 {
    if closed != 0 || superseded != 0 || epoch_changed != 0 {
        return 0;
    }
    if has_pending == 0 && again == 0 {
        return 1;
    }
    if has_pending != 0 {
        if has_delay != 0 && again == 0 {
            return 3;
        }
        return 2;
    }
    0
}

/// Retry delay after a delivery attempt: 0 = do not reschedule. A failed
/// attempt re-arms while failures are below three; any re-arm waits
/// failures*5000 ms, or the plain 1200 ms boundary when no failure is banked.
#[no_mangle]
pub extern "C" fn huddle_retry_delay(failures: i32, again: i32, failed: i32) -> i32 {
    let failures = failures.max(0);
    let rearm = again != 0 || (failed != 0 && failures < 3);
    if !rearm {
        return 0;
    }
    if failures > 0 {
        ((failures as i64) * 5000).min(i32::MAX as i64) as i32
    } else {
        1200
    }
}

/// Goal-resume entry gate: an automatic resume only preempts a fresh job.
#[no_mangle]
pub extern "C" fn huddle_resume_gate(closed: i32, automatic: i32, fresh: i32) -> i32 {
    if closed == 0 && (automatic == 0 || fresh != 0) {
        1
    } else {
        0
    }
}

/// Pre-claim deliver gate. Status codes: 0 idle, 1 active, 2 systemError,
/// 3 other. Returns 0 = abort, 1 = proceed, 2 = fetch the live goal first
/// and re-ask with `goal_checked=1`. A resume (goal already resuming) only
/// needs an idle/systemError target; a timer delivery needs an active
/// target with no active flags, and off a tool boundary it additionally
/// needs the turn started, fresh mail and an active goal (a paused goal
/// stays asleep).
#[no_mangle]
pub extern "C" fn huddle_deliver_gate(
    changed: i32,
    automatic: i32,
    auto_goal_active: i32,
    has_resume: i32,
    status: i32,
    has_flags: i32,
    is_tool: i32,
    started: i32,
    fresh: i32,
    goal_checked: i32,
    goal_active: i32,
) -> i32 {
    if changed != 0 {
        return 0;
    }
    if automatic != 0 && auto_goal_active == 0 {
        return 0;
    }
    if has_resume != 0 && status != 0 && status != 2 {
        return 0;
    }
    let idle = has_resume == 0 && status == 0;
    if has_resume == 0 && !idle {
        if status != 1 || has_flags != 0 {
            return 0;
        }
        if is_tool == 0 {
            if started == 0 || fresh == 0 {
                return 0;
            }
            if goal_checked == 0 {
                return 2;
            }
            if goal_active == 0 {
                return 0;
            }
        }
    }
    1
}

/// Continue gate for the idle path: the snapshot must not have changed, and
/// an idle target must still be idle-contactable (a last completed turn and
/// not busy) at claim/reserve time.
#[no_mangle]
pub extern "C" fn huddle_gate_idle(changed: i32, idle: i32, busy: i32, has_turn: i32) -> i32 {
    if changed != 0 {
        return 0;
    }
    if idle != 0 && (busy != 0 || has_turn == 0) {
        return 0;
    }
    1
}

// Each call advances a claimed mailbox by one host operation. Facts are
// sampled again after I/O. A receipt is authoritative even if the job
// changed while the transcript was being read.
const CLAIMED: i32 = 0;
const SCAN: i32 = 1;
const RECONCILE: i32 = 2;
const DEDUP: i32 = 3;
const RESERVE: i32 = 4;
const INJECT: i32 = 5;
const CHECK_TURN: i32 = 6;
const RESERVE_START: i32 = 7;
const START: i32 = 8;
const WOKEN: i32 = 9;
const RELEASE: i32 = 10;

#[no_mangle]
pub extern "C" fn huddle_claim_action(
    after: i32,
    positive: i32,
    changed: i32,
    busy: i32,
    has_turn: i32,
    uncertain: i32,
    fresh: i32,
    text: i32,
) -> i32 {
    match after {
        SCAN if positive != 0 => return RECONCILE,
        DEDUP if positive != 0 => return WOKEN,
        RESERVE | INJECT | CHECK_TURN | RESERVE_START if positive == 0 => return RELEASE,
        _ => {}
    }
    if changed != 0 || busy != 0 {
        return RELEASE;
    }
    match after {
        CLAIMED if uncertain != 0 => SCAN,
        CLAIMED | SCAN if has_turn != 0 && fresh == 0 => DEDUP,
        CLAIMED | SCAN | DEDUP if has_turn != 0 || uncertain != 0 => RESERVE,
        CLAIMED | SCAN | DEDUP | RESERVE if text != 0 => INJECT,
        // Tool boundaries and native resumes never start a model turn.
        RESERVE | INJECT if has_turn != 0 => CHECK_TURN,
        CHECK_TURN => RESERVE_START,
        RESERVE_START => START,
        _ => RELEASE,
    }
}

const PI_OFFER: i32 = 11;
const PI_REDEEM: i32 = 12;
const PI_CONFIRM: i32 = 13;
const PI_MISSED: i32 = 14;
const PI_FAILED: i32 = 15;
const PI_RETRY: i32 = 16;
const PI_PROBE: i32 = 17;
const PI_DELIVER: i32 = 18;

#[no_mangle]
pub extern "C" fn huddle_pi_action(
    after: i32,
    changed: i32,
    completed: i32,
    busy: i32,
    history: i32,
    text: i32,
    positive: i32,
) -> i32 {
    match after {
        PI_FAILED if changed == 0 => PI_RETRY,
        PI_FAILED => RELEASE,
        SCAN if positive != 0 => RECONCILE,
        // The native session may already be running after redemption.
        PI_OFFER if positive != 0 => PI_CONFIRM,
        PI_OFFER => PI_MISSED,
        _ if changed != 0 || completed == 0 || busy != 0 => RELEASE,
        PI_PROBE => CLAIMED,
        CLAIMED if history != 0 => SCAN,
        CLAIMED | SCAN if text != 0 => PI_OFFER,
        PI_REDEEM => RESERVE,
        RESERVE if positive != 0 => PI_DELIVER,
        _ => RELEASE,
    }
}

/// Idle-contact gate for explicit invitations: 0 = cannot contact, 1 =
/// contactable now (Pi completed), 2 = probe the last turn first (Codex
/// idle-turn check). Closed, unavailable (manual stop/approval included)
/// and busy hosts are never contacted.
#[no_mangle]
pub extern "C" fn huddle_contact_gate(
    closed: i32,
    available: i32,
    busy: i32,
    pi_matches: i32,
    pi_completed: i32,
) -> i32 {
    if closed != 0 || available == 0 || busy != 0 {
        return 0;
    }
    if pi_matches != 0 {
        return if pi_completed != 0 { 1 } else { 0 };
    }
    2
}

/// Final idle-contact check after the probe: still contactable and a
/// completed idle turn was actually found.
#[no_mangle]
pub extern "C" fn huddle_contact_ready(
    closed: i32,
    available: i32,
    busy: i32,
    has_turn: i32,
) -> i32 {
    if closed == 0 && available != 0 && busy == 0 && has_turn != 0 {
        1
    } else {
        0
    }
}

/// Halving budget for derived cross-node asks (e.g. 16 -> 8 -> 4 -> 2 -> 1 -> 0).
/// Callers reject forwarding when the returned budget is <= 0.
#[no_mangle]
pub extern "C" fn huddle_next_budget(parent_budget: i32) -> i32 {
    if parent_budget <= 0 {
        0
    } else {
        parent_budget / 2
    }
}

/// Blind-round unlock gate: returns 1 only when there is at least one
/// participant and every participant has submitted an answer.
#[no_mangle]
pub extern "C" fn huddle_blind_reveal_ready(total_participants: i32, submitted_count: i32) -> i32 {
    if total_participants > 0 && submitted_count >= total_participants {
        1
    } else {
        0
    }
}

/// Room auto-review trigger gate: returns 1 only when there is at least one
/// task, every task is done, and no review cycle has been claimed yet.
#[no_mangle]
pub extern "C" fn huddle_room_review_ready(
    total_tasks: i32,
    done_tasks: i32,
    already_reviewing: i32,
) -> i32 {
    if total_tasks > 0 && done_tasks >= total_tasks && already_reviewing == 0 {
        1
    } else {
        0
    }
}

/// Batch approval scope gate. `requested_scope`: 0 = once, 1 = turn, 2 = group.
/// Dangerous commands or out-of-bounds paths always force `once` (0).
#[no_mangle]
pub extern "C" fn huddle_approval_scope_allowed(
    requested_scope: i32,
    is_dangerous_cmd: i32,
    is_out_of_bounds: i32,
) -> i32 {
    if is_dangerous_cmd != 0 || is_out_of_bounds != 0 {
        return 0;
    }
    match requested_scope {
        1 => 1,
        2 => 2,
        _ => 0,
    }
}
