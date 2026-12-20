use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[path = "auto_dispatch.rs"]
mod auto_dispatch;

// Concurrency snapshot pre-screen for promoteQueuedOnce, mirroring
// server/src/services/concurrencyScheduler.ts exactly (evaluateConcurrency):
//   - harnessOfModel / bareModelName with the same known-harness set,
//   - per-model limits keyed by full id then bare name,
//   - shared-group matching via harnesses, models and members.
// Every candidate is judged against the ONE active snapshot supplied by the
// caller. No virtual slot is deducted for admitted candidates: this only
// reports candidates that are blocked under that snapshot, and the caller
// keeps its in-transaction re-evaluation against the live active set as the
// final quota / dependency / lease judgment. Malformed input is an error so
// the caller falls back to its original per-candidate transaction walk.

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
const MAX_SNAPSHOT: usize = 65536;
const PI_PER_PARENT_MAX: u64 = 3;
const MAX_TEXT: usize = 8192;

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

struct TaskRef {
    parent_id: String,
    model: String,
    // None mirrors an absent/null harness in TS (`task.harness ?? derived`).
    harness: Option<String>,
}

impl TaskRef {
    fn effective_harness(&self) -> &str {
        match &self.harness {
            Some(harness) => harness.as_str(),
            None => harness_of(&self.model),
        }
    }
}

struct SharedGroup {
    name: String,
    max: u64,
    models: Vec<String>,
    harnesses: HashSet<String>,
    members: Vec<String>,
    // Per member: lowercased harness name when the bare member names a known
    // harness, mirroring the third member rule in matchesSharedGroup.
    member_harness: Vec<Option<String>>,
}

/// Mirror of matchesSharedGroup.
fn matches_shared_group(group: &SharedGroup, harness: &str, model: &str) -> bool {
    if group.harnesses.contains(harness) {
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

struct Policy {
    global_max: u64,
    per_parent_max: u64,
    per_harness: HashMap<String, u64>,
    default_per_harness: u64,
    per_model: HashMap<String, u64>,
    shared_groups: Vec<SharedGroup>,
}

fn text(value: &Value, what: &str) -> Result<String, String> {
    let text = value
        .as_str()
        .ok_or_else(|| format!("{what} must be a string"))?;
    if text.len() > MAX_TEXT {
        return Err(format!("{what} is too long"));
    }
    Ok(text.to_string())
}

fn positive(value: &Value, what: &str) -> Result<u64, String> {
    let limit = value
        .as_u64()
        .ok_or_else(|| format!("{what} must be a positive integer"))?;
    if limit == 0 {
        return Err(format!("{what} must be a positive integer"));
    }
    Ok(limit)
}

fn string_list(value: Option<&Value>, what: &str) -> Result<Vec<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(entries)) => {
            let mut out = Vec::with_capacity(entries.len());
            for entry in entries {
                out.push(text(entry, what)?);
            }
            Ok(out)
        }
        Some(_) => Err(format!("{what} must be an array")),
    }
}

fn limit_map(value: Option<&Value>, what: &str) -> Result<HashMap<String, u64>, String> {
    match value {
        None | Some(Value::Null) => Ok(HashMap::new()),
        Some(Value::Object(entries)) => {
            let mut out = HashMap::with_capacity(entries.len());
            for (key, limit) in entries {
                if key.len() > MAX_TEXT {
                    return Err(format!("{what} key is too long"));
                }
                out.insert(key.clone(), positive(limit, what)?);
            }
            Ok(out)
        }
        Some(_) => Err(format!("{what} must be an object")),
    }
}

fn parse_policy(value: &Value) -> Result<Policy, String> {
    let global_max = positive(
        value.get("globalMax").ok_or("missing globalMax")?,
        "globalMax",
    )?;
    let per_parent_max = positive(
        value.get("perParentMax").ok_or("missing perParentMax")?,
        "perParentMax",
    )?;
    let default_per_harness = positive(
        value
            .get("defaultPerHarness")
            .ok_or("missing defaultPerHarness")?,
        "defaultPerHarness",
    )?;
    let per_harness = limit_map(value.get("perHarness"), "perHarness")?;
    let per_model = limit_map(value.get("perModel"), "perModel")?;
    let mut shared_groups = Vec::new();
    match value.get("sharedGroups") {
        None | Some(Value::Null) => {}
        Some(Value::Array(groups)) => {
            for (index, group) in groups.iter().enumerate() {
                let name = group
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("group-{}", index + 1));
                let max = positive(
                    group.get("max").ok_or("missing shared group max")?,
                    "sharedGroup.max",
                )?;
                let members = string_list(group.get("members"), "sharedGroup.members")?;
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
                shared_groups.push(SharedGroup {
                    name,
                    max,
                    models: string_list(group.get("models"), "sharedGroup.models")?,
                    harnesses: string_list(group.get("harnesses"), "sharedGroup.harnesses")?
                        .into_iter()
                        .collect(),
                    members,
                    member_harness,
                });
            }
        }
        Some(_) => return Err("sharedGroups must be an array".into()),
    }
    Ok(Policy {
        global_max,
        per_parent_max,
        per_harness,
        default_per_harness,
        per_model,
        shared_groups,
    })
}

fn parse_task(value: &Value) -> Result<TaskRef, String> {
    let parent_id = text(value.get("parentId").ok_or("missing parentId")?, "parentId")?;
    let model = text(value.get("model").ok_or("missing model")?, "model")?;
    let harness = match value.get("harness") {
        None | Some(Value::Null) => None,
        Some(entry) => Some(text(entry, "harness")?),
    };
    Ok(TaskRef {
        parent_id,
        model,
        harness,
    })
}

struct Candidate {
    task: TaskRef,
    round_id: Option<String>,
}

fn evaluate_candidate(
    policy: &Policy,
    candidate: &TaskRef,
    active_total: u64,
    by_parent: &HashMap<String, (u64, u64)>,
    by_harness: &HashMap<String, u64>,
    by_exact_model: &HashMap<String, u64>,
    by_bare_model: &HashMap<String, u64>,
    by_shared_group: &[u64],
    explain: bool,
) -> Option<Vec<String>> {
    let mut reasons = Vec::new();
    macro_rules! block {
        ($condition:expr, $reason:expr) => {
            if $condition {
                if !explain {
                    return Some(Vec::new());
                }
                reasons.push($reason);
            }
        };
    }

    // evaluateConcurrency derives the candidate harness from its model
    // and ignores any harness field on the candidate, so do the same.
    let harness = harness_of(&candidate.model);
    let model = candidate.model.as_str();

    block!(
        active_total >= policy.global_max,
        format!("统一并发已达上限 globalMax={}", policy.global_max)
    );
    let (parent_count, pi_count) = by_parent
        .get(candidate.parent_id.as_str())
        .copied()
        .unwrap_or_default();
    block!(
        parent_count >= policy.per_parent_max,
        format!("父会话并发已达上限 perParentMax={}", policy.per_parent_max)
    );
    block!(
        harness == "pi" && pi_count >= PI_PER_PARENT_MAX,
        format!("父会话 Pi 并发已达上限 {PI_PER_PARENT_MAX}")
    );
    let harness_limit = policy
        .per_harness
        .get(harness)
        .copied()
        .unwrap_or(policy.default_per_harness);
    block!(
        by_harness.get(harness).copied().unwrap_or(0) >= harness_limit,
        format!("Harness 并发已达上限 perHarness[{harness}]={harness_limit}")
    );

    // perModelLimitsFor: full-id key first, then the bare-name key.
    let bare = bare_model(model);
    let mut limits: Vec<(&str, u64)> = Vec::with_capacity(2);
    if let Some(limit) = policy.per_model.get(model) {
        limits.push((model, *limit));
    }
    if bare != model {
        if let Some(limit) = policy.per_model.get(bare) {
            limits.push((bare, *limit));
        }
    }
    for (key, limit) in limits {
        let count = if key.contains("::") {
            by_exact_model.get(key).copied().unwrap_or(0)
        } else {
            by_bare_model.get(key).copied().unwrap_or(0)
        };
        block!(
            count >= limit,
            format!("模型并发已达上限 perModel[{key}]={limit}")
        );
    }

    for (group_index, group) in policy.shared_groups.iter().enumerate() {
        block!(
            matches_shared_group(group, harness, model)
                && by_shared_group[group_index] >= group.max,
            format!("共享配额组 {} 已达上限 max={}", group.name, group.max)
        );
    }

    if reasons.is_empty() {
        None
    } else {
        Some(reasons)
    }
}

pub fn run(input: &Value) -> Result<Value, String> {
    if input.get("mode").and_then(Value::as_str) == Some("auto_dispatch") {
        return auto_dispatch::run(input);
    }
    let explain = matches!(input.get("explain"), Some(Value::Bool(true)));
    let policy = parse_policy(input.get("policy").ok_or("missing policy")?)?;
    let active_entries = input
        .get("active")
        .ok_or("missing active")?
        .as_array()
        .ok_or("active must be an array")?;
    if active_entries.len() > MAX_SNAPSHOT {
        return Err("active snapshot too large".into());
    }
    let candidate_entries = input
        .get("candidates")
        .ok_or("missing candidates")?
        .as_array()
        .ok_or("candidates must be an array")?;
    if candidate_entries.len() > MAX_SNAPSHOT {
        return Err("candidate list too large".into());
    }

    let mut active = Vec::with_capacity(active_entries.len());
    for entry in active_entries {
        active.push(parse_task(entry)?);
    }
    let mut candidates = Vec::with_capacity(candidate_entries.len());
    for entry in candidate_entries {
        let round_id = match entry.get("roundId") {
            None | Some(Value::Null) => None,
            Some(round) => Some(text(round, "roundId")?),
        };
        candidates.push(Candidate {
            task: parse_task(entry)?,
            round_id,
        });
    }

    // Tallies over the single snapshot. Per-model counts use the exact and
    // bare tallies, which reproduce matchesModelKey counting: a key with
    // "::" only matches the exact model, a bare key matches every model
    // whose bare name (or the model itself) equals it.
    let active_total = active.len() as u64;
    let mut by_parent: HashMap<String, (u64, u64)> = HashMap::new();
    let mut by_harness: HashMap<String, u64> = HashMap::new();
    let mut by_exact_model: HashMap<String, u64> = HashMap::new();
    let mut by_bare_model: HashMap<String, u64> = HashMap::new();
    let mut by_shared_group = vec![0u64; policy.shared_groups.len()];
    for task in &active {
        let harness = task.effective_harness();
        let counts = by_parent.entry(task.parent_id.clone()).or_default();
        counts.0 += 1;
        counts.1 += u64::from(harness == "pi");
        *by_harness.entry(harness.to_string()).or_insert(0) += 1;
        *by_exact_model.entry(task.model.clone()).or_insert(0) += 1;
        *by_bare_model
            .entry(bare_model(&task.model).to_string())
            .or_insert(0) += 1;
        for (index, group) in policy.shared_groups.iter().enumerate() {
            if matches_shared_group(group, harness, &task.model) {
                by_shared_group[index] += 1;
            }
        }
    }

    let mut blocked_indices = Vec::new();
    let mut blocked_round_ids = Vec::new();
    let mut reasons = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        match evaluate_candidate(
            &policy,
            &candidate.task,
            active_total,
            &by_parent,
            &by_harness,
            &by_exact_model,
            &by_bare_model,
            &by_shared_group,
            explain,
        ) {
            Some(candidate_reasons) => {
                blocked_indices.push(index);
                if let Some(round_id) = &candidate.round_id {
                    blocked_round_ids.push(round_id.as_str());
                }
                if explain {
                    reasons.push(candidate_reasons.join("；"));
                }
            }
            None => {
                if explain {
                    reasons.push(String::new());
                }
            }
        }
    }

    let mut output = json!({
        "blockedIndices": blocked_indices,
        "blockedRoundIds": blocked_round_ids,
        "activeCount": active.len(),
        "candidateCount": candidates.len(),
    });
    if explain {
        output["reasons"] = Value::Array(reasons.into_iter().map(Value::String).collect());
    }
    Ok(output)
}
