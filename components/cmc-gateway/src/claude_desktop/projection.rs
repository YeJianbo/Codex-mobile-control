use super::*;

pub(super) struct EventProjection {
    pub(super) event_ids: Option<Vec<String>>,
    pub(super) recent_search: bool,
    pub(super) turns: Option<usize>,
    pub(super) count: Option<i64>,
    pub(super) output_source: Option<String>,
}

impl EventProjection {
    pub(super) fn is_empty(&self) -> bool {
        self.event_ids.is_none()
            && !self.recent_search
            && self.turns.is_none()
            && self.count.filter(|count| *count != 0).is_none()
            && self.output_source.is_none()
    }
}

pub(super) fn parse_projection(input: &Value) -> Result<EventProjection, String> {
    let output_source = match input.get("outputSourceEventId") {
        Some(Value::String(value)) => Some(value.clone()),
        Some(Value::Null) | None => None,
        _ => return Err("invalid outputSourceEventId".to_owned()),
    };
    let event_ids = match input.get("eventIds") {
        Some(Value::Array(items)) => {
            let mut ids = Vec::with_capacity(items.len());
            for item in items {
                let Some(id) = item.as_str() else {
                    return Err("invalid eventIds".to_owned());
                };
                ids.push(id.to_owned());
            }
            Some(ids)
        }
        Some(Value::Null) | None => None,
        _ => return Err("invalid eventIds".to_owned()),
    };
    let recent_search = input
        .get("recentSearch")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let turns = input
        .get("turns")
        .and_then(Value::as_u64)
        .filter(|&turns| turns > 0)
        .map(|turns| turns as usize);
    let count = input.get("count").and_then(Value::as_i64);
    Ok(EventProjection {
        event_ids,
        recent_search,
        turns,
        count,
        output_source,
    })
}

pub(super) fn output_source_event(events: &[Value], target: &str) -> Option<Value> {
    let index = events
        .iter()
        .position(|event| event.get("eventId").and_then(Value::as_str) == Some(target))?;
    let direct = &events[index];
    let mut result = direct.clone();
    if direct.get("type").and_then(Value::as_str) == Some("message.delta") {
        let mut text = direct
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let item_id = direct.get("itemId");
        for event in events.iter().skip(index + 1) {
            if event.get("type").and_then(Value::as_str) != Some("message.delta")
                || event.get("itemId") != item_id
            {
                break;
            }
            let value = event.get("text").and_then(Value::as_str).unwrap_or("");
            let complete = js_truthy(event.get("textComplete"))
                || js_truthy(event.get("textSnapshot"));
            if complete {
                text = value.to_owned();
            } else {
                text.push_str(value);
            }
        }
        if let Some(object) = result.as_object_mut() {
            object.insert("text".to_owned(), Value::String(text));
        }
    }
    Some(result)
}

pub(super) fn select_events<'a>(events: &'a [Value], projection: &EventProjection) -> Vec<&'a Value> {
    let mut selected: Vec<&'a Value> = events.iter().collect();
    if let Some(ids) = projection.event_ids.as_deref() {
        let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
        selected.retain(|event| {
            event
                .get("eventId")
                .and_then(Value::as_str)
                .is_some_and(|id| wanted.contains(id))
        });
    }
    if projection.recent_search {
        selected.retain(|event| {
            matches!(
                event.get("type").and_then(Value::as_str),
                Some("user.message") | Some("message.delta")
            )
        });
        if selected.len() > RECENT_SEARCH_LIMIT {
            let drop = selected.len() - RECENT_SEARCH_LIMIT;
            selected.drain(..drop);
        }
    }
    if let Some(turns) = projection.turns {
        let mut remaining = turns;
        let mut start = 0;
        for index in (0..selected.len()).rev() {
            if selected[index].get("type").and_then(Value::as_str) == Some("user.message") {
                remaining -= 1;
                if remaining == 0 {
                    start = index;
                    break;
                }
            }
        }
        if start > 0 {
            selected.drain(..start);
        }
    }
    if let Some(count) = projection.count.filter(|&count| count != 0) {
        if count > 0 {
            let keep = count as usize;
            if selected.len() > keep {
                let drop = selected.len() - keep;
                selected.drain(..drop);
            }
        } else {
            let skip = count.unsigned_abs().min(selected.len() as u64) as usize;
            selected.drain(..skip);
        }
    }
    selected
}

pub(super) fn check_ipc_budget(events: &[Value]) -> Result<(), String> {
    let bytes = serde_json::to_vec(events)
        .map_err(|_| "claude_desktop: encode failed".to_owned())?
        .len();
    if bytes > RETURN_LIMIT {
        return Err("claude_desktop: events exceed IPC limit".to_owned());
    }
    Ok(())
}

