//! ZCode native message/part converter.

use rusqlite::{types::{Value as SqlValue}, Connection};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::{HashMap, HashSet};
use super::*;

pub(super) const DEFERRED_WORKFLOW_KEY: &str = "\0cmc-deferred-workflow";

#[derive(Clone)]
pub(super) struct DeferredFilePart {
    pub(super) mime: Option<String>,
    pub(super) url: Option<String>,
    pub(super) source_path: Option<String>,
    pub(super) original_url: Option<String>,
    pub(super) filename: Option<String>,
    pub(super) name: Option<String>,
}

pub(super) struct DeferredUserMessage {
    pub(super) event_id: String,
    pub(super) turn_event_id: Option<String>,
    pub(super) parts: Vec<DeferredFilePart>,
}

pub(super) struct DeferredWorkflowEvent {
    pub(super) event_id: String,
    pub(super) run_id: String,
    pub(super) run_label: Option<String>,
    pub(super) fallback_type: String,
    pub(super) payload_text: String,
    pub(super) seq: JsonValue,
    pub(super) timestamp: JsonValue,
    pub(super) turn_id: JsonValue,
}

pub(super) struct DeferredWorkflowSlot {
    pub(super) event: DeferredWorkflowEvent,
    pub(super) slot: usize,
}

pub(super) struct Converter {
    pub(super) native_session_id: String,
    pub(super) thread_id: String,
    pub(super) session_id_text: String,
    pub(super) session_status: String,
    pub(super) session_time_updated: SqlValue,
    pub(super) result: Vec<Ev>,
    pub(super) turns: HashSet<String>,
    pub(super) current_turn: JVal,
    pub(super) answer_parts: HashMap<String, HashSet<String>>,
    pub(super) answer_step: JVal,
    pub(super) turn_aliases: HashMap<String, JVal>,
    pub(super) pending_end: Option<PendingEnd>,
    pub(super) last_run_model: Option<(JVal, JVal)>,
    pub(super) include_workflow: bool,
    pub(super) compaction_records: Vec<CompRecord>,
    pub(super) last_plan_text: String,
    pub(super) last_at: f64,
    pub(super) last_error_text: String,
    pub(super) deferred_users: Vec<DeferredUserMessage>,
    pub(super) deferred_workflow: Vec<DeferredWorkflowEvent>,
}

impl Converter {
    pub(super) fn event(&mut self, ty: &str, key: &str, at_ms: i64, extra: Vec<(String, JVal)>) -> usize {
        let mut entries: Vec<(String, JVal)> = vec![
            ("type".to_string(), JVal::Str(ty.to_string())),
            ("threadId".to_string(), JVal::Str(self.thread_id.clone())),
            ("turnId".to_string(), self.current_turn.clone()),
            (
                "eventId".to_string(),
                JVal::Str(format!("zcode-history:{}:{key}", self.session_id_text)),
            ),
            ("createdAt".to_string(), JVal::Str(format_iso(at_ms))),
        ];
        entries.extend(extra);
        self.result.push(Ev { obj: JVal::Obj(entries), sort_ms: at_ms });
        self.result.len() - 1
    }

    pub(super) fn flush_end(&mut self) {
        if let Some(pending) = self.pending_end.take() {
            let mut extra = vec![("status".to_string(), JVal::Str(pending.status.clone()))];
            if let Some(text) = &pending.text {
                extra.push(("text".to_string(), JVal::Str(text.clone())));
            }
            self.event("turn.completed", &pending.key, pending.at_ms, extra);
        }
    }

    pub(super) fn touch_last_at(&mut self, row: &MsgRow) -> ConvResult<()> {
        let value = sql_mathmax(&row.time_updated)?;
        if value > self.last_at {
            self.last_at = value;
        }
        Ok(())
    }

    pub(super) fn record_compaction(&mut self, idx: usize, value: &JVal, fallback_id: &str) {
        fn text_value(value: Option<&JVal>) -> Option<String> {
            match value {
                Some(JVal::Str(text)) if !text.is_empty() => Some(text.clone()),
                _ => None,
            }
        }
        let operation_id = text_value(value.get("operationId"));
        let summary_message_id = text_value(value.get("summaryMessageId"));
        let boundary_id = text_value(value.get("boundaryId")).or_else(|| {
            text_value(value.get("compactBoundary").and_then(|boundary| boundary.get("boundaryId")))
        });
        let source_command_id = text_value(value.get("sourceCommandId"));
        let needs_fallback = {
            let event = &self.result[idx].obj;
            str_eq(event.get("type"), "context.compaction") && !truthy_opt(event.get("itemId"))
        };
        if needs_fallback {
            self.result[idx].obj.set_field("itemId", JVal::Str(fallback_id.to_string()));
        }
        self.compaction_records.push(CompRecord {
            event_idx: idx,
            operation_id,
            summary_message_id,
            boundary_id,
            source_command_id,
        });
    }

    pub(super) fn finish_compaction_identities(&mut self) {
        fn find(parent: &mut [usize], mut x: usize) -> usize {
            while parent[x] != x {
                let next = parent[x];
                parent[x] = parent[next];
                x = next;
            }
            x
        }
        if self.compaction_records.is_empty() {
            return;
        }
        let count = self.compaction_records.len();
        let mut parent: Vec<usize> = (0..count).collect();
        let mut owners: HashMap<String, usize> = HashMap::new();
        for index in 0..count {
            let record = &self.compaction_records[index];
            let tokens = [
                record.operation_id.as_ref().map(|text| format!("operation:{text}")),
                record.summary_message_id.as_ref().map(|text| format!("summary:{text}")),
                record.boundary_id.as_ref().map(|text| format!("boundary:{text}")),
                record.source_command_id.as_ref().map(|text| format!("source:{text}")),
            ];
            for token in tokens.into_iter().flatten() {
                match owners.get(&token) {
                    Some(&prior) => {
                        let root_prior = find(&mut parent, prior);
                        let root_index = find(&mut parent, index);
                        if root_prior != root_index {
                            parent[root_index] = root_prior;
                        }
                    }
                    None => {
                        owners.insert(token, index);
                    }
                }
            }
        }
        let mut groups: Vec<(usize, Vec<usize>)> = Vec::new();
        for index in 0..count {
            let root = find(&mut parent, index);
            match groups.iter_mut().find(|(existing, _)| *existing == root) {
                Some((_, group)) => group.push(index),
                None => groups.push((root, vec![index])),
            }
        }
        for (_, group) in &groups {
            let first = |pick: &dyn Fn(&CompRecord) -> &Option<String>| {
                group
                    .iter()
                    .filter_map(|&index| pick(&self.compaction_records[index]).clone())
                    .find(|text| !text.is_empty())
            };
            let source = first(&|record| &record.source_command_id);
            let operation = first(&|record| &record.operation_id);
            let boundary = first(&|record| &record.boundary_id);
            let canonical = match source {
                Some(source) if source.starts_with("manual-compact:") => Some(source),
                Some(source) => Some(format!("manual-compact:{source}")),
                None => operation.or(boundary),
            };
            let Some(canonical) = canonical else {
                continue;
            };
            for &index in group {
                let event_idx = self.compaction_records[index].event_idx;
                if str_eq(self.result[event_idx].obj.get("type"), "context.compaction") {
                    self.result[event_idx]
                        .obj
                        .set_field("itemId", JVal::Str(canonical.clone()));
                }
            }
        }
    }

    pub(super) fn emit_plan(&mut self, todos: &JVal, key: &str, at_ms: i64) {
        let text = plan_entries_text(Some(todos));
        if text.is_empty() || text == self.last_plan_text {
            return;
        }
        self.last_plan_text = text.clone();
        self.event(
            "plan.updated",
            key,
            at_ms,
            vec![
                ("title".to_string(), JVal::Str("任务计划".to_string())),
                ("text".to_string(), JVal::Str(text)),
            ],
        );
    }

    pub(super) fn emit_compaction(
        &mut self,
        part_id: &JVal,
        at: &SqlValue,
        value: JVal,
        state: Option<JVal>,
    ) -> ConvResult<usize> {
        fn compaction_status(state: Option<&JVal>) -> (&'static str, &'static str) {
            match state {
                Some(JVal::Str(status)) => match status.as_str() {
                    "completed" => ("ok", "上下文已压缩"),
                    "skipped" => ("ok", "无需压缩上下文"),
                    "failed" | "error" => ("error", "上下文压缩失败"),
                    "interrupted" | "cancelled" | "canceled" | "aborted" => ("cancelled", "上下文压缩中断"),
                    _ => ("running", "正在压缩上下文"),
                },
                _ => ("running", "正在压缩上下文"),
            }
        }
        let fallback_id = format!("{}:compact", js_to_string(part_id));
        let at_ms = sql_iso_ms(at)?;
        let (status, title) = compaction_status(state.as_ref());
        let idx = self.event(
            "context.compaction",
            &fallback_id,
            at_ms,
            vec![
                ("itemId".to_string(), JVal::Str(fallback_id.clone())),
                ("status".to_string(), JVal::Str(status.to_string())),
                ("title".to_string(), JVal::Str(title.to_string())),
            ],
        );
        self.record_compaction(idx, &value, &fallback_id);
        Ok(idx)
    }

    pub(super) fn track_model_change(&mut self, selection: Option<&JVal>) {
        let pick = |first_key: &str, second_key: &str| {
            selection
                .and_then(|value| value.get(first_key))
                .filter(|value| !matches!(value, JVal::Null))
                .or_else(|| {
                    selection
                        .and_then(|value| value.get(second_key))
                        .filter(|value| !matches!(value, JVal::Null))
                })
        };
        let provider = pick("providerId", "providerID");
        let model = pick("modelId", "modelID");
        if truthy_opt(provider) && truthy_opt(model) {
            self.last_run_model = Some((provider.expect("checked").clone(), model.expect("checked").clone()));
        }
    }

    pub(super) fn process_message(&mut self, msg_row: &MsgRow, part_rows: &[PartRow]) -> ConvResult<()> {
        let message = parse_data_cell(&msg_row.data)?;
        if matches!(message, JVal::Null) {
            return needs_js();
        }
        let mid = sql_id_jval(&msg_row.id_sql)?;
        let error_text = message_error_text(&message);
        if !error_text.is_empty() {
            self.last_error_text = error_text.clone();
        }
        let mut content: Vec<PartContent> = Vec::with_capacity(part_rows.len());
        for part in part_rows {
            let value = parse_data_cell(&part.data)?;
            if matches!(value, JVal::Null) {
                return needs_js();
            }
            content.push(PartContent {
                id: sql_id_jval(&part.id_sql)?,
                value,
                time_created: part.time_created.clone(),
                time_updated: part.time_updated.clone(),
            });
        }

        if str_eq(message.get_path(&["semantics", "kind"]), "compact_summary") {
            let summary_part = content
                .iter()
                .find(|part| str_eq(part.value.get("type"), "compaction"))
                .map(|part| part.value.clone());
            let joined = content
                .iter()
                .filter(|part| {
                    str_eq(part.value.get("type"), "text") && matches!(part.value.get("text"), Some(JVal::Str(_)))
                })
                .map(|part| match part.value.get("text") {
                    Some(JVal::Str(text)) => text.clone(),
                    _ => String::new(),
                })
                .collect::<Vec<_>>()
                .join("\n");
            let summary_text = if !joined.is_empty() {
                joined
            } else {
                match message.get_path(&["summary", "body"]) {
                    Some(JVal::Str(text)) => text.clone(),
                    _ => String::new(),
                }
            };
            let key = format!("{}:compact", js_to_string(&mid));
            let at_ms = sql_iso_ms(&msg_row.time_updated)?;
            let mut extra = vec![
                ("itemId".to_string(), JVal::Str(key.clone())),
                ("status".to_string(), JVal::Str("ok".to_string())),
                ("title".to_string(), JVal::Str("上下文已压缩".to_string())),
            ];
            if !summary_text.is_empty() {
                extra.push(("text".to_string(), JVal::Str(summary_text)));
            }
            let idx = self.event("context.compaction", &key, at_ms, extra);
            let mut record_value = summary_part.unwrap_or_else(|| JVal::Obj(Vec::new()));
            record_value.set_field("summaryMessageId", mid.clone());
            self.record_compaction(idx, &record_value, &key);
            return Ok(());
        }

        if str_eq(message.get_path(&["semantics", "kind"]), "timeline_event") {
            for part in &content {
                let value = &part.value;
                if !str_eq(value.get("type"), "timeline") {
                    continue;
                }
                match value.get("timelineType") {
                    Some(JVal::Str(timeline_type)) if timeline_type == "model_change" => {
                        let from_selection = or_jval(value.get("fromModelSelection"), value.get("fromModel"));
                        let to_selection = or_jval(value.get("toModelSelection"), value.get("toModel"));
                        let from = model_label(from_selection);
                        let to = model_label(to_selection);
                        if !from.is_empty() || !to.is_empty() {
                            let key = format!("{}:model", js_to_string(&part.id));
                            let at_ms = sql_iso_ms(&part.time_created)?;
                            let mut extra = vec![
                                ("itemId".to_string(), JVal::Str(key.clone())),
                                ("fromModel".to_string(), JVal::Str(from.clone())),
                                ("toModel".to_string(), JVal::Str(to.clone())),
                            ];
                            if let Some(reference) = model_key_of_selection(value.get("fromModelSelection")) {
                                extra.push(("fromModelRef".to_string(), JVal::Str(reference)));
                            }
                            if let Some(reference) = model_key_of_selection(value.get("toModelSelection")) {
                                extra.push(("toModelRef".to_string(), JVal::Str(reference)));
                            }
                            if let Some(effort) = value
                                .get("toModelSelection")
                                .and_then(|selection| selection.get("options"))
                                .and_then(|options| options.get("reasoningLevel"))
                                .filter(|candidate| candidate.truthy())
                            {
                                extra.push(("toEffort".to_string(), effort.clone()));
                            }
                            extra.push((
                                "text".to_string(),
                                JVal::Str(format!(
                                    "模型切换：{} → {}",
                                    if from.is_empty() { "未知" } else { from.as_str() },
                                    if to.is_empty() { "未知" } else { to.as_str() }
                                )),
                            ));
                            self.event("model.changed", &key, at_ms, extra);
                        }
                        let tracked = or_jval(
                            or_jval(value.get("toModelSelection"), value.get("toModel")),
                            value.get("fallback"),
                        );
                        self.track_model_change(tracked);
                    }
                    Some(JVal::Str(timeline_type)) if timeline_type == "goal_verification" => {
                        let passed = value.get("verification").and_then(|verification| verification.get("passed"));
                        let failed = matches!(passed, Some(JVal::Bool(false)));
                        let detail = match value.get("verification").and_then(|verification| verification.get("reason")) {
                            Some(JVal::Str(text)) => js_slice(text, 2000)?,
                            _ => String::new(),
                        };
                        let key = format!("{}:goal", js_to_string(&part.id));
                        let at_ms = sql_iso_ms(&part.time_created)?;
                        self.event(
                            "tool.started",
                            &key,
                            at_ms,
                            vec![
                                ("itemId".to_string(), JVal::Str(key.clone())),
                                ("title".to_string(), JVal::Str(if failed { "目标校验未通过".to_string() } else { "目标校验".to_string() })),
                                ("detail".to_string(), JVal::Str(detail)),
                            ],
                        );
                        let end_key = format!("{}:goal:end", js_to_string(&part.id));
                        let end_ms = sql_iso_ms(&part.time_updated)?;
                        self.event(
                            "tool.completed",
                            &end_key,
                            end_ms,
                            vec![
                                ("itemId".to_string(), JVal::Str(key)),
                                ("status".to_string(), JVal::Str(if failed { "error".to_string() } else { "ok".to_string() })),
                            ],
                        );
                    }
                    Some(JVal::Str(timeline_type)) if timeline_type == "context_compaction" => {
                        self.emit_compaction(&part.id, &part.time_created, value.clone(), value.get("status").cloned())?;
                    }
                    _ => {}
                }
            }
            let has_timeline_compaction = content.iter().any(|part| {
                str_eq(part.value.get("type"), "timeline")
                    && str_eq(part.value.get("timelineType"), "context_compaction")
            });
            if !has_timeline_compaction {
                for part in &content {
                    if !str_eq(part.value.get("type"), "compaction") {
                        continue;
                    }
                    let value = &part.value;
                    let state = match value.get("timelineStatus") {
                        Some(state) if !matches!(state, JVal::Null) => Some(state.clone()),
                        _ => {
                            if truthy_opt(value.get("compactBoundary")) {
                                Some(JVal::Str("completed".to_string()))
                            } else {
                                value.get("status").cloned()
                            }
                        }
                    };
                    self.emit_compaction(&part.id, &part.time_created, value.clone(), state)?;
                }
            }
            self.touch_last_at(msg_row)?;
            return Ok(());
        }

        if !msg_visible(&message) {
            return Ok(());
        }

        let created_primary = message.get("time").and_then(|time| time.get("created"));
        let native_turn: JVal = match message.get("anchor").and_then(|anchor| anchor.get("turnId")) {
            Some(turn) if turn.truthy() => {
                if matches!(turn, JVal::Arr(_) | JVal::Obj(_)) {
                    return needs_js();
                }
                turn.clone()
            }
            _ if str_eq(message.get("role"), "user") => mid.clone(),
            _ if self.current_turn.truthy() => self.current_turn.clone(),
            _ => mid.clone(),
        };
        if recovery_jval(&message) && self.current_turn.truthy() {
            self.turn_aliases.insert(encode_key(&native_turn), self.current_turn.clone());
            self.pending_end = None;
            return Ok(());
        }
        let next_turn = self
            .turn_aliases
            .get(&encode_key(&native_turn))
            .cloned()
            .unwrap_or(native_turn);
        if !js_strict_eq(&next_turn, &self.current_turn) {
            self.flush_end();
            self.current_turn = next_turn;
        }

        if str_eq(message.get("role"), "user") {
            // Image file parts copy bytes into the upload store in JS, and a
            // `file:` URL attachment goes through WHATWG URL parsing +
            // percent-decoding. Keep those parts as a small per-message
            // sidecar resolved by the JS caller instead of replaying the
            // whole transcript. Every other file part is ignored by
            // zcodeEvents, so skipping it here is equivalent.
            let mut deferred_parts: Vec<DeferredFilePart> = Vec::new();
            for part in &content {
                if !str_eq(part.value.get("type"), "file") || !user_file_part_requires_js(&part.value) {
                    continue;
                }
                match deferred_file_part(&part.value) {
                    Some(part) => deferred_parts.push(part),
                    None => return needs_js(),
                }
            }
            let raw_text = content
                .iter()
                .filter(|part| {
                    str_eq(part.value.get("type"), "text")
                        && !truthy_opt(part.value.get("synthetic"))
                        && !truthy_opt(part.value.get("ignored"))
                })
                .map(|part| match part.value.get("text") {
                    Some(JVal::Str(text)) => text.clone(),
                    Some(value) if value.truthy() => js_to_string(value),
                    _ => String::new(),
                })
                .collect::<Vec<_>>()
                .join("\n");
            let text = strip_session_instruction_prefix(&raw_text);
            let has_deferred_parts = !deferred_parts.is_empty();
            if text.is_empty() && !has_deferred_parts {
                return Ok(());
            }
            let at_ms = resolve_at(created_primary, &msg_row.time_created)?;
            let turn_key = encode_key(&self.current_turn);
            let mut turn_event_id: Option<String> = None;
            if !self.turns.contains(&turn_key) {
                self.turns.insert(turn_key);
                let key = format!("{}:start", js_to_string(&self.current_turn));
                self.event("turn.started", &key, at_ms, Vec::new());
                if text.is_empty() {
                    turn_event_id = Some(format!("zcode-history:{}:{}", self.session_id_text, key));
                }
            }
            let metadata = message.get("metadata");
            let source_command_id = match metadata
                .and_then(|meta| meta.get("inputIntent"))
                .and_then(|intent| intent.get("sourceCommandId"))
            {
                Some(JVal::Str(text)) if !text.is_empty() => Some(text.clone()),
                _ => None,
            };
            let steered = str_eq(metadata.and_then(|meta| meta.get("turnSteerDelivery")), "guide")
                || str_eq(metadata.and_then(|meta| meta.get("inputPresentation")), "user_steer");
            let mut extra = vec![
                ("itemId".to_string(), mid.clone()),
                ("text".to_string(), JVal::Str(text)),
            ];
            if let Some(source_command_id) = source_command_id {
                extra.push(("requestId".to_string(), JVal::Str(source_command_id)));
            }
            if steered {
                extra.push(("steer".to_string(), JVal::Bool(true)));
            }
            let key = js_to_string(&mid);
            self.event("user.message", &key, at_ms, extra);
            if has_deferred_parts {
                self.deferred_users.push(DeferredUserMessage {
                    event_id: format!("zcode-history:{}:{}", self.session_id_text, key),
                    turn_event_id,
                    parts: deferred_parts,
                });
            }
        } else if str_eq(message.get("role"), "assistant") {
            if discarded_attempt(&message) {
                return Ok(());
            }
            self.pending_end = None;
            let provider = message.get("providerId").filter(|value| value.truthy());
            let model = message.get("modelId").filter(|value| value.truthy());
            if let (Some(provider), Some(model)) = (provider, model) {
                let switched = match &self.last_run_model {
                    Some((last_provider, last_model)) => {
                        !js_strict_eq(last_provider, provider) || !js_strict_eq(last_model, model)
                    }
                    None => false,
                };
                if switched {
                    let (last_provider, last_model) = self.last_run_model.clone().expect("checked");
                    let at_ms = resolve_at(created_primary, &msg_row.time_created)?;
                    let key = format!("{}:model-run", js_to_string(&mid));
                    let mut extra = vec![
                        ("itemId".to_string(), JVal::Str(key.clone())),
                        ("fromModel".to_string(), last_model.clone()),
                        ("toModel".to_string(), model.clone()),
                    ];
                    if let Some(reference) = model_key_from(Some(&last_provider), Some(&last_model)) {
                        extra.push(("fromModelRef".to_string(), JVal::Str(reference)));
                    }
                    if let Some(reference) = model_key_from(Some(provider), Some(model)) {
                        extra.push(("toModelRef".to_string(), JVal::Str(reference)));
                    }
                    extra.push((
                        "text".to_string(),
                        JVal::Str(format!(
                            "模型切换：{} → {}",
                            js_to_string(&last_model),
                            js_to_string(model)
                        )),
                    ));
                    self.event("model.changed", &key, at_ms, extra);
                }
                self.last_run_model = Some((provider.clone(), model.clone()));
            }
            for part in &content {
                let value = &part.value;
                let is_tool = str_eq(value.get("type"), "tool");
                let item_id: JVal = if is_tool {
                    match value.get("callID") {
                        Some(call) if call.truthy() => call.clone(),
                        _ => match value.get("toolCallId") {
                            Some(call) if call.truthy() => call.clone(),
                            _ => part.id.clone(),
                        },
                    }
                } else {
                    part.id.clone()
                };
                if str_eq(value.get("type"), "text") && truthy_opt(value.get("text")) {
                    if !js_strict_eq(&self.answer_step, &mid) {
                        self.answer_step = mid.clone();
                        self.answer_parts.insert(encode_key(&self.current_turn), HashSet::new());
                    }
                    let turn_key = encode_key(&self.current_turn);
                    if let Some(set) = self.answer_parts.get_mut(&turn_key) {
                        set.insert(encode_key(&part.id));
                    }
                    let at_ms = sql_iso_ms(&part.time_created)?;
                    let key = js_to_string(&part.id);
                    self.event(
                        "message.delta",
                        &key,
                        at_ms,
                        vec![
                            ("itemId".to_string(), item_id.clone()),
                            ("text".to_string(), value.get("text").expect("checked").clone()),
                            ("textComplete".to_string(), JVal::Bool(true)),
                        ],
                    );
                }
                if str_eq(value.get("type"), "reasoning") && truthy_opt(value.get("text")) {
                    let at_ms = sql_iso_ms(&part.time_created)?;
                    let key = js_to_string(&part.id);
                    self.event(
                        "reasoning.summary",
                        &key,
                        at_ms,
                        vec![
                            ("itemId".to_string(), item_id.clone()),
                            ("text".to_string(), value.get("text").expect("checked").clone()),
                        ],
                    );
                }
                if is_tool {
                    let state: JVal = match value.get("state") {
                        Some(state) if state.truthy() => state.clone(),
                        _ => JVal::Obj(Vec::new()),
                    };
                    let input = state.get("input");
                    let detail = match input {
                        Some(JVal::Str(text)) => text.clone(),
                        Some(JVal::Null) | None => "{}".to_string(),
                        Some(other) => js_stringify(other),
                    };
                    if str_eq(value.get("tool"), "TodoWrite") {
                        let todos = input.and_then(|input| input.get("todos"));
                        let at_ms = sql_iso_ms(&part.time_created)?;
                        let key = format!("{}:plan", js_to_string(&part.id));
                        self.emit_plan(todos.unwrap_or(&JVal::Null), &key, at_ms);
                    }
                    let title = match state.get("title") {
                        Some(title) if title.truthy() => title.clone(),
                        _ => match value.get("tool") {
                            Some(tool) if tool.truthy() => tool.clone(),
                            _ => JVal::Str("执行工具".to_string()),
                        },
                    };
                    let at_ms = sql_iso_ms(&part.time_created)?;
                    let start_key = format!("{}:start", js_to_string(&part.id));
                    let mut extra = vec![
                        ("itemId".to_string(), item_id.clone()),
                        ("title".to_string(), title),
                    ];
                    if let Some(tool) = value.get("tool") {
                        extra.push(("toolName".to_string(), tool.clone()));
                    }
                    extra.push(("detail".to_string(), JVal::Str(detail)));
                    self.event("tool.started", &start_key, at_ms, extra);
                    if truthy_opt(state.get("output")) || truthy_opt(state.get("error")) {
                        let source = or_jval(state.get("output"), state.get("error"));
                        let text = source.map(zcode_tool_text).unwrap_or_default();
                        let at_ms = sql_iso_ms(&part.time_updated)?;
                        let key = format!("{}:output", js_to_string(&part.id));
                        self.event(
                            "tool.output",
                            &key,
                            at_ms,
                            vec![
                                ("itemId".to_string(), item_id.clone()),
                                ("text".to_string(), JVal::Str(text)),
                            ],
                        );
                    }
                    if str_eq(state.get("status"), "completed") || str_eq(state.get("status"), "error") {
                        let end_primary = state.get("time").and_then(|time| time.get("end"));
                        let at_ms = resolve_at(end_primary, &part.time_updated)?;
                        let key = format!("{}:end", js_to_string(&part.id));
                        self.event(
                            "tool.completed",
                            &key,
                            at_ms,
                            vec![
                                ("itemId".to_string(), item_id.clone()),
                                (
                                    "status".to_string(),
                                    JVal::Str(if str_eq(state.get("status"), "error") { "error".to_string() } else { "ok".to_string() }),
                                ),
                            ],
                        );
                    }
                }
            }
            if terminal_message(&message) {
                let completed = message.get("time").and_then(|time| time.get("completed"));
                let at_ms = match completed {
                    Some(value) => date_ms(value)?,
                    None => return needs_js(),
                };
                let has_error = truthy_opt(message.get("error"));
                let text = if has_error && !error_text.is_empty() {
                    Some(js_slice(&error_text, 2000)?)
                } else {
                    None
                };
                self.pending_end = Some(PendingEnd {
                    key: format!("{}:end", js_to_string(&mid)),
                    at_ms,
                    status: if has_error { "error".to_string() } else { "completed".to_string() },
                    text,
                });
            }
        }
        self.touch_last_at(msg_row)?;
        Ok(())
    }

    pub(super) fn finish(
        &mut self,
        db: &Connection,
        todo_rows: &[(SqlValue, SqlValue, SqlValue)],
    ) -> ConvResult<()> {
        self.flush_end();
        self.finish_compaction_identities();

        let mut todo_entries: Vec<JVal> = Vec::new();
        let mut todo_max = 0.0f64;
        let mut has_todos = false;
        for (content, status, time_updated) in todo_rows {
            let SqlValue::Text(content) = content else {
                continue;
            };
            has_todos = true;
            let updated = sql_mathmax(time_updated)?;
            if updated > todo_max {
                todo_max = updated;
            }
            let status_jval = match status {
                SqlValue::Text(text) => JVal::Str(text.clone()),
                SqlValue::Integer(number) => JVal::Num(*number as f64),
                SqlValue::Real(number) if number.is_finite() => JVal::Num(*number),
                _ => JVal::Null,
            };
            todo_entries.push(JVal::Obj(vec![
                ("content".to_string(), JVal::Str(content.clone())),
                ("status".to_string(), status_jval),
            ]));
        }
        if has_todos {
            let at_value = if todo_max == 0.0 { self.last_at } else { todo_max };
            let at_ms = iso_ms_from_f64(at_value)?;
            let key = format!("{}:todo", self.session_id_text);
            let todos = JVal::Arr(todo_entries);
            self.emit_plan(&todos, &key, at_ms);
        }

        let mut any_workflow_rows = false;
        if self.include_workflow && table_exists(db, "dwf_event")? {
            let runs: Vec<(SqlValue, SqlValue)> = if table_exists(db, "dwf_run")? {
                let mut stmt = db.prepare("SELECT id,name FROM dwf_run WHERE parent_session_id=? ORDER BY time_created,id")?;
                let mut rows = stmt.query(rusqlite::params![self.native_session_id.as_str()])?;
                let mut collected = Vec::new();
                while let Some(row) = rows.next()? {
                    collected.push((
                        row.get::<_, SqlValue>(0).map_err(|_| ConvErr::NeedsJs)?,
                        row.get::<_, SqlValue>(1).map_err(|_| ConvErr::NeedsJs)?,
                    ));
                }
                collected
            } else {
                Vec::new()
            };
            for (run_id_sql, name_sql) in &runs {
                let run_id = sql_to_js_string(run_id_sql)?;
                let run_label = match name_sql {
                    SqlValue::Text(text) => Some(text.clone()),
                    _ => None,
                };
                let mut stmt = db.prepare(
                    "SELECT id,sequence,type,payload_json,time_created FROM dwf_event WHERE run_id=? ORDER BY time_created,id",
                )?;
                let mut rows = stmt.query(rusqlite::params![run_id_sql])?;
                while let Some(row) = rows.next()? {
                    any_workflow_rows = true;
                    let event_id_sql: SqlValue = row.get(0).map_err(|_| ConvErr::NeedsJs)?;
                    let seq_sql: SqlValue = row.get(1).map_err(|_| ConvErr::NeedsJs)?;
                    let type_sql: SqlValue = row.get(2).map_err(|_| ConvErr::NeedsJs)?;
                    let payload_sql: SqlValue = row.get(3).map_err(|_| ConvErr::NeedsJs)?;
                    let time_sql: SqlValue = row.get(4).map_err(|_| ConvErr::NeedsJs)?;
                    let payload_text = sql_to_js_string(&payload_sql)?;
                    let payload = match serde_json::from_str::<JVal>(&payload_text) {
                        Ok(payload) => payload,
                        Err(_) => {
                            // JSON.parse may accept numbers/escapes/nesting that
                            // serde_json rejects, and it skips payloads it also
                            // rejects. Let the JS sidecar make that decision for
                            // this one row instead of guessing or dropping it.
                            let seq_jval = sql_to_jval(&seq_sql)?;
                            let timestamp_jval = sql_to_jval(&time_sql)?;
                            let sort_ms = match &timestamp_jval {
                                JVal::Num(number) if number.is_finite() => iso_ms_from_f64(*number)?,
                                _ => 0,
                            };
                            let event_id = format!(
                                "zcode-history:{}:dwf:{}",
                                self.session_id_text,
                                sql_to_js_string(&event_id_sql)?
                            );
                            let index = self.deferred_workflow.len();
                            self.deferred_workflow.push(DeferredWorkflowEvent {
                                event_id,
                                run_id: run_id.clone(),
                                run_label: run_label.clone(),
                                fallback_type: sql_to_js_string(&type_sql)?,
                                payload_text: payload_text.clone(),
                                seq: jval_to_json(&seq_jval),
                                timestamp: jval_to_json(&timestamp_jval),
                                turn_id: jval_to_json(&self.current_turn),
                            });
                            self.result.push(Ev {
                                obj: JVal::Obj(vec![(
                                    DEFERRED_WORKFLOW_KEY.to_string(),
                                    JVal::Num(index as f64),
                                )]),
                                sort_ms,
                            });
                            continue;
                        }
                    };
                    if !matches!(payload, JVal::Obj(_) | JVal::Arr(_)) {
                        continue;
                    }
                    let kind = match payload.get("type") {
                        Some(JVal::Str(text)) => text.clone(),
                        _ => sql_to_js_string(&type_sql)?,
                    };
                    let seq = sql_to_jval(&seq_sql)?;
                    let timestamp = sql_to_jval(&time_sql)?;
                    let event_id = format!(
                        "zcode-history:{}:dwf:{}",
                        self.session_id_text,
                        sql_to_js_string(&event_id_sql)?
                    );
                    let event = build_workflow_event(
                        &self.thread_id,
                        &run_id,
                        run_label.as_deref(),
                        &kind,
                        payload,
                        seq,
                        &timestamp,
                        &self.current_turn,
                        &event_id,
                    )?;
                    self.result.push(event);
                }
            }
        }
        if any_workflow_rows {
            self.result.sort_by(|left, right| left.sort_ms.cmp(&right.sort_ms));
        }

        let last_is_completed = matches!(self.result.last(), Some(event) if str_eq(event.obj.get("type"), "turn.completed"));
        if self.current_turn.truthy()
            && matches!(self.session_status.as_str(), "completed" | "interrupted" | "error")
            && !last_is_completed
        {
            let failure = if self.session_status == "error" {
                self.last_error_text.clone()
            } else {
                String::new()
            };
            let at_value = sql_mathmax(&self.session_time_updated)?;
            let at_value = at_value.max(self.last_at);
            let at_ms = iso_ms_from_f64(at_value)?;
            let key = format!("{}:end", js_to_string(&self.current_turn));
            let mut extra = vec![("status".to_string(), JVal::Str(self.session_status.clone()))];
            if !failure.is_empty() {
                extra.push(("text".to_string(), JVal::Str(js_slice(&failure, 2000)?)));
            }
            self.event("turn.completed", &key, at_ms, extra);
        }

        let mut demote: Vec<usize> = Vec::new();
        for (index, event) in self.result.iter().enumerate() {
            let obj = &event.obj;
            if str_eq(obj.get("type"), "message.delta")
                && truthy_opt(obj.get("turnId"))
                && truthy_opt(obj.get("itemId"))
            {
                let turn_key = encode_key(obj.get("turnId").expect("checked"));
                let item_key = encode_key(obj.get("itemId").expect("checked"));
                let is_answer = self
                    .answer_parts
                    .get(&turn_key)
                    .map(|set| set.contains(&item_key))
                    .unwrap_or(false);
                if !is_answer {
                    demote.push(index);
                }
            }
        }
        for index in demote {
            self.result[index].obj.set_field("phase", JVal::Str("commentary".to_string()));
        }
        Ok(())
    }
}

fn jval_to_json(value: &JVal) -> JsonValue {
    match value {
        JVal::Null => JsonValue::Null,
        JVal::Bool(flag) => JsonValue::Bool(*flag),
        JVal::Num(number) => serde_json::Number::from_f64(*number)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        JVal::Str(text) => JsonValue::String(text.clone()),
        JVal::Arr(items) => JsonValue::Array(items.iter().map(jval_to_json).collect()),
        JVal::Obj(entries) => {
            let mut object = JsonMap::new();
            for (key, value) in entries {
                object.insert(key.clone(), jval_to_json(value));
            }
            JsonValue::Object(object)
        }
    }
}

pub(super) fn take_deferred_workflows(
    result: &mut Vec<Ev>,
    deferred: Vec<DeferredWorkflowEvent>,
) -> Vec<DeferredWorkflowSlot> {
    if deferred.is_empty() {
        return Vec::new();
    }
    let mut pending: Vec<Option<DeferredWorkflowEvent>> = deferred.into_iter().map(Some).collect();
    let mut slots = Vec::new();
    let mut kept = Vec::with_capacity(result.len());
    for event in result.drain(..) {
        let placeholder = match event.obj.get(DEFERRED_WORKFLOW_KEY) {
            Some(JVal::Num(index)) if *index >= 0.0 => Some(*index as usize),
            _ => None,
        };
        match placeholder {
            Some(index) => {
                if let Some(Some(item)) = pending.get_mut(index).map(Option::take) {
                    slots.push(DeferredWorkflowSlot {
                        event: item,
                        slot: kept.len(),
                    });
                }
            }
            None => kept.push(event),
        }
    }
    *result = kept;
    slots
}

// The two file fields whose exact JS typing decides image/attachment
// resolution: strings stay strings, absent/null/falsy values stay absent.
fn optional_js_string(value: Option<&JVal>) -> Option<Option<String>> {
    match value {
        None | Some(JVal::Null) => Some(None),
        Some(JVal::Str(text)) => Some(Some(text.clone())),
        Some(JVal::Bool(false)) => Some(None),
        Some(JVal::Num(number)) if *number == 0.0 => Some(None),
        _ => None,
    }
}

fn optional_js_url(value: Option<&JVal>) -> Option<Option<String>> {
    match value {
        None | Some(JVal::Null) => Some(None),
        Some(JVal::Str(text)) => Some(Some(text.clone())),
        _ => None,
    }
}

fn deferred_file_part(value: &JVal) -> Option<DeferredFilePart> {
    let mime = value.get("mime").and_then(|mime| mime.as_str()).map(str::to_owned);
    let url = optional_js_url(value.get("url"))?;
    let source_path = match value.get("source") {
        Some(source @ JVal::Obj(_)) => optional_js_string(source.get("path"))?,
        _ => None,
    };
    let original_url = match value.get("metadata") {
        Some(metadata @ JVal::Obj(_)) => optional_js_string(metadata.get("originalUrl"))?,
        _ => None,
    };
    let filename = optional_js_string(value.get("filename"))?;
    let name = optional_js_string(value.get("name"))?;
    Some(DeferredFilePart {
        mime,
        url,
        source_path,
        original_url,
        filename,
        name,
    })
}

// `nativeImageAttachment` may write an upload-store copy for image MIME file
// parts; any file: URL may push a decoded attachment. Both need JS/FS state.
fn user_file_part_requires_js(value: &JVal) -> bool {
    if let Some(JVal::Str(mime)) = value.get("mime") {
        let lower = mime.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp"
        ) {
            return true;
        }
    }
    match value.get("url") {
        None | Some(JVal::Null) => false,
        Some(JVal::Str(url)) => url.starts_with("file:"),
        Some(_) => true,
    }
}

pub(super) fn make_converter(
    thread_id: String,
    session_status: String,
    session_id: &str,
    session_fields: &(SqlValue, SqlValue, SqlValue),
    include_workflow: bool,
) -> ConvResult<Converter> {
    let session_id_jval = sql_id_jval(&session_fields.0)?;
    Ok(Converter {
        native_session_id: session_id.to_string(),
        thread_id,
        session_id_text: js_to_string(&session_id_jval),
        session_status,
        session_time_updated: session_fields.2.clone(),
        result: Vec::new(),
        turns: HashSet::new(),
        current_turn: JVal::Str(String::new()),
        answer_parts: HashMap::new(),
        answer_step: JVal::Str(String::new()),
        turn_aliases: HashMap::new(),
        pending_end: None,
        last_run_model: None,
        include_workflow,
        compaction_records: Vec::new(),
        last_plan_text: String::new(),
        last_at: sql_mathmax(&session_fields.1)?,
        last_error_text: String::new(),
        deferred_users: Vec::new(),
        deferred_workflow: Vec::new(),
    })
}
