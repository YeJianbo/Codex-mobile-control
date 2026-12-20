use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

// Rust mirror of the counting half of
// server/src/services/concurrencyScheduler.ts: tally plus its helpers
// sharedGroupsFor, matchesSharedGroup, matchesModelKey, bareModelName and
// harnessOfModel. Counting only — no database access and no admission or
// policy decision, so a group's `max` is not needed here.
//
// `groups` is the already-normalized `policy.sharedGroups` array: each entry
// carries `name`, `models`, `harnesses` and `members` (`max` is ignored).
// Matching mirrors the TS rules:
//   - a model key matches a full `harness::model` id exactly, while a bare
//     key (no `::`) matches the same bare model under any harness
//     (bareModelName strips a known harness prefix);
//   - a bare member naming a known harness (case-insensitively) counts as a
//     member for that harness, on top of the exact member comparisons;
//   - harnessOfModel / bareModelName are case-sensitive: an uppercase or
//     unknown prefix falls back to `codex` and is not stripped.

const KNOWN_HARNESSES: [&str; 11] = [
    "codex",
    "claude",
    "antigravity",
    "grok",
    "deepseek",
    "hermes",
    "opencode",
    "zcode",
    "pi",
    "commandcode",
    "acp",
];

fn known_harness(value: &str) -> bool {
    KNOWN_HARNESSES.contains(&value)
}

/// Mirror of harnessOfModel: the prefix is the harness only when it is a
/// known non-codex harness, everything else falls back to codex.
fn harness_of(model: &str) -> &str {
    let prefix = model.split("::").next().unwrap_or("");
    if known_harness(prefix) && prefix != "codex" {
        prefix
    } else {
        "codex"
    }
}

/// Mirror of bareModelName: strip a known harness prefix, keep the rest.
fn bare_model(model: &str) -> &str {
    match model.find("::") {
        Some(separator) if separator > 0 && known_harness(&model[..separator]) => {
            &model[separator + 2..]
        }
        _ => model,
    }
}

/// Mirror of matchesModelKey.
fn matches_model_key(key: &str, model: &str) -> bool {
    key == model || (!key.contains("::") && bare_model(model) == key)
}

struct SharedGroup {
    name: String,
    models: Vec<String>,
    harnesses: Vec<String>,
    members: Vec<String>,
    // Per member: lowercased harness name when the bare member names a known
    // harness, mirroring the third member rule in matchesSharedGroup.
    member_harness: Vec<Option<String>>,
}

/// Mirror of matchesSharedGroup.
fn matches_shared_group(group: &SharedGroup, harness: &str, model: &str) -> bool {
    if group.harnesses.iter().any(|entry| entry == harness) {
        return true;
    }
    if group
        .models
        .iter()
        .any(|entry| matches_model_key(entry, model))
    {
        return true;
    }
    for (entry, member_harness) in group.members.iter().zip(group.member_harness.iter()) {
        if entry == harness || matches_model_key(entry, model) {
            return true;
        }
        if let Some(member_harness) = member_harness {
            if member_harness == harness {
                return true;
            }
        }
    }
    false
}

/// Trimmed string entries of one group field; a missing or non-array field
/// and non-string entries contribute nothing (the input is normalized, so
/// this only ever sees well-formed lists).
fn string_list(group: &Value, key: &str) -> Vec<String> {
    match group.get(key).and_then(|value| value.as_array()) {
        Some(entries) => entries
            .iter()
            .filter_map(|entry| entry.as_str())
            .map(|entry| entry.trim())
            .filter(|entry| !entry.is_empty())
            .map(|entry| entry.to_string())
            .collect(),
        None => Vec::new(),
    }
}

fn counts(map: BTreeMap<String, u64>) -> Value {
    let object: Map<String, Value> = map
        .into_iter()
        .map(|(key, count)| (key, Value::from(count)))
        .collect();
    Value::Object(object)
}

/// Running equivalent of the TS `tally` accumulator plus one `buildConcurrencyStatus`
/// slice shape: `{total, byParent, byHarness, byModel, bySharedGroup}`.
pub struct Tally {
    groups: Vec<SharedGroup>,
    total: u64,
    by_parent: BTreeMap<String, u64>,
    by_harness: BTreeMap<String, u64>,
    by_model: BTreeMap<String, u64>,
    by_shared_group: BTreeMap<String, u64>,
}

impl Tally {
    /// Build from the normalized `policy.sharedGroups` array. A non-array
    /// input or an entry without a usable name contributes no group.
    pub fn new(groups: &serde_json::Value) -> Self {
        let mut parsed = Vec::new();
        if let Some(entries) = groups.as_array() {
            for group in entries {
                let Some(raw_name) = group.get("name").and_then(|value| value.as_str()) else {
                    continue;
                };
                let name = raw_name.trim();
                if name.is_empty() {
                    continue;
                }
                let members = string_list(group, "members");
                let member_harness = members
                    .iter()
                    .map(|entry| {
                        if entry.contains("::") {
                            None
                        } else {
                            let lowered = entry.to_lowercase();
                            known_harness(&lowered).then_some(lowered)
                        }
                    })
                    .collect();
                parsed.push(SharedGroup {
                    name: name.to_string(),
                    models: string_list(group, "models"),
                    // normalizeSharedGroups already lowercases harnesses in
                    // TS; lowercasing again is idempotent and keeps a
                    // raw-cased entry matching the derived lowercase harness.
                    harnesses: string_list(group, "harnesses")
                        .into_iter()
                        .map(|entry| entry.to_lowercase())
                        .collect(),
                    members,
                    member_harness,
                });
            }
        }
        Self {
            groups: parsed,
            total: 0,
            by_parent: BTreeMap::new(),
            by_harness: BTreeMap::new(),
            by_model: BTreeMap::new(),
            by_shared_group: BTreeMap::new(),
        }
    }

    /// Count one task under its parent, derived harness, exact model id and
    /// every shared group the model belongs to; returns the derived harness.
    pub fn add(&mut self, parent_id: &str, model: &str) -> String {
        let harness = harness_of(model);
        self.total += 1;
        *self.by_parent.entry(parent_id.to_string()).or_insert(0) += 1;
        *self.by_harness.entry(harness.to_string()).or_insert(0) += 1;
        *self.by_model.entry(model.to_string()).or_insert(0) += 1;
        let matched: Vec<String> = self
            .groups
            .iter()
            .filter(|group| matches_shared_group(group, harness, model))
            .map(|group| group.name.clone())
            .collect();
        for name in matched {
            *self.by_shared_group.entry(name).or_insert(0) += 1;
        }
        harness.to_string()
    }

    pub fn finish(self) -> serde_json::Value {
        json!({
            "total": self.total,
            "byParent": counts(self.by_parent),
            "byHarness": counts(self.by_harness),
            "byModel": counts(self.by_model),
            "bySharedGroup": counts(self.by_shared_group),
        })
    }
}
