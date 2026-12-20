//! Read-only workspace directory scan for listDirectory.
//! Input: `{"root":"<authorized absolute directory>","projectRoot":"<authorized absolute project directory>"?}`.
//! Output: final rows in readdir order:
//! `{"name","kind","size"?,"modifiedMs","modifiedAt","path"?}`.
//! `path` is the portable (forward-slash) path relative to `projectRoot`
//! and is present only when `projectRoot` was supplied and the listed
//! directory is inside it. `modifiedMs` and `modifiedAt` carry the same
//! instant; `modifiedMs` stays so older clients that only send `root`
//! keep working unchanged. `IGNORED_NAMES` entries are filtered before
//! any metadata call. Root failures carry the former Node scan's errors
//! as envelopes: `{"error":"not_directory"}`, `{"error":"not_found"}`
//! for a missing root (including a dangling root link) and
//! `{"error":"permission_denied"}` when root stat/read_dir is denied.
//! Entry links keep the followed target's size/time with non-directory
//! kind and are skipped when dangling or unstat-able. Other root errors
//! return `Err` so the caller reports the service as unavailable.

use serde_json::{json, Map, Value};
use std::fs::{self, Metadata};
use std::io::ErrorKind;
use std::path::Path;
use std::time::UNIX_EPOCH;

/// Names never listed (the former Node scan's ignored set).
const IGNORED_NAMES: [&str; 6] = [".git", "node_modules", ".gradle", "dist", "build", ".idea"];

pub fn run(input: &Value) -> Result<Value, String> {
    let root = Path::new(input["root"].as_str().ok_or("missing root")?);
    let project_root = input["projectRoot"]
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute());
    let root_metadata = match fs::metadata(root) {
        Ok(metadata) => metadata,
        Err(error) => {
            return match root_error(&error) {
                Some(value) => Ok(value),
                None => Err("directory unavailable".into()),
            };
        }
    };
    if !root_metadata.is_dir() {
        return Ok(json!({"error": "not_directory"}));
    }

    let read_dir = match fs::read_dir(root) {
        Ok(read_dir) => read_dir,
        Err(error) => {
            return match root_error(&error) {
                Some(value) => Ok(value),
                None => Err("directory unavailable".into()),
            };
        }
    };
    let mut rows = Vec::new();
    for entry in read_dir {
        let entry = entry.map_err(|_| "directory unavailable")?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if IGNORED_NAMES.contains(&name.as_str()) {
            continue;
        }
        // DirEntry::metadata is the symlink_metadata equivalent without
        // rebuilding the full path for every entry.
        let Ok(lstat) = entry.metadata() else {
            continue;
        };
        let link = is_link_or_reparse(&lstat);
        let (is_directory, metadata): (bool, Metadata) = if link {
            // Keep the Node listDirectory contract: a link uses its own name
            // and non-directory kind, while stat follows it for size and time.
            // A dangling link fails stat and is skipped like a missing file.
            let Ok(target) = fs::metadata(entry.path()) else {
                continue;
            };
            (false, target)
        } else {
            (lstat.is_dir(), lstat)
        };
        let Some(modified_ms) = modified_ms(&metadata) else {
            continue;
        };
        let mut row = Map::new();
        row.insert("name".into(), Value::String(name.clone()));
        row.insert(
            "kind".into(),
            Value::String(
                if is_directory { "directory" } else { "file" }.to_string(),
            ),
        );
        if !is_directory {
            row.insert("size".into(), json!(metadata.len()));
        }
        row.insert("modifiedMs".into(), json!(modified_ms));
        row.insert(
            "modifiedAt".into(),
            Value::String(modified_at_iso(modified_ms)),
        );
        if let Some(project_root) = project_root {
            if let Some(relative) = portable_relative(project_root, root, &name) {
                row.insert("path".into(), Value::String(relative));
            }
        }
        rows.push(Value::Object(row));
    }
    Ok(Value::Array(rows))
}

/// Business envelope for a failed root stat/read_dir, or `None` for a
/// service failure the caller should report as unavailable.
fn root_error(error: &std::io::Error) -> Option<Value> {
    match error.kind() {
        ErrorKind::NotFound => Some(json!({"error": "not_found"})),
        ErrorKind::PermissionDenied => Some(json!({"error": "permission_denied"})),
        _ => None,
    }
}

/// Portable (forward-slash) path of `name` inside `listed_root`, relative
/// to `project_root`; `None` when the listed directory is not inside it.
fn portable_relative(project_root: &Path, listed_root: &Path, name: &str) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for component in listed_root.strip_prefix(project_root).ok()?.components() {
        parts.push(component.as_os_str().to_str()?.to_string());
    }
    parts.push(name.to_string());
    Some(parts.join("/"))
}

/// Format epoch milliseconds exactly as Node `Date#toISOString` does,
/// including the signed six-digit expanded years outside 0000..=9999.
fn modified_at_iso(modified_ms: i64) -> String {
    let days = modified_ms.div_euclid(86_400_000);
    let ms_of_day = modified_ms.rem_euclid(86_400_000);
    let hour = ms_of_day / 3_600_000;
    let rem = ms_of_day % 3_600_000;
    let minute = rem / 60_000;
    let rem = rem % 60_000;
    let (second, millisecond) = (rem / 1_000, rem % 1_000);
    let (year, month, day) = civil_from_days(days);
    if (0..=9999).contains(&year) {
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millisecond:03}Z")
    } else {
        let sign = if year < 0 { '-' } else { '+' };
        format!(
            "{sign}{:06}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millisecond:03}Z",
            year.unsigned_abs()
        )
    }
}

/// Days since 1970-01-01 to a proleptic Gregorian (year, month, day)
/// (Howard Hinnant's civil_from_days).
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097); // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let mut year = yoe + era * 400;
    // Days before March-year `yoe` within the era: 365 per year plus the
    // leap days whose February falls inside those March-years (calendar
    // years 1..=yoe). The /400 leap term cannot fire for yoe <= 399.
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    if month <= 2 {
        year += 1;
    }
    (year, month, day)
}

fn is_link_or_reparse(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn modified_ms(metadata: &Metadata) -> Option<i64> {
    let modified = metadata.modified().ok()?;
    let nanos = match modified.duration_since(UNIX_EPOCH) {
        Ok(duration) => i128::try_from(duration.as_nanos()).ok()?,
        Err(error) => -i128::try_from(error.duration().as_nanos()).ok()?,
    };
    // Node's Stats.mtime rounds to the nearest millisecond; match it exactly
    // so Windows FILETIME sub-millisecond values produce the same ISO string.
    i64::try_from((nanos + 500_000).div_euclid(1_000_000)).ok()
}
