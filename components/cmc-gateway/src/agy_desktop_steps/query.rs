use super::*;
use super::agy_desktop_events;
use super::decode::*;

pub(super) fn query_steps(
    db: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> rusqlite::Result<Vec<DecodedStep>> {
    let mut stmt = db.prepare(sql)?;
    let mut rows = stmt.query(params)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let idx: i64 = row.get(0)?;
        let step_type: i64 = row.get(1)?;
        let status: i64 = row.get(2)?;
        let payload = match row.get_ref(3)? {
            ValueRef::Blob(b) | ValueRef::Text(b) => b,
            _ => &[],
        };
        out.push(decode_row(idx, step_type, status, payload));
    }
    Ok(out)
}

pub(super) fn check_boundary_unmatched(steps: &[DecodedStep], first_idx: i64) -> bool {
    let call_ids: HashSet<&str> = steps
        .iter()
        .filter_map(|s| match s {
            DecodedStep::ToolResult { result } if !result.call_id.is_empty() => {
                Some(result.call_id.as_str())
            }
            _ => None,
        })
        .collect();
    steps.iter().any(|s| match s {
        DecodedStep::Assistant { idx, tools, .. } if *idx >= first_idx => tools
            .iter()
            .any(|t| !t.call_id.is_empty() && !call_ids.contains(t.call_id.as_str())),
        _ => false,
    })
}

pub(super) fn count_visible_users(steps: &[DecodedStep]) -> usize {
    steps.iter().filter(|s| s.is_visible_user_message()).count()
}

pub(super) struct SelectedEventsRead {
    pub(super) steps: Vec<DecodedStep>,
    pub(super) extra_results: Vec<ToolResult>,
    pub(super) preconsumed: HashSet<i64>,
    pub(super) includes_last: bool,
}

fn read_turn_segments(db: &Connection) -> rusqlite::Result<Vec<(i64, i64, i64)>> {
    let first: Option<(i64, i64)> = db
        .query_row(
            "SELECT idx,step_type FROM steps ORDER BY idx LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((first_idx, first_type)) = first else {
        return Ok(Vec::new());
    };
    let mut stmt = db.prepare("SELECT idx FROM steps WHERE step_type=14 ORDER BY idx")?;
    let users = stmt
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut segments = Vec::new();
    if first_type != 14 {
        segments.push((0, first_idx, users.first().copied().unwrap_or(i64::MAX)));
    }
    for (index, &user) in users.iter().enumerate() {
        let end = users.get(index + 1).copied().unwrap_or(i64::MAX);
        segments.push((user, user, end));
    }
    Ok(segments)
}

fn parse_canonical_i64(text: &str) -> Option<i64> {
    let value = text.parse::<i64>().ok()?;
    (value.to_string() == text).then_some(value)
}

fn token_segment(segments: &[(i64, i64, i64)], token: i64) -> Option<usize> {
    let mut found = None;
    for (index, &(candidate, _, _)) in segments.iter().enumerate() {
        if candidate == token {
            if found.is_some() {
                return None;
            }
            found = Some(index);
        }
    }
    found
}

fn step_segment(segments: &[(i64, i64, i64)], idx: i64) -> Option<usize> {
    let mut found = None;
    for (index, &(_, start, end)) in segments.iter().enumerate() {
        if idx >= start && (end == i64::MAX || idx < end) {
            if found.is_some() {
                return None;
            }
            found = Some(index);
        }
    }
    found
}

fn locate_event_segment(
    db: &Connection,
    segments: &[(i64, i64, i64)],
    prefix: &str,
    event_id: &str,
) -> rusqlite::Result<Option<usize>> {
    let Some(rest) = event_id.strip_prefix(prefix) else {
        return Ok(None);
    };
    if let Some(raw) = rest
        .strip_suffix(":start")
        .or_else(|| rest.strip_suffix(":end"))
    {
        if let Some(token) = parse_canonical_i64(raw) {
            return Ok(token_segment(segments, token));
        }
    }
    let step_idx = if let Some(raw) = rest.strip_prefix('u') {
        parse_canonical_i64(raw)
    } else if let Some(raw) = rest.strip_prefix('r') {
        parse_canonical_i64(raw)
    } else if let Some(raw) = rest.strip_prefix('a') {
        parse_canonical_i64(raw)
    } else if let Some(raw) = rest.strip_prefix('e') {
        parse_canonical_i64(raw)
    } else {
        let mut parts = rest.split(':');
        let Some(idx_part) = parts.next() else {
            return Ok(None);
        };
        let Some(tool_part) = parts.next() else {
            return Ok(None);
        };
        let Some(suffix) = parts.next() else {
            return Ok(None);
        };
        if parts.next().is_some()
            || !matches!(suffix, "start" | "out" | "end" | "plan")
            || !tool_part
                .strip_prefix('t')
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        {
            return Ok(None);
        }
        parse_canonical_i64(idx_part)
    };
    let Some(step_idx) = step_idx else {
        return Ok(None);
    };
    let exists: Option<i64> = db
        .query_row(
            "SELECT step_type FROM steps WHERE idx=?1",
            [step_idx],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Ok(None);
    }
    Ok(step_segment(segments, step_idx))
}

fn query_selected_steps(
    db: &Connection,
    select_all: &str,
    ranges: &[(i64, i64)],
) -> rusqlite::Result<Vec<DecodedStep>> {
    let mut steps = Vec::new();
    for &(start, end) in ranges {
        if end == i64::MAX {
            steps.extend(query_steps(
                db,
                &format!("{select_all} WHERE idx>=?1 ORDER BY idx"),
                [start],
            )?);
        } else {
            steps.extend(query_steps(
                db,
                &format!("{select_all} WHERE idx>=?1 AND idx<?2 ORDER BY idx"),
                (start, end),
            )?);
        }
    }
    Ok(steps)
}

fn find_global_last_result_after(
    db: &Connection,
    call_id: &str,
    after: Option<i64>,
) -> rusqlite::Result<Option<ToolResult>> {
    if call_id.is_empty() {
        return Ok(None);
    }
    let threshold = after.unwrap_or(i64::MIN);
    let needle = call_id.as_bytes();
    let mut stmt = db.prepare(
        "SELECT idx,step_type,status,step_payload FROM steps \
         WHERE step_type=132 AND idx>?2 AND instr(step_payload, ?1) > 0 ORDER BY idx DESC",
    )?;
    let mut rows = stmt.query(rusqlite::params![needle, threshold])?;
    while let Some(row) = rows.next()? {
        let idx: i64 = row.get(0)?;
        let step_type: i64 = row.get(1)?;
        let status: i64 = row.get(2)?;
        let payload = match row.get_ref(3)? {
            ValueRef::Blob(bytes) | ValueRef::Text(bytes) => bytes,
            _ => &[],
        };
        if let DecodedStep::ToolResult { result } = decode_row(idx, step_type, status, payload) {
            if result.call_id == call_id {
                return Ok(Some(result));
            }
        }
    }
    Ok(None)
}

fn has_earlier_assistant_call(
    db: &Connection,
    call_id: &str,
    before: i64,
) -> rusqlite::Result<bool> {
    if call_id.is_empty() {
        return Ok(false);
    }
    let needle = call_id.as_bytes();
    let mut stmt = db.prepare(
        "SELECT idx,step_type,status,step_payload FROM steps \
         WHERE step_type=15 AND idx<?2 AND instr(step_payload, ?1) > 0 ORDER BY idx",
    )?;
    let mut rows = stmt.query(rusqlite::params![needle, before])?;
    while let Some(row) = rows.next()? {
        let idx: i64 = row.get(0)?;
        let step_type: i64 = row.get(1)?;
        let status: i64 = row.get(2)?;
        let payload = match row.get_ref(3)? {
            ValueRef::Blob(bytes) | ValueRef::Text(bytes) => bytes,
            _ => &[],
        };
        if let DecodedStep::Assistant { tools, .. } = decode_row(idx, step_type, status, payload) {
            if tools.iter().any(|tool| tool.call_id == call_id) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn collect_selected_context<'a>(
    db: &Connection,
    turn: &str,
    steps: &'a [DecodedStep],
    wanted: &HashSet<String>,
) -> rusqlite::Result<(Vec<ToolResult>, HashSet<i64>)> {
    let mut target_last: HashMap<&'a str, i64> = HashMap::new();
    let mut assistant_calls: HashSet<&'a str> = HashSet::new();
    for step in steps {
        match step {
            DecodedStep::ToolResult { result } if !result.call_id.is_empty() => {
                let slot = target_last
                    .entry(result.call_id.as_str())
                    .or_insert(result.idx);
                if result.idx > *slot {
                    *slot = result.idx;
                }
            }
            DecodedStep::Assistant { tools, .. } => {
                for tool in tools {
                    if !tool.call_id.is_empty() {
                        assistant_calls.insert(tool.call_id.as_str());
                    }
                }
            }
            _ => {}
        }
    }
    let mut needed_calls = assistant_calls.clone();
    let mut requested_standalone = Vec::new();
    for step in steps {
        let DecodedStep::ToolResult { result } = step else {
            continue;
        };
        if result.call_id.is_empty() {
            continue;
        }
        let base = format!("{turn}:{}:t0", result.idx);
        if wanted
            .iter()
            .any(|id| id.starts_with(&base) && id.as_bytes().get(base.len()) == Some(&b':'))
        {
            requested_standalone.push(result);
            needed_calls.insert(result.call_id.as_str());
        }
    }
    let mut global_last_idx: HashMap<&'a str, Option<i64>> = HashMap::new();
    let mut extra_results = Vec::new();
    for call_id in needed_calls {
        let local_last = target_last.get(call_id).copied();
        let external = find_global_last_result_after(db, call_id, local_last)?;
        let global_last = external.as_ref().map(|result| result.idx).or(local_last);
        global_last_idx.insert(call_id, global_last);
        if assistant_calls.contains(call_id) {
            if let Some(result) = external {
                extra_results.push(result);
            }
        }
    }
    let mut preconsumed = HashSet::new();
    for result in requested_standalone {
        if global_last_idx
            .get(result.call_id.as_str())
            .copied()
            .flatten()
            != Some(result.idx)
        {
            continue;
        }
        let local_earlier = steps.iter().any(|step| match step {
            DecodedStep::Assistant { idx, tools, .. } => {
                *idx < result.idx && tools.iter().any(|tool| tool.call_id == result.call_id)
            }
            _ => false,
        });
        if local_earlier {
            continue;
        }
        if has_earlier_assistant_call(db, &result.call_id, result.idx)? {
            preconsumed.insert(result.idx);
        }
    }
    Ok((extra_results, preconsumed))
}

pub(super) fn read_selected_events(
    db: &Connection,
    select_all: &str,
    turn: &str,
    prefix: &str,
    ids: &[String],
) -> rusqlite::Result<Option<SelectedEventsRead>> {
    let segments = read_turn_segments(db)?;
    let mut selected = BTreeSet::new();
    for id in ids {
        let Some(index) = locate_event_segment(db, &segments, prefix, id)? else {
            return Ok(None);
        };
        selected.insert(index);
    }
    let includes_last = !segments.is_empty() && selected.contains(&(segments.len() - 1));
    let mut ranges: Vec<(i64, i64)> = Vec::new();
    for &index in &selected {
        let (_, start, end) = segments[index];
        if let Some(last) = ranges.last_mut() {
            if last.1 == start {
                last.1 = end;
                continue;
            }
        }
        ranges.push((start, end));
    }
    let steps = query_selected_steps(db, select_all, &ranges)?;
    let wanted: HashSet<String> = ids.iter().cloned().collect();
    let (extra_results, preconsumed) = collect_selected_context(db, turn, &steps, &wanted)?;
    Ok(Some(SelectedEventsRead {
        steps,
        extra_results,
        preconsumed,
        includes_last,
    }))
}

pub(super) fn global_last_segment_background_active(
    db: &Connection,
    select_all: &str,
) -> rusqlite::Result<bool> {
    let last_user: Option<i64> = db
        .query_row(
            "SELECT idx FROM steps WHERE step_type=14 ORDER BY idx DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let results = match last_user {
        Some(start) => query_steps(
            db,
            &format!("{select_all} WHERE step_type=132 AND idx>=?1 ORDER BY idx"),
            [start],
        )?,
        None => query_steps(
            db,
            &format!("{select_all} WHERE step_type=132 ORDER BY idx"),
            [],
        )?,
    };
    Ok(agy_desktop_events::last_segment_background_active(&results))
}

pub(super) fn apply_event_count(events: &mut Vec<Value>, count: Option<i64>) {
    let Some(count) = count.filter(|count| *count != 0) else {
        return;
    };
    if count > 0 {
        let keep = count as usize;
        if events.len() > keep {
            let drop = events.len() - keep;
            events.drain(..drop);
        }
    } else {
        let skip = count.unsigned_abs().min(events.len() as u64) as usize;
        events.drain(..skip);
    }
}
