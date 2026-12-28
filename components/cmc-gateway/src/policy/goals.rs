// A final answer takes precedence over exhausting the last available round.
// 0 continue, 1 complete, 2 blocked, 3 pause.
#[no_mangle]
pub extern "C" fn goal_next(
    marker: i32,
    rounds: f64,
    limit: f64,
    now: f64,
    expires: f64,
) -> i32 {
    if marker == 1 || marker == 2 {
        marker
    } else if rounds >= limit || now >= expires {
        3
    } else {
        0
    }
}
