//! SQL cell to JS-value conversion and workflow summaries.

use rusqlite::{types::{Value as SqlValue}};
use super::*;

pub(super) const MAX_DATE_MS: i64 = 8_640_000_000_000_000;

pub(super) fn iso_ms_from_f64(value: f64) -> ConvResult<i64> {
    if !value.is_finite() || value.abs() > MAX_DATE_MS as f64 {
        return needs_js();
    }
    Ok(value.trunc() as i64)
}

// new Date(ms).toISOString() for the accepted integer range, including the
// expanded six-digit signed year form outside 0000-9999.
pub(super) fn format_iso(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    let year_text = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year > 9999 {
        format!("+{year:06}")
    } else {
        format!("-{:06}", -year)
    };
    format!(
        "{year_text}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600_000,
        (rem % 3_600_000) / 60_000,
        (rem % 60_000) / 1_000,
        rem % 1_000
    )
}

// Math.max coercion of a stored cell: SQL NULL reads as 0. Text/blob cells
// would go through JS Number(...) coercion; decline those to the JS path.
pub(super) fn sql_mathmax(value: &SqlValue) -> ConvResult<f64> {
    match value {
        SqlValue::Null => Ok(0.0),
        SqlValue::Integer(number) => Ok(*number as f64),
        SqlValue::Real(number) if number.is_finite() => Ok(*number),
        _ => needs_js(),
    }
}

// iso(cell): INTEGER/REAL milliseconds; SQL NULL is epoch (new Date(null)).
pub(super) fn sql_iso_ms(value: &SqlValue) -> ConvResult<i64> {
    match value {
        SqlValue::Null => Ok(0),
        SqlValue::Integer(number) if *number >= -MAX_DATE_MS && *number <= MAX_DATE_MS => {
            Ok(*number)
        }
        SqlValue::Real(number) => iso_ms_from_f64(*number),
        _ => needs_js(),
    }
}

pub(super) fn sql_id_jval(value: &SqlValue) -> ConvResult<JVal> {
    match value {
        SqlValue::Null => Ok(JVal::Null),
        SqlValue::Text(text) => Ok(JVal::Str(text.clone())),
        SqlValue::Integer(number) => Ok(JVal::Num(*number as f64)),
        SqlValue::Real(number) if number.is_finite() => Ok(JVal::Num(*number)),
        _ => needs_js(),
    }
}

pub(super) fn sql_to_jval(value: &SqlValue) -> ConvResult<JVal> {
    match value {
        SqlValue::Null => Ok(JVal::Null),
        SqlValue::Text(text) => Ok(JVal::Str(text.clone())),
        SqlValue::Integer(number) => Ok(JVal::Num(*number as f64)),
        SqlValue::Real(number) if number.is_finite() => Ok(JVal::Num(*number)),
        _ => needs_js(),
    }
}

// String(cell) for the workflow id/type/payload conversions in TS.
pub(super) fn sql_to_js_string(value: &SqlValue) -> ConvResult<String> {
    match value {
        SqlValue::Text(text) => Ok(text.clone()),
        // Raw rows reach JS as JSON numbers, so integers are rounded to a
        // double before String() just like JSON.parse would round them.
        SqlValue::Integer(number) => Ok(js_number_to_string(*number as f64)),
        SqlValue::Real(number) if number.is_finite() => Ok(js_number_to_string(*number)),
        SqlValue::Null => Ok("null".to_string()),
        _ => needs_js(),
    }
}

pub(super) fn parse_data_cell(value: &SqlValue) -> ConvResult<JVal> {
    match value {
        SqlValue::Text(text) => parse_jval(text),
        SqlValue::Integer(number) => parse_jval(&number.to_string()),
        SqlValue::Real(number) => parse_jval(&js_number_to_string(*number)),
        _ => needs_js(),
    }
}

// Match new Date(value). Numeric strings are not epoch milliseconds.
pub(super) fn date_ms(value: &JVal) -> ConvResult<i64> {
    match value {
        JVal::Num(number) => iso_ms_from_f64(*number),
        JVal::Str(text) => crate::iso_timestamp::iso_ms(text).ok_or(ConvErr::NeedsJs),
        _ => needs_js(),
    }
}

pub(super) fn resolve_at(primary: Option<&JVal>, fallback: &SqlValue) -> ConvResult<i64> {
    if let Some(value) = primary {
        if value.truthy() {
            return date_ms(value);
        }
    }
    sql_iso_ms(fallback)
}

// Workflow progress mapping port (zcodeWorkflowProgress.ts). The payload
// passes through untouched apart from the derived title/text fields.

pub(super) fn as_record<'a>(value: Option<&'a JVal>) -> Option<&'a JVal> {
    match value {
        Some(inner @ JVal::Obj(_)) => Some(inner),
        _ => None,
    }
}

pub(super) fn wf_count(value: Option<&JVal>) -> Option<f64> {
    match value {
        Some(JVal::Num(number)) if number.is_finite() => Some(*number),
        _ => None,
    }
}

pub(super) fn instance_label_from_instance(instance: Option<&JVal>) -> Option<String> {
    let instance = as_record(instance)?;
    let site_id = match instance.get("siteId") {
        Some(JVal::Str(text)) => text.clone(),
        _ => return None,
    };
    match instance.get("ordinal") {
        Some(JVal::Num(ordinal)) => Some(format!("{site_id}@{}", js_number_to_string(*ordinal))),
        _ => Some(site_id),
    }
}

pub(super) fn instance_label(payload: &JVal) -> Option<String> {
    instance_label_from_instance(payload.get("instance"))
}

pub(super) fn wf_str(value: Option<&JVal>) -> Option<String> {
    match value {
        Some(JVal::Str(text)) => Some(text.clone()),
        _ => None,
    }
}

pub(super) fn wf_summary(kind: &str, payload: &JVal) -> String {
    let label = instance_label(payload);
    let label_text = label.as_deref().unwrap_or("");
    match kind {
        "run-launched" => {
            let phases: Vec<String> = match payload.get("phaseNames") {
                Some(JVal::Arr(items)) => items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect(),
                _ => Vec::new(),
            };
            if phases.is_empty() {
                "启动工作流".to_string()
            } else {
                format!("启动工作流，共 {} 个阶段：{}", phases.len(), phases.join("、"))
            }
        }
        "run-started" => match wf_count(as_record(payload.get("caps")).and_then(|caps| caps.get("maxConcurrency"))) {
            Some(caps) => format!("工作流开始（并发上限 {}）", js_number_to_string(caps)),
            None => "工作流开始".to_string(),
        },
        "phase-entered" => {
            let ordinal = match wf_count(payload.get("ordinal")) {
                Some(number) => format!(" {}", js_number_to_string(number)),
                None => String::new(),
            };
            format!("进入阶段{ordinal}：{}", wf_str(payload.get("name")).unwrap_or_default())
        }
        "actor-created" => {
            let name = wf_str(payload.get("name")).filter(|text| !text.is_empty());
            let shown = match name {
                Some(text) => text,
                None => instance_label_from_instance(payload.get("actor")).unwrap_or_default(),
            };
            format!("参与者上线：{shown}")
        }
        "node-queued" => format!("节点排队：{label_text}"),
        "node-dispatched" => format!("节点派发：{label_text}"),
        "node-executing" => format!("节点执行中：{label_text}"),
        "node-waiting" => {
            let reason = match wf_str(payload.get("reason")) {
                Some(text) => format!("：{text}"),
                None => String::new(),
            };
            let detail = match wf_str(payload.get("cause")) {
                Some(cause) => {
                    let attempt = match wf_count(payload.get("attempt")) {
                        Some(number) => format!("，第 {} 次", js_number_to_string(number)),
                        None => String::new(),
                    };
                    let delay = match wf_count(payload.get("delayMs")) {
                        Some(number) => format!("，{}ms 后重试", js_number_to_string(number)),
                        None => String::new(),
                    };
                    format!("（{cause}{reason}{attempt}{delay}）")
                }
                None => String::new(),
            };
            format!("节点等待：{label_text}{detail}")
        }
        "node-progress" => {
            let turn = match wf_count(payload.get("turn")) {
                Some(number) => format!(" 第 {} 轮", js_number_to_string(number)),
                None => String::new(),
            };
            let tool_calls = match wf_count(payload.get("toolCalls")) {
                Some(number) => format!(" · {} 次工具调用", js_number_to_string(number)),
                None => String::new(),
            };
            let last_tool = as_record(payload.get("lastTool")).and_then(|tool| tool.get("name"));
            let recent = match last_tool {
                Some(JVal::Str(text)) if !text.is_empty() => format!("（最近 {text}）"),
                _ => String::new(),
            };
            format!("节点进行中：{label_text}{turn}{tool_calls}{recent}")
        }
        "node-settled" => {
            let outcome = match wf_str(payload.get("outcome")) {
                Some(text) => format!("（{text}）"),
                None => String::new(),
            };
            format!("节点完成：{label_text}{outcome}")
        }
        "node-repairing" => format!("节点修复中：{label_text}"),
        "node-nudged" => format!("节点被重新推动：{label_text}"),
        "concurrency-changed" => {
            let reason = match wf_str(payload.get("reason")) {
                Some(text) => format!("（{text}）"),
                None => String::new(),
            };
            format!(
                "并发调整：{} {} → {}{reason}",
                wf_str(payload.get("key")).unwrap_or_default(),
                js_to_string_opt(payload.get("previous")),
                js_to_string_opt(payload.get("next"))
            )
        }
        "usage-updated" => format!("工作流累计消耗 {} tokens", js_to_string_opt(payload.get("spentTokens"))),
        "log" => match wf_str(payload.get("message")) {
            Some(text) => format!("工作流日志：{text}"),
            None => "工作流日志".to_string(),
        },
        "run-settled" => {
            let status = wf_str(payload.get("status")).unwrap_or_else(|| "settled".to_string());
            let message = as_record(payload.get("error")).and_then(|error| error.get("message"));
            let message_text = match message {
                Some(JVal::Str(text)) => format!("：{text}"),
                _ => String::new(),
            };
            let stop = match wf_str(payload.get("stopReason")) {
                Some(text) => format!("（{text}）"),
                None => String::new(),
            };
            format!("工作流结束：{status}{message_text}{stop}")
        }
        "artifact-published" => {
            let artifact = as_record(payload.get("artifact"));
            let bytes = match wf_count(artifact.and_then(|record| record.get("bytes"))) {
                Some(number) => format!("（{} 字节）", js_number_to_string(number)),
                None => String::new(),
            };
            let title_text = artifact.and_then(|record| record.get("title"));
            let shown = match title_text {
                Some(JVal::Str(text)) if !text.is_empty() => text.clone(),
                _ => match artifact.and_then(|record| record.get("id")) {
                    Some(JVal::Str(text)) => text.clone(),
                    _ => label_text.to_string(),
                },
            };
            format!("工作流产出：{shown}{bytes}")
        }
        "import-cache-closed" => {
            let cause = match wf_str(payload.get("cause")) {
                Some(text) => format!("（{text}）"),
                None => String::new(),
            };
            format!("导入缓存关闭：{label_text}{cause}")
        }
        _ => format!("工作流事件：{kind}"),
    }
}

pub(super) fn wf_title(kind: &str) -> &'static str {
    match kind {
        "run-launched" | "run-started" => "工作流",
        "run-settled" => "工作流结束",
        "phase-entered" => "工作流阶段",
        "actor-created" => "工作流参与者",
        "artifact-published" => "工作流产出",
        "log" => "工作流日志",
        "usage-updated" | "concurrency-changed" => "工作流状态",
        _ => "工作流节点",
    }
}
