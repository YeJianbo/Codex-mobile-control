//! Selective DeepSeek session scanning state.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader};
use std::sync::{Arc};
use super::*;

pub(super) struct SelectiveSessionInput<'a> {
    pub(super) file: &'a str,
    pub(super) modified: f64,
    pub(super) home: String,
    pub(super) compressed: bool,
    pub(super) cache_identity: Option<(String, String)>,
}

pub(super) struct SelectiveHeaderMeta {
    pub(super) header_id: String,
    pub(super) thread_id: String,
    pub(super) modified: f64,
    pub(super) home: String,
}

pub(super) fn selective_session_input(input: &Value) -> Result<Option<SelectiveSessionInput<'_>>, String> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing file".to_string())?;
    input
        .get("revision")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing revision".to_string())?;
    let modified = input
        .get("modified")
        .and_then(Value::as_f64)
        .ok_or_else(|| "missing modified".to_string())?;
    if input.get("window").is_some()
        || input.get("metadataOnly").and_then(Value::as_bool) == Some(true)
        || input.get("overrides").map(js_truthy).unwrap_or(false)
    {
        return Ok(None);
    }
    let cache_identity = full_event_cache_identity(input);
    Ok(Some(SelectiveSessionInput {
        file,
        modified,
        home: native_home(input),
        compressed: file.ends_with(".zstd"),
        cache_identity,
    }))
}

pub(super) fn visit_deepseek_rows<F>(input: &SelectiveSessionInput, mut visit: F) -> Result<(), String>
where
    F: FnMut(&Value) -> Result<bool, String>,
{
    if input.compressed {
        let raw = fs::read(input.file).map_err(|error| error.to_string())?;
        let body = log_body(&raw)?;
        let text = String::from_utf8_lossy(&body);
        for line in text.split('\n') {
            let Some(row) = parse_line(line) else {
                continue;
            };
            if !visit(&row)? {
                break;
            }
        }
    } else {
        let handle = fs::File::open(input.file).map_err(|error| error.to_string())?;
        let mut reader = BufReader::new(handle);
        let mut buffer = Vec::new();
        loop {
            buffer.clear();
            let read = reader
                .read_until(b'\n', &mut buffer)
                .map_err(|error| error.to_string())?;
            if read == 0 {
                break;
            }
            let text = String::from_utf8_lossy(&buffer);
            let line = text.strip_suffix('\n').unwrap_or(text.as_ref());
            let Some(row) = parse_line(line) else {
                continue;
            };
            if !visit(&row)? {
                break;
            }
        }
    }
    Ok(())
}

pub(super) fn selected_user_source_allowed(message: Option<&Value>) -> bool {
    if let Some(source) = obj_field(message, "source") {
        if let Some(kind) = obj_field(Some(source), "kind") {
            if js_truthy(kind) && kind.as_str() != Some("user") {
                return false;
            }
        }
    }
    true
}

pub(super) fn selected_message_text(row_type: &str, message: Option<&Value>) -> Option<String> {
    let raw_content = if row_type == "user/message" {
        strip_session_instruction_prefix(&message_text(message))
    } else {
        message_text(message)
    };
    let has_media = row_type == "user/message" && user_message_has_media(message);
    if raw_content.is_empty() && !has_media {
        None
    } else {
        Some(raw_content)
    }
}

pub(super) fn selected_message_item_id(
    row_type: &str,
    header_id: &str,
    row: &Value,
    data: Option<&Value>,
    message: Option<&Value>,
) -> Value {
    let data_turn = obj_field(data, "turn");
    let data_step = obj_field(data, "step");
    if row_type == "assistant/message"
        && js_integer(data_turn).is_some()
        && js_integer(data_step).is_some()
    {
        Value::String(deepseek_assistant_item_id(header_id, data_turn, data_step))
    } else {
        match obj_field(message, "id").filter(|value| js_truthy(value)) {
            Some(value) => value.clone(),
            None => Value::String(format!(
                "{}:{}",
                header_id,
                js_string_opt(obj_field(Some(row), "seq"))
            )),
        }
    }
}

pub(super) fn selected_turn_start_event(
    thread_id: &str,
    created_at: &str,
    base_event_id: &str,
    turn_id: &str,
) -> Value {
    let mut event = base_event(thread_id, created_at, base_event_id, "turn.started");
    event.insert("turnId".to_string(), Value::String(turn_id.to_string()));
    Value::Object(event)
}

pub(super) fn selected_turn_end_event(
    thread_id: &str,
    created_at: &str,
    base_event_id: &str,
    data: Option<&Value>,
    turn_id: &str,
) -> (&'static str, Value) {
    let reason = obj_field(data, "reason");
    let kind = obj_field(reason, "kind").and_then(Value::as_str);
    let status = if kind == Some("completed") {
        "completed"
    } else if matches!(kind, Some("error") | Some("failed")) {
        "error"
    } else {
        "interrupted"
    };
    let reason_error = obj_field(reason, "error");
    let data_error = obj_field(data, "error");
    let candidates = [
        obj_field(reason_error, "message"),
        obj_field(reason, "message"),
        obj_field(data_error, "message"),
        match data_error {
            Some(Value::String(_)) => data_error,
            _ => None,
        },
    ];
    let failure = candidates
        .into_iter()
        .flatten()
        .find(|value| js_truthy(value))
        .map(js_string)
        .map(|value| js_slice(&value, 2000));
    let mut event = base_event(thread_id, created_at, base_event_id, "turn.completed");
    event.insert("turnId".to_string(), Value::String(turn_id.to_string()));
    event.insert("status".to_string(), Value::String(status.to_string()));
    if status == "error" {
        if let Some(failure) = failure {
            if !failure.is_empty() {
                event.insert("text".to_string(), Value::String(failure));
            }
        }
    }
    (status, Value::Object(event))
}

pub(super) fn selected_compaction_event(
    row_type: &str,
    header_id: &str,
    thread_id: &str,
    created_at: &str,
    base_event_id: &str,
    data: Option<&Value>,
) -> Value {
    let error_value = match obj_field(data, "error") {
        Some(Value::String(_)) => obj_field(data, "error"),
        error => obj_field(error, "message"),
    };
    let error_truthy = error_value.map(js_truthy).unwrap_or(false);
    let error = error_value.map(js_string);
    let compact_status = if row_type == "compaction/start" {
        "running"
    } else if error_truthy {
        let test = error.as_deref().unwrap_or("").to_lowercase();
        if test.contains("abort")
            || test.contains("cancel")
            || error.as_deref().unwrap_or("").contains("取消")
            || error.as_deref().unwrap_or("").contains("中断")
        {
            "cancelled"
        } else {
            "error"
        }
    } else {
        "ok"
    };
    let title = match compact_status {
        "running" => "正在压缩上下文",
        "ok" => "上下文已压缩",
        "cancelled" => "压缩已取消",
        _ => "压缩失败",
    };
    let mut event = base_event(thread_id, created_at, base_event_id, "context.compaction");
    event.insert(
        "itemId".to_string(),
        Value::String(format!(
            "deepseek-compaction:{}:{}",
            header_id,
            js_string_opt(obj_field(data, "compactionId"))
        )),
    );
    event.insert(
        "status".to_string(),
        Value::String(compact_status.to_string()),
    );
    event.insert("title".to_string(), Value::String(title.to_string()));
    if error_truthy {
        if let Some(error) = error {
            event.insert("text".to_string(), Value::String(error));
        }
    } else if row_type == "compaction/summary" {
        if let Some(summary) = obj_str(data, "summary") {
            event.insert("text".to_string(), Value::String(summary.to_string()));
        }
    }
    Value::Object(event)
}

pub(super) fn selected_tool_call_event(
    thread_id: &str,
    created_at: &str,
    base_event_id: &str,
    data: Option<&Value>,
    turn_id: &str,
) -> Value {
    let mut event = base_event(thread_id, created_at, base_event_id, "tool.started");
    event.insert("turnId".to_string(), Value::String(turn_id.to_string()));
    if let Some(value) = obj_field(data, "callId") {
        event.insert("itemId".to_string(), value.clone());
    }
    if let Some(value) = obj_field(data, "name") {
        event.insert("title".to_string(), value.clone());
        event.insert("toolName".to_string(), value.clone());
    }
    if let Some(value) = obj_field(data, "arguments") {
        event.insert("detail".to_string(), value.clone());
    }
    Value::Object(event)
}

pub(super) fn selected_tool_output_event(
    thread_id: &str,
    created_at: &str,
    base_event_id: &str,
    message: Option<&Value>,
    turn_id: &str,
) -> Value {
    let output_text = message_text(message);
    let mut output = base_event(thread_id, created_at, base_event_id, "tool.output");
    output.insert("turnId".to_string(), Value::String(turn_id.to_string()));
    if let Some(value) = obj_field(message, "toolCallId") {
        output.insert("itemId".to_string(), value.clone());
    }
    output.insert("text".to_string(), Value::String(output_text));
    Value::Object(output)
}

pub(super) fn selected_tool_completed_event(
    thread_id: &str,
    created_at: &str,
    base_event_id: &str,
    message: Option<&Value>,
    turn_id: &str,
) -> Value {
    let mut completed = base_event(
        thread_id,
        created_at,
        &format!("{base_event_id}:completed"),
        "tool.completed",
    );
    completed.insert("turnId".to_string(), Value::String(turn_id.to_string()));
    if let Some(value) = obj_field(message, "toolCallId") {
        completed.insert("itemId".to_string(), value.clone());
    }
    let is_error = obj_field(message, "isError")
        .map(js_truthy)
        .unwrap_or(false);
    completed.insert(
        "status".to_string(),
        Value::String(if is_error { "error" } else { "ok" }.to_string()),
    );
    Value::Object(completed)
}

pub(super) fn selected_message_event(
    row_type: &str,
    header_id: &str,
    thread_id: &str,
    home: &str,
    created_at: &str,
    base_event_id: &str,
    data: Option<&Value>,
    message: Option<&Value>,
    item_id: &Value,
    text: &str,
    turn_id: &str,
) -> Value {
    if row_type == "user/message" {
        let mut event = base_event(thread_id, created_at, base_event_id, "user.message");
        event.insert("turnId".to_string(), Value::String(turn_id.to_string()));
        event.insert("itemId".to_string(), item_id.clone());
        event.insert("text".to_string(), Value::String(text.to_string()));
        if let Some(request_id) = obj_field(obj_field(message, "source"), "rpcId") {
            event.insert("requestId".to_string(), request_id.clone());
        }
        if let Some(attachments) =
            deepseek_user_attachments(message, base_event_id, thread_id, home)
        {
            event.insert("attachments".to_string(), Value::Array(attachments));
        }
        Value::Object(event)
    } else {
        let data_turn = obj_field(data, "turn");
        let event_turn_id = if js_integer(data_turn).is_some() {
            format!(
                "deepseek-turn:{}:{}",
                header_id,
                js_string_opt(data_turn)
            )
        } else {
            turn_id.to_string()
        };
        let mut event = base_event(thread_id, created_at, base_event_id, "message.delta");
        event.insert("turnId".to_string(), Value::String(event_turn_id));
        event.insert("itemId".to_string(), item_id.clone());
        event.insert("text".to_string(), Value::String(text.to_string()));
        event.insert("textComplete".to_string(), Value::Bool(true));
        Value::Object(event)
    }
}

pub(super) struct RetainedMessage {
    pub(super) order: usize,
    pub(super) event_id: String,
    pub(super) event: Value,
}

pub(super) struct FullCacheCandidate {
    pub(super) events: Vec<Value>,
    pub(super) message_indices: HashMap<String, usize>,
    pub(super) message_bytes: HashMap<String, usize>,
    pub(super) estimated: usize,
}

pub(super) fn estimated_cache_event_bytes(event: &Value) -> Option<usize> {
    let mut total = FULL_EVENT_ITEM_BASE;
    if estimated_value_bytes(event, &mut total, FULL_EVENT_CACHE_LIMIT) {
        None
    } else {
        Some(total)
    }
}

impl FullCacheCandidate {
    pub(super) fn new() -> Self {
        Self {
            events: Vec::new(),
            message_indices: HashMap::new(),
            message_bytes: HashMap::new(),
            estimated: FULL_EVENT_CACHE_BASE,
        }
    }

    pub(super) fn add_plain(&mut self, event: Value) -> bool {
        let Some(bytes) = estimated_cache_event_bytes(&event) else {
            return false;
        };
        let next = self.estimated.saturating_add(bytes);
        if next > FULL_EVENT_CACHE_LIMIT {
            return false;
        }
        self.estimated = next;
        self.events.push(event);
        true
    }

    pub(super) fn add_message(&mut self, key: &str, event: Value) -> bool {
        let Some(bytes) = estimated_cache_event_bytes(&event) else {
            return false;
        };
        if let Some(&index) = self.message_indices.get(key) {
            let old = self.message_bytes.get(key).copied().unwrap_or(0);
            let next = self.estimated.saturating_sub(old).saturating_add(bytes);
            if next > FULL_EVENT_CACHE_LIMIT {
                return false;
            }
            self.estimated = next;
            self.message_bytes.insert(key.to_string(), bytes);
            self.events[index] = event;
            true
        } else {
            let next = self.estimated.saturating_add(bytes);
            if next > FULL_EVENT_CACHE_LIMIT {
                return false;
            }
            self.estimated = next;
            let index = self.events.len();
            self.events.push(event);
            self.message_indices.insert(key.to_string(), index);
            self.message_bytes.insert(key.to_string(), bytes);
            true
        }
    }
}

pub(super) enum SelectiveMode {
    ByIds {
        ids: Vec<Option<String>>,
        requested: HashSet<String>,
    },
    Recent {
        limit: usize,
    },
    Output {
        target: String,
    },
}

pub(super) struct SelectiveState {
    pub(super) mode: SelectiveMode,
    pub(super) turn_id: String,
    pub(super) append_order: usize,
    pub(super) has_user: bool,
    pub(super) message_orders: HashMap<String, usize>,
    pub(super) message_retained: HashMap<String, RetainedMessage>,
    pub(super) plain_candidates: HashMap<String, (usize, Value)>,
    pub(super) recent_order: VecDeque<String>,
    pub(super) recent_events: HashMap<String, Value>,
    pub(super) cache: Option<FullCacheCandidate>,
    pub(super) cache_aborted: bool,
    pub(super) cache_identity: Option<(String, String)>,
}

impl SelectiveState {
    pub(super) fn new(mode: SelectiveMode, cache_identity: Option<(String, String)>) -> Self {
        let cache = cache_identity.as_ref().map(|_| FullCacheCandidate::new());
        Self {
            mode,
            turn_id: String::new(),
            append_order: 0,
            has_user: false,
            message_orders: HashMap::new(),
            message_retained: HashMap::new(),
            plain_candidates: HashMap::new(),
            recent_order: VecDeque::new(),
            recent_events: HashMap::new(),
            cache,
            cache_aborted: false,
            cache_identity,
        }
    }

    pub(super) fn wants_event_id(&self, event_id: &str) -> bool {
        match &self.mode {
            SelectiveMode::ByIds { requested, .. } => requested.contains(event_id),
            SelectiveMode::Output { target } => target == event_id,
            SelectiveMode::Recent { .. } => false,
        }
    }

    pub(super) fn record_plain(&mut self, event_id: String, order: usize, event: Value) {
        let replace = match &self.mode {
            SelectiveMode::ByIds { .. } => self
                .plain_candidates
                .get(&event_id)
                .map(|(old, _)| order >= *old)
                .unwrap_or(true),
            SelectiveMode::Output { .. } => self
                .plain_candidates
                .get(&event_id)
                .map(|(old, _)| order < *old)
                .unwrap_or(true),
            SelectiveMode::Recent { .. } => false,
        };
        if replace {
            self.plain_candidates.insert(event_id, (order, event));
        }
    }

    pub(super) fn record_message(&mut self, key: String, order: usize, event_id: String, event: Value) {
        self.message_retained.insert(
            key,
            RetainedMessage {
                order,
                event_id,
                event,
            },
        );
    }

    pub(super) fn cache_add_plain(&mut self, event: Value) {
        let ok = match self.cache.as_mut() {
            Some(cache) => cache.add_plain(event),
            None => return,
        };
        if !ok {
            self.cache = None;
            self.cache_aborted = true;
        }
    }

    pub(super) fn cache_add_message(&mut self, key: &str, event: Value) {
        let ok = match self.cache.as_mut() {
            Some(cache) => cache.add_message(key, event),
            None => return,
        };
        if !ok {
            self.cache = None;
            self.cache_aborted = true;
        }
    }

    pub(super) fn cache_prescreen_row(&mut self, row: &Value) {
        if self.cache.is_none() {
            return;
        }
        let mut total = 0usize;
        if estimated_value_bytes(row, &mut total, FULL_EVENT_CACHE_LIMIT) {
            self.cache = None;
            self.cache_aborted = true;
        }
    }

    pub(super) fn store_plain_event(&mut self, event_id: String, order: usize, event: Value, wants: bool) {
        if self.cache.is_some() {
            if wants {
                self.record_plain(event_id, order, event.clone());
            }
            self.cache_add_plain(event);
        } else if wants {
            self.record_plain(event_id, order, event);
        }
    }

    pub(super) fn on_row(&mut self, meta: &SelectiveHeaderMeta, row: &Value) -> Result<(), String> {
        let created_at = iso_from_value(obj_field(Some(row), "time"), meta.modified)?;
        let row_object = row.as_object();
        let row_type = row_object
            .and_then(|object| object.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let data = obj_field(Some(row), "data");
        let base_event_id = format!(
            "deepseek-history:{}:{}:{}",
            meta.header_id,
            js_string_opt(obj_field(Some(row), "seq")),
            row_type
        );
        self.cache_prescreen_row(row);
        if row_type == "turn/start" {
            let turn_id = format!(
                "deepseek-turn:{}:{}",
                meta.header_id,
                js_string_opt(obj_field(data, "turn"))
            );
            self.turn_id = turn_id.clone();
            let order = self.append_order;
            self.append_order = self.append_order.saturating_add(1);
            let wants = self.wants_event_id(&base_event_id);
            if wants || self.cache.is_some() {
                let event = selected_turn_start_event(
                    &meta.thread_id,
                    &created_at,
                    &base_event_id,
                    &turn_id,
                );
                self.store_plain_event(base_event_id, order, event, wants);
            }
            return Ok(());
        }
        if row_type == "turn/end" {
            let order = self.append_order;
            self.append_order = self.append_order.saturating_add(1);
            let wants = self.wants_event_id(&base_event_id);
            if wants || self.cache.is_some() {
                let (_, event) = selected_turn_end_event(
                    &meta.thread_id,
                    &created_at,
                    &base_event_id,
                    data,
                    &self.turn_id,
                );
                self.store_plain_event(base_event_id, order, event, wants);
            }
            return Ok(());
        }
        if matches!(
            row_type,
            "compaction/start" | "compaction/end" | "compaction/summary"
        ) {
            let order = self.append_order;
            self.append_order = self.append_order.saturating_add(1);
            let wants = self.wants_event_id(&base_event_id);
            if wants || self.cache.is_some() {
                let event = selected_compaction_event(
                    row_type,
                    &meta.header_id,
                    &meta.thread_id,
                    &created_at,
                    &base_event_id,
                    data,
                );
                self.store_plain_event(base_event_id, order, event, wants);
            }
            return Ok(());
        }
        if row_type == "user/message" || row_type == "assistant/message" {
            self.on_message(meta, row, row_type, data, &base_event_id, &created_at)?;
            return Ok(());
        }
        if row_type == "tool/call" {
            let order = self.append_order;
            self.append_order = self.append_order.saturating_add(1);
            let wants = self.wants_event_id(&base_event_id);
            if wants || self.cache.is_some() {
                let event = selected_tool_call_event(
                    &meta.thread_id,
                    &created_at,
                    &base_event_id,
                    data,
                    &self.turn_id,
                );
                self.store_plain_event(base_event_id, order, event, wants);
            }
            return Ok(());
        }
        if row_type == "tool/result" {
            let order = self.append_order;
            let completed_id = format!("{base_event_id}:completed");
            self.append_order = self.append_order.saturating_add(2);
            let wants_output = self.wants_event_id(&base_event_id);
            if wants_output || self.cache.is_some() {
                let event = selected_tool_output_event(
                    &meta.thread_id,
                    &created_at,
                    &base_event_id,
                    obj_field(data, "message"),
                    &self.turn_id,
                );
                self.store_plain_event(base_event_id.clone(), order, event, wants_output);
            }
            let wants_completed = self.wants_event_id(&completed_id);
            if wants_completed || self.cache.is_some() {
                let event = selected_tool_completed_event(
                    &meta.thread_id,
                    &created_at,
                    &base_event_id,
                    obj_field(data, "message"),
                    &self.turn_id,
                );
                self.store_plain_event(completed_id, order + 1, event, wants_completed);
            }
        }
        Ok(())
    }

    pub(super) fn on_message(
        &mut self,
        meta: &SelectiveHeaderMeta,
        row: &Value,
        row_type: &str,
        data: Option<&Value>,
        base_event_id: &str,
        created_at: &str,
    ) -> Result<(), String> {
        let message = if row_type == "user/message" {
            data
        } else {
            obj_field(data, "message")
        };
        if row_type == "user/message" && !selected_user_source_allowed(message) {
            return Ok(());
        }
        let item_id = selected_message_item_id(row_type, &meta.header_id, row, data, message);
        let key = format!("{}:{}", row_type, js_string(&item_id));
        let cache_active = self.cache.is_some();
        let (is_recent, recent_limit, wants_id) = match &self.mode {
            SelectiveMode::ByIds { requested, .. } => {
                (false, 0usize, requested.contains(base_event_id))
            }
            SelectiveMode::Recent { limit } => (true, *limit, false),
            SelectiveMode::Output { target } => (false, 0usize, target == base_event_id),
        };
        if is_recent && recent_limit == 0 && !cache_active {
            return Ok(());
        }
        let existing_order = self.message_orders.get(&key).copied();
        let retained_exists = self.message_retained.contains_key(&key);
        let recent_active = self.recent_events.contains_key(&key);
        let recent_update =
            is_recent && recent_limit > 0 && (existing_order.is_none() || recent_active);
        let need_content = if cache_active {
            true
        } else if is_recent {
            existing_order.is_none() || recent_active
        } else {
            wants_id || retained_exists || (row_type == "user/message" && !self.has_user)
        };
        if !need_content {
            return Ok(());
        }
        let Some(text) = selected_message_text(row_type, message) else {
            return Ok(());
        };
        let order = match existing_order {
            Some(order) => order,
            None => {
                let order = self.append_order;
                self.append_order = self.append_order.saturating_add(1);
                self.message_orders.insert(key.clone(), order);
                order
            }
        };
        if row_type == "user/message" {
            self.has_user = true;
        }
        let need_event = cache_active || wants_id || recent_update;
        if !need_event {
            if !is_recent && retained_exists {
                self.message_retained.remove(&key);
            }
            return Ok(());
        }
        let event = selected_message_event(
            row_type,
            &meta.header_id,
            &meta.thread_id,
            &meta.home,
            created_at,
            base_event_id,
            data,
            message,
            &item_id,
            &text,
            &self.turn_id,
        );
        if is_recent {
            if cache_active {
                if recent_update {
                    self.recent_events.insert(key.clone(), event.clone());
                }
                self.cache_add_message(&key, event);
            } else if recent_update {
                self.recent_events.insert(key.clone(), event);
            }
            if recent_update && existing_order.is_none() {
                self.recent_order.push_back(key.clone());
                while self.recent_order.len() > recent_limit {
                    if let Some(old) = self.recent_order.pop_front() {
                        self.recent_events.remove(&old);
                    }
                }
            }
            return Ok(());
        }
        if wants_id {
            if cache_active {
                self.record_message(key.clone(), order, base_event_id.to_string(), event.clone());
                self.cache_add_message(&key, event);
            } else {
                self.record_message(key, order, base_event_id.to_string(), event);
            }
        } else {
            if retained_exists {
                self.message_retained.remove(&key);
            }
            if cache_active {
                self.cache_add_message(&key, event);
            }
        }
        Ok(())
    }

    pub(super) fn finish(self) -> Value {
        let SelectiveState {
            mode,
            has_user,
            message_retained,
            plain_candidates,
            recent_order,
            recent_events,
            cache,
            cache_aborted,
            cache_identity,
            ..
        } = self;
        if let Some((key, file)) = cache_identity {
            if !has_user {
                store_full_event_cache_entry(key, file, Arc::new(Vec::new()));
            } else if cache_aborted {
                clear_full_event_cache_file(&file);
            } else if let Some(mut candidate) = cache {
                store_full_event_cache_entry(key, file, Arc::new(std::mem::take(&mut candidate.events)));
            } else {
                clear_full_event_cache_file(&file);
            }
        }
        match mode {
            SelectiveMode::ByIds { ids, .. } => {
                if !has_user {
                    return json!({
                        "selected": true,
                        "events": ids.iter().map(|_| Value::Null).collect::<Vec<_>>()
                    });
                }
                let mut by_id: HashMap<String, (usize, Value)> = plain_candidates;
                for item in message_retained.into_values() {
                    let replace = by_id
                        .get(&item.event_id)
                        .map(|(old, _)| item.order >= *old)
                        .unwrap_or(true);
                    if replace {
                        by_id.insert(item.event_id, (item.order, item.event));
                    }
                }
                let selected: Vec<Value> = ids
                    .iter()
                    .map(|id| {
                        id.as_ref()
                            .and_then(|id| by_id.get(id))
                            .map(|(_, event)| event.clone())
                            .unwrap_or(Value::Null)
                    })
                    .collect();
                json!({"selected": true, "events": selected})
            }
            SelectiveMode::Recent { limit } => {
                if limit == 0 || !has_user {
                    return json!({"selected": true, "events": []});
                }
                let events: Vec<Value> = recent_order
                    .into_iter()
                    .filter_map(|key| recent_events.get(&key).cloned())
                    .collect();
                json!({"selected": true, "events": events})
            }
            SelectiveMode::Output { target } => {
                if !has_user {
                    return json!({"resolved": true, "event": Value::Null});
                }
                let mut chosen: Option<(usize, Value)> = None;
                for (id, (order, event)) in plain_candidates {
                    if id != target {
                        continue;
                    }
                    if chosen
                        .as_ref()
                        .map(|(best, _)| order < *best)
                        .unwrap_or(true)
                    {
                        chosen = Some((order, event));
                    }
                }
                for item in message_retained.into_values() {
                    if item.event_id != target {
                        continue;
                    }
                    if chosen
                        .as_ref()
                        .map(|(best, _)| item.order < *best)
                        .unwrap_or(true)
                    {
                        chosen = Some((item.order, item.event));
                    }
                }
                json!({
                    "resolved": true,
                    "event": chosen.map(|(_, event)| event).unwrap_or(Value::Null)
                })
            }
        }
    }
}
