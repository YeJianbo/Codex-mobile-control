//! Scan the usage ledger without sending generation JSON over the worker pipe.
//! A model change may only be a spelling change: leave that boundary to the
//! gateway's canonical model normalizer, and reduce each same-model run here.
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use crate::agy_session_tokens::{db_signature, normalize_agy_model};

const MAX_CACHE_ENTRIES: usize = 8;

struct CachedRuns {
    signature: String,
    value: Value,
}

struct WindowCache {
    order: VecDeque<String>,
    map: HashMap<String, CachedRuns>,
}

impl Default for WindowCache {
    fn default() -> Self {
        Self {
            order: VecDeque::new(),
            map: HashMap::new(),
        }
    }
}

impl WindowCache {
    fn touch(&mut self, key: &str) {
        if let Some(pos) = self.order.iter().position(|item| item == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_owned());
    }

    fn get(&mut self, key: &str, signature: &str) -> Option<Value> {
        let value = self
            .map
            .get(key)
            .filter(|entry| entry.signature == signature)
            .map(|entry| entry.value.clone())?;
        self.touch(key);
        Some(value)
    }

    fn remove(&mut self, key: &str) {
        if self.map.remove(key).is_some() {
            if let Some(pos) = self.order.iter().position(|item| item == key) {
                self.order.remove(pos);
            }
        }
    }

    fn insert(&mut self, key: String, signature: String, value: Value) {
        self.touch(&key);
        self.map.insert(key, CachedRuns { signature, value });
        while self.map.len() > MAX_CACHE_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
    }
}

static WINDOW_CACHE: OnceLock<Mutex<WindowCache>> = OnceLock::new();

fn window_cache() -> &'static Mutex<WindowCache> {
    WINDOW_CACHE.get_or_init(|| Mutex::new(WindowCache::default()))
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Usage {
    model: Value,
    display_model: Value,
    input: Value,
    cached: Value,
    cache_write: Value,
    output: Value,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelStats {
    peaks: Vec<f64>,
    max_context: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    model: String,
    reset: bool,
    max_context: f64,
    boundary: Option<f64>,
    peaks: Vec<f64>,
}

const MAX_MODEL_PEAKS: usize = 24;

fn count(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default().max(0.0)
}

fn push_peak(peaks: &mut Vec<f64>, peak: f64) {
    if peaks.len() >= MAX_MODEL_PEAKS {
        peaks.remove(0);
    }
    peaks.push(peak);
}

fn empty_value(aggregate: bool) -> Value {
    if aggregate {
        Value::Object(serde_json::Map::new())
    } else {
        Value::Array(Vec::new())
    }
}

pub fn run(input: &Value) -> Result<Value, String> {
    let file = input["file"].as_str().ok_or("missing file")?;
    let threshold = input["minInput"].as_f64().ok_or("missing minInput")?;
    let ratio = input["ratio"].as_f64().ok_or("missing ratio")?;
    let aggregate = input["aggregate"].as_bool().unwrap_or(false);
    let cache_key = format!(
        "{file}\0{}\0{}\0{}",
        threshold.to_bits(),
        ratio.to_bits(),
        u8::from(aggregate)
    );
    let Some(signature) = db_signature(file) else {
        if let Ok(mut guard) = window_cache().lock() {
            guard.remove(&cache_key);
        }
        return Ok(empty_value(aggregate));
    };
    if let Ok(mut guard) = window_cache().lock() {
        if let Some(cached) = guard.get(&cache_key, &signature) {
            return Ok(cached);
        }
    }
    let db = match Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(db) => db,
        Err(_) if !Path::new(file).exists() => {
            if let Ok(mut guard) = window_cache().lock() {
                guard.remove(&cache_key);
            }
            return Ok(empty_value(aggregate));
        }
        Err(e) => return Err(e.to_string()),
    };
    db.busy_timeout(Duration::from_millis(100))
        .map_err(|e| e.to_string())?;
    db.execute_batch("BEGIN").map_err(|e| e.to_string())?;
    let has_usage = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'")
        .map_err(|e| e.to_string())?
        .exists([])
        .map_err(|e| e.to_string())?;
    if !has_usage {
        let empty = empty_value(aggregate);
        if let Ok(mut guard) = window_cache().lock() {
            guard.insert(cache_key, signature, empty.clone());
        }
        return Ok(empty);
    }
    let mut statement = db
        .prepare("SELECT file,data FROM usage ORDER BY file,time,idx")
        .map_err(|e| e.to_string())?;
    let mut rows = statement.query([]).map_err(|e| e.to_string())?;
    let mut runs: Vec<Run> = Vec::new();
    let mut stats: HashMap<String, ModelStats> = HashMap::new();
    let mut current = String::new();
    let mut prev_model = String::new();
    let (mut prev_input, mut prev_context) = (0.0, 0.0);
    let mut reset = true;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let source = row
            .get_ref(0)
            .map_err(|e| e.to_string())?
            .as_str()
            .map_err(|e| e.to_string())?;
        if source != current {
            current.clear();
            current.push_str(source);
            reset = true;
            prev_input = 0.0;
            prev_context = 0.0;
            prev_model.clear();
        }
        let data = row
            .get_ref(1)
            .map_err(|e| e.to_string())?
            .as_str()
            .map_err(|e| e.to_string())?;
        if !data.trim_start().starts_with('{') {
            if serde_json::from_str::<Value>(data).is_ok() {
                prev_input = 0.0;
                prev_context = 0.0;
            }
            continue;
        }
        let usage: Usage = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(e) if e.is_syntax() || e.is_eof() => continue,
            Err(_) => return Err("unexpected usage data".into()),
        };
        let raw = match &usage.model {
            Value::Null | Value::Bool(false) => &usage.display_model,
            Value::String(s) if s.is_empty() => &usage.display_model,
            Value::Number(n) if n.as_f64() == Some(0.0) => &usage.display_model,
            v => v,
        };
        let model_owned;
        let model = match raw {
            Value::Null | Value::Bool(false) => "",
            Value::String(s) => s.as_str(),
            Value::Number(n) if n.as_f64() == Some(0.0) => "",
            Value::Number(n) => {
                model_owned = n.to_string();
                model_owned.as_str()
            }
            Value::Bool(true) => "true",
            _ => return Err("unexpected model".into()),
        };
        let tokens = count(&usage.input) + count(&usage.cached) + count(&usage.cache_write);
        let context = tokens + count(&usage.output);
        let peak = (prev_input >= threshold && tokens > 0.0 && tokens < prev_input * ratio)
            .then_some(prev_context);
        if aggregate {
            let id = normalize_agy_model(model);
            if !id.is_empty() {
                let entry = stats.entry(id.clone()).or_default();
                if context > entry.max_context {
                    entry.max_context = context;
                }
                if let Some(p) = peak {
                    if prev_model.is_empty() || prev_model == id {
                        push_peak(&mut entry.peaks, p);
                    }
                }
                prev_model = id;
            }
        } else if let Some(last) = runs.last_mut().filter(|r| !reset && r.model == model) {
            last.max_context = last.max_context.max(context);
            if let Some(p) = peak {
                push_peak(&mut last.peaks, p);
            }
        } else {
            runs.push(Run {
                model: model.to_owned(),
                reset,
                max_context: context,
                boundary: peak,
                peaks: vec![],
            });
        }
        reset = false;
        prev_input = tokens;
        prev_context = context;
    }
    let value = if aggregate {
        serde_json::to_value(stats).map_err(|e| e.to_string())?
    } else {
        serde_json::to_value(runs).map_err(|e| e.to_string())?
    };
    if let Ok(mut guard) = window_cache().lock() {
        guard.insert(cache_key, signature, value.clone());
    }
    Ok(value)
}
