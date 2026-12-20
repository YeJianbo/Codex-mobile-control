//! Read-only Git change snapshot for deterministic DAG diff nodes.
//!
//! Mounted by `workspace_diff` as the `dag_diff` kind. The caller keeps
//! workspace authorization and real-path resolution; `root` is the already
//! authorized project directory and git runs there with a fixed argv, no
//! stdin, no external diff/textconv and a bounded total deadline. Output
//! overflows and failures are error envelopes (never a truncated success).
//! Rename detection is disabled so a rename emits both the old-path deletion
//! and the new-path addition; `-z` keeps unicode, spaces and arrow-like names
//! verbatim, and `--relative` keeps subdirectory roots cwd-relative.
use super::{
    error_envelope, js_parse_int, root, run_git, GitOutcome, LIST_OUTPUT_CAP, TOTAL_BUDGET,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::Instant;

const UNTRACKED_FILE_LIMIT: u64 = 1024 * 1024;
const UNTRACKED_BINARY_PROBE: usize = 8192;
// Bound total untracked content inspected in one snapshot. Exceeding it is a
// reported failure, not a partial snapshot that could look verified.
const UNTRACKED_TOTAL_READ_CAP: usize = LIST_OUTPUT_CAP;

struct DiffFileStat {
    path: String,
    insertions: i64,
    deletions: i64,
    binary: bool,
}

fn failure(outcome: GitOutcome) -> Value {
    error_envelope(&outcome)
        .unwrap_or_else(|| json!({ "error": "git_failed", "message": "unexpected git failure" }))
}

fn baseline_ref(input: &Value) -> Result<String, String> {
    match input.get("baselineRef") {
        None | Some(Value::Null) => Ok("HEAD".to_owned()),
        Some(Value::String(text)) => Ok(text.clone()),
        Some(_) => Err("bad baselineRef".into()),
    }
}

fn parse_numstat(text: &str) -> Result<Vec<DiffFileStat>, String> {
    let mut files = Vec::new();
    for record in text.split('\0') {
        if record.is_empty() {
            continue;
        }
        let mut fields = record.splitn(3, '\t');
        let add = fields.next().ok_or("malformed numstat record")?;
        let del = fields.next().ok_or("malformed numstat record")?;
        let path = fields.next().ok_or("malformed numstat record")?;
        if path.is_empty() {
            return Err("malformed numstat record".into());
        }
        let binary = add == "-" || del == "-";
        files.push(DiffFileStat {
            path: path.to_owned(),
            insertions: if binary { 0 } else { js_parse_int(add) },
            deletions: if binary { 0 } else { js_parse_int(del) },
            binary,
        });
    }
    Ok(files)
}

fn join_untracked(root: &Path, relative: &str) -> Option<PathBuf> {
    if relative.is_empty() {
        return None;
    }
    let relative = Path::new(relative);
    if relative.is_absolute() {
        return None;
    }
    let mut target = root.to_path_buf();
    for component in relative.components() {
        match component {
            Component::Normal(part) => target.push(part),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(target)
}

fn is_regular_untracked(meta: &std::fs::Metadata) -> bool {
    if !meta.is_file() || meta.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    true
}

fn untracked_stat(
    root: &Path,
    relative: &str,
    read_budget: &mut usize,
    deadline: Instant,
) -> Result<DiffFileStat, GitOutcome> {
    if Instant::now() >= deadline {
        return Err(GitOutcome::Timeout);
    }
    let mut stat = DiffFileStat {
        path: relative.to_owned(),
        insertions: 0,
        deletions: 0,
        binary: false,
    };
    let absolute = join_untracked(root, relative)
        .ok_or_else(|| GitOutcome::Failed("invalid untracked file path".into()))?;
    let read_error = |e: std::io::Error| GitOutcome::Failed(format!("cannot inspect untracked file: {e}"));
    let meta = std::fs::symlink_metadata(&absolute).map_err(read_error)?;
    if !is_regular_untracked(&meta) {
        return Ok(stat);
    }
    let size = meta.len();
    if size == 0 || size > UNTRACKED_FILE_LIMIT {
        return Ok(stat);
    }
    let size = size as usize;
    if *read_budget < size {
        return Err(GitOutcome::Overflow);
    }
    // A regular file can still sit below a junction. Resolve its parents
    // before opening it and never read the contents of an external target.
    let resolved = std::fs::canonicalize(&absolute).map_err(read_error)?;
    if !resolved.starts_with(root) {
        return Err(GitOutcome::Failed("untracked file outside workspace".into()));
    }
    let file = std::fs::File::open(resolved).map_err(read_error)?;
    let mut bytes = Vec::with_capacity(size);
    let limit = (*read_budget).min(UNTRACKED_FILE_LIMIT as usize);
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(read_error)?;
    if bytes.len() > limit {
        return Err(GitOutcome::Overflow);
    }
    *read_budget = read_budget.saturating_sub(bytes.len());
    let probe = &bytes[..bytes.len().min(UNTRACKED_BINARY_PROBE)];
    if probe.contains(&0) {
        stat.binary = true;
        return Ok(stat);
    }
    let text = String::from_utf8_lossy(&bytes);
    if !text.is_empty() {
        let newlines = text.bytes().filter(|&byte| byte == b'\n').count();
        let lines = newlines + if text.ends_with('\n') { 0 } else { 1 };
        stat.insertions = i64::try_from(lines).unwrap_or(i64::MAX);
    }
    Ok(stat)
}

fn file_json(stat: DiffFileStat) -> Value {
    let DiffFileStat {
        path,
        insertions,
        deletions,
        binary,
    } = stat;
    json!({
        "path": path,
        "insertions": insertions,
        "deletions": deletions,
        "binary": binary,
    })
}

pub fn run(input: &Value) -> Result<Value, String> {
    let root_dir = std::fs::canonicalize(root(input)?).map_err(|e| e.to_string())?;
    let baseline = baseline_ref(input)?;
    let deadline = Instant::now() + TOTAL_BUDGET;
    let mut remaining_output = LIST_OUTPUT_CAP;

    let diff_args = [
        "--no-pager",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--numstat",
        "-z",
        "--relative",
        "--end-of-options",
        baseline.as_str(),
        "--",
        ".",
    ];
    let diff_output = match run_git(
        &root_dir,
        &diff_args,
        remaining_output,
        deadline,
        false,
    ) {
        GitOutcome::Ok(text) => text,
        outcome => return Ok(failure(outcome)),
    };
    remaining_output = remaining_output.saturating_sub(diff_output.len());
    let mut files = match parse_numstat(&diff_output) {
        Ok(files) => files,
        Err(message) => {
            return Ok(json!({ "error": "git_failed", "message": message }));
        }
    };
    let mut seen: HashSet<String> = files.iter().map(|file| file.path.clone()).collect();

    let untracked_output = match run_git(
        &root_dir,
        &[
            "--no-pager",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
        ],
        remaining_output,
        deadline,
        false,
    ) {
        GitOutcome::Ok(text) => text,
        outcome => return Ok(failure(outcome)),
    };

    let mut read_budget = UNTRACKED_TOTAL_READ_CAP;
    for relative in untracked_output.split('\0') {
        if relative.is_empty() {
            continue;
        }
        if !seen.insert(relative.to_owned()) {
            continue;
        }
        match untracked_stat(&root_dir, relative, &mut read_budget, deadline) {
            Ok(stat) => files.push(stat),
            Err(outcome) => return Ok(failure(outcome)),
        }
    }

    let mut snapshot = json!({});
    snapshot["files"] = Value::Array(files.into_iter().map(file_json).collect());
    Ok(snapshot)
}
