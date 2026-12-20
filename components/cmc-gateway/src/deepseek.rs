use serde_json::{json, Value};

const MAX_BODY_OUTPUT: usize = 128 * 1024 * 1024;
const MAX_FRAME_OUTPUT: usize = 128 * 1024 * 1024;

#[derive(Clone, Default)]
struct Descriptor {
    label: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    effort: Option<String>,
}

#[derive(Clone, Default)]
struct Overrides {
    title: String,
    first_text: String,
    model: Option<String>,
    effort: Option<String>,
    goal: Option<Value>,
    status: String,
    tokens: Option<Value>,
    updated: Option<f64>,
    descriptor: Option<Descriptor>,
}

struct Tokens {
    input: Option<f64>,
    cached: Option<f64>,
    output: Option<f64>,
    reasoning: Option<f64>,
    total: Option<f64>,
    context: Option<f64>,
    context_window: Option<f64>,
    context_state: &'static str,
}

impl Tokens {
    fn into_value(self) -> Value {
        let number = |value: Option<f64>| value.map(Value::from).unwrap_or(Value::Null);
        json!({
            "input": number(self.input),
            "cached": number(self.cached),
            "output": number(self.output),
            "reasoning": number(self.reasoning),
            "total": number(self.total),
            "context": number(self.context),
            "contextWindow": number(self.context_window),
            "contextState": self.context_state,
        })
    }
}

#[path = "harnesses/deepseek/js_values.rs"]
mod js_values;
#[path = "harnesses/deepseek/tokens.rs"]
mod tokens;
#[path = "harnesses/deepseek/log_frames.rs"]
mod log_frames;
#[path = "harnesses/deepseek/text_parse.rs"]
mod text_parse;
#[path = "harnesses/deepseek/attachments.rs"]
mod attachments;
#[path = "harnesses/deepseek/time_utils.rs"]
mod time_utils;
#[path = "harnesses/deepseek/overrides.rs"]
mod overrides;
#[path = "harnesses/deepseek/projection.rs"]
mod projection;
#[path = "harnesses/deepseek/full_cache.rs"]
mod full_cache;
#[path = "harnesses/deepseek/selective.rs"]
mod selective;
#[path = "harnesses/deepseek/selective_read.rs"]
mod selective_read;
#[path = "harnesses/deepseek/ordinary_window.rs"]
mod ordinary_window;

use js_values::*;
use tokens::*;
use log_frames::*;
use text_parse::*;
use attachments::*;
use time_utils::*;
use overrides::*;
use projection::*;
use full_cache::*;
use selective::*;
use selective_read::*;
use ordinary_window::*;

pub fn read_session(input: &Value) -> Result<Value, String> {
    if input.get("action").and_then(Value::as_str) == Some("cache_load") {
        let cache_file = input
            .get("cacheFile")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing cacheFile".to_string())?;
        let root = input
            .get("root")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing root".to_string())?;
        return Ok(crate::dsh_inventory::load_summaries(cache_file, root));
    }
    match input.get("action").and_then(Value::as_str) {
        Some("project_rows") => return projection::project_rows(input),
        Some("history_image") => return read_history_image(input),
        Some("events_by_ids") => return read_events_by_ids(input),
        Some("conversation_events") => return read_conversation_events(input),
        Some("recent_events") => return read_recent_events(input),
        Some("output_source_event") => return read_output_source_event(input),
        _ => {}
    }
    read_session_core(input)
}

