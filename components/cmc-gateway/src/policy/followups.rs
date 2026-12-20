//! Followup queue scheduling policy (pure numeric decisions).
//!
//! The TS queue keeps object identity, Maps/Sets, callbacks, timers and
//! store/host I/O. Every scheduling *decision* — which entry heads a
//! thread, when a thread next wakes, block backoff, retry delays and the
//! internal coalescing deadline — is computed here so TS never re-implements
//! the ordering rules. All parameters and results are plain numbers.
//!
//! Status codes: 0=queued, 1=sending, 2=failed, 3=sent, 4=editing.

// Queue rows are already in stable queue order. The host fills this fixed
// scratch page synchronously, never across an await. Each pair contains
// [flags, ready_at_ms]. No message, attachment or reference crosses the ABI.
const PAGE: usize = 128;
const QUEUED: u32 = 1;
const INTERNAL: u32 = 2;
const WITHDRAWN: u32 = 4;
static mut ROWS: [[f64; 2]; PAGE] = [[0.0; 2]; PAGE];

#[no_mangle]
pub extern "C" fn queue_page_ptr() -> *mut [f64; 2] {
    core::ptr::addr_of_mut!(ROWS).cast()
}

#[no_mangle]
pub extern "C" fn queue_page_len() -> usize {
    PAGE
}

fn scan<T>(count: usize, f: impl FnOnce(&mut [[f64; 2]]) -> T) -> T {
    // SAFETY: the module has private, non-shared memory and no imports.
    // JS cannot run during the call; no borrow escapes this synchronous scan.
    let page = unsafe { &mut *core::ptr::addr_of_mut!(ROWS) };
    f(&mut page[..count])
}

/// Positive one-based index: first ready user row. Negative: first internal
/// row so far; keep looking for a user row even on the next page. Zero: none.
/// Non-ready rows cannot be submitted and are handled by the deadline scan.
#[no_mangle]
pub extern "C" fn queue_scan_head(count: usize, offset: i32, prior: i32, now: f64) -> i32 {
    scan(count, |rows| {
        let mut head = prior;
        for (i, &[flags, at]) in rows.iter().enumerate() {
            let flags = flags as u32;
            if flags & QUEUED == 0 || at > now {
                continue;
            }
            let index = offset + i as i32 + 1;
            if flags & INTERNAL == 0 {
                return index;
            }
            if head == 0 {
                head = -index;
            }
        }
        head
    })
}

/// Reduce the timer across threads and outcome retries. Holding a parent
/// callback never blocks a user entry on the same thread.
#[no_mangle]
pub extern "C" fn queue_scan_wake(
    count: usize, prior: f64, now: f64, blocked: f64, coalesce: f64, held: i32,
) -> f64 {
    scan(count, |rows| {
        let mut earliest = prior;
        for &[flags, ready] in rows.iter() {
            let flags = flags as u32;
            if flags & QUEUED == 0 {
                continue;
            }
            let mut at = ready.max(blocked);
            if flags & INTERNAL != 0 {
                if held != 0 {
                    continue;
                }
                at = at.max(coalesce);
            }
            if at <= now {
                return now;
            }
            earliest = earliest.min(at);
        }
        earliest
    })
}

/// Compact eligible internal rows into the front of the page, preserving
/// order. Negative indices are withdrawn and need durable suppression.
#[no_mangle]
pub extern "C" fn queue_scan_group(count: usize, now: f64) -> usize {
    scan(count, |rows| {
        let mut n = 0;
        for i in 0..rows.len() {
            let [flags, ready] = rows[i];
            let flags = flags as u32;
            if flags & (QUEUED | INTERNAL) != (QUEUED | INTERNAL) || ready > now {
                continue;
            }
            let index = (i + 1) as f64;
            rows[n][0] = if flags & WITHDRAWN != 0 { -index } else { index };
            n += 1;
        }
        n
    })
}

/// Exponential backoff after a failed/blocked pass: attempts is the
/// already-incremented count (>= 1). 1500ms doubling, capped at 15s.
#[no_mangle]
pub extern "C" fn queue_block_delay_ms(attempts: f64) -> f64 {
    let shift = (attempts as i32).clamp(1, 5) - 1;
    (1500 << shift).min(15000) as f64
}

/// A running parent is not a submission failure. Its turn-end event
/// can release this timer immediately without consuming a retry.
#[no_mangle]
pub extern "C" fn queue_running_recheck_at(now_ms: f64) -> f64 {
    now_ms + 5_000.0
}

/// Coalescing deadline for internal wakes of one thread. A new arrival
/// inside an open window extends the quiet period to now+window, capped so
/// a steady stream cannot starve delivery past first_at+max_wait. For a
/// fresh window the caller passes the existing deadline as 0 and
/// first_at=now, yielding now+window (max_wait >= window is the caller's
/// construction invariant).
#[no_mangle]
pub extern "C" fn queue_coalesce_deadline(
    first_at_ms: f64,
    existing_deadline_ms: f64,
    now_ms: f64,
    window_ms: f64,
    max_wait_ms: f64,
) -> f64 {
    let extended = existing_deadline_ms.max(now_ms + window_ms);
    extended.min(first_at_ms + max_wait_ms)
}

/// 1 keeps the armed timer (it fires no later than the new target plus the
/// 250ms slack); 0 lets the host clear and re-arm it.
#[no_mangle]
pub extern "C" fn queue_timer_keep(
    timer_present: i32,
    timer_at_ms: f64,
    target_at_ms: f64,
) -> i32 {
    if timer_present != 0 && timer_at_ms <= target_at_ms + 250.0 {
        1
    } else {
        0
    }
}

/// Pre-status pass gate for one thread. Returns -1 to return without
/// touching timers, -2 to proceed, or an absolute timestamp to store as the
/// thread's blocked_after gate and return.
#[no_mangle]
pub extern "C" fn queue_enter_gate(
    closed: i32,
    mutating: i32,
    busy: i32,
    checking: i32,
    coalesce_open: i32,
    blocked_until_ms: f64,
    now_ms: f64,
    force_blocked: i32,
) -> f64 {
    if closed != 0 || mutating != 0 {
        return -1.0;
    }
    if busy != 0 || checking != 0 {
        if coalesce_open != 0 {
            return -1.0;
        }
        return now_ms + 250.0;
    }
    if force_blocked == 0 && blocked_until_ms > now_ms {
        return -1.0;
    }
    -2.0
}

/// Decide the next effect after a status read (and, for internal mail,
/// the asynchronous receipt check). Nonnegative values are the absolute
/// coalescing deadline. Negative values are actions, mirrored by QueueAction.
#[no_mangle]
pub extern "C" fn queue_after_status(
    status: i32, internal: i32, resume: i32, antigravity: i32, held: i32,
    stale: i32, deliverable: i32, flush: i32, deadline: f64, now: f64,
    window: f64, max_wait: f64,
) -> f64 {
    const STOP: f64 = -1.0;
    const SUPPRESS: f64 = -2.0;
    const BLOCK: f64 = -3.0;
    const PAUSE: f64 = -4.0;
    const DEFER: f64 = -5.0;
    const USER: f64 = -6.0;
    const GROUP: f64 = -7.0;
    if internal != 0 && deliverable == 0 {
        return SUPPRESS;
    }
    if stale != 0 {
        return STOP;
    }
    if status == 1 {
        return BLOCK;
    }
    if internal == 0 {
        return match status {
            0 if resume == 0 || antigravity != 0 => BLOCK,
            2 if resume == 0 => PAUSE,
            _ => USER,
        };
    }
    match status {
        0 => DEFER,
        2 => BLOCK,
        _ if held != 0 => STOP,
        _ if flush != 0 || window <= 0.0 => GROUP,
        _ if deadline < 0.0 => queue_coalesce_deadline(now, 0.0, now, window, max_wait),
        _ if deadline > now => deadline,
        _ => GROUP,
    }
}

/// Plan one row after the host submission. A merged send has one result,
/// but its members can have different retry counts. The low byte contains
/// the durable status (bits 0..1), increment/resume flags and receipt kind.
/// The remaining bits hold the delay in milliseconds, zero for no timer.
#[no_mangle]
pub extern "C" fn queue_delivery_plan(
    result: i32, internal: i32, antigravity: i32, attempts: i32, steer: i32,
) -> i32 {
    const SENT: i32 = 3;
    const FAILED: i32 = 2;
    const COUNT: i32 = 4;
    const RESUME: i32 = 8;
    const REPORT_SENT: i32 = 16;
    const REPORT_UNCERTAIN: i32 = 32;
    match result {
        0 if internal != 0 => SENT | REPORT_SENT,
        0 => SENT,
        // An uncertain submission must never be retried, including a steer.
        2 if internal != 0 => FAILED | REPORT_UNCERTAIN,
        2 => FAILED,
        _ if steer != 0 => 0,
        1 if internal == 0 && antigravity == 0 => (10_000 << 8) | RESUME,
        1 => 10_000 << 8,
        _ if internal == 0 => FAILED,
        _ if attempts >= 5 => FAILED | COUNT,
        _ => (5_000 * (attempts + 1) << 8) | COUNT,
    }
}

/// 250ms next-check target after a sent batch when queued rows remain;
/// -1 when no follow-up should be scheduled.
#[no_mangle]
pub extern "C" fn queue_post_send_block_at(
    sent: i32,
    has_queued: i32,
    now_ms: f64,
) -> f64 {
    if sent != 0 && has_queued != 0 {
        now_ms + 250.0
    } else {
        -1.0
    }
}

/// Existing in-memory id collision before insert. Returns 0 = no existing,
/// 1 = return the existing row, 2 = id conflict.
#[no_mangle]
pub extern "C" fn queue_add_existing_action(
    existing: i32,
    thread_same: i32,
    incoming_public: i32,
    existing_public: i32,
) -> i32 {
    if existing == 0 {
        return 0;
    }
    if thread_same == 0 || (incoming_public != 0 && existing_public == 0) {
        return 2;
    }
    1
}

/// 1 when the user queue cap (20 visible rows) requires a durable lookup
/// before deciding whether this add is a duplicate or over limit.
#[no_mangle]
pub extern "C" fn queue_add_needs_stored(
    is_internal: i32,
    visible_count: i32,
) -> i32 {
    if is_internal == 0 && visible_count >= 20 {
        1
    } else {
        0
    }
}

/// User queue cap decision. Returns 0 = create, 1 = return the stored row,
/// 2 = limit error (missing row or conflicting public ownership).
#[no_mangle]
pub extern "C" fn queue_add_limit_action(
    is_internal: i32,
    visible_count: i32,
    stored_present: i32,
    incoming_public: i32,
    stored_public: i32,
) -> i32 {
    if is_internal != 0 || visible_count < 20 {
        return 0;
    }
    if stored_present == 0 || (incoming_public != 0 && stored_public == 0) {
        return 2;
    }
    1
}

/// Stored-row conflict after the durable insert returned an existing row:
/// 1 = id conflict, 0 = return the stored row.
#[no_mangle]
pub extern "C" fn queue_stored_conflict(
    thread_same: i32,
    stored_public: i32,
    incoming_public: i32,
) -> i32 {
    if thread_same == 0 || (incoming_public != 0 && stored_public == 0) {
        1
    } else {
        0
    }
}

/// 1 when the delivery callback must be consulted for an internal add:
/// no tombstone, or a live tombstone; an expired tombstone short-circuits
/// the callback as deliverable.
#[no_mangle]
pub extern "C" fn queue_suppress_needs_check(
    has_suppress: i32,
    suppress_expired: i32,
) -> i32 {
    if has_suppress != 0 && suppress_expired != 0 {
        0
    } else {
        1
    }
}

/// Gate a new internal add against tombstone/callback/canceled-add facts.
/// Returns 1 = keep (persist/track), 0 = withdraw silently.
#[no_mangle]
pub extern "C" fn queue_internal_add_gate(
    has_suppress: i32,
    suppress_expired: i32,
    callback_present: i32,
    callback_allowed: i32,
    canceled: i32,
) -> i32 {
    if has_suppress != 0 {
        if suppress_expired == 0 && (callback_present == 0 || callback_allowed == 0) {
            return 0;
        }
    } else if callback_present != 0 && callback_allowed == 0 {
        return 0;
    }
    if canceled != 0 {
        0
    } else {
        1
    }
}

/// In-memory suppression bookkeeping plan. Returns bits: 1 = cancel the
/// in-flight add, 2 = withdraw the active row, 4 = record a tombstone.
#[no_mangle]
pub extern "C" fn queue_suppress_target(
    adding: i32,
    current_present: i32,
    current_internal: i32,
) -> i32 {
    let mut flags = 0;
    if adding != 0 {
        flags |= 1;
    }
    if current_present != 0 && current_internal != 0 {
        flags |= 2;
    }
    if current_present == 0 && adding == 0 {
        flags |= 4;
    }
    flags
}

/// 1 when a serialized suppress mutation still targets an active queued
/// internal row; 0 means the tombstone/canceled path already handled it.
#[no_mangle]
pub extern "C" fn queue_suppress_applies(
    entry_present: i32,
    status_code: i32,
    is_internal: i32,
) -> i32 {
    if entry_present != 0 && status_code == 0 && is_internal != 0 {
        1
    } else {
        0
    }
}

/// Tombstone expiry timestamp for a suppression recorded now.
#[no_mangle]
pub extern "C" fn queue_suppress_expiry_ms(now_ms: f64) -> f64 {
    now_ms + 5000.0
}

/// Durable recovery decision for one stored follow-up on open. Returns:
/// 0 unchanged, 1 restore an editing internal result to queued,
/// 2 watch the live owner, 3 fail a sending internal row (uncertain
/// outcome), 4 fail a sending user row.
#[no_mangle]
pub extern "C" fn queue_recovery_action(
    status_code: i32,
    is_internal: i32,
    queue_live: i32,
) -> i32 {
    if status_code == 4 && is_internal != 0 {
        return 1;
    }
    if status_code == 1 {
        if queue_live != 0 {
            return 2;
        }
        return if is_internal != 0 { 3 } else { 4 };
    }
    0
}

/// Post-conflict reconcile decision for one stored row. Returns 0 = drop the
/// stale local row, 1 = watch the live owner and track the stored row,
/// 2 = track the stored row as active.
#[no_mangle]
pub extern "C" fn queue_reconcile_action(
    latest_present: i32,
    queue_live: i32,
    status_code: i32,
) -> i32 {
    if queue_live != 0 {
        return 1;
    }
    if latest_present != 0 && status_code != 3 && status_code != 1 {
        return 2;
    }
    0
}

/// Recheck cadence for a stored row seen live during a process handover.
#[no_mangle]
pub extern "C" fn queue_owner_recheck_delay_ms() -> f64 {
    1500.0
}

/// A durable claim is not permission to send. Re-enter after the receipt
/// check with the current hold and withdrawal set. Never send a partial
/// group under the original claim: release survivors and drop withdrawn rows.
#[no_mangle]
pub extern "C" fn queue_after_reserve(
    closed: i32, internal: i32, held: i32, size: i32, blocked: i32,
) -> i32 {
    const RELEASE: i32 = 0;
    const RECHECK: i32 = 1;
    const REFORM: i32 = 2;
    const SEND: i32 = 3;
    const MERGE: i32 = 4;
    if closed != 0 || size <= 0 || (internal != 0 && held != 0) {
        return RELEASE;
    }
    match blocked {
        _ if internal == 0 => SEND,
        -1 => RECHECK,
        n if n > 0 => REFORM,
        _ if size == 1 => SEND,
        _ => MERGE,
    }
}

/// Guard for mutating one existing follow-up. Returns 0 mutable,
/// 1 missing/sent, 2 internal result, 3 editing draft, 4 sending in flight.
#[no_mangle]
pub extern "C" fn queue_mutable_block(
    entry_present: i32,
    status_code: i32,
    is_internal: i32,
) -> i32 {
    if entry_present == 0 || status_code == 3 {
        return 1;
    }
    if is_internal != 0 {
        return 2;
    }
    if status_code == 4 {
        return 3;
    }
    if status_code == 1 {
        return 4;
    }
    0
}

/// Busy/mode guard for an explicit steer. Returns 0 allowed, 1 submit busy,
/// 2 plan/fast payload cannot steer.
#[no_mangle]
pub extern "C" fn queue_steer_block(
    busy: i32,
    mode_plan: i32,
    fast: i32,
) -> i32 {
    if busy != 0 {
        1
    } else if mode_plan != 0 || fast != 0 {
        2
    } else {
        0
    }
}

/// Post-insert wake plan for an internal add. Returns 1 when a zero window
/// clears the thread's blocked gate, 2 when a positive window kicks the
/// thread pump, 0 for non-internal entries.
#[no_mangle]
pub extern "C" fn queue_add_wake_plan(is_internal: i32, window_ms: f64) -> i32 {
    if is_internal == 0 {
        0
    } else if window_ms <= 0.0 {
        1
    } else {
        2
    }
}

/// 1 when keeping the thread in the drain set is worthwhile.
#[no_mangle]
pub extern "C" fn queue_has_queued(status_code: i32) -> i32 {
    (status_code == 0) as i32
}

/// Reconcile one entry after its settle write-back failed (lost ack,
/// conflict, or a down store). The stored payload is the only remaining
/// witness: a stored `sent` proves delivery and must be adopted and
/// forgotten, never resent; a stored `sending` proves nothing landed and
/// the entry parks failed locally so this process cannot resend it.
/// Flags: 1 adopt stored row, 2 forget (stored sent), 4 report sent,
/// 8 report uncertain, 16 park failed locally, 32 apply the intended
/// retry time onto an adopted queued row.
#[no_mangle]
pub extern "C" fn queue_settle_reconcile_action(
    stored_present: i32,
    stored_status: i32,
    intended_status: i32,
    is_internal: i32,
    send_uncertain: i32,
) -> i32 {
    let reportable = if is_internal != 0 { 4 } else { 0 };
    if stored_present != 0 && stored_status == 3 {
        return 1 | 2 | reportable;
    }
    let uncertain_report = (send_uncertain != 0 || intended_status == 3) && reportable != 0; // bit 8 gate
    if intended_status == 3 {
        return 16 | (if uncertain_report { 8 } else { 0 });
    }
    if intended_status == 0 {
        if send_uncertain != 0 {
            return 16 | (if uncertain_report { 8 } else { 0 });
        }
        if stored_present != 0 && stored_status == 0 {
            return 1 | 32;
        }
        if stored_present != 0 && stored_status == 2 {
            return 1;
        }
        return 16;
    }
    if intended_status == 2 && stored_present != 0 && stored_status == 2 {
        return 1 | (if uncertain_report { 8 } else { 0 });
    }
    16 | (if uncertain_report { 8 } else { 0 })
}

/// Retry delay for a delivery-outcome report whose callback failed.
/// Attempts start at 1: 1s doubling capped at 30s; -1 gives up so a dead
/// receipt channel cannot grow the pending set without bound.
#[no_mangle]
pub extern "C" fn queue_pending_outcome_delay_ms(attempts: i32) -> f64 {
    if attempts >= 8 {
        -1.0
    } else {
        let shift = (attempts.max(1) - 1).min(5);
        ((1000 << shift).min(30_000)) as f64
    }
}
