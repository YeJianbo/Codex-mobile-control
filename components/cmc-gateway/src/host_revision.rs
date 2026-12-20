use serde_json::{json, Value};
use std::cmp::Ordering;
use std::path::{Path, PathBuf, MAIN_SEPARATOR};

// Host revision fingerprints, computed in the reader process so the
// gateway's module load never synchronously walks the installed tree.
//
// Two input shapes share the `runtime_revision` op:
//
// * Legacy: `{"files": [[path, name], ...]}` -> revision hex string.
//   The caller supplied the ordered file list; hashing is unchanged.
// * Unified: `{"roots": [...], "exclude": [path, ...], "policy": [{"name":..,
//   "path":..}], "package": path}` -> `{revision, policyRevision,
//   version}`. Traversal, the policy hash and the package version are
//   computed here in one pass over the tree.
//
// Hash framing is byte-for-byte the previous implementation: for each
// file, `name` then NUL, the bytes, then NUL, fed to SHA-256 in list
// order. Policy entries follow the same framing with their literal
// caller-supplied names; a missing policy file contributes only the
// empty byte string between the two NULs, exactly as before.

fn hex(hash: &[u8]) -> String {
    hash.iter().map(|b| format!("{b:02x}")).collect()
}

// Stable traversal order, including names that differ only by case.
fn entry_order(a: &str, b: &str) -> Ordering {
    a.to_lowercase()
        .cmp(&b.to_lowercase())
        .then_with(|| a.cmp(b))
}

fn hash_files(files: &[(PathBuf, String)]) -> Result<String, String> {
    use ring::digest::{Context, SHA256};
    let mut hash = Context::new(&SHA256);
    // Bound open handles and buffers even when the installation has many files.
    for batch in files.chunks(128) {
        let mut contents = vec![Vec::new(); batch.len()];
        std::thread::scope(|scope| {
            let width = batch.len().div_ceil(4);
            let mut jobs = Vec::new();
            for (paths, slots) in batch.chunks(width).zip(contents.chunks_mut(width)) {
                jobs.push(scope.spawn(move || {
                    for ((path, _), slot) in paths.iter().zip(slots) {
                        *slot = std::fs::read(path).map_err(|_| "read failed")?;
                    }
                    Ok::<_, &str>(())
                }));
            }
            for job in jobs {
                job.join().map_err(|_| "reader failed")??;
            }
            Ok::<_, &str>(())
        })?;
        for ((_, name), bytes) in batch.iter().zip(contents) {
            hash.update(name.as_bytes());
            hash.update(&[0]);
            hash.update(&bytes);
            hash.update(&[0]);
        }
    }
    Ok(hex(hash.finish().as_ref()))
}

fn scan(
    directory: &Path,
    root: &Path,
    exclude: &[PathBuf],
    files: &mut Vec<(PathBuf, String)>,
) -> Result<(), String> {
    let mut entries: Vec<(String, PathBuf, std::fs::FileType)> = Vec::new();
    let read = std::fs::read_dir(directory).map_err(|_| "host revision unavailable")?;
    for entry in read {
        let entry = entry.map_err(|_| "host revision unavailable")?;
        let file_type = entry.file_type().map_err(|_| "host revision unavailable")?;
        entries.push((
            entry.file_name().to_string_lossy().into_owned(),
            entry.path(),
            file_type,
        ));
    }
    entries.sort_by(|a, b| entry_order(&a.0, &b.0));
    for (name, path, file_type) in entries {
        if file_type.is_dir() {
            if name != "node_modules" {
                scan(&path, root, exclude, files)?;
            }
        } else if file_type.is_file()
            && !name.contains(".test.")
            && matches!(
                name.rsplit_once('.').map(|(_, ext)| ext),
                Some("js" | "ts" | "mjs" | "cjs" | "mts" | "cts" | "py")
            )
            && !exclude.contains(&path)
        {
            let relative = path
                .strip_prefix(root)
                .map_err(|_| "host revision unavailable")?;
            let mut label = String::new();
            for (index, component) in relative.components().enumerate() {
                if index > 0 {
                    label.push(MAIN_SEPARATOR);
                }
                label.push_str(&component.as_os_str().to_string_lossy());
            }
            files.push((path, label));
        }
    }
    Ok(())
}

fn policy_revision(input: &Value) -> Result<String, String> {
    use ring::digest::{Context, SHA256};
    let mut hash = Context::new(&SHA256);
    if let Some(policy) = input.get("policy") {
        let policy = policy.as_array().ok_or("bad policy")?;
        for entry in policy {
            let name = entry["name"].as_str().ok_or("bad policy")?;
            let path = entry["path"].as_str().ok_or("bad policy")?;
            hash.update(name.as_bytes());
            hash.update(&[0]);
            match std::fs::read(path) {
                Ok(bytes) => hash.update(&bytes),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("host revision unavailable".into()),
            }
            hash.update(&[0]);
        }
    }
    Ok(hex(hash.finish().as_ref()))
}

fn package_version(input: &Value) -> String {
    let Some(path) = input.get("package").and_then(Value::as_str) else {
        return String::new();
    };
    let Ok(bytes) = std::fs::read(path) else {
        return String::new();
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return String::new();
    };
    match value.get("version") {
        Some(Value::String(version)) => version.clone(),
        Some(Value::Number(version)) => version.to_string(),
        _ => String::new(),
    }
}

pub fn host_revision(input: &Value) -> Result<Value, String> {
    let roots = input
        .get("roots")
        .and_then(Value::as_array)
        .ok_or("missing roots")?;
    if roots.is_empty() {
        return Err("missing roots".into());
    }
    let exclude = match input.get("exclude") {
        None => Vec::new(),
        Some(Value::String(path)) => vec![PathBuf::from(path)],
        Some(Value::Array(paths)) => paths
            .iter()
            .map(|path| path.as_str().map(PathBuf::from).ok_or("bad exclusion"))
            .collect::<Result<Vec<_>, _>>()?,
        _ => return Err("bad exclusion".to_string()),
    };
    let mut files = Vec::new();
    for root in roots {
        let root = PathBuf::from(root.as_str().ok_or("bad root")?);
        scan(&root, &root, &exclude, &mut files)?;
    }
    let revision = hash_files(&files)?;
    let policy_revision = policy_revision(input)?;
    Ok(json!({
        "revision": revision,
        "policyRevision": policy_revision,
        "version": package_version(input),
    }))
}

pub fn runtime_revision(input: &Value) -> Result<Value, String> {
    // Unified mode is selected by `roots`; the legacy caller that only
    // sends `files` keeps the original string reply and framing.
    if input.get("roots").is_some() {
        return host_revision(input);
    }
    let files: Vec<(PathBuf, String)> = input["files"]
        .as_array()
        .ok_or("missing files")?
        .iter()
        .map(|f| {
            Ok((
                PathBuf::from(f[0].as_str().ok_or("bad path")?),
                f[1].as_str().ok_or("bad name")?.to_string(),
            ))
        })
        .collect::<Result<_, &'static str>>()?;
    Ok(Value::String(hash_files(&files)?))
}
