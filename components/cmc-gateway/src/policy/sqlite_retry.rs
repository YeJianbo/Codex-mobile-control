//! Synchronous SQLite busy-code classification and bounded exponential
//! backoff math for `services/sqliteWriteRetry.ts`.

const SQLITE_BUSY: i32 = 5;
const SQLITE_LOCKED: i32 = 6;

/// Returns 1 when a SQLite primary or extended error code is BUSY (5) or LOCKED (6).
#[no_mangle]
pub extern "C" fn sqlite_is_busy_code(errcode: i32) -> i32 {
    let primary = errcode & 0xff;
    if primary == SQLITE_BUSY || primary == SQLITE_LOCKED {
        1
    } else {
        0
    }
}

/// Returns the next backoff delay in ms for retry `retry_index` (1-based), or
/// -1.0 when the total wall budget has been reached.
#[no_mangle]
pub extern "C" fn sqlite_retry_delay_ms(
    retry_index: i32,
    elapsed_ms: f64,
    budget_ms: f64,
    base_delay_ms: f64,
    max_delay_ms: f64,
) -> f64 {
    if elapsed_ms >= budget_ms || retry_index <= 0 {
        return -1.0;
    }
    let exp = (retry_index - 1).clamp(0, 30);
    let raw = base_delay_ms * (1u32 << exp) as f64;
    if raw < max_delay_ms {
        raw
    } else {
        max_delay_ms
    }
}
