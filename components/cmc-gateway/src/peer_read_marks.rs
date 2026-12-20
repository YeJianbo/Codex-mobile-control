//! Recipient read/processed marks over an already-merged peer-history page,
//! plus the external-hint claim. Mirrors the marking loop in `peerHistory`
//! and the atomic update in `takeExternalHint` (crossHarnessTasks.ts).
//!
//! `mark` re-checks every original condition before writing: remote
//! `direction` rows and rows not addressed to this participant are skipped
//! in the page, and the UPDATE itself re-validates recipient identity,
//! state, expiry and grant liveness against the current row. A row that is
//! already read (plain mark) or already processed stamps nothing and does
//! not count towards the return value. On a successful write the in-page
//! row is synced the way the TS loop synced it (`??` keeps existing
//! stamps). The return value is the TS `external` flag: true only when a
//! changed row's `senderTaskId` starts with `prefix`, i.e. the caller
//! should broadcast an external-mail change. No transaction is opened;
//! SQL errors propagate to the caller, who owns the transaction.

use rusqlite::params;
use serde_json::{Map, Value};

// Every UPDATE re-checks the TS `active` predicate inline (?1 is `now`):
// not expired and, when grant-bound, the grant is not revoked.
const SQL_READ: &str = "UPDATE peer_messages SET state='read',readAt=?1 \
    WHERE id=?2 AND targetTaskId=?3 AND targetChildId=?4 AND state='inboxed' \
    AND (ackPolicy IS NULL OR ackStatus IS NOT NULL) \
    AND (expiresAt IS NULL OR expiresAt>?1) \
    AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g \
    WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))";

// `processedAt IS NULL` is the duplicate guard: a row the recipient already
// confirmed (here or concurrently) is neither rewritten nor re-broadcast.
const SQL_PROCESSED: &str = "UPDATE peer_messages SET \
    processedAt=COALESCE(processedAt,?1),processedBy=COALESCE(processedBy,?2), \
    state=CASE WHEN state='inboxed' THEN 'read' ELSE state END,readAt=COALESCE(readAt,?1) \
    WHERE id=?3 AND targetTaskId=?4 AND targetChildId=?5 \
    AND (ackPolicy IS NULL OR ackStatus IS NOT NULL) \
    AND state IN ('inboxed','read','delivered') AND processedAt IS NULL \
    AND (expiresAt IS NULL OR expiresAt>?1) \
    AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g \
    WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))";

const SQL_CLAIM_HINT: &str = "UPDATE peer_messages SET hintedAt=?1 \
    WHERE id=?2 AND targetTaskId=?3 AND targetChildId=?4 AND state='inboxed' \
    AND hintedAt IS NULL AND hintClaim IS NULL AND senderTaskId GLOB ?5 AND senderChildId=senderTaskId AND parentId=senderTaskId AND grantId IS NULL \
    AND (expiresAt IS NULL OR expiresAt>?1)";

fn text<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

// TS `??`: fill only a missing/null stamp, never overwrite an existing one.
fn fill(obj: &mut Map<String, Value>, key: &str, value: &str) {
    if matches!(obj.get(key), None | Some(Value::Null)) {
        obj.insert(key.to_owned(), Value::String(value.to_owned()));
    }
}

pub fn mark(
    db: &rusqlite::Connection,
    task: &str,
    child: &str,
    page: &mut [Value],
    processed: bool,
    now: &str,
    prefix: &str,
) -> rusqlite::Result<bool> {
    let mut external = false;
    for row in page.iter_mut() {
        let Some(obj) = row.as_object_mut() else {
            continue;
        };
        // Remote (gemini_peer_messages) rows are never marked here.
        if obj.contains_key("direction") {
            continue;
        }
        if obj.get("targetTaskId").and_then(Value::as_str) != Some(task) {
            continue;
        }
        // An explicit handoff closes only on its ack reply (or an explicit
        // skip by the caller), never on a mere read; keep it inboxed so the
        // reminder survives until then.
        if text(obj, "ackPolicy").is_some() && text(obj, "ackStatus").is_none() {
            continue;
        }
        let state = obj
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if processed {
            if !matches!(state.as_str(), "inboxed" | "read" | "delivered") {
                continue;
            }
            if text(obj, "processedAt").is_some() {
                continue;
            }
            let Some(id) = text(obj, "id").map(str::to_owned) else {
                continue;
            };
            if db.execute(SQL_PROCESSED, params![now, child, id, task, child])? != 1 {
                continue;
            }
            if state == "inboxed" {
                obj.insert("state".to_owned(), Value::String("read".to_owned()));
            }
            fill(obj, "readAt", now);
            fill(obj, "processedAt", now);
            fill(obj, "processedBy", child);
        } else {
            if state != "inboxed" {
                continue;
            }
            let Some(id) = text(obj, "id").map(str::to_owned) else {
                continue;
            };
            if db.execute(SQL_READ, params![now, id, task, child])? != 1 {
                continue;
            }
            obj.insert("state".to_owned(), Value::String("read".to_owned()));
            obj.insert("readAt".to_owned(), Value::String(now.to_owned()));
        }
        if obj
            .get("senderTaskId")
            .and_then(Value::as_str)
            .is_some_and(|sender| sender.starts_with(prefix))
        {
            external = true;
        }
    }
    Ok(external)
}

/// Atomic `hintedAt` stamp for one external-hint candidate. The candidate
/// query and mail-scope decision stay with the caller; this re-checks every
/// original `takeExternalHint` condition (recipient child, inboxed,
/// unhinted/unclaimed, prefixed sender, unexpired) plus the recipient task
/// and grant liveness, so a raced or revoked row claims nothing.
pub fn claim_hint(
    db: &rusqlite::Connection,
    task: &str,
    child: &str,
    id: &str,
    now: &str,
    prefix: &str,
) -> rusqlite::Result<bool> {
    let pattern = format!("{prefix}*");
    Ok(db.execute(SQL_CLAIM_HINT, params![now, id, task, child, pattern])? == 1)
}
