//! Read-only Huddle conversation pages. Resolve both identities and project
//! the final API page (paging, names, previews, delivery state, cursors) in
//! the same read-only SQLite snapshot.
#[path = "peer_preview.rs"]
mod peer_preview;
#[path = "huddle_conversation_view.rs"]
mod view;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rusqlite::{types::Value as SqlValue, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::{borrow::Cow, time::Duration};

const ACTIVE: &str = "(expiresAt IS NULL OR expiresAt>?) AND (grantId IS NULL OR EXISTS(SELECT 1 FROM peer_grants g WHERE g.id=peer_messages.grantId AND g.revokedAt IS NULL))";

#[derive(Clone)]
struct Participant {
    participant_id: String,
    child_id: String,
}

struct Cursor {
    created_at: String,
    id: String,
    pos: i64,
}

fn linked(db: &Connection, key: &str, child: bool) -> Result<Option<Participant>, String> {
    let sql = if child {
        "SELECT id,COALESCE(childId,'') FROM tasks WHERE childId=?"
    } else {
        "SELECT id,COALESCE(childId,'') FROM tasks WHERE id=?"
    };
    db.query_row(sql, [key], |r| {
        Ok(Participant {
            participant_id: r.get(0)?,
            child_id: r.get(1)?,
        })
    })
    .optional()
    .map_err(|_| "task lookup failed".into())
}

// Resolve a departed session from its most recent binding. For a peer, only
// the opposite side of the viewer's own rows may supply that binding.
fn historical(
    db: &Connection,
    key: &str,
    viewer: Option<&Participant>,
) -> Result<Option<Participant>, String> {
    let mut best = None;
    for (side, other) in [("sender", "target"), ("target", "sender")] {
        let mut params = Vec::new();
        let scope = if let Some(viewer) = viewer {
            format!(" AND {}", match_side(&mut params, other, viewer))
        } else {
            String::new()
        };
        params.insert(0, SqlValue::Text(key.into()));
        let bindings = if viewer.is_some_and(|p| !p.child_id.is_empty()) {
            // The viewer index is already newest-first. Match either alias in a
            // single pass instead of scanning the entire inbox for a missing alias.
            vec![format!(
                "INDEXED BY peer_history_{other} WHERE ({side}TaskId=?1 OR {side}ChildId=?1)"
            )]
        } else {
            vec![
                format!("WHERE {side}TaskId=?"),
                format!("WHERE {side}ChildId=?"),
            ]
        };
        for binding in bindings {
            let sql=format!("SELECT rowid,{side}TaskId,COALESCE({side}ChildId,'') FROM peer_messages {binding}{scope} ORDER BY rowid DESC LIMIT 1");
            let row = db
                .query_row(&sql, rusqlite::params_from_iter(&params), |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        Participant {
                            participant_id: r.get(1)?,
                            child_id: r.get(2)?,
                        },
                    ))
                })
                .optional()
                .map_err(|_| "binding lookup failed")?;
            if let Some((pos, p)) = row {
                if best.as_ref().is_none_or(|(last, _)| pos > *last) {
                    best = Some((pos, p))
                }
            }
        }
    }
    Ok(best.map(|(_, p)| p))
}

fn resolve(
    db: &Connection,
    key: &str,
    live: bool,
    has_me: bool,
    viewer: Option<&Participant>,
) -> Result<Participant, String> {
    if let Some(v) = viewer {
        if key == v.participant_id || key == v.child_id {
            return Ok(v.clone());
        }
        if let Some(p) = historical(db, key, viewer)? {
            return Ok(p);
        }
    }
    if let Some(t) = linked(db, key, false)? {
        return Ok(t);
    }
    if let Some(t) = linked(db, key, true)? {
        return Ok(t);
    }
    let direct = Participant {
        participant_id: key.into(),
        child_id: key.into(),
    };
    if live {
        return Ok(direct);
    }
    if has_me {
        let me=db.query_row("SELECT COALESCE(NULLIF(participantId,''),NULLIF(agentId,''),NULLIF(sessionId,''),?1),COALESCE(sessionId,'') FROM huddle_me WHERE participantId=?1 OR sessionId=?1 OR agentId=?1 ORDER BY CASE WHEN participantId=?1 THEN 0 WHEN sessionId=?1 THEN 1 ELSE 2 END,updatedAt DESC LIMIT 1",[key],|r|Ok(Participant{participant_id:r.get(0)?,child_id:r.get(1)?})).optional().map_err(|_|"name lookup failed")?;
        if let Some(me) = me {
            if let Some(t) = linked(db, &me.participant_id, false)? {
                if !t.child_id.is_empty() {
                    return Ok(t);
                }
            }
            if !me.child_id.is_empty() {
                if let Some(t) = linked(db, &me.child_id, true)? {
                    return Ok(t);
                }
            }
            return Ok(me);
        }
    }
    if viewer.is_none() {
        if let Some(p) = historical(db, key, None)? {
            return Ok(p);
        }
    }
    Ok(direct)
}

fn cursor(input: &Value) -> Result<Option<Cursor>, String> {
    let value = match input.get("cursor") {
        None | Some(Value::Null) => return Ok(None),
        Some(v) => v,
    };
    let created_at = value["createdAt"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("bad cursor")?
        .to_owned();
    let id = value["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("bad cursor")?
        .to_owned();
    let pos = value.get("pos").and_then(Value::as_i64).unwrap_or(0);
    Ok(Some(Cursor {
        created_at,
        id,
        pos,
    }))
}

fn match_side(params: &mut Vec<SqlValue>, side: &str, p: &Participant) -> String {
    params.push(SqlValue::Text(p.participant_id.clone()));
    if p.child_id.is_empty() {
        format!("{side}TaskId=?")
    } else {
        params.push(SqlValue::Text(p.child_id.clone()));
        format!("{side}TaskId=? AND {side}ChildId=?")
    }
}

fn huddle_me_exists(db: &Connection) -> Result<bool, String> {
    let mut stmt = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='huddle_me'")
        .map_err(|_| "query failed")?;
    let mut cursor = stmt.query([]).map_err(|_| "query failed")?;
    Ok(cursor.next().map_err(|_| "read failed")?.is_some())
}

#[derive(Serialize)]
struct PeerCursor<'a> {
    c: &'a str,
    i: &'a str,
}

#[derive(Serialize)]
struct MessageCursor<'a> {
    c: &'a str,
    r: i64,
    i: &'a str,
}

struct RawContact {
    peer_id: String,
    peer_child_id: Option<String>,
    text: String,
    created_at: String,
    cnt: i64,
    me_name: Option<String>,
    task_id: Option<String>,
    task_name: Option<String>,
    task_model: Option<String>,
    task_dispatch: Option<String>,
    linked_task_id: Option<String>,
    linked_task_name: Option<String>,
    linked_dispatch: Option<String>,
}

struct RawMessage {
    pos: i64,
    id: String,
    sender_task_id: String,
    text: String,
    created_at: String,
    kind: Option<String>,
    state: String,
    reply_to: Option<String>,
    processed_at: Option<String>,
    replied_at: Option<String>,
    read_at: Option<String>,
    injected_at: Option<String>,
    expires_at: Option<String>,
    replaced_by: Option<String>,
}

fn encode_cursor<T: Serialize>(cursor: &T) -> Result<String, String> {
    let bytes = serde_json::to_vec(cursor).map_err(|_| "cursor encode failed")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn dispatch_command_text(raw: Option<&str>) -> Cow<'_, str> {
    let Some(raw) = raw.filter(|s| !s.is_empty()) else {
        return Cow::Borrowed("");
    };
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Object(map)) => match map.get("text").and_then(Value::as_str) {
            Some(text) => Cow::Owned(text.to_owned()),
            None => Cow::Borrowed(""),
        },
        Ok(_) => Cow::Borrowed(""),
        Err(_) => Cow::Borrowed(raw),
    }
}

pub(super) fn derived_name_from_row(raw_name: Option<&str>, dispatch: Option<&str>) -> Option<String> {
    if let Some(cleaned) = view::clean_task_display_name(raw_name) {
        return Some(cleaned);
    }
    let command = dispatch_command_text(dispatch);
    if command.is_empty() {
        return None;
    }
    let derived = view::derive_task_name(&command, 80);
    (!derived.is_empty()).then_some(derived)
}

fn insert_non_empty(map: &mut Map<String, Value>, key: &str, value: Option<String>) {
    if let Some(v) = value.filter(|s| !s.is_empty()) {
        map.insert(key.into(), Value::String(v));
    }
}

fn query_messages(
    db: &Connection,
    sql: &str,
    params: Vec<SqlValue>,
    viewer_id: &str,
    now: &str,
    limit: usize,
) -> Result<Value, String> {
    let mut stmt = db.prepare(sql).map_err(|_| "query failed")?;
    let mut rows = stmt
        .query_map(rusqlite::params_from_iter(params), |r| {
            Ok(RawMessage {
                pos: r.get(0)?,
                id: r.get(1)?,
                sender_task_id: r.get(2)?,
                text: r.get(3)?,
                created_at: r.get(4)?,
                kind: r.get(5)?,
                state: r.get(6)?,
                reply_to: r.get(7)?,
                processed_at: r.get(8)?,
                replied_at: r.get(9)?,
                read_at: r.get(10)?,
                injected_at: r.get(11)?,
                expires_at: r.get(12)?,
                replaced_by: r.get(13)?,
            })
        })
        .map_err(|_| "query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "read failed")?;
    let has_more = rows.len() > limit;
    if has_more {
        rows.truncate(limit);
    }
    // Latest page first in SQL, then reversed so the page reads ascending;
    // the cursor anchors on the oldest row of this page for older paging.
    let next_cursor = if has_more {
        rows.last()
            .map(|last| {
                encode_cursor(&MessageCursor {
                    c: &last.created_at,
                    r: last.pos,
                    i: &last.id,
                })
            })
            .transpose()?
    } else {
        None
    };
    rows.reverse();
    let messages = rows
        .into_iter()
        .map(|row| {
            let direction = if row.sender_task_id == viewer_id {
                "outgoing"
            } else {
                "incoming"
            };
            let text = if view::is_gemini_remote(&row.sender_task_id) {
                peer_preview::legacy_external_body(&row.text)
            } else {
                &row.text
            };
            let delivery = if row.replaced_by.is_some() {
                "replaced"
            } else {
                view::delivery_state(
                    &row.state,
                    row.replied_at.as_deref(),
                    row.processed_at.as_deref(),
                    row.injected_at.as_deref(),
                    row.expires_at.as_deref(),
                    now,
                )
            }
            .to_owned();
            let mut item = Map::new();
            item.insert("id".into(), Value::String(row.id));
            item.insert("direction".into(), Value::String(direction.into()));
            item.insert("text".into(), Value::String(text.to_owned()));
            item.insert("createdAt".into(), Value::String(row.created_at));
            item.insert(
                "kind".into(),
                Value::String(view::message_kind(row.kind.as_deref()).into()),
            );
            item.insert("state".into(), Value::String(row.state));
            item.insert("deliveryState".into(), Value::String(delivery));
            insert_non_empty(&mut item, "processedAt", row.processed_at);
            insert_non_empty(&mut item, "repliedAt", row.replied_at);
            insert_non_empty(&mut item, "readAt", row.read_at);
            insert_non_empty(&mut item, "injectedAt", row.injected_at);
            insert_non_empty(&mut item, "replyTo", row.reply_to);
            Value::Object(item)
        })
        .collect::<Vec<_>>();
    let mut result = Map::new();
    result.insert("messages".into(), Value::Array(messages));
    if let Some(next) = next_cursor {
        result.insert("nextCursor".into(), Value::String(next));
    }
    Ok(Value::Object(result))
}

fn query_peers(
    db: &Connection,
    sql: &str,
    params: Vec<SqlValue>,
    limit: usize,
) -> Result<Value, String> {
    let mut stmt = db.prepare(sql).map_err(|_| "query failed")?;
    let mut rows = stmt
        .query_map(rusqlite::params_from_iter(params), |r| {
            Ok(RawContact {
                peer_id: r.get(0)?,
                peer_child_id: r.get(1)?,
                text: r.get(2)?,
                created_at: r.get(3)?,
                cnt: r.get(4)?,
                me_name: r.get(5)?,
                task_id: r.get(6)?,
                task_name: r.get(7)?,
                task_model: r.get(8)?,
                task_dispatch: r.get(9)?,
                linked_task_id: r.get(10)?,
                linked_task_name: r.get(11)?,
                linked_dispatch: r.get(12)?,
            })
        })
        .map_err(|_| "query failed")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "read failed")?;
    let has_more = rows.len() > limit;
    if has_more {
        rows.truncate(limit);
    }
    let next_cursor = if has_more {
        rows.last()
            .map(|last| {
                encode_cursor(&PeerCursor {
                    c: &last.created_at,
                    i: &last.peer_id,
                })
            })
            .transpose()?
    } else {
        None
    };
    let mut peers = Vec::with_capacity(rows.len());
    let mut unresolved_peers = Vec::new();
    let mut thread_candidates = Vec::new();
    for (index, row) in rows.into_iter().enumerate() {
        let preview_input = view::legacy_external_preview_input(
            &row.peer_id,
            &row.text,
            peer_preview::GEMINI_EXTERNAL_PREFIX,
        );
        let preview = peer_preview::preview(preview_input);
        let fallback = row
            .task_model
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("未命名会话");
        let name = if let Some(static_name) = view::static_peer_name(&row.peer_id) {
            static_name.to_owned()
        } else if let Some(me_name) = view::clean_task_display_name(row.me_name.as_deref()) {
            me_name
        } else if let Some(task_name) =
            row.task_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|_| {
                    derived_name_from_row(row.task_name.as_deref(), row.task_dispatch.as_deref())
                })
        {
            task_name
        } else if let Some(child_id) = row.peer_child_id.as_deref().filter(|s| !s.is_empty()) {
            if let Some(linked_name) = row
                .linked_task_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .and_then(|_| {
                    derived_name_from_row(
                        row.linked_task_name.as_deref(),
                        row.linked_dispatch.as_deref(),
                    )
                })
            {
                linked_name
            } else {
                // Defer only live session name/model lookup to TS; keep fallback in place.
                unresolved_peers.push(json!({"index": index, "childId": child_id}));
                fallback.to_owned()
            }
        } else {
            fallback.to_owned()
        };
        // Keep the internal binding separate from peerId. The host still
        // checks visibility and project access on the current sidebar.
        if view::static_peer_name(&row.peer_id).is_none() {
            if let Some(child) = row.peer_child_id.as_deref().filter(|s| !s.is_empty()) {
                if row.task_id.is_none() || row.task_id == row.linked_task_id {
                    thread_candidates.push(json!({"index":index,"childId":child}));
                }
            }
        }
        peers.push(json!({
            "peerId": row.peer_id,
            "name": name,
            "preview": preview,
            "createdAt": row.created_at,
            "count": row.cnt,
        }));
    }
    let mut result = Map::new();
    result.insert("peers".into(), Value::Array(peers));
    if !thread_candidates.is_empty() {
        result.insert("threadCandidates".into(), Value::Array(thread_candidates));
    }
    if let Some(next) = next_cursor {
        result.insert("nextCursor".into(), Value::String(next));
    }
    if !unresolved_peers.is_empty() {
        result.insert("unresolvedPeers".into(), Value::Array(unresolved_peers));
    }
    Ok(Value::Object(result))
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing database")?;
    let limit = input["limit"]
        .as_i64()
        .ok_or("missing limit")?
        .clamp(1, 100);
    let session = input["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("missing session")?;
    let page_cursor = cursor(input)?;
    let mut conn = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "open failed")?;
    conn.busy_timeout(Duration::from_millis(100))
        .map_err(|_| "busy")?;
    let db = conn.transaction().map_err(|_| "snapshot failed")?;
    let has_me = huddle_me_exists(&db)?;
    let now: String = db
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
            r.get(0)
        })
        .map_err(|_| "clock failed")?;
    let viewer = resolve(&db, session, input["viewerLive"] == true, has_me, None)?;
    if let Some(key) = input["peerId"].as_str().filter(|s| !s.is_empty()) {
        let peer = resolve(&db, key, input["peerLive"] == true, has_me, Some(&viewer))?;
        if peer.participant_id == viewer.participant_id {
            return Ok(json!({"messages": []}));
        }
        let mut params = Vec::new();
        let mut branches = Vec::new();
        for (from, to) in [(&viewer, &peer), (&peer, &viewer)] {
            let sender = match_side(&mut params, "sender", from);
            let target = match_side(&mut params, "target", to);
            params.push(SqlValue::Text(now.to_owned()));
            let mut older = "";
            if let Some(c) = &page_cursor {
                older = " AND (createdAt,rowid)<(?,?)";
                params.push(SqlValue::Text(c.created_at.clone()));
                params.push(SqlValue::Integer(c.pos));
            }
            params.push(SqlValue::Integer(limit + 1));
            branches.push(format!("SELECT * FROM (SELECT rowid AS pos,createdAt FROM peer_messages INDEXED BY peer_messages_sender WHERE {sender} AND {target} AND {ACTIVE}{older} ORDER BY createdAt DESC,rowid DESC LIMIT ?)"));
        }
        let union = branches.join(" UNION ALL ");
        params.push(SqlValue::Integer(limit + 1));
        let sql = format!(
            "WITH page AS MATERIALIZED ({union} ORDER BY createdAt DESC,pos DESC LIMIT ?)
             SELECT page.pos,m.id,m.senderTaskId,m.text,m.createdAt,m.kind,m.state,m.replyTo,m.processedAt,m.repliedAt,m.readAt,m.injectedAt,m.expiresAt,m.replacedBy
             FROM page JOIN peer_messages m ON m.rowid=page.pos ORDER BY page.createdAt DESC,page.pos DESC"
        );
        return query_messages(
            &db,
            &sql,
            params,
            &viewer.participant_id,
            &now,
            limit as usize,
        );
    }
    let peer_expr = "CASE WHEN senderTaskId=? THEN targetTaskId ELSE senderTaskId END";
    let child_expr = "CASE WHEN senderTaskId=? THEN targetChildId ELSE senderChildId END";
    let vp = SqlValue::Text(viewer.participant_id.clone());
    let (viewer_sql, viewer_params): (&str, Vec<SqlValue>) = if viewer.child_id.is_empty() {
        (
            "((senderTaskId=?) OR (targetTaskId=?))",
            vec![vp.clone(), vp.clone()],
        )
    } else {
        let vc = SqlValue::Text(viewer.child_id.clone());
        (
            "((senderTaskId=? AND senderChildId=?) OR (targetTaskId=? AND targetChildId=?))",
            vec![vp.clone(), vc.clone(), vp.clone(), vc],
        )
    };
    let mut params: Vec<SqlValue> = vec![vp.clone(); 4];
    params.extend(viewer_params);
    params.push(SqlValue::Text(now.to_owned()));
    params.push(vp.clone());
    params.push(vp);
    let mut outer = "";
    if let Some(c) = &page_cursor {
        outer = " AND (vis.createdAt<? OR (vis.createdAt=? AND vis.peerId<?))";
        params.push(SqlValue::Text(c.created_at.clone()));
        params.push(SqlValue::Text(c.created_at.clone()));
        params.push(SqlValue::Text(c.id.clone()));
    }
    params.push(SqlValue::Integer(limit + 1));
    // Name fields ride along in the same statement: the huddle_me self-name
    // (same ranking conversationMeRow uses), the task row by peer id, the
    // linked task by child id, and each matched task's first-round dispatch
    // text so Rust finishes naming without re-querying or shipping dispatch
    // blobs over IPC. The rank is mapped in an inner derived table first:
    // naming the outer CTE column in this subquery's ORDER BY fails on
    // bundled SQLite.
    let me_name = if has_me {
        "(SELECT name FROM (SELECT name,CASE WHEN participantId=vis.peerId THEN 0 WHEN sessionId=COALESCE(vis.peerChildId,'') THEN 1 ELSE 2 END AS rk,updatedAt FROM huddle_me WHERE participantId=vis.peerId OR sessionId=COALESCE(vis.peerChildId,'') OR agentId=vis.peerId) ORDER BY rk,updatedAt DESC LIMIT 1) AS meName"
    } else {
        "NULL AS meName"
    };
    let sql = format!(
        "WITH vis AS (SELECT {peer_expr} AS peerId,{child_expr} AS peerChildId,rowid AS pos,createdAt,ROW_NUMBER() OVER (PARTITION BY {peer_expr} ORDER BY createdAt DESC,rowid DESC) AS rn,COUNT(*) OVER (PARTITION BY {peer_expr}) AS cnt FROM peer_messages WHERE {viewer_sql} AND {ACTIVE} AND NOT (senderTaskId=? AND targetTaskId=?)), page AS MATERIALIZED (SELECT * FROM vis WHERE rn=1{outer} ORDER BY vis.createdAt DESC,vis.peerId DESC LIMIT ?) SELECT vis.peerId,vis.peerChildId,m.text,vis.createdAt,vis.cnt,{me_name},t.id AS taskId,t.name AS taskName,t.model AS taskModel,CASE WHEN t.id IS NOT NULL THEN (SELECT dispatchCommand FROM rounds WHERE taskId=t.id ORDER BY rowid ASC LIMIT 1) END AS taskDispatch,lt.id AS linkedTaskId,lt.name AS linkedTaskName,CASE WHEN lt.id IS NOT NULL THEN (SELECT dispatchCommand FROM rounds WHERE taskId=lt.id ORDER BY rowid ASC LIMIT 1) END AS linkedDispatch FROM page vis JOIN peer_messages m ON m.rowid=vis.pos LEFT JOIN tasks t ON t.id=vis.peerId LEFT JOIN tasks lt ON lt.childId=vis.peerChildId ORDER BY vis.createdAt DESC,vis.peerId DESC"
    );
    query_peers(&db, &sql, params, limit as usize)
}
