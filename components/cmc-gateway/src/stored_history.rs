//! Stored transcript windows for `agent_history` and `codex_live_events`.
//!
//! The module owns the reader-side state the TypeScript service used to keep
//! per worker: the LRU of folded pages, first-sequence invalidation hints and
//! prompt-boundary hints. Rows are streamed from SQLite, folded in Rust, and
//! only the resulting page crosses the IPC boundary. `agent_turns` remains the
//! cold locator for large `agent_history` tail pages.
//!
//! Input:
//! `{file, threadId, table, sideChat?, deferOutput?, window?: {turns}|{count}, token?}`
//! Output: `{rows: GatewayEvent[], token, prefix?}` or `{unchanged: true, token}`
//! when the caller's token matches the live connection generation, request
//! shape, and this thread's first/last seq plus last-row content identity.
//! When `prefix` is present, `rows` is only the changed tail and replaces the
//! rows after that many leading events from the caller's previous page; page
//! shifts, replacements, pruning and cold reads omit it and return the full
//! page. Unrelated threads can write without invalidating the page, tokens
//! never embed row bodies, and the read-only connection reuses `data_version`
//! to skip stamp scans until another connection commits.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[path = "stored_history/state.rs"]
mod state;
#[path = "stored_history/fold.rs"]
mod fold;
#[path = "stored_history/window.rs"]
mod window;
#[path = "stored_history/lookup.rs"]
mod lookup;

use self::{fold::*, lookup::*, state::*, window::*};

const MAX_BYTES: i64 = 24 * 1024 * 1024;
const MAX_SINGLE_BYTES: i64 = 32 * 1024 * 1024;
const MAX_THREADS: usize = 48;
const MAX_PREFIXES: usize = 128;
const MAX_BOUNDARIES: usize = 256;
const MAX_STAMPS: usize = 256;
const TURN_BOUNDARY_TTL_MS: u64 = 30_000;

const STREAM_DELTAS: [&str; 2] = ["message.delta", "reasoning.summary"];

fn err(message: impl Into<String>) -> String {
    format!("stored_history: {}", message.into())
}

fn sql_error(error: rusqlite::Error) -> String {
    err(error.to_string())
}

fn text_field<'a>(input: &'a Value, field: &str) -> Result<&'a str, String> {
    input
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| err(format!("input.{field} must be a non-empty string")))
}

fn page_token(
    generation: &str,
    table: Table,
    thread_id: &str,
    side_chat: bool,
    defer_output: bool,
    window: &WindowSpec,
    stamp: ThreadStamp,
) -> String {
    let signature = json!([
        table.name(),
        thread_id,
        side_chat,
        defer_output,
        window.present,
        window.turns,
        window.count,
        stamp.first,
        stamp.last,
        stamp.len,
        format!("{:016x}", stamp.hash)
    ]);
    format!("{generation}:{signature}")
}

pub fn read(input: &Value) -> Result<Value, String> {
    if input.get("release") == Some(&Value::Bool(true)) {
        // Lock in the same order as the normal reader.
        let mut db = DB
            .get_or_init(|| Mutex::new(None))
            .lock()
            .map_err(|_| err("database lock poisoned"))?;
        let mut state = STATE
            .get_or_init(|| Mutex::new(StoredState::new()))
            .lock()
            .map_err(|_| err("state lock poisoned"))?;
        *state = StoredState::new();
        *db = None;
        return Ok(json!({"released": true}));
    }
    let file = text_field(input, "file")?;
    let thread_id = text_field(input, "threadId")?;
    let side_chat = input
        .get("sideChat")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let defer_output = input
        .get("deferOutput")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let table = match input.get("table").and_then(Value::as_str) {
        Some("agent_history") => Table::AgentHistory,
        Some("codex_live_events") => Table::CodexLive,
        _ => {
            return Err(err(
                "input.table must be agent_history or codex_live_events",
            ))
        }
    };
    let window = parse_window(input)?;
    let lookup = parse_lookup(input)?;
    if lookup.is_some() && (defer_output || window.present) {
        return Ok(json!({"rows": [], "fallback": true}));
    }

    let mut db_guard = DB
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|_| err("database lock poisoned"))?;
    if db_guard.as_ref().is_none_or(|entry| entry.file != file) {
        let conn = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(sql_error)?;
        conn.busy_timeout(Duration::from_millis(1000))
            .map_err(sql_error)?;
        *db_guard = Some(DbConnection {
            file: file.to_owned(),
            generation: next_generation(),
            conn,
            stamps: HashMap::new(),
        });
    }
    let db = db_guard.as_mut().unwrap();
    let conn = &db.conn;
    let key = format!("{}:{}", table.name(), thread_id);
    let data_version: i64 = conn
        .query_row("PRAGMA data_version", [], |row| row.get(0))
        .map_err(sql_error)?;
    let cached = db.stamps.get(&key).copied();
    let stamp = if let Some(entry) = cached.filter(|entry| entry.version == data_version) {
        entry.stamp
    } else {
        let fresh = thread_stamp(conn, table, thread_id)?;
        if db.stamps.len() >= MAX_STAMPS && !db.stamps.contains_key(&key) {
            if let Some(old_key) = db.stamps.keys().next().cloned() {
                db.stamps.remove(&old_key);
            }
        }
        db.stamps.insert(
            key.clone(),
            StampEntry {
                version: data_version,
                stamp: fresh,
            },
        );
        fresh
    };
    let generation = db.generation.as_str();
    let token = page_token(
        generation,
        table,
        thread_id,
        side_chat,
        defer_output,
        &window,
        stamp,
    );
    let input_token = input.get("token").and_then(Value::as_str);
    if lookup.is_none() && input_token == Some(token.as_str()) {
        return Ok(json!({"unchanged": true, "token": token}));
    }

    let mut guard = STATE
        .get_or_init(|| Mutex::new(StoredState::new()))
        .lock()
        .map_err(|_| err("state lock poisoned"))?;
    let state = &mut *guard;
    state.ensure_file(file);

    let previous_prefix = state.prefix_get(&key);
    let cached_stamp = state
        .histories
        .iter()
        .find(|entry| entry.key == key)
        .map(|entry| entry.stamp);
    let mut invalidate = previous_prefix.is_some_and(|first| first != stamp.first);
    if let Some(cached) = cached_stamp {
        if cached.first != stamp.first {
            invalidate = true;
        } else if cached != stamp && stamp.last <= cached.last {
            invalidate = true;
        }
    }
    let append = cached_stamp.is_some_and(|cached| !invalidate && stamp.last > cached.last);
    if invalidate {
        state.invalidate(&key);
        state.clear_boundaries(table, thread_id);
    } else if append {
        state.mark_dirty(&key);
    }

    let previous = input_token.and_then(|token| {
        let delivery = state.delivery.as_ref()?;
        if delivery.key != key || delivery.token != token {
            return None;
        }
        if page_token(
            generation,
            table,
            thread_id,
            side_chat,
            defer_output,
            &window,
            delivery.stamp,
        ) != token
        {
            return None;
        }
        if delivery.slice_start + delivery.len != delivery.backend_len {
            return None;
        }
        let cached_ok = state.histories.iter().any(|entry| {
            entry.key == key
                && entry.stamp == delivery.stamp
                && entry.events.len() == delivery.backend_len
        });
        if !cached_ok {
            return None;
        }
        Some(delivery.clone())
    });

    let read = match table {
        Table::AgentHistory => {
            if window.present && window.count.is_some() {
                let count = window.count.unwrap();
                let events =
                    read_count_tail(state, conn, file, thread_id, count, defer_output, stamp)?;
                let sliced = slice_agent_count_page(events, count);
                WindowRead {
                    events: sliced,
                    slice_start: 0,
                    change: None,
                    cache_backed: false,
                }
            } else {
                let turns = if window.present { window.turns } else { None };
                read_agent_window(state, conn, file, thread_id, defer_output, turns, stamp)?.1
            }
        }
        Table::CodexLive => {
            let mode = if !window.present {
                WindowMode::Full
            } else if let Some(turns) = window.turns {
                WindowMode::Turns(turns)
            } else if let Some(count) = window.count {
                WindowMode::Count(count)
            } else {
                return Err(err("input.window must include turns or count"));
            };
            let after = codex_live_after(state, conn, thread_id, mode)?;
            let read = history_read(
                state,
                conn,
                Table::CodexLive,
                thread_id,
                after,
                None,
                defer_output,
                stamp,
            )?;
            WindowRead {
                events: read.events,
                slice_start: 0,
                change: read.change,
                cache_backed: read.cache_backed,
            }
        }
    };

    if let Some(lookup) = lookup {
        state.prefix_set(&key, stamp.first);
        // One snapshot serves every outcome. A proven projection returns
        // only the target event. Any ambiguity returns this same folded
        // window marked as fallback for the caller's merge -- or, when the
        // caller's token still matches, an `unchanged` marker so the worker
        // reuses its cached window instead of receiving it again. The
        // caller never re-reads.
        let rows = match resolve_output_lookup(&read.events, &lookup) {
            LookupOutcome::Found(event) => vec![event],
            LookupOutcome::Missing => Vec::new(),
            LookupOutcome::Fallback => {
                if input_token == Some(token.as_str()) {
                    return Ok(json!({"fallback": true, "unchanged": true, "token": token}));
                }
                let rows: Vec<Value> =
                    read.events.iter().map(|e| (**e).clone()).collect();
                return Ok(json!({"rows": rows, "fallback": true, "token": token}));
            }
        };
        // Lookup is a one-shot projection and never publishes a delivery token.
        return Ok(json!({"rows": rows, "fallback": false}));
    }

    let current_backend_len = read.slice_start + read.events.len();
    let cache_ok = read.cache_backed
        && state.histories.iter().any(|entry| {
            entry.key == key && entry.stamp == stamp && entry.events.len() == current_backend_len
        });
    let incremental = previous.and_then(|previous| {
        if !cache_ok {
            return None;
        }
        let change = read.change?;
        if change.old_len != previous.backend_len {
            return None;
        }
        if read.slice_start != previous.slice_start {
            return None;
        }
        if change.changed_start < previous.slice_start {
            return None;
        }
        let changed_start = change.changed_start.min(change.old_len);
        let prefix = changed_start.checked_sub(previous.slice_start)?;
        if prefix > previous.len || prefix > read.events.len() {
            return None;
        }
        Some(prefix)
    });

    if cache_ok {
        state.delivery = Some(Delivery {
            key: key.clone(),
            token: token.clone(),
            stamp,
            slice_start: read.slice_start,
            len: read.events.len(),
            backend_len: current_backend_len,
        });
    } else {
        state.delivery = None;
    }
    state.prefix_set(&key, stamp.first);

    let rows: Vec<Value> = if let Some(prefix) = incremental {
        read.events[prefix..]
            .iter()
            .map(|event| event.as_ref().clone())
            .collect()
    } else {
        read.events
            .iter()
            .map(|event| event.as_ref().clone())
            .collect()
    };
    let mut response = json!({"rows": rows, "token": token});
    if let Some(prefix) = incremental {
        response["prefix"] = json!(prefix);
    }
    Ok(response)
}
