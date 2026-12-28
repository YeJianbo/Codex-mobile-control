//! Synchronous multi-dimensional concurrency admission policy for
//! `services/concurrencyScheduler.ts`. Only scalar counts and limits cross
//! the WASM boundary; model/harness matching and error copy stay in the host.

const BLOCK_GLOBAL: i32 = 1 << 0;
const BLOCK_PER_PARENT: i32 = 1 << 1;
const BLOCK_PI_PER_PARENT: i32 = 1 << 2;
const BLOCK_PER_HARNESS: i32 = 1 << 3;
const BLOCK_PER_MODEL: i32 = 1 << 4;
const BLOCK_SHARED_GROUP: i32 = 1 << 5;

/// Evaluates harness-level dimensions in one call.
/// Returns a bitmask (0 = admitted):
///   bit 0: globalMax
///   bit 1: perParentMax
///   bit 2: piPerParentMax (when `is_pi != 0`)
///   bit 3: perHarnessMax
#[no_mangle]
pub extern "C" fn concurrency_harness_gate(
    active_total: i32,
    global_max: i32,
    active_parent: i32,
    per_parent_max: i32,
    is_pi: i32,
    active_parent_pi: i32,
    pi_parent_max: i32,
    active_harness: i32,
    per_harness_max: i32,
) -> i32 {
    let mut mask = 0;
    if active_total >= global_max {
        mask |= BLOCK_GLOBAL;
    }
    if active_parent >= per_parent_max {
        mask |= BLOCK_PER_PARENT;
    }
    if is_pi != 0 && active_parent_pi >= pi_parent_max {
        mask |= BLOCK_PI_PER_PARENT;
    }
    if active_harness >= per_harness_max {
        mask |= BLOCK_PER_HARNESS;
    }
    mask
}

/// Evaluates one per-model limit (returns `BLOCK_PER_MODEL` when saturated).
#[no_mangle]
pub extern "C" fn concurrency_model_gate(active_model: i32, per_model_max: i32) -> i32 {
    if per_model_max > 0 && active_model >= per_model_max {
        BLOCK_PER_MODEL
    } else {
        0
    }
}

/// Evaluates one shared-quota group limit (returns `BLOCK_SHARED_GROUP` when saturated).
#[no_mangle]
pub extern "C" fn concurrency_shared_group_gate(active_group: i32, group_max: i32) -> i32 {
    if group_max > 0 && active_group >= group_max {
        BLOCK_SHARED_GROUP
    } else {
        0
    }
}

/// Queue admission gate: returns 1 when another task may enter the durable queue.
#[no_mangle]
pub extern "C" fn concurrency_queue_admit(queued_count: i32, max_queue: i32) -> i32 {
    if max_queue > 0 && queued_count < max_queue {
        1
    } else {
        0
    }
}
