use rusqlite::{
    hooks::Wal, params, wal::CheckpointMode, Connection, ErrorCode, OpenFlags, OptionalExtension,
    Statement,
};
use serde::Deserialize;
use serde_json::{json, Number, Value};
use std::collections::HashSet;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, TrySendError};
use std::thread::{self, JoinHandle};
use std::time::Duration;

#[path = "../huddle_mail.rs"]
mod huddle_mail;
#[path = "../peer_proofs.rs"]
mod peer_proofs;
#[allow(dead_code)]
#[path = "../zcode_sqlite.rs"]
mod zcode_sqlite;
#[allow(dead_code)]
#[path = "../handoff_continue.rs"]
mod handoff_continue;
#[allow(dead_code)]
#[path = "../channels_store.rs"]
mod channels_store;
#[path = "../mux.rs"]
mod mux;
#[path = "../mux/write.rs"]
mod mux_write;

const SQL_AGENT: &str =
    "INSERT OR IGNORE INTO agent_history (event_key, thread_id, payload) VALUES (?, ?, ?)";
const SQL_CODEX: &str =
    "INSERT OR IGNORE INTO codex_live_events(event_key,thread_id,type,payload) VALUES (?,?,?,?)";
const SQL_SEED_EVENTS: &str = "SELECT thread_id,type,payload FROM events WHERE thread_id IN (SELECT value FROM json_each(?1)) AND type IN (SELECT value FROM json_each(?2)) ORDER BY seq";
const SQL_WINDOW: &str = "INSERT INTO codex_live_windows(thread_id,active,updated_seq,bytes) VALUES (?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET active=COALESCE(?,active),updated_seq=excluded.updated_seq,bytes=bytes+excluded.bytes";
const SQL_EVENT: &str = "INSERT INTO events (type, thread_id, payload) VALUES (?, ?, ?)";
const SQL_TRIM: &str =
    "DELETE FROM events WHERE seq <= (SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?)";
const SQL_CURSOR: &str = "INSERT INTO host_event_cursors(scope,host_id,seq) VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET host_id=excluded.host_id,seq=excluded.seq WHERE host_id<>excluded.host_id OR seq<excluded.seq";
use thread_marks::SQL_COMPLETION;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    kind: String,
    thread_id: Option<String>,
    payload: String,
    #[serde(default)]
    key: Option<String>,
    agent: bool,
    codex: bool,
    active: bool,
    thread_active: Option<bool>,
    #[serde(default)]
    history_only: bool,
    completed_at_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostCursor {
    scope: String,
    host_id: String,
    seq: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexSeed {
    #[serde(default)]
    candidates: Vec<String>,
    #[serde(default)]
    types: Vec<String>,
}

#[derive(Deserialize)]
struct BatchBody {
    id: Number,
    rows: Vec<Row>,
    trim: Option<i64>,
    #[serde(default)]
    cursors: Vec<HostCursor>,
    #[serde(default)]
    codex_seed: Option<CodexSeed>,
}

#[derive(Deserialize)]
struct ChunkHead {
    id: Number,
    part: u64,
    #[serde(default, rename = "final")]
    last: bool,
    #[serde(default)]
    total: Option<u64>,
    #[serde(default)]
    bytes: Option<u64>,
    #[serde(default)]
    row: Option<RowHead>,
    #[serde(default)]
    trim: Option<i64>,
    #[serde(default)]
    cursors: Vec<HostCursor>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RowHead {
    kind: String,
    thread_id: Option<String>,
    #[serde(default)]
    key: Option<String>,
    agent: bool,
    codex: bool,
    active: bool,
    thread_active: Option<bool>,
    #[serde(default)]
    history_only: bool,
    completed_at_ms: Option<i64>,
}

struct Assembly {
    id: Number,
    next_part: u64,
    payload: String,
    total: Option<u64>,
}

const MAX_EVENT_PAYLOAD_BYTES: u64 = 1_000_000_000;

enum Outcome {
    Committed(Vec<String>),
    NotCommitted { busy: bool },
    Undetermined,
}

fn is_busy(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

// Fixed categories only: never echo SQL text, paths, payloads, or bodies.
fn report_sql(err: &rusqlite::Error) {
    eprintln!(
        "cmc-write sqlite {}",
        if is_busy(err) { "busy" } else { "error" }
    );
}

fn report_tx(err: &rusqlite::Error) {
    eprintln!(
        "cmc-write sqlite {}",
        if is_busy(err) { "event_busy" } else { "tx" }
    );
}

fn rollback_if_active(conn: &Connection) -> bool {
    match conn.execute_batch("ROLLBACK") {
        Ok(()) => conn.is_autocommit(),
        Err(err) => {
            report_tx(&err);
            false
        }
    }
}

struct Statements<'a> {
    agent: rusqlite::Statement<'a>,
    codex: rusqlite::Statement<'a>,
    window: rusqlite::Statement<'a>,
    event: rusqlite::Statement<'a>,
    trim: rusqlite::Statement<'a>,
    cursor: Option<rusqlite::Statement<'a>>,
    completion: Option<rusqlite::Statement<'a>>,
    missing_windows: rusqlite::Statement<'a>,
    boundaries: Boundaries<'a>,
}

// Match CodexLiveHistory.append: a turn may resume a Goal without a new user
// message. Retain its previous turn, not the entire original Goal transcript.
struct Boundaries<'a> {
    previous: Statement<'a>,
    user_before: Statement<'a>,
    prefix_bytes: Statement<'a>,
    trim_prefix: Statement<'a>,
    deduct: Statement<'a>,
    totals: Statement<'a>,
    idle: Statement<'a>,
    delete_events: Statement<'a>,
    delete_window: Statement<'a>,
}

impl<'a> Boundaries<'a> {
    fn prepare(conn: &'a Connection) -> rusqlite::Result<Self> {
        Ok(Self {
            previous: conn.prepare("SELECT seq FROM codex_live_events WHERE thread_id=? AND type=? ORDER BY seq DESC LIMIT 1 OFFSET ?")?,
            user_before: conn.prepare("SELECT seq FROM codex_live_events WHERE thread_id=? AND type='user.message' AND seq<=? ORDER BY seq DESC LIMIT 1")?,
            prefix_bytes: conn.prepare("SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM codex_live_events WHERE thread_id=? AND seq<?")?,
            trim_prefix: conn.prepare("DELETE FROM codex_live_events WHERE thread_id=? AND seq<?")?,
            deduct: conn.prepare("UPDATE codex_live_windows SET bytes=MAX(0,bytes-?) WHERE thread_id=?")?,
            totals: conn.prepare("SELECT COALESCE(SUM(bytes),0),COUNT(*) FILTER (WHERE active=0) FROM codex_live_windows")?,
            idle: conn.prepare("SELECT thread_id,bytes FROM codex_live_windows WHERE active=0 AND thread_id<>? ORDER BY updated_seq ASC")?,
            delete_events: conn.prepare("DELETE FROM codex_live_events WHERE thread_id=?")?,
            delete_window: conn.prepare("DELETE FROM codex_live_windows WHERE thread_id=?")?,
        })
    }

    fn trim(&mut self, id: &str, kind: &str) -> rusqlite::Result<()> {
        let Some(mut start) = self
            .previous
            .query_row(params![id, kind, 1], |r| r.get::<_, i64>(0))
            .optional()?
        else {
            return Ok(());
        };
        if kind == "turn.started" {
            let prior = self
                .previous
                .query_row(params![id, kind, 2], |r| r.get::<_, i64>(0))
                .optional()?;
            let user = self
                .user_before
                .query_row(params![id, start], |r| r.get::<_, i64>(0))
                .optional()?;
            if let Some(seq) = user.filter(|seq| Some(*seq) > prior) {
                start = seq;
            }
        }
        let bytes: i64 = self
            .prefix_bytes
            .query_row(params![id, start], |r| r.get(0))?;
        if bytes > 0 {
            self.trim_prefix.execute(params![id, start])?;
            self.deduct.execute(params![bytes, id])?;
        }
        Ok(())
    }

    fn prune(&mut self, protected: &str, evicted: &mut Vec<String>) -> rusqlite::Result<()> {
        let (mut bytes, mut idle): (i64, i64) =
            self.totals.query_row([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let first = evicted.len();
        if idle > 64 || bytes > 32 * 1024 * 1024 {
            let mut rows = self.idle.query([protected])?;
            while idle > 64 || bytes > 32 * 1024 * 1024 {
                let Some(row) = rows.next()? else { break };
                evicted.push(row.get(0)?);
                bytes -= row.get::<_, i64>(1)?;
                idle -= 1;
            }
        }
        // Finish the SELECT before mutating the same table.
        for id in &evicted[first..] {
            self.delete_events.execute([id])?;
            self.delete_window.execute([id])?;
        }
        Ok(())
    }
}

fn prepare(conn: &Connection) -> rusqlite::Result<Statements<'_>> {
    Ok(Statements {
        agent: conn.prepare(SQL_AGENT)?,
        codex: conn.prepare(SQL_CODEX)?,
        window: conn.prepare(SQL_WINDOW)?,
        event: conn.prepare(SQL_EVENT)?,
        trim: conn.prepare(SQL_TRIM)?,
        cursor: None,
        completion: None,
        missing_windows: conn.prepare(
            "SELECT k.value FROM json_each(?1) k WHERE NOT EXISTS (SELECT 1 FROM codex_live_windows w WHERE w.thread_id=k.value) ORDER BY k.key",
        )?,
        boundaries: Boundaries::prepare(conn)?,
    })
}

fn append_codex(
    conn: &Connection,
    sql: &mut Statements<'_>,
    thread: &str,
    kind: &str,
    payload: &str,
    key: &str,
    row_active: bool,
    thread_active: Option<bool>,
    evicted: &mut Vec<String>,
) -> rusqlite::Result<()> {
    let changes = sql
        .codex
        .execute(params![key, thread, kind, payload])?;
    if changes != 1 {
        return Ok(());
    }
    let seq = conn.last_insert_rowid();
    let active = match kind {
        "turn.started" => Some(1),
        "turn.completed" => Some(0),
        "thread.started" => thread_active.map(i64::from),
        _ => row_active.then_some(1),
    };
    sql.window.execute(params![
        thread,
        active.unwrap_or(0),
        seq,
        payload.len() as i64,
        active
    ])?;
    if matches!(kind, "turn.started" | "user.message") {
        sql.boundaries.trim(thread, kind)?;
    }
    if matches!(
        kind,
        "turn.started" | "user.message" | "thread.started" | "turn.completed"
    ) {
        sql.boundaries.prune(thread, evicted)?;
    }
    Ok(())
}

fn missing_windows(
    sql: &mut Statements<'_>,
    candidates: &[String],
) -> rusqlite::Result<Vec<String>> {
    let encoded = serde_json::to_string(candidates).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let mut rows = sql.missing_windows.query(params![encoded])?;
    let mut missing = Vec::new();
    while let Some(row) = rows.next()? {
        missing.push(row.get(0)?);
    }
    Ok(missing)
}

fn seed_events(
    conn: &Connection,
    sql: &mut Statements<'_>,
    thread_ids: &[String],
    types: &[String],
    missing: &HashSet<String>,
    evicted: &mut Vec<String>,
) -> rusqlite::Result<()> {
    let threads = serde_json::to_string(thread_ids).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let types = serde_json::to_string(types).map_err(|_| rusqlite::Error::InvalidQuery)?;
    let mut stmt = conn.prepare(SQL_SEED_EVENTS)?;
    let mut rows = stmt.query(params![threads, types])?;
    while let Some(row) = rows.next()? {
        let row_thread: String = row.get(0)?;
        let row_type: String = row.get(1)?;
        let payload: String = row.get(2)?;
        let Ok(value) = serde_json::from_str::<Value>(&payload) else {
            continue;
        };
        let Some(object) = value.as_object() else {
            continue;
        };
        let Some(payload_thread) = object.get("threadId").and_then(Value::as_str) else {
            continue;
        };
        if payload_thread != row_thread || !missing.contains(payload_thread) {
            continue;
        }
        let Some(payload_type) = object.get("type").and_then(Value::as_str) else {
            continue;
        };
        if payload_type != row_type {
            continue;
        }
        let key = match object.get("eventId") {
            Some(Value::String(id)) if !id.is_empty() => id.as_str(),
            _ => payload.as_str(),
        };
        let thread_active = if payload_type == "thread.started" {
            object
                .get("thread")
                .and_then(Value::as_object)
                .and_then(|thread| thread.get("status"))
                .and_then(Value::as_str)
                .filter(|status| !status.is_empty())
                .map(|status| status == "running")
        } else {
            None
        };
        append_codex(
            conn,
            sql,
            payload_thread,
            payload_type,
            &payload,
            key,
            matches!(payload_type, "message.delta" | "reasoning.summary"),
            thread_active,
            evicted,
        )?;
    }
    Ok(())
}

fn process<'a>(conn: &'a Connection, sql: &mut Statements<'a>, batch: &BatchBody) -> Outcome {
    if batch.cursors.iter().any(|cursor| cursor.seq <= 0) {
        return Outcome::NotCommitted { busy: false };
    }
    // Replay-only global events may omit the thread id, but archived rows and
    // completion records cannot.
    if batch.rows.iter().any(|row| {
        row.thread_id.is_none() && (row.agent || row.codex || row.completed_at_ms.is_some())
    }) {
        return Outcome::NotCommitted { busy: false };
    }
    let seed = batch.codex_seed.as_ref();
    if let Some(seed) = seed {
        if !batch.rows.is_empty()
            || !batch.cursors.is_empty()
            || batch.trim.is_some()
            || seed.candidates.is_empty()
            || seed.types.is_empty()
            || seed.candidates.iter().any(String::is_empty)
            || seed.types.iter().any(String::is_empty)
        {
            return Outcome::NotCommitted { busy: false };
        }
    }
    if !conn.is_autocommit() {
        return Outcome::Undetermined;
    }
    if let Some(seed) = seed {
        match missing_windows(sql, &seed.candidates) {
            Ok(missing) if missing.is_empty() => return Outcome::Committed(Vec::new()),
            Ok(_) => {}
            Err(err) => {
                report_tx(&err);
                return Outcome::NotCommitted { busy: is_busy(&err) };
            }
        }
    }
    if let Err(err) = conn.execute_batch("BEGIN IMMEDIATE") {
        report_tx(&err);
        let busy = is_busy(&err);
        return if conn.is_autocommit() {
            Outcome::NotCommitted { busy }
        } else {
            Outcome::Undetermined
        };
    }

    let mut evicted = Vec::new();
    let work = (|| -> rusqlite::Result<()> {
        if let Some(seed) = seed {
            let missing = missing_windows(sql, &seed.candidates)?;
            if missing.is_empty() {
                return Ok(());
            }
            let missing_set: HashSet<String> = missing.iter().cloned().collect();
            seed_events(
                conn,
                sql,
                &missing,
                &seed.types,
                &missing_set,
                &mut evicted,
            )?;
            return Ok(());
        }
        for row in &batch.rows {
            let thread_id = row.thread_id.as_deref();
            let key = row.key.as_deref().unwrap_or(row.payload.as_str());
            if row.agent {
                sql.agent.execute(params![
                    key,
                    thread_id.unwrap_or_default(),
                    row.payload.as_str()
                ])?;
            }
            // Offline turn starts only backfill the transcript. Their cursor
            // still advances in this transaction, without a new live event.
            if row.history_only {
                continue;
            }
            if let Some(at) = row.completed_at_ms {
                let statement = match &mut sql.completion {
                    Some(stmt) => stmt,
                    None => sql.completion.insert(conn.prepare(SQL_COMPLETION)?),
                };
                statement.execute(params![thread_id.unwrap_or_default(), at])?;
            }
            if row.codex {
                append_codex(
                    conn,
                    sql,
                    thread_id.unwrap_or_default(),
                    &row.kind,
                    &row.payload,
                    key,
                    row.active,
                    row.thread_active,
                    &mut evicted,
                )?;
            }
            // Option<&str>::None binds SQL NULL, matching the local writer.
            sql.event.execute(params![
                row.kind.as_str(),
                row.thread_id.as_deref(),
                row.payload.as_str()
            ])?;
        }
        if !batch.cursors.is_empty() {
            let cursor_stmt = match &mut sql.cursor {
                Some(stmt) => stmt,
                None => sql.cursor.insert(conn.prepare(SQL_CURSOR)?),
            };
            for cursor in &batch.cursors {
                cursor_stmt.execute(params![
                    cursor.scope.as_str(),
                    cursor.host_id.as_str(),
                    cursor.seq
                ])?;
            }
        }
        if let Some(trim) = batch.trim {
            sql.trim.execute(params![trim])?;
        }
        Ok(())
    })();

    if let Err(err) = work {
        report_tx(&err);
        let busy = is_busy(&err);
        // COMMIT was not attempted: autocommit here means SQLite already
        // rolled the transaction back, so the batch is definitively absent.
        if conn.is_autocommit() {
            return Outcome::NotCommitted { busy };
        }
        return if rollback_if_active(conn) {
            Outcome::NotCommitted { busy }
        } else {
            Outcome::Undetermined
        };
    }

    match conn.execute_batch("COMMIT") {
        Ok(()) => {
            if conn.is_autocommit() {
                Outcome::Committed(evicted)
            } else {
                Outcome::Undetermined
            }
        }
        Err(err) => {
            report_tx(&err);
            let busy = is_busy(&err);
            // A failed COMMIT that already ended the transaction leaves the
            // outcome unknown; only a still-open transaction can be rolled
            // back and then confirmed absent.
            if conn.is_autocommit() || !rollback_if_active(conn) {
                Outcome::Undetermined
            } else {
                Outcome::NotCommitted { busy }
            }
        }
    }
}

fn write_ack(
    out: &mut impl Write,
    id: &Number,
    ok: bool,
    busy: bool,
    evicted: &[String],
) -> io::Result<()> {
    let reply = if ok {
        json!({"id": id, "ok": true, "evicted": evicted})
    } else {
        json!({"id": id, "ok": false, "busy": busy})
    };
    let mut bytes = serde_json::to_vec(&reply).map_err(io::Error::other)?;
    bytes.push(b'\n');
    out.write_all(&bytes)?;
    out.flush()
}

// A competing checkpoint can be busy after the event batch has committed.
fn report_checkpoint(err: &rusqlite::Error) {
    if is_busy(err) {
        eprintln!("cmc:checkpoint_busy");
    } else {
        eprintln!("cmc:checkpoint_failed");
    }
}

// SQLite normally checkpoints synchronously inside COMMIT. Keep the same
// frame threshold and PASSIVE semantics, but move the copy to a separate
// connection. At most one further pass can be pending while a pass runs.
fn background_checkpoint(conn: &mut Connection, path: &Path) -> Option<JoinHandle<()>> {
    let limit: i32 = conn
        .query_row("PRAGMA wal_autocheckpoint", [], |row| row.get(0))
        .ok()?;
    if limit <= 0 {
        return None;
    }
    // Overlapping readers can pin old frames across multiple passes. Only
    // trim surplus allocation when SQLite can safely recycle the WAL.
    conn.execute_batch("PRAGMA journal_size_limit=16777216")
        .ok()?;
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE).ok()?;
    db.busy_timeout(Duration::ZERO).ok()?;
    db.execute_batch("PRAGMA synchronous=NORMAL").ok()?;
    let (tx, rx) = sync_channel(1);
    let worker = thread::Builder::new()
        .name("wal-checkpoint".into())
        .spawn(move || {
            while rx.recv().is_ok() {
                match db.wal_checkpoint_v2(Some("main"), CheckpointMode::PASSIVE) {
                    Ok((log, copied)) if log == copied => continue,
                    Ok(_) => (),
                    Err(err) => {
                        report_checkpoint(&err);
                        if !is_busy(&err) {
                            break;
                        }
                    }
                }
                // A reader holds an older snapshot. Avoid retrying on every delta.
                thread::sleep(Duration::from_millis(50));
            }
        })
        .ok()?;
    conn.wal_hook(Some(move |wal: &mut Wal, pages: i32| {
        if pages >= limit && matches!(tx.try_send(()), Err(TrySendError::Disconnected(_))) {
            // Restore SQLite's inline behavior if the helper stopped. A
            // checkpoint error must not change the result of a committed batch.
            if let Err(err) = wal.checkpoint() {
                report_checkpoint(&err);
            }
        }
        Ok(())
    }))
    .ok()?;
    Some(worker)
}

fn run_channel(args: &[std::ffi::OsString], input: &mut dyn BufRead, out: &mut dyn Write) -> i32 {
    let mut path: Option<PathBuf> = None;
    let mut huddle = false;
    let mut proofs = false;
    let mut zcode_sync = false;
    let mut handoff = false;
    for arg in args {
        if arg.as_os_str() == "--peer-proofs" {
            if proofs || huddle || zcode_sync || handoff {return 1;}
            proofs = true;
        } else if arg.as_os_str() == "--zcode-sync" {
            if proofs || huddle || zcode_sync || handoff {return 1;}
            zcode_sync = true;
        } else if arg.as_os_str() == "--handoff-continue" {
            if proofs || huddle || zcode_sync || handoff {return 1;}
            handoff = true;
        } else if arg.as_os_str() == "--huddle" {
            if huddle || proofs || zcode_sync || handoff {
                return 1;
            }
            huddle = true;
        } else if path.is_none() {
            path = Some(PathBuf::from(arg.as_os_str()));
        } else {
            return 1;
        }
    }
    if zcode_sync {
        return zcode_sqlite::serve_sync(input, out);
    }
    if handoff {
        return handoff_continue::serve(input, out);
    }
    let Some(path) = path else {
        return 1;
    };
    // A host may mint the first proof before the gateway opens the mailbox.
    if proofs {
        return match peer_proofs::open(&path) {
            Ok(mut db) => peer_proofs::serve(&mut db, input, out),
            Err(err) => { report_sql(&err); 1 }
        };
    }
    let mut conn = match Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE) {
        Ok(conn) => conn,
        Err(err) => {
            report_sql(&err);
            return 1;
        }
    };
    // Only the event connection owns this FIFO. Spend its lock budget inside
    // SQLite so a contended batch never crosses back to the Node event loop.
    let lock_budget = if huddle { 100 } else { 3_000 };
    if let Err(err) = conn.busy_timeout(Duration::from_millis(lock_budget)) {
        report_sql(&err);
        return 1;
    }
    // Huddle peer-mail mode: an independent long-lived JSONL loop over the
    // same existing database. It keeps the database's own synchronous
    // setting and never starts the event writer's checkpoint worker.
    if huddle {
        return huddle_mail::serve(conn, input, out);
    }
    if let Err(err) =
        conn.execute_batch("PRAGMA cache_size=-65536; PRAGMA synchronous=NORMAL")
    {
        report_sql(&err);
        return 1;
    }

    let worker = background_checkpoint(&mut conn, &path);
    let code = serve(conn, input, out);
    // Dropping the writer closes the hook's channel before joining.
    if let Some(worker) = worker {
        let _ = worker.join();
    }
    code
}

fn serve(conn: Connection, input: &mut dyn BufRead, out: &mut dyn Write) -> i32 {
    let mut sql = match prepare(&conn) {
        Ok(sql) => sql,
        Err(err) => {
            report_sql(&err);
            return 1;
        }
    };
    let mut lines = input.lines();
    let mut out = io::BufWriter::new(out);
    // The caller can safely fall back until it has seen this handshake.
    if writeln!(
        out,
        "{{\"ready\":true,\"hostCursors\":true,\"agentTurns\":true,\"codexBoundaries\":true,\"codexSeed\":true,\"nullableThreadId\":true}}"
    )
    .and_then(|_| out.flush())
    .is_err()
    {
        return 1;
    }

    let mut assembly: Option<Assembly> = None;
    while let Some(line) = lines.next() {
        let line = match line {
            Ok(line) => line,
            Err(_) => {
                let _ = out.flush();
                return 1;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let batch: BatchBody = if let Some(rest) = line.strip_prefix('@') {
            // Chunked large-payload frames on this same channel: '@' + small
            // JSON head + TAB + one raw payload fragment (the payload is a
            // JSON string with no literal control characters). Any protocol
            // violation terminates the channel instead of skipping ahead:
            // the sender treats that as an uncertain write and never replays.
            let Some((head_json, fragment)) = rest.split_once('\t') else {
                return 1;
            };
            let head: ChunkHead = match serde_json::from_str(head_json) {
                Ok(head) => head,
                Err(_) => return 1,
            };
            if assembly.is_none() {
                assembly = Some(Assembly {
                    id: head.id.clone(),
                    next_part: 0,
                    payload: String::new(),
                    total: None,
                });
            }
            {
                let a = assembly.as_mut().expect("assembly just initialized");
                if a.id != head.id || a.next_part != head.part {
                    return 1;
                }
                if head.last {
                    if !fragment.is_empty()
                        || a.total.is_none()
                        || head.total != a.total
                        || a.payload.len() as u64 != a.total.unwrap_or(u64::MAX)
                    {
                        return 1;
                    }
                } else {
                    let total = match (a.total, head.total) {
                        (None, Some(total)) if total <= MAX_EVENT_PAYLOAD_BYTES => {
                            a.total = Some(total);
                            total
                        }
                        (Some(total), Some(got)) if got == total => total,
                        _ => return 1,
                    };
                    if head.bytes != Some(fragment.len() as u64)
                        || a.payload.len() as u64 + fragment.len() as u64 > total
                    {
                        return 1;
                    }
                    a.payload.push_str(fragment);
                    a.next_part += 1;
                }
            }
            if !head.last {
                let reply = json!({"id": head.id, "part": head.part, "ok": true});
                let mut bytes = match serde_json::to_vec(&reply) {
                    Ok(bytes) => bytes,
                    Err(_) => return 1,
                };
                bytes.push(b'\n');
                if out.write_all(&bytes).is_err() || out.flush().is_err() {
                    return 1;
                }
                continue;
            }
            let Some(row_head) = head.row else {
                return 1;
            };
            let a = assembly.take().expect("assembly checked above");
            BatchBody {
                id: head.id,
                rows: vec![Row {
                    kind: row_head.kind,
                    thread_id: row_head.thread_id,
                    payload: a.payload,
                    key: row_head.key,
                    agent: row_head.agent,
                    codex: row_head.codex,
                    active: row_head.active,
                    thread_active: row_head.thread_active,
                    history_only: row_head.history_only,
                    completed_at_ms: row_head.completed_at_ms,
                }],
                trim: head.trim,
                cursors: head.cursors,
                codex_seed: None,
            }
        } else {
            assembly = None;
            // Deserialize directly into rows: no intermediate JSON object tree
            // or second pass over every payload on the successful path.
            match serde_json::from_str(&line) {
                Ok(batch) => batch,
                Err(_) => {
                    // Reject malformed rows without touching the database.
                    #[derive(Deserialize)]
                    struct RequestId {
                        id: Number,
                    }
                    let Ok(request) = serde_json::from_str::<RequestId>(&line) else {
                        return 1;
                    };
                    if write_ack(&mut out, &request.id, false, false, &[]).is_err() {
                        return 1;
                    }
                    continue;
                }
            }
        };
        match process(&conn, &mut sql, &batch) {
            Outcome::Committed(evicted) => {
                if write_ack(&mut out, &batch.id, true, false, &evicted).is_err() {
                    return 1;
                }
            }
            Outcome::NotCommitted { busy } => {
                if write_ack(&mut out, &batch.id, false, busy, &[]).is_err() {
                    return 1;
                }
            }
            Outcome::Undetermined => {
                let _ = out.flush();
                return 1;
            }
        }
    }
    let _ = out.flush();
    0
}

#[path = "../admission_backoff.rs"]
mod admission_backoff;
#[path = "../admission_deps.rs"]
mod admission_deps;
#[path = "../barrier_alert.rs"]
mod barrier_alert;
#[path = "../barrier_members.rs"]
mod barrier_members;
#[path = "../barrier_receipt.rs"]
mod barrier_receipt;
#[path = "../batch_plan.rs"]
mod batch_plan;
#[path = "../batch_barrier.rs"]
mod batch_barrier;
#[path = "../device_store.rs"]
mod device_store;
#[path = "../receipt_store.rs"]
mod receipt_store;
#[path = "../notice_claim.rs"]
mod notice_claim;
#[path = "../notice_payload.rs"]
mod notice_payload;
#[path = "../notice_recovery.rs"]
mod notice_recovery;
#[path = "../notice_scan.rs"]
mod notice_scan;
#[path = "../parent_progress.rs"]
mod parent_progress;
#[path = "../progress_candidates.rs"]
mod progress_candidates;
#[path = "../progress_owner.rs"]
mod progress_owner;
#[path = "../progress_unread.rs"]
mod progress_unread;
#[path = "../promotion_deps.rs"]
mod promotion_deps;
#[path = "../promotion_rows.rs"]
mod promotion_rows;
#[path = "../scheduler.rs"]
mod scheduler;
#[path = "../submit_batch.rs"]
mod submit_batch;
#[path = "../submit_rows.rs"]
mod submit_rows;
#[path = "../task_admission.rs"]
mod task_admission;
#[path = "../task_submit.rs"]
mod task_submit;
#[path = "../task_terminal.rs"]
mod task_terminal;
#[path = "../terminal_payload.rs"]
mod terminal_payload;
#[path = "../terminal_peer.rs"]
mod terminal_peer;
#[path = "../terminal_usage.rs"]
mod terminal_usage;

#[path = "../thread_marks.rs"]
mod thread_marks;

#[path = "../followup_claim.rs"]
mod followup_claim;
#[path = "../followup_owner.rs"]
mod followup_owner;
#[path = "../followup_store.rs"]
mod followup_store;
#[path = "../sidebar_write.rs"]
mod sidebar_write;
#[path = "../upload_files.rs"]
mod upload_files;
#[path = "../upload_refs.rs"]
mod upload_refs;
#[path = "../upload_write.rs"]
mod upload_write;
#[path = "../usage_relations.rs"]
mod usage_relations;
#[path = "../usage_notifications.rs"]
mod usage_notifications;
#[path = "../quota_samples.rs"]
mod quota_samples;
#[path = "../yesterday_snapshot.rs"]
mod yesterday_snapshot;

#[derive(Deserialize)]
struct StoreRequest<T> {
    id: u64,
    input: T,
}

// Keep low-frequency metadata writes off the ordered stream and checkpoint pipe.
fn serve_store<T: serde::de::DeserializeOwned>(
    input: &mut dyn BufRead,
    out: &mut dyn Write,
    write: impl Fn(T) -> rusqlite::Result<serde_json::Value>,
) -> io::Result<()> {
    let mut out = io::BufWriter::new(out);
    for line in input.lines() {
        let request: StoreRequest<T> =
            serde_json::from_str(&line?).map_err(|_| io::ErrorKind::InvalidData)?;
        let reply = match write(request.input) {
            Ok(value) => json!({"id":request.id,"value":value}),
            Err(err) => {
                report_sql(&err);
                let mut reply = json!({"id":request.id,"value":{"status":"failed"}});
                if is_busy(&err) {
                    reply["reason"] = json!("sqlite_busy");
                }
                reply
            }
        };
        writeln!(out, "{reply}")?;
        out.flush()?;
    }
    Ok(())
}

// One frame may contain a short FIFO burst. Only like-kind notice
// updates share a commit. Never hold SQLite handles between frames.
fn serve_admission(input: &mut dyn BufRead, out: &mut dyn Write) -> io::Result<()> {
    type Entry = StoreRequest<serde_json::Value>;
    let mut out = io::BufWriter::new(out);
    for line in input.lines() {
        let line = line?;
        let requests: Vec<Entry> = if line.starts_with('[') {
            serde_json::from_str(&line).map_err(|_| io::ErrorKind::InvalidData)?
        } else {
            vec![serde_json::from_str(&line).map_err(|_| io::ErrorKind::InvalidData)?]
        };
        if requests.len() > 1
            && requests.iter().all(|r| {
                r.input["kind"] == "terminal"
                    && r.input["notice"].is_string()
                    && r.input["file"] == requests[0].input["file"]
            })
        {
            let file = requests[0].input["file"]
                .as_str()
                .ok_or(io::ErrorKind::InvalidData)?;
            let replies = match notice_claim::write_group(file, requests.iter().map(|r| &r.input))
            {
                Ok(replies) => replies,
                Err(err) => {
                    report_sql(&err);
                    vec![json!({"status":"failed"}); requests.len()]
                }
            };
            for (r, value) in requests.iter().zip(replies) {
                writeln!(out, "{}", json!({"id":r.id,"value":value}))?;
            }
            out.flush()?;
            continue;
        }
        let mut connection = None;
        let mut opened = None;
        for request in requests {
            let input = request.input;
            let result = if matches!(
                input["kind"].as_str(),
                Some("batchPlan" | "submit" | "terminal" | "barrier" | "recovery" | "progress")
            ) {
                let file = input["file"].as_str().ok_or(io::ErrorKind::InvalidData)?;
                if opened.as_deref() != Some(file) {
                    connection = match task_submit::open(file) {
                        Ok(db) => Some(db),
                        Err(err) => {
                            report_sql(&err);
                            None
                        }
                    };
                    opened = Some(file.to_owned());
                }
                match connection.as_mut() {
                    Some(db) if input["kind"] == "batchPlan" => batch_plan::read(db, &input),
                    Some(db) if input["kind"] == "progress" => parent_progress::run(db, &input),
                    Some(db) if input["kind"] == "recovery" => notice_recovery::read(db, &input),
                    Some(db) if input["kind"] == "barrier" => batch_barrier::write(db, input),
                    Some(db) if input["kind"] == "terminal" => task_terminal::write(db, input),
                    Some(db) => task_submit::write(db, input),
                    None => Err(rusqlite::Error::InvalidQuery),
                }
            } else {
                task_admission::write(input)
            };
            let value = match result {
                Ok(value) => value,
                Err(err) => {
                    report_sql(&err);
                    json!({"status":"failed"})
                }
            };
            writeln!(out, "{}", json!({"id":request.id,"value":value}))?;
        }
        drop(connection);
        out.flush()?;
    }
    Ok(())
}

// One implementation for both transports: the private stdio pipes and one
// logical --mux channel. Channel args exclude the exe and --mux itself.
fn dispatch(args: &[std::ffi::OsString], input: &mut dyn BufRead, out: &mut dyn Write) -> i32 {
    match args.first().and_then(|s| s.to_str()) {
        Some("--subagents") => i32::from(huddle_mail::subagents::serve(input, out).is_err()),
        Some("--admission" | "--terminal") => i32::from(serve_admission(input, out).is_err()),
        Some("--devices") => {
            i32::from(serve_store(input, out, device_store::write).is_err())
        }
        Some("--receipts") => {
            i32::from(serve_store(input, out, receipt_store::write).is_err())
        }
        Some("--followups") => {
            i32::from(serve_store(input, out, followup_store::write).is_err())
        }
        Some("--uploads") => i32::from(serve_store(input, out, upload_write::write).is_err()),
        Some("--channels") => i32::from(serve_store(input, out, channels_store::write).is_err()),
        Some("--sidebar") => i32::from(
            serve_store(input, out, |input: Value| {
                match input.get("action").and_then(Value::as_str) {
                    Some("usageRelations") => usage_relations::write(input),
                    Some("usageNotifications") => usage_notifications::write(input),
                    Some("quotaSamples") => quota_samples::write(input),
                    Some("yesterdaySnapshot") => yesterday_snapshot::write(input),
                    _ => sidebar_write::write(input),
                }
            })
            .is_err(),
        ),
        _ => run_channel(args, input, out),
    }
}

fn serve_channel(args: &[String], input: &mut dyn BufRead, out: &mut dyn Write) -> i32 {
    let args: Vec<std::ffi::OsString> = args.iter().map(std::ffi::OsString::from).collect();
    dispatch(&args, input, out)
}

fn main() {
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    if args.first().is_some_and(|s| s.as_os_str() == "--mux") {
        std::process::exit(i32::from(mux_write::serve_write(serve_channel).is_err()));
    }
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    std::process::exit(dispatch(&args, &mut input, &mut out));
}
