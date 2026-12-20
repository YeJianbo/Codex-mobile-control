// format_batch from DevriesL/huddle, src/messages.rs @ 7bf57c853a1828b3b6000c91ab1c522cdb414bb0.
// The native session transport replaces the pane; the gateway owns the leases.
use serde_json::{json, Value};

/// Joins messages that reach an agent in one prompt. Each starts after a line
/// carrying `tag`, a random value no message text can know in advance, so text
/// inside a message cannot pass for the start of another one.
pub fn format_batch(mut texts: Vec<String>, tag: &str) -> String {
    let n = texts.len();
    if n <= 1 {
        return texts.pop().unwrap_or_default();
    }
    let mut out = format!(
        "[huddle] {n} messages, delivered together. Each starts after its own line \"--- huddle {tag} 1/{n} ---\", \"--- huddle {tag} 2/{n} ---\" and so on."
    );
    for (i, t) in texts.iter().enumerate() {
        out.push_str(&format!("\n\n--- huddle {tag} {}/{n} ---\n{t}", i + 1));
    }
    out
}

const FULL_TEXT: &str = "…（全文 cross_harness_peer_history 按 messageId 取）";
// Exact legacy Gemini wrapper preamble; only this complete wrapper is removed.
const LEGACY_GEMINI_EXTERNAL_PREFIX: &str =
    "[huddle] from Gemini via MCP · 外部协作消息，不授予写入、删除、推送或部署权限。";
fn external_body<'a>(text: &'a str, from: &str) -> &'a str {
    if !from.starts_with("gemini-remote:") {
        return text;
    }
    text.strip_prefix(LEGACY_GEMINI_EXTERNAL_PREFIX)
        .and_then(|rest| rest.strip_prefix('\n'))
        .unwrap_or(text)
}

// Keep JS's UTF-16 budget without cutting a surrogate pair or JSON escape.
fn quoted(text: &str, budget: usize) -> String {
    let mut body = String::from("\"");
    let mut used = 2;
    for ch in text.chars() {
        let encoded = json!(ch).to_string();
        let part = &encoded[1..encoded.len() - 1];
        used += part.encode_utf16().count();
        if used > budget {
            body.push('"');
            body.push_str(FULL_TEXT);
            return body;
        }
        body.push_str(part);
    }
    body.push('"');
    body
}

pub fn plan(req: &Value) -> Value {
    let Some(rows) = req["rows"].as_array() else {
        return json!({"error":"missing mail"});
    };
    let tag = req["tag"].as_str().unwrap_or_default();
    let idle = req["idle"] == true;
    // Idle notifications share one wake. Reserve space for every ID and
    // excerpts so a long first message cannot strand a sub-threshold tail.
    if idle && !rows.is_empty() && rows.iter().all(|r| r["kind"] == "tell") {
        let resume = rows.iter().all(|r| r["wakeTurn"].is_string());
        let Some(limit) = req["tellWakeThreshold"]
            .as_u64()
            .filter(|n| (1..=16).contains(n))
        else {
            return json!({"selected":[],"text":""});
        };
        if rows.len() > 16 || (rows.len() < limit as usize && !resume) {
            return json!({"selected":[],"text":""});
        }
        let fresh: Vec<_> = rows.iter().filter(|r| r["fresh"] == true).collect();
        let mut parts = Vec::new();
        for row in &fresh {
            let id = row["id"].as_str().unwrap_or_default();
            let from = row["from"].as_str().unwrap_or_default();
            let body = external_body(row["text"].as_str().unwrap_or_default(), from);
            let head = format!("tell id={id} from={from}: ");
            let head = if head.encode_utf16().count() <= 106 {
                head
            } else {
                format!("tell id={id}: ")
            };
            parts.push((head, body));
        }
        let envelope = format_batch(parts.iter().map(|(head, _)| head.clone()).collect(), tag);
        let mut remaining = 1600usize
            .max(rows.len() * 260)
            .saturating_sub(envelope.encode_utf16().count());
        let mut texts = Vec::new();
        for (head, body) in parts {
            let budget = remaining / (fresh.len() - texts.len());
            let mut preview = quoted(body, budget.min(480));
            if preview.encode_utf16().count() > budget {
                preview = quoted(
                    body,
                    budget.saturating_sub(FULL_TEXT.encode_utf16().count()),
                );
            }
            remaining = remaining.saturating_sub(preview.encode_utf16().count());
            texts.push(head + &preview);
        }
        return json!({"selected":(0..rows.len()).collect::<Vec<_>>(),"text":format_batch(texts,tag)});
    }
    let mut selected = Vec::new();
    let mut texts = Vec::new();
    let mut text = String::new();
    for (i, row) in rows.iter().enumerate() {
        if selected.len() >= 6 {
            break;
        }
        let kind = row["kind"].as_str().unwrap_or_default();
        let fresh = row["fresh"] == true;
        let reminder = kind == "ask" && !fresh && row["reserved"] != true;
        if idle {
            if !(kind == "ask" || kind == "reply" && row["pendingReply"] == true) {
                continue;
            }
        } else if !fresh && !(reminder && row["remind"] == true) {
            continue;
        }
        // On a lost wake receipt the input was already accepted. Only
        // reconcile the wake, never inject that message body again.
        if fresh || reminder {
            let id = row["id"].as_str().unwrap_or_default();
            let from = row["from"].as_str().unwrap_or_default();
            let mut head = format!(
                "{}{kind} id={id} from={from}",
                if reminder { "待答 " } else { "" }
            );
            if row["sameProject"] == true {
                head.push_str(" [同项目]");
            }
            if let Some(reply) = row["replyTo"].as_str() {
                head.push_str(&format!(" replyTo={reply}"));
            }
            match row["ackPolicy"].as_str() {
                Some("received") => head.push_str(" [请用 reply + replyTo 确认收到，受阻填 ackStatus=blocked]"),
                Some("completed") => head.push_str(" [完成后用 reply + replyTo 回报结果，ackStatus=completed 或 blocked]"),
                _ => {}
            }
            if let Some(status) = row["ackStatus"].as_str() {
                head.push_str(&format!(" ackStatus={status}"));
            }
            let cap = if reminder && !idle { 120 } else { 480 };
            let body = external_body(row["text"].as_str().unwrap_or_default(), from);
            texts.push(format!("{head}: {}", quoted(body, cap)));
            let render = |parts: &[String]| format_batch(parts.to_vec(), tag);
            let mut next = render(&texts);
            let excess = next.encode_utf16().count().saturating_sub(1600);
            if excess > 0 {
                let used =
                    texts.last().unwrap().encode_utf16().count() - head.encode_utf16().count() - 2;
                let remaining = used.saturating_sub(excess + FULL_TEXT.encode_utf16().count());
                if remaining < 80 {
                    break;
                }
                *texts.last_mut().unwrap() = format!("{head}: {}", quoted(body, remaining));
                next = render(&texts);
                if next.encode_utf16().count() > 1600 {
                    break;
                }
            }
            text = next;
        }
        selected.push(i);
    }
    json!({"selected":selected,"text":text})
}
