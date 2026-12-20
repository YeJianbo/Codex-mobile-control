//! WS client-command orchestration decisions for `attachClient`.
//!
//! Pure numeric policy: the TS transport owns protocol parsing, host effects
//! (steer / queue / receipt / socket send) and instant authorization checks;
//! every routing, preflight, guide/queue eligibility and retry decision is
//! made here so unvalidated input can never reach the guide or queue path.
//!
//! Kind codes: 1 ping, 2 focus, 3 thread.start, 4 thread.resume,
//! 5 turn.start, 6 turn.interrupt, 7 other command, 0 unknown.
//! Agent codes: 1 codex, 2 zcode, 3 antigravity, 0 other/unknown.
//! Steer error classes: 1 writer occupied, 2 not started (provably no RPC
//! sent), 3 zcode turn ended, 4 any other error (outcome may be uncertain).

const KIND_PING: i32 = 1;
const KIND_FOCUS: i32 = 2;
const KIND_THREAD_START: i32 = 3;
const KIND_THREAD_RESUME: i32 = 4;
const KIND_TURN_START: i32 = 5;
const KIND_TURN_INTERRUPT: i32 = 6;

const AGENT_CODEX: i32 = 1;
const AGENT_ZCODE: i32 = 2;

/// Route a parsed client message: 0 reject, 1 ping, 2 focus, 3 command.
/// `req_ok` is requestId validity, `thread_ok` threadId validity (focus only).
#[no_mangle]
pub extern "C" fn command_classify(kind: i32, req_ok: i32, thread_ok: i32) -> i32 {
    match kind {
        KIND_PING => {
            if req_ok == 1 {
                1
            } else {
                0
            }
        }
        KIND_FOCUS => {
            if req_ok == 1 && thread_ok == 1 {
                2
            } else {
                0
            }
        }
        _ => 3,
    }
}

/// Public-proxy gate: 1 denies the command. `agent_ok` is the TS-computed
/// publicAgentAllowed result for the model/thread agent; debug.echo is
/// always denied on the public path.
#[no_mangle]
pub extern "C" fn command_public_gate(
    kind: i32,
    via_public: i32,
    agent_ok: i32,
    is_debug_echo: i32,
) -> i32 {
    if via_public != 1 {
        return 0;
    }
    if is_debug_echo == 1 {
        return 1;
    }
    match kind {
        KIND_THREAD_START | KIND_THREAD_RESUME | KIND_TURN_START => {
            if agent_ok == 1 {
                0
            } else {
                1
            }
        }
        _ => 0,
    }
}

/// 1 when the command needs model/project preflight before handling.
#[no_mangle]
pub extern "C" fn command_preflight_needed(kind: i32) -> i32 {
    match kind {
        KIND_THREAD_START | KIND_THREAD_RESUME | KIND_TURN_START => 1,
        _ => 0,
    }
}

/// 1 when preflight model validation must run with send=true: starts begin a
/// user turn, while thread.resume only reattaches to an existing thread.
#[no_mangle]
pub extern "C" fn command_preflight_send(kind: i32) -> i32 {
    match kind {
        KIND_THREAD_START | KIND_TURN_START => 1,
        _ => 0,
    }
}

/// 1 when preflight must resolve the project/thread scope: a non-start
/// command always checks its thread access, while thread.start does so only
/// when a project path was supplied.
#[no_mangle]
pub extern "C" fn command_project_required(kind: i32, has_project_path: i32) -> i32 {
    if kind != KIND_THREAD_START || has_project_path != 0 {
        1
    } else {
        0
    }
}

/// 1 when attachment cleanup must be held: thread.start / turn.start.
#[no_mangle]
pub extern "C" fn command_begin_submission(kind: i32) -> i32 {
    match kind {
        KIND_THREAD_START | KIND_TURN_START => 1,
        _ => 0,
    }
}

/// Interrupt routing: 1 intercept through the Codex interrupt path,
/// 0 fall through to the normal command handler.
#[no_mangle]
pub extern "C" fn command_interrupt_route(kind: i32, agent: i32) -> i32 {
    if kind == KIND_TURN_INTERRUPT && agent == AGENT_CODEX {
        1
    } else {
        0
    }
}

/// Failure routing for a validated turn.start whose dispatch failed with a
/// writer-occupied error: 0 = answer with an error, 1 = guide into the live
/// reply first, 2 = queue directly. Guide is skipped when the caller opted
/// into queueing or the turn must not be steered (plan/fast). Unvalidated
/// input (`validated` = 0, including authorization/preflight failures)
/// never reaches guide or queue.
#[no_mangle]
pub extern "C" fn command_failure_route(
    kind: i32,
    validated: i32,
    replace_turn_present: i32,
    queue_if_busy: i32,
    has_thread: i32,
    err_writer_occupied: i32,
    is_plan: i32,
    is_fast: i32,
) -> i32 {
    if kind != KIND_TURN_START
        || validated != 1
        || replace_turn_present != 0
        || has_thread != 1
        || err_writer_occupied != 1
    {
        return 0;
    }
    if queue_if_busy == 0 && is_plan == 0 && is_fast == 0 {
        1
    } else {
        2
    }
}

/// 1 when a busy-writer turn.start may enter the retained followup queue.
/// Only validated messages qualify; a steer that provably never started
/// restores the original writer-occupied error and lands here, while an
/// uncertain (attempted) steer never does.
#[no_mangle]
pub extern "C" fn command_queue_eligible(
    kind: i32,
    validated: i32,
    replace_turn_present: i32,
    has_thread: i32,
    err_writer_occupied: i32,
) -> i32 {
    if kind == KIND_TURN_START
        && validated == 1
        && replace_turn_present == 0
        && has_thread == 1
        && err_writer_occupied == 1
    {
        1
    } else {
        0
    }
}

/// Guide receipt mode: 1 wrap the guide in the durable submission receipt
/// (zcode), 0 guide directly and mark guided afterwards.
#[no_mangle]
pub extern "C" fn command_receipt_mode(agent: i32) -> i32 {
    if agent == AGENT_ZCODE {
        1
    } else {
        0
    }
}

/// Classify a failed guide steer from host-computed error facts.
/// Returns the steer-error class consumed by `command_steer_decision`:
/// 1 writer occupied, 2 provably not started (no RPC sent), 3 zcode turn
/// ended, 4 any other error (outcome may be uncertain).
#[no_mangle]
pub extern "C" fn command_error_class(
    not_started: i32,
    turn_ended: i32,
    writer_occupied: i32,
) -> i32 {
    if not_started != 0 {
        2
    } else if turn_ended != 0 {
        3
    } else if writer_occupied != 0 {
        1
    } else {
        4
    }
}

/// Backoff before guide attempt `index` (0-based): 0, 1200, 2600 ms;
/// -1 when attempts are exhausted.
#[no_mangle]
pub extern "C" fn command_retry_gap(index: i32) -> i32 {
    match index {
        0 => 0,
        1 => 1200,
        2 => 2600,
        _ => -1,
    }
}

/// Guide steer transition after a failed attempt (attempt is 0-based):
/// 0 abort and restore the original writer-occupied error (steer provably
///   never started, so the retained-queue fallback may run),
/// 1 retry after the next gap,
/// 2 break to the zcode desktop-delivery fallback,
/// 3 propagate the steer error.
/// Writer-occupied retries stop after attempt 2: zcode falls through to
/// desktop delivery, other agents propagate (the caller then re-routes
/// the propagated error through `command_queue_eligible`).
#[no_mangle]
pub extern "C" fn command_steer_decision(err_class: i32, agent: i32, attempt: i32) -> i32 {
    match err_class {
        2 => 0,
        3 => {
            if agent == AGENT_ZCODE {
                2
            } else {
                3
            }
        }
        1 => {
            if attempt < 2 {
                1
            } else if agent == AGENT_ZCODE {
                2
            } else {
                3
            }
        }
        _ => 3,
    }
}

/// Zcode desktop fallback after guide retries: 0 = none (non-zcode),
/// 1 = stop the desktop turn first, then attempt delivery (last error
/// writer-occupied), 2 = attempt delivery only.
#[no_mangle]
pub extern "C" fn command_zcode_desktop(agent: i32, last_writer_occupied: i32) -> i32 {
    if agent != AGENT_ZCODE {
        return 0;
    }
    if last_writer_occupied == 1 {
        1
    } else {
        2
    }
}

// Event kinds shared by the hub/writer decisions below:
// 1 message.delta, 2 tool.output, 3 turn.completed, 4 goal.completed, 0 other.
const EV_DELTA: i32 = 1;
const EV_TOOL_OUTPUT: i32 = 2;
const EV_TURN_COMPLETED: i32 = 3;
const EV_GOAL_COMPLETED: i32 = 4;

/// Attach query validation: 0 ok, 1 invalid streamThread, 2 invalid
/// lastEventId. Both identifiers are capped at 512 chars; streamThread is
/// checked first, matching the transport's close-reason precedence.
#[no_mangle]
pub extern "C" fn command_attach_params(
    stream_present: i32,
    stream_len: i32,
    cursor_present: i32,
    cursor_len: i32,
) -> i32 {
    if stream_present != 0 && stream_len > 512 {
        1
    } else if cursor_present != 0 && cursor_len > 512 {
        2
    } else {
        0
    }
}

/// Device bookkeeping on attach: 1 touch the existing device by token hash
/// (non-admin), 2 remember a device record (admin).
#[no_mangle]
pub extern "C" fn command_device_touch(is_admin: i32) -> i32 {
    if is_admin != 0 {
        2
    } else {
        1
    }
}

/// Mobile `/ws` upgrade admission: 0 admit, 1 unauthorized, 2 device
/// certificate required. Proof is only consulted when a certificate is
/// present; without one, only the public path requires proof. The host
/// still performs the credential lookup and proof RPC in the same order.
#[no_mangle]
pub extern "C" fn command_ws_admit(
    has_identity: i32,
    identity_active: i32,
    has_cert: i32,
    proof_ok: i32,
    via_public: i32,
    cert_matches: i32,
) -> i32 {
    if has_identity == 0 || identity_active == 0 {
        return 1;
    }
    let verified = if has_cert != 0 {
        proof_ok != 0
    } else {
        via_public == 0
    };
    if !verified {
        return 2;
    }
    if has_cert != 0 && cert_matches == 0 {
        return 2;
    }
    0
}

/// Desktop `/ws/desktop` precheck, evaluated before any credential work:
/// 1 proceed to authentication (local socket and a token both present).
#[no_mangle]
pub extern "C" fn command_desktop_precheck(local_ok: i32, token_present: i32) -> i32 {
    if local_ok != 0 && token_present != 0 {
        1
    } else {
        0
    }
}

/// Desktop admission after authentication: 1 admit. Without a certificate
/// the identity alone admits; with one, proof, token validity and the
/// certificate binding must all hold.
#[no_mangle]
pub extern "C" fn command_desktop_admit(
    has_identity: i32,
    has_cert: i32,
    proof_ok: i32,
    token_valid: i32,
    cert_matches: i32,
) -> i32 {
    if has_identity == 0 {
        return 0;
    }
    if has_cert == 0 {
        return 1;
    }
    if proof_ok != 0 && token_valid != 0 && cert_matches != 0 {
        1
    } else {
        0
    }
}

/// Credential verdict reuse window: 1 reuse the cached verdict instead of
/// re-running the host credential check for this frame.
#[no_mangle]
pub extern "C" fn command_auth_reuse(has_last: i32, age_ms: i32, window_ms: i32) -> i32 {
    if has_last != 0 && age_ms >= 0 && age_ms < window_ms {
        1
    } else {
        0
    }
}

/// 1 when a heartbeat sweep lag crosses the event-loop stall threshold.
#[no_mangle]
pub extern "C" fn command_stall_detected(delay_ms: i32, threshold_ms: i32) -> i32 {
    if delay_ms >= threshold_ms {
        1
    } else {
        0
    }
}

/// 1 when events arriving during a history flush exceed the bridge cap and
/// the client must reconnect to restore history.
#[no_mangle]
pub extern "C" fn command_arriving_over(count: i32, cap: i32) -> i32 {
    if count >= cap {
        1
    } else {
        0
    }
}

/// 1 when a history-write failure is the first one and must surface the
/// user-facing warning exactly once.
#[no_mangle]
pub extern "C" fn command_history_warn_once(has_existing_error: i32) -> i32 {
    if has_existing_error == 0 {
        1
    } else {
        0
    }
}

/// Grace period (ms) after a backpressure close before terminating a
/// client whose close handshake never completes.
#[no_mangle]
pub extern "C" fn command_close_grace_ms() -> i32 {
    1000
}

/// 1 when the event kind carries a live stream timestamp (high-rate delta
/// or tool output frames).
#[no_mangle]
pub extern "C" fn command_stream_marked(kind: i32) -> i32 {
    match kind {
        EV_DELTA | EV_TOOL_OUTPUT => 1,
        _ => 0,
    }
}

/// 1 when a completion event from a subagent thread must carry the
/// subagent marker.
#[no_mangle]
pub extern "C" fn command_completed_tag(kind: i32, is_subagent: i32) -> i32 {
    if (kind == EV_TURN_COMPLETED || kind == EV_GOAL_COMPLETED) && is_subagent != 0 {
        1
    } else {
        0
    }
}

/// 1 when control listeners must also receive the event; high-rate delta
/// frames go to live listeners only.
#[no_mangle]
pub extern "C" fn command_notify_control(kind: i32) -> i32 {
    if kind != EV_DELTA {
        1
    } else {
        0
    }
}
