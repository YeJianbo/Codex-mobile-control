use super::upload_refs::{parse_payload, payload_error, UploadRef};
use rusqlite::{
    params, Connection, Error, OpenFlags, OptionalExtension, Result, TransactionBehavior,
};
use std::collections::HashSet;
fn parse_ref(value: &Value) -> Result<UploadRef> {
    let kind = value
        .get("kind")
        .and_then(Value::as_str)
        .ok_or(Error::InvalidQuery)?;
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or(Error::InvalidQuery)?;
    Ok(UploadRef {
        kind: kind.to_string(),
        id: id.to_string(),
    })
}

fn save_draft(db: &Connection, owner: &str, refs: &[UploadRef]) -> Result<()> {
    let payload = serde_json::to_string(refs).map_err(payload_error)?;
    db.execute(
        "INSERT INTO upload_drafts(owner,payload) VALUES (?1,?2)
         ON CONFLICT(owner) DO UPDATE SET payload=excluded.payload",
        params![owner, payload],
    )?;
    Ok(())
}

fn draft(db: &Connection, input: &Value) -> Result<()> {
    let owner = input
        .get("owner")
        .and_then(Value::as_str)
        .filter(|owner| !owner.is_empty())
        .ok_or(Error::InvalidQuery)?;
    if let Some(items) = input.get("items") {
        let items = items.as_array().ok_or(Error::InvalidQuery)?;
        let mut seen = HashSet::new();
        let mut refs = Vec::new();
        for item in items {
            let item = parse_ref(item)?;
            if seen.insert(format!("{}:{}", item.kind, item.id)) {
                refs.push(item);
            }
        }
        if refs.is_empty() {
            db.execute("DELETE FROM upload_drafts WHERE owner=?1", [owner])?;
            return Ok(());
        }
        save_draft(db, owner, &refs)
    } else if let Some(item) = input.get("item") {
        let item = parse_ref(item)?;
        let existing = db
            .query_row(
                "SELECT payload FROM upload_drafts WHERE owner=?1",
                [owner],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let mut refs = match existing {
            Some(payload) => parse_payload(&payload)?,
            None => Vec::new(),
        };
        if refs
            .iter()
            .any(|ref_item| ref_item.kind == item.kind && ref_item.id == item.id)
        {
            return Ok(());
        }
        refs.push(item);
        save_draft(db, owner, &refs)
    } else {
        Err(Error::InvalidQuery)
    }
}

use serde_json::{json, Value};
use std::{fs, path::Path, time::Duration};

pub fn write(input: Value) -> rusqlite::Result<Value> {
    let file = Path::new(input["file"].as_str().ok_or(Error::InvalidQuery)?);
    if input["action"].as_str() == Some("zcode_images") {
        return save_zcode_images(&input, file);
    }
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    match input["action"].as_str() {
        Some("draft") => {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            draft(&tx, &input)?;
            tx.commit()?;
            Ok(json!({"status":"ok"}))
        }
        Some("cleanup") => {
            let root = file.parent().ok_or(Error::InvalidQuery)?.join("uploads");
            let items = input["items"]
                .as_array()
                .filter(|v| v.len() <= 1000)
                .ok_or(Error::InvalidQuery)?;
            let result = cleanup(&mut db, &root, items)?;
            Ok(json!({"status":"ok","result":result}))
        }
        _ => Err(Error::InvalidQuery),
    }
}

enum ZcodeTarget {
    Cached,
    Missing,
    Invalid,
}

fn zcode_root_state(root: &Path) -> std::result::Result<bool, ()> {
    match fs::symlink_metadata(root) {
        Ok(metadata) => {
            if super::upload_files::is_link_or_reparse(&metadata) || !metadata.is_dir() {
                Err(())
            } else {
                Ok(true)
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(()),
    }
}

fn zcode_target_state(target: &Path) -> ZcodeTarget {
    match fs::symlink_metadata(target) {
        Ok(metadata) => {
            if super::upload_files::is_link_or_reparse(&metadata) || !metadata.is_file() {
                ZcodeTarget::Invalid
            } else if metadata.len() > 0 {
                ZcodeTarget::Cached
            } else {
                ZcodeTarget::Missing
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ZcodeTarget::Missing,
        Err(_) => ZcodeTarget::Invalid,
    }
}

fn safe_zcode_session_id(value: &str) -> bool {
    if value.is_empty() || value == "." || value == ".." || value.len() > 512 {
        return false;
    }
    if value
        .chars()
        .any(|c| c == '/' || c == '\\' || c == ':' || c == '\0' || c.is_control())
    {
        return false;
    }
    let mut components = Path::new(value).components();
    matches!(components.next(), Some(std::path::Component::Normal(_))) && components.next().is_none()
}

fn decode_zcode_base64(payload: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    let decoder = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let decode = |bytes: &[u8]| -> Option<Vec<u8>> {
        let decoded = decoder.decode(bytes).ok()?;
        if decoded.is_empty() {
            None
        } else {
            Some(decoded)
        }
    };
    if let Some(bytes) = decode(payload.as_bytes()) {
        return Some(bytes);
    }
    let mut compact = Vec::with_capacity(payload.len());
    compact.extend(payload.bytes().filter(|byte| !byte.is_ascii_whitespace()));
    while compact.last() == Some(&b'=') {
        compact.pop();
    }
    if compact.is_empty() {
        return None;
    }
    decode(&compact)
}

fn zcode_artifact_bytes(
    artifact_name: &str,
    session_id: &str,
    zcode_home: Option<&str>,
) -> Option<Vec<u8>> {
    if !safe_zcode_session_id(session_id) {
        return None;
    }
    let home = zcode_home.filter(|value| !value.is_empty())?;
    let dir = Path::new(home).join("cli").join("artifacts").join(session_id);
    let suffix = format!("{artifact_name}.txt");
    let mut selected = None;
    for entry in fs::read_dir(&dir).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.ends_with(&suffix) {
            selected = Some(name.to_owned());
            break;
        }
    }
    let file_name = selected?;
    let raw = fs::read(dir.join(&file_name)).ok()?;
    let text = String::from_utf8_lossy(&raw);
    let trimmed = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let rest = trimmed.strip_prefix("data:")?;
    let delimiter = rest.find(|c: char| c == ';' || c == ',')?;
    if delimiter == 0 {
        return None;
    }
    let payload = rest[delimiter..].strip_prefix(";base64,")?;
    decode_zcode_base64(payload)
}

fn zcode_image_bytes(
    item: &Value,
    session_id: &str,
    zcode_home: Option<&str>,
) -> Option<Vec<u8>> {
    if let Some(source) = item
        .get("sourcePath")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        if let Ok(bytes) = fs::read(source) {
            return if bytes.is_empty() { None } else { Some(bytes) };
        }
    }
    if let Some(artifact_name) = item
        .get("artifactName")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return zcode_artifact_bytes(artifact_name, session_id, zcode_home);
    }
    if let Some(path) = item
        .get("filePath")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return fs::read(path).ok().filter(|bytes| !bytes.is_empty());
    }
    None
}

fn write_zcode_image(root: &Path, id: &str, bytes: &[u8]) -> bool {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp = root.join(format!(
        ".{id}.{}.{}.{}.tmp",
        std::process::id(),
        stamp,
        sequence
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    let mut file = match options.open(&temp) {
        Ok(file) => file,
        Err(_) => return false,
    };
    let failed = file.write_all(bytes).is_err();
    drop(file);
    if failed {
        let _ = fs::remove_file(&temp);
        return false;
    }
    let target = root.join(id);
    if fs::rename(&temp, &target).is_err() {
        // Some filesystems do not replace an existing empty invalid cache file.
        if matches!(zcode_target_state(&target), ZcodeTarget::Missing)
            && fs::remove_file(&target).is_ok()
            && fs::rename(&temp, &target).is_ok()
        {
            return true;
        }
        let _ = fs::remove_file(&temp);
        return false;
    }
    true
}

fn save_zcode_image(
    root: &Path,
    item: &Value,
    session_id: &str,
    zcode_home: Option<&str>,
) -> bool {
    let Some(id) = item.get("id").and_then(Value::as_str) else {
        return false;
    };
    if !super::upload_files::valid_image_id(id) {
        return false;
    }
    match zcode_root_state(root) {
        Err(()) => return false,
        Ok(true) => match zcode_target_state(&root.join(id)) {
            ZcodeTarget::Cached => return true,
            ZcodeTarget::Invalid => return false,
            ZcodeTarget::Missing => {}
        },
        Ok(false) => {}
    }
    let Some(bytes) = zcode_image_bytes(item, session_id, zcode_home) else {
        return false;
    };
    if bytes.is_empty() {
        return false;
    }
    match zcode_root_state(root) {
        Err(()) => return false,
        Ok(false) => {
            if fs::create_dir_all(root).is_err() {
                return false;
            }
        }
        Ok(true) => {}
    }
    if !matches!(zcode_root_state(root), Ok(true)) {
        return false;
    }
    match zcode_target_state(&root.join(id)) {
        ZcodeTarget::Cached => return true,
        ZcodeTarget::Invalid => return false,
        ZcodeTarget::Missing => {}
    }
    write_zcode_image(root, id, &bytes)
}

fn save_zcode_images(input: &Value, file: &Path) -> rusqlite::Result<Value> {
    let root = file.parent().ok_or(Error::InvalidQuery)?.join("uploads");
    let items = input["items"].as_array().ok_or(Error::InvalidQuery)?;
    let session_id = input["sessionId"].as_str().unwrap_or("");
    let zcode_home = input["zcodeHome"].as_str();
    let mut results = Vec::with_capacity(items.len());
    for item in items {
        results.push(Value::Bool(save_zcode_image(
            &root,
            item,
            session_id,
            zcode_home,
        )));
    }
    Ok(json!({"status":"ok","result":{"items":results}}))
}

fn cleanup(db: &mut Connection, root: &Path, items: &[Value]) -> rusqlite::Result<Value> {
    let mut deleted_count = 0;
    let mut deleted_bytes = 0u64;
    let mut skipped = Vec::new();
    let mut failed = Vec::new();
    // data_version is comparable only on this connection. Reuse the reference
    // set until another connection commits. Never keep a writer lock across
    // the whole batch, or while scanning a large attachment directory.
    let version =
        |conn: &Connection| conn.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0));
    let snapshot = db.transaction()?;
    let mut revision = version(&snapshot)?;
    let mut protected = super::upload_refs::protections(&snapshot)?;
    snapshot.commit()?;
    for item in items {
        let id = item["id"].as_str().ok_or(Error::InvalidQuery)?;
        let kind = item["kind"].as_str().ok_or(Error::InvalidQuery)?;
        let key = format!("{kind}:{id}");
        if let Some(reason) = protected.get(&key) {
            skipped.push(json!({"id":id,"reason":reason}));
            continue;
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = version(&tx)?;
        if current != revision {
            protected = super::upload_refs::protections(&tx)?;
            revision = current;
        }
        if let Some(reason) = protected.get(&key) {
            skipped.push(json!({"id":id,"reason":reason}));
            continue;
        }
        let row = match super::upload_files::inspect(root, kind, id) {
            Ok(Some(row)) => row,
            Ok(None) => {
                skipped.push(json!({"id":id,"reason":"附件已不存在或不是可管理的文件"}));
                continue;
            }
            Err(e) => {
                failed.push(json!({"id":id,"reason":e.to_string()}));
                continue;
            }
        };
        // Delete only the validated members. A new unknown entry must prevent
        // removal of the directory, never be swept up by recursive removal.
        let removed = (|| -> std::io::Result<()> {
            for (index, (path, size)) in row.parts.iter().enumerate() {
                fs::remove_file(path)?;
                if index == 0 {
                    deleted_count += 1;
                }
                deleted_bytes += size;
            }
            if kind == "file" {
                fs::remove_dir(root.join("files").join(id))?;
            }
            Ok(())
        })();
        tx.commit()?;
        if let Err(e) = removed {
            failed.push(json!({"id":id,"reason":e.to_string()}));
        }
    }
    Ok(
        json!({"deletedCount":deleted_count,"deletedBytes":deleted_bytes,"skipped":skipped,"failed":failed}),
    )
}
