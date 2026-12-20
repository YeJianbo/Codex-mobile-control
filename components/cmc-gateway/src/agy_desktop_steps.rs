//! Decode AGY Desktop trajectory steps inside cmc-read.
//! Computes turn boundaries, preceding-turn tool-call overlap and fallback in
//! a single read snapshot so Node receives compact structured steps instead of
//! raw protobuf blobs spanning tens of MiB.
use rusqlite::{types::ValueRef, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    path::Path,
    time::Duration,
};

#[path = "agy_desktop_events.rs"]
mod agy_desktop_events;

const BUSY_TIMEOUT: Duration = Duration::from_millis(100);
const OUTPUT_LIMIT: usize = 16_000;


#[path = "agy_desktop_steps/proto.rs"]
pub(crate) mod proto;
#[path = "agy_desktop_steps/times.rs"]
mod times;
#[path = "agy_desktop_steps/decode.rs"]
mod decode;
#[path = "agy_desktop_steps/query.rs"]
mod query;

use self::{decode::*, proto::*, query::*, times::*};

fn projected_output(
    model: Option<Value>,
    events: Vec<Value>,
    status: String,
    background_active: bool,
    summary_out: Option<Value>,
    model_revision: Option<String>,
    model_unchanged: bool,
) -> Value {
    let mut out = serde_json::Map::new();
    out.insert("model".into(), model.unwrap_or(Value::Null));
    out.insert("events".into(), Value::Array(events));
    out.insert("status".into(), Value::String(status));
    out.insert("backgroundActive".into(), Value::Bool(background_active));
    out.insert("hasFile".into(), Value::Bool(true));
    out.insert("modelRevision".into(), model_revision.map_or(Value::Null, Value::String));
    out.insert("modelUnchanged".into(), Value::Bool(model_unchanged));
    if let Some(summary) = summary_out {
        out.insert("summary".into(), summary);
    }
    Value::Object(out)
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing file")?;
    let include_model = input["includeModel"].as_bool().unwrap_or(false);
    let turns = input["turns"]
        .as_u64()
        .filter(|&t| t > 0)
        .map(|t| t as usize);
    let project = input["project"]
        .as_bool()
        .unwrap_or_else(|| input.get("session").is_some() || input.get("threadId").is_some());
    let session = input["session"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            Path::new(file)
                .file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or("")
                .to_owned()
        });
    let thread_id = input["threadId"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("antigravity-{session}"));

    // The projected read owns the single summary lookup. Callers that already
    // hold a cached summary pass its status and skip the summaries database.
    let mut summary_out: Option<Value> = None;
    let base_status = if !project {
        "idle".to_owned()
    } else if let Some(status) = input["summaryStatus"].as_str() {
        status.to_owned()
    } else if let (Some(summaries), Some(cli), Some(session_arg)) = (
        input["summaries"].as_str(),
        input["cli"].as_str(),
        input["session"].as_str(),
    ) {
        let summary_input = json!({
            "summaries": summaries,
            "cli": cli,
            "session": session_arg,
            "includeModel": false,
        });
        let summary = super::agy_desktop_index::summary(&summary_input)?;
        let status = if summary["state"].as_str() == Some("visible") {
            summary["status"].as_str().unwrap_or("idle").to_owned()
        } else {
            "idle".to_owned()
        };
        summary_out = Some(summary);
        status
    } else {
        "idle".to_owned()
    };

    let has_file = Path::new(file).exists();
    if project && !has_file {
        let mut out = serde_json::Map::new();
        out.insert("model".into(), Value::Null);
        out.insert("events".into(), Value::Array(Vec::new()));
        out.insert("status".into(), Value::String(base_status));
        out.insert("backgroundActive".into(), Value::Bool(false));
        out.insert("hasFile".into(), Value::Bool(false));
        out.insert("modelRevision".into(), super::agy_models::model_file_revision(file).ok().map_or(Value::Null, Value::String));
        out.insert("modelUnchanged".into(), Value::Bool(false));
        if let Some(summary) = summary_out {
            out.insert("summary".into(), summary);
        }
        return Ok(Value::Object(out));
    }
    if !has_file {
        return Ok(Value::Null);
    }
    let db = match Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(db) => db,
        Err(_) if !Path::new(file).exists() => return Ok(Value::Null),
        Err(e) => return Err(e.to_string()),
    };
    db.busy_timeout(BUSY_TIMEOUT).map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA mmap_size=268435456; BEGIN")
        .map_err(|e| e.to_string())?;

    // The gateway no longer stats the trajectory to validate a cached
    // model snapshot: one native revision check here decides whether the
    // model blob must be re-read for this request at all.
    let expected_revision = input["expectedModelRevision"].as_str().filter(|v| !v.is_empty());
    let model_revision = if include_model || expected_revision.is_some() {
        super::agy_models::model_file_revision(file).ok()
    } else {
        None
    };
    let model_unchanged = expected_revision.is_some() && model_revision.as_deref() == expected_revision;
    let model = if include_model && !model_unchanged {
        super::agy_models::read(file)
    } else {
        None
    };
    let recent_search = project && input["recentSearch"].as_bool().unwrap_or(false);
    let event_ids: Option<Vec<String>> = if project {
        match input.get("eventIds") {
            Some(Value::Array(items)) => {
                let mut ids = Vec::with_capacity(items.len());
                for item in items {
                    let Some(id) = item.as_str() else {
                        return Err("invalid eventIds".into());
                    };
                    ids.push(id.to_owned());
                }
                Some(ids)
            }
            Some(Value::Null) | None => None,
            _ => return Err("invalid eventIds".into()),
        }
    } else {
        None
    };

    let select_all = "SELECT idx,step_type,status,step_payload FROM steps";
    let read_result = || -> rusqlite::Result<Vec<DecodedStep>> {
        let Some(target_turns) = turns else {
            return query_steps(&db, &format!("{select_all} ORDER BY idx"), []);
        };
        let mut bound_stmt = db.prepare(
            "SELECT idx FROM steps WHERE step_type=14 ORDER BY idx DESC LIMIT 2 OFFSET ?1",
        )?;
        let bounds = bound_stmt
            .query_map([(target_turns - 1) as i64], |r| r.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if bounds.len() < 2 {
            return query_steps(&db, &format!("{select_all} ORDER BY idx"), []);
        }
        let first = bounds[0];
        let prior = bounds[1];
        let page_rows = query_steps(
            &db,
            &format!("{select_all} WHERE idx>=?1 ORDER BY idx"),
            [first],
        )?;
        let mut calls = query_steps(
            &db,
            &format!("{select_all} WHERE step_type=15 AND idx>=?1 AND idx<?2 ORDER BY idx"),
            (prior, first),
        )?;
        calls.extend(page_rows);
        if !check_boundary_unmatched(&calls, first) && count_visible_users(&calls) >= target_turns {
            return Ok(calls);
        }
        // Re-read the preceding turn's full rows when a call stayed unmatched or
        // empty user inputs left fewer than `target_turns` visible prompts.
        let tail_start = calls.iter().position(|s| match s {
            DecodedStep::Other { idx, .. }
            | DecodedStep::User { idx, .. }
            | DecodedStep::Assistant { idx, .. }
            | DecodedStep::Error { idx, .. } => *idx >= first,
            DecodedStep::ToolResult { result } => result.idx >= first,
        });
        let page_tail = tail_start
            .map(|pos| calls.split_off(pos))
            .unwrap_or_default();
        let mut overlap = query_steps(
            &db,
            &format!("{select_all} WHERE idx>=?1 AND idx<?2 ORDER BY idx"),
            (prior, first),
        )?;
        overlap.extend(page_tail);
        if count_visible_users(&overlap) < target_turns {
            let has_earlier = db
                .prepare("SELECT 1 FROM steps WHERE idx<?1 LIMIT 1")?
                .exists([prior])?;
            if has_earlier {
                return query_steps(&db, &format!("{select_all} ORDER BY idx"), []);
            }
        }
        Ok(overlap)
    };

    if project && !recent_search {
        if let Some(ids) = event_ids.as_deref() {
            if let Some(selected) = read_selected_events(
                &db,
                select_all,
                &format!("agy-dt-{session}"),
                &format!("agy-dt-{session}:"),
                ids,
            )
            .ok()
            .flatten()
            {
                let projection = (|| -> rusqlite::Result<(Vec<Value>, bool, String)> {
                    let background_active = if selected.includes_last {
                        agy_desktop_events::last_segment_background_active(&selected.steps)
                    } else {
                        global_last_segment_background_active(&db, select_all)?
                    };
                    let status = if base_status == "idle" && background_active {
                        "running".to_owned()
                    } else {
                        base_status.clone()
                    };
                    let mut events = agy_desktop_events::build_events_selected(
                        &thread_id,
                        &session,
                        &selected.steps,
                        &status,
                        &selected.extra_results,
                        &selected.preconsumed,
                        selected.includes_last,
                    );
                    let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
                    events.retain(|event| {
                        event
                            .get("eventId")
                            .and_then(Value::as_str)
                            .is_some_and(|id| wanted.contains(id))
                    });
                    Ok((events, background_active, status))
                })();
                if let Ok((mut events, background_active, status)) = projection {
                    apply_event_count(&mut events, input["count"].as_i64());
                    return Ok(projected_output(
                        model,
                        events,
                        status,
                        background_active,
                        summary_out,
                        model_revision,
                        model_unchanged,
                    ));
                }
            }
        }
    }

    let steps = read_result().unwrap_or_default();
    if !project {
        let json_steps: Vec<Value> = steps.iter().map(DecodedStep::to_json).collect();
        return Ok(json!({
            "model": model,
            "steps": json_steps,
            "modelRevision": model_revision,
            "modelUnchanged": model_unchanged,
        }));
    }

    let background_active = agy_desktop_events::last_segment_background_active(&steps);
    let status = if base_status == "idle" && background_active {
        "running".to_owned()
    } else {
        base_status
    };
    let mut events = if recent_search {
        agy_desktop_events::build_recent_search_events(&thread_id, &session, &steps, &status)
    } else {
        agy_desktop_events::build_events(&thread_id, &session, &steps, &status)
    };
    if recent_search {
        const RECENT_SEARCH_LIMIT: usize = 200;
        if events.len() > RECENT_SEARCH_LIMIT {
            let drop = events.len() - RECENT_SEARCH_LIMIT;
            events.drain(..drop);
        }
    } else if let Some(ids) = event_ids.as_deref() {
        let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
        events.retain(|event| {
            event
                .get("eventId")
                .and_then(Value::as_str)
                .is_some_and(|id| wanted.contains(id))
        });
    }
    apply_event_count(&mut events, input["count"].as_i64());
    Ok(projected_output(
        model,
        events,
        status,
        background_active,
        summary_out,
        model_revision,
        model_unchanged,
    ))
}
