//! Classify the host's transport observations before choosing a recovery.
//! The host keeps the error text, affected paths and authorized model names.
const UNKNOWN: i32 = 0;
const PERMISSION: i32 = 1;
const CONFIG: i32 = 2;
const EFFECT: i32 = 3;
const LIMITED: i32 = 4;
const OCCUPIED: i32 = 5;
const NOT_STARTED: i32 = 6;
const UNCERTAIN: i32 = 7;
const TRANSIENT: i32 = 8;

const BEFORE: i32 = 1;
const IN_FLIGHT: i32 = 2;
const AFTER_EFFECT: i32 = 3;
const UNCONFIRMED: i32 = 4;

#[no_mangle]
pub extern "C" fn dispatch_backoff(attempt: f64, base: f64, cap: f64) -> f64 {
    // IEEE-754 powers of two are exact through exponent 1023. Keep the
    // original multiplication order, including zero times infinity.
    let factor = if attempt >= 1024.0 {
        f64::INFINITY
    } else {
        f64::from_bits(((attempt as u64) + 1023) << 52)
    };
    let delay = base * factor;
    if delay.is_nan() || cap.is_nan() {
        f64::NAN
    } else {
        cap.min(delay)
    }
}

#[no_mangle]
pub extern "C" fn dispatch_retry_after(value: f64, bare: i32, cap: f64) -> f64 {
    // Only bare numeric Retry-After values use the seconds/ms convention.
    let ms = if bare != 0 && value < 1000.0 { value * 1000.0 } else { value };
    if ms.is_nan() { ms } else if ms < 0.0 { 0.0 } else { cap.min(ms) }
}

// 0 classify failure, 1 observe the original request, 2 surface the error,
// 3 proven before submission. A transport error cannot overrule a receipt.
#[no_mangle]
pub extern "C" fn dispatch_receipt(
    lookup_failed: i32,
    has_receipt: i32,
    failed: i32,
    before_submit: i32,
    pi: i32,
    zcode: i32,
    followup_or_auto: i32,
    not_started_error: i32,
) -> i32 {
    if lookup_failed != 0 || (has_receipt != 0 && failed == 0) {
        return 1;
    }
    if failed != 0 && before_submit != 0 {
        return 3;
    }
    if pi != 0 || zcode != 0 {
        let needs_proof = pi != 0 || followup_or_auto != 0;
        if has_receipt != 0 || (needs_proof && not_started_error == 0) {
            return 2;
        }
    }
    0
}

#[no_mangle]
pub extern "C" fn dispatch_failure_kind(
    permission: i32,
    config: i32,
    effects: i32,
    limited: i32,
    occupied: i32,
    not_started: i32,
    uncertain: i32,
    transient: i32,
) -> i32 {
    if permission != 0 {
        PERMISSION
    } else if config != 0 {
        CONFIG
    } else if effects != 0 {
        EFFECT
    } else if limited != 0 {
        LIMITED
    } else if occupied != 0 {
        OCCUPIED
    } else if not_started != 0 {
        NOT_STARTED
    } else if uncertain != 0 {
        UNCERTAIN
    } else if transient != 0 {
        TRANSIENT
    } else {
        UNKNOWN
    }
}

// reported phase 0 means absent. submitted is -1 unknown, 0 no, 1 yes.
#[no_mangle]
pub extern "C" fn dispatch_phase(
    reported: i32,
    submitted: i32,
    effects: i32,
    empty_or_timeout: i32,
    startup: i32,
    uncertain: i32,
    limited: i32,
) -> i32 {
    if effects != 0 {
        return AFTER_EFFECT;
    }
    if reported == BEFORE && submitted == 1 {
        return IN_FLIGHT;
    }
    if reported != 0 {
        return reported;
    }
    if submitted == 1 {
        return if empty_or_timeout != 0 {
            UNCONFIRMED
        } else {
            IN_FLIGHT
        };
    }
    if submitted == 0 || startup != 0 {
        return BEFORE;
    }
    if uncertain == 0 && limited != 0 {
        IN_FLIGHT
    } else {
        UNCONFIRMED
    }
}

#[no_mangle]
pub extern "C" fn dispatch_retryable(kind: i32, phase: i32, uncertain: i32) -> i32 {
    i32::from(
        uncertain == 0
            && !matches!(kind, PERMISSION | CONFIG | EFFECT)
            && (phase == BEFORE || matches!(kind, LIMITED | OCCUPIED)),
    )
}

// Codes map to the dispatch decision and its reason in dispatchRetryPolicy.
// Only an unsubmitted operation can reach same-channel retry or fallback.
#[no_mangle]
pub extern "C" fn dispatch_recovery(
    kind: i32,
    phase: i32,
    invalid: i32,
    attempts: f64,
    budget: f64,
    unavailable: i32,
    has_authorized_fallback: i32,
) -> i32 {
    match (kind, phase) {
        (PERMISSION | CONFIG, _) => 1,
        (EFFECT, _) | (_, AFTER_EFFECT) => 2,
        (LIMITED | OCCUPIED, _) => 3,
        (UNCERTAIN, _) | (_, UNCONFIRMED) => 4,
        (_, IN_FLIGHT) => 5,
        (_, BEFORE) if invalid != 0 => 6,
        (_, BEFORE) if unavailable == 0 && attempts < budget => 7,
        (_, BEFORE) if has_authorized_fallback != 0 => 8,
        _ => 0,
    }
}

// Dispatch machine state: low three bits are the phase ordinal (1 before
// submit, 2 rpc inflight, 3 after effect, 4 uncertain), bit 3 tracks a
// submitted RPC and bit 4 tracks an observed side effect. The host keeps the
// integer and performs I/O; every transition rule lives here.
const STATE_PHASE_MASK: i32 = 7;
const STATE_PHASE_BEFORE: i32 = 1;
const STATE_PHASE_IN_FLIGHT: i32 = 2;
const STATE_PHASE_AFTER_EFFECT: i32 = 3;
const STATE_SUBMITTED: i32 = 8;
const STATE_EFFECTS: i32 = 16;

#[no_mangle]
pub extern "C" fn dispatch_state_init() -> i32 {
    STATE_PHASE_BEFORE
}

// A new attempt resets submission proof while retaining observed side
// effects and therefore the after-effect phase.
#[no_mangle]
pub extern "C" fn dispatch_state_attempt(state: i32) -> i32 {
    let effects = state & STATE_EFFECTS;
    if effects != 0 {
        STATE_PHASE_AFTER_EFFECT | STATE_EFFECTS
    } else {
        STATE_PHASE_BEFORE
    }
}

// Apply failure evidence after a receipt/submit error. Files dominate: a
// side effect proves the request left before-submit; otherwise a receipt
// proves submission without inventing an after-effect verdict.
#[no_mangle]
pub extern "C" fn dispatch_state_evidence(state: i32, has_files: i32, has_receipt: i32) -> i32 {
    let effects = state & STATE_EFFECTS;
    if has_files != 0 {
        STATE_PHASE_AFTER_EFFECT | STATE_SUBMITTED | STATE_EFFECTS
    } else if has_receipt != 0 {
        let phase = if effects != 0 {
            STATE_PHASE_AFTER_EFFECT
        } else {
            STATE_PHASE_IN_FLIGHT
        };
        phase | STATE_SUBMITTED | effects
    } else {
        state
    }
}

#[no_mangle]
pub extern "C" fn dispatch_state_phase(state: i32) -> i32 {
    state & STATE_PHASE_MASK
}

#[no_mangle]
pub extern "C" fn dispatch_state_submitted(state: i32) -> i32 {
    i32::from(state & STATE_SUBMITTED != 0)
}

#[no_mangle]
pub extern "C" fn dispatch_state_effects(state: i32) -> i32 {
    i32::from(state & STATE_EFFECTS != 0)
}

// Decide how the dispatch loop continues after one recovery action. Action
// codes are the RetryAction ordinal used by the host (1 retry_same, 2
// switch_fallback, 3 backoff_queue, 4 probe_original, 5 resume_original,
// 6 escalate, 7 fail). The packed plan is:
//   bits 0..2 control: 0 fail/throw, 1 stop and leave the round to the
//                      late-result read, 2 retry_same, 3 switch_fallback,
//                      4 backoff_queue
//   bits 3..5 attempts used by the next attempt (0..7)
//   bit 6 rotate the request id before retrying the same model
//   bit 7 rotate the model/request for an authorized fallback
// This owns retry-budget rejection and the actions that need rotation;
// the host only performs the returned I/O and async post-checks.
#[no_mangle]
pub extern "C" fn dispatch_retry_plan(
    action: i32,
    attempts_used: i32,
    max_retries: i32,
    has_fallback: i32,
    rate_limited: i32,
) -> i32 {
    let attempts = attempts_used.max(0);
    let budget = max_retries.max(0);
    match action {
        1 => {
            if attempts < budget {
                2 | ((attempts + 1).min(7) << 3)
            } else {
                0
            }
        }
        2 => {
            if has_fallback != 0 {
                3 | (1 << 7)
            } else {
                0
            }
        }
        3 => {
            if attempts < budget {
                let rotate = if rate_limited != 0 { 1 << 6 } else { 0 };
                4 | ((attempts + 1).min(7) << 3) | rotate
            } else {
                0
            }
        }
        4 | 5 => 1,
        _ => 0,
    }
}

// Wait before the next attempt: same-channel retries wait 250ms only when
// the failure was proven before submit; rate-limit/occupied backoff uses the
// explicit delay or its 1s default, capped at 5 minutes. A negative or NaN
// value maps to no wait.
#[no_mangle]
pub extern "C" fn dispatch_retry_wait_ms(
    control: i32,
    proven_before_submit: i32,
    delay_ms: f64,
    retry_after_ms: f64,
) -> f64 {
    if control == 2 {
        return if proven_before_submit != 0 { 250.0 } else { 0.0 };
    }
    if control == 4 {
        let chosen = if !delay_ms.is_nan() {
            delay_ms
        } else if !retry_after_ms.is_nan() {
            retry_after_ms
        } else {
            1000.0
        };
        return chosen.max(0.0).min(300_000.0);
    }
    0.0
}

// Failure rollback after the submit loop throws. Bits: 1 write the failed
// marker (open and no receipt), 2 release the batch leases if the host write
// confirms this is still the latest round. The host owns the receipt lookup,
// the write and the async latest check.
#[no_mangle]
pub extern "C" fn dispatch_failure_plan(open: i32, has_receipt: i32, has_batch: i32) -> i32 {
    if open == 0 || has_receipt != 0 {
        0
    } else if has_batch != 0 {
        3
    } else {
        1
    }
}

// Late-result finalization after the submit loop exits. Bits: 1 handle the
// late read (not closed), 2 inject the workflow wake on an accepted receipt,
// 4 bind the receipt thread when present, 8 release the failed in-flight
// dispatch marker. The host performs the corresponding async I/O in order.
#[no_mangle]
pub extern "C" fn dispatch_late_plan(
    open: i32,
    workflow_mail: i32,
    receipt_accepted: i32,
    receipt_failed: i32,
    has_receipt_thread: i32,
) -> i32 {
    if open == 0 {
        return 0;
    }
    let mut plan = 1;
    if workflow_mail != 0 && receipt_accepted != 0 {
        plan |= 2;
    }
    if has_receipt_thread != 0 {
        plan |= 4;
    }
    if receipt_failed != 0 {
        plan |= 8;
    }
    plan
}
