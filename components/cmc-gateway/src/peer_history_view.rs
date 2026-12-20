//! Projects merged `peer_messages` and `gemini_peer_messages` history rows
//! into the exact `peerView` / `peerViewGemini` API shape inside the Rust
//! mailbox worker, omitting `targets` and intermediate routing columns.

use serde_json::{json, Map, Value};
use std::collections::HashMap;

use super::{peer_preview, text_view};

const GEMINI_VIRTUAL_PEER_ID: &str = "gemini-peer";
const PASSIVE_AGY_HINT: &str = "已入箱，AGY 可在后续协作工具调用时收取，不会自动唤醒。";

fn non_empty<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

fn put_non_null(target: &mut Map<String, Value>, source: &Map<String, Value>, key: &str) {
    if let Some(value) = source.get(key) {
        if !value.is_null() {
            target.insert(key.to_owned(), value.clone());
        }
    }
}

fn put_non_empty(target: &mut Map<String, Value>, source: &Map<String, Value>, key: &str) {
    if let Some(value) = non_empty(source, key) {
        target.insert(key.to_owned(), Value::String(value.to_owned()));
    }
}

fn delivery_state(row: &Map<String, Value>, expired: bool) -> String {
    let state = row.get("state").and_then(Value::as_str).unwrap_or_default();
    if state == "failed" {
        "failed".to_owned()
    } else if non_empty(row, "repliedAt").is_some() {
        "replied".to_owned()
    } else if non_empty(row, "processedAt").is_some() {
        "processed".to_owned()
    } else if state == "read" {
        "read".to_owned()
    } else if expired {
        "expired".to_owned()
    } else if non_empty(row, "injectedAt").is_some() {
        "injected".to_owned()
    } else {
        state.to_owned()
    }
}

fn project_gemini(row: &Map<String, Value>, now: &str) -> Value {
    let raw_direction = row
        .get("direction")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let direction = if raw_direction == "outbound" {
        "outgoing"
    } else {
        "incoming"
    };
    let target_task_id = if raw_direction == "outbound" {
        Value::String(GEMINI_VIRTUAL_PEER_ID.to_owned())
    } else {
        row.get("taskId").cloned().unwrap_or(Value::Null)
    };
    let kind = text_view::message_kind(row.get("kind").and_then(Value::as_str));
    let mut item = Map::new();
    if let Some(id) = row.get("id") {
        item.insert("messageId".into(), id.clone());
    }
    put_non_null(&mut item, row, "roundId");
    item.insert("direction".into(), Value::String(direction.to_owned()));
    item.insert("remote".into(), Value::Bool(true));
    put_non_null(&mut item, row, "senderTaskId");
    put_non_null(&mut item, row, "senderChildId");
    if let Some(label) = row.get("senderLabel") {
        item.insert("senderLabel".into(), label.clone());
    }
    item.insert("targetTaskId".into(), target_task_id);
    put_non_null(&mut item, row, "replyTo");
    if let Some(depth) = row.get("depth") {
        item.insert("depth".into(), depth.clone());
    }
    if let Some(state) = row.get("state") {
        item.insert("state".into(), state.clone());
    }
    item.insert("kind".into(), Value::String(kind.to_owned()));
    if let Some(expires_at) = non_empty(row, "expiresAt") {
        item.insert("expiresAt".into(), Value::String(expires_at.to_owned()));
        item.insert(
            "expired".into(),
            Value::Bool(text_view::is_expired(Some(expires_at), now)),
        );
    }
    if let Some(text) = row.get("text") {
        item.insert("text".into(), text.clone());
    }
    put_non_null(&mut item, row, "error");
    put_non_null(&mut item, row, "resultState");
    put_non_null(&mut item, row, "resultError");
    if let Some(created_at) = row.get("createdAt") {
        item.insert("createdAt".into(), created_at.clone());
    }
    put_non_null(&mut item, row, "deliveredAt");
    put_non_null(&mut item, row, "claimedAt");
    put_non_null(&mut item, row, "completedAt");
    Value::Object(item)
}

fn project_local(
    row: &Map<String, Value>,
    viewer_id: &str,
    targets: &HashMap<&str, &Map<String, Value>>,
    now: &str,
    prefix: &str,
    index: usize,
    idle_asks: &mut Vec<Value>,
) -> Map<String, Value> {
    let expires_at = non_empty(row, "expiresAt");
    let expired = text_view::is_expired(expires_at, now);
    let delivery_state = delivery_state(row, expired);
    let delivery_mode = row
        .get("deliveryMode")
        .and_then(Value::as_str)
        .unwrap_or("followup");
    let sender_task_id = row
        .get("senderTaskId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let target_task_id = row
        .get("targetTaskId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let target_child_id = non_empty(row, "targetChildId");
    let kind = text_view::message_kind(row.get("kind").and_then(Value::as_str));
    let waiting =
        delivery_state == "inboxed" && delivery_mode == "mailbox" && sender_task_id == viewer_id;
    let passive_agy = waiting
        && target_child_id == Some(target_task_id)
        && target_task_id.starts_with("antigravity-")
        && matches!(kind, "ask" | "reply");
    if waiting && kind == "ask" {
        if let Some(child_id) = target_child_id {
            if let Some(target) = targets.get(target_task_id) {
                let target_matches = target.get("childId").and_then(Value::as_str)
                    == Some(child_id)
                    && target.get("hidden").and_then(Value::as_i64).unwrap_or(0) == 0
                    && non_empty(target, "workflowRunId").is_none();
                if target_matches {
                    let owner = match (
                        non_empty(target, "parentId"),
                        non_empty(row, "senderChildId"),
                    ) {
                        (Some(parent), Some(sender_child)) => parent == sender_child,
                        _ => false,
                    };
                    // Live `running(childId)` stays on the TS host; emit only the
                    // minimal coordinates needed to fill the hint when idle.
                    idle_asks.push(json!({
                        "index": index,
                        "childId": child_id,
                        "owner": owner,
                    }));
                }
            }
        }
    }
    let direction = if sender_task_id == viewer_id {
        "outgoing"
    } else {
        "incoming"
    };
    let raw_text = row.get("text").and_then(Value::as_str).unwrap_or_default();
    let body = if sender_task_id.starts_with(prefix) {
        peer_preview::legacy_external_body(raw_text)
    } else {
        raw_text
    };
    let mut item = Map::new();
    item.insert("deliveryState".into(), Value::String(delivery_state));
    if passive_agy {
        item.insert("autoWake".into(), Value::Bool(false));
        item.insert(
            "deliveryHint".into(),
            Value::String(PASSIVE_AGY_HINT.to_owned()),
        );
    }
    if let Some(id) = row.get("id") {
        item.insert("messageId".into(), id.clone());
    }
    if let Some(round_id) = row.get("roundId") {
        item.insert("roundId".into(), round_id.clone());
    }
    item.insert("direction".into(), Value::String(direction.to_owned()));
    item.insert("remote".into(), Value::Bool(false));
    item.insert(
        "senderTaskId".into(),
        Value::String(sender_task_id.to_owned()),
    );
    item.insert(
        "targetTaskId".into(),
        Value::String(target_task_id.to_owned()),
    );
    item.insert(
        "replyTo".into(),
        row.get("replyTo").cloned().unwrap_or(Value::Null),
    );
    if let Some(depth) = row.get("depth") {
        item.insert("depth".into(), depth.clone());
    }
    if let Some(state) = row.get("state") {
        item.insert("state".into(), state.clone());
    }
    put_non_empty(&mut item, row, "grantId");
    item.insert("text".into(), Value::String(body.to_owned()));
    put_non_null(&mut item, row, "error");
    put_non_null(&mut item, row, "resultState");
    put_non_null(&mut item, row, "resultError");
    if delivery_mode != "followup" {
        item.insert(
            "deliveryMode".into(),
            Value::String(delivery_mode.to_owned()),
        );
    }
    if delivery_mode == "mailbox" {
        if let Some(delivered_at) = non_empty(row, "deliveredAt") {
            item.insert("inboxedAt".into(), Value::String(delivered_at.to_owned()));
        }
    }
    item.insert("kind".into(), Value::String(kind.to_owned()));
    put_non_empty(&mut item, row, "ackPolicy");
    put_non_empty(&mut item, row, "ackStatus");
    if let Some(expires_at) = expires_at {
        item.insert("expiresAt".into(), Value::String(expires_at.to_owned()));
        item.insert("expired".into(), Value::Bool(expired));
    }
    put_non_empty(&mut item, row, "injectedAt");
    put_non_empty(&mut item, row, "wokenAt");
    if let Some(replied_at) = non_empty(row, "repliedAt") {
        item.insert("repliedAt".into(), Value::String(replied_at.to_owned()));
        item.insert(
            "repliedBy".into(),
            row.get("repliedBy").cloned().unwrap_or(Value::Null),
        );
    }
    if let Some(processed_at) = non_empty(row, "processedAt") {
        item.insert("processedAt".into(), Value::String(processed_at.to_owned()));
        item.insert(
            "processedBy".into(),
            row.get("processedBy").cloned().unwrap_or(Value::Null),
        );
    }
    put_non_empty(&mut item, row, "replacedBy");
    put_non_empty(&mut item, row, "readAt");
    put_non_empty(&mut item, row, "guide");
    if let Some(created_at) = row.get("createdAt") {
        item.insert("createdAt".into(), created_at.clone());
    }
    put_non_null(&mut item, row, "deliveredAt");
    put_non_null(&mut item, row, "completedAt");
    item
}

pub fn project(
    page: &[Value],
    targets: &[Value],
    viewer_id: &str,
    now: &str,
    prefix: &str,
) -> (Vec<Value>, Vec<Value>) {
    let mut target_map: HashMap<&str, &Map<String, Value>> = HashMap::with_capacity(targets.len());
    for target in targets {
        if let Some(obj) = target.as_object() {
            if let Some(id) = obj.get("id").and_then(Value::as_str) {
                target_map.insert(id, obj);
            }
        }
    }
    let mut messages = Vec::with_capacity(page.len());
    let mut idle_asks = Vec::new();
    for row in page {
        let Some(obj) = row.as_object() else {
            continue;
        };
        if obj.contains_key("direction") {
            messages.push(project_gemini(obj, now));
        } else {
            let index = messages.len();
            messages.push(Value::Object(project_local(
                obj,
                viewer_id,
                &target_map,
                now,
                prefix,
                index,
                &mut idle_asks,
            )));
        }
    }
    (messages, idle_asks)
}

/// Projects `grantHistory` rows directly with resolved sender/target labels.
/// Matches `readPeerGrantMessages`: each row is viewed from `senderTaskId`
/// with no target lookup (no live running check needed).
pub fn project_grant_messages(
    rows: &[Value],
    labels: &HashMap<String, String>,
    now: &str,
    prefix: &str,
) -> Vec<Value> {
    let empty_targets = HashMap::new();
    let mut unused_idle = Vec::new();
    let mut messages = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(obj) = row.as_object() else {
            continue;
        };
        let sender_id = obj
            .get("senderTaskId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let target_id = obj
            .get("targetTaskId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut item = project_local(
            obj,
            sender_id,
            &empty_targets,
            now,
            prefix,
            messages.len(),
            &mut unused_idle,
        );
        if let Some(label) = labels.get(sender_id) {
            item.insert("senderLabel".into(), Value::String(label.clone()));
        }
        if let Some(label) = labels.get(target_id) {
            item.insert("targetLabel".into(), Value::String(label.clone()));
        }
        messages.push(Value::Object(item));
    }
    messages
}
