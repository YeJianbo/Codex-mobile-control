use ring::rand::{SecureRandom, SystemRandom};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use super::value::{js_number_option, js_strict_eq};

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: u128,
    created: u128,
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct DbStamp {
    main: FileStamp,
    wal: Option<FileStamp>,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let metadata = fs::metadata(path).ok()?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let created = metadata
        .created()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    Some(FileStamp {
        len: metadata.len(),
        modified,
        created,
    })
}

pub(super) fn db_stamp(file: &str) -> Option<DbStamp> {
    let main = file_stamp(Path::new(file))?;
    let wal = file_stamp(Path::new(&format!("{file}-wal")));
    Some(DbStamp { main, wal })
}

pub(super) struct MetadataState {
    pub(super) file: String,
    pub(super) stamp: Option<DbStamp>,
    pub(super) cache_initialized: bool,
    pub(super) cache_file: String,
    pub(super) source_created_at: Value,
    pub(super) rows: Vec<Value>,
    pub(super) revision: String,
    pub(super) sessions_by_id: HashMap<String, Value>,
    pub(super) order: Vec<String>,
    pub(super) expiry_by_id: HashMap<String, f64>,
    pub(super) expires_at: f64,
    pub(super) sessions_valid: bool,
}

impl MetadataState {
    fn new() -> Self {
        Self {
            file: String::new(),
            stamp: None,
            cache_initialized: false,
            cache_file: String::new(),
            source_created_at: Value::Null,
            rows: Vec::new(),
            revision: String::new(),
            sessions_by_id: HashMap::new(),
            order: Vec::new(),
            expiry_by_id: HashMap::new(),
            expires_at: f64::INFINITY,
            sessions_valid: false,
        }
    }

    pub(super) fn reset(&mut self, file: &str) {
        self.file = file.to_string();
        self.stamp = None;
        self.cache_initialized = false;
        self.cache_file.clear();
        self.source_created_at = Value::Null;
        self.rows.clear();
        self.revision.clear();
        self.sessions_by_id.clear();
        self.order.clear();
        self.expiry_by_id.clear();
        self.expires_at = f64::INFINITY;
        self.sessions_valid = false;
    }
}

static STATE: OnceLock<Mutex<MetadataState>> = OnceLock::new();

pub(super) fn state() -> &'static Mutex<MetadataState> {
    STATE.get_or_init(|| Mutex::new(MetadataState::new()))
}

pub(super) struct IndexUpdate {
    pub(super) changed: bool,
    pub(super) changed_ids: Vec<String>,
    pub(super) removed_ids: Vec<String>,
}

impl IndexUpdate {
    pub(super) fn none() -> Self {
        Self {
            changed: false,
            changed_ids: Vec::new(),
            removed_ids: Vec::new(),
        }
    }
}

pub(super) fn init_cache(state: &mut MetadataState, input: &Value, file: &str) -> Result<(), String> {
    if state.cache_initialized {
        return Ok(());
    }
    let cache_file = input
        .get("cacheFile")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "zcode: input.cacheFile must be a non-empty string".to_string())?;
    let created = match input.get("createdAt") {
        Some(value @ Value::Number(_)) => value.clone(),
        _ => return Err("zcode: input.createdAt must be a number".to_string()),
    };
    state.cache_file = cache_file.to_string();
    state.source_created_at = created;
    state.cache_initialized = true;
    let Ok(text) = fs::read_to_string(&state.cache_file) else {
        return Ok(());
    };
    let Ok(saved) = serde_json::from_str::<Value>(&text) else {
        return Ok(());
    };
    let version_ok =
        matches!(saved.get("version"), Some(Value::Number(number)) if number.as_f64() == Some(2.0));
    let file_ok = saved.get("file").and_then(Value::as_str) == Some(file);
    let created_ok = match (saved.get("createdAt"), &state.source_created_at) {
        (Some(Value::Number(left)), Value::Number(right)) => {
            left.as_f64().is_some() && left.as_f64() == right.as_f64()
        }
        _ => false,
    };
    let rows = saved.get("rows").and_then(Value::as_array);
    let rows_ok = rows.is_some_and(|rows| {
        rows.iter().all(|row| {
            let Some(object) = row.as_object() else {
                return false;
            };
            let string_field = |key: &str| matches!(object.get(key), Some(Value::String(_)));
            let number_field = |key: &str| {
                matches!(object.get(key), Some(Value::Number(number)) if number.as_f64().is_some())
            };
            string_field("id")
                && number_field("time_created")
                && number_field("time_updated")
                && string_field("last_message")
                && string_field("user_message")
        })
    });
    if version_ok && file_ok && created_ok && rows_ok {
        if let Some(rows) = rows {
            state.rows = rows.clone();
            state.sessions_valid = false;
        }
    }
    Ok(())
}

pub(super) fn build_previous_index(rows: &[Value]) -> HashMap<String, usize> {
    let mut previous = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        if let Some(id) = row.get("id").and_then(Value::as_str) {
            previous.insert(id.to_string(), index);
        }
    }
    previous
}

pub(super) fn row_changed(row: &Value, old: &Value) -> bool {
    let Some(object) = row.as_object() else {
        return true;
    };
    object
        .iter()
        .any(|(key, value)| !js_strict_eq(Some(value), old.get(key)))
}

pub(super) fn compare_rows_desc(left: &Value, right: &Value) -> std::cmp::Ordering {
    let left_time = js_number_option(left.get("time_updated"));
    let right_time = js_number_option(right.get("time_updated"));
    let difference = right_time - left_time;
    if difference.is_nan() || difference == 0.0 {
        std::cmp::Ordering::Equal
    } else if difference < 0.0 {
        std::cmp::Ordering::Less
    } else {
        std::cmp::Ordering::Greater
    }
}

pub(super) fn write_cache(state: &MetadataState) -> Result<(), String> {
    let path = Path::new(&state.cache_file);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
    }
    let mut body = String::from("{\"version\":2,\"file\":");
    body.push_str(&serde_json::to_string(&state.file).map_err(|error| error.to_string())?);
    body.push_str(",\"createdAt\":");
    body.push_str(
        &serde_json::to_string(&state.source_created_at).map_err(|error| error.to_string())?,
    );
    body.push_str(",\"rows\":");
    body.push_str(&serde_json::to_string(&state.rows).map_err(|error| error.to_string())?);
    body.push('}');
    let pending = format!("{}.{}.pending", state.cache_file, new_uuid());
    fs::write(&pending, body).map_err(|error| error.to_string())?;
    if let Err(error) = fs::rename(&pending, &state.cache_file) {
        let _ = fs::remove_file(&pending);
        return Err(error.to_string());
    }
    Ok(())
}

pub(super) fn min_expiry(expiry: &HashMap<String, f64>) -> f64 {
    let mut min = f64::INFINITY;
    for value in expiry.values() {
        if *value < min {
            min = *value;
        }
    }
    min
}

pub(super) fn new_uuid() -> String {
    let mut bytes = [0u8; 16];
    if SystemRandom::new().fill(&mut bytes).is_err() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let now = nanos.to_le_bytes();
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte = now[index % now.len()];
        }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}
