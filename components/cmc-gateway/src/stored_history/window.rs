use super::*;
use super::state::*;
use super::fold::*;

pub(super) struct WindowRead {
    pub(super) events: Vec<Arc<Value>>,
    pub(super) slice_start: usize,
    pub(super) change: Option<PageChange>,
    pub(super) cache_backed: bool,
}

pub(super) fn read_agent_window(
    state: &mut StoredState,
    conn: &Connection,
    file: &str,
    thread_id: &str,
    defer_output: bool,
    offset: Option<u64>,
    stamp: ThreadStamp,
) -> Result<(bool, WindowRead), String> {
    let table = Table::AgentHistory;
    let boundary_key = offset.map(|value| format!("{}:{}:{}", table.name(), thread_id, value));
    let cached_boundary = boundary_key
        .as_deref()
        .and_then(|key| state.boundary_get(key));
    let now = now_ms();
    let fresh =
        cached_boundary.is_some_and(|(_, at)| now.saturating_sub(at) < TURN_BOUNDARY_TTL_MS);
    let mut after_seq = if fresh { cached_boundary.unwrap().0 } else { 0 };
    let mut seed: Option<Vec<SeedRow>> = None;
    let mut located = false;
    let start = state.page_start(table, thread_id, defer_output);

    if offset.is_some() && start.is_some() {
        let start_seq = start.unwrap();
        let read = history_read(
            state,
            conn,
            table,
            thread_id,
            start_seq,
            None,
            defer_output,
            stamp,
        )?;
        let events = read.events;
        let mut remaining = offset.unwrap() + 1;
        let mut found = None;
        for index in (0..events.len()).rev() {
            if event_type(events[index].as_ref()) == Some("user.message") {
                remaining -= 1;
                if remaining == 0 {
                    found = Some(index);
                    break;
                }
            }
        }
        if let Some(index) = found {
            let has_earlier = start_seq > 0 || index > 0;
            let sliced = if index == 0 {
                events
            } else {
                events[index..].to_vec()
            };
            return Ok((
                has_earlier,
                WindowRead {
                    events: sliced,
                    slice_start: index,
                    change: read.change,
                    cache_backed: read.cache_backed,
                },
            ));
        }
        if start_seq == 0 {
            return Ok((
                false,
                WindowRead {
                    events,
                    slice_start: 0,
                    change: read.change,
                    cache_backed: read.cache_backed,
                },
            ));
        }
    }

    let cached_seq = cached_boundary.map_or(0, |(seq, _)| seq);
    let cold = (offset.is_some() && cached_boundary.is_none()) || start != Some(cached_seq);
    if cold {
        let has_many = conn
            .query_row(
                "SELECT 1 FROM agent_history WHERE thread_id=? AND seq>? LIMIT 1 OFFSET 4095",
                params![thread_id, after_seq],
                |_row| Ok(()),
            )
            .optional()
            .map_err(sql_error)?
            .is_some();
        if has_many {
            let page_input = if let Some(turns) = offset {
                json!({"file": file, "threadId": thread_id, "deferOutput": defer_output, "turns": turns})
            } else {
                json!({"file": file, "threadId": thread_id, "deferOutput": defer_output, "full": true})
            };
            if let Ok(page) = crate::agent_turns::run(&page_input) {
                let after = page.get("afterSeq").and_then(Value::as_i64);
                let rows = page.get("rows").and_then(Value::as_array);
                if let (Some(after), Some(rows)) = (after, rows) {
                    if after >= 0
                        && after <= 9_007_199_254_740_991
                        && (offset.is_some() || after == 0)
                    {
                        let parsed = rows.iter().map(parse_seed_row).collect::<Option<Vec<_>>>();
                        if let Some(parsed) = parsed {
                            located = true;
                            after_seq = after;
                            if !parsed.is_empty() {
                                seed = Some(parsed);
                            }
                        }
                    }
                }
            }
        }
    }

    if offset.is_some() && (!fresh || located) {
        if !located {
            let offset_value = i64::try_from(offset.unwrap()).unwrap_or(i64::MAX);
            let row = conn
                .query_row(
                    "SELECT seq FROM agent_history WHERE thread_id=? AND json_extract(payload,'$.type')='user.message' ORDER BY seq DESC LIMIT 1 OFFSET ?",
                    params![thread_id, offset_value],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(sql_error)?;
            after_seq = row.map(|seq| seq - 1).unwrap_or(0);
        }
        if let Some(key) = boundary_key {
            state.boundary_set(key, after_seq, now_ms());
        }
    }

    let read = history_read(
        state,
        conn,
        table,
        thread_id,
        after_seq,
        seed.as_deref(),
        defer_output,
        stamp,
    )?;
    Ok((
        after_seq > 0,
        WindowRead {
            events: read.events,
            slice_start: 0,
            change: read.change,
            cache_backed: read.cache_backed,
        },
    ))
}

fn grow_turns(turns: u64) -> u64 {
    if turns > u64::MAX / 2 {
        u64::MAX
    } else {
        turns * 2
    }
}

pub(super) fn read_count_tail(
    state: &mut StoredState,
    conn: &Connection,
    file: &str,
    thread_id: &str,
    count: u64,
    defer_output: bool,
    stamp: ThreadStamp,
) -> Result<Vec<Arc<Value>>, String> {
    let table = Table::AgentHistory;
    if state.page_start(table, thread_id, defer_output) == Some(0) {
        return Ok(
            history_read(state, conn, table, thread_id, 0, None, defer_output, stamp)?.events,
        );
    }
    let mut turns = std::cmp::max(2, (count / 2) + (count % 2));
    loop {
        let (has_earlier, page) = read_agent_window(
            state,
            conn,
            file,
            thread_id,
            defer_output,
            Some(turns - 1),
            stamp,
        )?;
        let events = page.events;
        if !has_earlier {
            return Ok(events);
        }
        let pivot = (events.len() as i128) - (count as i128);
        if pivot >= 0 {
            if let Some(completed) = events
                .iter()
                .rposition(|event| event_type(event) == Some("turn.completed"))
            {
                let start = std::cmp::min(pivot as usize, completed);
                let mut prompts = 0u32;
                let mut index = start;
                loop {
                    if event_type(&events[index]) == Some("user.message") {
                        prompts += 1;
                    }
                    if prompts >= 2 || index == 0 {
                        break;
                    }
                    index -= 1;
                }
                if prompts >= 2 {
                    return Ok(events);
                }
            }
        }
        turns = grow_turns(turns);
    }
}

pub(super) fn slice_agent_count_page(events: Vec<Arc<Value>>, count: u64) -> Vec<Arc<Value>> {
    if events.is_empty() {
        return events;
    }
    let len = events.len();
    let start_raw = (len as i128) - (count as i128);
    let mut start = if start_raw > 0 {
        usize::try_from(start_raw).unwrap_or(len).min(len)
    } else {
        0
    };
    if let Some(completed) = events
        .iter()
        .rposition(|event| event_type(event) == Some("turn.completed"))
    {
        start = start.min(completed);
    }
    if start < len {
        let mut index = start;
        loop {
            if event_type(&events[index]) == Some("user.message") {
                start = index;
                break;
            }
            if index == 0 {
                break;
            }
            index -= 1;
        }
    }
    if start > 0 {
        start -= 1;
        let mut index = start;
        loop {
            if event_type(&events[index]) == Some("user.message") {
                start = index;
                break;
            }
            if index == 0 {
                break;
            }
            index -= 1;
        }
    }
    events.into_iter().skip(start).collect()
}

#[derive(Clone, Copy)]
pub(super) enum WindowMode {
    Full,
    Turns(u64),
    Count(u64),
}

pub(super) fn codex_live_after(
    state: &mut StoredState,
    conn: &Connection,
    thread_id: &str,
    mode: WindowMode,
) -> Result<i64, String> {
    match mode {
        WindowMode::Full => Ok(0),
        WindowMode::Turns(turns) => {
            let key = format!("{}:{}:{}", Table::CodexLive.name(), thread_id, turns);
            let cached = state.boundary_get(&key);
            let now = now_ms();
            if let Some((seq, at)) = cached {
                if now.saturating_sub(at) < TURN_BOUNDARY_TTL_MS {
                    return Ok(seq);
                }
            }
            let offset = i64::try_from(turns).unwrap_or(i64::MAX);
            let row = conn
                .query_row(
                    "SELECT seq FROM codex_live_events WHERE thread_id=? AND type='user.message' ORDER BY seq DESC LIMIT 1 OFFSET ?",
                    params![thread_id, offset],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(sql_error)?;
            let after = row.map(|seq| seq - 1).unwrap_or(0);
            state.boundary_set(key, after, now);
            Ok(after)
        }
        WindowMode::Count(count) => {
            let offset = i64::try_from(count).unwrap_or(i64::MAX);
            let tail = conn
                .query_row(
                    "SELECT seq FROM codex_live_events WHERE thread_id=? ORDER BY seq DESC LIMIT 1 OFFSET ?",
                    params![thread_id, offset],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(sql_error)?;
            let Some(tail_seq) = tail else {
                return Ok(0);
            };
            let completed = conn
                .query_row(
                    "SELECT seq FROM codex_live_events WHERE thread_id=? AND type='turn.completed' ORDER BY seq DESC LIMIT 1",
                    params![thread_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(sql_error)?;
            let boundary = std::cmp::min(tail_seq, completed.unwrap_or(tail_seq));
            let user = conn
                .query_row(
                    "SELECT seq FROM codex_live_events WHERE thread_id=? AND seq<=? AND type='user.message' ORDER BY seq DESC LIMIT 1",
                    params![thread_id, boundary],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(sql_error)?;
            let previous_bound = user.unwrap_or(boundary);
            let previous = conn
                .query_row(
                    "SELECT seq FROM codex_live_events WHERE thread_id=? AND seq<? ORDER BY seq DESC LIMIT 1",
                    params![thread_id, previous_bound],
                    |row| row.get::<_, i64>(0),
                )
                .optional()
                .map_err(sql_error)?;
            Ok(previous.map(|seq| seq - 1).unwrap_or(0))
        }
    }
}

pub(super) struct WindowSpec {
    pub(super) present: bool,
    pub(super) turns: Option<u64>,
    pub(super) count: Option<u64>,
}

fn non_negative_integer(name: &str, value: &Value) -> Result<u64, String> {
    value
        .as_u64()
        .ok_or_else(|| err(format!("input.{name} must be a non-negative integer")))
}

pub(super) fn parse_window(input: &Value) -> Result<WindowSpec, String> {
    let Some(window) = input.get("window") else {
        return Ok(WindowSpec {
            present: false,
            turns: None,
            count: None,
        });
    };
    if window.is_null() {
        return Ok(WindowSpec {
            present: false,
            turns: None,
            count: None,
        });
    }
    let Some(fields) = window.as_object() else {
        return Err(err("input.window must be an object"));
    };
    let mut spec = WindowSpec {
        present: true,
        turns: None,
        count: None,
    };
    if let Some(value) = fields.get("turns") {
        spec.turns = Some(non_negative_integer("window.turns", value)?);
    }
    if let Some(value) = fields.get("count") {
        spec.count = Some(non_negative_integer("window.count", value)?);
    }
    Ok(spec)
}

