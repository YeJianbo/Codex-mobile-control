//! Read-only Git diff queries for the workspace routes.
//!
//! Entry: `workspace_diff::run(input: &Value) -> Result<Value, String>`.
//! The caller keeps project authorization and real-path resolution;
//! `root` here is the already authorized absolute project path and is only
//! used as the child working directory. Git is invoked with a fixed argv
//! (no caller-supplied flags), no stdin, no pager, no external diff and no
//! textconv, and with `GIT_OPTIONAL_LOCKS=0` so reads never write the index.
//! A single deadline below the reader worker's 10s budget bounds the whole
//! operation; the child is killed when the deadline or an output cap hits.
//!
//! Protocol (input / output are the JSON values of the `workspace_diff` op):
//! - `{"kind":"list","root":"<abs>"}` ->
//!   `{"files":DiffFileEntry[]}` fully assembled (worktree + staged +
//!   untracked, rename/binary/unicode paths preserved as-is).
//! - `{"kind":"hunks","root":"<abs>","path":"<portable relative>"}` ->
//!   `{"path":<path>,"hunks":DiffHunk[]}` (no `patch` field, matching the
//!   Node `readFileDiffHunks` result type).
//! - `{"kind":"project","root":"<abs>"}` ->
//!   `{"stat":<text>,"diff":<text>}` matching the old `readProjectDiff`
//!   result: git output with execa's default final-newline strip applied
//!   once per subcommand (internal newlines untouched), worktree only.
//! - `{"kind":"history_list","repoDir":"<abs snapshot .git>", ...}` ->
//!   snapshot-history page (`{"items":Change[],"next"?}`); see
//!   `history_list.rs`. Reads only the snapshot repo, never the user's.
//! - `{"kind":"history_detail","repoDir":"<abs snapshot .git>","commit":<hex>}` ->
//!   `{"diff":<text>,"truncated":<bool>}` for one change commit, with
//!   `not_found` when resolution/ancestry/meta validation fails.
//! - `{"kind":"file","root":"<abs>","path":"<portable relative>"}` ->
//!   `{"path":<path>,"diff":<text>}` matching the old `readFileDiff`
//!   result: worktree and staged parts, each stripped of one final
//!   newline, filtered on trimmed non-empty and joined with `\n`; when
//!   both are empty and the path is untracked, the
//!   `git diff --no-index -- /dev/null <path>` output as-is.
//! - Git-level failures are returned as `Ok` envelopes so the caller treats
//!   them as authoritative business errors and does not rerun Git:
//!   `{"error":"not_git_repository"}` (stderr matched the old Node check),
//!   `{"error":"git_failed","message":<raw stderr>}`,
//!   `{"error":"git_timeout"}`, `{"error":"output_too_large"}` or
//!   `{"error":"git_unavailable"}`. Malformed inputs return Err.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const TOTAL_BUDGET: Duration = Duration::from_secs(8);
// Share the original five 1 MiB allowances: a large untracked list can
// use the space left by short worktree and index queries.
const LIST_OUTPUT_CAP: usize = 5 * 1024 * 1024;
const FILE_OUTPUT_CAP: usize = 2 * 1024 * 1024;
const PROJECT_DIFF_CAP: usize = 5 * 1024 * 1024;
// The old Node code set no maxBuffer for `--stat`, the untracked probe and
// the `--no-index` diff; execa's default cap applied there.
const EXECA_DEFAULT_CAP: usize = 100 * 1024 * 1024;
const STDERR_KEEP: usize = 64 * 1024;

#[path = "history_list.rs"]
mod history_list;
#[path = "workspace_dag_diff.rs"]
mod workspace_dag_diff;

pub fn run(input: &Value) -> Result<Value, String> {
    match input["kind"].as_str() {
        Some("list") => list(input),
        Some("hunks") => hunks(input),
        Some("patch") => patch(input),
        Some("project") => project(input),
        Some("file") => file(input),
        Some("history_list") => history_list::run(input),
        Some("history_detail") => history_list::detail(input),
        Some("dag_diff") => workspace_dag_diff::run(input),
        _ => Err("unknown workspace_diff kind".into()),
    }
}

fn root(input: &Value) -> Result<PathBuf, String> {
    let root = PathBuf::from(input["root"].as_str().ok_or("missing root")?);
    if !root.is_absolute() || !root.is_dir() {
        return Err("bad root".into());
    }
    Ok(root)
}

fn relative_path<'a>(input: &'a Value) -> Result<&'a str, String> {
    let path = input["path"].as_str().ok_or("missing path")?;
    if path.is_empty()
        || path.contains('\0')
        || path.starts_with('/')
        || path.starts_with('\\')
        || Path::new(path).is_absolute()
    {
        return Err("bad path".into());
    }
    Ok(path)
}

enum GitOutcome {
    Ok(String),
    Failed(String),
    Unavailable,
    Overflow,
    Timeout,
}

fn error_envelope(outcome: &GitOutcome) -> Option<Value> {
    match outcome {
        GitOutcome::Ok(_) => None,
        GitOutcome::Failed(stderr) => {
            if stderr.to_ascii_lowercase().contains("not a git repository") {
                Some(json!({ "error": "not_git_repository" }))
            } else {
                Some(json!({ "error": "git_failed", "message": stderr }))
            }
        }
        GitOutcome::Unavailable => Some(json!({ "error": "git_unavailable" })),
        GitOutcome::Overflow => Some(json!({ "error": "output_too_large" })),
        GitOutcome::Timeout => Some(json!({ "error": "git_timeout" })),
    }
}

struct RawGitRun {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    overflow: bool,
    killed_for_overflow: bool,
    timed_out: bool,
    spawn_failed: bool,
    succeeded: bool,
}

fn spawn_git(
    root: &Path,
    args: &[&str],
) -> Option<(
    std::process::Child,
    std::process::ChildStdout,
    std::process::ChildStderr,
)> {
    let mut command = Command::new("git");
    command
        .args(args)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().ok()?;
    let stdout = match child.stdout.take() {
        Some(pipe) => pipe,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    let stderr = match child.stderr.take() {
        Some(pipe) => pipe,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    Some((child, stdout, stderr))
}

fn spawn_stderr_thread(
    mut pipe: std::process::ChildStderr,
) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if buf.len() < STDERR_KEEP {
                        let take = (STDERR_KEEP - buf.len()).min(n);
                        buf.extend_from_slice(&chunk[..take]);
                    }
                }
            }
        }
        buf
    })
}

fn run_git_raw(root: &Path, args: &[&str], cap: usize, deadline: Instant) -> RawGitRun {
    let empty = || RawGitRun {
        stdout: Vec::new(),
        stderr: Vec::new(),
        overflow: false,
        killed_for_overflow: false,
        timed_out: false,
        spawn_failed: false,
        succeeded: false,
    };
    if Instant::now() >= deadline {
        return RawGitRun {
            timed_out: true,
            ..empty()
        };
    }

    let (mut child, mut stdout_pipe, stderr_pipe) = match spawn_git(root, args) {
        Some(parts) => parts,
        None => {
            return RawGitRun {
                spawn_failed: true,
                ..empty()
            }
        }
    };

    let overflow = Arc::new(AtomicBool::new(false));
    let stdout_overflow = Arc::clone(&overflow);
    let stdout_thread = std::thread::spawn(move || {
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match stdout_pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if buf.len() < cap {
                        // Fill exactly to the cap: capped callers keep the
                        // first `cap` bytes when output overflows.
                        let take = (cap - buf.len()).min(n);
                        buf.extend_from_slice(&chunk[..take]);
                        if take < n {
                            stdout_overflow.store(true, Ordering::Relaxed);
                        }
                    } else {
                        stdout_overflow.store(true, Ordering::Relaxed);
                    }
                }
            }
        }
        buf
    });
    let stderr_thread = spawn_stderr_thread(stderr_pipe);

    enum Poll {
        Exited(bool),
        OverflowKill,
        TimeoutKill,
        WaitFailed,
    }
    let poll = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Poll::Exited(status.success()),
            Ok(None) => {
                if overflow.load(Ordering::Relaxed) {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Poll::OverflowKill;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Poll::TimeoutKill;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break Poll::WaitFailed;
            }
        }
    };
    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    RawGitRun {
        stdout,
        stderr,
        overflow: overflow.load(Ordering::Relaxed),
        killed_for_overflow: matches!(poll, Poll::OverflowKill),
        timed_out: matches!(poll, Poll::TimeoutKill),
        spawn_failed: matches!(poll, Poll::WaitFailed),
        succeeded: matches!(poll, Poll::Exited(true)),
    }
}

fn run_git(
    root: &Path,
    args: &[&str],
    cap: usize,
    deadline: Instant,
    ignore_exit: bool,
) -> GitOutcome {
    let raw = run_git_raw(root, args, cap, deadline);
    if raw.spawn_failed {
        GitOutcome::Unavailable
    } else if raw.killed_for_overflow || raw.overflow {
        GitOutcome::Overflow
    } else if raw.timed_out {
        GitOutcome::Timeout
    } else if !raw.succeeded && !ignore_exit {
        GitOutcome::Failed(String::from_utf8_lossy(&raw.stderr).into_owned())
    } else {
        GitOutcome::Ok(String::from_utf8_lossy(&raw.stdout).into_owned())
    }
}

pub(super) enum GitRunOutcome {
    Completed { text: String, overflowed: bool },
    Failed(String),
    Unavailable,
    Timeout,
}

/// Capped variant for callers that keep the truncated prefix on overflow
/// (snapshot detail diffs): output stops at `cap` bytes, the child is
/// killed past the cap, and `overflowed` reports whether truncation hit.
/// A timeout before any overflow is an error, never a partial success.
pub(super) fn run_git_capped(
    root: &Path,
    args: &[&str],
    cap: usize,
    deadline: Instant,
) -> GitRunOutcome {
    let raw = run_git_raw(root, args, cap, deadline);
    if raw.spawn_failed {
        GitRunOutcome::Unavailable
    } else if raw.killed_for_overflow || raw.overflow {
        GitRunOutcome::Completed {
            text: String::from_utf8_lossy(&raw.stdout).into_owned(),
            overflowed: true,
        }
    } else if raw.timed_out {
        GitRunOutcome::Timeout
    } else if !raw.succeeded {
        GitRunOutcome::Failed(String::from_utf8_lossy(&raw.stderr).into_owned())
    } else {
        GitRunOutcome::Completed {
            text: String::from_utf8_lossy(&raw.stdout).into_owned(),
            overflowed: false,
        }
    }
}

/// Port of the Node `parseInt(x, 10) || 0` for git's numeric/`-` fields.
fn js_parse_int(text: &str) -> i64 {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    let negative = matches!(bytes.get(i), Some(b'-'));
    if matches!(bytes.get(i), Some(b'-') | Some(b'+')) {
        i += 1;
    }
    let mut value: i64 = 0;
    let mut any = false;
    while let Some(&byte) = bytes.get(i) {
        if !byte.is_ascii_digit() {
            break;
        }
        any = true;
        value = value
            .checked_mul(10)
            .and_then(|v| v.checked_add((byte - b'0') as i64))
            .unwrap_or(i64::MAX);
        i += 1;
    }
    if !any {
        0
    } else if negative {
        value.checked_neg().unwrap_or(i64::MIN)
    } else {
        value
    }
}

struct StatEntry {
    path: String,
    additions: i64,
    deletions: i64,
}

/// Token phase of the streaming combined-list parser: raw records
/// first (header token, then path token(s)), then numstat segments.
enum ListPhase {
    Boundary,
    RawPaths { left: u8 },
    Numstat,
    NumstatPaths { left: u8 },
}

/// Streaming equivalent of the former separate `--numstat -z` +
/// `--name-status -z` pair over one combined `--raw --numstat -z`
/// output (all raw records first, then all numstat segments). Raw
/// header tokens are reduced to their status token as they stream by
/// and are never retained; `effective` counts exactly the bytes the
/// old pair would have occupied. Consumption is position-based (paths
/// are taken by count, never classified), so colon-leading paths,
/// headerlookalike path tokens and unmerged duplicate records (U then
/// M for one path) all parse as they did from the separate outputs.
struct CombinedParser {
    override_status: Option<&'static str>,
    phase: ListPhase,
    effective: usize,
    stats: Vec<StatEntry>,
    index: HashMap<String, usize>,
    statuses: Vec<StatusEntry>,
    pending_status: Option<(u8, bool)>,
    pending_first_path: Option<String>,
    pending_numstat: Option<(String, String)>,
}

impl CombinedParser {
    fn new(override_status: Option<&'static str>) -> Self {
        Self {
            override_status,
            phase: ListPhase::Boundary,
            effective: 0,
            stats: Vec::new(),
            index: HashMap::new(),
            statuses: Vec::new(),
            pending_status: None,
            pending_first_path: None,
            pending_numstat: None,
        }
    }

    fn token(&mut self, token_bytes: &[u8]) {
        let token = String::from_utf8_lossy(token_bytes);
        match self.phase {
            ListPhase::Boundary => {
                if token.is_empty() {
                    return;
                }
                if token.starts_with(':') {
                    let status_token = token.rsplit(' ').next().unwrap_or("");
                    let code = status_token.as_bytes().first().copied().unwrap_or(b'?');
                    let renamed = matches!(code, b'R' | b'C');
                    self.effective += status_token.len() + 1;
                    self.pending_status = Some((code, renamed));
                    self.pending_first_path = None;
                    self.phase = ListPhase::RawPaths {
                        left: if renamed { 2 } else { 1 },
                    };
                } else {
                    self.phase = ListPhase::Numstat;
                    self.numstat_segment(&token);
                }
            }
            ListPhase::RawPaths { left } => {
                self.effective += token.len() + 1;
                let (code, renamed) = self.pending_status.unwrap_or((b'?', false));
                if renamed && self.pending_first_path.is_none() {
                    self.pending_first_path = Some(token.into_owned());
                    self.phase = ListPhase::RawPaths { left: left - 1 };
                } else {
                    if !token.is_empty() {
                        self.statuses.push(StatusEntry {
                            path: token.into_owned(),
                            old_path: if renamed {
                                self.pending_first_path.take()
                            } else {
                                None
                            },
                            old_path_present: true,
                            status: self.override_status.unwrap_or(if renamed {
                                "renamed"
                            } else {
                                status_for_code(code)
                            }),
                        });
                    } else {
                        self.pending_first_path = None;
                    }
                    self.pending_status = None;
                    self.phase = if left <= 1 {
                        ListPhase::Boundary
                    } else {
                        ListPhase::RawPaths { left: left - 1 }
                    };
                }
            }
            ListPhase::Numstat => self.numstat_segment(&token),
            ListPhase::NumstatPaths { left } => {
                self.effective += token.len() + 1;
                if left > 1 {
                    self.phase = ListPhase::NumstatPaths { left: left - 1 };
                } else {
                    let (add, del) = self.pending_numstat.take().unwrap_or_default();
                    self.insert_stat(&token, &add, &del);
                    self.phase = ListPhase::Numstat;
                }
            }
        }
    }

    fn numstat_segment(&mut self, segment: &str) {
        if segment.is_empty() {
            return;
        }
        self.effective += segment.len() + 1;
        let mut fields = segment.splitn(3, '\t');
        let add = fields.next().unwrap_or("");
        let del = fields.next().unwrap_or("");
        let rest = fields.next().unwrap_or("");
        if rest.is_empty() {
            self.pending_numstat = Some((add.to_string(), del.to_string()));
            self.phase = ListPhase::NumstatPaths { left: 2 };
        } else {
            self.insert_stat(rest, add, del);
            self.phase = ListPhase::Numstat;
        }
    }

    fn insert_stat(&mut self, path: &str, add: &str, del: &str) {
        if path.is_empty() {
            return;
        }
        let stat = StatEntry {
            path: path.to_string(),
            additions: js_parse_int(add),
            deletions: js_parse_int(del),
        };
        match self.index.get(path) {
            Some(&at) => {
                self.stats[at].additions = stat.additions;
                self.stats[at].deletions = stat.deletions;
            }
            None => {
                self.index.insert(path.to_string(), self.stats.len());
                self.stats.push(stat);
            }
        }
    }
}

/// Run one combined `--raw --numstat -z` query, discarding raw headers
/// while streaming. `effective_limit` is the remaining total budget:
/// the child is killed as soon as effective bytes would exceed it, so
/// retained memory stays within the same 5MiB envelope as the old
/// separate queries (plus the parsed entries themselves).
fn run_list_combined(
    root: &Path,
    args: &[&str],
    effective_limit: usize,
    deadline: Instant,
    override_status: Option<&'static str>,
) -> Result<(Vec<StatEntry>, Vec<StatusEntry>, usize), GitOutcome> {
    if Instant::now() >= deadline {
        return Err(GitOutcome::Timeout);
    }
    let (mut child, mut stdout_pipe, stderr_pipe) = match spawn_git(root, args) {
        Some(parts) => parts,
        None => return Err(GitOutcome::Unavailable),
    };
    let overflow = Arc::new(AtomicBool::new(false));
    let thread_overflow = Arc::clone(&overflow);
    let stdout_thread = std::thread::spawn(move || {
        let mut parser = CombinedParser::new(override_status);
        let mut pending: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        let mut discarding = false;
        loop {
            match stdout_pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut start = 0;
                    for i in 0..n {
                        if chunk[i] == 0 {
                            if !discarding {
                                pending.extend_from_slice(&chunk[start..i]);
                                parser.token(&pending);
                                pending.clear();
                                if parser.effective > effective_limit {
                                    thread_overflow.store(true, Ordering::Relaxed);
                                    discarding = true;
                                }
                            }
                            start = i + 1;
                        }
                    }
                    if !discarding {
                        pending.extend_from_slice(&chunk[start..n]);
                    }
                }
            }
        }
        if !discarding && !pending.is_empty() {
            parser.token(&pending);
        }
        (parser.stats, parser.statuses, parser.effective)
    });
    let stderr_thread = spawn_stderr_thread(stderr_pipe);
    let mut killed_for_overflow = false;
    let mut timed_out = false;
    let mut wait_failed = false;
    let mut succeeded = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                succeeded = status.success();
                break;
            }
            Ok(None) => {
                if overflow.load(Ordering::Relaxed) {
                    let _ = child.kill();
                    let _ = child.wait();
                    killed_for_overflow = true;
                    break;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    timed_out = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                wait_failed = true;
                break;
            }
        }
    }
    let (stats, statuses, effective) = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    if killed_for_overflow || overflow.load(Ordering::Relaxed) {
        Err(GitOutcome::Overflow)
    } else if timed_out {
        Err(GitOutcome::Timeout)
    } else if wait_failed {
        Err(GitOutcome::Unavailable)
    } else if !succeeded {
        Err(GitOutcome::Failed(
            String::from_utf8_lossy(&stderr).into_owned(),
        ))
    } else {
        Ok((stats, statuses, effective))
    }
}

struct StatusEntry {
    path: String,
    old_path: Option<String>,
    // Node builds an explicit `oldPath: undefined` key for non-renames, so
    // spreading a later entry clears an earlier rename's oldPath; untracked
    // entries have no key and must not clear it.
    old_path_present: bool,
    status: &'static str,
}

fn status_for_code(code: u8) -> &'static str {
    match code {
        b'A' => "added",
        b'M' => "modified",
        b'D' => "deleted",
        b'U' => "unmerged",
        _ => "unknown",
    }
}

struct FileEntry {
    path: String,
    old_path: Option<String>,
    status: String,
    additions: Option<i64>,
    deletions: Option<i64>,
}

/// Port of Node `mergeDiffFileMetadata` (accepted first, worktree wins on
/// status; accepted stats applied before worktree stats; stat-only paths
/// appended as `unknown`/`accepted`; final order by path).
fn merge_diff_file_metadata(
    stats: &[StatEntry],
    statuses: Vec<StatusEntry>,
    accepted_stats: &[StatEntry],
    accepted_statuses: Vec<StatusEntry>,
) -> Vec<FileEntry> {
    let mut merged: Vec<FileEntry> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for entry in accepted_statuses.into_iter().chain(statuses) {
        match index.get(&entry.path) {
            Some(&at) => {
                if entry.old_path_present {
                    merged[at].old_path = entry.old_path;
                }
                merged[at].status = entry.status.to_string();
            }
            None => {
                index.insert(entry.path.clone(), merged.len());
                merged.push(FileEntry {
                    path: entry.path,
                    old_path: entry.old_path,
                    status: entry.status.to_string(),
                    additions: None,
                    deletions: None,
                });
            }
        }
    }
    let apply = |merged: &mut Vec<FileEntry>, index: &HashMap<String, usize>, source: &[StatEntry]| {
        for stat in source {
            if let Some(&at) = index.get(&stat.path) {
                merged[at].additions = Some(stat.additions);
                merged[at].deletions = Some(stat.deletions);
            }
        }
    };
    apply(&mut merged, &index, accepted_stats);
    apply(&mut merged, &index, stats);
    for (source, fallback) in [(stats, "unknown"), (accepted_stats, "accepted")] {
        for stat in source {
            if !index.contains_key(&stat.path) {
                index.insert(stat.path.clone(), merged.len());
                merged.push(FileEntry {
                    path: stat.path.clone(),
                    old_path: None,
                    status: fallback.to_string(),
                    additions: Some(stat.additions),
                    deletions: Some(stat.deletions),
                });
            }
        }
    }
    merged.sort_by(|a, b| a.path.cmp(&b.path));
    merged
}

fn file_entry_json(entry: FileEntry) -> Value {
    let mut object = Map::new();
    object.insert("path".into(), Value::String(entry.path));
    if let Some(old_path) = entry.old_path {
        object.insert("oldPath".into(), Value::String(old_path));
    }
    object.insert("status".into(), Value::String(entry.status));
    if let Some(additions) = entry.additions {
        object.insert("additions".into(), json!(additions));
    }
    if let Some(deletions) = entry.deletions {
        object.insert("deletions".into(), json!(deletions));
    }
    Value::Object(object)
}

fn list(input: &Value) -> Result<Value, String> {
    let root = root(input)?;
    let deadline = Instant::now() + TOTAL_BUDGET;
    let mut remaining = LIST_OUTPUT_CAP;
    // One combined --raw --numstat scan per area (worktree, then staged)
    // replaces the former --numstat + --name-status pair: 3 serial Git
    // processes total together with ls-files, never concurrent. Raw
    // headers are discarded while streaming; the 5MiB budget charges
    // only effective bytes (numstat payload plus the name-status
    // equivalent), so retained output stays within the old envelope.
    // `--relative` + `-- .` scopes the diff to the project subtree
    // (and makes paths relative to it) when root is a subdirectory of
    // a larger repository; at the repo root both are no-ops. A rename
    // crossing the boundary never enters the pathspec-limited queue,
    // so the outside path cannot leak in as an oldPath.
    let combined_queries: [(&[&str], Option<&'static str>); 2] = [
        (
            &["--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--raw", "--numstat", "-z", "--relative", "--", "."],
            None,
        ),
        (
            &["--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--cached", "--raw", "--numstat", "-z", "--relative", "--", "."],
            Some("accepted"),
        ),
    ];
    let mut parsed: Vec<(Vec<StatEntry>, Vec<StatusEntry>)> = Vec::with_capacity(2);
    for (args, override_status) in combined_queries {
        match run_list_combined(&root, args, remaining, deadline, override_status) {
            Ok((stats, statuses, effective)) => {
                remaining -= effective;
                parsed.push((stats, statuses));
            }
            Err(outcome) => return Ok(error_envelope(&outcome).expect("failure outcome")),
        }
    }
    let (cached_stats, mut accepted_statuses) = parsed.pop().expect("cached combined parse");
    let (worktree_stats, worktree_statuses) = parsed.pop().expect("worktree combined parse");
    let untracked = match run_git(
        &root,
        &["--no-pager", "ls-files", "--others", "--exclude-standard", "-z"],
        remaining,
        deadline,
        false,
    ) {
        GitOutcome::Ok(text) => text,
        other => return Ok(error_envelope(&other).expect("failure outcome")),
    };
    accepted_statuses.extend(
        untracked
            .split('\0')
            .filter(|path| !path.is_empty())
            .map(|path| StatusEntry {
                path: path.to_string(),
                old_path: None,
                old_path_present: false,
                status: "added",
            }),
    );
    let files = merge_diff_file_metadata(
        &worktree_stats,
        worktree_statuses,
        &cached_stats,
        accepted_statuses,
    );
    let rows = Value::Array(files.into_iter().map(file_entry_json).collect());
    Ok(Value::Object(Map::from_iter([("files".into(), rows)])))
}

/// Node `diff.split(/\r?\n/)`: every piece but the last was followed by
/// `\n`, so a trailing `\r` is dropped except on the final piece.
fn split_js_lines(diff: &str) -> Vec<&str> {
    let mut parts: Vec<&str> = diff.split('\n').collect();
    let last = parts.len().saturating_sub(1);
    for part in parts.iter_mut().take(last) {
        if let Some(stripped) = part.strip_suffix('\r') {
            *part = stripped;
        }
    }
    parts
}

/// JS `StrWhiteSpace` plus line terminators: the set Node's `trim()` /
/// `trimEnd()` removes. Differs from Rust's `char::is_whitespace` on
/// U+FEFF (JS trims it) and U+0085 (JS keeps it), so read-side hunk and
/// file-filter trimming matches `parseDiffHunksWithPatch` exactly.
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t'..='\r'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

// Byte offsets keep the original line endings for git apply. Display text
// still uses the client convention (LF, no trailing whitespace).
fn hunk_offsets(diff: &str) -> Vec<usize> {
    let mut starts = Vec::new();
    if diff.starts_with("@@ ") {
        starts.push(0);
    }
    starts.extend(diff.match_indices("\n@@ ").map(|(at, _)| at + 1));
    starts.push(diff.len());
    starts
}

fn parse_diff_hunks(diff: &str, source: &str) -> Vec<Value> {
    hunk_offsets(diff)
        .windows(2)
        .enumerate()
        .map(|(index, bounds)| {
            let raw = &diff[bounds[0]..bounds[1]];
            json!({
                "id": format!("{source}:{index}"),
                "index": index,
                "source": source,
                "header": raw.lines().next().unwrap_or(""),
                "text": raw.replace("\r\n", "\n").trim_end_matches(is_js_whitespace),
            })
        })
        .collect()
}

fn single_diff(root: &Path, path: &str, staged: bool, deadline: Instant) -> Result<String, Value> {
    let mut args = vec!["--no-pager", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv"];
    if staged {
        args.push("--cached");
    }
    args.extend(["--", path]);
    match run_git(root, &args, FILE_OUTPUT_CAP, deadline, false) {
        GitOutcome::Ok(text) => Ok(text),
        other => Err(error_envelope(&other).expect("failure outcome")),
    }
}

fn patch(input: &Value) -> Result<Value, String> {
    let root = root(input)?;
    let path = relative_path(input)?;
    let staged = match input["source"].as_str() {
        Some("worktree") => false,
        Some("staged") => true,
        _ => return Err("bad diff source".into()),
    };
    let index = input["index"].as_u64().ok_or("missing hunk index")? as usize;
    let diff = match single_diff(&root, path, staged, Instant::now() + TOTAL_BUDGET) {
        Ok(text) => text,
        Err(envelope) => return Ok(envelope),
    };
    let starts = hunk_offsets(&diff);
    if index >= starts.len() - 1 || diff.contains("\ndiff --git ") {
        return Ok(json!({"error":"missing_hunk"}));
    }
    let patch = [&diff[..starts[0]], &diff[starts[index]..starts[index + 1]]].concat();
    Ok(json!({"patch": patch}))
}

/// Port of `strip-final-newline` (execa's default `stripFinalNewline`):
/// remove one trailing LF, plus the preceding CR when the text ends with
/// CRLF. Anything else (no trailing LF, trailing spaces or CR alone) is
/// left untouched.
fn strip_final_newline(text: &str) -> &str {
    match text.strip_suffix('\n') {
        Some(without_lf) => without_lf.strip_suffix('\r').unwrap_or(without_lf),
        None => text,
    }
}

/// Text reading shared by `project`/`file`: every subcommand's stdout gets
/// exactly one execa final-newline strip, matching the old Node calls.
/// `list`/`hunks` do not go through here (their `-z` output ends in NUL
/// and hunk texts are already end-trimmed, so stripping there would be a
/// second, unwanted application).
fn query_text(
    root: &Path,
    args: &[&str],
    cap: usize,
    deadline: Instant,
    ignore_exit: bool,
) -> Result<String, Value> {
    match run_git(root, args, cap, deadline, ignore_exit) {
        GitOutcome::Ok(text) => Ok(strip_final_newline(&text).to_string()),
        other => Err(error_envelope(&other).expect("failure outcome")),
    }
}

/// Port of Node `readProjectDiff`: `git diff --stat` (no explicit cap in
/// the old code) and `git diff --` (5MiB cap); each output has execa's
/// final-newline strip applied once via `query_text`. Both queries
/// carry `--relative` + `-- .` so a project rooted in a subdirectory
/// only ever shows that subtree (no-op at the repository root).
fn project(input: &Value) -> Result<Value, String> {
    let root = root(input)?;
    let deadline = Instant::now() + TOTAL_BUDGET;
    let stat_args = ["--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--stat", "--relative", "--", "."];
    let stat = match query_text(&root, &stat_args, EXECA_DEFAULT_CAP, deadline, false) {
        Ok(text) => text,
        Err(envelope) => return Ok(envelope),
    };
    let diff_args = ["--no-pager", "diff", "--no-ext-diff", "--no-textconv", "--relative", "--", "."];
    let diff = match query_text(&root, &diff_args, PROJECT_DIFF_CAP, deadline, false) {
        Ok(text) => text,
        Err(envelope) => return Ok(envelope),
    };
    Ok(json!({ "stat": stat, "diff": diff }))
}

/// Port of Node `readFileDiff`: worktree and staged parts (2MiB cap each),
/// each final-newline-stripped once via `query_text`, then filtered on
/// JS-trimmed non-empty and joined with `\n`; if nothing remains
/// and the path is untracked, the `--no-index` diff against `/dev/null`
/// (exit code ignored, as the old `reject: false` call did).
fn file(input: &Value) -> Result<Value, String> {
    let root = root(input)?;
    let path = relative_path(input)?;
    let deadline = Instant::now() + TOTAL_BUDGET;
    let mut diff = String::new();
    for staged in [false, true] {
        let raw = match single_diff(&root, path, staged, deadline) {
            Ok(text) => text,
            Err(envelope) => return Ok(envelope),
        };
        let part = strip_final_newline(&raw);
        if !part.trim_matches(is_js_whitespace).is_empty() {
            if !diff.is_empty() {
                diff.push('\n');
            }
            diff.push_str(part);
        }
    }
    if diff.is_empty() {
        let untracked_args = [
            "--no-pager",
            "--literal-pathspecs",
            "ls-files",
            "--others",
            "--exclude-standard",
            "--",
            path,
        ];
        let untracked =
            match query_text(&root, &untracked_args, EXECA_DEFAULT_CAP, deadline, false) {
                Ok(text) => text,
                Err(envelope) => return Ok(envelope),
            };
        if !untracked.is_empty() {
            let no_index_args = [
                "--no-pager",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-index",
                "--",
                "/dev/null",
                path,
            ];
            diff = match query_text(&root, &no_index_args, EXECA_DEFAULT_CAP, deadline, true) {
                Ok(text) => text,
                Err(envelope) => return Ok(envelope),
            };
        }
    }
    Ok(json!({ "path": path, "diff": diff }))
}

fn hunks(input: &Value) -> Result<Value, String> {
    let root = root(input)?;
    let path = relative_path(input)?;
    let deadline = Instant::now() + TOTAL_BUDGET;
    let mut hunks = Vec::new();
    for (source, staged) in [("worktree", false), ("staged", true)] {
        let text = match single_diff(&root, path, staged, deadline) {
            Ok(text) => text,
            Err(envelope) => return Ok(envelope),
        };
        hunks.extend(parse_diff_hunks(&text, source));
    }
    Ok(json!({ "path": path, "hunks": hunks }))
}
