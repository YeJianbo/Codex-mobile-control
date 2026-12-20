use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

// Transcript reconciliation for uncertain Huddle submissions. Only the last
// 512 KiB is scanned, exactly like the previous JS implementation: a lost
// native receipt is resolved from disk, never by replaying the turn.
const TAIL_BYTES: u64 = 512 * 1024;
// JS `line.length` counts UTF-16 code units, so the cap is measured the same.
const MAX_LINE_UTF16: usize = 16000;

fn tail_text(path: &str) -> Result<String, String> {
    let mut file = File::open(path).map_err(|_| "huddle delivery history unavailable".to_string())?;
    let size = file.metadata().map_err(|_| "huddle delivery history unavailable".to_string())?.len();
    file.seek(SeekFrom::Start(size.saturating_sub(TAIL_BYTES)))
        .map_err(|_| "huddle delivery history unavailable".to_string())?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|_| "huddle delivery history unavailable".to_string())?;
    // A tail boundary can split a character; JS Buffer.toString does the
    // same lossy replacement, and the partial first line simply never parses.
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn string_list(input: &Value, key: &str) -> Result<Vec<String>, String> {
    input[key]
        .as_array()
        .ok_or_else(|| "huddle delivery input invalid".to_string())?
        .iter()
        .map(|value| value.as_str().map(str::to_string))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| "huddle delivery input invalid".to_string())
}

/// Codex sessions: our exact `/root/huddle` agent_message envelope in the
/// thread transcript. Ordinary mentions and tool logs never match.
fn codex_recorded(input: &Value) -> Result<Value, String> {
    let invalid = || "huddle delivery history unavailable".to_string();
    let path = input["path"].as_str().ok_or_else(invalid)?;
    let id = input["threadId"].as_str().filter(|id| !id.is_empty()).ok_or_else(invalid)?;
    let file_name = Path::new(path).file_name().and_then(|name| name.to_str()).unwrap_or("");
    if !Path::new(path).is_absolute() || !file_name.contains(id) || !path.ends_with(".jsonl") {
        return Err(invalid());
    }
    let ids = string_list(input, "ids")?;
    let text = tail_text(path)?;
    let mut found: Vec<String> = Vec::new();
    for line in text.split('\n') {
        if !line.contains("/root/huddle") || line.encode_utf16().count() > MAX_LINE_UTF16 {
            continue;
        }
        let Ok(item) = serde_json::from_str::<Value>(line) else { continue };
        let mail = &item["payload"];
        if item["type"] != "response_item" || mail["type"] != "agent_message" || mail["author"] != "/root/huddle" {
            continue;
        }
        let Some(injected) = mail["content"][0]["text"].as_str() else { continue };
        // peer_mail::quoted escapes newlines. Only the single header or a
        // header after a batch separator can identify a delivered message.
        let mut header = true;
        for part in injected.lines() {
            if header {
                let line = part.strip_prefix("待答 ").unwrap_or(part);
                if let Some((kind, rest)) = line.split_once(" id=") {
                    if let Some((key, tail)) = rest.split_once(' ') {
                        let mid = match kind {
                            "ask" | "reply" | "tell" if tail.starts_with("from=") => Some(key),
                            "tell" => key.strip_suffix(':'),
                            _ => None,
                        };
                        if let Some(id) = mid.and_then(|mid| ids.iter().find(|id| id.as_str() == mid)) {
                            if !found.contains(id) {
                                found.push(id.clone());
                            }
                        }
                    }
                }
            }
            header = part.starts_with("--- huddle ") && part.ends_with(" ---");
        }
    }
    Ok(json!({"recorded": found}))
}

/// Pi sessions: exact `cmc-huddle` custom-message receipts for claims whose
/// native dispatch was interrupted. Text merely mentioning a claim is ignored.
fn pi_receipts(input: &Value) -> Result<Value, String> {
    let path = input["path"].as_str().ok_or_else(|| "huddle delivery input invalid".to_string())?;
    let turns = string_list(input, "turns")?;
    let text = tail_text(path)?;
    let mut found: Vec<String> = Vec::new();
    for line in text.split('\n') {
        if !line.contains("cmc-huddle") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
        if entry["type"] != "custom_message" || entry["customType"] != "cmc-huddle" {
            continue;
        }
        let turn = match &entry["details"]["claim"] {
            Value::String(claim) => format!("pi:{claim}"),
            Value::Number(claim) => format!("pi:{claim}"),
            _ => continue,
        };
        if turns.contains(&turn) && !found.contains(&turn) {
            found.push(turn);
        }
    }
    Ok(json!({"recorded": found}))
}

/// Pure idle-turn gate. The host still owns every request, timer and busy
/// check; this only judges one already-fetched snapshot. A mailbox turn does
/// not resume a paused goal, and an interrupted turn is never restarted.
fn idle_turn(input: &Value) -> Result<Value, String> {
    let none = json!({"turnId": null});
    let goal = &input["goal"];
    if !goal.is_null() && !matches!(goal["status"].as_str(), Some("complete" | "paused")) {
        return Ok(none);
    }
    if input["threadStatus"].as_str() != Some("idle") {
        return Ok(none);
    }
    let last = &input["lastTurn"];
    if last["status"].as_str() != Some("completed") {
        return Ok(none);
    }
    match last["id"].as_str() {
        Some(id) => Ok(json!({"turnId": id})),
        None => Ok(none),
    }
}

/// Turn dedup for an idle wake: the claimed batch was already injected
/// into a completed turn when every reserved wake turn differs from the
/// current last turn and no fresh (never-injected) rows remain. The host
/// only forwards the id counts and turn list; the all-different judgment
/// over the strings lives here.
fn wake_dedup(input: &Value) -> Result<Value, String> {
    let turn = input["turnId"].as_str().unwrap_or("");
    let fresh_count = input["freshCount"].as_i64().unwrap_or(-1);
    let ids_count = input["idsCount"].as_i64().ok_or("bad idsCount")?;
    let turns = string_list(input, "turns")?;
    let woken = !turn.is_empty()
        && fresh_count == 0
        && turns.len() as i64 == ids_count
        && turns.iter().all(|previous| previous != turn);
    Ok(json!({"woken": woken}))
}

pub fn run(input: &Value) -> Result<Value, String> {
    match input["action"].as_str() {
        Some("codex_recorded") => codex_recorded(input),
        Some("pi_receipts") => pi_receipts(input),
        Some("idle_turn") => idle_turn(input),
        Some("wake_dedup") => wake_dedup(input),
        _ => Err("unknown huddle delivery action".to_string()),
    }
}
