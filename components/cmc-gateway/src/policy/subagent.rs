//! Subagent delegation-policy decisions for `services/subagentPolicy.ts`.
//! The host keeps path canonicalization, file I/O, string classification,
//! and error texts; only integer codes and boolean facts cross into WASM.
//! A child may never widen the parent, merges keep the narrower side, and
//! unrecognized inputs fail toward the narrower outcome.

const APPROVAL_ASK: i32 = 0;
const APPROVAL_AUTO: i32 = 1;
const APPROVAL_FULL: i32 = 2;

const SANDBOX_FULL: i32 = 1;
const SANDBOX_READ_ONLY: i32 = 2;
const SANDBOX_WORKSPACE: i32 = 3;

const NATIVE_APPROVAL_NEVER: i32 = 1;
const NATIVE_APPROVAL_ON_REQUEST: i32 = 2;

const READ_ONLY_TRUE: i32 = 1;
const READ_ONLY_FALSE: i32 = 2;

const AGENT_PI: i32 = 1;
const AGENT_CODEX: i32 = 2;
const AGENT_MEDIATED: i32 = 3;

/// `narrowSubagentPolicy` gate over valid ranks (ask 0, auto 1, full 2;
/// an absent request approval arrives as rank 0 and never exceeds).
/// Bits 0..1: 0 proceed, 1 approval exceeds parent, 2 read-only widening
/// asked. Bit 2 (4) is the resulting readOnly. Read-only code: 0 unset,
/// 1 true, 2 false.
#[no_mangle]
pub extern "C" fn subagent_narrow_decision(
    parent_rank: i32,
    request_rank: i32,
    parent_read_only: i32,
    request_read_only_code: i32,
) -> i32 {
    if request_rank > parent_rank {
        return 1;
    }
    if parent_read_only == 1 && request_read_only_code == READ_ONLY_FALSE {
        return 2;
    }
    if parent_read_only == 1 || request_read_only_code == READ_ONLY_TRUE {
        4
    } else {
        0
    }
}

/// `intersectSubagentPolicies` decision. Bit 0 (1) = both sides bind
/// different Gemini workspaces (merge refused). Bit 2 (4) = readOnly
/// result. Bit 3 (8) selects the approval side: set = right, clear =
/// left; the narrower rank wins, a tie keeps the left.
#[no_mangle]
pub extern "C" fn subagent_intersect_decision(
    left_read_only: i32,
    right_read_only: i32,
    left_rank: i32,
    right_rank: i32,
    gemini_conflict: i32,
) -> i32 {
    if gemini_conflict == 1 {
        return 1;
    }
    let mut result = 0;
    if left_read_only == 1 || right_read_only == 1 {
        result |= 4;
    }
    if left_rank > right_rank {
        result |= 8;
    }
    result
}

/// `isScopedPolicy`: a policy restricts writes when it is read-only or its
/// writable-paths allowlist is anything other than unrestricted (null).
#[no_mangle]
pub extern "C" fn subagent_is_scoped(read_only: i32, writable_present: i32) -> i32 {
    if read_only == 1 || writable_present == 1 {
        1
    } else {
        0
    }
}

/// `policyFromNative` mapping. Sandbox: 1 full, 2 read-only, 3 workspace,
/// else no policy (0). Native approval: 1 `never`, 2 `on-request`, else
/// other. Result bits 0..1 = sandbox kind, bits 2..3 = approval
/// (0 ask, 1 auto, 2 full); `never` > auto reviewer > unrestricted
/// (full sandbox + on-request + disabled/absent profile).
#[no_mangle]
pub extern "C" fn subagent_native_policy(
    sandbox_code: i32,
    native_approval_code: i32,
    reviewer_auto: i32,
    profile_disabled_or_absent: i32,
) -> i32 {
    if !matches!(sandbox_code, SANDBOX_FULL | SANDBOX_READ_ONLY | SANDBOX_WORKSPACE) {
        return 0;
    }
    let unrestricted = sandbox_code == SANDBOX_FULL
        && native_approval_code == NATIVE_APPROVAL_ON_REQUEST
        && profile_disabled_or_absent == 1;
    let approval = if native_approval_code == NATIVE_APPROVAL_NEVER {
        APPROVAL_FULL
    } else if reviewer_auto == 1 {
        APPROVAL_AUTO
    } else if unrestricted {
        APPROVAL_FULL
    } else {
        APPROVAL_ASK
    };
    sandbox_code | (approval << 2)
}

/// `assertDispatchScopeAllowsPolicy` gate: 1 = `full-only` scope plus any
/// narrowing it cannot enforce (read-only, allowlist, non-full approval).
#[no_mangle]
pub extern "C" fn subagent_full_only_gate(
    scope_full_only: i32,
    read_only: i32,
    writable_present: i32,
    approval_full: i32,
) -> i32 {
    if scope_full_only == 1 && (read_only == 1 || writable_present == 1 || approval_full != 1) {
        1
    } else {
        0
    }
}

/// `assertSubagentCapability` decision. Agent: 1 Pi, 2 Codex, 3 mediated,
/// 0 other. Returns 0 allow, 1 Pi remote subpath allowlist, 2 Pi remote
/// empty range, 3 Pi remote source without binding, 4 Pi empty range,
/// 5 Pi unscoped non-full, 6 Codex file scope, 7 full-only refusal,
/// 8 unmediated harness without a full unscoped grant.
#[no_mangle]
pub extern "C" fn subagent_capability(
    agent_code: i32,
    has_gemini_workspace: i32,
    writable_present: i32,
    writable_len: i32,
    writable_single_is_workspace: i32,
    read_only: i32,
    approval_full: i32,
    source_has_gemini_remote: i32,
    scope_full_only: i32,
) -> i32 {
    if agent_code == AGENT_PI {
        if has_gemini_workspace == 1 {
            if writable_present == 1 && writable_len > 0 && writable_single_is_workspace != 1 {
                return 1;
            }
            if writable_present == 1 && writable_len == 0 && read_only != 1 {
                return 2;
            }
            return 0;
        }
        if source_has_gemini_remote == 1 {
            return 3;
        }
        if read_only == 1 {
            return 0;
        }
        if writable_present == 1 {
            if writable_len == 0 {
                return 4;
            }
            return 0;
        }
        if approval_full != 1 {
            return 5;
        }
        return 0;
    }
    if agent_code == AGENT_CODEX {
        if writable_present == 1 && read_only != 1 {
            return 6;
        }
        return 0;
    }
    if subagent_full_only_gate(scope_full_only, read_only, writable_present, approval_full) != 0 {
        return 7;
    }
    if agent_code != AGENT_MEDIATED && (approval_full != 1 || read_only == 1 || writable_present == 1) {
        return 8;
    }
    0
}

/// `nativeSubagentAccess` bits: 1 = approvalPolicy `never`, 2 = reviewer
/// `auto_review`, 4 = read-only sandbox.
#[no_mangle]
pub extern "C" fn subagent_native_access(read_only: i32, approval_code: i32) -> i32 {
    let mut result = 0;
    if read_only == 1 || approval_code == APPROVAL_FULL {
        result |= 1;
    }
    if approval_code == APPROVAL_AUTO {
        result |= 2;
    }
    if read_only == 1 {
        result |= 4;
    }
    result
}

/// Five-tier Hive seat permission mapping.
/// `tier_code`: 0=ask, 1=plan, 2=readonly, 3=auto_edit, 4=full.
/// Returns -1 for unknown tier; otherwise bit-packed descriptor:
///   bits 0..1: approval (0=ask, 1=auto, 2=full)
///   bit 2 (4): readOnly
///   bit 3 (8): planOnly
///   bit 4 (16): scopedWorkspaceWrite
#[no_mangle]
pub extern "C" fn huddle_seat_tier_policy(tier_code: i32) -> i32 {
    match tier_code {
        // ask: interactive approval, workspace write allowed after confirm
        0 => APPROVAL_ASK | 16,
        // plan: read-only planning mode, no writes
        1 => APPROVAL_ASK | 4 | 8,
        // readonly: strictly read-only, no writes
        2 => APPROVAL_AUTO | 4,
        // auto_edit: auto-approve scoped workspace edits
        3 => APPROVAL_AUTO | 16,
        // full: unrestricted full access
        4 => APPROVAL_FULL,
        _ => -1,
    }
}

// Single-round wake protocol. The host owns the claim token and message body.
// A round can move from active to idle during the pending write, and back to
// active during claim. Never reuse a pre-await decision to authorize enqueue.
const IGNORE: i32 = 0;
const CONSUME: i32 = 1;
const STAMP_PENDING: i32 = 2;
const PUBLISH: i32 = 3;
const PUBLISH_AND_CLAIM: i32 = 4;
const CLAIM: i32 = 5;
const RELEASE: i32 = 6;
const ENQUEUE: i32 = 7;

#[no_mangle]
pub extern "C" fn parent_receipt_action(
    phase: i32, current: i32, enabled: i32, occupied: i32, settled: i32,
    stopped: i32, active: i32, urgent: i32, pending_ms: f64, timeout_ms: f64,
) -> i32 {
    // 0 header, 1 pending stamp confirmed, 2 final live claim check.
    // occupied means a local contender at entry, or a foreign claim at commit.
    if current == 0 || enabled == 0 || occupied != 0 || settled != 0 || stopped != 0 {
        if phase == 2 {
            return RELEASE;
        }
        if phase == 0 && current != 0 && enabled != 0 && occupied == 0 && settled == 0 {
            return CONSUME;
        }
        return IGNORE;
    }
    let due = pending_ms >= timeout_ms;
    let can_queue = active == 0 || urgent != 0 || due;
    match phase {
        2 if can_queue => ENQUEUE,
        2 => RELEASE,
        0 if active == 0 => CLAIM,
        0 if !pending_ms.is_finite() => STAMP_PENDING,
        0 | 1 if phase == 1 || due => {
            if can_queue { PUBLISH_AND_CLAIM } else { PUBLISH }
        }
        0 if can_queue => CLAIM,
        _ => IGNORE,
    }
}

// One transition table for a partial fatal alert and a completed barrier.
// Durable membership, ACK and claim ownership stay in batch_barrier.rs.
#[no_mangle]
pub extern "C" fn parent_barrier_action(
    phase: i32, deliverable: i32, was_active: i32, active: i32,
    passive_barrier: i32, urgent: i32, pending_ms: f64, timeout_ms: f64,
) -> i32 {
    const PROCEED: i32 = 1;
    const DEFER: i32 = 2;
    const WITHDRAW_AND_DEFER: i32 = 3;
    match phase {
        // Revisit a persisted unread barrier only when eligible.
        0 if active != 0 && deliverable != 0 && (passive_barrier != 0 || pending_ms < timeout_ms) => IGNORE,
        0 => PROCEED,
        // An urgent partial alert is still idle-only.
        1 if deliverable != 0 && active == 0 && urgent != 0 => PROCEED,
        1 => IGNORE,
        // An idle claim that raced a new turn must go through settlement again.
        2 if deliverable == 0 || (was_active == 0 && active != 0 && (passive_barrier != 0 || urgent == 0)) => DEFER,
        3 if deliverable == 0 => WITHDRAW_AND_DEFER,
        2 | 3 => PROCEED,
        _ => IGNORE,
    }
}
