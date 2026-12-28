//! Native Rust unit tests for the synchronous `no_std` policy modules.
//! Included directly via `#[path]` so the WASM `policy/mod.rs` panic handler
//! does not conflict with `std`.

#[path = "../src/policy/huddle.rs"]
mod huddle;
#[path = "../src/policy/subagent.rs"]
mod subagent;
#[path = "../src/policy/concurrency.rs"]
mod concurrency;
#[path = "../src/policy/leases.rs"]
mod leases;
#[path = "../src/policy/shell_lease.rs"]
mod shell_lease;
#[path = "../src/policy/sqlite_retry.rs"]
mod sqlite_retry;
#[path = "../src/policy/dispatch.rs"]
mod dispatch;
#[path = "../src/policy/followups.rs"]
mod followups;
#[path = "../src/policy/access.rs"]
mod access;
#[path = "../src/policy/peers.rs"]
mod peers;
#[path = "../src/policy/dag.rs"]
mod dag;
#[path = "../src/policy/host_ownership.rs"]
mod host_ownership;
#[path = "../src/policy/host_replay.rs"]
mod host_replay;
#[path = "../src/policy/session_status.rs"]
mod session_status;
#[path = "../src/policy/commands.rs"]
mod commands;

#[test]
fn huddle_budget_halving_and_floor() {
    assert_eq!(huddle::huddle_next_budget(16), 8);
    assert_eq!(huddle::huddle_next_budget(8), 4);
    assert_eq!(huddle::huddle_next_budget(3), 1);
    assert_eq!(huddle::huddle_next_budget(1), 0);
    assert_eq!(huddle::huddle_next_budget(0), 0);
    assert_eq!(huddle::huddle_next_budget(-5), 0);
}

#[test]
fn huddle_blind_reveal_and_review_gates() {
    assert_eq!(huddle::huddle_blind_reveal_ready(0, 0), 0);
    assert_eq!(huddle::huddle_blind_reveal_ready(3, 2), 0);
    assert_eq!(huddle::huddle_blind_reveal_ready(3, 3), 1);
    assert_eq!(huddle::huddle_blind_reveal_ready(3, 4), 1);

    assert_eq!(huddle::huddle_room_review_ready(0, 0, 0), 0);
    assert_eq!(huddle::huddle_room_review_ready(2, 1, 0), 0);
    assert_eq!(huddle::huddle_room_review_ready(2, 2, 0), 1);
    assert_eq!(huddle::huddle_room_review_ready(2, 2, 1), 0);
}

#[test]
fn huddle_approval_scope_downgrades_danger_and_oob() {
    assert_eq!(huddle::huddle_approval_scope_allowed(0, 0, 0), 0);
    assert_eq!(huddle::huddle_approval_scope_allowed(1, 0, 0), 1);
    assert_eq!(huddle::huddle_approval_scope_allowed(2, 0, 0), 2);
    assert_eq!(huddle::huddle_approval_scope_allowed(9, 0, 0), 0);
    assert_eq!(huddle::huddle_approval_scope_allowed(2, 1, 0), 0);
    assert_eq!(huddle::huddle_approval_scope_allowed(1, 0, 1), 0);
    assert_eq!(huddle::huddle_approval_scope_allowed(2, 1, 1), 0);
}

#[test]
fn huddle_event_and_contact_gates() {
    // Non-tool fresh event bumps revision (4) and delays 1200ms (1200 << 8)
    assert_eq!(huddle::huddle_event_gate(0, 0, 0, 1, 0, 0, 0), 4 | (1200 << 8));
    // Non-tool started latches started (8) and delays 100ms
    assert_eq!(huddle::huddle_event_gate(0, 0, 0, 1, 0, 1, 0), 4 | 8 | (100 << 8));
    // Tool event with pi match stops immediately
    assert_eq!(huddle::huddle_event_gate(1, 1, 1, 0, 0, 0, 0), 1);
    // Tool event with remind due revives (2) and delays 50ms
    assert_eq!(huddle::huddle_event_gate(1, 0, 1, 0, 0, 0, 0), 2 | (50 << 8));
    // Contact readiness
    assert_eq!(huddle::huddle_contact_ready(0, 1, 0, 1), 1);
    assert_eq!(huddle::huddle_contact_ready(1, 1, 0, 1), 0);
    assert_eq!(huddle::huddle_contact_ready(0, 1, 1, 1), 0);
    assert_eq!(huddle::huddle_contact_ready(0, 1, 0, 0), 0);
}

#[test]
fn subagent_seat_tiers_and_narrowing() {
    assert_eq!(subagent::huddle_seat_tier_policy(0), 0 | 16); // ask + scoped
    assert_eq!(subagent::huddle_seat_tier_policy(1), 0 | 4 | 8); // ask + readonly + planOnly
    assert_eq!(subagent::huddle_seat_tier_policy(2), 1 | 4); // auto + readonly
    assert_eq!(subagent::huddle_seat_tier_policy(3), 1 | 16); // auto + scoped
    assert_eq!(subagent::huddle_seat_tier_policy(4), 2); // full
    assert_eq!(subagent::huddle_seat_tier_policy(5), -1);
    assert_eq!(subagent::huddle_seat_tier_policy(-1), -1);

    // Child cannot widen approval or drop readOnly
    assert_eq!(subagent::subagent_narrow_decision(0, 1, 0, 0), 1);
    assert_eq!(subagent::subagent_narrow_decision(2, 1, 1, 2), 2);
    assert_eq!(subagent::subagent_narrow_decision(2, 1, 1, 0), 4);
    assert_eq!(subagent::subagent_narrow_decision(2, 1, 0, 1), 4);
    assert_eq!(subagent::subagent_narrow_decision(2, 1, 0, 0), 0);

    // Intersection keeps narrower approval and readOnly, refuses Gemini conflict
    assert_eq!(subagent::subagent_intersect_decision(0, 1, 2, 1, 0), 4 | 8);
    assert_eq!(subagent::subagent_intersect_decision(0, 0, 1, 1, 1), 1);
}

#[test]
fn concurrency_gates() {
    assert_eq!(concurrency::concurrency_harness_gate(1, 5, 1, 3, 0, 2, 1, 1, 2), 0);
    assert_eq!(
        concurrency::concurrency_harness_gate(5, 5, 3, 3, 1, 1, 1, 2, 2),
        1 | 2 | 4 | 8
    );
    assert_eq!(concurrency::concurrency_model_gate(2, 2), 16);
    assert_eq!(concurrency::concurrency_model_gate(1, 2), 0);
    assert_eq!(concurrency::concurrency_model_gate(10, 0), 0);
    assert_eq!(concurrency::concurrency_shared_group_gate(3, 3), 32);
    assert_eq!(concurrency::concurrency_shared_group_gate(2, 3), 0);
    assert_eq!(concurrency::concurrency_queue_admit(4, 5), 1);
    assert_eq!(concurrency::concurrency_queue_admit(5, 5), 0);
}

#[test]
fn lease_state_machine() {
    assert_eq!(leases::lease_overlap_action(1, 0, 0, 0), 0);
    assert_eq!(leases::lease_overlap_action(0, 0, 1, 1), 1);
    assert_eq!(leases::lease_overlap_action(0, 1, 0, 1), 1);
    assert_eq!(leases::lease_overlap_action(0, 1, 1, 1), 2);
    assert_eq!(leases::lease_overlap_action(0, 1, 1, 0), 3);

    assert_eq!(leases::lease_change_class(1, 1, 1), 1);
    assert_eq!(leases::lease_change_class(1, 0, 1), 2);
    assert_eq!(leases::lease_change_class(1, 0, 0), 0);
    assert_eq!(leases::lease_change_class(0, 0, 0), 3);

    assert_eq!(leases::lease_is_expired(100.0, 100.0), 1);
    assert_eq!(leases::lease_is_expired(101.0, 100.0), 0);
}

#[test]
fn pi_shell_lease_and_sqlite_retry() {
    assert_eq!(shell_lease::pi_shell_action(1, 14_999.0, 0.0, 0.0, 50.0), 1);
    assert_eq!(shell_lease::pi_shell_action(1, 15_000.0, 0.0, 0.0, 50.0), 2);
    assert_eq!(shell_lease::pi_shell_action(0, 0.0, 500.0, 100.0, 50.0), 1);
    assert_eq!(shell_lease::pi_shell_action(0, 0.0, 200.0, 100.0, 50.0), 0);
    assert_eq!(shell_lease::pi_shell_wait_ms(1, 500.0, 100.0, 50.0), 1000.0);
    assert_eq!(shell_lease::pi_shell_wait_ms(0, 500.0, 100.0, 50.0), 300.0);
    assert_eq!(shell_lease::pi_shell_wait_ms(0, 200.0, 100.0, 50.0), 0.0);

    // Primary and extended SQLite BUSY/LOCKED codes
    assert_eq!(sqlite_retry::sqlite_is_busy_code(5), 1);
    assert_eq!(sqlite_retry::sqlite_is_busy_code(6), 1);
    assert_eq!(sqlite_retry::sqlite_is_busy_code(5 | (1 << 8)), 1); // SQLITE_BUSY_RECOVERY
    assert_eq!(sqlite_retry::sqlite_is_busy_code(6 | (2 << 8)), 1); // SQLITE_LOCKED_SHAREDCACHE
    assert_eq!(sqlite_retry::sqlite_is_busy_code(19), 0); // SQLITE_CONSTRAINT
    assert_eq!(sqlite_retry::sqlite_retry_delay_ms(1, 0.0, 1000.0, 25.0, 200.0), 25.0);
    assert_eq!(sqlite_retry::sqlite_retry_delay_ms(3, 100.0, 1000.0, 25.0, 200.0), 100.0);
    assert_eq!(sqlite_retry::sqlite_retry_delay_ms(5, 100.0, 1000.0, 25.0, 200.0), 200.0);
    assert_eq!(sqlite_retry::sqlite_retry_delay_ms(1, 1000.0, 1000.0, 25.0, 200.0), -1.0);
    assert_eq!(sqlite_retry::sqlite_retry_delay_ms(0, 0.0, 1000.0, 25.0, 200.0), -1.0);
}

#[test]
fn dispatch_classification_and_phase_rules() {
    // Receipt always takes precedence over transport failure.
    assert_eq!(dispatch::dispatch_receipt(1, 0, 1, 1, 0, 0, 0, 0), 1);
    assert_eq!(dispatch::dispatch_receipt(0, 1, 0, 0, 0, 0, 0, 0), 1);
    assert_eq!(dispatch::dispatch_receipt(0, 0, 1, 1, 0, 0, 0, 0), 3);
    assert_eq!(dispatch::dispatch_receipt(0, 0, 1, 0, 1, 0, 0, 0), 2);
    assert_eq!(dispatch::dispatch_receipt(0, 0, 1, 0, 0, 0, 0, 0), 0);

    // Failure kind precedence: permission > config > effect > limited > occupied > not_started > uncertain > transient > unknown
    assert_eq!(dispatch::dispatch_failure_kind(1, 1, 1, 1, 1, 1, 1, 1), 1);
    assert_eq!(dispatch::dispatch_failure_kind(0, 1, 1, 1, 1, 1, 1, 1), 2);
    assert_eq!(dispatch::dispatch_failure_kind(0, 0, 1, 1, 1, 1, 1, 1), 3);
    assert_eq!(dispatch::dispatch_failure_kind(0, 0, 0, 1, 1, 1, 1, 1), 4);
    assert_eq!(dispatch::dispatch_failure_kind(0, 0, 0, 0, 0, 0, 0, 0), 0);

    // Side effects always force AFTER_EFFECT (3); BEFORE + submitted escalates to IN_FLIGHT (2).
    assert_eq!(dispatch::dispatch_phase(1, 0, 1, 0, 0, 0, 0), 3);
    assert_eq!(dispatch::dispatch_phase(1, 1, 0, 0, 0, 0, 0), 2);
    assert_eq!(dispatch::dispatch_phase(0, 1, 0, 1, 0, 0, 0), 4);
}

#[test]
fn followup_queue_page_scan_head_prefers_user_over_internal() {
    let ptr = followups::queue_page_ptr();
    let cap = followups::queue_page_len();
    assert!(cap >= 3);
    unsafe {
        // Row 0: internal ready (flags = 1|2 = 3, ready = 10.0)
        ptr.add(0).write([3.0, 10.0]);
        // Row 1: user not ready (flags = 1, ready = 500.0)
        ptr.add(1).write([1.0, 500.0]);
        // Row 2: user ready (flags = 1, ready = 50.0)
        ptr.add(2).write([1.0, 50.0]);
    }
    // User row at index 2 (1-based = 3) must win over internal row at index 0.
    assert_eq!(followups::queue_scan_head(3, 0, 0, 100.0), 3);
    // Only inspecting first two rows returns negative internal index -1.
    assert_eq!(followups::queue_scan_head(2, 0, 0, 100.0), -1);
    // Before anything is ready, returns 0.
    assert_eq!(followups::queue_scan_head(3, 0, 0, 5.0), 0);
}

#[test]
fn access_and_peer_scope_precedence() {
    // Session active check
    assert_eq!(access::access_session_active(0, 0.0, -1.0, 0.0, 100.0, 1), 1);
    assert_eq!(access::access_session_active(1, 2.0, 2.0, 200.0, 100.0, 0), 1);
    assert_eq!(access::access_session_active(1, 1.0, 2.0, 200.0, 100.0, 0), 0);
    assert_eq!(access::access_session_active(1, 2.0, 2.0, 0.0, 100.0, 0), 0);
    assert_eq!(access::access_session_active(1, 2.0, 2.0, 200.0, 100.0, 1), 0);

    // Token hash identity precedence
    assert_eq!(access::access_token_hash_identity(0, 1, 1, 1), 0);
    assert_eq!(access::access_token_hash_identity(1, 1, 0, 0), 1);
    assert_eq!(access::access_token_hash_identity(1, 1, 2, 1), 2);
    assert_eq!(access::access_token_hash_identity(1, 0, 1, 1), 0);
    assert_eq!(access::access_token_hash_identity(1, 0, 0, 1), 2);

    // Peer live scope: revoked direct hides pair even when grant matches
    assert_eq!(peers::peer_live_scope(0, 0, 0, 0, 0, 0, 0, 0), 1);
    assert_eq!(peers::peer_live_scope(1, 1, 0, 0, 0, 0, 0, 0), 2);
    assert_eq!(peers::peer_live_scope(1, 0, 1, 1, 0, 0, 0, 0), 3);
    assert_eq!(peers::peer_live_scope(1, 0, 0, 1, 0, 0, 0, 0), 4);
    assert_eq!(peers::peer_live_scope(1, 0, 0, 0, 1, 1, 0, 1), 0);
    assert_eq!(peers::peer_live_scope(1, 0, 0, 0, 1, 0, 0, 0), 5);
    assert_eq!(peers::peer_live_scope(1, 0, 0, 0, 0, 0, 0, 1), 6);

    // Sort key: workflow + running comes before non-workflow + idle
    assert!(peers::peer_sort_key(1, 1, 1, 0, 0) < peers::peer_sort_key(0, 1, 1, 999, 0));
    assert!(peers::peer_sort_key(1, 1, 1, 0, 0) < peers::peer_sort_key(1, 0, 1, 0, 0));
}

#[test]
fn dag_host_status_and_commands_policies() {
    // DAG readiness and barrier decisions
    assert_eq!(dag::dag_readiness(1, 0, 0, 0, 0, 0, 0, 0, 0), 5); // RUNNING
    assert_eq!(dag::dag_readiness(2, 0, 0, 0, 0, 0, 0, 0, 0), 6); // FINISHED
    assert_eq!(dag::dag_readiness(0, 0, 2, 0, 0, 0, 0, 0, 0), 0); // ALL_SUCCESS READY
    assert_eq!(dag::dag_readiness(0, 0, 1, 1, 0, 0, 0, 0, 0), 3); // FAILED
    assert_eq!(dag::dag_readiness(0, 0, 1, 0, 1, 0, 0, 0, 0), 4); // UNREACHABLE
    assert_eq!(dag::dag_readiness(0, 2, 1, 1, 0, 1, 0, 0, 0), 0); // ANY_SUCCESS READY
    assert_eq!(dag::dag_barrier(2, 2, 1, 1, 1), 0); // any_success succeeds early

    // Host ownership & replay generation gates
    assert_eq!(host_ownership::host_approval_resolved(1, 0, 10), 0);
    assert_eq!(host_ownership::host_approval_resolved(0, 0, 511), 1);
    assert_eq!(host_ownership::host_approval_resolved(0, 0, 512), 2);
    assert_eq!(host_ownership::host_turn_completed(2, 1, 2), 0);
    assert_eq!(host_ownership::host_turn_completed(1, 2, 2), 0);
    assert_eq!(host_ownership::host_turn_completed(1, 1, 2), 1);
    assert_eq!(host_ownership::host_running_drop(1), 3);
    assert_eq!(host_ownership::host_running_drop(2), 0);

    assert_eq!(host_replay::host_replay_event(1, 1, 0, 5.0, 2.0, 1.0), 2); // foreign host
    assert_eq!(host_replay::host_replay_event(1, 1, 1, 1.0, 3.0, 1.0), 4); // dup acked
    assert_eq!(host_replay::host_replay_event(1, 1, 1, 2.0, 3.0, 1.0), 3); // dup unacked
    assert_eq!(host_replay::host_replay_event(1, 1, 1, 6.0, 3.0, 1.0), 1); // seq gap
    assert_eq!(host_replay::host_replay_event(1, 1, 1, 4.0, 3.0, 1.0), 0); // apply
    assert_eq!(host_replay::host_replay_ready_generation(1, 0, 1.0, 5.0), 1);
    assert_eq!(host_replay::host_replay_ready_generation(0, 0, 2.0, 5.0), 1);
    assert_eq!(host_replay::host_replay_ready_generation(0, 0, 5.0, 5.0), 0);

    // Session status convergence and command routing
    assert_eq!(session_status::session_status_history(0, 0, 0, 0, 0, 1, 0), 1);
    assert_eq!(session_status::session_status_history(0, 0, 0, 0, 0, 0, 0), 0);
    assert_eq!(commands::command_classify(1, 1, 0), 1);
    assert_eq!(commands::command_classify(1, 0, 0), 0);
    assert_eq!(commands::command_classify(2, 1, 1), 2);
    assert_eq!(commands::command_classify(2, 1, 0), 0);
    assert_eq!(commands::command_classify(5, 1, 1), 3);
}
