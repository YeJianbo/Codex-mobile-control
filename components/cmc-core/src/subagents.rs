// Adapted from DevriesL/huddle 2.3.0 src/subagents.rs and src/adapters.rs.
// The gateway owns the native sessions and durable round records. A replay of
// its event references replaces polling a herdr pane and reading a transcript.
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

use super::peer_mail;
#[path = "subagent_lifecycle.rs"]
mod subagent_lifecycle;

pub const EXIT_DONE: i64 = 0;
pub const EXIT_INTERRUPTED: i64 = 3;
pub const EXIT_ERROR: i64 = 4;
pub const EXIT_BLOCKED: i64 = 5;
pub const EXIT_EXITED: i64 = 6;
pub const EXIT_TIMEOUT: i64 = 124;

pub fn exit_code_for_status(status: &str) -> i64 {
    match status {
        "done" => EXIT_DONE,
        "interrupted" => EXIT_INTERRUPTED,
        "error" => EXIT_ERROR,
        "blocked" => EXIT_BLOCKED,
        "exited" => EXIT_EXITED,
        "timeout" => EXIT_TIMEOUT,
        _ => 1,
    }
}

fn error_reply(message: &str, kind: &str, reason: &str) -> Value {
    json!({"error": message, "errorKind": kind, "errorReason": reason})
}

struct TurnRecord {
    status: String,
}

impl TurnRecord {
    pub fn is_terminal(&self) -> bool {
        matches!(
            self.status.as_str(),
            "done" | "interrupted" | "error" | "exited"
        )
    }

    fn from_gateway(state: &str) -> Self {
        let status = match state {
            "completed" => "done",
            "failed" => "error",
            "waiting_approval" => "blocked",
            other => other,
        };
        Self {
            status: status.into(),
        }
    }

    fn control(&self, req: &Value) -> Value {
        let status = self.status.as_str();
        let mut out =
            json!({"terminal": self.is_terminal(), "exitCode": exit_code_for_status(status)});
        match req["op"].as_str() {
            Some("send") if !self.is_terminal() => {
                return error_reply(
                    "子任务仍在运行或状态未确认，请先查看当前状态",
                    "state",
                    "send_not_terminal",
                )
            }
            Some("stop") if !matches!(status, "running" | "blocked") => {
                return error_reply("子任务未确认运行，无法停止", "state", "stop_not_running")
            }
            Some("steer") => {
                if status != "running" {
                    return error_reply(
                        "子任务不在可引导的运行回合中",
                        "state",
                        "steer_not_running",
                    );
                }
                let parent = req["parentId"].as_str().unwrap_or_default();
                let text = req["text"].as_str().unwrap_or_default();
                out["note"] = json!(format!(
                    "[huddle] note from {} (your parent agent) during this turn: {}",
                    parent, text
                ));
            }
            Some("peek") => {
                let lines = req["lines"].as_u64().unwrap_or(20).clamp(1, 100) as usize;
                out["screen"] = json!(excerpt(req["screen"].as_str().unwrap_or_default(), lines));
            }
            Some("send" | "stop") => {}
            _ => return error_reply("unknown subagent command", "invalid", "unknown_command"),
        }
        out
    }
}

pub fn excerpt(screen: &str, max_lines: usize) -> String {
    let cap = if max_lines == 0 { 14 } else { max_lines };
    let mut kept: Vec<&str> = Vec::new();
    for raw in screen.split('\n') {
        let trimmed = raw
            .strip_suffix('\r')
            .unwrap_or(raw)
            .trim_end_matches([' ', '\t']);
        if !is_chrome_line(trimmed) {
            kept.push(trimmed);
        }
    }
    let start = kept.len().saturating_sub(cap);
    kept[start..].join("\n")
}

fn is_chrome_line(s: &str) -> bool {
    s.chars().all(|c| {
        c.is_whitespace()
            || ('─'..='╿').contains(&c)
            || ('▀'..='▟').contains(&c)
            || matches!(
                c,
                '●' | '○' | '•' | '·' | '◆' | '◈' | '❙' | '❘' | '✨' | '✹'
            )
    })
}

// Only event metadata crosses the process boundary. Return indexes into the
// original transcript, including the last complete answer rather than deltas
// from an earlier assistant item. No tool bodies or reasoning are needed.
fn follow_turn(req: &Value) -> Value {
    let events = req["events"].as_array().unwrap();
    let starts = || events.iter().filter(|e| e["type"] == "turn.started");
    let start = starts()
        .find(|e| e["requestId"] == req["requestId"])
        .or_else(|| {
            starts().find(|e| {
                req["unattributed"] == true && e["requestId"].as_str().unwrap_or("").is_empty()
            })
        });
    let Some(start) = start else {
        return json!({"state":"unknown"});
    };
    let Some(id) = start["turnId"].as_str().filter(|s| !s.is_empty()) else {
        return json!({"state":"unknown"});
    };
    let latest = starts().next_back().unwrap()["turnId"] == id;
    let mut last = start;
    let mut last_error = None;
    let mut error = None;
    let mut orphan = None;
    let mut messages = Vec::new();
    for e in events {
        if e["type"] == "message.delta" && e["turnId"] == id {
            messages.push(e);
        }
        if e["idx"].as_u64() < start["idx"].as_u64() {
            continue;
        }
        match e["type"].as_str() {
            Some("error") => last_error = Some(&e["idx"]),
            Some("turn.started" | "turn.completed") if e["turnId"] == id => {
                last = e;
                error = last_error;
            }
            Some("turn.completed")
                if latest && e["turnId"].as_str().unwrap_or("").is_empty() && orphan.is_none() =>
            {
                orphan = Some((e, last_error));
            }
            _ => {}
        }
    }
    if last["type"] == "turn.started" {
        if let Some((terminal, err)) = orphan {
            last = terminal;
            error = err;
        }
    }
    let mut state = if last["type"] == "turn.started" {
        "running"
    } else {
        match last["status"]
            .as_str()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "interrupted" | "cancelled" | "canceled" => "interrupted",
            "error" | "failed" | "failure" => "failed",
            "ok" | "completed" | "complete" | "success" | "succeeded" => "completed",
            _ => "unknown",
        }
    };
    let mut out = json!({"turnId":id});
    if matches!(state, "failed" | "interrupted") {
        out["failure"] = last["idx"].clone();
        out["errorIndex"] = json!(error);
    }
    if req["latest"] == true && !latest {
        state = "unknown";
    }
    out["state"] = json!(state);
    out["open"] = json!(last["type"] == "turn.started");
    if let Some(msg) = messages.last() {
        let item = &msg["itemId"];
        let same = || {
            messages
                .iter()
                .filter(|e| item.as_str().unwrap_or("").is_empty() || e["itemId"] == *item)
        };
        let answer = if let Some(full) = same().rev().find(|m| m["complete"] == true) {
            vec![&full["idx"]]
        } else {
            same().map(|m| &m["idx"]).collect()
        };
        out["answer"] = json!(answer);
    }
    out
}

// Huddle spawn/send_sub, using the durable task and request IDs in place of
// pane names and transcript markers. Never create a new session for a retry
// whose saved identity points at an existing native conversation.
fn prepare_turn(req: &Value) -> Value {
    let task = &req["task"];
    let round = &req["round"];
    if round["taskId"] != task["id"]
        || round["requestId"] != req["requestId"]
        || round["id"] != req["roundId"]
        || !round["queueState"].is_null()
    {
        return error_reply(
            "子任务轮次已变化或尚未出队",
            "state",
            "prepare_round_changed",
        );
    }
    if task["childId"] != req["threadId"] {
        return error_reply("子任务会话身份不一致", "state", "prepare_identity_mismatch");
    }
    if let Some(session) = task["childId"].as_str() {
        return json!({"origin":"send","threadId":session});
    }
    json!({"origin":"spawn"})
}

// Errors from delegated decision modules lack structured codes; tag them
// by fixed operation bucket, never by inspecting the error text.
fn tag_error(response: Value, op: &str) -> Value {
    let mut response = response;
    if response.get("error").is_some() && response.get("errorReason").is_none() {
        let reason = match op {
            "peer_batch" => "peer_batch_invalid_request",
            "lifecycle" => "lifecycle_invalid_request",
            "identity" => "identity_invalid_request",
            _ => "invalid_request",
        };
        if let Some(object) = response.as_object_mut() {
            object.insert("errorKind".into(), json!("invalid"));
            object.insert("errorReason".into(), json!(reason));
        }
    }
    response
}

pub fn serve(input: &mut dyn BufRead, out: &mut dyn Write) -> io::Result<()> {
    for line in input.lines() {
        let req: Value = serde_json::from_str(&line?)?;
        let op = req["op"].as_str().unwrap_or_default();
        let response = match req["op"].as_str() {
            Some("observe") if req["events"].is_array() => follow_turn(&req),
            Some("prepare") => prepare_turn(&req),
            Some("peer_batch") => peer_mail::plan(&req),
            Some("lifecycle") => subagent_lifecycle::decide(&req),
            Some("identity") => subagent_lifecycle::identity(&req),
            _ => TurnRecord::from_gateway(req["state"].as_str().unwrap_or_default()).control(&req),
        };
        let response = tag_error(response, op);
        serde_json::to_writer(&mut *out, &response)?;
        writeln!(out)?;
        out.flush()?;
    }
    Ok(())
}
