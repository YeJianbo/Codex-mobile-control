//! Synchronous DAG decisions. Keep the order of dependency modes in sync
//! with DAG_DEPENDENCY_MODES. IDs and artifact contents stay with the host.
const ALL_SUCCESS: i32 = 0;
const ALL_SETTLED: i32 = 1;
const ANY_SUCCESS: i32 = 2;
const ARTIFACT_READY: i32 = 3;
const MANUAL: i32 = 4;

const READY: i32 = 0;
const WAIT: i32 = 1;
const WAIT_MANUAL: i32 = 2;
const FAILED: i32 = 3;
const UNREACHABLE: i32 = 4;
const RUNNING: i32 = 5;
const FINISHED: i32 = 6;

// Counts are disjoint. A failed terminal predecessor is a direct cause,
// whereas a predecessor that could never run propagates unreachability.
#[no_mangle]
pub extern "C" fn dag_readiness(
    state: i32,
    mode: i32,
    completed: i32,
    failed: i32,
    blocked: i32,
    pending: i32,
    required: i32,
    missing: i32,
    approved: i32,
) -> i32 {
    if state == 1 {
        return RUNNING;
    }
    if state == 2 {
        return FINISHED;
    }
    let has_deps = completed + failed + blocked + pending > 0;
    match mode {
        ALL_SETTLED => {
            if pending > 0 {
                WAIT
            } else {
                READY
            }
        }
        ANY_SUCCESS => {
            if completed > 0 {
                READY
            } else if pending > 0 || !has_deps {
                WAIT
            } else if failed > 0 {
                FAILED
            } else {
                UNREACHABLE
            }
        }
        ARTIFACT_READY if required > 0 => {
            if missing == 0 {
                READY
            } else if pending > 0 || !has_deps {
                WAIT
            } else if failed + completed > 0 {
                FAILED
            } else {
                UNREACHABLE
            }
        }
        ALL_SUCCESS | MANUAL | ARTIFACT_READY => {
            if failed > 0 {
                FAILED
            } else if blocked > 0 {
                UNREACHABLE
            } else if mode == MANUAL && (approved == 0 || pending > 0) {
                WAIT_MANUAL
            } else if pending > 0 {
                WAIT
            } else {
                READY
            }
        }
        _ => unreachable!(),
    }
}

// Pick one deterministic node before submitting a batch of ready agents.
// 0 wait for events, 1 execute, 2 dispatch, 3 stranded, 4 finalize.
#[no_mangle]
pub extern "C" fn dag_next(deterministic: i32, agents: i32, queued: i32, running: i32) -> i32 {
    if deterministic != 0 {
        1
    } else if agents > 0 {
        2
    } else if running > 0 {
        0
    } else if queued > 0 {
        3
    } else {
        4
    }
}

// Codes distinguish a missing result (blocked) from a settled failure.
// A successful any_success barrier may run while other results are missing.
#[no_mangle]
pub extern "C" fn dag_barrier(
    mode: i32,
    total: i32,
    missing: i32,
    successes: i32,
    unsettled: i32,
) -> i32 {
    match mode {
        _ if total == 0 => 1,
        ANY_SUCCESS if successes > 0 => 0,
        _ if missing > 0 => 2,
        ANY_SUCCESS => 3,
        ALL_SUCCESS if successes < total => 4,
        ALL_SETTLED if unsettled > 0 => 5,
        ALL_SUCCESS | ALL_SETTLED => 0,
        _ => unreachable!(),
    }
}

#[no_mangle]
pub extern "C" fn dag_fix_limit(candidate: f64, fallback: f64, hard: f64) -> f64 {
    let limit = if candidate >= 0.0 && candidate % 1.0 == 0.0 { candidate } else { fallback };
    limit.min(hard)
}

// 0 blocked, 1 succeeded, 2 bounded repair, 3 exhausted.
#[no_mangle]
pub extern "C" fn dag_fix_action(blocked: i32, success: i32, consumed: f64, limit: f64) -> i32 {
    if blocked != 0 {
        0
    } else if success != 0 {
        1
    } else if consumed < limit {
        2
    } else {
        3
    }
}

// Each low bit denotes a supplied bound, including explicit NaN.
#[no_mangle]
pub extern "C" fn dag_numeric_condition(
    value: f64, mask: i32, gt: f64, gte: f64, lt: f64, lte: f64,
) -> i32 {
    ((mask & 1 == 0 || value > gt)
        && (mask & 2 == 0 || value >= gte)
        && (mask & 4 == 0 || value < lt)
        && (mask & 8 == 0 || value <= lte)) as i32
}

// A timeout wins even if a late exit reports success. A signal or spawn
// error has no exit code and is encoded as NaN by the host.
#[no_mangle]
pub extern "C" fn dag_command(timed_out: i32, exit_code: f64) -> i32 {
    if timed_out != 0 {
        2
    } else {
        (exit_code != 0.0) as i32
    }
}

#[no_mangle]
pub extern "C" fn dag_diff_passes(
    verify: i32,
    fail_outside: i32,
    outside: i32,
    shared: i32,
) -> i32 {
    ((verify == 0 && fail_outside == 0) || (outside == 0 && shared == 0)) as i32
}
