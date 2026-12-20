//! Fixed batch members and their frozen-round outcomes for barrier passes.
//! Mirrors the effective fields of crossHarnessTasks.ts batchMemberOutcome:
//! members always come from batch_members (batchId, parentId) in ordinal
//! order and keep their place when the joined round row is missing.
//! Read-only: no task or dispatchCommand lookup, no transaction.

use rusqlite::{params, Connection};
use serde_json::{Map, Value};

struct Outcome {
    state: String,
    result: String,
    error: Option<String>,
    result_version: Option<String>,
    terminal: bool,
    consumed: bool,
}

struct MemberRow {
    task_id: String,
    round_id: String,
    ordinal: i64,
    label: Option<String>,
    notification_id: Option<String>,
    parent_notified_at: Option<String>,
    delivered_at: Option<String>,
    delivery_uncertain_at: Option<String>,
}

fn truthy(value: &Option<String>) -> bool {
    value.as_deref().is_some_and(|text| !text.is_empty())
}

fn terminal_state(state: &str) -> bool {
    matches!(state, "completed" | "failed" | "interrupted" | "cancelled")
}

fn nullable(value: Option<String>) -> Value {
    value.map(Value::String).unwrap_or(Value::Null)
}

// The branch order, state list and consumed rule follow batchMemberOutcome:
// queued wins over cancelled, a truthy completion (even malformed JSON)
// still exposes resultVersion/consumed, and parentStopAt consumes only an
// interrupted or cancelled outcome.
fn resolve(
    queue_state: Option<&str>,
    local_state: Option<&str>,
    local_error: Option<&str>,
    has_completion: bool,
    completion_state: Option<&str>,
    completion_result: &str,
    completion_error: Option<&str>,
    raw_result_version: &Option<String>,
    parent_consumed_at: &Option<String>,
    parent_consumed_version: &Option<String>,
    parent_stop_at: &Option<String>,
) -> Outcome {
    let mut state = "unknown".to_string();
    let mut result = String::new();
    let mut error = None;
    let mut result_version = None;
    let mut terminal = false;
    let mut consumed = false;

    if queue_state == Some("queued") {
        state = "queued".to_string();
    } else if queue_state == Some("cancelled") || local_state == Some("cancelled") {
        state = "cancelled".to_string();
        terminal = true;
        if let Some(message) = local_error.filter(|text| !text.is_empty()) {
            error = Some(message.to_string());
        }
    } else if has_completion {
        if let Some(value) = completion_state {
            state = value.to_string();
        }
        result = completion_result.to_string();
        if let Some(message) = completion_error.filter(|text| !text.is_empty()) {
            error = Some(message.to_string());
        }
        result_version = raw_result_version.clone();
        terminal = terminal_state(&state);
        consumed = truthy(parent_consumed_at)
            && parent_consumed_version.as_deref() == raw_result_version.as_deref();
    } else if let Some(value) = local_state.filter(|text| terminal_state(text)) {
        state = value.to_string();
        terminal = true;
    }

    if truthy(parent_stop_at) && matches!(state.as_str(), "interrupted" | "cancelled") {
        consumed = true;
    }

    Outcome {
        state,
        result,
        error,
        result_version,
        terminal,
        consumed,
    }
}

fn emit(rows: &mut Vec<Value>, row: MemberRow, outcome: Outcome, details: bool) {
    let mut member = Map::new();
    member.insert("taskId".to_string(), Value::String(row.task_id));
    member.insert("roundId".to_string(), Value::String(row.round_id));
    member.insert("ordinal".to_string(), Value::from(row.ordinal));
    member.insert("label".to_string(), nullable(row.label));
    member.insert("state".to_string(), Value::String(outcome.state.clone()));
    member.insert("terminal".to_string(), Value::Bool(outcome.terminal));
    member.insert("consumed".to_string(), Value::Bool(outcome.consumed));
    member.insert(
        "resultVersion".to_string(),
        nullable(outcome.result_version),
    );
    member.insert("notificationId".to_string(), nullable(row.notification_id));
    member.insert(
        "parentNotifiedAt".to_string(),
        nullable(row.parent_notified_at),
    );
    member.insert("deliveredAt".to_string(), nullable(row.delivered_at));
    member.insert(
        "deliveryUncertainAt".to_string(),
        nullable(row.delivery_uncertain_at),
    );
    if details {
        member.insert("result".to_string(), Value::String(outcome.result));
        if let Some(message) = outcome.error {
            member.insert("error".to_string(), Value::String(message));
        }
    } else if outcome.state == "failed" {
        // Compact callers only need the failure message for urgency checks.
        if let Some(message) = outcome.error {
            member.insert("error".to_string(), Value::String(message));
        }
    }
    rows.push(Value::Object(member));
}

const SQL_COMPACT: &str = "\
SELECT b.taskId,b.roundId,b.ordinal,b.label,\
 r.queueState,r.localState,r.resultVersion,\
 r.parentConsumedAt,r.parentConsumedVersion,r.parentStopAt,\
 r.notificationId,r.parentNotifiedAt,r.deliveredAt,r.deliveryUncertainAt,\
 CASE WHEN r.completion IS NOT NULL AND r.completion<>'' THEN 1 ELSE 0 END,\
 CASE WHEN json_valid(r.completion) THEN \
   CASE WHEN json_type(r.completion,'$.state')='text' \
     THEN CAST(json_extract(r.completion,'$.state') AS TEXT) END \
 END,\
 CASE WHEN json_valid(r.completion) THEN \
   CASE WHEN json_type(r.completion,'$.state')='text' \
     AND CAST(json_extract(r.completion,'$.state') AS TEXT)='failed' THEN \
     CASE WHEN json_type(r.completion,'$.error')='text' \
       AND json_extract(r.completion,'$.error')<>'' \
       THEN CAST(json_extract(r.completion,'$.error') AS TEXT) END \
   END \
 END, r.roundInputTokens,r.roundCachedTokens,
 CASE WHEN r.completionState='completed' AND json_valid(r.completion)
      THEN json_extract(r.completion,'$.lastModelAt') END
 FROM batch_members b \
 LEFT JOIN rounds r ON r.id=b.roundId AND r.taskId=b.taskId \
 WHERE b.batchId=?1 AND b.parentId=?2 ORDER BY b.ordinal";

const SQL_DETAILS: &str = "\
SELECT b.taskId,b.roundId,b.ordinal,b.label,\
 r.queueState,r.localState,r.localError,r.resultVersion,\
 r.parentConsumedAt,r.parentConsumedVersion,r.parentStopAt,\
 r.notificationId,r.parentNotifiedAt,r.deliveredAt,r.deliveryUncertainAt,\
 r.completion,t.name,t.projectPath,
 CASE WHEN trim(coalesce(b.label,''))='' AND trim(coalesce(t.name,''))=''
 THEN (SELECT f.dispatchCommand FROM rounds f WHERE f.taskId=t.id ORDER BY f.rowid LIMIT 1) END,
 CASE WHEN trim(coalesce(b.label,''))='' AND trim(coalesce(t.name,''))='' THEN r.dispatchCommand END
 \
 FROM batch_members b \
 LEFT JOIN tasks t ON t.id=b.taskId AND t.parentId=b.parentId LEFT JOIN rounds r ON r.id=b.roundId AND r.taskId=b.taskId \
 WHERE b.batchId=?1 AND b.parentId=?2 ORDER BY b.ordinal";

pub fn read(
    db: &Connection,
    batch: &str,
    parent: &str,
    details: bool,
) -> rusqlite::Result<Vec<Value>> {
    let mut members = Vec::new();
    if details {
        let mut stmt = db.prepare(SQL_DETAILS)?;
        let mut rows = stmt.query(params![batch, parent])?;
        while let Some(row) = rows.next()? {
            let completion: Option<String> = row.get(15)?;
            let has_completion = truthy(&completion);
            let mut completion_state = None;
            let mut completion_result = String::new();
            let mut completion_error = None;
            if has_completion {
                if let Some(Value::Object(object)) = completion
                    .as_deref()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                {
                    completion_state = object
                        .get("state")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    completion_result = object
                        .get("result")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    completion_error = object
                        .get("error")
                        .and_then(Value::as_str)
                        .filter(|text| !text.is_empty())
                        .map(str::to_string);
                }
            }
            let queue_state: Option<String> = row.get(4)?;
            let local_state: Option<String> = row.get(5)?;
            let local_error: Option<String> = row.get(6)?;
            let raw_result_version: Option<String> = row.get(7)?;
            let parent_consumed_at: Option<String> = row.get(8)?;
            let parent_consumed_version: Option<String> = row.get(9)?;
            let parent_stop_at: Option<String> = row.get(10)?;
            let outcome = resolve(
                queue_state.as_deref(),
                local_state.as_deref(),
                local_error.as_deref(),
                has_completion,
                completion_state.as_deref(),
                &completion_result,
                completion_error.as_deref(),
                &raw_result_version,
                &parent_consumed_at,
                &parent_consumed_version,
                &parent_stop_at,
            );
            let member = MemberRow {
                task_id: row.get(0)?,
                round_id: row.get(1)?,
                ordinal: row.get(2)?,
                label: row.get(3)?,
                notification_id: row.get(11)?,
                parent_notified_at: row.get(12)?,
                delivered_at: row.get(13)?,
                delivery_uncertain_at: row.get(14)?,
            };
            emit(&mut members, member, outcome, true);
            if let Some(item) = members.last_mut() {
                let name: Option<String> = row.get(16)?;
                let name = if name.as_deref().is_none_or(|s| s.trim().is_empty()) {
                    let command = |index: usize| row.get_ref(index).ok()?.as_str().ok();
                    crate::huddle_mail::derived_from_command(command(18))
                        .or_else(|| crate::huddle_mail::derived_from_command(command(19)))
                } else {
                    name
                };
                item["taskName"] = nullable(name);
                item["projectPath"] = nullable(row.get(17)?);
            }
        }
        return Ok(members);
    }

    let mut stmt = db.prepare(SQL_COMPACT)?;
    let mut rows = stmt.query(params![batch, parent])?;
    while let Some(row) = rows.next()? {
        let has_completion: bool = row.get::<_, i64>(14)? != 0;
        let completion_state: Option<String> = row.get(15)?;
        let completion_error: Option<String> = row.get(16)?;
        let queue_state: Option<String> = row.get(4)?;
        let local_state: Option<String> = row.get(5)?;
        let raw_result_version: Option<String> = row.get(6)?;
        let parent_consumed_at: Option<String> = row.get(7)?;
        let parent_consumed_version: Option<String> = row.get(8)?;
        let parent_stop_at: Option<String> = row.get(9)?;
        let outcome = resolve(
            queue_state.as_deref(),
            local_state.as_deref(),
            None,
            has_completion,
            completion_state.as_deref(),
            "",
            completion_error.as_deref(),
            &raw_result_version,
            &parent_consumed_at,
            &parent_consumed_version,
            &parent_stop_at,
        );
        let member = MemberRow {
            task_id: row.get(0)?,
            round_id: row.get(1)?,
            ordinal: row.get(2)?,
            label: row.get(3)?,
            notification_id: row.get(10)?,
            parent_notified_at: row.get(11)?,
            delivered_at: row.get(12)?,
            delivery_uncertain_at: row.get(13)?,
        };
        emit(&mut members, member, outcome, false);
        let item = members.last_mut().unwrap();
        if let Some(tokens) = row.get::<_, Option<i64>>(17)? {
            item["inputTokens"] = Value::from(tokens);
            item["cachedInputTokens"] = Value::from(row.get::<_, Option<i64>>(18)?);
        }
        if let Ok(seen) = row.get::<_, String>(19) {
            item["lastModelAt"] = Value::from(seen);
        }
    }
    Ok(members)
}
