use serde_json::{Map, Number, Value};
use std::cmp::Ordering;
use std::collections::HashMap;

const TOTAL_FIELDS: [&str; 7] = [
    "input",
    "cached",
    "cacheWrite",
    "output",
    "reasoning",
    "total",
    "records",
];
const EFFORTS: [&str; 10] = [
    "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "off", "none", "disabled",
];

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .filter(|value| value.is_finite() && *value >= 0.0)
}

fn count_value(value: &Value) -> f64 {
    number(value).unwrap_or(0.0)
}

fn numeric(value: f64) -> Value {
    Number::from_f64(value)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

fn optional_numeric(value: Option<f64>) -> Value {
    value.map(numeric).unwrap_or(Value::Null)
}

fn optional_string(value: &Option<String>) -> Value {
    value
        .as_ref()
        .map(|value| Value::String(value.clone()))
        .unwrap_or(Value::Null)
}

fn string_list(values: &[String]) -> Value {
    Value::Array(values.iter().cloned().map(Value::String).collect())
}

fn slice_utf16(value: &str, max: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().take(max).collect();
    String::from_utf16_lossy(&units)
}

fn optional_text(value: &Value) -> Result<Option<String>, String> {
    match value {
        Value::Null => Ok(None),
        Value::String(value) => Ok(Some(value.clone())),
        _ => Err("invalid model text field".into()),
    }
}

fn optional_finite(value: &Value) -> Result<Option<f64>, String> {
    match value {
        Value::Null => Ok(None),
        Value::Number(value) => value
            .as_f64()
            .filter(|value| value.is_finite())
            .map(Some)
            .ok_or_else(|| "invalid model number".into()),
        _ => Err("invalid model number".into()),
    }
}

fn required_count(value: &Value) -> Result<f64, String> {
    match value {
        Value::Number(value) => value
            .as_f64()
            .filter(|value| value.is_finite() && *value >= 0.0)
            .ok_or_else(|| "invalid count".into()),
        _ => Err("invalid count".into()),
    }
}

fn json_object(value: Option<&Value>, name: &str) -> Result<Value, String> {
    match value {
        Some(value @ Value::Object(_)) => Ok(value.clone()),
        _ => Err(format!("missing {name} object")),
    }
}

fn canonical_model_key(value: &str) -> String {
    let tail = value.rsplit("::").next().unwrap_or("");
    let tail = tail.rsplit('/').next().unwrap_or("");
    let mut key = tail.trim().to_lowercase();
    let gemini = key.starts_with("gemini")
        && key[6..]
            .chars()
            .next()
            .map_or(true, |ch| ch == '-' || ch.is_whitespace());
    if !gemini {
        return key;
    }
    let trimmed = key.trim_end();
    if let Some(without_close) = trimmed.strip_suffix(')') {
        if let Some(open) = without_close.rfind('(') {
            let label = &without_close[open + 1..];
            if EFFORTS.contains(&label) {
                key = without_close[..open].trim_end().to_string();
            }
        }
    }
    for label in EFFORTS {
        if let Some(prefix) = key.strip_suffix(label) {
            if let Some(last) = prefix.chars().last() {
                if last == '-' || last == '_' || last.is_whitespace() {
                    let end = prefix.len() - last.len_utf8();
                    key = prefix[..end].to_string();
                    break;
                }
            }
        }
    }
    let mut collapsed = String::with_capacity(key.len());
    let mut whitespace = false;
    for ch in key.chars() {
        if ch.is_whitespace() {
            if !whitespace {
                collapsed.push('-');
                whitespace = true;
            }
        } else {
            collapsed.push(ch);
            whitespace = false;
        }
    }
    collapsed
}

fn canonical_cached(raw: &str, cache: &mut HashMap<String, String>) -> String {
    if let Some(value) = cache.get(raw) {
        return value.clone();
    }
    let value = canonical_model_key(raw);
    cache.insert(raw.to_string(), value.clone());
    value
}

struct SeriesRow {
    date: String,
    values: [f64; 7],
}

struct ModelRow {
    id: String,
    provider: Option<String>,
    billing_mode: Option<String>,
    input: f64,
    cached: f64,
    cache_write: f64,
    output: f64,
    reasoning: Option<f64>,
    total: f64,
    records: f64,
    usd: Option<f64>,
    cny: Option<f64>,
    credits: Option<f64>,
    peak_credits: Option<f64>,
    off_peak_credits: Option<f64>,
    included_records: f64,
    actual_usd: Option<f64>,
    estimated_usd: Option<f64>,
    unpriced_records: f64,
    partial_cost_fields: Option<Vec<String>>,
}

struct Part {
    source: String,
    label: Value,
    since: f64,
    until: f64,
    index_running: bool,
    index_error: bool,
    totals: Value,
    cost: Value,
    coverage: Value,
    series: Vec<SeriesRow>,
    models: Vec<ModelRow>,
}

fn parse_model_row(value: &Value) -> Result<ModelRow, String> {
    let row = value
        .as_array()
        .ok_or_else(|| "invalid model tuple".to_string())?;
    if row.len() < 19 || row.len() > 20 {
        return Err("invalid model tuple length".into());
    }
    let id = row[0]
        .as_str()
        .ok_or_else(|| "invalid model id".to_string())?
        .to_string();
    let partial = if row.len() == 20 {
        match &row[19] {
            Value::Null => None,
            Value::Array(items) => {
                let mut fields = Vec::with_capacity(items.len());
                for item in items {
                    fields.push(
                        item.as_str()
                            .ok_or_else(|| "invalid partialCostFields".to_string())?
                            .to_string(),
                    );
                }
                Some(fields)
            }
            _ => return Err("invalid partialCostFields".into()),
        }
    } else {
        None
    };
    Ok(ModelRow {
        id,
        provider: optional_text(&row[1])?,
        billing_mode: optional_text(&row[2])?,
        input: required_count(&row[3])?,
        cached: required_count(&row[4])?,
        cache_write: required_count(&row[5])?,
        output: required_count(&row[6])?,
        reasoning: optional_finite(&row[7])?,
        total: required_count(&row[8])?,
        records: required_count(&row[9])?,
        usd: optional_finite(&row[10])?,
        cny: optional_finite(&row[11])?,
        credits: optional_finite(&row[12])?,
        peak_credits: optional_finite(&row[13])?,
        off_peak_credits: optional_finite(&row[14])?,
        included_records: required_count(&row[15])?,
        actual_usd: optional_finite(&row[16])?,
        estimated_usd: optional_finite(&row[17])?,
        unpriced_records: required_count(&row[18])?,
        partial_cost_fields: partial,
    })
}

fn parse_series(value: &Value) -> Result<SeriesRow, String> {
    let row = value
        .as_array()
        .ok_or_else(|| "invalid series tuple".to_string())?;
    if row.len() < 8 {
        return Err("invalid series tuple length".into());
    }
    let date = row[0]
        .as_str()
        .ok_or_else(|| "invalid series date".to_string())?
        .to_string();
    Ok(SeriesRow {
        date,
        values: [
            count_value(&row[1]),
            count_value(&row[2]),
            count_value(&row[3]),
            count_value(&row[4]),
            count_value(&row[5]),
            count_value(&row[6]),
            count_value(&row[7]),
        ],
    })
}

fn parse_part(value: &Value) -> Result<Part, String> {
    let source = value
        .get("source")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing part source".to_string())?
        .to_string();
    let label = value.get("label").cloned().unwrap_or(Value::Null);
    let series = value
        .get("series")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing part series".to_string())?
        .iter()
        .map(parse_series)
        .collect::<Result<Vec<_>, _>>()?;
    let models = value
        .get("models")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing part models".to_string())?
        .iter()
        .map(parse_model_row)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Part {
        source,
        label,
        since: value.get("since").map(count_value).unwrap_or(0.0),
        until: value.get("until").map(count_value).unwrap_or(0.0),
        index_running: value.get("indexRunning").and_then(Value::as_bool) == Some(true),
        index_error: value.get("indexError").and_then(Value::as_bool) == Some(true),
        totals: json_object(value.get("totals"), "totals")?,
        cost: json_object(value.get("cost"), "cost")?,
        coverage: json_object(value.get("coverage"), "coverage")?,
        series,
        models,
    })
}

fn coverage_available(coverage: &Value) -> bool {
    match coverage {
        Value::Object(map) => !matches!(map.get("available"), Some(Value::Bool(false))),
        _ => true,
    }
}

fn model_money(row: &ModelRow, field: &str) -> Option<f64> {
    match field {
        "usd" => row.usd,
        "cny" => row.cny,
        "credits" => row.credits,
        _ => None,
    }
}

fn sum_optional<'a>(
    rows: impl Iterator<Item = &'a ModelRow>,
    get: impl Fn(&ModelRow) -> Option<f64>,
) -> Option<f64> {
    let mut total: Option<f64> = None;
    for row in rows {
        if let Some(value) = get(row) {
            total = Some(total.unwrap_or(0.0) + value);
        }
    }
    total
}

fn model_detail_value(row: &ModelRow, canonical_id: &str, source: &str) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), Value::String(canonical_id.to_string()));
    out.insert("provider".into(), optional_string(&row.provider));
    out.insert("billingMode".into(), optional_string(&row.billing_mode));
    out.insert("input".into(), numeric(row.input));
    out.insert("cached".into(), numeric(row.cached));
    out.insert("cacheWrite".into(), numeric(row.cache_write));
    out.insert("output".into(), numeric(row.output));
    out.insert("reasoning".into(), optional_numeric(row.reasoning));
    out.insert("total".into(), numeric(row.total));
    out.insert("records".into(), numeric(row.records));
    out.insert("usd".into(), optional_numeric(row.usd));
    out.insert("cny".into(), optional_numeric(row.cny));
    out.insert("credits".into(), optional_numeric(row.credits));
    out.insert("peakCredits".into(), optional_numeric(row.peak_credits));
    out.insert(
        "offPeakCredits".into(),
        optional_numeric(row.off_peak_credits),
    );
    out.insert("includedRecords".into(), numeric(row.included_records));
    out.insert("actualUsd".into(), optional_numeric(row.actual_usd));
    out.insert("estimatedUsd".into(), optional_numeric(row.estimated_usd));
    out.insert("unpricedRecords".into(), numeric(row.unpriced_records));
    if let Some(partial) = &row.partial_cost_fields {
        out.insert("partialCostFields".into(), string_list(partial));
    }
    out.insert(
        "sources".into(),
        Value::Array(vec![Value::String(source.to_string())]),
    );
    Value::Object(out)
}

struct ModelGroup<'a> {
    canonical: String,
    members: Vec<(&'a ModelRow, &'a str)>,
}

fn merged_model(group: &ModelGroup<'_>) -> (f64, Value) {
    let mut head = 0;
    for (index, (row, _)) in group.members.iter().enumerate() {
        if row.total > group.members[head].0.total {
            head = index;
        }
    }
    let rows = || group.members.iter().map(|(row, _)| *row);

    let mut providers: Vec<String> = Vec::new();
    for row in rows() {
        if let Some(value) = &row.provider {
            let text = slice_utf16(value, 500);
            if !text.is_empty() && !providers.iter().any(|item| item.as_str() == text.as_str()) {
                providers.push(text);
            }
        }
    }
    let provider = if providers.is_empty() {
        Value::Null
    } else {
        Value::String(providers.join("、"))
    };

    let mut modes: Vec<String> = Vec::new();
    for row in rows() {
        if let Some(value) = &row.billing_mode {
            let text = slice_utf16(value, 500);
            if !text.is_empty() && !modes.iter().any(|item| item.as_str() == text.as_str()) {
                modes.push(text);
            }
        }
    }
    let billing_mode = if modes.len() == 1 {
        Value::String(modes[0].clone())
    } else {
        Value::Null
    };

    let mut input = 0.0;
    let mut cached = 0.0;
    let mut cache_write = 0.0;
    let mut output = 0.0;
    let mut total = 0.0;
    let mut records = 0.0;
    let mut included_records = 0.0;
    let mut unpriced_records = 0.0;
    let mut members: Vec<&ModelRow> = Vec::new();
    for (row, _) in &group.members {
        let row: &ModelRow = *row;
        input += row.input;
        cached += row.cached;
        cache_write += row.cache_write;
        output += row.output;
        total += row.total;
        records += row.records;
        included_records += row.included_records;
        unpriced_records += row.unpriced_records;
        members.push(row);
    }
    let reasoning = sum_optional(members.iter().copied(), |row| row.reasoning);
    let usd = sum_optional(members.iter().copied(), |row| row.usd);
    let cny = sum_optional(members.iter().copied(), |row| row.cny);
    let credits = sum_optional(members.iter().copied(), |row| row.credits);
    let peak_credits = sum_optional(members.iter().copied(), |row| row.peak_credits);
    let off_peak_credits = sum_optional(members.iter().copied(), |row| row.off_peak_credits);
    let actual_usd = sum_optional(members.iter().copied(), |row| row.actual_usd);
    let estimated_usd = sum_optional(members.iter().copied(), |row| row.estimated_usd);

    let mut partial_cost_fields = Vec::new();
    for field in ["usd", "cny", "credits"] {
        let flagged = group.members.iter().any(|(row, _)| {
            let row: &ModelRow = *row;
            row.partial_cost_fields
                .as_ref()
                .is_some_and(|fields| fields.iter().any(|item| item.as_str() == field))
        });
        let some = group
            .members
            .iter()
            .any(|(row, _)| model_money(*row, field).is_some());
        let none = group
            .members
            .iter()
            .any(|(row, _)| model_money(*row, field).is_none());
        if flagged || some && none {
            partial_cost_fields.push(field.to_string());
        }
    }

    let mut sources: Vec<String> = Vec::new();
    for (_, source) in &group.members {
        if !sources.iter().any(|item| item.as_str() == *source) {
            sources.push((*source).to_string());
        }
    }

    let mut out = Map::new();
    out.insert("id".into(), Value::String(group.canonical.clone()));
    out.insert("provider".into(), provider);
    out.insert("billingMode".into(), billing_mode);
    out.insert("input".into(), numeric(input));
    out.insert("cached".into(), numeric(cached));
    out.insert("cacheWrite".into(), numeric(cache_write));
    out.insert("output".into(), numeric(output));
    out.insert("reasoning".into(), optional_numeric(reasoning));
    out.insert("total".into(), numeric(total));
    out.insert("records".into(), numeric(records));
    out.insert("usd".into(), optional_numeric(usd));
    out.insert("cny".into(), optional_numeric(cny));
    out.insert("credits".into(), optional_numeric(credits));
    out.insert("peakCredits".into(), optional_numeric(peak_credits));
    out.insert("offPeakCredits".into(), optional_numeric(off_peak_credits));
    out.insert("includedRecords".into(), numeric(included_records));
    out.insert("actualUsd".into(), optional_numeric(actual_usd));
    out.insert("estimatedUsd".into(), optional_numeric(estimated_usd));
    out.insert("unpricedRecords".into(), numeric(unpriced_records));
    if !partial_cost_fields.is_empty() {
        out.insert(
            "partialCostFields".into(),
            string_list(&partial_cost_fields),
        );
    } else if let Some(head_partial) = &group.members[head].0.partial_cost_fields {
        out.insert("partialCostFields".into(), string_list(head_partial));
    }
    out.insert("sources".into(), string_list(&sources));
    out.insert("sourceCount".into(), numeric(sources.len() as f64));
    (total, Value::Object(out))
}

// Only dictionary indices cross the pipe. Return duplicate-to-first
// mappings in source order, so the caller can reuse all singleton rows.
fn merge_points(input: &Value) -> Result<Value, String> {
    let keys = input
        .get("pointKeys")
        .and_then(Value::as_array)
        .ok_or("missing point keys")?;
    if keys.len() % 2 != 0 {
        return Err("incomplete point key".into());
    }
    let mut first = HashMap::with_capacity(keys.len() / 2);
    let mut folds = Vec::new();
    for (index, pair) in keys.chunks_exact(2).enumerate() {
        let key = (
            pair[0].as_u64().ok_or("invalid time slot")?,
            pair[1].as_u64().ok_or("invalid model index")?,
        );
        let head = *first.entry(key).or_insert(index);
        if head != index {
            folds.push(Value::from(index));
            folds.push(Value::from(head));
        }
    }
    Ok(Value::Array(folds))
}

struct DailyRow {
    date: String,
    values: [f64; 7],
}

fn merge_usage_parts(input: &Value) -> Result<Value, String> {
    let updated_at = input
        .get("updatedAt")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing updatedAt".to_string())?
        .to_string();
    let range = input
        .get("range")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing range".to_string())?
        .to_string();
    let part_values = input
        .get("parts")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing parts".to_string())?;
    if part_values.is_empty() {
        return Err("empty parts".into());
    }
    let parts = part_values
        .iter()
        .map(parse_part)
        .collect::<Result<Vec<_>, _>>()?;

    let mut total_values = [0.0; 7];
    for field_index in 0..7 {
        let field = TOTAL_FIELDS[field_index];
        let mut total = 0.0;
        for part in &parts {
            total += part.totals.get(field).map(count_value).unwrap_or(0.0);
        }
        total_values[field_index] = total;
    }

    let mut daily: Vec<DailyRow> = Vec::new();
    let mut daily_index: HashMap<String, usize> = HashMap::new();
    for part in &parts {
        for row in &part.series {
            if let Some(&index) = daily_index.get(&row.date) {
                let target = &mut daily[index];
                for key in 0..7 {
                    target.values[key] += row.values[key];
                }
            } else {
                let index = daily.len();
                daily_index.insert(row.date.clone(), index);
                daily.push(DailyRow {
                    date: row.date.clone(),
                    values: row.values,
                });
            }
        }
    }
    daily.sort_by(|left, right| left.date.cmp(&right.date));

    let mut model_cache: HashMap<String, String> = HashMap::new();
    let mut groups: Vec<ModelGroup<'_>> = Vec::new();
    let mut group_index: HashMap<String, usize> = HashMap::new();
    for part in &parts {
        for row in &part.models {
            let canonical = canonical_cached(&row.id, &mut model_cache);
            if let Some(&index) = group_index.get(&canonical) {
                groups[index].members.push((row, part.source.as_str()));
            } else {
                let index = groups.len();
                group_index.insert(canonical.clone(), index);
                groups.push(ModelGroup {
                    canonical,
                    members: vec![(row, part.source.as_str())],
                });
            }
        }
    }
    let mut models: Vec<(f64, Value)> = groups.iter().map(merged_model).collect();
    models.sort_by(|left, right| right.0.partial_cmp(&left.0).unwrap_or(Ordering::Equal));

    let mut details: Vec<(f64, Value)> = Vec::new();
    for part in &parts {
        for row in &part.models {
            let canonical = canonical_cached(&row.id, &mut model_cache);
            details.push((row.total, model_detail_value(row, &canonical, &part.source)));
        }
    }
    details.sort_by(|left, right| right.0.partial_cmp(&left.0).unwrap_or(Ordering::Equal));

    let totals = {
        let mut out = Map::new();
        for (index, field) in TOTAL_FIELDS.into_iter().enumerate() {
            out.insert(field.into(), numeric(total_values[index]));
        }
        Value::Object(out)
    };
    let series: Vec<Value> = daily
        .into_iter()
        .map(|row| {
            let mut out = Map::new();
            out.insert("date".into(), Value::String(row.date));
            for (index, field) in TOTAL_FIELDS.into_iter().enumerate() {
                out.insert(field.into(), numeric(row.values[index]));
            }
            out.insert("activeMinutes".into(), Value::Null);
            Value::Object(out)
        })
        .collect();
    let since = parts
        .iter()
        .map(|part| part.since)
        .fold(f64::INFINITY, f64::min);
    let until = parts
        .iter()
        .map(|part| part.until)
        .fold(f64::NEG_INFINITY, f64::max);
    let source_totals: Vec<Value> = parts
        .iter()
        .map(|part| {
            let mut out = Map::new();
            out.insert("source".into(), Value::String(part.source.clone()));
            out.insert("label".into(), part.label.clone());
            out.insert("totals".into(), part.totals.clone());
            out.insert("cost".into(), part.cost.clone());
            out.insert("coverage".into(), part.coverage.clone());
            Value::Object(out)
        })
        .collect();
    let index_running = parts.iter().any(|part| part.index_running);
    let index_error = parts.iter().any(|part| part.index_error);
    let available = parts.iter().any(|part| coverage_available(&part.coverage));

    let mut cost = Map::new();
    cost.insert("usd".into(), Value::Null);
    cost.insert("basis".into(), Value::String("mixed".into()));
    let mut index = Map::new();
    index.insert("running".into(), Value::Bool(index_running));
    index.insert(
        "error".into(),
        if index_error {
            Value::String("部分统计索引未完成".into())
        } else {
            Value::Null
        },
    );
    let mut coverage = Map::new();
    coverage.insert("available".into(), Value::Bool(available));

    let mut out = Map::new();
    out.insert("source".into(), Value::String("all".into()));
    out.insert("range".into(), Value::String(range));
    out.insert("since".into(), numeric(since));
    out.insert("until".into(), numeric(until));
    out.insert("updatedAt".into(), Value::String(updated_at));
    out.insert("totals".into(), totals);
    out.insert("cost".into(), Value::Object(cost));
    out.insert("activity".into(), Value::Null);
    out.insert(
        "models".into(),
        Value::Array(models.into_iter().map(|(_, value)| value).collect()),
    );
    out.insert(
        "modelDetails".into(),
        Value::Array(details.into_iter().map(|(_, value)| value).collect()),
    );
    out.insert("series".into(), Value::Array(series));
    out.insert("pointDelta".into(), merge_points(input)?);
    out.insert("tools".into(), Value::Array(Vec::new()));
    out.insert("index".into(), Value::Object(index));
    out.insert("coverage".into(), Value::Object(coverage));
    out.insert("options".into(), Value::Object(Map::new()));
    out.insert("dimensions".into(), Value::Array(Vec::new()));
    out.insert("sourceTotals".into(), Value::Array(source_totals));
    Ok(Value::Object(out))
}

pub fn run(input: &Value) -> Result<Value, String> {
    match input.get("action").and_then(Value::as_str) {
        Some("mergeUsageParts") => merge_usage_parts(input),
        _ => Err("unknown mobile statistics action".into()),
    }
}
