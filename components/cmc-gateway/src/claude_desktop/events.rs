use super::*;
use super::cache::*;

fn push_event(
    events: &mut Vec<Value>,
    mut obj: serde_json::Map<String, Value>,
    thread_id: &str,
    created_at: Option<&str>,
) {
    obj.insert("threadId".to_owned(), Value::String(thread_id.to_owned()));
    if let Some(at) = created_at {
        obj.insert("createdAt".to_owned(), Value::String(at.to_owned()));
    }
    events.push(Value::Object(obj));
}

const MOBILE_PEER_NAME: &str = "Codex Mobile Control";
const MOBILE_PEER_BANNER: &str = "[此消息来自用户本人在手机端（Codex Mobile Control）发送，请直接在本会话正常回复；不要调用 SendMessage 回发给发送方。]\n\n";

// Mobile messages arrive as Claude Code peer messages: the transcript stores the
// rendered wording as an isMeta user row whose origin carries the sender's body.
// They still start a real user turn, so keep them (unlike hook/meta rows) and
// show the body without the delivery banner the gateway added for the model.
fn peer_user_text(row: &Value) -> Option<String> {
    let origin = row.get("origin")?;
    let body = origin.get("body").and_then(Value::as_str)?;
    if origin.get("name").and_then(Value::as_str) == Some(MOBILE_PEER_NAME) {
        if let Some(rest) = body.strip_prefix(MOBILE_PEER_BANNER) {
            return Some(rest.to_owned());
        }
    }
    Some(body.to_owned())
}

pub(super) fn parse_jsonl_line(
    raw_line: &[u8],
    thread_id: &str,
    turn_id: &mut String,
    last_stop: &mut String,
    events: &mut Vec<Value>,
) {
    let line = raw_line.strip_suffix(b"\n").unwrap_or(raw_line);
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    if line.is_empty() {
        return;
    }
    let Ok(row) = serde_json::from_slice::<Value>(line) else {
        return;
    };
    let peer_origin = row
        .get("origin")
        .and_then(|origin| origin.get("kind"))
        .and_then(Value::as_str)
        == Some("peer");
    if js_truthy(row.get("isSidechain")) || (js_truthy(row.get("isMeta")) && !peer_origin) {
        return;
    }
    let Some(kind) = row.get("type").and_then(Value::as_str) else {
        return;
    };
    if kind != "user" && kind != "assistant" {
        return;
    }
    if !js_truthy(row.get("uuid")) {
        return;
    }
    let uuid = match row.get("uuid") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => return,
    };
    let created_at = row.get("timestamp").and_then(Value::as_str);
    let message = row.get("message");
    let blocks = message
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array);

    if kind == "user" {
        let peer_text = if peer_origin { peer_user_text(&row) } else { None };
        let text_value = peer_text.unwrap_or_else(|| match message.and_then(|m| m.get("content")) {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Array(items)) => items
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .map(|b| b.get("text").and_then(Value::as_str).unwrap_or(""))
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        });
        if js_nonblank(&text_value) {
            *turn_id = format!("claude-turn:{uuid}");
            last_stop.clear();
            let mut turn_ev = serde_json::Map::new();
            turn_ev.insert("type".to_owned(), json!("turn.started"));
            turn_ev.insert("turnId".to_owned(), json!(turn_id.as_str()));
            turn_ev.insert("eventId".to_owned(), json!(format!("claude-desktop:{uuid}:turn")));
            push_event(events, turn_ev, thread_id, created_at);

            let mut user_ev = serde_json::Map::new();
            user_ev.insert("type".to_owned(), json!("user.message"));
            user_ev.insert("turnId".to_owned(), json!(turn_id.as_str()));
            user_ev.insert("itemId".to_owned(), json!(uuid));
            user_ev.insert("eventId".to_owned(), json!(format!("claude-desktop:{uuid}:user")));
            user_ev.insert("text".to_owned(), json!(text_value));
            push_event(events, user_ev, thread_id, created_at);
        }
        if let Some(items) = blocks {
            for block in items {
                if block.get("type").and_then(Value::as_str) != Some("tool_result") {
                    continue;
                }
                if !js_truthy(block.get("tool_use_id")) {
                    continue;
                }
                let tool_use_id = match block.get("tool_use_id") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Number(n)) => n.to_string(),
                    Some(Value::Bool(b)) => b.to_string(),
                    _ => continue,
                };
                let content = match block.get("content") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Array(parts)) => parts
                        .iter()
                        .filter(|x| x.get("type").and_then(Value::as_str) == Some("text"))
                        .map(|x| x.get("text").and_then(Value::as_str).unwrap_or(""))
                        .collect::<Vec<_>>()
                        .join("\n"),
                    _ => String::new(),
                };
                if !content.is_empty() {
                    let mut out_ev = serde_json::Map::new();
                    out_ev.insert("type".to_owned(), json!("tool.output"));
                    out_ev.insert("turnId".to_owned(), json!(turn_id.as_str()));
                    out_ev.insert("itemId".to_owned(), json!(tool_use_id));
                    out_ev.insert(
                        "eventId".to_owned(),
                        json!(format!("claude-desktop:{uuid}:{tool_use_id}:output")),
                    );
                    out_ev.insert("text".to_owned(), json!(content));
                    push_event(events, out_ev, thread_id, created_at);
                }
                let mut done_ev = serde_json::Map::new();
                done_ev.insert("type".to_owned(), json!("tool.completed"));
                done_ev.insert("turnId".to_owned(), json!(turn_id.as_str()));
                done_ev.insert("itemId".to_owned(), json!(tool_use_id));
                done_ev.insert(
                    "eventId".to_owned(),
                    json!(format!("claude-desktop:{uuid}:{tool_use_id}:done")),
                );
                done_ev.insert(
                    "status".to_owned(),
                    json!(if js_truthy(block.get("is_error")) {
                        "error"
                    } else {
                        "ok"
                    }),
                );
                push_event(events, done_ev, thread_id, created_at);
            }
        }
    } else {
        if let Some(reason) = message
            .and_then(|m| m.get("stop_reason"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            *last_stop = reason.to_owned();
        }
        if let Some(items) = blocks {
            for (index, block) in items.iter().enumerate() {
                let event_id = format!("claude-desktop:{uuid}:{index}");
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(text) = block.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                let mut ev = serde_json::Map::new();
                                ev.insert("type".to_owned(), json!("message.delta"));
                                ev.insert("turnId".to_owned(), json!(turn_id.as_str()));
                                ev.insert("itemId".to_owned(), json!(uuid));
                                ev.insert("eventId".to_owned(), json!(event_id));
                                ev.insert("text".to_owned(), json!(text));
                                ev.insert("textComplete".to_owned(), json!(true));
                                push_event(events, ev, thread_id, created_at);
                            }
                        }
                    }
                    Some("thinking") => {
                        if let Some(thinking) = block.get("thinking").and_then(Value::as_str) {
                            if !thinking.is_empty() {
                                let mut ev = serde_json::Map::new();
                                ev.insert("type".to_owned(), json!("reasoning.summary"));
                                ev.insert("turnId".to_owned(), json!(turn_id.as_str()));
                                ev.insert("itemId".to_owned(), json!(uuid));
                                ev.insert("eventId".to_owned(), json!(event_id));
                                ev.insert("text".to_owned(), json!(thinking));
                                push_event(events, ev, thread_id, created_at);
                            }
                        }
                    }
                    Some("tool_use") if js_truthy(block.get("id")) => {
                        let item_id = match block.get("id") {
                            Some(Value::String(s)) => s.clone(),
                            Some(Value::Number(n)) => n.to_string(),
                            Some(Value::Bool(b)) => b.to_string(),
                            _ => continue,
                        };
                        let title = block
                            .get("name")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("执行工具");
                        let detail = serde_json::to_string(
                            block
                                .get("input")
                                .filter(|v| !v.is_null())
                                .unwrap_or(&json!({})),
                        )
                        .unwrap_or_else(|_| "{}".to_owned());
                        let mut ev = serde_json::Map::new();
                        ev.insert("type".to_owned(), json!("tool.started"));
                        ev.insert("turnId".to_owned(), json!(turn_id.as_str()));
                        ev.insert("itemId".to_owned(), json!(item_id));
                        ev.insert("eventId".to_owned(), json!(event_id));
                        ev.insert("title".to_owned(), json!(title));
                        ev.insert("detail".to_owned(), json!(detail));
                        push_event(events, ev, thread_id, created_at);
                    }
                    _ => {}
                }
            }
        }
        if last_stop == "end_turn" && !turn_id.is_empty() {
            let mut ev = serde_json::Map::new();
            ev.insert("type".to_owned(), json!("turn.completed"));
            ev.insert("turnId".to_owned(), json!(turn_id.as_str()));
            ev.insert("eventId".to_owned(), json!(format!("claude-desktop:{uuid}:end")));
            ev.insert("status".to_owned(), json!("completed"));
            push_event(events, ev, thread_id, created_at);
            last_stop.clear();
        }
    }
}

pub(super) fn store_events_cache(entry: CachedEvents) {
    EVENTS_CACHE.with(|cache| {
        let mut list = cache.borrow_mut();
        list.retain(|e| e.key != entry.key);
        list.push(entry);
        let mut total: usize = list.iter().map(|e| e.events.len()).sum();
        while list.len() > MAX_EVENTS_CACHE || (list.len() > 1 && total > MAX_EVENTS_CACHE_TOTAL) {
            total = total.saturating_sub(list.remove(0).events.len());
        }
    });
}
