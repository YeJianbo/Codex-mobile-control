//! Read-only snapshot-history pagination for `WorkspaceGit.list`.
//!
//! Mounted by `workspace_diff` as the `history_list` kind. The caller
//! (Node) keeps workspace authorization and the cheap synchronous
//! validation; this module reads only the snapshot repository named by
//! `repoDir` (via `--git-dir`, never the user's repository), reusing the
//! parent module's Git process runner, output caps and total deadline.
//!
//! Input: `{"kind":"history_list","repoDir":"<abs snapshot .git>",
//!           "limit":<int>,"before"?:<hex oid>,"agentId"?:<string>,
//!           "file"?:<normalized relative path>}`.
//! Success mirrors the old TS `list` result: `{"items":Change[]}` plus
//! `"next"` (the last item's commit) when more history remains. Steps the
//! old code ran with `allowFail` (HEAD resolution, ancestry check, each
//! `log` batch) keep that for ordinary failures: a nonzero exit yields
//! the empty/partial result. Timeout is different: the shared 8s total
//! deadline is new (the old code had only per-process timeouts folded
//! into `allowFail`), so it surfaces as a `git_timeout` envelope instead
//! of masquerading as an empty or partial page. Output overflow and
//! spawn failure likewise surface as envelopes (`output_too_large` /
//! `git_unavailable`), matching the points where the old TS threw.

use super::{
    error_envelope, is_js_whitespace, run_git, run_git_capped, split_js_lines, GitOutcome,
    GitRunOutcome, TOTAL_BUDGET,
};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::time::Instant;

/// Mirrors `DEFAULT_MAX_OUTPUT` in workspaceGit.ts.
const HISTORY_OUTPUT_CAP: usize = 32 * 1024 * 1024;
/// Mirrors `MAX_DIFF_BYTES` in workspaceGit.ts.
const MAX_DIFF_BYTES: usize = 256 * 1024;
const META_PREFIX: &str = "cmc-meta: ";
const OPTIONAL_FIELDS: [&str; 9] = [
    "sessionId",
    "harness",
    "agentName",
    "parentId",
    "parentName",
    "taskId",
    "turnId",
    "itemId",
    "summary",
];

pub fn run(input: &Value) -> Result<Value, String> {
    let repo_dir = PathBuf::from(input["repoDir"].as_str().ok_or("missing repoDir")?);
    if !repo_dir.is_absolute() {
        return Err("bad repoDir".into());
    }
    // No snapshot repo (or no HEAD yet): the old TS returned empty here
    // without spawning Git; keep that without touching any repository.
    if !repo_dir.join("HEAD").exists() {
        return Ok(json!({ "items": [] }));
    }
    // The caller passes its already-computed limit, so an explicit 0
    // (from flooring a raw limit in (0, 1)) must stay 0; only a missing
    // or invalid field takes the 50 default.
    let limit = match input["limit"].as_f64() {
        Some(raw) if raw.is_finite() && raw >= 0.0 => (raw.floor() as usize).min(500),
        _ => 50,
    };
    let before = match input["before"].as_str() {
        Some(raw) if !raw.is_empty() => {
            let lowered = raw.to_lowercase();
            if !valid_oid(&lowered) {
                return Ok(json!({ "items": [] }));
            }
            Some(lowered)
        }
        _ => None,
    };
    let file_filter = match input["file"].as_str() {
        Some(raw) => match normalize_relative_path(raw) {
            Some(normalized) => Some(normalized),
            None => return Ok(json!({ "items": [] })),
        },
        None => None,
    };
    let agent_id = input["agentId"]
        .as_str()
        .filter(|value| !value.is_empty());

    let deadline = Instant::now() + TOTAL_BUDGET;
    let prefix = git_prefix(&repo_dir);

    // HEAD must resolve, as in the old headCommit() gate.
    let head = match run_step(&repo_dir, &prefix, &["rev-parse", "--verify", "-q", "HEAD"], deadline) {
        Ok(Some(text)) => text,
        Ok(None) => return Ok(json!({ "items": [] })),
        Err(envelope) => return Ok(envelope),
    };
    if !valid_oid(head.trim_matches(is_js_whitespace)) {
        return Ok(json!({ "items": [] }));
    }

    if let Some(before) = &before {
        match run_step(
            &repo_dir,
            &prefix,
            &["merge-base", "--is-ancestor", before.as_str(), "HEAD"],
            deadline,
        ) {
            Ok(Some(_)) => {}
            Ok(None) => return Ok(json!({ "items": [] })),
            Err(envelope) => return Ok(envelope),
        }
    }

    // Git-layer prefilter only; exact checks below still run on parsed
    // metadata, mirroring the old TS loop.
    let grep_fragment = agent_id
        .filter(|id| !id.contains(['\r', '\n']))
        .map(|id| format!("--grep=\"sessionId\":{}", serde_json::to_string(id).unwrap_or_default()));

    let mut items: Vec<Value> = Vec::new();
    let mut has_more = false;
    let mut cursor_rev = before.map(|b| format!("{b}^")).unwrap_or_else(|| "HEAD".to_string());
    for _batch in 0..1000 {
        if has_more {
            break;
        }
        let batch_n = (limit - items.len() + 1) * 2 + 4;
        let batch_n_text = batch_n.to_string();
        let mut extra: Vec<&str> = vec![
            "log",
            "-n",
            batch_n_text.as_str(),
            "--format=%H%x00%B%x1e",
        ];
        if let Some(fragment) = &grep_fragment {
            extra.push("--fixed-strings");
            extra.push(fragment.as_str());
        }
        extra.push(cursor_rev.as_str());
        let literal_path;
        if let Some(file) = &file_filter {
            literal_path = format!(":(literal){file}");
            extra.push("--");
            extra.push(literal_path.as_str());
        }
        let text = match run_step(&repo_dir, &prefix, &extra, deadline) {
            Ok(Some(text)) => text,
            Ok(None) => break,
            Err(envelope) => return Ok(envelope),
        };
        let records: Vec<&str> = text
            .split('\u{1e}')
            .filter(|record| !record.trim_matches(is_js_whitespace).is_empty())
            .collect();
        if records.is_empty() {
            break;
        }
        let mut last_hash = String::new();
        for record in &records {
            let Some(nul) = record.find('\0') else {
                continue;
            };
            let commit = record[..nul]
                .trim_matches(is_js_whitespace)
                .to_lowercase();
            last_hash.clone_from(&commit);
            let Some(meta) = parse_meta(&record[nul + 1..]) else {
                continue;
            };
            if meta.get("kind").and_then(Value::as_str) != Some("change") {
                continue;
            }
            let change = meta_to_change(commit, &meta);
            if let Some(agent) = agent_id {
                if change.get("sessionId").and_then(Value::as_str) != Some(agent) {
                    continue;
                }
            }
            if let Some(file) = &file_filter {
                let matched = change
                    .get("files")
                    .and_then(Value::as_array)
                    .is_some_and(|files| files.iter().any(|f| f.as_str() == Some(file.as_str())));
                if !matched {
                    continue;
                }
            }
            if items.len() >= limit {
                has_more = true;
                break;
            }
            items.push(Value::Object(change));
        }
        // An empty last_hash (no parseable record in a full batch) would
        // make the next revision fail and break the old loop anyway;
        // stop here instead of spawning that doomed process.
        if has_more || records.len() < batch_n || last_hash.is_empty() {
            break;
        }
        cursor_rev = format!("{last_hash}^");
    }

    let mut result = Map::new();
    let next = if has_more && !items.is_empty() {
        items
            .last()
            .and_then(|item| item.get("commit"))
            .and_then(Value::as_str)
            .map(str::to_string)
    } else {
        None
    };
    result.insert("items".into(), Value::Array(items));
    if let Some(next) = next {
        result.insert("next".into(), Value::String(next));
    }
    Ok(Value::Object(result))
}

/// One Git step: `Ok(Some(text))` on exit 0, `Ok(None)` on ordinary
/// failure (the old `allowFail` behavior), `Err(envelope)` for timeout
/// (the shared total deadline), overflow or spawn failure.
fn run_step(
    cwd: &Path,
    prefix: &[String],
    extra: &[&str],
    deadline: Instant,
) -> Result<Option<String>, Value> {
    let mut args: Vec<&str> = prefix.iter().map(String::as_str).collect();
    args.extend(extra.iter().copied());
    match run_git(cwd, &args, HISTORY_OUTPUT_CAP, deadline, false) {
        GitOutcome::Ok(text) => Ok(Some(text)),
        GitOutcome::Failed(_) => Ok(None),
        other => Err(error_envelope(&other).expect("failure outcome")),
    }
}

fn valid_oid(text: &str) -> bool {
    (40..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Port of the TS `normalizeRelativePath` acceptance rules (the caller
/// already normalized; this is the defensive re-check).
fn normalize_relative_path(input: &str) -> Option<String> {
    if input.contains('\0') {
        return None;
    }
    let portable = input.replace('\\', "/");
    if portable.trim_matches(is_js_whitespace).is_empty()
        || portable.starts_with('/')
        || (portable.len() >= 3
            && portable.as_bytes()[0].is_ascii_alphabetic()
            && portable.as_bytes()[1] == b':'
            && portable.as_bytes()[2] == b'/')
    {
        return None;
    }
    let mut segments: Vec<&str> = Vec::new();
    for segment in portable.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || segment == ".git" {
            return None;
        }
        segments.push(segment);
    }
    if segments.is_empty() {
        return None;
    }
    Some(segments.join("/"))
}

/// Port of the TS `parseMeta`: the first `cmc-meta: ` line decides; an
/// unparseable or non-object payload yields `None` immediately.
fn parse_meta(body: &str) -> Option<Map<String, Value>> {
    for line in split_js_lines(body) {
        let Some(rest) = line.strip_prefix(META_PREFIX) else {
            continue;
        };
        return match serde_json::from_str::<Value>(rest) {
            Ok(Value::Object(map)) => Some(map),
            _ => None,
        };
    }
    None
}

/// Port of the TS `metaToChange`.
fn meta_to_change(commit: String, meta: &Map<String, Value>) -> Map<String, Value> {
    let mut change = Map::new();
    change.insert("commit".into(), Value::String(commit));
    let created_at = meta
        .get("createdAt")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("1970-01-01T00:00:00.000Z");
    change.insert("createdAt".into(), Value::String(created_at.to_string()));
    let files: Vec<Value> = meta
        .get("files")
        .and_then(Value::as_array)
        .map(|array| {
            array
                .iter()
                .filter(|f| f.is_string())
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    change.insert("files".into(), Value::Array(files));
    let source = if meta.get("source").and_then(Value::as_str) == Some("agent") {
        "agent"
    } else {
        "unknown"
    };
    change.insert("source".into(), Value::String(source.to_string()));
    for field in OPTIONAL_FIELDS {
        if let Some(value) = meta.get(field).and_then(Value::as_str) {
            if !value.is_empty() {
                change.insert(field.into(), Value::String(value.to_string()));
            }
        }
    }
    change
}

fn git_prefix(repo_dir: &Path) -> Vec<String> {
    vec![
        "--no-pager".into(),
        "--git-dir".into(),
        repo_dir.to_string_lossy().into_owned(),
        "-c".into(),
        format!(
            "core.hooksPath={}",
            repo_dir.join("hooks-disabled").display()
        ),
    ]
}

fn step_args<'a>(prefix: &'a [String], extra: &[&'a str]) -> Vec<&'a str> {
    let mut args: Vec<&str> = prefix.iter().map(String::as_str).collect();
    args.extend(extra.iter().copied());
    args
}

fn not_found() -> Value {
    json!({ "error": "not_found" })
}

/// Snapshot detail read: resolve the (possibly abbreviated) commit in
/// the snapshot repo, require HEAD ancestry and a `kind:"change"` meta
/// line, then return its diff truncated at 256KiB. Mirrors the old TS
/// `detail`; timeouts surface as `git_timeout`, never partial success.
pub fn detail(input: &Value) -> Result<Value, String> {
    let repo_dir = PathBuf::from(input["repoDir"].as_str().ok_or("missing repoDir")?);
    if !repo_dir.is_absolute() {
        return Err("bad repoDir".into());
    }
    if !repo_dir.join("HEAD").exists() {
        return Ok(not_found());
    }
    let commit = input["commit"].as_str().ok_or("missing commit")?;
    if !(4..=64).contains(&commit.len())
        || !commit.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Ok(not_found());
    }
    let deadline = Instant::now() + TOTAL_BUDGET;
    let prefix = git_prefix(&repo_dir);

    let subject_arg = format!("{commit}^{{commit}}");
    let resolved_text = match run_step(
        &repo_dir,
        &prefix,
        &["rev-parse", "--verify", "-q", subject_arg.as_str()],
        deadline,
    ) {
        Ok(Some(text)) => text,
        Ok(None) => return Ok(not_found()),
        Err(envelope) => return Ok(envelope),
    };
    let resolved = resolved_text.trim_matches(is_js_whitespace).to_lowercase();
    if !valid_oid(&resolved) {
        return Ok(not_found());
    }

    match run_step(
        &repo_dir,
        &prefix,
        &["merge-base", "--is-ancestor", resolved.as_str(), "HEAD"],
        deadline,
    ) {
        Ok(Some(_)) => {}
        Ok(None) => return Ok(not_found()),
        Err(envelope) => return Ok(envelope),
    }

    // `show` keeps stderr on failure, as the old non-allowFail call did.
    let message = match run_git(
        &repo_dir,
        &step_args(&prefix, &["show", "-s", "--format=%B", resolved.as_str()]),
        HISTORY_OUTPUT_CAP,
        deadline,
        false,
    ) {
        GitOutcome::Ok(text) => text,
        GitOutcome::Failed(stderr) => {
            return Ok(json!({ "error": "git_failed", "message": stderr }));
        }
        other => return Ok(error_envelope(&other).expect("failure outcome")),
    };
    let Some(meta) = parse_meta(&message) else {
        return Ok(not_found());
    };
    if meta.get("kind").and_then(Value::as_str) != Some("change") {
        return Ok(not_found());
    }

    match run_git_capped(
        &repo_dir,
        &step_args(
            &prefix,
            &[
                "diff-tree",
                "--root",
                "-p",
                "-r",
                "--full-index",
                "--no-ext-diff",
                "--no-textconv",
                resolved.as_str(),
            ],
        ),
        MAX_DIFF_BYTES,
        deadline,
    ) {
        GitRunOutcome::Completed { text, overflowed } => {
            Ok(json!({ "diff": text, "truncated": overflowed }))
        }
        GitRunOutcome::Failed(stderr) => {
            Ok(json!({ "error": "git_failed", "message": stderr }))
        }
        GitRunOutcome::Unavailable => {
            Ok(error_envelope(&GitOutcome::Unavailable).expect("failure outcome"))
        }
        GitRunOutcome::Timeout => {
            Ok(error_envelope(&GitOutcome::Timeout).expect("failure outcome"))
        }
    }
}
