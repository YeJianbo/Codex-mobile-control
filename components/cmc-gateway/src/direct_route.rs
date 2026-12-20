use super::{Body, Config};
use crate::upload_read;
use hyper::{
    body::{Body as _, Incoming},
    header, Method, Request, Response, StatusCode,
};
use std::sync::atomic::{AtomicU64, Ordering};

pub(crate) const DIRECT_REQUEST_HEADER: &str = "x-cmc-core-direct";
const DIRECT_PERMIT_HEADER: &str = "x-cmc-core-direct-permit";
pub(crate) const PINNED_SECTION_ID: &str = "01984de2-8f74-7c91-a3b2-5c5e937cf318";
static DIRECT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy)]
pub(crate) enum DirectReadKind {
    SidebarPins,
    ThreadSections,
}

pub(crate) enum DirectTarget {
    Desktop(DirectReadKind),
    Terminal(serde_json::Value),
    WorkspaceFile { raw: bool },
    PreviewFile,
    ProjectRoots { all: bool },
    WorkspaceDirectory,
    WorkspaceDiff,
    ArchivedThreads(Option<String>),
    AutoContinue(String),
    CodexGoal(String),
    WorkflowMessages(String),
    GrantMessages { id: String, limit: i64 },
    WorkflowDagRuns,
    WorkflowDagDetail(String),
    LocalTasks,
    LocalTask(String),
    UploadImage(String),
    UploadFile(String),
}

pub(crate) struct DirectRead {
    pub(crate) target: DirectTarget,
    pub(crate) nonce: String,
    pub(crate) head: bool,
    pub(crate) range: Option<Vec<u8>>,
}

pub(crate) struct DirectReplay {
    pub(crate) method: Method,
    pub(crate) uri: hyper::Uri,
    pub(crate) version: hyper::Version,
    pub(crate) headers: hyper::HeaderMap,
}

pub(crate) fn direct_may_replay(target: &DirectTarget) -> bool {
    matches!(
        target,
        DirectTarget::WorkflowDagRuns
            | DirectTarget::Terminal(_)
            | DirectTarget::CodexGoal(_)
            | DirectTarget::WorkspaceFile { .. }
            | DirectTarget::PreviewFile
            | DirectTarget::ProjectRoots { .. }
            | DirectTarget::WorkspaceDirectory
            | DirectTarget::WorkspaceDiff
            | DirectTarget::WorkflowDagDetail(_)
            | DirectTarget::LocalTasks
            | DirectTarget::LocalTask(_)
    )
}

fn direct_range(headers: &hyper::HeaderMap) -> Option<Vec<u8>> {
    let mut values = headers.get_all(header::RANGE).iter();
    let first = values.next()?;
    let mut range = first.as_bytes().to_vec();
    for value in values {
        range.extend_from_slice(b", ");
        range.extend_from_slice(value.as_bytes());
    }
    Some(range)
}

fn direct_segment_param<'a>(path: &'a str, prefix: &str, suffix: &str) -> Option<&'a str> {
    let segment = path.strip_prefix(prefix)?.strip_suffix(suffix)?;
    if segment.is_empty() || segment.contains('/') {
        return None;
    }
    Some(segment)
}

fn direct_decode_segment(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }
                let high = (bytes[index + 1] as char).to_digit(16)? as u8;
                let low = (bytes[index + 2] as char).to_digit(16)? as u8;
                out.push((high << 4) | low);
                index += 3;
            }
            b'+' => {
                out.push(b'+');
                index += 1;
            }
            byte if byte < 0x80 => {
                out.push(byte);
                index += 1;
            }
            _ => return None,
        }
    }
    String::from_utf8(out).ok()
}

fn direct_workflow_dag_run_id(query: Option<&str>) -> Option<String> {
    let query = query?;
    if query.is_empty() || query.contains('&') {
        return None;
    }
    let (key, raw) = query.split_once('=')?;
    if key != "runId" {
        return None;
    }
    let value = decode_query_component(raw)?;
    let units = value.encode_utf16().count();
    (1..=256).contains(&units).then_some(value)
}

fn direct_grant_limit(query: Option<&str>) -> Option<i64> {
    let Some(query) = query else {
        return Some(24);
    };
    if query.is_empty() {
        return Some(24);
    }
    let mut parts = query.split('&');
    let part = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let (key, raw) = part.split_once('=')?;
    if key != "limit" {
        return None;
    }
    let value = decode_query_component(raw)?;
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let limit: i64 = value.parse().ok()?;
    (1..=100).contains(&limit).then_some(limit)
}

// Only the canonical query spelling takes the short path. The route still
// validates the request and flushes the event queue before issuing a permit.
fn direct_terminal(cfg: &Config, path: &str, query: Option<&str>) -> Option<DirectTarget> {
    let file = cfg.state_store_file.as_deref().filter(|s| !s.is_empty())?;
    let mut input = match path {
        "/api/terminal/history" => serde_json::json!({"kind":"events"}),
        "/api/terminal/commands" => serde_json::json!({"kind":"commands"}),
        _ => {
            let id = direct_segment_param(path, "/api/terminal/commands/", "/output")?;
            serde_json::json!({"kind":"output","commandId":direct_decode_segment(id)?})
        }
    };
    input["file"] = file.into();
    for pair in query
        .into_iter()
        .filter(|q| !q.is_empty())
        .flat_map(|q| q.split('&'))
    {
        let (name, raw) = pair.split_once('=')?;
        if input.get(name).is_some() {
            return None;
        }
        let value = match name {
            "limit" | "offset" | "previewChars" if raw.bytes().all(|b| b.is_ascii_digit()) => {
                serde_json::Value::from(raw.parse::<u32>().ok()?)
            }
            "includeOutput" => raw.parse::<bool>().ok()?.into(),
            "stream" if matches!(raw, "combined" | "stderr" | "stdout") => raw.into(),
            _ => return None,
        };
        input[name] = value;
    }
    Some(DirectTarget::Terminal(input))
}

pub(crate) fn direct_candidate(cfg: &Config, req: &Request<Incoming>) -> Option<DirectRead> {
    let method = req.method();
    if method != Method::GET && method != Method::HEAD {
        return None;
    }
    let target = match req.uri().path() {
        "/api/projects" => DirectTarget::ProjectRoots { all: false },
        "/api/config/project-roots" => DirectTarget::ProjectRoots { all: true },
        path if path.strip_prefix("/preview/file/")
            .and_then(|tail| tail.split_once('/'))
            .is_some_and(|(id, name)| !id.is_empty() && !name.is_empty()) =>
        {
            DirectTarget::PreviewFile
        }
        path if direct_segment_param(path, "/api/projects/", "/diff").is_some()
            || direct_segment_param(path, "/api/projects/", "/diff/files").is_some()
            || direct_segment_param(path, "/api/projects/", "/diff/file").is_some()
            || direct_segment_param(path, "/api/projects/", "/diff/file/hunks").is_some() =>
        {
            DirectTarget::WorkspaceDiff
        }
        path if direct_segment_param(path, "/api/projects/", "/files").is_some() => {
            DirectTarget::WorkspaceDirectory
        }
        path if direct_segment_param(path, "/api/projects/", "/file").is_some() => {
            DirectTarget::WorkspaceFile { raw: false }
        }
        path if direct_segment_param(path, "/raw/projects/", "/file").is_some() => {
            DirectTarget::WorkspaceFile { raw: true }
        }
        path if direct_segment_param(path, "/api/threads/", "/history-image").is_some()
            || path.strip_prefix("/api/threads/")
                .and_then(|tail| tail.split_once("/output-file/"))
                .is_some_and(|(thread, name)| {
                    !thread.is_empty() && !thread.contains('/') && !name.is_empty() && !name.contains('/')
                }) =>
        {
            DirectTarget::WorkspaceFile { raw: true }
        }
        path if path.starts_with("/api/terminal/") => {
            direct_terminal(cfg, path, req.uri().query())?
        }
        "/api/sidebar/pins" => {
            let file = cfg.desktop_index_file.as_deref()?;
            if file.is_empty() {
                return None;
            }
            DirectTarget::Desktop(DirectReadKind::SidebarPins)
        }
        "/api/thread-sections" => {
            let file = cfg.desktop_index_file.as_deref()?;
            if file.is_empty() {
                return None;
            }
            DirectTarget::Desktop(DirectReadKind::ThreadSections)
        }
        "/api/threads/archived" => {
            let desktop = cfg.desktop_index_file.as_deref()?;
            if desktop.is_empty() {
                return None;
            }
            let state = cfg.state_store_file.as_deref()?;
            if state.is_empty() {
                return None;
            }
            DirectTarget::ArchivedThreads(direct_archived_agent(req.uri().query())?)
        }
        "/api/console-management/workflow-studio/dag/runs" => {
            let file = cfg.workflow_dag_file.as_deref()?;
            if file.is_empty() {
                return None;
            }
            DirectTarget::WorkflowDagRuns
        }
        "/api/console-management/workflow-studio/dag/detail" => {
            let file = cfg.workflow_dag_file.as_deref()?;
            if file.is_empty() {
                return None;
            }
            DirectTarget::WorkflowDagDetail(direct_workflow_dag_run_id(req.uri().query())?)
        }
        "/api/local-tasks" => {
            let file = cfg.command_receipts_file.as_deref()?;
            if file.is_empty() {
                return None;
            }
            DirectTarget::LocalTasks
        }
        path => {
            if let Some(raw) = direct_segment_param(path, "/api/threads/", "/auto-continue") {
                let state = cfg.state_store_file.as_deref()?;
                if state.is_empty() {
                    return None;
                }
                DirectTarget::AutoContinue(direct_decode_segment(raw)?)
            } else if let Some(raw) = direct_segment_param(path, "/api/threads/", "/goal") {
                cfg.codex_goal_file.as_deref().filter(|f| !f.is_empty())?;
                DirectTarget::CodexGoal(direct_decode_segment(raw)?)
            } else if let Some(raw) =
                direct_segment_param(path, "/api/workflow-runs/", "/peer-messages")
            {
                let file = cfg.cross_harness_file.as_deref()?;
                if file.is_empty() {
                    return None;
                }
                DirectTarget::WorkflowMessages(direct_decode_segment(raw)?)
            } else if let Some(raw) =
                direct_segment_param(path, "/api/cross-harness/peer-grants/", "/messages")
            {
                let file = cfg.cross_harness_file.as_deref()?;
                if file.is_empty() {
                    return None;
                }
                let id = direct_decode_segment(raw)?;
                let limit = direct_grant_limit(req.uri().query())?;
                DirectTarget::GrantMessages { id, limit }
            } else if let Some(raw) = direct_segment_param(path, "/api/local-tasks/", "") {
                let file = cfg.command_receipts_file.as_deref()?;
                if file.is_empty() {
                    return None;
                }
                DirectTarget::LocalTask(direct_decode_segment(raw)?)
            } else if let Some(raw) =
                direct_segment_param(path, "/api/assistant-tasks/", "")
            {
                let file = cfg.command_receipts_file.as_deref()?;
                if file.is_empty() {
                    return None;
                }
                DirectTarget::LocalTask(direct_decode_segment(raw)?)
            } else if let Some(id) = path.strip_prefix("/api/uploads/images/") {
                if !upload_read::valid_image_id(id) {
                    return None;
                }
                DirectTarget::UploadImage(id.to_string())
            } else if let Some(id) = path.strip_prefix("/api/uploads/files/") {
                if !upload_read::valid_file_id(id) {
                    return None;
                }
                DirectTarget::UploadFile(id.to_string())
            } else {
                return None;
            }
        }
    };
    let headers = req.headers();
    if headers.contains_key(header::UPGRADE)
        || headers.contains_key(header::TRANSFER_ENCODING)
        || headers.contains_key("expect")
        || !req.body().is_end_stream()
    {
        return None;
    }
    let mut lengths = headers.get_all(header::CONTENT_LENGTH).iter();
    if let Some(length) = lengths.next() {
        if length.as_bytes() != b"0" || lengths.next().is_some() {
            return None;
        }
    }
    let range = direct_range(headers);
    let sequence = DIRECT_SEQUENCE.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
    Some(DirectRead {
        target,
        nonce: format!("{sequence:016x}"),
        head: method == Method::HEAD,
        range,
    })
}

pub(crate) fn direct_permit(res: &Response<Body>, nonce: &str) -> bool {
    if res.status() != StatusCode::NO_CONTENT {
        return false;
    }
    let mut values = res.headers().get_all(DIRECT_PERMIT_HEADER).iter();
    let Some(value) = values.next() else {
        return false;
    };
    values.next().is_none() && value.as_bytes() == nonce.as_bytes()
}

fn decode_query_component(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }
                let high = (bytes[index + 1] as char).to_digit(16)? as u8;
                let low = (bytes[index + 2] as char).to_digit(16)? as u8;
                out.push((high << 4) | low);
                index += 3;
            }
            byte if byte < 0x80 => {
                out.push(byte);
                index += 1;
            }
            _ => return None,
        }
    }
    String::from_utf8(out).ok()
}

// Return None when the query cannot be matched to Fastify's parser exactly;
// the request is then forwarded to the existing JS handler instead.
fn direct_archived_agent(query: Option<&str>) -> Option<Option<String>> {
    let Some(query) = query else {
        return Some(None);
    };
    if query.is_empty() {
        return Some(None);
    }
    let mut agent: Option<String> = None;
    for part in query.split('&') {
        if part.is_empty() {
            continue;
        }
        let (raw_key, raw_value) = part.split_once('=').unwrap_or((part, ""));
        let key = decode_query_component(raw_key)?;
        if key != "agent" {
            continue;
        }
        if agent.is_some() {
            return None;
        }
        agent = Some(decode_query_component(raw_value)?);
    }
    Some(agent)
}
