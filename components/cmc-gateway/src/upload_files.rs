use serde_json::Value;
use std::fs::{self, Metadata};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub kind: String,
    pub id: String,
    pub name: String,
    pub size: u64,
    pub created_ms: u64,
    pub parts: Vec<(PathBuf, u64)>,
}

pub fn inspect(root: &Path, kind: &str, id: &str) -> io::Result<Option<Item>> {
    let valid = match kind {
        "image" => valid_image_id(id),
        "file" => valid_file_id(id),
        _ => false,
    };
    if !valid || root_metadata(root)?.is_none() {
        return Ok(None);
    }
    Ok(match kind {
        "image" => inspect_image(root, id),
        "file" => inspect_file(root, id),
        _ => None,
    })
}

fn inspect_image(root: &Path, id: &str) -> Option<Item> {
    let target = root.join(id);
    let metadata = plain_metadata(&target)?;
    let meta = plain_metadata(&root.join(format!("{id}.json")));
    image(root, id, metadata, meta)
}
pub(super) fn image(
    root: &Path,
    id: &str,
    metadata: Metadata,
    meta: Option<Metadata>,
) -> Option<Item> {
    let target = root.join(id);
    if !metadata.is_file() {
        return None;
    }
    let mut name = id.to_string();
    let mut size = metadata.len();
    let mut parts = vec![(target, metadata.len())];
    let meta_path = root.join(format!("{id}.json"));
    if let Some(meta) = meta {
        if meta.is_file() {
            if let Some(data) = read_json(&meta_path) {
                if data.get("id").and_then(Value::as_str) == Some(id) {
                    name = meta_name(&data, &name);
                }
            }
            let meta_size = meta.len();
            size += meta_size;
            parts.push((meta_path, meta_size));
        }
    }
    Some(Item {
        kind: "image".to_string(),
        id: id.to_string(),
        name,
        size,
        created_ms: created_ms(&metadata),
        parts,
    })
}

fn inspect_file(root: &Path, id: &str) -> Option<Item> {
    let files = root.join("files");
    let files_metadata = plain_metadata(&files)?;
    if !files_metadata.is_dir() {
        return None;
    }
    let folder = files.join(id);
    let folder_metadata = plain_metadata(&folder)?;
    if !folder_metadata.is_dir() {
        return None;
    }
    for entry in fs::read_dir(&folder).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        if name != "content" && name != "meta.json" {
            return None;
        }
    }
    let content = folder.join("content");
    let meta_path = folder.join("meta.json");
    let content_metadata = plain_metadata(&content)?;
    let meta_metadata = plain_metadata(&meta_path)?;
    if !content_metadata.is_file() || !meta_metadata.is_file() {
        return None;
    }
    let data = read_json(&meta_path)?;
    if data.get("id").and_then(Value::as_str) != Some(id) {
        return None;
    }
    let size = content_metadata.len() + meta_metadata.len();
    let parts = vec![
        (content, content_metadata.len()),
        (meta_path, meta_metadata.len()),
    ];
    Some(Item {
        kind: "file".to_string(),
        id: id.to_string(),
        name: meta_name(&data, id),
        size,
        created_ms: created_ms(&folder_metadata),
        parts,
    })
}

pub(super) fn root_metadata(root: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(root) {
        Ok(metadata) => Ok(if is_link_or_reparse(&metadata) || !metadata.is_dir() {
            None
        } else {
            Some(metadata)
        }),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn plain_metadata(path: &Path) -> Option<Metadata> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if is_link_or_reparse(&metadata) {
        None
    } else {
        Some(metadata)
    }
}

pub(super) fn is_link_or_reparse(metadata: &Metadata) -> bool {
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

fn read_json(path: &Path) -> Option<Value> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if is_link_or_reparse(&metadata) || !metadata.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    // The gateway writes small JSON descriptors, never attachment bodies here.
    file.take(65537).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 65536 {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn meta_name(data: &Value, fallback: &str) -> String {
    match data.get("name") {
        Some(Value::String(name)) if !name.is_empty() => name.clone(),
        Some(Value::Number(number)) if number.as_f64() != Some(0.0) => number.to_string(),
        Some(Value::Bool(true)) => "true".to_string(),
        _ => fallback.to_string(),
    }
}

pub(super) fn valid_image_id(id: &str) -> bool {
    [".png", ".jpg", ".gif", ".webp"]
        .into_iter()
        .find_map(|extension| id.strip_suffix(extension))
        .is_some_and(valid_uuid_chars)
}

fn valid_file_id(id: &str) -> bool {
    valid_uuid_chars(id)
}

fn valid_uuid_chars(value: &str) -> bool {
    value.len() == 36
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-')
}

fn created_ms(metadata: &Metadata) -> u64 {
    time_ms(metadata.created())
        .filter(|value| *value != 0)
        .or_else(|| time_ms(metadata.modified()))
        .unwrap_or(0)
}

fn time_ms(time: io::Result<SystemTime>) -> Option<u64> {
    let duration = time.ok()?.duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(duration.as_millis()).ok()
}
