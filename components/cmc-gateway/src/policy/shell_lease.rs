//! Synchronous pacing & low-memory rejection policy for
//! `services/piShellLeaseBroker.ts`.

const ACTION_GRANT: i32 = 0;
const ACTION_WAIT: i32 = 1;
const ACTION_REJECT_OOM: i32 = 2;

const LOW_MEM_REJECT_MS: f64 = 15_000.0;

/// Decide whether the head waiter may start a shell command now.
/// Returns: 0 = grant, 1 = wait, 2 = reject (sustained low memory >= 15s).
#[no_mangle]
pub extern "C" fn pi_shell_action(
    low_mem: i32,
    low_mem_elapsed_ms: f64,
    next_start_ms: f64,
    now_ms: f64,
    spacing_ms: f64,
) -> i32 {
    if low_mem != 0 {
        return if low_mem_elapsed_ms >= LOW_MEM_REJECT_MS {
            ACTION_REJECT_OOM
        } else {
            ACTION_WAIT
        };
    }
    if next_start_ms - now_ms - 2.0 * spacing_ms > 0.0 {
        ACTION_WAIT
    } else {
        ACTION_GRANT
    }
}

/// Delay in milliseconds before re-polling the head waiter.
#[no_mangle]
pub extern "C" fn pi_shell_wait_ms(
    low_mem: i32,
    next_start_ms: f64,
    now_ms: f64,
    spacing_ms: f64,
) -> f64 {
    if low_mem != 0 {
        1000.0
    } else {
        let wait = next_start_ms - now_ms - 2.0 * spacing_ms;
        if wait > 0.0 {
            wait
        } else {
            0.0
        }
    }
}
