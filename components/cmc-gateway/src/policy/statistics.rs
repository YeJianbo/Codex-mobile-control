// Row zero carries totals across pages to preserve JS floating-point order.
// NaN distinguishes a missing currency from a priced zero.
const PAGE: usize = 128;
static mut COSTS: [[f64; 3]; PAGE + 1] = [[0.0; 3]; PAGE + 1];

#[no_mangle]
pub extern "C" fn cost_page_ptr() -> *mut [f64; 3] {
    core::ptr::addr_of_mut!(COSTS).cast()
}

#[no_mangle]
pub extern "C" fn cost_page_len() -> usize {
    PAGE
}

#[no_mangle]
pub extern "C" fn cost_accumulate(count: usize) {
    // SAFETY: private WASM memory, synchronous call without host imports.
    let page = unsafe { &mut *core::ptr::addr_of_mut!(COSTS) };
    let mut totals = page[0];
    for row in &page[1..1 + count] {
        for i in 0..2 {
            if !row[i].is_nan() {
                totals[i] = if totals[i].is_nan() { row[i] } else { totals[i] + row[i] };
            }
        }
        if row[0].is_nan() && row[1].is_nan() {
            totals[2] += row[2];
        }
    }
    page[0] = totals;
}

// AGY and Claude include cache writes in input. Other sources report
// them separately. A missing write price is encoded as NaN.
#[no_mangle]
pub extern "C" fn reference_token_cost(
    input: f64,
    cached: f64,
    written: f64,
    output: f64,
    folded: i32,
    input_rate: f64,
    cached_rate: f64,
    write_rate: f64,
    output_rate: f64,
) -> f64 {
    if written > 0.0 && write_rate.is_nan() {
        return f64::NAN;
    }
    let fresh = (input - cached - if folded != 0 { written } else { 0.0 }).max(0.0);
    let write_cost = if written > 0.0 { written * write_rate } else { 0.0 };
    (fresh * input_rate + cached * cached_rate + write_cost + output * output_rate) / 1e6
}
