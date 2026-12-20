use super::*;
use super::proto::*;
use super::times::*;

pub(super) fn truncate_utf8_chars(s: String, max_chars: usize) -> String {
    if s.len() <= max_chars {
        return s;
    }
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => s[..idx].to_owned(),
        None => s,
    }
}

#[derive(Serialize)]
pub(super) struct Attachment {
    pub(super) name: String,
    pub(super) path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssistantToolCall {
    pub(super) call_id: String,
    pub(super) name: String,
    pub(super) params: String,
}

#[derive(Serialize)]
pub(super) struct FileChange {
    pub(super) path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) added: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) removed: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ToolResult {
    pub(super) idx: i64,
    pub(super) call_id: String,
    pub(super) tool_name: String,
    pub(super) raw_params: String,
    pub(super) times: StepTimes,
    pub(super) ok: bool,
    pub(super) cancelled: bool,
    pub(super) finished: bool,
    pub(super) verb: String,
    pub(super) summary: String,
    pub(super) focus_or_count: String,
    pub(super) checklist: String,
    pub(super) output: String,
    pub(super) files: Vec<String>,
    pub(super) file_changes: Vec<FileChange>,
    pub(super) read_target: String,
    pub(super) command: String,
    pub(super) cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) exit_code: Option<u64>,
    pub(super) subagent_role: String,
    pub(super) subagent_id: String,
    pub(super) bg_task: bool,
}

pub(super) fn contains_bg_task_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("tool is running as a background task")
        || lower.contains("runs as a background task with task id")
}

fn push_unique(list: &mut Vec<String>, item: String) {
    if !item.is_empty() && !list.iter().any(|existing| existing == &item) {
        list.push(item);
    }
}

fn decode_tool_result(
    idx: i64,
    status: i64,
    fields: &[(u64, Wire<'_>)],
    times: StepTimes,
) -> ToolResult {
    let hdr = first_bytes(fields, 5).and_then(|b| walk_fields(b).ok());
    let call = hdr
        .as_deref()
        .and_then(|h| first_bytes(h, 4))
        .and_then(|b| walk_fields(b).ok());
    let call_id = call
        .as_deref()
        .map(|c| first_text(c, 1))
        .unwrap_or_default();
    let tool_name = call
        .as_deref()
        .map(|c| first_text(c, 2))
        .unwrap_or_default();
    let raw_params = call
        .as_deref()
        .map(|c| first_text(c, 3))
        .unwrap_or_default();
    let status_num = first_varint(fields, 4).map(|n| n as i64).unwrap_or(status);

    let f140 = first_bytes(fields, 140).and_then(|b| walk_fields(b).ok());
    let m2 = f140
        .as_deref()
        .and_then(|f| first_bytes(f, 2))
        .and_then(|b| walk_fields(b).ok());
    let f3 = m2
        .as_deref()
        .and_then(|m| first_bytes(m, 3))
        .and_then(|b| walk_fields(b).ok());

    let verb = f3.as_deref().map(|f| first_text(f, 5)).unwrap_or_default();
    let focus_or_count = f3.as_deref().map(|f| first_text(f, 1)).unwrap_or_default();
    let checklist = f3.as_deref().map(|f| first_text(f, 2)).unwrap_or_default();

    let mut summary = String::new();
    let mut read_target = String::new();
    let mut command = String::new();
    let mut cwd = String::new();
    let mut stdout = String::new();
    let mut extra = String::new();
    let mut subagent_role = String::new();
    let mut subagent_id = String::new();
    let mut exit_code: Option<u64> = None;
    let mut files: Vec<String> = Vec::new();
    let mut file_changes: Vec<FileChange> = Vec::new();

    if let Some(f3_fields) = f3.as_deref() {
        for entry in all_bytes(f3_fields, 9) {
            let Some(sub) = try_walk(entry) else {
                let raw = String::from_utf8_lossy(entry).trim().to_owned();
                if raw.starts_with("file://") {
                    push_unique(&mut files, file_uri_to_local(&raw));
                } else if !raw.is_empty() && summary.is_empty() {
                    summary = raw;
                }
                continue;
            };
            if let Some(range_buf) = first_bytes(&sub, 2) {
                let r_sub = try_walk(range_buf);
                let r_uri = r_sub
                    .as_deref()
                    .map(|r| first_text(r, 1))
                    .unwrap_or_default();
                if !r_uri.is_empty() {
                    let local = file_uri_to_local(&r_uri);
                    let base =
                        path_basename(if local.is_empty() { &r_uri } else { &local }).to_owned();
                    push_unique(&mut files, local);
                    if read_target.is_empty() {
                        let s_line = r_sub
                            .as_deref()
                            .and_then(|r| first_varint(r, 2))
                            .unwrap_or(0);
                        let e_line = r_sub.as_deref().and_then(|r| first_varint(r, 3));
                        read_target = if s_line > 0 {
                            match e_line {
                                Some(e) if e >= s_line => format!("{base}#L{s_line}-{e}"),
                                _ => format!("{base}#L{s_line}"),
                            }
                        } else {
                            base
                        };
                    }
                } else {
                    let raw2 = String::from_utf8_lossy(range_buf).trim().to_owned();
                    if raw2.starts_with("file://") {
                        push_unique(&mut files, file_uri_to_local(&raw2));
                    } else {
                        let unwrapped = unwrap_proto_text(range_buf).trim().to_owned();
                        if unwrapped.starts_with("file://") {
                            push_unique(&mut files, file_uri_to_local(&unwrapped));
                        }
                    }
                }
            }
            if let Some(change_buf) = first_bytes(&sub, 4) {
                let c_sub = try_walk(change_buf);
                let c_uri = c_sub
                    .as_deref()
                    .map(|c| first_text(c, 1))
                    .unwrap_or_default();
                let c_path = if c_uri.is_empty() {
                    String::new()
                } else {
                    file_uri_to_local(&c_uri)
                };
                if !c_path.is_empty() {
                    push_unique(&mut files, c_path.clone());
                    let counts = c_sub
                        .as_deref()
                        .and_then(|c| first_bytes(c, 2))
                        .and_then(try_walk);
                    let added = counts.as_deref().and_then(|c| first_varint(c, 1));
                    let removed = counts.as_deref().and_then(|c| first_varint(c, 2));
                    file_changes.push(FileChange {
                        path: c_path,
                        added,
                        removed,
                    });
                }
            }
            if let Some(agent_buf) = first_bytes(&sub, 5) {
                if let Some(a_sub) = try_walk(agent_buf) {
                    if subagent_id.is_empty() {
                        subagent_id = first_text(&a_sub, 1);
                    }
                    if subagent_role.is_empty() {
                        subagent_role = first_text(&a_sub, 2);
                    }
                }
            }
            let txt1 = first_text(&sub, 1).trim().to_owned();
            if !txt1.is_empty() {
                if txt1.starts_with("file://") {
                    push_unique(&mut files, file_uri_to_local(&txt1));
                } else if summary.is_empty() {
                    summary = txt1;
                }
            }
        }
        if let Some(f10_buf) = first_bytes(f3_fields, 10) {
            if let Some(m10) = try_walk(f10_buf) {
                if let Some(cmd_buf) = first_bytes(&m10, 3) {
                    if let Some(cm) = try_walk(cmd_buf) {
                        command = first_text(&cm, 1);
                        cwd = first_text(&cm, 2);
                        exit_code = first_varint(&cm, 3);
                        stdout = first_text(&cm, 4);
                    }
                }
                if let Some(sub_buf) = first_bytes(&m10, 4) {
                    if let Some(sm) = try_walk(sub_buf) {
                        if subagent_id.is_empty() {
                            subagent_id = first_text(&sm, 1);
                        }
                        if subagent_role.is_empty() {
                            subagent_role = first_text(&sm, 2);
                        }
                    }
                }
                if summary.is_empty() && stdout.is_empty() && command.is_empty() {
                    extra = first_text(&m10, 1).trim().to_owned();
                }
            }
        }
    }

    let raw_output = if !stdout.is_empty() {
        stdout.trim().to_owned()
    } else {
        let stripped = m2
            .as_deref()
            .map(|m| strip_step_timestamps(&first_text(m, 1)))
            .unwrap_or_default();
        if !stripped.is_empty() {
            stripped
        } else {
            extra
        }
    };
    let bg_task = contains_bg_task_text(&raw_output);
    let output = truncate_utf8_chars(raw_output, OUTPUT_LIMIT);
    let cancelled = status_num == 6 || status_num == 12;
    let finished = status_num == 3 || cancelled || status_num == 7;
    let ok = status_num == 3 && (exit_code.is_none() || exit_code == Some(0));

    ToolResult {
        idx,
        call_id,
        tool_name,
        raw_params,
        times,
        ok,
        cancelled,
        finished,
        verb,
        summary,
        focus_or_count,
        checklist,
        output,
        files,
        file_changes,
        read_target,
        command,
        cwd,
        exit_code,
        subagent_role,
        subagent_id,
        bg_task,
    }
}

pub(super) enum DecodedStep {
    Other {
        idx: i64,
        times: StepTimes,
    },
    User {
        idx: i64,
        times: StepTimes,
        text: String,
        attachments: Vec<Attachment>,
    },
    Assistant {
        idx: i64,
        times: StepTimes,
        thinking: String,
        response: String,
        tools: Vec<AssistantToolCall>,
    },
    ToolResult {
        result: ToolResult,
    },
    Error {
        idx: i64,
        times: StepTimes,
        message: String,
    },
}

impl DecodedStep {
    pub(super) fn is_visible_user_message(&self) -> bool {
        matches!(self, Self::User { text, attachments, .. } if !text.is_empty() || !attachments.is_empty())
    }

    pub(super) fn to_json(&self) -> Value {
        match self {
            Self::Other { idx, times } => json!({ "kind": 0, "idx": idx, "times": times }),
            Self::User {
                idx,
                times,
                text,
                attachments,
            } => json!({
                "kind": 14,
                "idx": idx,
                "times": times,
                "text": text,
                "attachments": attachments,
            }),
            Self::Assistant {
                idx,
                times,
                thinking,
                response,
                tools,
            } => json!({
                "kind": 15,
                "idx": idx,
                "times": times,
                "thinking": thinking,
                "response": response,
                "tools": tools,
            }),
            Self::ToolResult { result } => json!({
                "kind": 132,
                "idx": result.idx,
                "times": result.times,
                "tool": result,
            }),
            Self::Error {
                idx,
                times,
                message,
            } => json!({
                "kind": 17,
                "idx": idx,
                "times": times,
                "message": message,
            }),
        }
    }
}

pub(super) fn decode_row(idx: i64, step_type: i64, status: i64, payload: &[u8]) -> DecodedStep {
    let Ok(fields) = walk_fields(payload) else {
        return DecodedStep::Other {
            idx,
            times: StepTimes::default(),
        };
    };
    let times = decode_times(&fields);
    match step_type {
        14 => {
            let mut text = String::new();
            let mut attachments: Vec<Attachment> = Vec::new();
            if let Some(input_buf) = first_bytes(&fields, 19) {
                if let Ok(input_fields) = walk_fields(input_buf) {
                    text = first_text(&input_fields, 2);
                    let mut push_media = |uri_raw: String, display_name: String| {
                        let local = file_uri_to_local(&uri_raw);
                        if !local.is_empty() && !attachments.iter().any(|a| a.path == local) {
                            let name = if display_name.is_empty() {
                                path_basename(&local).to_owned()
                            } else {
                                display_name
                            };
                            attachments.push(Attachment { name, path: local });
                        }
                    };
                    for media_buf in all_bytes(&input_fields, 9) {
                        if let Some(mf) = try_walk(media_buf) {
                            let uri = first_text(&mf, 5);
                            if !uri.is_empty() {
                                let name = {
                                    let n9 = first_text(&mf, 9);
                                    if !n9.is_empty() {
                                        n9
                                    } else {
                                        first_text(&mf, 4)
                                    }
                                };
                                push_media(uri, name);
                            }
                        }
                    }
                    for image_buf in all_bytes(&input_fields, 5) {
                        if let Some(imf) = try_walk(image_buf) {
                            let uri = first_text(&imf, 4);
                            if !uri.is_empty() {
                                push_media(uri, first_text(&imf, 3));
                            }
                        }
                    }
                }
            }
            DecodedStep::User {
                idx,
                times,
                text,
                attachments,
            }
        }
        15 => {
            let Some(body) = first_bytes(&fields, 20) else {
                return DecodedStep::Other { idx, times };
            };
            let Ok(inner) = walk_fields(body) else {
                return DecodedStep::Other { idx, times };
            };
            let thinking = first_text(&inner, 3);
            let response = {
                let r1 = first_text(&inner, 1);
                if !r1.is_empty() {
                    r1
                } else {
                    first_text(&inner, 8)
                }
            };
            let mut tools = Vec::new();
            for tool_buf in all_bytes(&inner, 7) {
                if let Ok(sub) = walk_fields(tool_buf) {
                    let name = first_text(&sub, 2);
                    if !name.is_empty() {
                        tools.push(AssistantToolCall {
                            call_id: first_text(&sub, 1),
                            name,
                            params: first_text(&sub, 3),
                        });
                    }
                }
            }
            DecodedStep::Assistant {
                idx,
                times,
                thinking,
                response,
                tools,
            }
        }
        132 => DecodedStep::ToolResult {
            result: decode_tool_result(idx, status, &fields, times),
        },
        17 => {
            let message = all_bytes(&fields, 24)
                .find_map(|b| walk_fields(b).ok())
                .map(|details| {
                    let m1 = first_text(&details, 1);
                    if !m1.is_empty() {
                        m1
                    } else {
                        first_text(&details, 2)
                    }
                })
                .unwrap_or_default();
            DecodedStep::Error {
                idx,
                times,
                message,
            }
        }
        _ => DecodedStep::Other { idx, times },
    }
}
