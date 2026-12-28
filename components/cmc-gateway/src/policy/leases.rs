//! Synchronous write-lease state machine and ownership-classification rules
//! for `services/collaborationArtifacts.ts`.

/// Overlap decision against one existing non-expired lease in the same scope:
///   0 = skip (expired)
///   1 = conflict (different holder or different kind)
///   2 = renew in place (same holder, same kind, existing path covers requested)
///   3 = continue scanning (same holder, narrower existing lease)
#[no_mangle]
pub extern "C" fn lease_overlap_action(
    expired: i32,
    same_holder: i32,
    same_kind: i32,
    covered_by_existing: i32,
) -> i32 {
    if expired != 0 {
        return 0;
    }
    if same_holder == 0 || same_kind == 0 {
        return 1;
    }
    if covered_by_existing != 0 {
        2
    } else {
        3
    }
}

/// Ownership classification for a single changed path:
///   0 = owned (within this task's lease and not pre-existing dirty)
///   1 = conflict_other_lease (covered by another task's lease)
///   2 = ambiguous_preexisting (also dirty before the task started)
///   3 = unexpected_outside_lease
#[no_mangle]
pub extern "C" fn lease_change_class(
    in_leased: i32,
    in_other_leased: i32,
    in_dirty_before: i32,
) -> i32 {
    if in_other_leased != 0 {
        return 1;
    }
    if in_dirty_before != 0 {
        return 2;
    }
    if in_leased != 0 {
        0
    } else {
        3
    }
}

/// Returns 1 when a lease has expired at `now_ms`.
#[no_mangle]
pub extern "C" fn lease_is_expired(expires_at_ms: f64, now_ms: f64) -> i32 {
    if expires_at_ms <= now_ms {
        1
    } else {
        0
    }
}
