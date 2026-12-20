//! Gateway access decisions for `routes/auth.ts` and `routes/roleAuth.ts`.
//!
//! Pure scalar policy: the host keeps every credential, token store, session
//! map and logout log, and passes only boolean/numeric facts across the
//! boundary. Raw tokens and their digests never enter WASM and are never
//! logged here; the timing-safe comparisons that need the secret bytes stay
//! on the host, which supplies their boolean outcome as a fact. What moves
//! here is the precedence: session expiry vs logout vs generation, admin vs
//! device credential validity, the admin-token hint, the Rust `authorize`
//! reply post-checks, requireAdmin's 401/403 order, grant shapes issued by
//! the native gateway, and the direct-read permit gate.

const HINT_TRUE: i32 = 1;
const HINT_FALSE: i32 = 2;

const IDENTITY_NULL: i32 = 0;
const IDENTITY_ADMIN: i32 = 1;
const IDENTITY_DEVICE: i32 = 2;

const ADMIN_ALLOW: i32 = 0;
const ADMIN_UNAUTHORIZED: i32 = 1;
const ADMIN_LOCAL_ONLY: i32 = 2;
const ADMIN_PROXY: i32 = 3;
const ADMIN_FORBIDDEN: i32 = 4;

const DISALLOW_PROXY_FALSE: i32 = 0;

const METHOD_GET: i32 = 1;
const METHOD_HEAD: i32 = 2;

/// Live-session check. 1 = active. An identity without a session is active
/// on this axis. Otherwise the gateway generation must be current (a
/// negative generation means the gateway is not ready), the session must
/// not be logged out, and its expiry must be in the future. Generation and
/// expiry are f64 because JS timestamps and generations cross as doubles;
/// a missing generation/expiry arrives as NaN and never matches. An expiry
/// of exactly 0 is the host's "missing" marker and is never active.
#[no_mangle]
pub extern "C" fn access_session_active(
    has_session: i32,
    session_generation: f64,
    current_generation: f64,
    session_expires_at: f64,
    now_ms: f64,
    logged_out: i32,
) -> i32 {
    if has_session != 1 {
        return 1;
    }
    if current_generation >= 0.0
        && session_generation == current_generation
        && session_expires_at != 0.0
        && session_expires_at > now_ms
        && logged_out != 1
    {
        1
    } else {
        0
    }
}

/// Credential check behind `isIdentityActive`. 1 = active. The host passes
/// only the fact it actually read: `admin_matches` for admin identities
/// (compared against the current admin digest, so a rotated token fails),
/// `device_valid` for device identities. A missing token hash is inactive.
#[no_mangle]
pub extern "C" fn access_credential_active(
    token_hash_present: i32,
    is_admin: i32,
    admin_matches: i32,
    device_valid: i32,
) -> i32 {
    if token_hash_present != 1 {
        return 0;
    }
    if is_admin == 1 {
        return if admin_matches == 1 { 1 } else { 0 };
    }
    if device_valid == 1 {
        1
    } else {
        0
    }
}

/// `authenticateTokenHash` precedence. `hint_code`: 0 = no hint, 1 = hint
/// true, 2 = hint false. Returns 0 = no identity, 1 = admin, 2 = device.
/// An admin-hash match wins unless the hint says false; an explicit true
/// hint with no admin match rejects without consulting the device store.
#[no_mangle]
pub extern "C" fn access_token_hash_identity(
    token_hash_present: i32,
    admin_matches: i32,
    hint_code: i32,
    device_valid: i32,
) -> i32 {
    if token_hash_present != 1 {
        return IDENTITY_NULL;
    }
    if admin_matches == 1 && hint_code != HINT_FALSE {
        return IDENTITY_ADMIN;
    }
    if hint_code == HINT_TRUE {
        return IDENTITY_NULL;
    }
    if device_valid == 1 {
        IDENTITY_DEVICE
    } else {
        IDENTITY_NULL
    }
}

/// `requireAdmin` decision. `disallow_proxy_code`: 0 = explicitly false,
/// 1 = true, 2 = unset (the host default is "disallow"). Returns 0 = allow,
/// 1 = unauthorized (401), 2 = local-only violation, 3 = public-proxy
/// violation, 4 = not an administrator (403). The host maps 2 and 3 to its
/// reply messages; both keep precedence over the admin check, and a missing
/// access block fails every access flag.
#[no_mangle]
pub extern "C" fn access_require_admin(
    has_identity: i32,
    local_only: i32,
    disallow_proxy_code: i32,
    has_access: i32,
    access_local: i32,
    access_proxy: i32,
    access_admin: i32,
    access_local_admin: i32,
    access_allow_proxy_admin: i32,
) -> i32 {
    if has_identity != 1 {
        return ADMIN_UNAUTHORIZED;
    }
    let local = has_access == 1 && access_local == 1;
    if local_only == 1 && !local {
        return ADMIN_LOCAL_ONLY;
    }
    if disallow_proxy_code != DISALLOW_PROXY_FALSE && has_access == 1 && access_proxy == 1 {
        return ADMIN_PROXY;
    }
    let allowed = if local_only == 1 {
        has_access == 1 && access_local_admin == 1
    } else if disallow_proxy_code == DISALLOW_PROXY_FALSE {
        has_access == 1 && access_allow_proxy_admin == 1
    } else {
        has_access == 1 && access_admin == 1
    };
    if allowed {
        ADMIN_ALLOW
    } else {
        ADMIN_FORBIDDEN
    }
}

/// Post-authorize reply check in `GatewayAuthManager.authorize`: 1 = keep
/// the identity. Every structural fact must hold, the identity must still
/// be active, and a non-admin identity must name the device its token hash
/// maps to. The host reads the active/device facts only when the structural
/// facts already pass, matching the original short-circuit order.
#[no_mangle]
pub extern "C" fn access_authorize_ok(
    has_value: i32,
    published_same: i32,
    generation_same: i32,
    is_admin_bool: i32,
    has_access: i32,
    guard_valid: i32,
    identity_active: i32,
    is_admin: i32,
    has_device_id: i32,
    device_matches: i32,
) -> i32 {
    if has_value != 1
        || published_same != 1
        || generation_same != 1
        || is_admin_bool != 1
        || has_access != 1
        || guard_valid != 1
        || identity_active != 1
    {
        return 0;
    }
    if is_admin == 1 {
        return 1;
    }
    if has_device_id == 1 && device_matches == 1 {
        1
    } else {
        0
    }
}

/// Shape check for a session/ticket grant returned by the native gateway:
/// the id must be a string matching the credential-id pattern and the
/// expiry a safe integer. The host supplies each fact; all four must hold.
#[no_mangle]
pub extern "C" fn access_grant_ok(
    is_string: i32,
    credential_id_ok: i32,
    is_number: i32,
    safe_integer: i32,
) -> i32 {
    if is_string == 1 && credential_id_ok == 1 && is_number == 1 && safe_integer == 1 {
        1
    } else {
        0
    }
}

/// Direct-read permit gate: only GET/HEAD requests carrying a well-formed
/// nonce (host-checked) may receive the permit reply. `method_code`:
/// 1 = GET, 2 = HEAD, anything else = refused.
#[no_mangle]
pub extern "C" fn access_direct_read_permit(method_code: i32, nonce_ok: i32) -> i32 {
    if (method_code == METHOD_GET || method_code == METHOD_HEAD) && nonce_ok == 1 {
        1
    } else {
        0
    }
}

