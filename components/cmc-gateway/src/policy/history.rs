// A terminal consumes the pending patch, even on failure. Never attach
// changes from a cancelled call or a reused item ID in a different turn.
#[no_mangle]
pub extern "C" fn history_confirm_patch(
    success: i32,
    failed_detail: i32,
    other_thread: i32,
    other_turn: i32,
) -> i32 {
    (success != 0 && failed_detail == 0 && other_thread == 0 && other_turn == 0) as i32
}

// Missing stream head: an exact suffix is sufficient, but an interior
// match needs a timestamp within the persisted window. A snapshot may
// replace an unmatched prefix, so only plain deltas can terminate the scan.
// 0 = keep scanning, 1 = cover through this fragment, 2 = stop.
#[no_mangle]
pub extern "C" fn history_tail_action(
    nonempty: i32,
    suffix: i32,
    contained: i32,
    within_window: i32,
    snapshot: i32,
) -> i32 {
    if nonempty != 0 && (suffix != 0 || (within_window != 0 && contained != 0)) {
        1
    } else if snapshot == 0 && contained == 0 {
        2
    } else {
        0
    }
}
