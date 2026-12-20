//! Session status convergence policy for `SessionManager.currentThreadStatus`.
//!
//! The host owns event/store queries, Maps/Sets, RPC single-flight, deadlines
//! and every side effect. Only scalar facts cross the WASM boundary; the
//! precedence rules live here: lifecycle vs persisted row, backend
//! disagreement, a stale status read that must not end a newer turn, AGY
//! live/native/expiry merging, Pi offline terminal rows and the active-goal
//! recovery probe.
//!
//! Status codes: 0 idle, 1 running, 2 completed, 3 error, 4 interrupted.

const IDLE: i32 = 0;
const RUNNING: i32 = 1;
const COMPLETED: i32 = 2;
const ERROR: i32 = 3;
const INTERRUPTED: i32 = 4;

const STATUS_MASK: i32 = 7;

const HISTORY_PI_REFRESH: i32 = 1 << 3;

const PREPARE_PROBE: i32 = 1 << 3;
const PREPARE_RECORDED_TERMINAL: i32 = 1 << 4;
const PREPARE_GOAL_GATE: i32 = 1 << 5;

const RESOLVE_OBSERVE_APPROVAL: i32 = 1 << 3;
const RESOLVE_CLEAR_TRACKED: i32 = 1 << 4;
const RESOLVE_CLEAR_ACTIVE_THREADS: i32 = 1 << 5;
const RESOLVE_PERSIST_ERROR: i32 = 1 << 6;
const RESOLVE_PUBLISH_ERROR: i32 = 1 << 7;
const RESOLVE_PERSIST_INTERRUPTED: i32 = 1 << 8;
const RESOLVE_PUBLISH_INTERRUPTED: i32 = 1 << 9;

fn terminal(status: i32) -> bool {
    status == COMPLETED || status == ERROR || status == INTERRUPTED
}

/// Select the lifecycle-derived status before any backend probe. Bit 3 tells
/// the host to refresh a Pi row from SQLite while its gateway cache still says
/// running.
#[no_mangle]
pub extern "C" fn session_status_history(
    has_lifecycle: i32,
    lifecycle_started: i32,
    lifecycle_status: i32,
    saved_present: i32,
    saved_status: i32,
    owns_thread: i32,
    pi_agent: i32,
) -> i32 {
    let saved = if saved_present != 0 {
        saved_status
    } else if owns_thread != 0 {
        RUNNING
    } else {
        IDLE
    };
    let historical = if has_lifecycle != 0 {
        if lifecycle_started != 0 {
            RUNNING
        } else {
            lifecycle_status
        }
    } else {
        saved
    };
    let refresh = if pi_agent != 0 && historical == RUNNING {
        HISTORY_PI_REFRESH
    } else {
        0
    };
    (historical & STATUS_MASK) | refresh
}

/// Compute the pre-probe fallback. `lifecycle_created_ms` and
/// `saved_updated_ms` may be NaN when missing, matching JS comparisons.
///
/// Result bits: 0..2 fallback status, bit 3 probe the Codex backend, bit 4 a
/// persisted terminal row covers the lifecycle event, bit 5 an active Codex
/// goal is the only remaining reason to probe (host reruns with goal_active=1).
#[no_mangle]
pub extern "C" fn session_status_prepare(
    historical_status: i32,
    lifecycle_created_ms: f64,
    saved_present: i32,
    saved_status: i32,
    saved_updated_ms: f64,
    tracked: i32,
    owns_thread: i32,
    codex_agent: i32,
    refresh_backend: i32,
    goal_active: i32,
) -> i32 {
    let saved_now = if saved_present != 0 {
        saved_status
    } else if owns_thread != 0 {
        RUNNING
    } else {
        IDLE
    };
    let recorded_terminal =
        saved_present != 0 && terminal(saved_status) && saved_updated_ms >= lifecycle_created_ms;
    let fallback = if tracked != 0 {
        saved_now
    } else if recorded_terminal {
        saved_status
    } else {
        historical_status
    };
    let fallback = fallback & STATUS_MASK;
    // An active goal can hide a live continuation turn behind any terminal
    // fallback (a restart loses the tracked turn and its turn.started), so
    // every terminal fallback earns the backend probe when the goal is live.
    let goal_terminal = fallback == COMPLETED || fallback == INTERRUPTED || fallback == ERROR;
    let probe = refresh_backend != 0
        && codex_agent != 0
        && (historical_status == RUNNING
            || tracked != 0
            || (goal_active != 0 && goal_terminal));
    let goal_gate = refresh_backend != 0
        && codex_agent != 0
        && goal_active == 0
        && historical_status != RUNNING
        && tracked == 0
        && goal_terminal;
    let mut result = fallback;
    if probe {
        result |= PREPARE_PROBE;
    }
    if recorded_terminal {
        result |= PREPARE_RECORDED_TERMINAL;
    }
    if goal_gate {
        result |= PREPARE_GOAL_GATE;
    }
    result
}

/// Resolve the backend status read against the starting/tracked/lifecycle
/// state captured before it. A live notification can move any of those while
/// the read is in flight; the saved/current facts then win so a late reply for
/// an older turn cannot end a newer one.
///
/// backend: 1 active, 2 idle, 3 notLoaded, 4 systemError, 0 unknown/missing.
/// Result bits: 0..2 final status; bit 3 observe approval wait; bit 4 clear
/// tracked turn; bit 5 clear active thread registration; bit 6 persist error;
/// bit 7 publish completed error; bit 8 persist interrupted; bit 9 publish
/// completed interrupted.
#[no_mangle]
pub extern "C" fn session_status_resolve(
    starting: i32,
    tracked_changed: i32,
    lifecycle_changed: i32,
    has_latest: i32,
    latest_started: i32,
    latest_status: i32,
    saved_present: i32,
    saved_status: i32,
    owns_thread: i32,
    fallback: i32,
    backend: i32,
    tracked: i32,
    lifecycle_started: i32,
    recorded_terminal: i32,
    saved_original_status: i32,
    latest_completion_matches: i32,
) -> i32 {
    let saved_now = if saved_present != 0 {
        saved_status
    } else if owns_thread != 0 {
        RUNNING
    } else {
        IDLE
    };
    if starting != 0 || tracked_changed != 0 {
        return saved_now & STATUS_MASK;
    }
    if lifecycle_changed != 0 {
        let status = if has_latest != 0 {
            if latest_started != 0 {
                RUNNING
            } else {
                latest_status
            }
        } else {
            saved_now
        };
        return status & STATUS_MASK;
    }
    let fallback = fallback & STATUS_MASK;
    if backend == 1 {
        return RUNNING | RESOLVE_OBSERVE_APPROVAL;
    }
    if backend != 2 && backend != 3 && backend != 4 {
        return fallback | RESOLVE_OBSERVE_APPROVAL;
    }
    let mut result = RESOLVE_OBSERVE_APPROVAL | RESOLVE_CLEAR_TRACKED;
    if backend == 3 {
        result |= RESOLVE_CLEAR_ACTIVE_THREADS;
    }
    if backend == 4 {
        result |= RESOLVE_PERSIST_ERROR;
        if tracked != 0 || lifecycle_started != 0 {
            result |= RESOLVE_PUBLISH_ERROR;
        }
        return result | ERROR;
    }
    if latest_completion_matches != 0 {
        return result | (latest_status & STATUS_MASK);
    }
    if recorded_terminal != 0 {
        return result | (saved_original_status & STATUS_MASK);
    }
    // A completed fallback probed only for an active goal must stay
    // completed when the backend has no live turn (idle between goal
    // rounds, or not loaded after a restart); never interrupt it.
    if fallback == COMPLETED {
        return result | COMPLETED;
    }
    result |= RESOLVE_PERSIST_INTERRUPTED | RESOLVE_PUBLISH_INTERRUPTED;
    result | INTERRUPTED
}

/// Resolve the AGY desktop branch after the native index and live host probes
/// raced under the status deadline. live: 1 running, 0 not running, -1
/// unknown/unavailable. Native and saved statuses use the status codes above.
#[no_mangle]
pub extern "C" fn agy_session_status(
    live: i32,
    owns: i32,
    starting: i32,
    native_present: i32,
    native_status: i32,
    saved_present: i32,
    saved_status: i32,
    now_ms: f64,
    saved_updated_ms: f64,
) -> i32 {
    if live == 1 || owns != 0 || starting != 0 {
        return RUNNING;
    }
    if live == 0 {
        return if native_present != 0 && native_status != RUNNING {
            native_status
        } else {
            IDLE
        };
    }
    if native_present != 0 && native_status == RUNNING {
        return RUNNING;
    }
    // A just-accepted desktop send flips the summaries row moments later; the
    // fresh receipt keeps the turn running until then. An old running record
    // with no live native row (deleted conversation) must not survive it.
    if saved_present != 0
        && saved_status == RUNNING
        && (now_ms - saved_updated_ms) < 120000.0
    {
        return RUNNING;
    }
    if native_present != 0 {
        return native_status;
    }
    if saved_present != 0 && saved_status != RUNNING {
        return saved_status;
    }
    IDLE
}
