use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

#[path = "../activity.rs"]
mod activity;
#[path = "../agent_turns.rs"]
mod agent_turns;
#[path = "../agy_desktop_index.rs"]
mod agy_desktop_index;
#[path = "../agy_desktop_steps.rs"]
mod agy_desktop_steps;
#[path = "../js_value.rs"]
mod js_value;
#[path = "../agy_turn_result.rs"]
mod agy_turn_result;
#[path = "../agy_models.rs"]
mod agy_models;
#[path = "../agy_status.rs"]
mod agy_status;
#[path = "../agy_windows.rs"]
mod agy_windows;
#[path = "../agy_session_tokens.rs"]
mod agy_session_tokens;
#[path = "../approval.rs"]
mod approval;
#[path = "../archive_cache.rs"]
mod archive_cache;
#[path = "../batch_header.rs"]
mod batch_header;
#[path = "../batch_members.rs"]
mod batch_members;
#[path = "../catalog.rs"]
mod catalog;
#[path = "../claude.rs"]
mod claude;
#[path = "../codex_automations.rs"]
mod codex_automations;
#[path = "../codex_goal.rs"]
mod codex_goal;
#[path = "../claude_desktop.rs"]
mod claude_desktop;
#[path = "../collaboration_read.rs"]
mod collaboration_read;
#[path = "../desktop_index.rs"]
mod desktop_index;
#[path = "../dispatch_metrics.rs"]
mod dispatch_metrics;
#[path = "../deepseek.rs"]
mod deepseek;
#[path = "../dsh_inventory.rs"]
mod dsh_inventory;
#[path = "../host_revision.rs"]
mod host_revision;
#[path = "../event_details.rs"]
mod event_details;
#[path = "../terminal_history.rs"]
mod terminal_history;
#[path = "../followup_owner.rs"]
mod followup_owner;
#[path = "../history.rs"]
mod history;
#[path = "../rollout_archive.rs"]
mod rollout_archive;
#[path = "../huddle_batches.rs"]
mod huddle_batches;
#[path = "../huddle_bus.rs"]
mod huddle_bus;
#[path = "../huddle_delivery.rs"]
mod huddle_delivery;
#[path = "../huddle_conversations.rs"]
mod huddle_conversations;
#[path = "../zcode_sqlite.rs"]
mod zcode_sqlite;
#[path = "../legacy_links.rs"]
mod legacy_links;
#[path = "../handoff_continue.rs"]
mod handoff_continue;
#[path = "../channels_store.rs"]
mod channels_store;
#[path = "../opencode.rs"]
mod opencode;
#[allow(dead_code)]
#[path = "../peer_proofs.rs"]
mod peer_proofs;
#[path = "../pi_branch_entries.rs"]
mod pi_branch_entries;
#[path = "../pi_session_read.rs"]
mod pi_session_read;
#[path = "../pi_tokens.rs"]
mod pi_tokens;
#[path = "../promotion_deps.rs"]
mod promotion_deps;
#[path = "../promotion_rows.rs"]
mod promotion_rows;
#[path = "../quota_trend.rs"]
mod quota_trend;
#[path = "../mobile_statistics.rs"]
mod mobile_statistics;
#[path = "../retention_inventory.rs"]
mod retention_inventory;
#[path = "../ledger_family.rs"]
mod ledger_family;
#[path = "../scheduler.rs"]
mod scheduler;
#[path = "../sidebar_family.rs"]
mod sidebar_family;
#[path = "../sidebar_state.rs"]
mod sidebar_state;
#[path = "../speed.rs"]
mod speed;
#[path = "../state_snapshot.rs"]
mod state_snapshot;
#[path = "../stored_history.rs"]
mod stored_history;
#[path = "../task_index.rs"]
mod task_index;
#[path = "../task_notices.rs"]
mod task_notices;
#[path = "../task_listing.rs"]
mod task_listing;
#[path = "../task_peers.rs"]
mod task_peers;
#[path = "../task_grants_read.rs"]
mod task_grants_read;
#[path = "../task_pool.rs"]
mod task_pool;
#[path = "../task_promotion.rs"]
mod task_promotion;
#[path = "../task_queue.rs"]
mod task_queue;
#[path = "../task_tally.rs"]
mod task_tally;
#[path = "../iso_timestamp.rs"]
mod iso_timestamp;
#[path = "../thread_index.rs"]
mod thread_index;
#[path = "../thread_summary.rs"]
mod thread_summary;
#[path = "../upload_files.rs"]
mod upload_files;
#[path = "../upload_list.rs"]
mod upload_list;
#[path = "../upload_refs.rs"]
mod upload_refs;
#[path = "../workspace_directory.rs"]
mod workspace_directory;
#[path = "../project_roots.rs"]
mod project_roots;
#[path = "../workspace_diff.rs"]
mod workspace_diff;
#[path = "../external_usage_scan.rs"]
mod external_usage_scan;
#[path = "../external_usage_summary.rs"]
mod external_usage_summary;
#[path = "../external_usage_speed.rs"]
mod external_usage_speed;
#[path = "../research_and_opencode_activity.rs"]
mod research_and_opencode_activity;
#[path = "../codex_analytics_summary.rs"]
mod codex_analytics_summary;
#[path = "../usage.rs"]
mod usage;
#[path = "../usage_calendar.rs"]
mod usage_calendar;
#[path = "../workflow_dag_read.rs"]
mod workflow_dag_read;
#[path = "../zcode.rs"]
mod zcode;
#[path = "../zcode_tokens.rs"]
mod zcode_tokens;

// Version the snapshot by the main database and its WAL sidecar: Codex may
// commit goals into WAL pages without touching the main file, and may replace
// the database on Windows between refreshes. Fresh read-only handles keep that
// replacement safe; unchanged polls only compare file metadata.
fn goal_file_part(path: &str) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!("{}:{modified}:{created}", meta.len()))
}

fn goal_db_version(file: &str) -> Option<String> {
    let main = goal_file_part(file)?;
    let wal = goal_file_part(&format!("{file}-wal")).unwrap_or_default();
    Some(format!("{file}|{main}|{wal}"))
}

// One last stable snapshot on this reader, never an open SQLite handle.
// Only clients holding exactly this base can apply a delta. A restarted
// worker or an invalidated editor receives a complete snapshot instead.
thread_local! {
    static LAST_GOALS: std::cell::RefCell<Option<(String, Vec<Value>)>> = const { std::cell::RefCell::new(None) };
}

fn goal_changes(version: String, goals: Vec<Value>, known: Option<&str>) -> Value {
    LAST_GOALS.with(|slot| {
        let mut cache = slot.borrow_mut();
        let previous = cache
            .as_ref()
            .filter(|(base, _)| Some(base.as_str()) == known);
        let reply = if let Some((base, old)) = previous {
            let mut remaining: std::collections::HashMap<_, _> = old
                .iter()
                .map(|row| (row[0].as_str().unwrap(), &row[1]))
                .collect();
            let mut changes = Vec::new();
            for row in &goals {
                let id = row[0].as_str().unwrap();
                let prior = remaining.remove(id);
                if prior == Some(&row[1]) {
                    continue;
                }
                let mut changed = row.clone();
                // Token and elapsed-time updates need not resend a long objective.
                if prior.is_some_and(|p| p["objective"] == row[1]["objective"]) {
                    changed[1].as_object_mut().unwrap().remove("objective");
                }
                changes.push(changed);
            }
            if changes.is_empty() && remaining.is_empty() {
                json!({"version": version, "unchanged": true})
            } else {
                json!({"version":version, "base":base, "goals":changes,
                       "removed":remaining.keys().collect::<Vec<_>>()})
            }
        } else {
            json!({"version":version,"goals":goals})
        };
        *cache = Some((version, goals));
        reply
    })
}

// Keep goal reads off the transcript queue. A fresh read-only handle lets
// Codex replace the database on Windows between refreshes.
fn codex_goals(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("bad file")?;
    let before = goal_db_version(file).ok_or("goals unavailable")?;
    // An editor checks just its thread against the committed objective. Usage
    // counters change on every turn and must not invalidate a text edit.
    let id = input["threadId"].as_str();
    let known = input["knownVersion"]
        .as_str()
        .filter(|value| !value.is_empty());
    if id.is_none() && known == Some(before.as_str()) {
        return Ok(json!({"version": before, "unchanged": true}));
    }
    let db = codex_goal::open(file)?;
    let goals = codex_goal::query(&db, id)?;
    let after = goal_db_version(file).ok_or("goals unavailable")?;
    let version = (after == before).then_some(before);
    if id.is_none() && input["delta"] == true {
        if let Some(stable) = version {
            return Ok(goal_changes(stable, goals, known));
        }
    }
    Ok(json!({"version": version, "goals": goals}))
}

fn task_rows(
    input: &Value,
    op: &str,
    emit: &mut dyn FnMut(Value) -> Result<(), String>,
) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing task database")?;
    let mut db =
        rusqlite::Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::from_millis(1500))
        .map_err(|e| e.to_string())?;
    let tx = db.transaction().map_err(|e| e.to_string())?;
    if op == "task_batch" {
        let id = input["batchId"].as_str().ok_or("missing batch")?;
        let parent = input["parentId"].as_str().ok_or("missing parent")?;
        let Some(mut header) = batch_header::read(
            &tx,
            id,
            parent,
            input["plan"] == true,
            input["knownVersion"].as_str(),
        )?
        else {
            return Ok(json!({"missing":true}));
        };
        let mode = header["mode"].as_str().ok_or("missing batch mode")?;
        batch_members::read(&tx, id, parent, mode, &mut |mut member| {
            // Decode just once off the JS thread. Large results are sent as
            // row data, not JSON strings containing a second encoded object.
            if let Some(raw) = member["completion"].as_str().filter(|s| !s.is_empty()) {
                let mut decoded = serde_json::from_str::<Value>(raw).unwrap_or(Value::Null);
                let mut completion = json!({"state":decoded["state"].as_str().filter(|s|!s.is_empty()).unwrap_or("unknown")});
                for field in ["result", "error"] {
                    if decoded[field].is_string() {
                        completion[field] = decoded[field].take();
                    }
                }
                member["completion"] = completion;
            } else if member.get("completion").is_some() {
                member["completion"] = Value::Null;
            }
            emit(Value::Array(vec![Value::from("member"), member]))
        })?;
        if mode == "full" {
            // Member positions and pool counts belong to the same WAL snapshot.
            let pool = task_pool::run(&tx, input, &mut |row| {
                emit(Value::Array(vec![Value::from("queue"), row]))
            })?;
            header["pool"] = pool;
            if let Some(members) = header
                .get_mut("receipt")
                .and_then(|r| r.get_mut("members"))
                .and_then(Value::as_array_mut)
            {
                for row in members.drain(..) {
                    emit(Value::Array(vec![Value::from("receipt"), row]))?;
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(header);
    }
    if op == "task_notices" {
        let result = task_notices::run(&tx,input).map_err(|e|e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(result);
    }
    if op == "task_pool" {
        let result = task_pool::run(&tx, input, emit)?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(result);
    }
    if op == "task_promotion" {
        let result = task_promotion::run(&tx, input, emit)?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(result);
    }
    if op == "dispatch_metrics" {
        dispatch_metrics::run(&tx, input, emit)?;
    } else if op == "task_index" {
        task_index::run(&tx, input, emit)?;
    } else {
        let mut project = task_peers::projector(&tx)?;
        task_listing::run(&tx, input, &mut |mut row| {
            let latest = &row["latest"];
            let has_peer = latest["hasPeer"] == 1 || latest["hasPeer"] == true;
            let has_remote = latest["hasRemote"] == 1 || latest["hasRemote"] == true;
            if has_peer || has_remote {
                let id = row["task"]["id"].as_str().ok_or("missing task id")?;
                row["mail"] = project(id, has_peer, has_remote)?;
            }
            emit(row)
        })?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!([]))
}

fn dispatch(req: &Value) -> Result<Value, String> {
    let input = &req["input"];
    match req["op"].as_str() {
        Some("agy_desktop_index") => agy_desktop_index::index(input, false),
        Some("agy_desktop_stamp") => agy_desktop_index::index(input, true),
        Some("agy_desktop_summary") => agy_desktop_index::summary(input),
        Some("agy_desktop_steps") => agy_desktop_steps::run(input),
        Some("agy_turn_result") => agy_turn_result::run(input),
        Some("agy_models") => agy_models::run(input),
        Some("agy_status") => agy_status::run(input),
        Some("agy_page_stamp") => agy_models::page_stamp(input),
        Some("agy_inventory") => agy_models::inventory(input),
        Some("agy_windows") => agy_windows::run(input),
        Some("agy_session_tokens") => agy_session_tokens::run(input),
        Some("history") => history::run(input),
        Some("collaboration_read") => collaboration_read::run(input),
        Some("workflow_dag_read") => workflow_dag_read::run(input),
        Some("huddle_batches") => huddle_batches::run(input),
        Some("huddle_bus") => huddle_bus::run(input),
        Some("huddle_delivery") => huddle_delivery::run(input),
        Some("huddle_conversations") => huddle_conversations::run(input),
        Some("desktop_archived") => desktop_index::archived(input),
        Some("desktop_sections") => desktop_index::sections(input),
        Some("desktop_pinned") => desktop_index::pinned(input),
        Some("desktop_sidebar") => desktop_index::sidebar(input),
        Some("desktop_threads") => desktop_index::threads(input),
        Some("desktop_usage_relations") => desktop_index::usage_relations(input),
        Some("codex_goals") => codex_goals(input),
        Some("agent_turns") => agent_turns::run(input),
        Some("stored_history") => stored_history::read(input),
        Some("retention_inventory") => retention_inventory::read(input),
        Some("archive_cache") => archive_cache::read(input),
        Some("thread_summary") => thread_summary::run(input),
        Some("workspace_directory") => workspace_directory::run(input),
        Some("project_roots") => project_roots::run(input),
        Some("workspace_diff") if input["kind"] == "dag_diff" && input["studioLeases"].is_array() => {
            workflow_dag_read::studio_diff(input, workspace_diff::run(input)?)
        }
        Some("workspace_diff") => workspace_diff::run(input),
        Some("event_details") => event_details::details(input),
        Some("event_search") => event_details::search(input),
        Some("terminal_history") => terminal_history::run(input),
        Some("state_archives") => state_snapshot::archives(input),
        Some("usage_meta") => state_snapshot::usage_meta(input),
        Some("pi_tokens") => pi_tokens::run(input),
        Some("pi_session_read") => pi_session_read::run(input),
        Some("zcode_tokens") => zcode_tokens::run(input),
        Some("usage") => usage::run(input),
        Some("archives") => usage::archives(input),
        Some("completion") => usage::completion(input),
        Some("usage_files") => usage::usage_files(input),
        Some("speed") => speed::run(input),
        Some("approval") => approval::run(input),
        Some("catalog" | "quota") => catalog::run(input),
        Some("cli_paths") => catalog::cli_paths(input),
        Some("dsh_inventory") => dsh_inventory::run(input),
        Some("deepseek_session") => deepseek::read_session(input),
        Some("opencode") => opencode::run(input),
        Some("claude") => claude::run(input),
        Some("claude_desktop_index") => claude_desktop::index(input),
        Some("claude_desktop_events") => claude_desktop::events(input),
        Some("session_files") => thread_index::inventory(input),
        Some("thread_index") => thread_index::run(input),
        Some("calendar") => usage_calendar::run(input),
        Some("external_usage_summary") => external_usage_summary::run(input),
        Some("external_usage_scan") => external_usage_scan::run(input),
        Some("external_usage_speed") => external_usage_speed::run(input),
        Some("research_and_opencode_activity") => research_and_opencode_activity::run(input),
        Some("codex_analytics_summary") => codex_analytics_summary::run(input),
        Some("activity") => activity::run(input),
        Some("quota_trend") => quota_trend::run(input),
        Some("mobile_statistics") => mobile_statistics::run(input),
        Some("ledger_family") => ledger_family::run(input),
        Some(op @ ("sidebar_state" | "sidebar_meta" | "task_meta" | "agent_meta_batch")) => {
            sidebar_state::run(input, op, None)
        }
        Some("sidebar_family") => sidebar_family::run(input),
        Some("scheduler") => scheduler::run(input),
        Some("runtime_revision") => host_revision::runtime_revision(input),
        Some("desktop_unread") => desktop_index::desktop_unread(input),
        Some("codex_automations") => codex_automations::run(input),
        Some("pi_usage_total") => pi_tokens::usage_total(input),
        Some("peer_proof_check") => peer_proofs::check_file(input),
        Some("zcode_sqlite") => zcode_sqlite::read_run(input),
        Some("legacy_links") => legacy_links::run(input),
        Some("handoff_continue_get") => handoff_continue::read_record(input),
        Some("channels_store") => channels_store::read(input),
        Some("task_grants_read") => task_grants_read::run(input),
        _ => Err("unknown op".into()),
    }
}

// Batch large lists on the private pipe. The caller keeps chunks private until
// it sees the final successful reply, including the sidebar's other fields.
fn write_row_chunks<T>(
    out: &mut impl Write,
    id: &Value,
    produce: impl FnOnce(&mut dyn FnMut(Value) -> Result<(), String>) -> Result<T, String>,
) -> Result<T, String> {
    // Some activity pages are just a few rows but contain large tool outputs.
    // Cap both row count and byte size, and never split a UTF-8 character.
    const TARGET: usize = 512 * 1024;
    let prefix = format!("{{\"id\":{id},\"chunk\":[");
    let mut frame = Vec::new();
    let mut encoded = Vec::new();
    let mut count = 0;
    let flush = |out: &mut dyn Write, frame: &mut Vec<u8>| -> Result<(), String> {
        frame.extend_from_slice(b"]}\n");
        out.write_all(frame).map_err(|_| "pipe closed")?;
        frame.clear();
        Ok(())
    };
    let result = produce(&mut |row| {
        encoded.clear();
        serde_json::to_writer(&mut encoded, &row).map_err(|_| "invalid row")?;
        drop(row);
        if count > 0 && (count >= 256 || frame.len() + encoded.len() > TARGET) {
            flush(out, &mut frame)?;
            count = 0;
        }
        if encoded.len() + prefix.len() + 3 > 16 * 1024 * 1024 {
            let mut rest = std::str::from_utf8(&encoded).map_err(|_| "invalid row")?;
            while !rest.is_empty() {
                let mut end = rest.len().min(TARGET);
                while !rest.is_char_boundary(end) {
                    end -= 1;
                }
                let (part, more) = rest.split_at(end);
                writeln!(
                    out,
                    "{}",
                    json!({"id":id, "rowPart":part, "last":more.is_empty()})
                )
                .map_err(|_| "pipe closed")?;
                rest = more;
            }
            return Ok(());
        }
        if count == 0 {
            frame.extend_from_slice(prefix.as_bytes());
        } else {
            frame.push(b',');
        }
        frame.extend_from_slice(&encoded);
        count += 1;
        Ok(())
    })?;
    if count > 0 {
        flush(out, &mut frame)?;
    }
    Ok(result)
}

// Private pipes only. Never forward IO errors containing local paths or data.
#[path = "../mux.rs"]
mod mux;
#[path = "../mux/read.rs"]
mod mux_read;

fn handle(line: &str, mut out: &mut dyn Write) -> io::Result<()> {
    let req: Value = serde_json::from_str(line).map_err(|_| {
        eprintln!("cmc:invalid_request");
        io::Error::from(io::ErrorKind::InvalidData)
    })?;
    let id = &req["id"];
    let result = if req["op"] == "state_snapshot" {
        write_row_chunks(&mut out, id, |emit| {
            state_snapshot::run(&req["input"], emit)
        })
    } else if matches!(
        req["op"].as_str(),
        Some(
            "task_index"
                | "task_notices"
                | "task_listing"
                | "task_pool"
                | "task_batch"
                | "task_promotion"
                | "dispatch_metrics"
        )
    ) {
        write_row_chunks(&mut out, id, |emit| {
            task_rows(&req["input"], req["op"].as_str().unwrap(), emit)
        })
    } else if req["op"] == "active_followups" {
        write_row_chunks(&mut out, id, |emit| {
            state_snapshot::active_followups(&req["input"], emit)
        })
    } else if req["op"] == "upload_list" {
        write_row_chunks(&mut out, id, |emit| upload_list::run(&req["input"], emit))
    } else if req["op"] == "pi_branch_entries" {
        write_row_chunks(&mut out, id, |emit| pi_branch_entries::run(&req["input"], emit))
    } else if req["streamRows"] == true
        && matches!(
            req["op"].as_str(),
            Some("sidebar_meta" | "sidebar_state" | "task_meta" | "agent_meta_batch")
        )
    {
        write_row_chunks(&mut out, id, |emit| {
            sidebar_state::run(&req["input"], req["op"].as_str().unwrap(), Some(emit))
        })
    } else if req["streamRows"] == true && req["op"] == "external_usage_scan" {
        write_row_chunks(&mut out, id, |emit| {
            external_usage_scan::stream(&req["input"], emit)
        })
    } else if req["streamRows"] == true && req["op"] == "claude" {
        write_row_chunks(&mut out, id, |emit| claude::stream(&req["input"], emit))
    } else if req["streamRows"] == true && req["op"] == "opencode" {
        write_row_chunks(&mut out, id, |emit| opencode::stream(&req["input"], emit))
    } else if req["streamRows"] == true && req["op"] == "claude_desktop_events" {
        write_row_chunks(&mut out, id, |emit| {
            claude_desktop::events_stream(&req["input"], emit)
        })
    } else if req["streamRows"] == true
        && req["op"] == "history"
        && req["input"]["kind"] == "archive_events"
    {
        write_row_chunks(&mut out, id, |emit| {
            rollout_archive::run(&req["input"], emit)
        })
    } else if req["streamRows"] == true
        && req["op"] == "history"
        && matches!(req["input"]["kind"].as_str(), Some("image" | "lines" | "probe" | "prefix" | "forward"))
    {
        write_row_chunks(&mut out, id, |emit| {
            history::run_stream(&req["input"], emit)
        })
    } else if req["op"] == "thread_index" && req["input"]["index"].is_string() {
        write_row_chunks(&mut out, id, |emit| thread_index::stream_index(&req["input"], emit))
    } else if req["op"] == "zcode" {
        zcode::run(&req["input"], &mut |chunk| {
            writeln!(out, "{{\"id\":{id},\"chunk\":{chunk}}}").map_err(|e| e.to_string())
        })
    } else {
        dispatch(&req).and_then(|mut value| {
            if req["streamRows"] == true {
                let rows = match req["op"].as_str() {
                    Some("desktop_sidebar") => value["threads"].as_array_mut(),
                    Some("codex_goals") => value.get_mut("goals").and_then(Value::as_array_mut),
                    Some("deepseek_session") => value.get_mut("events").and_then(Value::as_array_mut),
                    Some("agy_desktop_steps") => {
                        let key = if value["events"].is_array() { "events" } else { "steps" };
                        value.get_mut(key).and_then(Value::as_array_mut)
                    }
                    Some("workspace_diff") => {
                        let key = match req["input"]["kind"].as_str() {
                            Some("list" | "dag_diff") => "files",
                            Some("history_list") => "items",
                            Some("hunks") => "hunks",
                            _ => return Ok(value),
                        };
                        value.get_mut(key).and_then(Value::as_array_mut)
                    }
                    Some("stored_history") => value.get_mut("rows").and_then(Value::as_array_mut),
                    Some(
                        "desktop_archived" | "retention_inventory" | "state_archives" | "event_details"
                        | "event_search" | "terminal_history" | "workspace_directory" | "project_roots",
                    ) => value.as_array_mut(),
                    _ => None,
                };
                if let Some(rows) = rows {
                    if rows.len() > 256
                        || matches!(
                            req["op"].as_str(),
                            Some("event_details" | "event_search" | "terminal_history" | "state_archives" | "deepseek_session" | "codex_goals" | "stored_history" | "agy_desktop_steps")
                        )
                    {
                        write_row_chunks(&mut out, id, |emit| {
                            rows.drain(..).try_for_each(emit)
                        })?;
                    }
                }
            }
            Ok(value)
        })
    };
    #[derive(serde::Serialize)]
    struct Reply<'a> {
        id: &'a Value,
        value: Value,
    }
    let reply = result.map_err(|error| match error.as_str() {
        "database is locked" | "database is busy" | "SQLITE_BUSY" => "sqlite_busy",
        _ => "read_failed",
    }).and_then(|value| serde_json::to_vec(&Reply { id, value }).map_err(|_| "encode_failed"));
    let reason = match reply {
        Ok(bytes) if bytes.len() <= 16 * 1024 * 1024 => {
            out.write_all(&bytes)?;
            out.write_all(b"\n")?;
            return out.flush();
        }
        Ok(_) => "reply_too_large",
        Err(reason) => reason,
    };
    eprintln!("cmc:{reason}");
    writeln!(out, "{}", json!({"id":id,"error":"read failed","reason":reason}))?;
    out.flush()
}

fn main() -> io::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--mux") {
        return mux_read::serve_read(handle);
    }
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        handle(&line?, &mut out)?;
    }
    Ok(())
}
