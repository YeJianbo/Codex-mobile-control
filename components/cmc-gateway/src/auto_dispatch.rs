//! Batch auto model selection for one parent, mirroring the TS autoDispatch
//! ranking and batch reservation pass. Reuses scheduler policy parsing and the
//! single-snapshot concurrency evaluation.

use serde_json::{json, Value};
use std::collections::HashMap;

struct Candidate {
    task: super::TaskRef,
    model: String,
    family: String,
    efforts: Vec<String>,
    agent: String,
}

struct Member {
    model: Option<String>,
    family: Option<String>,
    effort: String,
    allowed: Vec<String>,
    previous: Option<String>,
    cache_hot_until: Option<i64>,
    cache_until: Option<i64>,
}

impl Member {
    fn cache_priority(&self, now: i64) -> Option<(u8, i64)> {
        self.previous.as_ref()?;
        let until = self.cache_until.filter(|&until| until > now)?;
        let hot_until = self.cache_hot_until.unwrap_or(until);
        Some(if hot_until > now {
            (0, hot_until)
        } else {
            (1, until)
        })
    }
}

struct Counts {
    total: u64,
    by_parent: HashMap<String, (u64, u64)>,
    by_harness: HashMap<String, u64>,
    by_exact_model: HashMap<String, u64>,
    by_bare_model: HashMap<String, u64>,
    by_shared_group: Vec<u64>,
    by_family: HashMap<String, u64>,
    ecnu_reserved: u64,
}

impl Counts {
    fn new(groups: usize) -> Self {
        Self {
            total: 0,
            by_parent: HashMap::new(),
            by_harness: HashMap::new(),
            by_exact_model: HashMap::new(),
            by_bare_model: HashMap::new(),
            by_shared_group: vec![0; groups],
            by_family: HashMap::new(),
            ecnu_reserved: 0,
        }
    }
}

fn penalty(value: bool) -> i64 {
    if value {
        1
    } else {
        0
    }
}

fn optional_text(value: &Value, field: &str) -> Result<Option<String>, String> {
    match value.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(entry) => Ok(Some(super::text(entry, field)?)),
    }
}

fn optional_i64(value: &Value, field: &str) -> Result<Option<i64>, String> {
    match value.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(entry) => entry
            .as_i64()
            .map(Some)
            .ok_or_else(|| format!("{field} must be an integer")),
    }
}

fn string_array(value: &Value, field: &str) -> Result<Vec<String>, String> {
    let entries = value
        .get(field)
        .ok_or_else(|| format!("missing {field}"))?;
    if !entries.is_array() {
        return Err(format!("{field} must be an array"));
    }
    super::string_list(Some(entries), field)
}

// Keep the same tallies scheduler::run uses for the live snapshot, plus the
// per-family count this ranking needs. Reservations also advance the ECNU
// reservation counter; active rows are already folded into input ecnuUsed.
fn add_ref(
    counts: &mut Counts,
    policy: &super::Policy,
    parent_id: &str,
    model: &str,
    family: Option<&str>,
    reservation: bool,
    ecnu_max_model: &str,
) {
    let harness = super::harness_of(model);
    counts.total += 1;
    let parent = counts
        .by_parent
        .entry(parent_id.to_string())
        .or_insert((0, 0));
    parent.0 += 1;
    if harness == "pi" {
        parent.1 += 1;
    }
    *counts.by_harness.entry(harness.to_string()).or_insert(0) += 1;
    *counts.by_exact_model.entry(model.to_string()).or_insert(0) += 1;
    *counts
        .by_bare_model
        .entry(super::bare_model(model).to_string())
        .or_insert(0) += 1;
    for (index, group) in policy.shared_groups.iter().enumerate() {
        if super::matches_shared_group(group, harness, model) {
            counts.by_shared_group[index] += 1;
        }
    }
    if let Some(family) = family.filter(|entry| !entry.is_empty()) {
        *counts.by_family.entry(family.to_string()).or_insert(0) += 1;
    }
    if reservation && family == Some(ecnu_max_model) {
        counts.ecnu_reserved += 1;
    }
}

fn fixed_model(member: &Member) -> Option<&str> {
    member.model.as_deref().filter(|model| !model.is_empty())
}

pub fn run(input: &Value) -> Result<Value, String> {
    let policy = super::parse_policy(input.get("policy").ok_or("missing policy")?)?;
    let parent_id = super::text(input.get("parentId").ok_or("missing parentId")?, "parentId")?;
    let now_ms = input
        .get("nowMs")
        .and_then(Value::as_i64)
        .ok_or("nowMs must be an integer")?;
    let ecnu_used = input
        .get("ecnuUsed")
        .and_then(Value::as_u64)
        .ok_or("ecnuUsed must be a non-negative integer")?;
    let ecnu_max_slots = input
        .get("ecnuMaxSlots")
        .and_then(Value::as_u64)
        .ok_or("ecnuMaxSlots must be a non-negative integer")?;
    let ecnu_max_model = super::text(
        input.get("ecnuMaxModel").ok_or("missing ecnuMaxModel")?,
        "ecnuMaxModel",
    )?;
    let tariff = input
        .get("tariff")
        .filter(|value| value.is_object())
        .ok_or("missing tariff")?;
    let tariff_model = super::text(
        tariff.get("model").ok_or("missing tariff.model")?,
        "tariff.model",
    )?;
    let tariff_reason = super::text(
        tariff.get("reason").ok_or("missing tariff.reason")?,
        "tariff.reason",
    )?;

    let active_values = input
        .get("active")
        .ok_or("missing active")?
        .as_array()
        .ok_or("active must be an array")?;
    if active_values.len() > super::MAX_SNAPSHOT {
        return Err("active snapshot too large".into());
    }
    let mut counts = Counts::new(policy.shared_groups.len());
    for entry in active_values {
        if !entry.is_object() {
            return Err("active entry must be an object".into());
        }
        let parent = super::text(
            entry.get("parentId").ok_or("active.parentId missing")?,
            "active.parentId",
        )?;
        let model = super::text(
            entry.get("model").ok_or("active.model missing")?,
            "active.model",
        )?;
        let family = optional_text(entry, "family")?;
        add_ref(
            &mut counts,
            &policy,
            &parent,
            &model,
            family.as_deref(),
            false,
            &ecnu_max_model,
        );
    }

    let candidate_values = input
        .get("candidates")
        .ok_or("missing candidates")?
        .as_array()
        .ok_or("candidates must be an array")?;
    if candidate_values.len() > super::MAX_SNAPSHOT {
        return Err("candidate list too large".into());
    }
    let mut candidates = Vec::with_capacity(candidate_values.len());
    for entry in candidate_values {
        if !entry.is_object() {
            return Err("candidate entry must be an object".into());
        }
        let model = super::text(
            entry.get("model").ok_or("candidate.model missing")?,
            "candidate.model",
        )?;
        let family = super::text(
            entry.get("family").ok_or("candidate.family missing")?,
            "candidate.family",
        )?;
        let efforts = string_array(entry, "supportedEfforts")?;
        let agent = super::harness_of(&model).to_string();
        candidates.push(Candidate {
            task: super::TaskRef {
                parent_id: parent_id.clone(),
                model: model.clone(),
                harness: None,
            },
            model,
            family,
            efforts,
            agent,
        });
    }

    let member_values = input
        .get("members")
        .ok_or("missing members")?
        .as_array()
        .ok_or("members must be an array")?;
    if member_values.len() > super::MAX_SNAPSHOT {
        return Err("member list too large".into());
    }
    let mut members = Vec::with_capacity(member_values.len());
    for entry in member_values {
        if !entry.is_object() {
            return Err("member entry must be an object".into());
        }
        let model = optional_text(entry, "model")?;
        let family = optional_text(entry, "family")?;
        let effort = optional_text(entry, "effort")?.unwrap_or_else(|| "max".to_string());
        let allowed = string_array(entry, "allowed")?;
        let previous = optional_text(entry, "previous")?;
        let cache_hot_until = optional_i64(entry, "cacheHotUntilMs")?;
        let cache_until = optional_i64(entry, "cacheUntilMs")?;
        members.push(Member {
            model,
            family,
            effort,
            allowed,
            previous,
            cache_hot_until,
            cache_until,
        });
    }

    let mut choices = vec![Value::Null; members.len()];
    // Explicit models are reserved before any automatic pick, in the caller's
    // original ordinal list. Their own choice slot stays null.
    for member in &members {
        if let Some(model) = fixed_model(member) {
            add_ref(
                &mut counts,
                &policy,
                &parent_id,
                model,
                member.family.as_deref(),
                true,
                &ecnu_max_model,
            );
        }
    }

    let mut order: Vec<usize> = members
        .iter()
        .enumerate()
        .filter(|(_, member)| fixed_model(member).is_none())
        .map(|(index, _)| index)
        .collect();
    order.sort_by_key(|&index| {
        let (priority, until) = members[index].cache_priority(now_ms).unwrap_or((2, 0));
        (priority, until, index)
    });

    for index in order {
        let member = &members[index];
        let cache = member.cache_priority(now_ms);
        let previous = member.previous.as_deref();
        let mut chosen: Option<(&Candidate, [i64; 9])> = None;
        for candidate in &candidates {
            if !member
                .allowed
                .iter()
                .any(|agent| agent == &candidate.agent)
            {
                continue;
            }
            if !candidate
                .efforts
                .iter()
                .any(|effort| effort == &member.effort)
            {
                continue;
            }
            let blocked = super::evaluate_candidate(
                &policy,
                &candidate.task,
                counts.total,
                &counts.by_parent,
                &counts.by_harness,
                &counts.by_exact_model,
                &counts.by_bare_model,
                &counts.by_shared_group,
                false,
            )
            .is_some();
            let ecnu_blocked = candidate.family == ecnu_max_model
                && ecnu_used + counts.ecnu_reserved >= ecnu_max_slots;
            let admitted = !blocked && !ecnu_blocked;
            let order = [
                penalty(!admitted),
                penalty(cache.is_none() || previous != Some(candidate.model.as_str())),
                penalty(candidate.family != ecnu_max_model),
                counts
                    .by_family
                    .get(&candidate.family)
                    .copied()
                    .unwrap_or(0) as i64,
                penalty(candidate.family != tariff_model),
                // Outside the estimated window, continuity can still break
                // ties without overriding quota, tariff or family balancing.
                penalty(previous != Some(candidate.model.as_str())),
                counts
                    .by_harness
                    .get(&candidate.agent)
                    .copied()
                    .unwrap_or(0) as i64,
                counts
                    .by_exact_model
                    .get(&candidate.model)
                    .copied()
                    .unwrap_or(0) as i64,
                penalty(candidate.agent != "pi"),
            ];
            if chosen
                .as_ref()
                .map_or(true, |(_, best)| order < *best)
            {
                chosen = Some((candidate, order));
            }
        }
        let Some((candidate, _)) = chosen else {
            return Ok(json!({"unavailable": index}));
        };
        add_ref(
            &mut counts,
            &policy,
            &parent_id,
            &candidate.model,
            Some(candidate.family.as_str()),
            true,
            &ecnu_max_model,
        );
        let reused = cache.filter(|_| previous == Some(candidate.model.as_str()));
        let reason = if let Some((priority, _)) = reused {
            if priority == 0 {
                "cache_hot_resume"
            } else {
                "cache_recent_resume"
            }
        } else if candidate.family == ecnu_max_model {
            "ecnu_off_peak"
        } else if candidate.family == tariff_model {
            tariff_reason.as_str()
        } else {
            "pool_balance"
        };
        choices[index] = json!({
            "model": candidate.model.clone(),
            "effort": member.effort.clone(),
            "reason": reason,
        });
    }
    Ok(json!({"choices": choices}))
}
