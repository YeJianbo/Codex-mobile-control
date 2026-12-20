// The same decision serves scoped peers and machine-wide cards.
// address: -2 = group registry only, -1 = absent, 0 = same group, 1 = grant.
// A negative rank excludes the candidate. Lower nonnegative ranks come first.
#[no_mangle]
pub extern "C" fn peer_rank(
    wide:i32, address:i32, member:i32, equal_group:i32, preferred:i32,
    workflow:i32, is_child:i32, related:i32, local:i32, active:i32,
)->i32 {
    let allowed = if wide != 0 {
        address == 1 || workflow != 0 || related != 0 || is_child == 0
    } else {
        let scoped = if address == -2 {member != 0} else {address == 1 || (address == 0 && equal_group != 0)};
        scoped && (is_child == 0 || preferred != 0 || workflow != 0 || related != 0 || address == 1)
    };
    if !allowed { return -1; }
    (if preferred != 0 {0} else {4}) + (if active != 0 {0} else {2}) + (if local != 0 {0} else {1})
}

// Live discovery scope priority for CrossHarnessTasks::liveProjection.
// The host resolves identity, canonical project equality, direct-main
// eligibility, the direct contact row and grant matching into scalar
// facts; only the priority order lives here, so authorization and
// revocation re-checks stay host-side and unchanged. Scope codes:
// 0 = invisible, 1 = local, 2 = workflow, 3 = same-parent,
// 4 = same-project, 5 = direct, 6 = grant.
// A revoked direct contact hides the pair outright, even when a grant
// row would also match: the host's earlier direct branch returned
// before the grant lookup in that case.
#[no_mangle]
pub extern "C" fn peer_live_scope(
    has_viewer: i32,
    same_workflow: i32,
    both_task_same_parent: i32,
    same_project: i32,
    both_live_direct: i32,
    contact_revoked: i32,
    has_contact: i32,
    has_grant: i32,
) -> i32 {
    if has_viewer == 0 {
        return 1;
    }
    if same_workflow != 0 {
        return 2;
    }
    if both_task_same_parent != 0 && same_project != 0 {
        return 3;
    }
    if same_project != 0 {
        return 4;
    }
    if both_live_direct != 0 {
        if contact_revoked != 0 {
            return 0;
        }
        if has_contact == 0 {
            return 5;
        }
    }
    if has_grant != 0 {
        return 6;
    }
    0
}

// Overlap bonuses that do not depend on file lists. The exact and
// two-segment module matches are computed by the host, which owns the
// raw file strings; same-parent and shared-root bonuses are scalars.
#[no_mangle]
pub extern "C" fn peer_overlap_bonus(same_parent: i32, shared_root: i32) -> i32 {
    (if same_parent != 0 { 3 } else { 0 }) + (if shared_root != 0 { 2 } else { 0 })
}

// One-shot sort key for the two peer discovery orderings, computed once
// per candidate by the host so comparators never cross the WASM boundary.
// Lexicographic order, lower first: same workflow, tier (running,
// then continuable idle session, then idle task), overlap descending,
// cross-project last. The live projection passes running = 1 for every
// candidate, which reduces its ordering to workflow/overlap/cross.
// Overlap saturates at 999_999_999 (about 83 million matched files at
// the host's per-file weights) so the f64 key stays exact and buckets
// can never bleed into each other.
#[no_mangle]
pub extern "C" fn peer_sort_key(
    workflow: i32,
    running: i32,
    is_session: i32,
    overlap: i32,
    cross_project: i32,
) -> f64 {
    let tier = if running != 0 {
        0
    } else if is_session != 0 {
        1
    } else {
        2
    };
    let bucket = (if workflow != 0 { 0 } else { 3 }) + tier;
    let overlap = overlap.clamp(0, 999_999_999) as f64;
    bucket as f64 * 2_000_000_000.0 - overlap * 2.0 + (if cross_project != 0 { 1.0 } else { 0.0 })
}
