#![no_std]
//! Synchronous gateway decisions. Only scalar host facts cross the WebAssembly
//! boundary. Socket handles, message bytes and credentials stay in the host.
mod access;
mod commands;
mod concurrency;
mod dag;
mod dispatch;
mod followups;
mod goals;
mod host_ownership;
mod host_replay;
mod huddle;
mod history;
mod leases;
mod peers;
mod session_status;
mod shell_lease;
mod sqlite_retry;
mod statistics;
mod subagent;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

// stream: 0 = all, 1 = notifications or other thread, 2 = exact subscription.
// Returns 0 = suppress, 1 = full, 2 = activity details on demand.
#[no_mangle]
pub extern "C" fn event_route(
    stream: i32,
    restricted: i32,
    focused: i32,
    terminal: i32,
    has_command: i32,
    deferred: i32,
) -> i32 {
    if restricted != 0 && stream != 2 {
        return 0;
    }
    if stream != 0 {
        if terminal != 0 {
            if has_command == 0 {
                return 0;
            }
        } else if focused != 0 && stream != 2 {
            return 0;
        }
    }
    if deferred != 0 {
        2
    } else {
        1
    }
}

// A missing supplied cursor is a replay gap. A first connection uses the
// same bounded tail but does not signal a gap.
#[no_mangle]
pub extern "C" fn event_replay(len: i32, cursor: i32, requested: i32) -> i32 {
    if cursor >= 0 {
        return cursor + 1;
    }
    let start = (len - 100).max(0);
    if requested != 0 {
        !start
    } else {
        start
    }
}

#[no_mangle]
pub extern "C" fn event_heartbeat(open: i32, awaiting: i32, lag: f64, interval: f64) -> i32 {
    if open == 0 {
        return 0;
    }
    // A stalled loop may still have valid pongs queued.
    if awaiting != 0 && lag < (interval / 2.0).min(1500.0) {
        return -1;
    }
    1
}

// -1 = disconnect, 0 = join batch, 1 = flush this turn, 6 = timed
// streaming batch, 2 = force flush immediately after this frame.
#[no_mangle]
pub extern "C" fn event_write(
    buffered: f64,
    bytes: f64,
    queued: f64,
    timed: i32,
    gap: f64,
    streaming: i32,
) -> i32 {
    // Allow a single oversized replay on an empty connection.
    if buffered > 0.0 && buffered + bytes > 8388608.0 {
        return -1;
    }
    if queued.max(0.0) + bytes >= 65536.0 {
        return 2;
    }
    if queued >= 0.0 {
        return if timed != 0 && streaming == 0 { 1 } else { 0 };
    }
    if streaming != 0 && gap <= 6.0 {
        6
    } else {
        1
    }
}
