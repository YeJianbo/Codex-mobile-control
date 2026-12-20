//! Pure handoff/selective context projection for Studio DAG agent dispatch.
//! Mirrors the Studio-relevant branch of `buildContextInheritance`: artifact
//! and source selection, line formatting and the default 4000 UTF-16 code
//! unit budget (matching JS `String.length`). Artifact I/O, verification
//! ordering bridge and bounded file reads stay in the host; this module only
//! consumes the typed snapshot.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const DEFAULT_CHAR_BUDGET: usize = 4000;

pub fn context(input: &Value) -> Result<Value, String> {
    let mode = input
        .get("inherit")
        .and_then(Value::as_str)
        .ok_or("missing context mode")?;
    let text = match mode {
        "handoff" => handoff(input),
        "selective" => selective(input),
        _ => return Err("unsupported context mode".into()),
    };
    Ok(json!({ "text": text }))
}

fn text_field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_i64)
        .map(|number| number.to_string())
        .unwrap_or_default()
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn dedupe_strings(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for value in values {
        if seen.insert(value.clone()) {
            out.push(value);
        }
    }
    out
}

fn collect_artifacts<'a>(input: &'a Value) -> Vec<&'a Value> {
    let Some(items) = input.get("upstreamArtifacts").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for artifact in items {
        let id = text_field(artifact, "artifactId");
        if id.is_empty() {
            continue;
        }
        let revision = artifact
            .get("revision")
            .filter(|value| !value.is_null())
            .and_then(Value::as_i64)
            .map(|number| number.to_string())
            .unwrap_or_else(|| "0".to_owned());
        let key = format!("{}/{}@{}", text_field(artifact, "scopeKey"), id, revision);
        if seen.insert(key) {
            out.push(artifact);
        }
    }
    out
}

fn verification_entries(artifact: &Value) -> Vec<(String, String)> {
    artifact
        .get("verificationEntries")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| {
                    let pair = entry.as_array()?;
                    let key = pair.first()?.as_str()?;
                    let rendered = pair.get(1)?.as_str()?;
                    Some((key.to_owned(), rendered.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn verification_text(entries: &[(String, String)]) -> Option<String> {
    if entries.is_empty() {
        return None;
    }
    Some(
        entries
            .iter()
            .map(|(key, rendered)| format!("{key}={rendered}"))
            .collect::<Vec<_>>()
            .join(" "),
    )
}

fn combined_verification_text(artifacts: &[&Value]) -> Option<String> {
    let mut merged: Vec<(String, String)> = Vec::new();
    for &artifact in artifacts {
        for (key, rendered) in verification_entries(artifact) {
            if let Some(existing) = merged
                .iter_mut()
                .find(|(existing_key, _)| *existing_key == key)
            {
                existing.1 = rendered;
            } else {
                merged.push((key, rendered));
            }
        }
    }
    verification_text(&merged)
}

fn artifact_scope_prefix(artifact: &Value) -> String {
    let scope = text_field(artifact, "scopeKey");
    if scope.is_empty() {
        String::new()
    } else {
        format!("{scope}/")
    }
}

fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn truncate_js(text: &str, budget: usize) -> String {
    let mut used = 0usize;
    let mut out = String::new();
    for ch in text.chars() {
        let width = ch.len_utf16();
        if used + width > budget {
            break;
        }
        out.push(ch);
        used += width;
    }
    out
}

fn fit_lines(header: &str, items: &[String], budget: usize) -> String {
    let mut lines: Vec<String> = vec![header.to_owned()];
    let mut used = js_len(header);
    for item in items {
        let candidate = used + 1 + js_len(item);
        if candidate <= budget {
            lines.push(item.clone());
            used = candidate;
        }
    }
    let text = lines.join("\n");
    if used <= budget {
        text
    } else {
        truncate_js(&text, budget)
    }
}

fn handoff(input: &Value) -> String {
    let artifacts = collect_artifacts(input);
    let changed_files = dedupe_strings(string_array(input.get("changedFiles")));
    let contracts = dedupe_strings(
        artifacts
            .iter()
            .flat_map(|&artifact| string_array(artifact.get("contracts")))
            .collect(),
    );
    let remaining = dedupe_strings(
        artifacts
            .iter()
            .flat_map(|&artifact| string_array(artifact.get("remaining")))
            .collect(),
    );
    let verify_text = combined_verification_text(&artifacts);

    let mut lines = Vec::new();
    for &artifact in &artifacts {
        let mut line = format!(
            "- {}{}@{} (producer {}): {}",
            artifact_scope_prefix(artifact),
            text_field(artifact, "artifactId"),
            number_field(artifact, "revision"),
            text_field(artifact, "producerTaskId"),
            text_field(artifact, "summary"),
        );
        if let Some(verify) = verification_text(&verification_entries(artifact)) {
            line.push_str(&format!(" [verification: {verify}]"));
        }
        if artifact
            .get("breaking")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            line.push_str(" [breaking]");
        }
        lines.push(line);
    }
    if let Some(verify) = verify_text {
        lines.push(format!("Verification: {verify}"));
    }
    if !contracts.is_empty() {
        lines.push(format!("Contracts: {}", contracts.join(", ")));
    }
    if !changed_files.is_empty() {
        lines.push(format!("Changed files: {}", changed_files.join(", ")));
    }
    if !remaining.is_empty() {
        lines.push(format!("Remaining: {}", remaining.join("; ")));
    }
    if lines.is_empty() {
        lines.push("(no upstream artifacts)".to_owned());
    }
    fit_lines("[handoff]", &lines, DEFAULT_CHAR_BUDGET)
}

fn selective(input: &Value) -> String {
    let source = input.get("selectiveSource");
    let wanted_artifacts = dedupe_strings(string_array(
        source.and_then(|value| value.get("artifactIds")),
    ));
    let wanted_files = dedupe_strings(string_array(source.and_then(|value| value.get("files"))));
    let available = collect_artifacts(input);

    let mut selected: Vec<&Value> = Vec::new();
    for wanted in &wanted_artifacts {
        if let Some(found) = available.iter().find(|artifact| {
            artifact.get("artifactId").and_then(Value::as_str) == Some(wanted.as_str())
        }) {
            selected.push(*found);
        }
    }

    let mut excerpts: HashMap<String, String> = HashMap::new();
    if let Some(Value::Object(map)) = input.get("fileExcerpts") {
        for (file, content) in map {
            if let Some(text) = content.as_str() {
                excerpts.insert(file.clone(), text.to_owned());
            }
        }
    }

    let mut lines = Vec::new();
    for artifact in selected {
        lines.push(format!(
            "- artifact {}{}@{}: {}",
            artifact_scope_prefix(artifact),
            text_field(artifact, "artifactId"),
            number_field(artifact, "revision"),
            text_field(artifact, "summary"),
        ));
    }
    for file in &wanted_files {
        let line = match excerpts.get(file) {
            Some(excerpt) if !excerpt.is_empty() => format!("- file {file}: {excerpt}"),
            _ => format!("- file {file}"),
        };
        lines.push(line);
    }
    if lines.is_empty() {
        lines.push("(no sources selected)".to_owned());
    }
    fit_lines("[selective]", &lines, DEFAULT_CHAR_BUDGET)
}
