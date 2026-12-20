//! Sidebar project roots: mirror listProjects / listProjectRootsWithStatus
//! without caching or per-root threads; filesystem state is read directly.

use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;

fn hash_id(lower_path: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = digest(&SHA256, lower_path.as_bytes());
    let mut id = String::with_capacity(16);
    for &byte in &digest.as_ref()[..8] {
        id.push(HEX[(byte >> 4) as usize] as char);
        id.push(HEX[(byte & 0xf) as usize] as char);
    }
    id
}

// Match Node path.basename on the host platform for canonical absolute roots.
#[cfg(windows)]
fn basename(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut end = bytes.len();
    while end > 0 && (bytes[end - 1] == b'\\' || bytes[end - 1] == b'/') {
        end -= 1;
    }
    if end == 0 {
        return String::new();
    }
    let mut start = end;
    while start > 0 && bytes[start - 1] != b'\\' && bytes[start - 1] != b'/' {
        start -= 1;
    }
    let name = &path[start..end];
    if name.len() == 2 && name.as_bytes()[1] == b':' {
        return String::new();
    }
    name.to_string()
}

#[cfg(not(windows))]
fn basename(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == b'/' {
        end -= 1;
    }
    if end == 0 {
        return String::new();
    }
    let mut start = end;
    while start > 0 && bytes[start - 1] != b'/' {
        start -= 1;
    }
    path[start..end].to_string()
}

fn is_directory(path: &str) -> bool {
    fs::metadata(path)
        .map(|meta| meta.is_dir())
        .unwrap_or(false)
}

pub fn run(input: &Value) -> Result<Value, String> {
    let kind = input
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "project_roots: input.kind must be projects or roots".to_string())?;
    let projects = match kind {
        "projects" => true,
        "roots" => false,
        _ => return Err("project_roots: input.kind must be projects or roots".to_string()),
    };
    let raw_roots = input
        .get("roots")
        .and_then(Value::as_array)
        .ok_or_else(|| "project_roots: input.roots must be an array".to_string())?;
    let mut roots = Vec::with_capacity(raw_roots.len());
    for value in raw_roots {
        let root = value
            .as_str()
            .ok_or_else(|| "project_roots: input.roots must contain only strings".to_string())?;
        roots.push(root);
    }

    let mut seen = HashSet::new();
    let mut rows = Vec::with_capacity(roots.len());
    for root in roots {
        let lower = root.to_lowercase();
        if !seen.insert(lower.clone()) {
            continue;
        }
        let exists = is_directory(root);
        if projects {
            if exists {
                rows.push(json!({
                    "id": hash_id(&lower),
                    "name": basename(root),
                    "path": root,
                    "trusted": true,
                }));
            }
        } else {
            rows.push(json!({
                "path": root,
                "name": basename(root),
                "exists": exists,
            }));
        }
    }
    Ok(Value::Array(rows))
}
