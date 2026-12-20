//! Terminal round results for peer messages, applied by roundId through the
//! existing unique/round indexes. Only rows still awaiting a result match, so
//! repeated terminal reports cannot move completedAt.

use rusqlite::{params, Connection};

const ERROR_UTF16_LIMIT: usize = 500;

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

pub fn record(
    db: &Connection,
    round: &str,
    state: &str,
    error: Option<&str>,
    accepted: bool,
    now: &str,
) -> rusqlite::Result<()> {
    let result_error = error
        .filter(|value| !value.is_empty())
        .map(|value| truncate_utf16(value, ERROR_UTF16_LIMIT));
    let accepted = if accepted { 1_i64 } else { 0_i64 };
    db.prepare(
        "UPDATE peer_messages SET resultState=?2,resultError=?3,completedAt=?4,\
         dispatchToken=CASE WHEN ?5 THEN NULL ELSE dispatchToken END,\
         dispatchUntil=CASE WHEN ?5 THEN NULL ELSE dispatchUntil END,\
         requestId=CASE WHEN ?5 AND state IN ('queued','sending') THEN COALESCE((SELECT requestId FROM rounds WHERE id=?1),requestId) ELSE requestId END,\
         state=CASE WHEN ?5 AND state IN ('queued','sending') THEN 'delivered' ELSE state END,\
         deliveredAt=CASE WHEN ?5 AND state IN ('queued','sending') THEN COALESCE(deliveredAt,?4) ELSE deliveredAt END \
         WHERE roundId=?1 AND resultState IS NULL \
         AND COALESCE(deliveryMode,'followup')!='mailbox' \
         AND ((state IN ('queued','sending') AND deliveryMode='followup') \
           OR (state='delivered' AND (guide IS NULL OR guide='failed')))",
    )?
    .execute(params![round, state, result_error, now, accepted])?;
    db.prepare(
        "UPDATE gemini_peer_messages SET resultState=?2,resultError=?3,completedAt=?4,\
         dispatchToken=CASE WHEN ?5 THEN NULL ELSE dispatchToken END,\
         dispatchUntil=CASE WHEN ?5 THEN NULL ELSE dispatchUntil END,\
         requestId=CASE WHEN ?5 AND state IN ('queued','sending') THEN COALESCE((SELECT requestId FROM rounds WHERE id=?1),requestId) ELSE requestId END,\
         state=CASE WHEN ?5 AND state IN ('queued','sending') THEN 'delivered' ELSE state END,\
         deliveredAt=CASE WHEN ?5 AND state IN ('queued','sending') THEN COALESCE(deliveredAt,?4) ELSE deliveredAt END \
         WHERE roundId=?1 AND direction='inbound' AND resultState IS NULL",
    )?
    .execute(params![round, state, result_error, now, accepted])?;
    Ok(())
}
