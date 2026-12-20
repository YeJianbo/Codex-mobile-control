//! Settlement of one claimed Huddle dispatch row after the delivery attempt.
//! Mirrors the post-delivery transitions in `crossHarnessTasks.ts`
//! (`markPeerDelivered`/`failPeerMessage`, the guide and steer branches, and
//! their Gemini counterparts): `local` settles `peer_messages`, `remote`
//! settles inbound `gemini_peer_messages` only.
//!
//! Every action is a single CAS update keyed by message id and the claim
//! `dispatchToken`, guarded to the pre-terminal states `queued`/`sending`,
//! so a stale token or an already terminal row can never be revived. A
//! successful update clears `dispatchToken`/`dispatchUntil` (both added by
//! the caller-side migration), releasing the claim. No transaction is
//! opened; SQL errors propagate to the caller, who owns it.
//!
//! Action mapping: `delivered` stamps requestId/guide (when supplied),
//! error NULL and `deliveredAt`; `failed` stamps the truncated error and
//! `completedAt` (locally also `failedAt` plus the old result semantics
//! gated on the round row); `pending` keeps `sending` for the next receipt
//! read; `queued` is the capacity rollback (error cleared) or, with
//! `guide="failed"`, the explicit guide-not-written rollback; `inbox` is
//! the local steer downgrade to a mailbox row. The remote table has no
//! `guide`, `failedAt` or `deliveryMode` columns, so those fields are
//! local-only and `inbox` does not apply remotely.

use rusqlite::params;
use serde_json::Value;

const ERROR_UTF16_LIMIT: usize = 500;

// JS `slice(0, 500)` counts UTF-16 code units; keep the same bound so a
// stored error never exceeds what the TS writes produced.
fn truncate_utf16(value: &str, limit: usize) -> &str {
    let mut units = 0;
    for (index, ch) in value.char_indices() {
        let width = ch.len_utf16();
        if units + width > limit {
            return &value[..index];
        }
        units += width;
    }
    value
}

fn required<'a>(input: &'a Value, key: &str) -> rusqlite::Result<&'a str> {
    input
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(rusqlite::Error::InvalidQuery)
}

fn optional<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

// `requestId=COALESCE(?1,requestId)` and `guide=COALESCE(?2,guide)`: an
// absent field keeps the stored value, a supplied one replaces it (the
// guide claim pre-stamps requestId with the row id, which a plain
// follow-up delivery must not erase).
const SQL_LOCAL_DELIVERED: &str = "UPDATE peer_messages SET state='delivered',\
    requestId=COALESCE(?1,requestId),guide=COALESCE(?2,guide),error=NULL,deliveredAt=?3,\
    dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?4 AND dispatchToken=?5 AND state IN ('queued','sending')";

// `resultState`/`resultError` keep the TS semantics: they are only seeded
// from this failure when a round row exists for the stable roundId, and an
// existing result is never overwritten.
const SQL_LOCAL_FAILED: &str = "UPDATE peer_messages SET state='failed',error=?1,failedAt=?2,\
    completedAt=COALESCE(completedAt,?2),\
    resultState=CASE WHEN resultState IS NULL \
        AND EXISTS(SELECT 1 FROM rounds WHERE rounds.id=peer_messages.roundId) \
        THEN 'failed' ELSE resultState END,\
    resultError=CASE WHEN EXISTS(SELECT 1 FROM rounds WHERE rounds.id=peer_messages.roundId) \
        THEN COALESCE(resultError,?1) ELSE resultError END,\
    dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?3 AND dispatchToken=?4 AND state IN ('queued','sending')";

// Capacity contention: nothing was submitted, so the row goes back to
// `queued` with its error cleared and the next tick retries the round.
const SQL_LOCAL_QUEUED: &str = "UPDATE peer_messages SET state='queued',error=NULL,\
    dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?1 AND dispatchToken=?2 AND state IN ('queued','sending')";

// A guide refusal raised before anything was written proves the text never
// reached the running turn: requeue it (as an ordinary follow-up) with
// `guide='failed'` and the refusal as the error.
const SQL_LOCAL_QUEUED_GUIDE_FAILED: &str = "UPDATE peer_messages SET \
    state='queued',guide='failed',error=?1,dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?2 AND dispatchToken=?3 AND state IN ('queued','sending')";

// Receipt not settled yet: stay `sending` so the next tick re-reads the
// receipt instead of submitting the same round twice. A supplied
// requestId/error is recorded; absent fields keep the stored values.
const SQL_LOCAL_PENDING: &str = "UPDATE peer_messages SET state='sending',\
    requestId=COALESCE(?1,requestId),error=COALESCE(?2,error),\
    dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?3 AND dispatchToken=?4 AND state IN ('queued','sending')";

// Live-steer downgrade: the text was not written into the turn, so the row
// becomes a plain mailbox entry the target reads in its own turn.
const SQL_LOCAL_INBOX: &str = "UPDATE peer_messages SET deliveryMode='mailbox',\
    state='inboxed',deliveredAt=COALESCE(deliveredAt,?1),guide='failed',error=NULL,\
    requestId=NULL,dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?2 AND dispatchToken=?3 AND state IN ('queued','sending')";

const SQL_REMOTE_DELIVERED: &str = "UPDATE gemini_peer_messages SET state='delivered',\
    requestId=COALESCE(?1,requestId),error=NULL,deliveredAt=?2,\
    dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?3 AND dispatchToken=?4 AND direction='inbound' \
    AND state IN ('queued','sending')";

// The remote failure stamps no result fields: the round's terminal outcome
// lands on the row separately when the round itself settles.
const SQL_REMOTE_FAILED: &str = "UPDATE gemini_peer_messages SET state='failed',error=?1,\
    completedAt=COALESCE(completedAt,?2),dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?3 AND dispatchToken=?4 AND direction='inbound' \
    AND state IN ('queued','sending')";

const SQL_REMOTE_QUEUED: &str = "UPDATE gemini_peer_messages SET state='queued',error=NULL,\
    dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?1 AND dispatchToken=?2 AND direction='inbound' \
    AND state IN ('queued','sending')";

const SQL_REMOTE_PENDING: &str = "UPDATE gemini_peer_messages SET state='sending',\
    requestId=COALESCE(?1,requestId),error=COALESCE(?2,error),\
    dispatchToken=NULL,dispatchUntil=NULL \
    WHERE id=?3 AND dispatchToken=?4 AND direction='inbound' \
    AND state IN ('queued','sending')";

const MERGED_PENDING: &str = "merged-pending";

// Rows merged into the head's round share its claim token. They are marked
// delivered without a round of their own; `resultState='merged'` says the
// merged turn carried them and that they have no independent result. A
// pending receipt keeps them out of the scan/outcome lanes until the head
// settles, then the requestId cascade completes them.
fn cascade_token_group(
    db: &rusqlite::Connection,
    head: &str,
    token: &str,
    action: &str,
    request_id: Option<&str>,
    error: Option<&str>,
    now: &str,
) -> rusqlite::Result<()> {
    let scope = "dispatchToken=?1 AND id<>?2 AND state IN ('queued','sending') \
        AND resultState IS NULL AND COALESCE(deliveryMode,'followup')!='mailbox'";
    match action {
        "delivered" => {
            db.execute(
                &format!(
                    "UPDATE peer_messages SET state='delivered',requestId=COALESCE(?3,requestId),\
                 error=NULL,deliveredAt=?4,completedAt=?4,resultState='merged',resultError=NULL,\
                 dispatchToken=NULL,dispatchUntil=NULL WHERE {scope}"
                ),
                params![token, head, request_id, now],
            )?;
        }
        "failed" => {
            db.execute(
                &format!(
                    "UPDATE peer_messages SET state='failed',error=?3,failedAt=?4,\
                 completedAt=COALESCE(completedAt,?4),resultState=NULL,dispatchToken=NULL,\
                 dispatchUntil=NULL WHERE {scope}"
                ),
                params![token, head, error, now],
            )?;
        }
        "queued" => {
            db.execute(
                &format!(
                    "UPDATE peer_messages SET state='queued',error=NULL,requestId=NULL,\
                 resultState=NULL,dispatchToken=NULL,dispatchUntil=NULL WHERE {scope}"
                ),
                params![token, head],
            )?;
        }
        "pending" => {
            db.execute(
                &format!(
                    "UPDATE peer_messages SET state='sending',requestId=COALESCE(?3,requestId),\
                 resultState=?4,error=NULL,dispatchToken=NULL,dispatchUntil=NULL WHERE {scope}"
                ),
                params![token, head, request_id, MERGED_PENDING],
            )?;
        }
        _ => {}
    }
    Ok(())
}

fn cascade_pending_followers(
    db: &rusqlite::Connection,
    head: &str,
    request_id: Option<&str>,
    action: &str,
    error: Option<&str>,
    now: &str,
) -> rusqlite::Result<()> {
    let Some(request_id) = request_id else {
        return Ok(());
    };
    let scope = "requestId=?1 AND id<>?2 AND state='sending' AND resultState=?3";
    match action {
        "delivered" => {
            db.execute(
                &format!(
                    "UPDATE peer_messages SET state='delivered',resultState='merged',\
                 error=NULL,resultError=NULL,deliveredAt=COALESCE(deliveredAt,?4),completedAt=?4,\
                 dispatchToken=NULL,dispatchUntil=NULL WHERE {scope}"
                ),
                params![request_id, head, MERGED_PENDING, now],
            )?;
        }
        "failed" => {
            db.execute(
                &format!(
                    "UPDATE peer_messages SET state='failed',error=?4,failedAt=?5,\
                 completedAt=COALESCE(completedAt,?5),resultState=NULL,dispatchToken=NULL,\
                 dispatchUntil=NULL WHERE {scope}"
                ),
                params![request_id, head, MERGED_PENDING, error, now],
            )?;
        }
        "queued" => {
            db.execute(
                &format!(
                    "UPDATE peer_messages SET state='queued',error=NULL,requestId=NULL,\
                 resultState=NULL,dispatchToken=NULL,dispatchUntil=NULL WHERE {scope}"
                ),
                params![request_id, head, MERGED_PENDING],
            )?;
        }
        _ => {}
    }
    Ok(())
}

/// Settles one claimed dispatch row. Returns `true` when the CAS matched
/// exactly the claimed row in `queued`/`sending` (and cleared its claim);
/// a wrong token, a terminal row, or a non-inbound remote row matches
/// nothing and returns `false` without writing.
pub fn finish(db: &rusqlite::Connection, input: &Value, now: &str) -> rusqlite::Result<bool> {
    let lane = required(input, "lane")?;
    let id = required(input, "id")?;
    let token = required(input, "token")?;
    let action = required(input, "action")?;
    let request_id = optional(input, "requestId");
    let error = optional(input, "error").map(|value| truncate_utf16(value, ERROR_UTF16_LIMIT));
    let guide = optional(input, "guide");
    if let Some(guide) = guide {
        if !matches!(guide, "live" | "native-queue" | "failed") {
            return Err(rusqlite::Error::InvalidQuery);
        }
    }
    let changed = match (lane, action) {
        ("local", "delivered") => db.execute(
            SQL_LOCAL_DELIVERED,
            params![request_id, guide, now, id, token],
        )?,
        ("local", "failed") => db.execute(SQL_LOCAL_FAILED, params![error, now, id, token])?,
        ("local", "queued") if guide == Some("failed") => {
            db.execute(SQL_LOCAL_QUEUED_GUIDE_FAILED, params![error, id, token])?
        }
        ("local", "queued") => db.execute(SQL_LOCAL_QUEUED, params![id, token])?,
        ("local", "pending") => {
            db.execute(SQL_LOCAL_PENDING, params![request_id, error, id, token])?
        }
        ("local", "inbox") => db.execute(SQL_LOCAL_INBOX, params![now, id, token])?,
        ("remote", "delivered") => {
            db.execute(SQL_REMOTE_DELIVERED, params![request_id, now, id, token])?
        }
        ("remote", "failed") => db.execute(SQL_REMOTE_FAILED, params![error, now, id, token])?,
        ("remote", "queued") => db.execute(SQL_REMOTE_QUEUED, params![id, token])?,
        ("remote", "pending") => {
            db.execute(SQL_REMOTE_PENDING, params![request_id, error, id, token])?
        }
        // `inbox` is the local steer downgrade; the remote table has no
        // mailbox downgrade transition.
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    if changed == 1 && lane == "local" {
        let stored: Option<String> = db.query_row(
            "SELECT requestId FROM peer_messages WHERE id=?1",
            params![id],
            |r| r.get(0),
        )?;
        let effective = stored.as_deref().or(request_id);
        cascade_token_group(db, id, token, action, effective, error, now)?;
        cascade_pending_followers(db, id, effective, action, error, now)?;
    }
    Ok(changed == 1)
}
