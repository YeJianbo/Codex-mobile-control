use super::*;
use super::state::*;

pub(super) fn property<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|object| object.get(key))
}

pub(super) fn property_truthy(value: &Value, key: &str) -> bool {
    property(value, key).is_some_and(value_truthy)
}

fn value_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub(super) fn event_type(value: &Value) -> Option<&str> {
    property(value, "type").and_then(Value::as_str)
}

fn is_stream_event(value: &Value) -> bool {
    event_type(value).is_some_and(|kind| STREAM_DELTAS.contains(&kind))
}

fn event_bytes(payload: &str) -> i64 {
    512 + payload.encode_utf16().count() as i64 * 2
}

fn value_bytes(value: &Value) -> i64 {
    serde_json::to_string(value)
        .map(|encoded| event_bytes(&encoded))
        .unwrap_or(0)
}

fn property_key(value: &Value) -> String {
    match value {
        Value::String(text) => format!("s:{text}"),
        Value::Number(number) => format!(
            "n:{}",
            number
                .as_f64()
                .map(|value| format!("{value:?}"))
                .unwrap_or_else(|| number.to_string())
        ),
        Value::Bool(flag) => format!("b:{flag}"),
        Value::Null => "null".to_owned(),
        other => format!("j:{other}"),
    }
}

fn js_strict_eq(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::String(a), Value::String(b)) => a == b,
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::Null, Value::Null) => true,
        _ => false,
    }
}

pub(super) fn option_strict_eq(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(a), Some(b)) => js_strict_eq(a, b),
        _ => false,
    }
}

fn js_comparable_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| js_comparable_string(Some(item)))
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
    }
}

fn js_compare(left: &Value, right: &Value) -> Option<Ordering> {
    match (left, right) {
        (Value::String(a), Value::String(b)) => Some(a.cmp(b)),
        (Value::Number(a), Value::Number(b)) => a.as_f64()?.partial_cmp(&b.as_f64()?),
        _ => None,
    }
}

fn latest(
    first: Option<&Value>,
    second: Option<&Value>,
    third: Option<&Value>,
    fourth: Option<&Value>,
) -> Option<Value> {
    let mut max: Option<&Value> = None;
    for candidate in [first, second, third, fourth]
        .into_iter()
        .flatten()
        .filter(|value| value_truthy(value))
    {
        let replace = match max {
            None => true,
            Some(current) => js_compare(candidate, current) == Some(Ordering::Greater),
        };
        if replace {
            max = Some(candidate);
        }
    }
    max.cloned()
}

fn continues_stream(previous: &Value, next: &Value) -> bool {
    if !is_stream_event(next) {
        return false;
    }
    let Some(previous_type) = event_type(previous) else {
        return false;
    };
    if Some(previous_type) != event_type(next) {
        return false;
    }
    if !property_truthy(next, "itemId") {
        return false;
    }
    if !option_strict_eq(property(previous, "itemId"), property(next, "itemId")) {
        return false;
    }
    if !option_strict_eq(property(previous, "threadId"), property(next, "threadId")) {
        return false;
    }
    if !option_strict_eq(property(previous, "turnId"), property(next, "turnId")) {
        return false;
    }
    if !option_strict_eq(property(previous, "phase"), property(next, "phase")) {
        return false;
    }
    true
}

fn absorb(target: &mut Value, next: &Value, premerged: bool) {
    let (Some(fields), Some(next_fields)) = (target.as_object_mut(), next.as_object()) else {
        return;
    };
    let previous_text = js_comparable_string(fields.get("text"));
    let previous_event_id = fields.get("eventId").cloned();
    let previous_created_at = fields.get("createdAt").cloned();
    let previous_updated_at = fields.get("updatedAt").cloned();

    for (key, value) in next_fields {
        if premerged && key == "updatedAt" {
            continue;
        }
        fields.insert(key.clone(), value.clone());
    }

    let next_text = next_fields.get("text");
    let snapshot = property_truthy(next, "textComplete") || property_truthy(next, "textSnapshot");
    let merged_text = if snapshot {
        match next_text {
            None | Some(Value::Null) => Value::String(String::new()),
            Some(value) => value.clone(),
        }
    } else {
        Value::String(previous_text + &js_comparable_string(next_text))
    };
    fields.insert("text".to_owned(), merged_text);

    if previous_event_id.as_ref().is_some_and(value_truthy) {
        fields.insert("eventId".to_owned(), previous_event_id.unwrap());
    } else if let Some(value) = next_fields.get("eventId") {
        fields.insert("eventId".to_owned(), value.clone());
    } else {
        fields.remove("eventId");
    }

    let start_at = if previous_created_at.as_ref().is_some_and(value_truthy) {
        previous_created_at.clone()
    } else if next_fields.get("createdAt").is_some_and(value_truthy) {
        next_fields.get("createdAt").cloned()
    } else {
        None
    };
    if let Some(start) = start_at.as_ref() {
        fields.insert("createdAt".to_owned(), start.clone());
    }

    let end_at = latest(
        previous_updated_at.as_ref(),
        previous_created_at.as_ref(),
        next_fields.get("updatedAt"),
        next_fields.get("createdAt"),
    );
    if let Some(end) = end_at {
        let same_start = start_at.as_ref().is_some_and(|start| start == &end);
        if !same_start {
            fields.insert("updatedAt".to_owned(), end);
        }
    }
}

struct PreEvent {
    value: Arc<Value>,
    premerged: bool,
}

fn coalesce_owned(entries: Vec<PreEvent>) -> Vec<Arc<Value>> {
    let mut result: Vec<Arc<Value>> = Vec::with_capacity(entries.len());
    for entry in entries {
        if let Some(previous) = result.last() {
            if continues_stream(previous.as_ref(), entry.value.as_ref()) {
                let slot = result.last_mut().unwrap();
                absorb(Arc::make_mut(slot), entry.value.as_ref(), entry.premerged);
                continue;
            }
        }
        result.push(entry.value);
    }
    result
}

struct Build {
    events: Vec<Option<PreEvent>>,
    positions: HashMap<String, usize>,
    snapshots: HashMap<String, i64>,
    bytes: i64,
    last_seq: i64,
    deferred_only: bool,
    needs_deferred: bool,
    replaces_cached_diff: bool,
}

impl Build {
    fn push(
        &mut self,
        seq: i64,
        payload: String,
        folded: bool,
        folded_table: bool,
        defer_output: bool,
    ) -> Result<(), String> {
        let mut event: Value = serde_json::from_str(&payload)
            .map_err(|error| err(format!("invalid history payload: {error}")))?;
        let mut size = event_bytes(&payload);
        if event_type(&event) == Some("tool.output") && property_truthy(&event, "eventId") {
            self.needs_deferred = true;
            if defer_output {
                self.deferred_only = true;
                if property_truthy(&event, "text") {
                    let internal = property(&event, "text")
                        .and_then(Value::as_str)
                        .is_some_and(|text| text.contains("codex_internal_context"));
                    if let Some(fields) = event.as_object_mut() {
                        fields.insert(
                            "text".to_owned(),
                            Value::String(if internal {
                                "codex_internal_context".to_owned()
                            } else {
                                String::new()
                            }),
                        );
                    }
                    size = value_bytes(&event);
                }
            }
        }
        if event_type(&event) == Some("diff.updated") {
            if let Some(turn_id) = property(&event, "turnId").filter(|value| value_truthy(value)) {
                let key = property_key(turn_id);
                if let Some(previous) = self.positions.get(&key).copied() {
                    if let Some(slot) = self.events.get_mut(previous) {
                        *slot = None;
                    }
                } else if self.snapshots.contains_key(&key) {
                    self.replaces_cached_diff = true;
                }
                self.bytes -= self.snapshots.get(&key).copied().unwrap_or(0);
                self.positions.insert(key.clone(), self.events.len());
                self.snapshots.insert(key, size);
            }
        }
        if !folded_table || !is_stream_event(&event) {
            self.bytes += size;
        }
        self.events.push(Some(PreEvent {
            value: Arc::new(event),
            premerged: folded,
        }));
        self.last_seq = seq;
        Ok(())
    }
}

pub(super) struct SeedRow {
    pub(super) seq: i64,
    pub(super) payload: String,
    pub(super) folded: bool,
}

pub(super) fn parse_seed_row(row: &Value) -> Option<SeedRow> {
    let seq = row.get("seq")?.as_i64()?;
    let payload = row.get("payload")?.as_str()?.to_owned();
    let folded = row.get("folded").and_then(Value::as_bool).unwrap_or(false);
    Some(SeedRow {
        seq,
        payload,
        folded,
    })
}

#[derive(Clone, Copy)]
pub(super) struct PageChange {
    pub(super) old_len: usize,
    pub(super) changed_start: usize,
}

pub(super) struct HistoryRead {
    pub(super) events: Vec<Arc<Value>>,
    pub(super) change: Option<PageChange>,
    pub(super) cache_backed: bool,
}

pub(super) fn history_read(
    state: &mut StoredState,
    conn: &Connection,
    table: Table,
    thread_id: &str,
    after_seq: i64,
    seed: Option<&[SeedRow]>,
    defer_output: bool,
    stamp: ThreadStamp,
) -> Result<HistoryRead, String> {
    let key = format!("{}:{}", table.name(), thread_id);
    let removed_index = state.histories.iter().position(|entry| entry.key == key);
    let removed = removed_index.map(|index| (index, state.histories.remove(index)));

    let mut old_restore: Option<(usize, CachedHistory)> = None;
    let mut cached: Option<CachedHistory> = None;
    if let Some((index, entry)) = removed {
        state.total_bytes -= entry.bytes;
        let compatible = entry.after_seq == after_seq && entry.mode_compatible(defer_output);
        if compatible {
            if !entry.dirty {
                state.total_bytes += entry.bytes;
                let events = entry.events.clone();
                state.histories.push(entry);
                return Ok(HistoryRead {
                    events,
                    change: None,
                    cache_backed: true,
                });
            }
            cached = Some(entry);
        } else {
            old_restore = Some((index, entry));
        }
    }

    let folded_table = table.folded();
    let mut build = Build {
        events: Vec::new(),
        positions: HashMap::new(),
        snapshots: cached
            .as_ref()
            .map(|entry| entry.snapshots.clone())
            .unwrap_or_default(),
        bytes: cached.as_ref().map_or(0, |entry| entry.bytes),
        last_seq: cached.as_ref().map_or(after_seq, |entry| entry.last_seq),
        deferred_only: cached.as_ref().is_some_and(|entry| entry.deferred_only),
        needs_deferred: cached.as_ref().is_some_and(|entry| entry.needs_deferred),
        replaces_cached_diff: false,
    };

    let processed = (|| -> Result<(), String> {
        if let Some(rows) = seed.filter(|_| cached.is_none()) {
            for row in rows {
                build.push(
                    row.seq,
                    row.payload.clone(),
                    row.folded,
                    folded_table,
                    defer_output,
                )?;
            }
        } else {
            let query = format!(
                "SELECT seq,payload FROM {} WHERE thread_id=? AND seq>? ORDER BY seq",
                table.name()
            );
            let mut statement = conn.prepare(&query).map_err(sql_error)?;
            let read_after = cached.as_ref().map_or(after_seq, |entry| entry.last_seq);
            let mut rows = statement
                .query(params![thread_id, read_after])
                .map_err(sql_error)?;
            while let Some(row) = rows.next().map_err(sql_error)? {
                let seq: i64 = row.get(0).map_err(sql_error)?;
                let payload: String = row.get(1).map_err(sql_error)?;
                build.push(seq, payload, false, folded_table, defer_output)?;
            }
        }
        Ok(())
    })();

    if let Err(error) = processed {
        if let Some(entry) = cached.take() {
            state.total_bytes += entry.bytes;
            let index = removed_index.unwrap_or(state.histories.len());
            let position = index.min(state.histories.len());
            state.histories.insert(position, entry);
        } else if let Some((index, entry)) = old_restore.take() {
            state.total_bytes += entry.bytes;
            let position = index.min(state.histories.len());
            state.histories.insert(position, entry);
        }
        return Err(error);
    }

    if let Some(entry) = cached.as_ref() {
        if build.last_seq == entry.last_seq {
            let mut entry = cached.take().unwrap();
            entry.dirty = false;
            entry.stamp = stamp;
            let bytes = entry.bytes;
            let events = entry.events.clone();
            state.total_bytes += bytes;
            state.histories.push(entry);
            return Ok(HistoryRead {
                events,
                change: None,
                cache_backed: true,
            });
        }
    }

    let added: Vec<PreEvent> = build.events.into_iter().flatten().collect();
    let positions = build.positions;
    let page: Vec<Arc<Value>>;
    let new_bytes: i64;
    let mut change: Option<PageChange> = None;

    if let Some(entry) = cached.take() {
        let old_events = entry.events;
        let old_len = old_events.len();
        let old_bytes = entry.bytes;
        if folded_table && !build.replaces_cached_diff && !old_events.is_empty() {
            let mut cache_events = old_events;
            let tail = cache_events.pop().unwrap();
            let merged_tail = added
                .first()
                .is_some_and(|first| continues_stream(tail.as_ref(), first.value.as_ref()));
            let tail_bytes = if merged_tail {
                Some(value_bytes(tail.as_ref()))
            } else {
                None
            };
            let mut entries = Vec::with_capacity(added.len() + 1);
            entries.push(PreEvent {
                value: tail,
                premerged: false,
            });
            entries.extend(added);
            let suffix = coalesce_owned(entries);
            let mut bytes = old_bytes;
            if let Some(tail_bytes) = tail_bytes {
                bytes -= tail_bytes;
            }
            let skip = if merged_tail { 0 } else { 1 };
            for event in suffix.iter().skip(skip) {
                bytes += value_bytes(event);
            }
            cache_events.extend(suffix);
            page = cache_events;
            new_bytes = bytes;
            change = Some(PageChange {
                old_len,
                changed_start: if merged_tail { old_len - 1 } else { old_len },
            });
        } else {
            let replaces = build.replaces_cached_diff;
            let prefix = if replaces {
                old_events
                    .into_iter()
                    .filter(|event| {
                        if event_type(event) == Some("diff.updated") {
                            if let Some(turn_id) =
                                property(event, "turnId").filter(|value| value_truthy(value))
                            {
                                return !positions.contains_key(&property_key(turn_id));
                            }
                        }
                        true
                    })
                    .collect::<Vec<_>>()
            } else {
                old_events
            };
            if folded_table {
                let mut entries = Vec::with_capacity(prefix.len() + added.len());
                entries.extend(prefix.into_iter().map(|value| PreEvent {
                    value,
                    premerged: false,
                }));
                entries.extend(added);
                page = coalesce_owned(entries);
            } else {
                let mut values = prefix;
                values.extend(added.into_iter().map(|entry| entry.value));
                page = values;
            }
            if build.replaces_cached_diff && folded_table {
                new_bytes = page.iter().map(|value| value_bytes(value)).sum();
            } else if folded_table {
                let mut bytes = build.bytes;
                for event in &page {
                    if is_stream_event(event) {
                        bytes += value_bytes(event);
                    }
                }
                new_bytes = bytes;
            } else {
                new_bytes = build.bytes;
            }
            if !replaces {
                change = Some(PageChange {
                    old_len,
                    changed_start: old_len,
                });
            }
        }
    } else if folded_table {
        page = coalesce_owned(added);
        let mut bytes = build.bytes;
        for event in &page {
            if is_stream_event(event) {
                bytes += value_bytes(event);
            }
        }
        new_bytes = bytes;
    } else {
        page = added.into_iter().map(|entry| entry.value).collect();
        new_bytes = build.bytes;
    }

    let fits = new_bytes
        <= if folded_table {
            MAX_SINGLE_BYTES
        } else {
            MAX_BYTES
        };
    if let Some((index, entry)) = old_restore.take() {
        if !fits {
            state.total_bytes += entry.bytes;
            let position = index.min(state.histories.len());
            state.histories.insert(position, entry);
        }
    }
    if fits {
        while !state.histories.is_empty()
            && (state.histories.len() >= MAX_THREADS || state.total_bytes + new_bytes > MAX_BYTES)
        {
            let evicted = state.histories.remove(0);
            state.total_bytes -= evicted.bytes;
        }
        let cached_events = page.clone();
        state.histories.push(CachedHistory {
            key,
            events: cached_events,
            snapshots: build.snapshots,
            bytes: new_bytes,
            last_seq: build.last_seq,
            after_seq,
            dirty: false,
            deferred_only: build.deferred_only,
            needs_deferred: build.needs_deferred,
            stamp,
        });
        state.total_bytes += new_bytes;
        Ok(HistoryRead {
            events: page,
            change,
            cache_backed: true,
        })
    } else {
        Ok(HistoryRead {
            events: page,
            change: None,
            cache_backed: false,
        })
    }
}

