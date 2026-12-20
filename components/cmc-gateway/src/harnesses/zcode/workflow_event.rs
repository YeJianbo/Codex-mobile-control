//! ZCode workflow event building.

use rusqlite::{types::{Value as SqlValue}};
use super::*;

pub(super) struct Ev {
    pub(super) obj: JVal,
    pub(super) sort_ms: i64,
}

pub(super) fn build_workflow_event(
    thread_id: &str,
    run_id: &str,
    run_label: Option<&str>,
    kind: &str,
    payload: JVal,
    seq: JVal,
    timestamp: &JVal,
    turn_id: &JVal,
    event_id: &str,
) -> ConvResult<Ev> {
    let actor_id = match as_record(payload.get("actor")).and_then(|actor| actor.get("siteId")) {
        Some(JVal::Str(text)) => Some(text.clone()),
        _ => None,
    };
    let instance = instance_label(&payload);
    let settled_status: Option<&'static str> = if kind == "run-settled" {
        let status_raw = payload.get("status");
        let status_text = if truthy_opt(status_raw) {
            js_to_string_opt(status_raw)
        } else {
            String::new()
        };
        let lowered = status_text.to_ascii_lowercase();
        Some(
            if ["fail", "error", "cancel", "abort"].iter().any(|needle| lowered.contains(needle)) {
                "error"
            } else {
                "ok"
            },
        )
    } else {
        None
    };
    let phase_name = if kind == "phase-entered" { wf_str(payload.get("name")) } else { None };
    let concurrency_key = if kind == "concurrency-changed" { wf_str(payload.get("key")) } else { None };
    let subject = [
        actor_id.clone(),
        instance.clone(),
        phase_name,
        concurrency_key,
        if kind == "usage-updated" { Some("spent".to_string()) } else { None },
    ]
    .into_iter()
    .flatten()
    .find(|text| !text.is_empty());
    let run_segment = if run_id.is_empty() { "run" } else { run_id };
    let item_id = match &subject {
        Some(subject) => format!("workflow:{run_segment}:{kind}:{subject}"),
        None => format!("workflow:{run_segment}:{kind}:{}", js_to_string(&seq)),
    };
    let (created_at, sort_ms) = match timestamp {
        JVal::Num(number) if number.is_finite() => {
            let ms = iso_ms_from_f64(*number)?;
            (Some(format_iso(ms)), ms)
        }
        _ => (None, 0),
    };
    let title = wf_title(kind).to_string();
    let text = wf_summary(kind, &payload);
    let mut entries: Vec<(String, JVal)> = vec![
        ("type".to_string(), JVal::Str("workflow.progress".to_string())),
        ("threadId".to_string(), JVal::Str(thread_id.to_string())),
    ];
    if turn_id.truthy() {
        entries.push(("turnId".to_string(), turn_id.clone()));
    }
    entries.push(("itemId".to_string(), JVal::Str(item_id)));
    if !run_id.is_empty() {
        entries.push(("runId".to_string(), JVal::Str(run_id.to_string())));
    }
    entries.push(("kind".to_string(), JVal::Str(kind.to_string())));
    entries.push(("payload".to_string(), payload));
    entries.push(("seq".to_string(), seq));
    if let Some(actor_id) = actor_id.filter(|text| !text.is_empty()) {
        entries.push(("actorId".to_string(), JVal::Str(actor_id)));
    }
    if let Some(instance) = instance.filter(|text| !text.is_empty()) {
        entries.push(("instance".to_string(), JVal::Str(instance)));
    }
    if let Some(run_label) = run_label.filter(|text| !text.is_empty()) {
        entries.push(("runLabel".to_string(), JVal::Str(run_label.to_string())));
    }
    if let Some(status) = settled_status {
        entries.push(("status".to_string(), JVal::Str(status.to_string())));
    }
    if let Some(created_at) = created_at {
        entries.push(("createdAt".to_string(), JVal::Str(created_at)));
    }
    if !event_id.is_empty() {
        entries.push(("eventId".to_string(), JVal::Str(event_id.to_string())));
    }
    entries.push(("title".to_string(), JVal::Str(title)));
    entries.push(("text".to_string(), JVal::Str(text)));
    Ok(Ev { obj: JVal::Obj(entries), sort_ms })
}

pub(super) fn model_key_of_selection(selection: Option<&JVal>) -> Option<String> {
    model_key_from(
        selection.and_then(|value| value.get("providerId")),
        selection.and_then(|value| value.get("modelId")),
    )
}

pub(super) fn model_label(selection: Option<&JVal>) -> String {
    let label = match selection.and_then(|value| value.get("label")) {
        Some(JVal::Str(text)) if !text.is_empty() => text.clone(),
        _ => match selection.and_then(|value| value.get("modelId")) {
            Some(JVal::Str(text)) => text.clone(),
            _ => String::new(),
        },
    };
    match label.rfind('/') {
        Some(index) => label[index + 1..].to_string(),
        None => label,
    }
}

pub(super) struct PendingEnd {
    pub(super) key: String,
    pub(super) at_ms: i64,
    pub(super) status: String,
    pub(super) text: Option<String>,
}

pub(super) struct CompRecord {
    pub(super) event_idx: usize,
    pub(super) operation_id: Option<String>,
    pub(super) summary_message_id: Option<String>,
    pub(super) boundary_id: Option<String>,
    pub(super) source_command_id: Option<String>,
}

pub(super) struct PartRow {
    pub(super) id_sql: SqlValue,
    pub(super) data: SqlValue,
    pub(super) time_created: SqlValue,
    pub(super) time_updated: SqlValue,
}

pub(super) struct MsgRow {
    pub(super) id_sql: SqlValue,
    pub(super) data: SqlValue,
    pub(super) time_created: SqlValue,
    pub(super) time_updated: SqlValue,
}

pub(super) struct PartContent {
    pub(super) id: JVal,
    pub(super) value: JVal,
    pub(super) time_created: SqlValue,
    pub(super) time_updated: SqlValue,
}
